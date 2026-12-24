import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { LlamaCpp } from "../../src/llm.ts";

// ADR-0213: no per-test wall clock. The hung endpoint never answers, so an embed without its fetch
// deadline never returns and the lander's freeze watchdog catches it; latency is telemetry.
setDefaultTimeout(0);

/**
 * Tests for 1d1fn (follow-up to 62xr.5 — embed timeout storm, finance corpus
 * 0 fragments, 38 fails, ~3hr): embed/LLM/rerank fetches must carry an
 * explicit deadline, and a timeout DOMException must be classified as a
 * transport failure so the circuit breaker trips on the FIRST hang instead
 * of every fragment eating a full unbounded wait.
 *
 * The hanging endpoint here is a raw Bun.listen() TCP socket that accepts
 * the connection and then never writes a response and never closes — this
 * is deliberately NOT Bun.serve() (which imposes its own short server-side
 * idleTimeout, ~10s in this Bun version, and would mask the bug by
 * producing an ECONNRESET the existing code already classified correctly).
 * A raw accept-and-silence socket reproduces the actual 62xr.5 shape: a
 * remote GPU server that is alive at the TCP layer (GPU-contention queued)
 * but never sends bytes back. Empirically probed in this session: an
 * un-timed-out fetch() against this fixture did not resolve within 300s
 * (see agents/skills/debugging/artifacts/clawmem/retro.md 62xr.5 section).
 */

type HangingServer = {
  url: string;
  connectionCount: () => number;
  stop: () => void;
};

function startHangingServer(): HangingServer {
  let connections = 0;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        connections++;
      },
      data() {
        /* swallow the request; never respond */
      },
      close() {},
      error() {},
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    connectionCount: () => connections,
    stop: () => server.stop(true),
  };
}

/**
 * AbortSignal.timeout for the tests that count connections (vn4rz.37): it still waits its real time, and
 * then for a connection made since. With the plain timer a slow host aborted the fetch before the fixture
 * had counted its connection. AC1 keeps the real one.
 */
function timeoutAfterConnection(hung: HangingServer): { restore: () => void } {
  const real = AbortSignal.timeout;
  let over = false;
  AbortSignal.timeout = (ms: number) => {
    const c = new AbortController();
    const before = hung.connectionCount();
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      while (!over && hung.connectionCount() === before) await new Promise((resolve) => setTimeout(resolve, 5));
      c.abort(new DOMException("The operation timed out.", "TimeoutError"));
    })();
    return c.signal;
  };
  return {
    restore: () => {
      over = true;
      AbortSignal.timeout = real;
    },
  };
}

const originalNoLocalModels = process.env.CLAWMEM_NO_LOCAL_MODELS;

describe("remote embed fetch timeout (1d1fn)", () => {
  afterEach(() => {
    if (originalNoLocalModels === undefined) delete process.env.CLAWMEM_NO_LOCAL_MODELS;
    else process.env.CLAWMEM_NO_LOCAL_MODELS = originalNoLocalModels;
  });

  it(
    "AC1: embed() against a hung server aborts at the configured timeout, not Bun's unbounded wait",
    async () => {
      process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
      const hung = startHangingServer();
      try {
        const llm = new LlamaCpp({
          remoteEmbedUrl: hung.url,
          remoteFetchTimeoutMs: 300,
        });

        const start = Date.now();
        const result = await llm.embed("test fragment");
        const elapsed = Date.now() - start;

        expect(result).toBeNull();
        // The hung server never answers, so returning at all means the configured deadline cut it.
        // A lower bound only: the wait was real (load only makes it longer).
        console.error(`[embed-remote-timeout] AC1 aborted after ${elapsed} ms (deadline 300 ms)`);
        expect(elapsed).toBeGreaterThanOrEqual(250);
      } finally {
        hung.stop();
      }
    }
  );

  it(
    // Contract updated at the v0.17.0 upstream sync (9jyc0): an abort/timeout is now
    // classified as caller-driven cancellation, NOT a transport failure — it must NOT
    // trip the 60s remote-down cooldown (which would needlessly force local fallback
    // on the query path whose deadline merely elapsed). The 1d1fn guarantee that
    // survives is the per-fetch deadline itself: every fragment fails at the bound,
    // never at Bun's unbounded connect/idle wait.
    "AC2 (v0.17 revision): timeout is cancellation — bounded per-fragment failure, breaker NOT tripped",
    async () => {
      process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
      const hung = startHangingServer();
      const deadline = timeoutAfterConnection(hung);
      try {
        const llm = new LlamaCpp({
          remoteEmbedUrl: hung.url,
          remoteFetchTimeoutMs: 300,
        });

        // First fragment eats the timeout; classified as cancellation, no cooldown.
        // (Its deadline passes only once its connection is counted.)
        const first = await llm.embed("fragment 1");
        expect(first).toBeNull();
        const connectionsAfterFirst = hung.connectionCount();
        expect(connectionsAfterFirst).toBeGreaterThanOrEqual(1);

        // A subsequent fragment is still ATTEMPTED (breaker untripped — upstream v0.17
        // contract) and again fails at ~the configured bound, not an unbounded wait.
        const start = Date.now();
        const second = await llm.embed("fragment 2");
        const elapsed = Date.now() - start;

        expect(second).toBeNull();
        console.error(`[embed-remote-timeout] AC2 second fragment failed after ${elapsed} ms (deadline 300 ms)`);
        expect(elapsed).toBeGreaterThanOrEqual(250); // real attempt, cut by the deadline
        expect(hung.connectionCount()).toBeGreaterThan(connectionsAfterFirst); // new socket — no cooldown short-circuit
      } finally {
        deadline.restore();
        hung.stop();
      }
    }
  );

  it(
    "control: a healthy endpoint still embeds successfully with the timeout wired in",
    async () => {
      const healthy = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch() {
          return new Response(
            JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }], model: "test-embed" }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });
      // The deadline is asked for and wired in, but it never passes (vn4rz.37): a control that has to
      // answer within 300 ms measures the host.
      const realTimeout = AbortSignal.timeout;
      const deadlineOf = new Map<unknown, number>();
      let wired: unknown;
      const realFetch = globalThis.fetch;
      AbortSignal.timeout = (ms: number) => {
        const { signal } = new AbortController();
        deadlineOf.set(signal, ms);
        return signal;
      };
      globalThis.fetch = ((input: any, init?: RequestInit) => {
        if (String(input).endsWith("/v1/embeddings")) wired = init?.signal;
        return realFetch(input, init);
      }) as typeof fetch;
      try {
        const llm = new LlamaCpp({
          remoteEmbedUrl: `http://127.0.0.1:${healthy.port}`,
          remoteFetchTimeoutMs: 300,
        });

        const result = await llm.embed("healthy fragment");
        expect(result).not.toBeNull();
        expect(result?.embedding).toEqual([0.1, 0.2, 0.3]);
        expect(deadlineOf.get(wired)).toBe(300); // the embed request carried the configured deadline
      } finally {
        AbortSignal.timeout = realTimeout;
        globalThis.fetch = realFetch;
        healthy.stop(true);
      }
    }
  );

  it(
    "AC2 (batch path): embedRemoteBatch on a hung server also trips the breaker via isTransportError",
    async () => {
      process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
      const hung = startHangingServer();
      const deadline = timeoutAfterConnection(hung);
      try {
        const llm = new LlamaCpp({
          remoteEmbedUrl: hung.url,
          remoteFetchTimeoutMs: 300,
        });

        const start = Date.now();
        const results = await llm.embedBatch(["a", "b", "c"]);
        const elapsed = Date.now() - start;

        expect(results).toEqual([null, null, null]);
        console.error(`[embed-remote-timeout] AC2 batch failed after ${elapsed} ms (deadline 300 ms)`);
        const connectionsAfterFirst = hung.connectionCount();
        expect(connectionsAfterFirst).toBeGreaterThanOrEqual(1);

        // Second batch call should short-circuit (breaker tripped): it never reaches the remote.
        const start2 = Date.now();
        const results2 = await llm.embedBatch(["d", "e"]);
        console.error(`[embed-remote-timeout] AC2 short-circuit answered after ${Date.now() - start2} ms`);
        expect(results2).toEqual([null, null]);
        expect(hung.connectionCount()).toBe(connectionsAfterFirst); // no new socket, so no remote timeout waited
      } finally {
        deadline.restore();
        hung.stop();
      }
    }
  );
});
