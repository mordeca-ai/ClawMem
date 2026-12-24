/**
 * PostgreSQL RERANKED READ-PATH integration tests (master-harness-2wx75 slice 6).
 *
 * Runs against the LIVE clawmem-pg cluster (127.0.0.1:5433) in a throwaway
 * schema, following tests/integration/pg-search-hybrid.test.ts exactly — same
 * `setPgSchema` knob, same skip-when-CLAWMEM_PG_URL-is-unset, same throwaway
 * schema, same obligation to prove the instrument can go RED.
 *
 * WHAT IS LIVE HERE AND WHAT IS NOT. The RETRIEVAL is live: two real arms, one
 * real client, one real fusion over real rows. The RERANKER IS STILL INJECTED
 * AND DETERMINISTIC, on purpose — src/pg/ never reads the
 * CLAWMEM_RERANK_URL / CLAWMEM_RERANK_API_KEY contract (ruling 5), so there is
 * nothing about a real cross-encoder that this module could get wrong; what
 * this tier can get wrong is the JOIN between the live fused rows and the
 * rerank stage. Specifically:
 *
 *  - the `file` key the reranker is handed is the live `filepath` the two arms
 *    computed independently, and the blend maps back onto THOSE rows. Off by a
 *    character and the unit tier — which builds both sides from one helper —
 *    stays green while every live document silently loses its rerank score.
 *  - the candidate TEXT is the live `body` column, not a fixture string. A
 *    read path that returned rows without `body` would make every live rerank
 *    a `"skipped-no-text"`; slice 5's arms do return it (src/pg/search.ts
 *    ~line 541) and this tier is what keeps that true.
 *  - the degrade-to-fusion contract has to hold over LIVE orderings, including
 *    the live degraded-arm cases.
 *
 * A live cross-encoder probe (yoshiee up / yoshiee down, real latency against
 * the 1800 ms hook clause) is a SEPARATE probe and deliberately not here: it
 * would test store.ts's rerank() and the GPU host, neither of which this
 * module contains.
 */

import { describe, it, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);
import pg from "pg";
import { createPgTestSchema, PG_TEST_SETUP_TIMEOUT_MS, type PgTestSchema } from "./pg-test-schema.ts";
import { closePool, toVectorLiteral } from "../../src/pg/client.ts";
import { setPgSchema } from "../../src/pg/config.ts";
import { type PgQueryable, type PgVecEmbedder } from "../../src/pg/search.ts";
import { pgSearchHybridDetailed, type PgHybridArms } from "../../src/pg/search-hybrid.ts";
import {
  pgSearchReranked,
  pgSearchRerankedDetailed,
  DEFAULT_PG_RERANK_DEADLINE_MS,
  PG_RERANK_MIN_BUDGET_MS,
  type PgReranker,
  type PgRerankStatus,
} from "../../src/pg/search-reranked.ts";

const URL_ = process.env.CLAWMEM_PG_URL;
const DIM = 8;
const VAULT_MODEL = "embeddinggemma";

const d = URL_ ? describe : describe.skip;

function atAngle(deg: number): number[] {
  const t = (deg * Math.PI) / 180;
  const v = new Array(DIM).fill(0);
  v[0] = Math.cos(t);
  v[1] = Math.sin(t);
  return v;
}

const embedder: PgVecEmbedder = {
  async embed() { return { embedding: atAngle(0), model: VAULT_MODEL }; },
};

type Fixture = { path: string; collection: string; title: string; body: string; angleDeg?: number };

/**
 * The same three-document experiment slice 5 used (so the live FUSED order is
 * already pinned by that suite's CONTROLs), plus two documents this slice
 * needs: an unembedded one for the live degraded-arm case, and one with an
 * EMPTY body for the live "skipped-no-text" case.
 */
const FIXTURES: Fixture[] = [
  { path: "lexical-only.md", collection: "research", title: "Zebrafish ledger",
    body: "Counted twice before dawn, with no other distinguishing terms." },
  { path: "vector-only.md", collection: "research", title: "Quiet notes",
    body: "Nothing here names the fish at all.", angleDeg: 0 },
  { path: "both.md", collection: "research", title: "Unremarkable log",
    body: "The zebrafish larvae were tallied and then set aside.", angleDeg: 30 },
  { path: "unembedded.md", collection: "drafts", title: "Zebrafish draft",
    body: "A zebrafish draft nobody has embedded yet." },
  // Body is the empty string, and it IS embedded — so the vec arm returns the
  // row and the rerank stage has a candidate with no text to rank.
  { path: "bodyless.md", collection: "hollow", title: "Hollow", body: "", angleDeg: 10 },
];

const P = (p: string, c = "research") => `${c}/${p}`;
const pathsOf = (rs: { displayPath: string }[]) => rs.map(r => r.displayPath);

/** A recording reranker; `score` is applied to the documents it was handed. */
function recording(
  score: (doc: { file: string; text: string }, i: number, n: number) => number,
  behaviour: { throws?: Error; empty?: boolean } = {},
) {
  const calls: { documents: { file: string; text: string }[]; timeoutMs?: number }[] = [];
  const reranker: PgReranker = async (_q, documents, opts) => {
    calls.push({ documents, ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
    if (behaviour.throws) throw behaviour.throws;
    if (behaviour.empty) return [];
    return documents.map((doc, i) => ({ file: doc.file, score: score(doc, i, documents.length) }));
  };
  return { reranker, calls };
}

/** Scores in REVERSE of the order handed in — an unambiguous, visible reordering. */
const reversing = () => recording((_d, i, n) => (i + 1) / n);

d("PG reranked read path", () => {
  let pool: pg.Pool;
  let schema: string;
  let harness: PgTestSchema | undefined;

  beforeAll(async () => {
    // vn4rz.73: guarded, single-transaction setup (tests/integration/pg-test-schema.ts).
    harness = createPgTestSchema({
      url: URL_!,
      prefix: "clawmem_reranktest",
      dim: DIM,
      seed: async (c) => {
        for (const [i, fx] of FIXTURES.entries()) {
          const hash = String(i).repeat(64).slice(0, 64);
          await c.query(`INSERT INTO content (hash, doc) VALUES ($1, $2)`, [hash, fx.body]);
          await c.query(
            `INSERT INTO documents (collection, path, title, hash, active) VALUES ($1, $2, $3, $4, true)`,
            [fx.collection, fx.path, fx.title, hash],
          );
          if (fx.angleDeg !== undefined) {
            await c.query(
              `INSERT INTO content_vectors (hash, seq, pos, model, embedding)
               VALUES ($1, 0, 0, $2, $3::vector)`,
              [hash, VAULT_MODEL, toVectorLiteral(atAngle(fx.angleDeg))],
            );
          }
        }
      },
    });
    ({ pool, schema } = harness);
    await harness.setup();
    setPgSchema(schema);
  }, PG_TEST_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.settled(); // a timed-out beforeAll finishes before anything is torn down
    setPgSchema(null);
    await closePool();
    await harness?.teardown(); // DROP SCHEMA … CASCADE + pool.end()
  });

  async function withSchema<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO ${schema}, public`);
      return await fn(c);
    } finally {
      c.release();
    }
  }

  /**
   * The call on a clock that stands still (vn4rz.37): the whole deadline is there for each arm and for
   * the rerank. On the real clock two live arms had to beat the 1500 ms default, which only this
   * host's speed decides. Postgres still gets its normal statement bounds. The tests about the
   * deadline move the clock themselves.
   */
  const stillClock = () => 0;
  const reranked = (query: string, opts: Record<string, unknown> = {}) =>
    withSchema(c => pgSearchRerankedDetailed(c, query, { collections: "research", embedder, now: stillClock, ...opts }));

  /** As `reranked`, but `leftMs` of the default deadline are left when the lexical arm has answered. */
  const rerankedWithLeft = (leftMs: number, query: string, opts: Record<string, unknown> = {}) =>
    withSchema((c) => {
      let clock = 0;
      const late: PgQueryable = {
        async query(text: string, values?: unknown[]) {
          const answer = await c.query(text, values);
          if (text.includes("ts_rank_cd")) clock = DEFAULT_PG_RERANK_DEADLINE_MS - leftMs;
          return answer as never;
        },
      };
      return pgSearchRerankedDetailed(late, query, { collections: "research", embedder, now: () => clock, ...opts });
    });

  // =========================================================================
  // CONTROL: the live fused order this slice is re-ordering
  // =========================================================================

  it("CONTROL: the live hybrid fuses to both.md, lexical-only.md, vector-only.md", async () => {
    const out = await withSchema(c =>
      pgSearchHybridDetailed(c, "zebrafish", { collections: "research", embedder }));
    expect(out.arms).toBe("vec+fts");
    expect(pathsOf(out.results)[0]).toBe(P("both.md"));
    expect(pathsOf(out.results)).toHaveLength(3);
  });

  // =========================================================================
  // THE LOAD-BEARING CASE
  // =========================================================================

  it("RERANKS the LIVE fused list, and the reranker sees live filepaths and live bodies", async () => {
    const rr2 = reversing();
    const out2 = await reranked("zebrafish", { reranker: rr2.reranker });
    expect(out2.rerank).toBe("applied");
    expect(rr2.calls).toHaveLength(1);

    // THE JOIN. The keys handed to the reranker are the arms' own live
    // `filepath` values — and the blend maps back onto exactly those rows, so
    // no document is lost and none is duplicated.
    const handed = rr2.calls[0]!.documents.map(doc => doc.file);
    expect(handed).toEqual(out2.hybrid.results.map(r => r.filepath));
    expect(new Set(handed).size).toBe(handed.length);
    expect(handed.every(f => f.startsWith("clawmem://research/"))).toBe(true);

    // LIVE BODY TEXT, not a fixture string: the read path really does carry
    // `body`, which is what makes reranking possible at all.
    const texts = rr2.calls[0]!.documents.map(doc => doc.text);
    expect(texts.every(t => t.length > 0)).toBe(true);
    expect(texts.some(t => t.includes("zebrafish"))).toBe(true);

    // …and the rerank actually moved the live answer: the reranker scored the
    // LAST fused document highest, so the final order is the fusion reversed.
    expect(pathsOf(out2.results)).toEqual([...pathsOf(out2.hybrid.results)].reverse());
    expect(pathsOf(out2.results)[0]).not.toBe(P("both.md"));
  });

  it("does not drop or duplicate any live document, and respects the collection scope", async () => {
    const out = await reranked("zebrafish", { reranker: reversing().reranker });
    expect(pathsOf(out.results).sort())
      .toEqual([P("both.md"), P("lexical-only.md"), P("vector-only.md")].sort());
    expect(pathsOf(out.results)).not.toContain(P("unembedded.md", "drafts"));
  });

  // =========================================================================
  // THE STATUS MATRIX, LIVE
  // =========================================================================

  it("EVERY non-'applied' status returns the LIVE fused order byte-identically", async () => {
    const cases: { status: Exclude<PgRerankStatus, "applied">; query: string; opts: Record<string, unknown> }[] = [
      { status: "skipped-no-reranker", query: "zebrafish", opts: {} },
      // Live empty-body document: the vec arm returns it, and there is nothing
      // to rank.
      { status: "skipped-no-text", query: "zebrafish",
        opts: { collections: "hollow", reranker: reversing().reranker } },
      { status: "skipped-budget", query: "zebrafish",
        opts: { reranker: reversing().reranker } },
      { status: "degenerate", query: "zebrafish",
        opts: { reranker: recording(() => 1e-11).reranker } },
      { status: "failed", query: "zebrafish",
        opts: { reranker: recording(() => 1, { throws: new Error("live rerank refused") }).reranker } },
    ];
    for (const { status, query, opts } of cases) {
      const out = status === "skipped-budget"
        ? await rerankedWithLeft(PG_RERANK_MIN_BUDGET_MS - 1, query, opts)
        : await reranked(query, opts);
      expect(out.rerank).toBe(status);
      expect(out.results.map(r => r.filepath)).toEqual(out.hybrid.results.map(r => r.filepath));
      expect(out.results).toBe(out.hybrid.results);
    }
    expect(cases.map(c => c.status).sort()).toEqual(
      ["degenerate", "failed", "skipped-budget", "skipped-no-reranker", "skipped-no-text"],
    );
  });

  it("LIVE skipped-no-text: an empty-body candidate is NOT handed to the reranker", async () => {
    const rr = reversing();
    const out = await reranked("zebrafish", { collections: "hollow", reranker: rr.reranker });
    expect(out.rerank).toBe("skipped-no-text");
    expect(out.hybrid.results.length).toBeGreaterThan(0);   // the row IS there
    expect(out.hybrid.results[0]!.displayPath).toBe(P("bodyless.md", "hollow"));
    expect(rr.calls).toHaveLength(0);                       // the COUNT, not just the status
  });

  it("LIVE skipped-budget: the reranker's call count is ZERO and the rerank is skipped on budget", async () => {
    // One millisecond under the floor is left after both arms. As a real 249 ms deadline (r4qjk.794) it
    // bounded the arms too, and a slow host lost one of them, or both (vn4rz.37).
    const rr = reversing();
    const out = await rerankedWithLeft(PG_RERANK_MIN_BUDGET_MS - 1, "zebrafish", { reranker: rr.reranker });
    expect(out.hybrid.arms).toBe("vec+fts");
    expect(out.rerank).toBe("skipped-budget");
    expect(rr.calls).toHaveLength(0);
    expect(out.candidateCount).toBe(3);
    // The control: with exactly the floor left the same call does rerank.
    const atFloor = await rerankedWithLeft(PG_RERANK_MIN_BUDGET_MS, "zebrafish", { reranker: rr.reranker });
    expect(atFloor.rerank).toBe("applied");
    expect(rr.calls).toHaveLength(1);
  });

  it("LIVE budget DECREMENTS: the reranker receives less than the full deadline", async () => {
    const rr = reversing();
    const deadlineMs = 5000;
    // Every live statement costs 10 ms on this clock (vn4rz.37), so what the two arms cost is exact and
    // the same on any host.
    let clock = 0;
    const out = await withSchema((c) => {
      const costly: PgQueryable = {
        async query(text: string, values?: unknown[]) {
          const answer = await c.query(text, values);
          clock += 10;
          return answer as never;
        },
      };
      return pgSearchRerankedDetailed(costly, "zebrafish", {
        collections: "research", embedder, reranker: rr.reranker, deadlineMs, now: () => clock,
      });
    });
    expect(out.rerank).toBe("applied");
    const handed = rr.calls[0]!.timeoutMs!;
    expect(handed).toBeLessThan(deadlineMs);
    // The live two-arm retrieval costs something, and the reranker is handed exactly the remainder —
    // this is the additive budget the parity run needs to READ.
    expect(out.timings.hybridMs).toBeGreaterThan(0);
    expect(handed).toBe(deadlineMs - out.timings.hybridMs);
  });

  // =========================================================================
  // THE OVERALL DEADLINE REACHES INSIDE THE HYBRID, LIVE (slice 10)
  // =========================================================================

  /**
   * A real client whose vec ANN leg is artificially slow: `pg_sleep` runs INSIDE
   * the arm's bounded transaction, immediately before the `<=>` scan, so the
   * server-side statement_timeout the arm set is what bounds it. Every
   * statement is recorded so the handed bounds are readable.
   */
  function slowAnnClient(c: pg.PoolClient, sleepS: number, seen: string[]): PgQueryable {
    return {
      async query<R extends Record<string, unknown>>(text: string, values?: unknown[]) {
        seen.push(text);
        if (text.includes("<=>")) await c.query(`SELECT pg_sleep(${sleepS})`);
        return (await c.query(text, values)) as unknown as { rows: R[] };
      },
    };
  }

  /**
   * The 5 s vec leg on a clock that only two statements move (vn4rz.37): the model fence costs 100 ms, and
   * when the leg ends it reads `endsAt`. What bounds the leg is still the real statement_timeout it was
   * handed; the clock only keeps the host's own delays from spending the budget before it.
   */
  function cutAnnClient(c: pg.PoolClient, seen: string[], endsAt: number) {
    let clock = 0;
    const real = slowAnnClient(c, 5, seen);
    const client: PgQueryable = {
      async query(text: string, values?: unknown[]) {
        try {
          return (await real.query(text, values)) as never;
        } finally {
          if (text.includes("SELECT DISTINCT model")) clock = 100;
          if (text.includes("<=>")) clock = endsAt;
        }
      },
    };
    return { client, now: () => clock };
  }

  const stmtBounds = (seen: string[]) =>
    seen.flatMap((t) => {
      const m = /^SET LOCAL statement_timeout = (\d+)$/.exec(t);
      return m ? [Number(m[1])] : [];
    });

  it("LIVE A4: a vec leg that would sleep 5 s is cancelled at the REMAINING budget; the call lands inside deadline + epsilon, degraded not thrown", async () => {
    const seen: string[] = [];
    const deadlineMs = 600;
    const t0 = performance.now();
    const out = await withSchema((c) => {
      const { client, now } = cutAnnClient(c, seen, deadlineMs);
      return pgSearchRerankedDetailed(client, "zebrafish", {
        collections: "research",
        embedder,
        reranker: reversing().reranker,
        deadlineMs,
        now,
      });
    });
    // No latency bound (ADR-0213): the clamp is proved below by the statement bounds the vec leg
    // was issued with, which sit at or under the remaining budget, not the 1200 ms default.
    console.error(`[pg-search-reranked] A4 5 s vec leg degraded after ${Math.round(performance.now() - t0)} ms (deadline ${deadlineMs} ms)`);
    expect(out.hybrid.degraded).toBe(true);
    expect(out.hybrid.arms).toBe("none");
    // The vec ANN leg was cancelled by its CLAMPED server-side bound…
    expect(out.hybrid.armFailures[0]).toMatchObject({ arm: "vec", kind: "threw" });
    expect((out.hybrid.armFailures[0] as { error: Error }).error.name).toBe(
      "PgVecSearchTimeoutError",
    );
    // …so nothing was left for fts: degraded on budget, and it issued no SQL.
    expect(out.hybrid.armFailures[1]).toEqual({
      arm: "fts",
      kind: "degraded",
      reason: "budget-exhausted",
    });
    expect(seen.some((t) => t.includes("numnode") || t.includes("ts_rank_cd"))).toBe(false);
    const bounds = stmtBounds(seen);
    // The fence has the whole deadline, the 5 s scan only what the fence left of it.
    expect(bounds).toEqual([deadlineMs, deadlineMs - 100]);
  });

  it("LIVE A4: a slow-but-COMPLETING vec leg leaves the fts arm only what remains", async () => {
    // The vec leg takes 3900 of 5000 ms on an injected clock that nothing else moves. With a real
    // pause and a real 1000 ms deadline a loaded host spent the rest itself, and the fts arm was
    // lost (vec-only at 1738 ms, master-harness-vn4rz.37). Postgres still gets its normal bounds.
    const seen: string[] = [];
    let clock = 0;
    const deadlineMs = 5000;
    const out = await withSchema((c) => {
      const real = slowAnnClient(c, 0, seen);
      const slow: typeof real = {
        async query(text: string, values?: unknown[]) {
          const answer = await real.query(text, values);
          if (text.includes("<=>")) clock = 3900;
          return answer as never;
        },
      };
      return pgSearchRerankedDetailed(slow, "zebrafish", {
        collections: "research",
        embedder,
        deadlineMs,
        now: () => clock,
      });
    });
    expect(out.hybrid.arms).toBe("vec+fts");
    const lastVec = seen.reduce((acc, t, i) => (t.includes("<=>") ? i : acc), -1);
    expect(lastVec).toBeGreaterThanOrEqual(0);
    // What the vec leg left over, not the 1200 ms default.
    expect(stmtBounds(seen.slice(lastVec + 1))).toEqual([1100]);
  });

  it("LIVE A4: the hybrid itself honours deadlineAt against a 5 s vec leg (no throw)", async () => {
    const seen: string[] = [];
    const t0 = performance.now();
    const out = await withSchema((c) => {
      const { client, now } = cutAnnClient(c, seen, 400);
      return pgSearchHybridDetailed(client, "zebrafish", {
        collections: "research",
        embedder,
        deadlineAt: 400,
        now,
      });
    });
    console.error(`[pg-search-reranked] A4 hybrid deadlineAt answered after ${Math.round(performance.now() - t0)} ms (400 ms ahead)`);
    expect(out.degraded).toBe(true);
    expect(out.armFailures.map((f) => f.arm)).toEqual(["vec", "fts"]);
    // The 5 s vec leg was held to what remained of the 400 ms, not the default statement bound.
    expect(stmtBounds(seen)).toEqual([400, 300]);
  });

  // =========================================================================
  // COMPOSITION, LIVE
  // =========================================================================

  it("re-asserts slice 5's invariant over the EMBEDDED live hybrid, across live arm states", async () => {
    const cases: { opts: Record<string, unknown>; query: string; arms: PgHybridArms }[] = [
      { query: "zebrafish", opts: {}, arms: "vec+fts" },                       // both live arms
      { query: "pomegranate", opts: {}, arms: "vec+fts" },                     // genuine-empty fts
      { query: "zebrafish", opts: { collections: "drafts" }, arms: "fts-only" }, // live no-stored-vectors
      { query: "the and of", opts: {}, arms: "vec-only" },                     // live empty-tsquery
      { query: "the and of", opts: { collections: "drafts" }, arms: "none" },   // both degraded
    ];
    for (const { query, opts, arms } of cases) {
      const out = await reranked(query, { reranker: reversing().reranker, ...opts });
      expect(out.hybrid.arms).toBe(arms);
      expect(out.hybrid.degraded).toBe(arms !== "vec+fts");
      expect(out.hybrid.armFailures.length === 0).toBe(arms === "vec+fts");
    }
  });

  it("a LIVE degraded single arm is still reranked (the two axes are orthogonal)", async () => {
    const out = await reranked("the and of", { reranker: reversing().reranker });
    expect(out.hybrid.arms).toBe("vec-only");
    expect(out.hybrid.degraded).toBe(true);
    expect(out.rerank).toBe("applied");
    // The vec arm's live order, reversed by the reranker.
    expect(pathsOf(out.results)).toEqual([...pathsOf(out.hybrid.results)].reverse());
  });

  it("the bare wrapper returns the same live reranked ordering", async () => {
    const bare = await withSchema(c => pgSearchReranked(c, "zebrafish", {
      collections: "research", embedder, reranker: reversing().reranker, now: stillClock,
    }));
    const detailed = await reranked("zebrafish", { reranker: reversing().reranker });
    expect(pathsOf(bare)).toEqual(pathsOf(detailed.results));
  });
});
