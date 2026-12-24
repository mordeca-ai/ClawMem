import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  isWorkerLoadedMessage,
  WORKER_LOADED_MESSAGE,
  WorkerLoadGuard,
} from "../../src/worker-load-guard.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

/**
 * master-harness-vn4rz.135 — a worker is never terminated while it is still loading (Bun 1.3.13
 * panics the process: exit 132, SavedSourceMap.putValue). Deterministic: a fake worker counts the
 * terminate calls that reach it, and the test chooses when the loaded signal, an error or a close
 * arrives.
 */

class FakeWorker {
  terminateCalls = 0;
  private closers: (() => void)[] = [];
  terminate() {
    this.terminateCalls++;
  }
  addEventListener(_: "close", fn: () => void) {
    this.closers.push(fn);
  }
  exit() {
    for (const fn of this.closers) fn();
  }
}

describe("WorkerLoadGuard", () => {
  it("does not forward a terminate that arrives before the worker has loaded", () => {
    const w = new FakeWorker();
    const g = new WorkerLoadGuard(w);
    g.terminate();
    g.terminate();
    expect(w.terminateCalls).toBe(0);
    expect(g.isDeferred).toBe(true);
    expect(g.isSettled).toBe(false);
  });

  it("forwards the held terminate exactly once when the loaded signal arrives", () => {
    const w = new FakeWorker();
    const g = new WorkerLoadGuard(w);
    g.terminate();
    expect(g.observe(WORKER_LOADED_MESSAGE)).toBe(true);
    expect(w.terminateCalls).toBe(1);
    g.observe(WORKER_LOADED_MESSAGE);
    g.terminate();
    expect(w.terminateCalls).toBe(1);
    expect(g.isDeferred).toBe(false);
  });

  it("terminates a loaded worker at once", () => {
    const w = new FakeWorker();
    const g = new WorkerLoadGuard(w);
    g.observe(WORKER_LOADED_MESSAGE);
    g.terminate();
    expect(w.terminateCalls).toBe(1);
  });

  it("a close before the load settles it without any later terminate", () => {
    const w = new FakeWorker();
    const g = new WorkerLoadGuard(w);
    g.terminate();
    w.exit();
    expect(g.isSettled).toBe(true);
    g.observe(WORKER_LOADED_MESSAGE);
    g.terminate();
    expect(w.terminateCalls).toBe(0);
  });

  it("a load error settles it and releases the held terminate", () => {
    const w = new FakeWorker();
    const g = new WorkerLoadGuard(w);
    g.terminate();
    g.failed();
    expect(w.terminateCalls).toBe(1);
  });

  it("does not wait on a clock: a long-held terminate stays held", async () => {
    const w = new FakeWorker();
    const g = new WorkerLoadGuard(w);
    g.terminate();
    await new Promise((r) => setTimeout(r, 120));
    expect(w.terminateCalls).toBe(0);
  });

  it("consumes only the loaded signal: replies and look-alikes pass through", () => {
    const g = new WorkerLoadGuard(new FakeWorker());
    expect(g.observe({ id: 1, ok: true, results: [] })).toBe(false);
    expect(g.observe({ id: 0, ok: true, results: null })).toBe(false);
    expect(g.observe(null)).toBe(false);
    expect(g.observe("loaded")).toBe(false);
    expect(g.isSettled).toBe(false);
    expect(isWorkerLoadedMessage(WORKER_LOADED_MESSAGE)).toBe(true);
    // Replies carry an id; the signal has none, so no pending request can match it.
    expect("id" in WORKER_LOADED_MESSAGE).toBe(false);
  });
});

describe("a worker cut during load, on a real Worker", () => {
  // The terminate is held until the loaded signal. The leg already queued on the worker can start
  // first, and terminate does not stop a thread inside a blocking call: that thread must not hold
  // the process open. The host forces that order by events, not by time (ADR-0213): it asks for the
  // terminate while the worker loads, then blocks its own thread until the scan has started, so it
  // can see the loaded signal only after that. It used to block for 2 s and hope the scan had
  // started by then; on a busy host it had not (master-harness-vn4rz.37).
  // A guard that does not let go is RED, not a hang: unreffed ticks count turns of an event loop
  // that should have ended, and the host exits with its own code.
  it("does not hold the process open for the scan the worker started first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "load-guard-"));
    const guardPath = resolve(
      import.meta.dir,
      "../../src/worker-load-guard.ts",
    );
    const started = join(dir, "scan-started");
    const failed = join(dir, "load-failed");
    try {
      writeFileSync(
        join(dir, "w.ts"),
        `import { writeFileSync } from "node:fs";
         import { postWorkerLoaded } from ${JSON.stringify(guardPath)};
         self.onmessage = () => {
           writeFileSync(${JSON.stringify(started)}, "1");
           Bun.sleepSync(3_600_000); // an hour: the host can only exit by not waiting for it
         };
         try { postWorkerLoaded(); } catch (e) { writeFileSync(${JSON.stringify(failed)}, String(e)); throw e; }`,
      );
      writeFileSync(
        join(dir, "host.ts"),
        `import { existsSync } from "node:fs";
         import { WorkerLoadGuard } from ${JSON.stringify(guardPath)};
         const fail = (code, why) => { console.error(why); process.exit(code); };
         const w = new Worker(${JSON.stringify(join(dir, "w.ts"))});
         let cuts = 0;
         const cut = w.terminate.bind(w);
         w.terminate = () => { cuts++; return cut(); };
         const g = new WorkerLoadGuard(w);
         w.onmessage = (ev) => {
           if (!g.observe(ev.data)) return;
           let turns = 200; // far more than the none an event loop with nothing left takes
           setInterval(() => { if (--turns === 0) fail(3, "the worker holds the process open"); }, 1).unref();
         };
         w.postMessage("leg");
         g.terminate();
         if (cuts !== 0) fail(4, "terminated while the worker was loading");
         while (!existsSync(${JSON.stringify(started)})) {
           if (existsSync(${JSON.stringify(failed)})) fail(5, "the worker could not say that it had loaded");
           Bun.sleepSync(5);
         }`,
      );
      const t0 = performance.now();
      const proc = Bun.spawn([process.execPath, join(dir, "host.ts")], {
        stdout: "ignore",
        stderr: "pipe",
      });
      const stderr = new Response(proc.stderr).text();
      const code = await proc.exited;
      expect(code, await stderr).toBe(0);
      expect(existsSync(started)).toBe(true); // the control: the scan did start before the loaded signal was seen
      console.error(`[worker-load-guard] host exited after ${Math.round(performance.now() - t0)} ms`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
