import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, expandQueryCacheKey, FatalVectorError } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import {
  runVecStageWithDeadline,
  VEC_DEADLINE_MAX_ABANDONED,
  VecDeadlineLegs,
  vecDeadlineMs,
  type VecDeadlinePool,
} from "../../src/vec-deadline.ts";
import { fakeEmbedVector, goldenRerankScore } from "../helpers/fake-embed-server.ts";

/**
 * master-harness-vn4rz.131 — a deadline on the hybrid query's vector legs.
 *
 * Unit half: the deadline owner with a fake pool (no timing beyond a short timer).
 * End-to-end half: the real `clawmem serve` in a subprocess, on a throwaway vault. The delay is
 * injected by src/vec-scan-test-seam.ts: a native sleep on the thread about to scan, which also
 * logs which thread that was. So "stays in process" and "never falls back in process" are read off
 * that log, and no test here depends on how loaded the host is.
 */

// No per-test wall clock (ADR-0213, master-harness-r4qjk.788). The serve tests below loop until an
// observable thing happens (a scan logged, a query no longer shed, a healthy serve), so a test
// that stops making progress hangs and the outer runner's liveness check names it; a fixed
// budget here only measured how loaded the host was.
setDefaultTimeout(0);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type FakePool = VecDeadlinePool & { closes: number; exits: Array<() => void>; legs: string[] };

function fakePool(run: (q: string) => Promise<unknown> = async () => []): FakePool {
  const pool: FakePool = {
    size: 1,
    closes: 0,
    exits: [],
    legs: [],
    warm: async () => {},
    close: () => {
      pool.closes++;
    },
    closeTracked: () => {
      pool.closes++;
      return [new Promise<void>((resolve) => pool.exits.push(resolve))];
    },
    runLegOn: async (q) => {
      pool.legs.push(q);
      return (await run(q)) as never;
    },
    runLegScoped: async (q) => {
      pool.legs.push(q);
      return (await run(q)) as never;
    },
    releaseScoped: () => {},
  };
  return pool;
}

const never = () => new Promise<never>(() => {});

describe("vecDeadlineMs", () => {
  it("is off for unset, empty, zero and anything not a plain integer", () => {
    for (const v of [undefined, "", "  ", "0", "-1", "1.5", "4500ms", "soon"]) {
      expect(vecDeadlineMs({ CLAWMEM_QUERY_VEC_DEADLINE_MS: v })).toBe(0);
    }
  });
  it("parses a positive integer", () => {
    expect(vecDeadlineMs({ CLAWMEM_QUERY_VEC_DEADLINE_MS: " 4500 " })).toBe(4500);
  });
});

describe("VecDeadlineLegs", () => {
  it("returns the value in time and keeps the same pool for the next query", async () => {
    const pools: FakePool[] = [];
    const legs = new VecDeadlineLegs({
      createPool: () => {
        const p = fakePool();
        pools.push(p);
        return p;
      },
    });
    expect(await legs.run(1000, async () => "fine")).toEqual({ status: "ok", value: "fine" });
    expect(await legs.run(1000, async () => "again")).toEqual({ status: "ok", value: "again" });
    expect(pools).toHaveLength(1);
    expect(pools[0]!.closes).toBe(0);
  });

  it("on expiry retires the pool, and the next query gets a new one", async () => {
    const pools: FakePool[] = [];
    const legs = new VecDeadlineLegs({
      createPool: () => {
        const p = fakePool();
        pools.push(p);
        return p;
      },
    });
    expect(await legs.run(5, never)).toEqual({ status: "expired" });
    expect(pools[0]!.closes).toBe(1);
    expect(await legs.run(1000, async () => "recovered")).toEqual({
      status: "ok",
      value: "recovered",
    });
    expect(pools).toHaveLength(2);
    expect(pools[1]!.closes).toBe(0);
  });

  it("sheds once too many abandoned scans are running, and resumes as they exit", async () => {
    const pools: FakePool[] = [];
    const legs = new VecDeadlineLegs({
      createPool: () => {
        const p = fakePool();
        pools.push(p);
        return p;
      },
    });
    for (let i = 0; i < VEC_DEADLINE_MAX_ABANDONED; i++)
      expect((await legs.run(5, never)).status).toBe("expired");
    expect(legs.abandonedScans()).toBe(VEC_DEADLINE_MAX_ABANDONED);

    let started = false;
    const shed = await legs.run(1000, async () => {
      started = true;
      return "no";
    });
    expect(shed).toEqual({ status: "shed" });
    expect(started).toBe(false);
    const poolsWhenShed = pools.length;

    pools[0]!.exits[0]!();
    await sleep(0);
    expect(legs.abandonedScans()).toBe(VEC_DEADLINE_MAX_ABANDONED - 1);
    expect(await legs.run(1000, async () => "back")).toEqual({ status: "ok", value: "back" });
    expect(pools.length).toBe(poolsWhenShed + 1);
  });

  it("stops counting an abandoned worker whose close never arrives", async () => {
    let now = 1000;
    const legs = new VecDeadlineLegs({
      createPool: () => fakePool(),
      now: () => now,
      abandonedStaleMs: 500,
      maxAbandoned: 1,
    });
    await legs.run(5, never);
    expect((await legs.run(1000, async () => "x")).status).toBe("shed");
    now += 501;
    expect((await legs.run(1000, async () => "x")).status).toBe("ok");
  });

  it("restores a fatal vector error from a worker, with its class and message", async () => {
    const legs = new VecDeadlineLegs({ createPool: () => fakePool() });
    const fromWorker = Object.assign(new Error("Embedding model changed"), {
      fatalName: "VecReadModelMismatchError",
    });
    const caught = await legs
      .run(1000, async () => {
        throw fromWorker;
      })
      .catch((e) => e);
    expect(caught).toBeInstanceOf(FatalVectorError);
    expect(caught.name).toBe("VecReadModelMismatchError");
    expect(caught.message).toBe("Embedding model changed");
  });

  it("a non-fatal leg failure retires the pool and reports failed", async () => {
    const pools: FakePool[] = [];
    const legs = new VecDeadlineLegs({
      createPool: () => {
        const p = fakePool();
        pools.push(p);
        return p;
      },
    });
    const res = await legs.run(1000, async () => {
      throw new Error("Worker spawn failed");
    });
    expect(res.status).toBe("failed");
    expect(pools[0]!.closes).toBe(1);
  });

  it("keepWarm warms a worker at once and a fresh one after an expiry", async () => {
    const warmed: Array<string | undefined> = [];
    const legs = new VecDeadlineLegs({
      createPool: () => ({
        ...fakePool(),
        warm: async (_n: number, path?: string) => {
          warmed.push(path);
        },
      }),
    });
    legs.keepWarm("/vault.sqlite");
    expect(warmed).toEqual(["/vault.sqlite"]);
    await legs.run(5, never);
    expect(warmed).toEqual(["/vault.sqlite", "/vault.sqlite"]);
  });
});

describe("runVecStageWithDeadline", () => {
  const stage = (legs: VecDeadlineLegs, deadlineMs: number, expansion: Promise<string[]>) =>
    runVecStageWithDeadline({
      legs,
      deadlineMs,
      original: "orig",
      expansion,
      legsOf: (e: string[]) => e,
      legOn: (pool) => (q) => pool.runLegOn(q, { dbPath: "", model: "m", limit: 1 }),
      warm: 0,
    });

  it("keeps leg order when nothing expires", async () => {
    const pool = fakePool(async (q) => [q]);
    const res = await stage(
      new VecDeadlineLegs({ createPool: () => pool }),
      1000,
      Promise.resolve(["a", "b"]),
    );
    expect(res.degraded).toBeUndefined();
    expect(res.results as unknown).toEqual([["orig"], ["a"], ["b"]]);
  });

  it("drops the vector results but keeps an expansion that landed in time", async () => {
    const pool = fakePool(() => never());
    const res = await stage(
      new VecDeadlineLegs({ createPool: () => pool }),
      20,
      Promise.resolve(["a"]),
    );
    expect(res).toEqual({ expansion: ["a"], results: [], degraded: "vec_deadline_expired" });
  });

  it("keeps the original leg when it finished but the expansion is still in flight at the deadline", async () => {
    // vn4rz.134 finding 4: the original leg does not wait for the expansion, so it can be done by
    // the deadline; its scan used to be thrown away with the unfinished ones.
    const pool = fakePool(async (q) => [q]);
    const expansion = new Promise<string[]>(() => {});
    const res = await stage(new VecDeadlineLegs({ createPool: () => pool }), 30, expansion);
    expect(res.degraded).toBe("vec_deadline_expired");
    expect(res.expansion).toBeUndefined();
    expect(res.results as unknown).toEqual([["orig"]]);
  });

  it("does not wait for an expansion still in flight, nor start its legs when it lands", async () => {
    const pools: FakePool[] = [];
    let land!: (e: string[]) => void;
    const expansion = new Promise<string[]>((resolve) => {
      land = resolve;
    });
    const legs = new VecDeadlineLegs({
      createPool: () => {
        const p = fakePool(() => never());
        pools.push(p);
        return p;
      },
    });
    const res = await stage(legs, 20, expansion);
    expect(res).toEqual({ expansion: undefined, results: [], degraded: "vec_deadline_expired" });
    expect(pools[0]!.legs).toEqual(["orig"]);
    land(["late"]);
    await sleep(0);
    // The late leg asks the retired pool (the real one rejects it as closed), never a new pool.
    expect(pools).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// End to end: the real serve, on a throwaway vault
// ---------------------------------------------------------------------------------------------

const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const ROOT = mkdtempSync(join(tmpdir(), "clawmem-vec-deadline-"));
const DB = join(ROOT, "index.sqlite");
const SCAN_LOG = join(ROOT, "scan.log");
const LEG_LOG = join(ROOT, "leg.log");
const DIM = 512;
const MODEL = "fake-embed-a";
const BLOCKED = "zzblock"; // A query containing this word blocks in the seam.
const Q_OK = "orbital ferry schedule";
const Q_BLOCK = `orbital ferry schedule ${BLOCKED}`;
const Q_LIVE_OK = "orbital ferry liveone";
const Q_LIVE_BLOCK = `orbital ferry livetwo ${BLOCKED}`;

let fake: ReturnType<typeof Bun.serve>;
let fakeModel = MODEL;

function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedVault(): void {
  mkdirSync(join(ROOT, "alpha"), { recursive: true });
  mkdirSync(join(ROOT, "beta"), { recursive: true });
  writeFileSync(
    join(ROOT, "config.yaml"),
    [
      "collections:",
      "  alpha:",
      `    path: ${join(ROOT, "alpha")}`,
      '    pattern: "**/*.md"',
      "  beta:",
      `    path: ${join(ROOT, "beta")}`,
      '    pattern: "**/*.md"',
      "",
    ].join("\n"),
  );
  const store = createStore(DB);
  const now = new Date().toISOString();
  store.ensureVecTable(DIM);
  store.db.transaction(() => {
    // Three vec0 chunks of another collection, so `alpha` is a small share of the table and the
    // chunk-targeted scoped scan serves it.
    const r = mulberry(131);
    const fillerBody = "assorted planning notes";
    const fillerHash = hashContent(fillerBody);
    store.insertContent(fillerHash, fillerBody, now);
    store.insertDocument("beta", "filler.md", "Filler", fillerHash, now, now);
    const v = new Float32Array(DIM);
    for (let seq = 0; seq < 3100; seq++) {
      for (let i = 0; i < DIM; i++) v[i] = r() * 2 - 1;
      store.insertEmbedding(
        fillerHash,
        seq,
        seq,
        v,
        MODEL,
        now,
        "full",
        undefined,
        "beta/filler.md",
      );
    }
    const docs: Record<string, string> = {
      "ferry.md": `# Orbital ferry schedule ${BLOCKED}\n\nThe orbital ferry liveone livetwo departs every six hours.\n`,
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
    // Known at once (llm_cache hit, no expansion): the path that used to run one leg in process.
    for (const q of [Q_OK, Q_BLOCK]) {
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
    CLAWMEM_VEC_SCAN_TEST_LOG: SCAN_LOG,
    CLAWMEM_VEC_LEG_TEST_LOG: LEG_LOG,
    CLAWMEM_VEC_SCAN_TEST_BLOCK_MATCH: BLOCKED,
    ...extra,
  };
}

const scanThreads = (): string[] => {
  try {
    return readFileSync(SCAN_LOG, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

/** Worker events from the leg seam (src/vec-scan-test-seam.ts): `warm` and `entry` lines. */
const legEvents = (event: "warm" | "entry"): number => {
  try {
    return readFileSync(LEG_LOG, "utf8")
      .split("\n")
      .filter((l) => l === event).length;
  } catch {
    return 0;
  }
};

type Timing = { counts: Record<string, number> };
type Hit = { file: string; searchScore: number };
type QueryBody = Hit[] | { degraded: boolean; degraded_reason: string; hits: Hit[] };

/**
 * A one-worker leg pool (master-harness-r4qjk.841). The serve's deadline pool has
 * CLAWMEM_QUERY_VEC_PARALLEL workers (default 4), and the deadline path runs every leg on a worker
 * for 1 as well, so this is still the path under test. The abandoned-scan count
 * (VecDeadlineLegs.retirePool) leaves out a worker still loading at the cut, and a leg queued on
 * one can start in the gap before its held terminate lands: with four slots a query's own warm
 * workers are such slots, and under CPU starvation their legs log `entry`, block and are never
 * counted, so "entries <= cap" and "one warm line per expiry" are not product guarantees there.
 * With one slot a leg can only be dispatched to the worker whose load was already observed, so every
 * leg that enters is counted and every `warm` line is the one worker the next post will land on.
 */
const ONE_SLOT = { CLAWMEM_QUERY_VEC_PARALLEL: "1" };

type Serve = {
  post: (query: string, collection?: string) => Promise<{ status: number; body: any; ms: number }>;
  /** `post`, once a loaded worker is waiting for it (see postWarm in withServe). */
  postWarm: (
    query: string,
    collection?: string,
  ) => Promise<{ status: number; body: any; ms: number }>;
  timings: () => Promise<Timing[]>;
};

/**
 * Post a blocked query until a leg has really reached the scan seam, and return that response.
 * Under load a leg can still be embedding at the deadline and die there, logging nothing, so one
 * expiry does not prove a scan started (master-harness-vn4rz.157). Every response must be degraded.
 * No attempt count and no deadline: the loop ends on the scan, and a serve that never reaches one
 * hangs for the outer runner's liveness check to name.
 */
async function expireAtScan(s: Serve, query: string, collection?: string) {
  for (;;) {
    const res = await s.postWarm(query, collection);
    expect(res.status).toBe(200);
    expect(res.body.degraded).toBe(true);
    if (scanThreads().length > 0) return res;
  }
}

async function withServe(
  extra: Record<string, string>,
  fn: (s: Serve) => Promise<void>,
): Promise<void> {
  writeFileSync(SCAN_LOG, "");
  writeFileSync(LEG_LOG, "");
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port as number;
  probe.stop(true);
  const proc = Bun.spawn(
    [process.execPath, "src/clawmem.ts", "serve", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: REPO_ROOT, env: serveEnv(extra), stdout: "ignore", stderr: "pipe" },
  );
  const stderr = new Response(proc.stderr).text();
  const base = `http://127.0.0.1:${port}`;
  try {
    // Wait for /health, or for the serve to exit without it (a crash, with its stderr in the
    // message). No deadline: a serve that is merely slow to start under load is still starting.
    let exitedEarly = false;
    void proc.exited.then(() => {
      exitedEarly = true;
    });
    for (;;) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        /* not listening yet */
      }
      if (exitedEarly) throw new Error(`serve exited before it became healthy: ${await stderr}`);
      await sleep(100);
    }
    let finished: string | undefined;
    const post: Serve["post"] = async (query, collection) => {
      const t0 = performance.now();
      const res = await fetch(`${base}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, limit: 5, ...(collection ? { collection } : {}) }),
      });
      const body = await res.json();
      return { status: res.status, body, ms: performance.now() - t0 };
    };
    // Each expiry retires the pool and warms the next worker (VecDeadlineLegs.keepWarm), so the
    // Nth warmed post waits for warm event N + 1 from the worker's own seam line. A worker booted
    // by the post itself is still loading at the deadline under CPU starvation, and a worker
    // that has not loaded counts as nothing abandoned and starts no scan (master-harness-r4qjk.841).
    // Observed, not slept for: no timeout and no attempt count, the wait ends on the warm line.
    // That is only exact with one slot (ONE_SLOT): a wider pool warms more workers per query, whose
    // lines would open the gate before the worker the leg lands on has loaded.
    let warmed = 0;
    await fn({
      post,
      postWarm: async (query, collection) => {
        if (extra.CLAWMEM_QUERY_VEC_PARALLEL !== "1") {
          throw new Error("postWarm counts one warm line per expiry: serve with ONE_SLOT");
        }
        const need = ++warmed;
        while (legEvents("warm") < need) await sleep(50);
        return post(query, collection);
      },
      timings: async () => {
        proc.kill(9);
        await proc.exited;
        finished ??= await stderr;
        return finished
          .split("\n")
          .filter((l) => l.includes("[query-timing]"))
          .map((l) => JSON.parse(l.slice(l.indexOf("{"))) as Timing);
      },
    });
  } finally {
    proc.kill(9);
    await proc.exited;
  }
}

const hitsOf = (body: QueryBody): Hit[] => (Array.isArray(body) ? body : body.hits);
const ranking = (body: QueryBody) => hitsOf(body).map((h) => [h.file, h.searchScore]);

beforeAll(() => {
  fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/v1/rerank")) {
        const rr = (await req.json()) as { documents: string[] };
        return Response.json({
          results: rr.documents.map((t, index) => ({
            index,
            relevance_score: goldenRerankScore(t),
          })),
        });
      }
      if (path.endsWith("/chat/completions")) {
        // A live LLM call: slow enough that the expansion is still in flight when the leg starts.
        await sleep(150);
        return Response.json({
          choices: [
            { message: { content: "lex: orbital ferry\nvec: orbital ferry departure times" } },
          ],
        });
      }
      if (path.endsWith("/v1/embeddings")) {
        const body = (await req.json()) as { input: string | string[] };
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return Response.json({
          data: inputs.map((t, index) => ({ embedding: fakeEmbedVector(t, DIM), index })),
          model: fakeModel,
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

// Positive control: VEC_DEADLINE_TEST_CONTROL=off turns the A1 case's deadline off, and it goes RED.
const A1_DEADLINE_MS = process.env.VEC_DEADLINE_TEST_CONTROL === "off" ? "0" : "500";
const A1_BLOCK_MS = "6000";

describe("clawmem serve POST /query under CLAWMEM_QUERY_VEC_DEADLINE_MS", () => {
  test("A1: a blocked scan returns FTS hits, flagged degraded, with no vector leg", async () => {
    await withServe(
      {
        CLAWMEM_QUERY_VEC_DEADLINE_MS: A1_DEADLINE_MS,
        CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: A1_BLOCK_MS,
      },
      async (s) => {
        const { status, body, ms } = await s.post(Q_BLOCK);
        // The latency is recorded, never a pass/fail bound (ADR-0213, r4qjk.788): "within the
        // deadline" is read off the outcome. The scan is blocked for 6 s, and the reply is the
        // serve's own `vec_deadline_expired` degraded answer with the FTS hits and no vector leg
        // (counts below); with the deadline off (the positive control) it is a plain array.
        console.error(
          `[A1] answered in ${Math.round(ms)} ms (deadline ${A1_DEADLINE_MS} ms, scan blocked ${A1_BLOCK_MS} ms)`,
        );
        expect(status).toBe(200);
        expect(body.degraded).toBe(true);
        expect(body.degraded_reason).toBe("vec_deadline_expired");
        expect(body.hits.map((h: Hit) => h.file)).toContain("alpha/ferry.md");
        const [timing] = await s.timings();
        expect(timing!.counts.vec_deadline_expired).toBe(1);
        expect(timing!.counts.vec_legs).toBe(0);
      },
    );
  });

  test("A2: env unset keeps the single leg in process, blocking, in the bare array shape", async () => {
    await withServe({ CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "1500" }, async (s) => {
      const { status, body, ms } = await s.post(Q_BLOCK);
      expect(status).toBe(200);
      expect(Array.isArray(body)).toBe(true);
      expect(ms).toBeGreaterThanOrEqual(1500);
      expect(scanThreads()).toEqual(["main"]);
      const [timing] = await s.timings();
      // No budget and no deadline: no budget or deadline counts, only the queue wait serve always stamps.
      expect(Object.keys(timing!.counts).sort()).toEqual([
        "lex_legs",
        "query_queue_wait_ms",
        "vec_legs",
      ]);
    });
  });

  test("A2: deadline 0 is the same as unset", async () => {
    await withServe({ CLAWMEM_QUERY_VEC_DEADLINE_MS: "0" }, async (s) => {
      const { body } = await s.post(Q_OK);
      expect(Array.isArray(body)).toBe(true);
      expect(scanThreads()).toEqual(["main"]);
    });
  });

  test("the ranking is the same with a deadline that does not expire, on every leg shape", async () => {
    const shapes: Array<[string, string?]> = [[Q_OK], [Q_OK, "alpha"], [Q_LIVE_OK]];
    const run = async (extra: Record<string, string>) => {
      const out: unknown[] = [];
      await withServe(extra, async (s) => {
        for (const [q, c] of shapes) {
          const { status, body } = await s.post(q, c);
          expect(status).toBe(200);
          expect(Array.isArray(body)).toBe(true);
          out.push(ranking(body));
        }
      });
      return out;
    };
    const on = await run({ CLAWMEM_QUERY_VEC_DEADLINE_MS: "60000" });
    expect(scanThreads().length).toBeGreaterThan(0);
    expect(scanThreads()).not.toContain("main");
    const off = await run({});
    expect((on[0] as unknown[]).length).toBeGreaterThan(0);
    expect(on).toEqual(off);
  });

  describe("A3: expiry never reruns the scan on the main thread", () => {
    // Long enough that the leg has embedded and reached the seam, far short of the block.
    const deadline = {
      ...ONE_SLOT,
      CLAWMEM_QUERY_VEC_DEADLINE_MS: "1500",
      CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "10000",
    };

    test("the single-leg shape", async () => {
      await withServe(deadline, async (s) => {
        await expireAtScan(s, Q_BLOCK);
        await sleep(600); // Long enough for a fallback leg to have embedded and reached the seam.
        expect(scanThreads().length).toBeGreaterThan(0);
        expect(scanThreads()).not.toContain("main");
      });
    });

    test("the scoped shape, which the chunk-targeted scan serves when nothing expires", async () => {
      // The fixture really does select the scoped path, off and on.
      await withServe({}, async (s) => {
        await s.post(Q_OK, "alpha");
        expect(scanThreads()).toEqual(["main"]);
        const [timing] = await s.timings();
        expect(timing!.counts.scope_scans).toBeGreaterThan(0);
      });
      await withServe({ CLAWMEM_QUERY_VEC_DEADLINE_MS: "60000" }, async (s) => {
        await s.post(Q_OK, "alpha");
        expect(scanThreads()).toEqual(["worker"]);
        const [timing] = await s.timings();
        expect(timing!.counts.scope_scans).toBeGreaterThan(0);
      });
      await withServe(deadline, async (s) => {
        const { body } = await expireAtScan(s, Q_BLOCK, "alpha");
        expect(body.hits.map((h: Hit) => h.file)).toContain("alpha/ferry.md");
        await sleep(600);
        expect(scanThreads().length).toBeGreaterThan(0);
        expect(scanThreads()).not.toContain("main");
      });
    });

    test("the live-expansion shape", async () => {
      await withServe(deadline, async (s) => {
        await expireAtScan(s, Q_LIVE_BLOCK);
        await sleep(600);
        expect(scanThreads().length).toBeGreaterThan(0);
        expect(scanThreads()).not.toContain("main");
      });
    });
  });

  test("A4: the next request after an expiry succeeds, with vector legs, on a working pool", async () => {
    await withServe(
      {
        ...ONE_SLOT,
        CLAWMEM_QUERY_VEC_DEADLINE_MS: "5000",
        CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "30000",
      },
      async (s) => {
        // Expire a query whose leg really reached the scan (a leg still embedding at the deadline
        // dies there and logs nothing, so one expiry does not prove a scan started).
        await expireAtScan(s, Q_BLOCK);
        // Then the next requests on the same serve. Whether one of them beats the deadline is the
        // host's business under load: an expired one is degraded and the pool is retried, with no
        // attempt count and no sleep. What this proves is that after an expiry a request does
        // come back whole, from a vector leg on a worker. A pool left broken by the expiry would
        // degrade every request and the loop would not end.
        let next = await s.post(Q_OK);
        while (!Array.isArray(next.body)) next = await s.post(Q_OK);
        expect(next.status).toBe(200);
        expect(hitsOf(next.body).length).toBeGreaterThan(0);
        const timing = (await s.timings()).at(-1)!;
        expect(timing.counts.vec_deadline_expired).toBe(0);
        expect(timing.counts.vec_legs).toBe(1);
      },
    );
    // The blocked scan, then at least the successful one, and none on the main thread.
    expect(scanThreads().length).toBeGreaterThanOrEqual(2);
    expect(scanThreads()).not.toContain("main");
  });

  test("abandoned scans are bounded: past the cap a query sheds without starting a scan", async () => {
    await withServe(
      {
        ...ONE_SLOT,
        CLAWMEM_QUERY_VEC_DEADLINE_MS: "1500",
        CLAWMEM_VEC_LEG_TEST_BLOCK_MS: "120000",
      },
      async (s) => {
        // The block is at leg entry, before the embed, and each post waits for a loaded worker
        // (master-harness-r4qjk.841). A leg then becomes an abandoned scan by being taken by a
        // worker, not by out-running the deadline through worker boot and embed: under CPU
        // starvation those outlast it, every leg died before the scan seam, nothing stayed
        // abandoned, the cap was never reached and the loop below never ended.
        // Expiry retires the pool, and a worker that was inside the block counts as abandoned until
        // its `close` (a block never ends here). The pool has one slot (ONE_SLOT), so a leg can only
        // be dispatched to the worker whose load was already observed: every leg that enters the
        // block is counted, and there is one per expiry. A wider pool does not guarantee that:
        // a slot still loading at the cut is not counted (VecDeadlineLegs.retirePool, closeTracked),
        // yet a leg queued on it still enters the block, so entries can exceed the cap there.
        // Assert the bound, not an exact count: the entry line can lag a counted leg, never lead it,
        // so past the cap no request starts another and the total never exceeds it.
        // Post until a shed. There is no deadline, and with shedding broken the loop never ends:
        // a hang the outer runner's liveness check names.
        let shed: Awaited<ReturnType<Serve["post"]>> | undefined;
        while (!shed) {
          const res = await s.postWarm(Q_BLOCK);
          if (res.body.degraded_reason === "vec_deadline_shed") shed = res;
          else expect(res.body.degraded_reason).toBe("vec_deadline_expired");
        }
        expect(shed).toBeDefined();
        expect(shed!.status).toBe(200);
        expect(shed!.body.hits.map((h: Hit) => h.file)).toContain("alpha/ferry.md");
        expect(legEvents("entry")).toBeLessThanOrEqual(VEC_DEADLINE_MAX_ABANDONED);
        expect(scanThreads()).toEqual([]); // the shed started no scan, and the blocked legs never reached one
        const timings = await s.timings();
        expect(timings.at(-1)!.counts.vec_deadline_shed).toBe(1);
      },
    );
  });

  test("an abandoned worker stops counting when its scan really ends", async () => {
    const blockMs = 4000;
    await withServe(
      {
        ...ONE_SLOT,
        CLAWMEM_QUERY_VEC_DEADLINE_MS: "1500",
        CLAWMEM_VEC_LEG_TEST_BLOCK_MS: String(blockMs),
      },
      async (s) => {
        // Count legs that really entered the block, not posts, and post each on a loaded worker
        // (master-harness-r4qjk.841): under load a leg posted to a booting worker dies unseen.
        while (legEvents("entry") < VEC_DEADLINE_MAX_ABANDONED) await s.postWarm(Q_BLOCK);
        // Then wait on the outcome, not a guess at how long the blocks and their `close` take:
        // once they end the count drops and a query gets to try. If an ended scan kept counting,
        // every query would shed until the stale cutoff, and the loop would not end.
        // Whether that query itself beats the deadline does not matter here.
        let back = await s.post(Q_OK);
        while (back.body.degraded_reason === "vec_deadline_shed") {
          await sleep(250);
          back = await s.post(Q_OK);
        }
        expect(back.status).toBe(200);
        expect(legEvents("entry")).toBeGreaterThan(VEC_DEADLINE_MAX_ABANDONED - 1);
      },
    );
  });

  test("a fatal vector error surfaces exactly as it does with the deadline off", async () => {
    fakeModel = "some-other-model";
    try {
      const run = async (extra: Record<string, string>) => {
        let out: { status: number; body: unknown } | undefined;
        await withServe(extra, async (s) => {
          out = await s.post(Q_OK);
        });
        return out!;
      };
      const off = await run({});
      const on = await run({ CLAWMEM_QUERY_VEC_DEADLINE_MS: "60000" });
      expect(off.status).toBe(500);
      expect(String((off.body as { error: string }).error)).toContain("clawmem embed --force");
      expect(on.status).toBe(off.status);
      expect(on.body).toEqual(off.body);
    } finally {
      fakeModel = MODEL;
    }
  });
});

describe("clawmem query (CLI) under the deadline", () => {
  it("prints the usual array, notes the drop on stderr, and exits without waiting for the scan", async () => {
    // The worker must be blocked natively when the deadline cuts, or "exits without waiting" proves
    // nothing. Whether a one-shot CLI gets a worker that far inside its deadline is the host's
    // business: under CPU starvation worker boot outlasts 5 s and the cut lands during load, with
    // nothing blocked. So run the CLI until a run's own leg-entry line shows the worker was blocked
    // at the cut (master-harness-r4qjk.841). Every run, observed or not, must still print the array
    // and exit 0; there is no attempt count, and a CLI that waited for the block would hang here.
    for (;;) {
      writeFileSync(SCAN_LOG, "");
      writeFileSync(LEG_LOG, "");
      const t0 = performance.now();
      const proc = Bun.spawn([process.execPath, "src/clawmem.ts", "query", Q_BLOCK, "--json"], {
        cwd: REPO_ROOT,
        env: serveEnv({
          ...ONE_SLOT, // one worker boots inside the 5 s, not four sharing the starved CPU
          CLAWMEM_QUERY_VEC_DEADLINE_MS: "5000",
          CLAWMEM_VEC_LEG_TEST_BLOCK_MS: "3600000", // an hour: the CLI can only finish by not waiting for it
        }),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);
      console.error(`[cli deadline] exited after ${Math.round(performance.now() - t0)} ms`);
      expect((JSON.parse(stdout) as Hit[]).map((h) => h.file)).toContain("alpha/ferry.md");
      expect(stderr).toContain("vec_deadline_expired");
      if (legEvents("entry") > 0) {
        expect(scanThreads()).toEqual([]); // blocked before the embed, so no scan ran
        return;
      }
    }
  });

  // vn4rz.135: a cut during worker load holds the terminate until the load ends, and the leg already
  // queued on that worker can start its scan first. That scan must not hold the CLI open either.
  it("exits without waiting for a scan when the deadline cuts during worker load", async () => {
    writeFileSync(SCAN_LOG, "");
    const t0 = performance.now();
    const proc = Bun.spawn([process.execPath, "src/clawmem.ts", "query", Q_BLOCK, "--json"], {
      cwd: REPO_ROOT,
      env: serveEnv({
        CLAWMEM_QUERY_VEC_DEADLINE_MS: "1",
        CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "3600000", // an hour: the CLI can only finish by not waiting for it
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    console.error(
      `[cli deadline during load] exited after ${Math.round(performance.now() - t0)} ms`,
    );
    expect((JSON.parse(stdout) as Hit[]).map((h) => h.file)).toContain("alpha/ferry.md");
    expect(stderr).toContain("vec_deadline_expired");
  });
});
