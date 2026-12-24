import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCacheWriteGuard, createStore, expandQueryCacheKey, guardedCacheWrite } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import {
  QueryBudget,
  QueryBudgetExpired,
  QUERY_BUDGET_MAX_MS,
  queryBudgetMs,
  queryBudgetTestGraceMs,
  submitWithBudget,
  withinBudget,
} from "../../src/query-budget.ts";
import { fakeEmbedVector, goldenRerankScore } from "../helpers/fake-embed-server.ts";
import { servePort } from "../helpers/serve-port.ts";

/**
 * master-harness-vn4rz.134 — one whole-request budget for POST /query.
 *
 * Unit half: the budget clock and withinBudget with an injected clock.
 * End-to-end half: the real `clawmem serve` in a subprocess on a throwaway vault, with the
 * blocking seam from vn4rz.131 and a fake rerank endpoint whose delay a test sets. No assertion is a
 * latency bound (ADR-0213, r4qjk.791): each test asserts the outcome the budget produces (the
 * degraded label, the counts, the abort the fake saw) and, where it can, that the reply came back
 * while the stall had not completed. The measured latency goes to stderr as telemetry.
 */

// A test with no explicit budget of its own has no per-test wall clock (ADR-0213,
// master-harness-r4qjk.788): bun's 5 s default only measured how loaded the host was (the W test
// below failed at its load-scaled timeout). Liveness is the outer runner's job.
setDefaultTimeout(0);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("queryBudgetMs", () => {
  it("is off for unset, empty, zero and anything not a plain integer", () => {
    for (const v of [undefined, "", "  ", "0", "-1", "1.5", "7000ms", "soon"]) {
      expect(queryBudgetMs({ CLAWMEM_QUERY_BUDGET_MS: v })).toBe(0);
    }
  });
  it("parses a positive integer", () => {
    expect(queryBudgetMs({ CLAWMEM_QUERY_BUDGET_MS: " 6500 " })).toBe(6500);
  });
  it("is off for a value setTimeout cannot hold (2^31 ms and up), like any invalid value", () => {
    // setTimeout with 2^31 or more fires at once, so such a budget would cut every request.
    expect(QUERY_BUDGET_MAX_MS).toBe(2147483647);
    expect(queryBudgetMs({ CLAWMEM_QUERY_BUDGET_MS: "2147483647" })).toBe(2147483647);
    for (const v of ["2147483648", "3000000000", "99999999999999999999"]) {
      expect(queryBudgetMs({ CLAWMEM_QUERY_BUDGET_MS: v })).toBe(0);
    }
    expect(QueryBudget.fromEnv(0, { CLAWMEM_QUERY_BUDGET_MS: "3000000000" })).toBeNull();
  });
  it("fromEnv is null when off", () => {
    expect(QueryBudget.fromEnv(0, {})).toBeNull();
    expect(QueryBudget.fromEnv(0, { CLAWMEM_QUERY_BUDGET_MS: "10" })).not.toBeNull();
  });
});

describe("QueryBudget", () => {
  it("counts from arrival, not from construction", () => {
    let now = 1000;
    const b = new QueryBudget(500, 800, () => now);
    expect(b.remainingMs()).toBe(300);
    expect(b.expired()).toBe(false);
    now = 1300;
    expect(b.expired()).toBe(true);
    expect(b.remainingMs()).toBe(0);
  });

  it("a test-deferred clock bounds nothing until its stage starts, then counts from there (r4qjk.794)", () => {
    let now = 1000;
    const b = new QueryBudget(500, 0, () => now, "rerank");
    let started = 0;
    b.onClockStart(() => started++);
    now = 9000; // far past arrival + budget: a clock from arrival would have expired
    expect(b.clockRunning()).toBe(false);
    expect(b.expired()).toBe(false);
    expect(b.remainingMs()).toBe(QUERY_BUDGET_MAX_MS);
    expect(b.elapsedMs()).toBe(0);
    b.stageStarted("fts"); // another stage leaves it held
    expect(b.clockRunning()).toBe(false);
    b.stageStarted("rerank");
    expect(started).toBe(1);
    expect(b.remainingMs()).toBe(500);
    now = 9300;
    expect(b.remainingMs()).toBe(200);
    b.stageStarted("rerank"); // a second start does not reset it
    expect(b.remainingMs()).toBe(200);
    expect(started).toBe(1);
    now = 9500;
    expect(b.expired()).toBe(true);
  });

  it("fromEnv defers the clock only when the seam names a stage", () => {
    const off = QueryBudget.fromEnv(0, { CLAWMEM_QUERY_BUDGET_MS: "10" })!;
    expect(off.testClockStage).toBeNull();
    expect(off.clockRunning()).toBe(true);
    const on = QueryBudget.fromEnv(0, { CLAWMEM_QUERY_BUDGET_MS: "10", CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: " rerank " })!;
    expect(on.testClockStage).toBe("rerank");
    expect(on.clockRunning()).toBe(false);
    expect(QueryBudget.fromEnv(0, { CLAWMEM_QUERY_BUDGET_MS: "0", CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "rerank" })).toBeNull();
  });

  it("onDeferredExpiry fires a budget after a deferred clock starts, and never for a clock from arrival (vn4rz.37)", async () => {
    let fired = 0;
    new QueryBudget(5).onDeferredExpiry(() => fired++); // production's clock: the caller's own timer holds it
    await sleep(100);
    expect(fired).toBe(0);
    const deferred = new QueryBudget(5, undefined, undefined, "vec_leg");
    const spent = new Promise<void>((resolve) => deferred.onDeferredExpiry(resolve));
    void spent.then(() => fired++);
    await sleep(100); // twenty budgets, but the stage has not come
    expect(fired).toBe(0);
    deferred.stageStarted("vec_leg");
    await spent; // a call that never comes stands still here, and the freeze watchdog names the test
    expect(fired).toBe(1);
  });

  it("the grace is the constant unless the test seam names a whole number of ms (vn4rz.37)", () => {
    for (const v of [undefined, "", "0", "-1", "soon", "99999999999"]) {
      expect(queryBudgetTestGraceMs({ CLAWMEM_QUERY_BUDGET_TEST_GRACE_MS: v })).toBeUndefined();
    }
    expect(queryBudgetTestGraceMs({ CLAWMEM_QUERY_BUDGET_TEST_GRACE_MS: "250" })).toBe(250);
  });
});

describe("withinBudget", () => {
  it("returns the value when the work finishes in time", async () => {
    const b = new QueryBudget(1000);
    expect(await withinBudget(b, "t", async () => "ok")).toBe("ok");
  });
  it("aborts the signal and rejects at the budget", async () => {
    const b = new QueryBudget(30);
    let signal: AbortSignal | undefined;
    const err = await withinBudget(b, "rerank", (s) => {
      signal = s;
      return new Promise<never>(() => {});
    }).catch((e) => e);
    expect(err).toBeInstanceOf(QueryBudgetExpired);
    expect(signal!.aborted).toBe(true);
  });
  it("does not start work on a spent budget", async () => {
    let ran = false;
    const b = new QueryBudget(5, 0, () => 100);
    const err = await withinBudget(b, "t", async () => {
      ran = true;
    }).catch((e) => e);
    expect(err).toBeInstanceOf(QueryBudgetExpired);
    expect(ran).toBe(false);
  });
});

describe("submitWithBudget", () => {
  // Real timers at tens of milliseconds against pipelines that settle seconds later: a loaded host
  // can slip a timer by a few hundred ms, never by the gap these tests leave.
  const LATE_MS = 2000;
  const mk = (
    budgetMs: number,
    queue: Promise<unknown>,
    run: () => Promise<string>,
    graceMs = 60,
  ) => {
    let unstarted = 0;
    let grace = 0;
    const sub = submitWithBudget<string>({
      budget: new QueryBudget(budgetMs),
      queue,
      run,
      unstarted: async () => {
        unstarted++;
        return "spent";
      },
      grace: async () => {
        grace++;
        return "grace";
      },
      empty: () => "empty",
      graceMs,
    });
    return { ...sub, unstartedCalls: () => unstarted, graceCalls: () => grace };
  };

  it("returns the pipeline's answer when it finishes within the budget, and never answers twice", async () => {
    const sub = mk(200, Promise.resolve(), async () => {
      await sleep(20);
      return "ran";
    });
    expect(await sub.result).toBe("ran");
    await sleep(500); // past budget and grace: no timer may fire an answer after the fact
    expect(sub.unstartedCalls()).toBe(0);
  });

  it("answers a started request at budget + grace when its pipeline cannot be cut", async () => {
    // The backstop: this pipeline ignores the budget and settles long after it.
    const sub = mk(40, Promise.resolve(), async () => {
      await sleep(LATE_MS);
      return "late";
    });
    expect(await sub.result).toBe("grace");
    expect(sub.graceCalls()).toBe(1);
    expect(sub.unstartedCalls()).toBe(0); // it started, so it must not be counted as unstarted
    expect(await sub.tail).toBeUndefined(); // the queue still waits for the pipeline itself
  });

  it("answers a queued request at its budget, without waiting for the ones ahead", async () => {
    let ran = false;
    const ahead = new Promise<void>((resolve) => setTimeout(resolve, LATE_MS));
    const sub = mk(40, ahead, async () => {
      ran = true;
      return "ran";
    });
    expect(await sub.result).toBe("spent");
    expect(ran).toBe(false);
    expect(sub.unstartedCalls()).toBe(1);
    // Its turn comes later and finds the answer gone: nothing runs and nothing is counted again.
    expect(await sub.tail).toBeUndefined();
    expect(ran).toBe(false);
    expect(sub.unstartedCalls()).toBe(1);
  });

  it("does not start a pipeline whose budget ran out before its turn", async () => {
    let ran = false;
    const b = new QueryBudget(5, 0, () => 100); // already spent when the turn comes
    let unstarted = 0;
    const sub = submitWithBudget<string>({
      budget: b,
      queue: Promise.resolve(),
      run: async () => {
        ran = true;
        return "ran";
      },
      unstarted: async () => {
        unstarted++;
        return "spent";
      },
      grace: async () => "grace",
      empty: () => "empty",
    });
    expect(await sub.result).toBe("spent");
    expect(ran).toBe(false);
    expect(unstarted).toBe(1);
  });

  it("with a test-deferred clock, answers at budget + grace counted from the stage's start (r4qjk.794)", async () => {
    // The pipeline ignores the budget, and its stage starts only after a budget timed from arrival
    // would have ended. The answer waits for that start, then comes at budget + grace.
    const b = new QueryBudget(40, undefined, undefined, "rerank");
    let stageStarted = false;
    let answeredBeforeStage = false;
    let unstarted = 0;
    let grace = 0;
    const sub = submitWithBudget<string>({
      budget: b,
      queue: Promise.resolve(),
      run: async () => {
        await sleep(300);
        stageStarted = true;
        b.stageStarted("rerank");
        await sleep(LATE_MS);
        return "late";
      },
      unstarted: async () => {
        unstarted++;
        return "spent";
      },
      grace: async () => {
        grace++;
        answeredBeforeStage = !stageStarted;
        return "grace";
      },
      empty: () => "empty",
      graceMs: 60,
    });
    expect(await sub.result).toBe("grace");
    // An ordering, not a latency bound: the grace answer came only after the stage started the clock.
    expect(answeredBeforeStage).toBe(false);
    expect(grace).toBe(1);
    expect(unstarted).toBe(0);
    expect(await sub.tail).toBeUndefined();
  });

  it("with a test-deferred clock that never starts, the pipeline's own answer stands", async () => {
    const b = new QueryBudget(20, undefined, undefined, "rerank");
    let grace = 0;
    const sub = submitWithBudget<string>({
      budget: b,
      queue: Promise.resolve(),
      run: async () => {
        await sleep(200); // ten budgets long: a clock from arrival would have answered "grace"
        return "ran";
      },
      unstarted: async () => "spent",
      grace: async () => {
        grace++;
        return "grace";
      },
      empty: () => "empty",
      graceMs: 20,
    });
    expect(await sub.result).toBe("ran");
    b.stageStarted("rerank"); // a start after the answer arms nothing
    await sleep(200);
    expect(grace).toBe(0);
  });

  it("passes a pipeline's own failure through and still frees the queue", async () => {
    const sub = mk(500, Promise.resolve(), async () => {
      throw new Error("boom");
    });
    expect((await sub.result.catch((e) => e)).message).toBe("boom");
    expect(await sub.tail).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// End to end
// ---------------------------------------------------------------------------------------------

const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const ROOT = mkdtempSync(join(tmpdir(), "clawmem-query-budget-"));
const DB = join(ROOT, "index.sqlite");
const DIM = 512;
const MODEL = "fake-embed-a";
const BLOCKED = "zzblock";
const Q_OK = "orbital ferry schedule";
const Q_BLOCK = `orbital ferry schedule ${BLOCKED}`;
const Q_RERANK = "orbital ferry cutoffprobe";
const Q_LEG = "orbital ferry zzlegfail";
// Cached expansion with one lex leg whose text carries the FTS stall match (vn4rz.135 F5).
const Q_LEX = "orbital ferry lexroute";
// Queries whose rerank is not cached and whose expansion is cached empty: each one writes rerank
// scores to llm_cache, so a held write lock bites on the cache write and on nothing else (vn4rz.140).
const Q_WARM = "orbital ferry writewarm";
const Q_W1 = "orbital ferry writeprobe alpha";
const Q_W2 = "orbital ferry writeprobe beta";
const Q_W3 = "orbital ferry writeprobe gamma";
const Q_W4 = "orbital ferry writeprobe delta";
const LEX_LEG = "ferry cargo lexstall";

let fake: ReturnType<typeof Bun.serve>;
let rerankDelayMs = 0;
let rerankCalls = 0;
let rerankAborts = 0; // rerank requests the client closed before the fake answered
let rerankCompleted = 0; // rerank requests the fake held for its whole delay and then answered

function seedVault(): void {
  mkdirSync(join(ROOT, "alpha"), { recursive: true });
  writeFileSync(
    join(ROOT, "config.yaml"),
    [
      "collections:",
      "  alpha:",
      `    path: ${join(ROOT, "alpha")}`,
      '    pattern: "**/*.md"',
      "",
    ].join("\n"),
  );
  const store = createStore(DB);
  const now = new Date().toISOString();
  store.ensureVecTable(DIM);
  store.db.transaction(() => {
    const docs: Record<string, string> = {
      "ferry.md": `# Orbital ferry schedule ${BLOCKED}\n\nThe orbital ferry cutoffprobe departs every six hours zzlegfail.\n`,
      "dock.md": `# Docking bay rota\n\nFerry crews rotate through the docking bays weekly.\n`,
      "cargo.md": `# Cargo manifest\n\nCargo on the orbital ferry is weighed before departure.\n`,
    };
    for (const [path, body] of Object.entries(docs)) {
      const hash = hashContent(body + path);
      store.insertContent(hash, body, now);
      store.insertDocument("alpha", path, path, hash, now, now);
      store.insertEmbedding(
        hash,
        0,
        1,
        new Float32Array(fakeEmbedVector(body, DIM)),
        MODEL,
        now,
        "full",
        undefined,
        `alpha/${path}`,
      );
    }
    // Known at once (llm_cache hit, no expansion), so no test waits on a live LLM call.
    store.db
      .prepare(`INSERT OR REPLACE INTO llm_cache (hash, result, created_at) VALUES (?, ?, ?)`)
      .run(expandQueryCacheKey(Q_LEX), JSON.stringify([{ type: "lex", query: LEX_LEG }]), now);
    for (const q of [Q_OK, Q_BLOCK, Q_RERANK, Q_LEG, Q_WARM, Q_W1, Q_W2, Q_W3, Q_W4]) {
      store.db
        .prepare(`INSERT OR REPLACE INTO llm_cache (hash, result, created_at) VALUES (?, ?, ?)`)
        .run(expandQueryCacheKey(q), "[]", now);
    }
  })();
  store.close();
}

function serveEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      !k.startsWith("CLAWMEM_") &&
      k !== "INDEX_PATH" &&
      !k.endsWith("SESSION_ID")
    )
      env[k] = v;
  }
  const url = `http://127.0.0.1:${fake.port}`;
  return {
    ...env,
    INDEX_PATH: DB,
    CLAWMEM_CONFIG_DIR: ROOT,
    CLAWMEM_FOCUS_ROOT: join(ROOT, "focus"),
    CLAWMEM_EMBED_URL: url,
    CLAWMEM_LLM_URL: url,
    CLAWMEM_RERANK_URL: url,
    CLAWMEM_NO_LOCAL_MODELS: "true",
    CLAWMEM_DISABLE_FTS_BYPASS: "true",
    CLAWMEM_QUERY_TIMING: "1",
    CLAWMEM_VEC_SCAN_TEST_BLOCK_MATCH: BLOCKED,
    ...extra,
  };
}

/** `startup_ms` (the pipeline's start) and every `start_ms` count from the serve's own process start. */
type Timing = { startup_ms: number; counts: Record<string, number>; stages: Record<string, { start_ms: number; ms: number }> };
type Hit = { file: string; searchScore: number };
type Reply = { status: number; body: any; ms: number };

type Serve = {
  post: (query: string) => Promise<Reply>;
  /** Headers go out now and the body `bodyDelayMs` later: the request has arrived but is unread. */
  postSlowBody: (query: string, bodyDelayMs: number) => Promise<Reply>;
  timings: () => Promise<Timing[]>;
  /** Resolves when the serve's main thread has answered a request of no cost. */
  health: () => Promise<void>;
  /** The serve's stderr, once it has been stopped. */
  log: () => Promise<string>;
};

async function withServe(
  extra: Record<string, string>,
  fn: (s: Serve) => Promise<void>,
): Promise<void> {
  const proc = Bun.spawn(
    [process.execPath, "src/clawmem.ts", "serve", "--host", "127.0.0.1", "--port", "0"],
    { cwd: REPO_ROOT, env: serveEnv(extra), stdout: "pipe", stderr: "pipe" },
  );
  const stderr = new Response(proc.stderr).text();
  let stoppedByUs = false;
  const base = `http://127.0.0.1:${await servePort(proc, stderr)}`;
  try {
    // No wall-clock bound on start-up (ADR-0213): a serve that never comes up either exits, which
    // ends this loop with its stderr, or hangs, which the lander's freeze watchdog catches.
    for (;;) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        /* not listening yet */
      }
      if (proc.exitCode !== null || proc.signalCode !== null) throw new Error("serve died before it became healthy");
      await sleep(100);
    }
    let finished: string | undefined;
    const stop = async () => {
      stoppedByUs = true;
      proc.kill(9);
      await proc.exited;
    };
    await fn({
      post: async (query) => {
        const t0 = performance.now();
        const res = await fetch(`${base}/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, limit: 5 }),
        });
        const body = await res.json();
        return { status: res.status, body, ms: performance.now() - t0 };
      },
      postSlowBody: async (query, bodyDelayMs) => {
        const t0 = performance.now();
        const payload = new TextEncoder().encode(JSON.stringify({ query, limit: 5 }));
        const res = await fetch(`${base}/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: new ReadableStream({
            async start(ctrl) {
              await sleep(bodyDelayMs);
              ctrl.enqueue(payload);
              ctrl.close();
            },
          }),
          // A streamed request body needs duplex; Bun's types do not list it.
          ...({ duplex: "half" } as object),
        });
        const body = await res.json();
        return { status: res.status, body, ms: performance.now() - t0 };
      },
      health: async () => {
        await (await fetch(`${base}/health`)).text();
      },
      log: async () => {
        await stop();
        finished ??= await stderr;
        return finished;
      },
      timings: async () => {
        await stop();
        finished ??= await stderr;
        return finished
          .split("\n")
          .filter((l) => l.includes("[query-timing]"))
          .map((l) => JSON.parse(l.slice(l.indexOf("{"))) as Timing);
      },
    });
  } catch (e) {
    // A serve that died on its own (a crash, not our kill below) says how: the exit signal and its
    // stderr go on the error, instead of a bare ConnectionRefused or a timeout.
    if (!stoppedByUs && (proc.exitCode !== null || proc.signalCode !== null)) {
      const err = await Promise.race([stderr, sleep(2000).then(() => "(stderr not drained)")]);
      const why = `serve died before the test finished: exit ${proc.exitCode}, signal ${proc.signalCode}`;
      throw new Error(`${e instanceof Error ? e.message : String(e)}\n${why}\n--- serve stderr (tail) ---\n${err.slice(-3000)}`);
    }
    throw e;
  } finally {
    proc.kill(9);
    await proc.exited;
  }
}

const hitsOf = (body: any): Hit[] => (Array.isArray(body) ? body : body.hits);

beforeAll(() => {
  fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/v1/rerank")) {
        rerankCalls++;
        const aborted = new Promise<false>((resolve) =>
          req.signal.addEventListener("abort", () => {
            rerankAborts++;
            resolve(false);
          }),
        );
        const rr = (await req.json()) as { documents: string[] };
        if (rerankDelayMs > 0) {
          // The stall ends when the client closes or when it has run its whole delay: a reply that
          // came back first leaves rerankCompleted at 0, which is the ordering the tests assert.
          const ran = await Promise.race([sleep(rerankDelayMs).then(() => true as const), aborted]);
          if (ran) rerankCompleted++;
        }
        return Response.json({
          results: rr.documents.map((t, index) => ({
            index,
            relevance_score: goldenRerankScore(t),
          })),
        });
      }
      if (path.endsWith("/v1/embeddings")) {
        const body = (await req.json()) as { input: string | string[] };
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return Response.json({
          data: inputs.map((t, index) => ({ embedding: fakeEmbedVector(t, DIM), index })),
          model: MODEL,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  seedVault();
});

afterAll(() => {
  fake.stop(true);
  rmSync(ROOT, { recursive: true, force: true });
});

// Positive control: QUERY_BUDGET_TEST_CONTROL=off leaves the budget unset, and B1 and B2 go RED.
const BUDGET = (ms: number) => (process.env.QUERY_BUDGET_TEST_CONTROL === "off" ? "0" : String(ms));

// No grace answer at all (vn4rz.37). For the tests of the pipeline's own cut: with the 1000 ms grace, a
// host that built the cut reply more slowly than that got the backstop's answer, and the test went red.
// None of them can hang without it: every stall they set ends by itself, and the counts are then wrong.
const NO_GRACE = { CLAWMEM_QUERY_BUDGET_TEST_GRACE_MS: String(QUERY_BUDGET_MAX_MS) };

describe("store.rerank with failOnAbort (the budget's abort must not fall through to the local reranker)", () => {
  const docs = Array.from({ length: 3 }, (_, i) => ({ file: `f${i}`, text: `doc ${i}` }));
  const saved: Record<string, string | undefined> = {};
  const ENV = ["CLAWMEM_RERANK_URL", "CLAWMEM_NO_LOCAL_MODELS"];
  beforeAll(() => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.CLAWMEM_RERANK_URL = `http://127.0.0.1:${fake.port}`;
    process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
  });
  afterAll(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("S1: an aborted remote rerank rejects, and the fetch ends at the abort", async () => {
    rerankDelayMs = 20_000;
    rerankCompleted = 0;
    const st = createStore(DB);
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 200);
      const t0 = performance.now();
      const outcome = await st
        .rerank("abort probe", docs, undefined, undefined, {
          signal: ctrl.signal,
          failOnAbort: true,
        })
        .then(
          () => "resolved" as const,
          (e: Error) => e,
        );
      expect(outcome).not.toBe("resolved");
      expect((outcome as Error).name).toMatch(/Abort|Timeout/);
      // The reply came back while the fake was still holding its 20 s stall: it never waited the
      // endpoint out. Ordering, not a clock: this holds at any host load (ADR-0213).
      expect(rerankCompleted).toBe(0);
      console.error(`[S1] aborted rerank rejected after ${Math.round(performance.now() - t0)} ms`);
    } finally {
      rerankDelayMs = 0;
      st.close();
    }
  });
});

describe("guardedCacheWrite (vn4rz.140)", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawmem-cache-write-guard-"));
  const path = join(dir, "g.sqlite");
  const open = () => {
    const db = new Database(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("CREATE TABLE IF NOT EXISTS t (x INTEGER)");
    return db;
  };
  const timeout = (db: Database) => (db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
  const insert = (db: Database) => () => db.transaction(() => db.prepare("INSERT INTO t VALUES (1)").run())();
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("waits only its window under a held write lock, drops and counts the write, and puts the 5 s timeout back", () => {
    const db = open();
    const holder = open();
    holder.exec("PRAGMA busy_timeout = 0");
    holder.exec("BEGIN IMMEDIATE");
    try {
      const guard = createCacheWriteGuard(50);
      // The window is read off the handle while the write runs, not measured with a clock
      // (ADR-0213, r4qjk.788): the write waits as long as busy_timeout says, so a handle on the
      // guard's 50 ms cannot wait out the 5000 ms default it replaces, however loaded the host is.
      let during = -1;
      const t0 = performance.now();
      expect(guardedCacheWrite(db, guard, "unit", () => {
        during = timeout(db);
        insert(db)();
      })).toBe(false);
      const ms = performance.now() - t0;
      expect(during).toBe(50);
      expect(ms).toBeGreaterThanOrEqual(40);
      expect(guard.dropped).toBe(1);
      expect(timeout(db)).toBe(5000);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    // Lock gone: the write lands, nothing is counted as dropped, and a fast one is not "stalled".
    // The window is wide here because stalled means "took half the window": at 50 ms a loaded host
    // read a free write as stalled (29 ms, vn4rz.148 land). A write taking 2.5 s is still a real stall.
    const guard = createCacheWriteGuard(5000);
    expect(guardedCacheWrite(db, guard, "unit", insert(db))).toBe(true);
    expect(guard.dropped).toBe(0);
    expect(guard.stalled).toBe(0);
    expect((db.prepare("SELECT count(*) AS n FROM t").get() as { n: number }).n).toBe(1);
    db.close();
  });

  it("restores the timeout when the write throws, and rethrows an error that is not lock contention", () => {
    const db = open();
    const guard = createCacheWriteGuard(50);
    expect(() =>
      guardedCacheWrite(db, guard, "unit", () => {
        db.prepare("INSERT INTO no_such_table VALUES (1)").run();
      }),
    ).toThrow(/no_such_table/);
    expect(timeout(db)).toBe(5000);
    expect(guard.dropped).toBe(0);
    db.close();
  });

  it("flags a write that starts inside the budget and ends past it, and not one that starts past it", () => {
    const db = open();
    let spent = false;
    const guard = createCacheWriteGuard(50, () => spent);
    guardedCacheWrite(db, guard, "unit", () => {
      spent = true;
    });
    expect(guard.crossedBudget).toBe(true);
    const late = createCacheWriteGuard(50, () => spent);
    guardedCacheWrite(db, late, "unit", () => {});
    expect(late.crossedBudget).toBe(false);
    db.close();
  });
});

describe("clawmem serve POST /query under CLAWMEM_QUERY_BUDGET_MS", () => {
  test("T: traced deadline legs share a request id with the query row and expose the timing split", async () => {
    await withServe({ CLAWMEM_QUERY_BUDGET_MS: "20000" }, async (s) => {
      const reply = await s.post(Q_OK);
      expect(reply.status).toBe(200);
      const rows = (await s.log()).split("\n");
      const queryRows = rows.filter((line) => line.startsWith("[query-timing] "));
      const legRows = rows.filter((line) => line.startsWith("[vec-leg-timing] "));
      expect(queryRows).toHaveLength(1);
      expect(legRows.length).toBeGreaterThanOrEqual(1);
      const query = JSON.parse(queryRows[0]!.slice("[query-timing] ".length));
      const leg = JSON.parse(legRows[0]!.slice("[vec-leg-timing] ".length));
      expect(leg.request_id).toBe(query.request_id);
      expect(leg.leg_index).toBe(0);
      expect(leg.worker_queue_wait_ms).toBeGreaterThanOrEqual(0);
      expect(leg.embed_ms).toBeGreaterThanOrEqual(0);
      expect(leg.scan_ms).toBeGreaterThanOrEqual(0);
    });
    await withServe({ CLAWMEM_QUERY_BUDGET_MS: "20000", CLAWMEM_QUERY_TIMING: "0" }, async (s) => {
      expect((await s.post(Q_OK)).status).toBe(200);
      const log = await s.log();
      expect(log).not.toContain("[query-timing]");
      expect(log).not.toContain("[vec-leg-timing]");
    });
  });

  test("T2: live serve path without a vector deadline emits correlated leg timing", async () => {
    await withServe({}, async (s) => {
      expect((await s.post(Q_OK)).status).toBe(200);
      const rows = (await s.log()).split("\n");
      const query = JSON.parse(rows.find((line) => line.startsWith("[query-timing] "))!.split("[query-timing] ")[1]!);
      const legs = rows.filter((line) => line.startsWith("[vec-leg-timing] "))
        .map((line) => JSON.parse(line.split("[vec-leg-timing] ")[1]!));
      expect(query.counts.query_queue_wait_ms).toBeGreaterThanOrEqual(0);
      expect(legs.length).toBeGreaterThanOrEqual(1);
      for (const leg of legs) {
        expect(leg.request_id).toBe(query.request_id);
        expect(leg.embed_ms).toBeGreaterThanOrEqual(0);
        expect(leg.scan_ms).toBeGreaterThanOrEqual(0);
      }
    });
  });

  test("B1: 4 concurrent POSTs with a blocked scan all return within budget + tolerance", async () => {
    const D = 2000;
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: BUDGET(D),
        // The vn4rz.131 deadline at the same value: alone it stacks at D, 2D, ...
        CLAWMEM_QUERY_VEC_DEADLINE_MS: String(D),
        CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "6000",
      },
      async (s) => {
        const replies = await Promise.all([1, 2, 3, 4].map(() => s.post(Q_BLOCK)));
        // Every reply is the budget's own cut (not the vector deadline's, which alone stacks at D,
        // 2D, ...), asserted below by reason and count; latency is telemetry (ADR-0213).
        console.error(`[B1] replies at ${replies.map((r) => Math.round(r.ms)).join(", ")} ms`);
        for (const r of replies) {
          expect(r.status).toBe(200);
          expect(r.body.degraded).toBe(true);
          expect(r.body.degraded_reason).toBe("query_budget_expired");
        }
        // What a cut request returns (the FTS hit it already had) is asserted by B4 and B5 (vn4rz.37):
        // here the clock must run from arrival, so on a slow host it can end before FTS has answered.
        const timings = await s.timings();
        expect(timings.length).toBe(4);
        for (const t of timings) expect(t.counts.query_budget_expired).toBe(1);
      },
    );
  });

  test("B2: a slow rerank is cut at the remaining budget; unreranked hits, degraded", async () => {
    const budget = 2000;
    rerankDelayMs = 15_000; // far past the budget, far under the 60 s fetch bound
    rerankCalls = 0;
    rerankAborts = 0;
    try {
      // The budget's clock starts when rerank does (r4qjk.794): timed from arrival, it ran out in the
      // stages before rerank on a throttled host, and rerank was never called.
      await withServe({ CLAWMEM_QUERY_BUDGET_MS: BUDGET(budget), CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "rerank" }, async (s) => {
        // Cold start (store, workers) is not what this test times: warm with a fast rerank.
        rerankDelayMs = 0;
        await s.post(Q_OK);
        rerankDelayMs = 15_000;
        rerankCalls = 0;
        rerankAborts = 0;
        rerankCompleted = 0;
        const r = await s.post(Q_RERANK);
        expect(r.status).toBe(200);
        // The reply came back while the fake was still on its stall: cut at the budget, not waited out.
        expect(rerankCompleted).toBe(0);
        console.error(`[B2] reply at ${Math.round(r.ms)} ms (budget ${budget} ms)`);
        expect(r.body.degraded).toBe(true);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        expect(hitsOf(r.body).length).toBeGreaterThan(0);
        expect(rerankCalls).toBeGreaterThan(0);
        // The fetch is cancelled, not just abandoned: the fake sees the client close while it is
        // still sleeping on its delay. Without the signal it would sleep that out. Checked before
        // timings(), which kills the serve and would close the connection itself. The wait ends on the
        // abort or on the stall running out (a RED), never on a clock.
        while (rerankAborts === 0 && rerankCompleted === 0) await sleep(50);
        expect(rerankAborts).toBeGreaterThan(0);
        const t = (await s.timings()).at(-1)!;
        expect(t.counts.query_budget_expired).toBe(1);
        expect(t.counts.vec_deadline_expired).toBe(0);
        console.error(`[B2] rerank stage ${Math.round(t.stages.rerank!.ms)} ms`);
      });
    } finally {
      rerankDelayMs = 0;
    }
  });

  test("B3: a budget that is not spent changes nothing: same ranking, bare array, zero count", async () => {
    const run = async (extra: Record<string, string>) => {
      const out: unknown[] = [];
      let counts: Record<string, number> = {};
      await withServe(extra, async (s) => {
        const r = await s.post(Q_OK);
        expect(r.status).toBe(200);
        expect(Array.isArray(r.body)).toBe(true);
        out.push(hitsOf(r.body).map((h) => [h.file, h.searchScore]));
        counts = (await s.timings())[0]!.counts;
      });
      return { out, counts };
    };
    const on = await run({ CLAWMEM_QUERY_BUDGET_MS: "60000" });
    const off = await run({});
    expect((on.out[0] as unknown[]).length).toBeGreaterThan(0);
    expect(on.out).toEqual(off.out);
    expect(on.counts.query_budget_expired).toBe(0);
  });

  test("B4: the budget's own cut is counted as query_budget_expired, not vec_deadline_expired", async () => {
    // No vector deadline of its own: the budget is what ends the blocked scan. The budget's clock
    // starts when the vector stage does (r4qjk.836): timed from arrival, FTS and expansion spent it
    // first on a throttled host, the vector stage never ran, and vec_deadline_expired was never counted.
    await withServe(
      { CLAWMEM_QUERY_BUDGET_MS: "1500", CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "vec", CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "6000", ...NO_GRACE },
      async (s) => {
        const r = await s.post(Q_BLOCK);
        expect(r.status).toBe(200);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        // The request returns what it had when it was cut: the FTS hit (vn4rz.37, moved here from B1).
        expect(hitsOf(r.body).map((h) => h.file)).toContain("alpha/ferry.md");
        const [t] = await s.timings();
        expect(t!.stages.vec_legs).toBeDefined(); // the scan the budget cut really ran
        expect(t!.counts.query_budget_expired).toBe(1);
        expect(t!.counts.vec_deadline_expired).toBe(0);
      },
    );
  });

  test("B5: a vector deadline tighter than the budget keeps its own reason and count", async () => {
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: "20000",
        CLAWMEM_QUERY_VEC_DEADLINE_MS: "1000",
        CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "3000",
      },
      async (s) => {
        const r = await s.post(Q_BLOCK);
        expect(r.status).toBe(200);
        expect(r.body.degraded_reason).toBe("vec_deadline_expired");
        // FTS ran beside the scan that was cut, and its hit stays (vn4rz.37, moved here from B1).
        expect(hitsOf(r.body).map((h) => h.file)).toContain("alpha/ferry.md");
        const [t] = await s.timings();
        expect(t!.counts.vec_deadline_expired).toBe(1);
        expect(t!.counts.query_budget_expired).toBe(0);
      },
    );
  });

  test("B6: the budget counts from arrival: a request read late is answered without running", async () => {
    // Headers at t=0, body at t=3000, budget 1500. Measured from the handler call (the body read)
    // the budget would be whole and the pipeline would run; from arrival it is already spent.
    rerankCalls = 0;
    await withServe({ CLAWMEM_QUERY_BUDGET_MS: "1500" }, async (s) => {
      const r = await s.postSlowBody(Q_RERANK, 3000);
      expect(r.status).toBe(200);
      expect(r.body.degraded).toBe(true);
      expect(r.body.degraded_reason).toBe("query_budget_expired");
      expect(hitsOf(r.body)).toEqual([]);
      expect(rerankCalls).toBe(0);
      const [t] = await s.timings();
      expect(t!.counts.query_budget_unstarted).toBe(1);
      expect(t!.counts.vec_legs).toBeUndefined();
    });
  });

  test("B7: a budget spent during FTS is cut there: no FTS hits, vector stage and rerank skipped, still a 200", async () => {
    // FTS runs in a worker (vn4rz.135), so the budget cuts the stall instead of waiting it out.
    // The budget's clock starts when FTS does (r4qjk.836): timed from arrival, a throttled host spent
    // the 600 ms before the FTS worker started, so the stall was never the thing the budget cut.
    rerankCalls = 0;
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: "600",
        CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "fts",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MS: "4000",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MATCH: "cutoffprobe",
      },
      async (s) => {
        const r = await s.post(Q_RERANK);
        expect(r.status).toBe(200);
        console.error(`[B7] reply at ${Math.round(r.ms)} ms (stall 4000 ms)`);
        expect(r.body.degraded).toBe(true);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        expect(hitsOf(r.body)).toEqual([]);
        expect(rerankCalls).toBe(0);
        const [t] = await s.timings();
        expect(t!.counts.query_budget_expired).toBe(1);
        expect(t!.counts.fts_cut).toBe(1);
        expect(t!.counts.vec_legs).toBe(0);
        expect(t!.counts.query_budget_unstarted).toBeUndefined();
        expect(t!.stages.fts).toBeDefined();
        expect(await s.log()).toContain("fts worker started");
      },
    );
  });

  test("A: FTS stalled 5000 ms inside the worker: A is cut there, B (sent at t=1000) is stamped on arrival while A's stall is on and is cut in its own FTS; both counted", async () => {
    // The clock starts with each request's own FTS, and there is no grace answer (vn4rz.37). Timed from
    // arrival, A had 1000 ms to build its cut reply: past that A was answered by the grace backstop, and B,
    // sent 1000 ms after A, had spent its budget in the queue and never started. That a budget counts from
    // arrival is B6's to prove; this test proves that the arrival is stamped while FTS is stalled.
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: "2000",
        CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "fts",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MS: "5000",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MATCH: "cutoffprobe",
        ...NO_GRACE,
      },
      async (s) => {
        const t0 = performance.now();
        const a = s.post(Q_RERANK);
        await sleep(1000);
        const bSentAt = performance.now() - t0;
        const bReply = s.post(Q_RERANK);
        // B has reached the serve once later requests are answered, one after the other, however slow the host is.
        for (let i = 0; i < 3; i++) await s.health();
        const bThereAt = performance.now() - t0;
        const b = await bReply;
        const ra = await a;
        const timings = await s.timings();
        expect(timings.length).toBe(2);
        const [tA, tB] = timings;
        // The serve's own reading: B's pipeline started (right after A's) this long after B arrived. A's
        // FTS ended this long after A arrived, so B waited at least that minus the moment B was there. A
        // stamp made late (after the stall, or at B's turn) reads about 0. A slow host only makes the
        // expected wait shorter; half of it separates the two.
        const aFtsEnd = tA!.counts.query_queue_wait_ms! + (tA!.stages.fts!.start_ms - tA!.startup_ms) + tA!.stages.fts!.ms;
        expect(tB!.counts.query_queue_wait_ms).toBeGreaterThanOrEqual((aFtsEnd - bThereAt) / 2);
        expect(bSentAt).toBeGreaterThanOrEqual(900); // B really was sent while A's stall was on
        // The bug: FTS on the main thread cannot be cut, so A answers after the whole stall with
        // fts_cut 0 and B, read only after the stall, starts its clock late. Both are asserted
        // as counts; latency is telemetry (ADR-0213).
        console.error(`[A] A ${Math.round(ra.ms)} ms, B ${Math.round(b.ms)} ms (sent at ${Math.round(bSentAt)} ms, there at ${Math.round(bThereAt)} ms, waited ${tB!.counts.query_queue_wait_ms} ms)`);
        expect(ra.status).toBe(200);
        expect(b.status).toBe(200);
        for (const r of [ra, b]) {
          expect(r.body.degraded).toBe(true);
          expect(r.body.degraded_reason).toBe("query_budget_expired");
        }
        for (const t of timings) {
          expect(t.counts.query_budget_expired).toBe(1);
          expect(t.counts.fts_cut).toBe(1);
          expect(t.counts.query_budget_grace).toBeUndefined(); // cut in the worker, not the backstop
        }
      },
    );
  });

  test("L: an expansion lex leg runs in the FTS worker under the budget: a stalled lex leg is cut, counted, and the reply keeps the vector hits", async () => {
    // Only the lex leg's text carries the stall match, so the original query's FTS is fast. The
    // seam stalls inside the worker alone: a lex leg on the main thread would never stall, and
    // fts_cut would stay 0. The clock starts when the original vector leg has its hits (vn4rz.37): timed
    // from arrival, a cold serve on a slow host spent the budget before the original legs had answered.
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: "3000",
        CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "vec_leg",
        ...NO_GRACE,
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MS: "9000",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MATCH: "lexstall",
      },
      async (s) => {
        const r = await s.post(Q_LEX);
        expect(r.status).toBe(200);
        console.error(`[L] reply at ${Math.round(r.ms)} ms (stall 9000 ms)`);
        expect(r.body.degraded).toBe(true);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        expect(hitsOf(r.body).length).toBeGreaterThan(0); // the original query's legs answered
        const [t] = await s.timings();
        expect(t!.counts.lex_legs).toBe(1);
        expect(t!.counts.vec_legs).toBe(1);
        expect(t!.counts.fts_cut).toBe(1);
        expect(t!.counts.query_budget_expired).toBe(1);
      },
    );
  });

  test("S: FTS shed at the worker cap with budget left is degraded and counted, and the vector stage still answers", async () => {
    // Three cut statements stay running in abandoned threads (the cap), so the next request is shed.
    // The clock starts when the original vector leg is done (vn4rz.37), so the three cuts land in the
    // stalled lex leg and the vector stage of the shed request has no limit to beat: timed from
    // arrival, that stage had to finish within the budget, and on a slow host it did not.
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: "1000",
        CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "vec_leg",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MS: "30000",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_STALL_MATCH: "lexstall",
        ...NO_GRACE,
      },
      async (s) => {
        await s.post(Q_OK); // warm: store, vector worker
        for (let i = 0; i < 3; i++) {
          const cut = await s.post(Q_LEX);
          expect(cut.body.degraded_reason).toBe("query_budget_expired");
        }
        const r = await s.post(Q_OK);
        expect(r.status).toBe(200);
        expect(r.body.degraded).toBe(true);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        // Shed, not cut: the vector stage ran and found the vault's documents.
        expect(hitsOf(r.body).length).toBeGreaterThan(0);
        const t = (await s.timings()).at(-1)!;
        expect(t.counts.fts_shed).toBe(1);
        expect(t.counts.fts_cut).toBe(0);
        expect(t.counts.vec_legs).toBeGreaterThanOrEqual(1);
        expect(t.counts.query_budget_expired).toBe(1);
        expect(await s.log()).toContain("fts shed: 3 abandoned");
      },
    );
  });

  test("B8: a failed vector leg stays the reply's reason when the budget also cuts the request", async () => {
    // A directory as the seam's log path makes every worker leg throw a plain (non-fatal) error.
    // Rerank then outlasts the budget. The hook counts vec_leg_failed toward its DOWN streak, so
    // the reply must keep it; the timing row counts both reasons.
    // The leg must fail before the budget runs out. Timed from arrival, a slow vector worker ate the
    // budget first on a loaded host (vn4rz.135 F9 at 2000 ms; at 4000 ms under CPUQuota=15%,
    // r4qjk.794), so the clock starts when rerank does: the leg has failed by then on any host.
    rerankDelayMs = 9000;
    try {
      await withServe(
        { CLAWMEM_QUERY_BUDGET_MS: "2000", CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "rerank", CLAWMEM_VEC_SCAN_TEST_LOG: ROOT },
        async (s) => {
          // Cold start must not eat the budget before the vector stage runs: warm with a fast rerank.
          rerankDelayMs = 0;
          await s.post(Q_OK);
          rerankDelayMs = 9000;
          const r = await s.post(Q_LEG);
          expect(r.status).toBe(200);
          expect(r.body.degraded).toBe(true);
          expect(r.body.degraded_reason).toBe("vec_leg_failed");
          expect(hitsOf(r.body).length).toBeGreaterThan(0);
          const t = (await s.timings()).at(-1)!;
          expect(t.counts.vec_leg_failed).toBe(1);
          expect(t.counts.query_budget_expired).toBe(1);
        },
      );
    } finally {
      rerankDelayMs = 0;
    }
  });

  test("B9: a failed vector leg alone is vec_leg_failed with no budget cut counted", async () => {
    await withServe(
      { CLAWMEM_QUERY_BUDGET_MS: "20000", CLAWMEM_VEC_SCAN_TEST_LOG: ROOT },
      async (s) => {
        const r = await s.post(Q_LEG);
        expect(r.body.degraded_reason).toBe("vec_leg_failed");
        const [t] = await s.timings();
        expect(t!.counts.vec_leg_failed).toBe(1);
        expect(t!.counts.query_budget_expired).toBe(0);
      },
    );
  });

  test("B10: an FTS worker that fails falls back to the main thread: a 200 with the FTS hits, not an error, counted", async () => {
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: "60000",
        CLAWMEM_QUERY_BUDGET_TEST_FTS_FAIL_MATCH: "cutoffprobe",
      },
      async (s) => {
        const r = await s.post(Q_RERANK);
        expect(r.status).toBe(200);
        expect(hitsOf(r.body).map((h) => h.file)).toContain("alpha/ferry.md");
        const [t] = await s.timings();
        expect(t!.counts.fts_worker_failed).toBe(1);
        expect(t!.counts.fts_cut).toBe(0);
      },
    );
  });

  // vn4rz.140: the rerank cache flush and the expansion cache write ran on the main handle with a
  // 5 s busy_timeout. Another connection holding the write lock froze the main thread for all of
  // it: the budget timer and the next request's arrival stamp could not run. They are best-effort
  // writes, so with a budget they wait briefly and are dropped, and the drop is counted.
  const cacheRows = () => {
    const db = new Database(DB, { readonly: true });
    try {
      return (db.prepare("SELECT count(*) AS n FROM llm_cache").get() as { n: number }).n;
    } finally {
      db.close();
    }
  };
  /** A second connection takes the vault's write lock, as a long ingest or a backup would. */
  const holdWriteLock = () => {
    const db = new Database(DB);
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN IMMEDIATE");
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      db.exec("ROLLBACK");
      db.close();
    };
  };

  test("W: the vault's write lock held while two requests overlap: both answer whole, the dropped cache writes are counted, neither reply is degraded", async () => {
    // A budget no loaded host can spend: expiry here would be load, not the write. How long a
    // dropped write waits is pinned deterministically by the guardedCacheWrite unit test (the
    // handle's busy_timeout is the guard's window while the write runs); this end-to-end half
    // proves what that bounded wait buys, with no latency as a pass/fail bound (ADR-0213,
    // r4qjk.788): with the old 5 s busy_timeout the writes were not counted as dropped at all.
    const D = 600_000;
    let release = () => {};
    try {
      await withServe({ CLAWMEM_QUERY_BUDGET_MS: BUDGET(D) }, async (s) => {
        await s.post(Q_WARM); // cold start (store, workers) is not what this test is about
        release = holdWriteLock();
        const rowsBefore = cacheRows();
        const t0 = performance.now();
        const a = s.post(Q_W1);
        await sleep(1000); // B is sent while A is in flight, whatever A's own pace
        const bSentAt = performance.now() - t0;
        const b = await s.post(Q_W2);
        const ra = await a;
        release();
        // Telemetry for the record, never asserted against a bound.
        console.error(`[W] A ${Math.round(ra.ms)} ms, B ${Math.round(b.ms)} ms (sent at ${Math.round(bSentAt)} ms); A body ${Array.isArray(ra.body) ? "array" : JSON.stringify(ra.body.degraded_reason)}, B body ${Array.isArray(b.body) ? "array" : JSON.stringify(b.body.degraded_reason)}`);
        expect(bSentAt).toBeGreaterThanOrEqual(900);
        expect(ra.status).toBe(200);
        expect(b.status).toBe(200);
        // The writes were dropped, not made: the held lock was still there when they tried.
        expect(cacheRows()).toBe(rowsBefore);
        // A complete answer that only skipped a cache write is not a degraded one.
        for (const r of [ra, b]) {
          expect(Array.isArray(r.body)).toBe(true);
          expect(hitsOf(r.body).length).toBeGreaterThan(0);
        }
        const timings = await s.timings();
        const [, tA, tB] = timings; // [0] is the warm-up
        expect(timings.length).toBe(3);
        for (const t of [tA!, tB!]) {
          expect(t.counts.cache_write_dropped).toBe(1);
          expect(t.counts.query_budget_expired).toBe(0);
        }
        expect(await s.log()).toContain("cache write dropped");
      });
    } finally {
      release();
    }
  });

  test("W2: a dropped write leaves the result identical to a landed one; the counter is 0 without contention; the next uncontended query writes the cache", async () => {
    let release = () => {};
    try {
      await withServe({ CLAWMEM_QUERY_BUDGET_MS: BUDGET(20_000) }, async (s) => {
        await s.post(Q_WARM);
        const shape = (r: Reply) => hitsOf(r.body).map((h) => `${h.file}:${h.searchScore}`);
        // Contended: the rerank scores are computed, returned, and not stored.
        release = holdWriteLock();
        const rows0 = cacheRows();
        const dropped = await s.post(Q_W3);
        expect(cacheRows()).toBe(rows0);
        release();
        // Uncontended, the same query: the cache is still cold for it, so the rerank is live again.
        const landed = await s.post(Q_W3);
        const rows1 = cacheRows();
        expect(rows1).toBeGreaterThan(rows0);
        // The same ranking and the same scores, whether or not the write landed.
        expect(shape(dropped).length).toBeGreaterThan(0);
        expect(shape(landed)).toEqual(shape(dropped));
        expect(Array.isArray(dropped.body)).toBe(true);
        expect(Array.isArray(landed.body)).toBe(true);
        // And now the stored scores replay: a third run reads them and writes nothing more.
        const replay = await s.post(Q_W3);
        expect(shape(replay)).toEqual(shape(dropped));
        expect(cacheRows()).toBe(rows1);
        const [, tDropped, tLanded, tReplay] = await s.timings();
        expect(tDropped!.counts.cache_write_dropped).toBe(1);
        expect(tLanded!.counts.cache_write_dropped).toBe(0);
        expect(tReplay!.counts.cache_write_dropped).toBe(0);
        for (const t of [tDropped!, tLanded!, tReplay!]) expect(t.counts.query_budget_expired).toBe(0);
        expect(await s.log()).toContain("cache write dropped");
      });
    } finally {
      release();
    }
  });

  test("W3: a cache write that carries the request past its budget flags query_budget_expired and counts the stalled write", async () => {
    // The seam blocks inside the guarded write alone, so only that write can end the budget. The budget
    // is wide because at load 27 a 1500 ms one ran out in FTS first: degraded, correctly, with no hits.
    // Its clock starts with rerank (vn4rz.37), so only the fake's answer lies between it and the write.
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: BUDGET(6000),
        CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "rerank",
        ...NO_GRACE,
        CLAWMEM_QUERY_BUDGET_TEST_CACHE_WRITE_STALL_MS: "7000",
      },
      async (s) => {
        await s.post(Q_WARM);
        const r = await s.post(Q_W4);
        expect(r.status).toBe(200);
        expect(r.body.degraded).toBe(true);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        expect(hitsOf(r.body).length).toBeGreaterThan(0); // complete answer, only late
        const t = (await s.timings()).at(-1)!;
        expect(t.counts.query_budget_expired).toBe(1);
        expect(t.counts.cache_write_stalled).toBe(1);
        expect(t.counts.cache_write_dropped).toBe(0);
        expect(t.counts.cache_write_ms).toBeGreaterThanOrEqual(6900);
        expect(await s.log()).toContain("cache write stalled");
      },
    );
  });

  test("G: a request held past budget + grace by dispose answers once, with its hits and one labelled row", async () => {
    // vn4rz.136: this answered hits: [] and wrote two rows, one falsely unstarted and one healthy.
    // The wait outlasts the stall, because a pipeline row can only appear after dispose ends.
    // The clock starts with rerank (vn4rz.37): from arrival, a cold serve had to build its hits by then.
    const budgetMs = 3000;
    const stallMs = 8000;
    await withServe(
      {
        CLAWMEM_QUERY_BUDGET_MS: String(budgetMs),
        CLAWMEM_QUERY_BUDGET_TEST_CLOCK_STAGE: "rerank",
        CLAWMEM_QUERY_BUDGET_TEST_DISPOSE_STALL_MS: String(stallMs),
      },
      async (s) => {
        const r = await s.post(Q_OK);
        expect(r.status).toBe(200);
        console.error(`[G] reply at ${Math.round(r.ms)} ms (budget ${budgetMs} ms, stall ${stallMs} ms)`);
        expect(r.body.degraded).toBe(true);
        expect(r.body.degraded_reason).toBe("query_budget_expired");
        expect(hitsOf(r.body).length).toBeGreaterThan(0);
        await sleep(stallMs);
        const rows = await s.timings();
        expect(rows.length).toBe(1);
        expect(rows[0]!.counts.query_budget_grace).toBe(1);
        expect(rows[0]!.counts.query_budget_expired).toBe(1);
        expect(rows[0]!.counts.query_budget_unstarted).toBeUndefined();
      },
    );
  });

  test("C: env unset is today's behaviour: bare array, no budget count, requests serialize", async () => {
    await withServe({ CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "1500" }, async (s) => {
      const t0 = performance.now();
      const replies = await Promise.all([s.post(Q_BLOCK), s.post(Q_BLOCK)]);
      for (const r of replies) {
        expect(r.status).toBe(200);
        expect(Array.isArray(r.body)).toBe(true);
      }
      // Two blocked scans, one at a time: the second waits its turn, as before.
      expect(performance.now() - t0).toBeGreaterThanOrEqual(3000);
      const timings = await s.timings();
      for (const t of timings)
        expect(Object.keys(t.counts).sort()).toEqual(["lex_legs", "query_queue_wait_ms", "vec_legs"]);
      // No budget: FTS stayed on the main thread and no FTS worker was ever started (vn4rz.135).
      expect(await s.log()).not.toContain("fts worker started");
    });
  });
});
