/**
 * PostgreSQL VECTOR READ-PATH integration tests
 * (master-harness-2wx75 slice 2, GAP 2 + GAP 4).
 *
 * These run against the LIVE clawmem-pg cluster (127.0.0.1:5433), inside a
 * throwaway schema per run, following tests/integration/pg-write-path.test.ts
 * exactly — same setPgSchema knob, same skip-when-CLAWMEM_PG_URL-is-unset, same
 * central obligation: prove the instrument can go RED.
 *
 * WHY THIS TIER HAD TO EXIST. tests/unit/pg-search-vec.test.ts proves the
 * predicates are IN the SQL. It cannot prove PostgreSQL honours them — its
 * "inactive document excluded" case asserts that the string `d.active = true`
 * appears in the emitted query, which would still pass if the predicate did
 * nothing. Everything below is BEHAVIOURAL: rows go in, a search runs, and the
 * assertion is about which documents came back and in what order. No case here
 * string-matches SQL.
 *
 * THE EMBEDDER IS INJECTED, THE DATABASE IS NOT. `pgSearchVec` takes an optional
 * `embedder`; these tests pass a deterministic one so the query vector is a
 * KNOWN vector and distance ORDER is assertable. Depending on the remote GPU
 * embed endpoint instead would make this suite a report on that endpoint's
 * uptime. The database — the thing whose behaviour is actually in question — is
 * the real one.
 *
 * GEOMETRY. EMBED_DIM is overridden to 8 for the fixture schema and every
 * vector is [cos t, sin t, 0...] against a query of [1, 0, 0...], so cosine
 * distance is exactly 1 - cos t and the expected ORDER is arithmetic, not
 * folklore.
 *
 * NOT ASSERTED HERE, deliberately: anything touching `documents.fts`. The FTS
 * trigger hard-qualifies public.content and is not schema-portable, so inside a
 * throwaway schema the column comes back title-only. That is master-harness-
 * vn4rz.46, filed separately, and it is why pg-write-path.test.ts has one
 * pre-existing failure. This suite's fixtures are seeded by direct SQL rather
 * than through src/pg/write.ts — seeding is fixture setup, not the code under
 * test; the code under test is src/pg/search.ts and it is called for real.
 */

import { describe, it, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import pg from "pg";
import { createPgTestSchema, PG_TEST_SETUP_TIMEOUT_MS, type PgTestSchema } from "./pg-test-schema.ts";
import { closePool, toVectorLiteral } from "../../src/pg/client.ts";
import { setPgSchema } from "../../src/pg/config.ts";
import {
  getStoredVecModels,
  pgSearchVec,
  pgSearchVecDetailed,
  type PgVecEmbedder,
} from "../../src/pg/search.ts";
import { PgVecReadModelMismatchError, PgVecSearchTimeoutError } from "../../src/pg/errors.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

const URL_ = process.env.CLAWMEM_PG_URL;
const DIM = 8;
const VAULT_MODEL = "embeddinggemma";
const FOREIGN_MODEL = "nomic-embed-text";

const d = URL_ ? describe : describe.skip;

/** Unit vector at angle `deg` in the (x, y) plane, padded to DIM. */
function atAngle(deg: number): number[] {
  const t = (deg * Math.PI) / 180;
  const v = new Array(DIM).fill(0);
  v[0] = Math.cos(t);
  v[1] = Math.sin(t);
  return v;
}

/** The query vector: 0 degrees. Cosine distance to atAngle(t) is 1 - cos t. */
const QUERY_VEC = atAngle(0);

function embedderFor(model: string, vec: number[] = QUERY_VEC): PgVecEmbedder {
  return { async embed() { return { embedding: vec, model }; } };
}

/** One fixture document + its single fragment vector. */
type Fixture = {
  path: string;
  collection: string;
  angleDeg: number;
  active?: boolean;
  model?: string;
};

const FIXTURES: Fixture[] = [
  // research/ — the ordering ladder. 0 < 60 < 90 degrees => distance 0 < 0.5 < 1.
  { path: "near.md", collection: "research", angleDeg: 0 },
  { path: "mid.md", collection: "research", angleDeg: 60 },
  { path: "far.md", collection: "research", angleDeg: 90 },
  // The fence's victim: NEAREST of all, and inactive. If `d.active = true` did
  // nothing this would out-rank every row above and every ordering assertion
  // below would name it first.
  { path: "retired.md", collection: "research", angleDeg: 0, active: false },
  // A second collection, closer than research/mid.md, so a collection filter
  // that failed to narrow would visibly pull this into a research-only search.
  { path: "elsewhere.md", collection: "decisions", angleDeg: 30 },
];

d("PG vector read path", () => {
  let pool: pg.Pool;
  let schema: string;
  let harness: PgTestSchema | undefined;

  beforeAll(async () => {
    // vn4rz.73: guarded, single-transaction setup (tests/integration/pg-test-schema.ts).
    harness = createPgTestSchema({
      url: URL_!,
      prefix: "clawmem_rtest",
      dim: DIM,
      seed: async (c) => {
        // Fixtures. Direct SQL: this is setup, not the code under test.
        for (const [i, fx] of FIXTURES.entries()) {
          const hash = String(i).repeat(64).slice(0, 64);
          await c.query(`INSERT INTO content (hash, doc) VALUES ($1, $2)`, [hash, `body of ${fx.path}`]);
          await c.query(
            `INSERT INTO documents (collection, path, title, hash, active)
             VALUES ($1, $2, $3, $4, $5)`,
            [fx.collection, fx.path, fx.path.replace(/\.md$/, ""), hash, fx.active ?? true],
          );
          await c.query(
            `INSERT INTO content_vectors (hash, seq, pos, model, embedding)
             VALUES ($1, 0, 0, $2, $3::vector)`,
            [hash, fx.model ?? VAULT_MODEL, toVectorLiteral(atAngle(fx.angleDeg))],
          );
        }
        // A collection with documents but NO vectors — "nothing embedded yet".
        const bare = "e".repeat(64);
        await c.query(`INSERT INTO content (hash, doc) VALUES ($1, $2)`, [bare, "unembedded"]);
        await c.query(
          `INSERT INTO documents (collection, path, title, hash) VALUES ('drafts', 'raw.md', 'raw', $1)`,
          [bare],
        );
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

  /** Run fn on a client pinned to the test schema. */
  async function withSchema<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO ${schema}, public`);
      return await fn(c);
    } finally {
      c.release();
    }
  }

  /** The real pgSearchVec, on a real client, in the throwaway schema. */
  async function search(opts: Parameters<typeof pgSearchVec>[2] = {}) {
    return withSchema(c => pgSearchVec(c, "anything", { embedder: embedderFor(VAULT_MODEL), ...opts }));
  }

  // =========================================================================
  // The instrument can go RED: the inactive row IS there and IS the nearest
  // =========================================================================

  it("CONTROL: without the active fence the inactive document would rank FIRST", async () => {
    // This is the case that makes every "retired.md is absent" assertion below
    // mean something. Same ANN order-by, same query vector, the ONLY difference
    // is the missing `d.active = true`. If it did not come back first here, the
    // absence of retired.md later would prove nothing about the predicate.
    const { rows } = await withSchema(c =>
      c.query<{ path: string; active: boolean }>(
        `SELECT d.path, d.active
           FROM content_vectors cv JOIN documents d ON d.hash = cv.hash
          WHERE d.collection = 'research'
          ORDER BY cv.embedding <=> $1::vector
          LIMIT 1`,
        [toVectorLiteral(QUERY_VEC)],
      ),
    );
    expect(rows[0]!.path).toBe("retired.md");
    expect(rows[0]!.active).toBe(false);
  });

  // =========================================================================
  // Behaviour
  // =========================================================================

  it("EXCLUDES an inactive document from the results", async () => {
    const out = await search({ collections: "research" });
    expect(out.map(r => r.displayPath)).not.toContain("research/retired.md");
    expect(out.map(r => r.displayPath)).toEqual([
      "research/near.md", "research/mid.md", "research/far.md",
    ]);
  });

  it("orders by ACTUAL vector distance, and the scores are 1 - cosine distance", async () => {
    const out = await search({ collections: "research" });
    expect(out.map(r => r.displayPath)).toEqual([
      "research/near.md", "research/mid.md", "research/far.md",
    ]);
    // cos 0 = 1, cos 60 = 0.5, cos 90 = 0  =>  distances 0, 0.5, 1
    expect(out[0]!.score).toBeCloseTo(1, 5);
    expect(out[1]!.score).toBeCloseTo(0.5, 5);
    expect(out[2]!.score).toBeCloseTo(0, 5);
    expect(out[0]!.score).toBeGreaterThan(out[1]!.score);
    expect(out[1]!.score).toBeGreaterThan(out[2]!.score);
  });

  it("NARROWS to the requested collection — and the excluded row is one that would have ranked", async () => {
    // decisions/elsewhere.md sits at 30 degrees: nearer than research/mid.md and
    // research/far.md, so a filter that did nothing would put it second overall.
    const all = await search();
    expect(all.map(r => r.displayPath)).toEqual([
      "research/near.md", "decisions/elsewhere.md", "research/mid.md", "research/far.md",
    ]);

    const narrowed = await search({ collections: "research" });
    expect(narrowed.map(r => r.displayPath)).not.toContain("decisions/elsewhere.md");

    const other = await search({ collections: ["decisions"] });
    expect(other.map(r => r.displayPath)).toEqual(["decisions/elsewhere.md"]);
  });

  it("honours the document limit", async () => {
    expect(await search({ limit: 2 }).then(o => o.map(r => r.displayPath)))
      .toEqual(["research/near.md", "decisions/elsewhere.md"]);
    expect(await search({ limit: 1 }).then(o => o.length)).toBe(1);
    // The control: unbounded, there are more than 2.
    expect((await search()).length).toBeGreaterThan(2);
  });

  it("returns EMPTY for a collection with documents but nothing embedded", async () => {
    expect(await search({ collections: "drafts" })).toEqual([]);
  });

  it("returns EMPTY for a collection that does not exist at all", async () => {
    expect(await search({ collections: "no-such-collection" })).toEqual([]);
  });

  // =========================================================================
  // The model-identity fence, end to end (GAP 1's live half)
  // =========================================================================

  it("REFUSES a search whose query model differs from the stored model, naming BOTH", async () => {
    let caught: unknown;
    try {
      await withSchema(c => pgSearchVec(c, "anything", {
        collections: "research",
        embedder: embedderFor(FOREIGN_MODEL),
      }));
    } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(PgVecReadModelMismatchError);
    const err = caught as PgVecReadModelMismatchError;
    expect(err.message).toContain(VAULT_MODEL);
    expect(err.message).toContain(FOREIGN_MODEL);
    expect(err.storedModels).toEqual([VAULT_MODEL]);
    expect(err.queryModel).toBe(FOREIGN_MODEL);
    // And the SAME call with the RIGHT model succeeds — the refusal is about the
    // model, not about anything else being broken.
    expect((await search({ collections: "research" })).length).toBe(3);
  });

  // =========================================================================
  // GAP 4: the statement_timeout actually fires, and is typed
  // =========================================================================

  it("surfaces a statement_timeout as PgVecSearchTimeoutError — proven by inducing one", async () => {
    // INDUCING IT FOR REAL: a second session takes ACCESS EXCLUSIVE on
    // content_vectors, which blocks the search's very first read. A lock wait is
    // exactly what statement_timeout is for, and it is deterministic — unlike
    // hoping an 8-row ANN scan overruns a millisecond.
    const locker = await pool.connect();
    let caught: unknown;
    try {
      await locker.query(`SET search_path TO ${schema}, public`);
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE content_vectors IN ACCESS EXCLUSIVE MODE");

      const t0 = Date.now();
      try {
        await search({ collections: "research", statementTimeoutMs: 400 });
      } catch (e) { caught = e; }
      const elapsed = Date.now() - t0;

      expect(caught).toBeInstanceOf(PgVecSearchTimeoutError);
      const err = caught as PgVecSearchTimeoutError;
      expect(err.timeoutMs).toBe(400);
      expect(err.scope).toBe("research");
      // Not a raw driver throw, and NOT a silent empty result.
      expect(err.name).toBe("PgVecSearchTimeoutError");
      // It really was the server-side bound, not a client that gave up early or
      // one that hung: the wait is bounded and of the right order.
      // A lower bound only (load makes it longer): the statement really waited out its 400 ms. A
      // client that hung never reaches here, and the lander's freeze watchdog catches that.
      console.error(`[pg-search-vec] locked vec scan timed out after ${elapsed} ms (bound 400 ms)`);
      expect(elapsed).toBeGreaterThanOrEqual(300);
    } finally {
      await locker.query("ROLLBACK").catch(() => {});
      locker.release();
    }
    // RESTORE -> GREEN, in the same case: with the lock gone, the identical
    // call returns results. That is what proves the throw above came from the
    // induced condition and not from the timeout being permanently broken.
    // Without a limit (0): this half shows that nothing blocks, not how fast the host is (vn4rz.37).
    const after = await search({ collections: "research", statementTimeoutMs: 0 });
    expect(after.map(r => r.displayPath)).toEqual([
      "research/near.md", "research/mid.md", "research/far.md",
    ]);
  });

  it("leaves NO session GUC behind on the pooled connection it used", async () => {
    // GAP 8. SET LOCAL unwinds with the transaction; a session SET would still
    // be visible on the same client afterwards. Asserted on the very client the
    // search ran on, which is the connection a later caller would inherit.
    // The search runs without a limit (0, vn4rz.37), so the session gets a value of its own first: a
    // session SET inside the search would leave a 0 where that value stood.
    await withSchema(async c => {
      await c.query("SET statement_timeout = '1d'");
      try {
        await pgSearchVec(c, "anything", {
          collections: "research", embedder: embedderFor(VAULT_MODEL), statementTimeoutMs: 0,
        });
        const { rows } = await c.query<{ v: string }>(
          "SELECT current_setting('statement_timeout') AS v");
        expect(rows[0]!.v).toBe("1d");
      } finally {
        await c.query("RESET statement_timeout");
      }
      const { rows: h } = await c.query<{ v: string }>(
        "SELECT current_setting('hnsw.iterative_scan') AS v");
      expect(h[0]!.v).toBe("off");
      // And the connection is usable — not stuck in an aborted transaction.
      const { rows: ok } = await c.query<{ n: number }>("SELECT 1 AS n");
      expect(ok[0]!.n).toBe(1);
    });
  });
  // =========================================================================
  // THE DEGRADED CHANNEL against the LIVE cluster (GAP 7).
  //
  // The unit tier proves the four reasons are produced; here the SAME reasons
  // are produced by real PostgreSQL state, and the two zero-result outcomes are
  // separated by real rows rather than by a fake's fixtures.
  // =========================================================================

  /** The real pgSearchVecDetailed, on a real client, in the throwaway schema. */
  async function searchDetailed(opts: Parameters<typeof pgSearchVecDetailed>[2] = {}) {
    return withSchema(c =>
      pgSearchVecDetailed(c, "anything", { embedder: embedderFor(VAULT_MODEL), ...opts }));
  }

  it("no-stored-vectors: a collection with documents but nothing embedded yet", async () => {
    // `drafts` holds one document and zero content_vectors rows — the live
    // "nothing embedded yet" state the bead names. Same [] a genuine miss would
    // give the old signature; here it is labelled.
    const out = await searchDetailed({ collections: "drafts" });
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toBe("no-stored-vectors");
    expect(out.results).toEqual([]);
    expect(out.storedModels).toBe(0);
    expect(out.scannedFragments).toBe(0);
    expect(out.embedModel).toBeUndefined();
  });

  it("no-stored-vectors: a collection that does not exist, because the fence is collection-SCOPED", async () => {
    // WORTH STATING because it is counter-intuitive: getStoredVecModels applies
    // the SAME collection filter the ANN scan does, so a filter naming a
    // collection with no rows reports "nothing embedded in scope" and never
    // reaches the SQL leg. It is NOT a genuine empty result — we did not look.
    const out = await searchDetailed({ collections: "no-such-collection" });
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toBe("no-stored-vectors");
    expect(out.results).toEqual([]);
  });

  it("GENUINE EMPTY, live: the ANN scan really ran and matched zero rows", async () => {
    // The fence passes (research has embeddinggemma vectors), the embed leg
    // produces a vector, the bounded transaction runs the real `<=>` scan
    // against the real index — and it returns no rows. degraded MUST be false:
    // this is a trustworthy "nothing matched", not a failure to look.
    //
    // NOTE ON REACHABILITY (honest, and a finding rather than a fixture trick):
    // with the fence scoped to the same (collection, active, invalidated)
    // predicates as the scan, and content_vectors.hash FK'd to content, there
    // is no live row-state where the scan sees zero rows but the fence saw a
    // model. A caller-supplied `overfetch: 0` is the reachable way to drive that
    // branch end-to-end on real PostgreSQL.
    const out = await searchDetailed({ collections: "research", overfetch: 0 });
    expect(out.degraded).toBe(false);
    expect(out.degradedReason).toBeUndefined();
    expect(out.results).toEqual([]);
    expect(out.scannedFragments).toBe(0);
    // The difference from the two cases above is not the result — it is these:
    expect(out.storedModels).toBe(1);
    expect(out.embedModel).toBe(VAULT_MODEL);
  });

  it("embed-unavailable: real vectors present, endpoint returns nothing", async () => {
    const down: PgVecEmbedder = { async embed() { return null; } };
    const out = await searchDetailed({ collections: "research", embedder: down });
    expect(out.degraded).toBe(true);
    expect(out.degradedReason).toBe("embed-unavailable");
    expect(out.results).toEqual([]);
    expect(out.scannedFragments).toBe(0);
    // The fence DID see the stored model — that is what separates this from
    // "nothing embedded yet", and the old signature could not say it.
    expect(out.storedModels).toBe(1);
    expect(out.embedModel).toBeUndefined();
  });

  it("CONTROL: the healthy live search is degraded:false and counts pre-dedup fragments", async () => {
    const out = await searchDetailed({ collections: "research" });
    expect(out.degraded).toBe(false);
    expect(out.degradedReason).toBeUndefined();
    expect(out.results.map(r => r.displayPath)).toEqual([
      "research/near.md", "research/mid.md", "research/far.md",
    ]);
    // three active research fragments; retired.md is fenced out by d.active
    expect(out.scannedFragments).toBe(3);
    expect(out.embedModel).toBe(VAULT_MODEL);
    // And the back-compat signature still returns exactly `.results`.
    expect(await search({ collections: "research" })).toEqual(out.results);
  });
});

// ===========================================================================
// FILTERED-HNSW STARVATION, live (master-harness-2wx75 slice 8).
//
// The live vault's ANN scan came back with 0-21 of 240 requested fragments:
// 67% of content_vectors belong to inactive documents, and with the default
// hnsw.ef_search = 40 the index hands over its 40 nearest fragments BEFORE the
// `d.active = true` join filter throws most of them away.
//
// This reproduces that shape at small scale in its OWN throwaway schema (so the
// exact-list expectations of the suite above are untouched): 60 INACTIVE
// fragments all nearer the query than the one ACTIVE target. With ef_search 40
// and no iterative scan, the index never reaches the target and the search
// comes back empty (the CONTROL below proves it). With the fix it is returned.
//
// FORCING THE INDEX. At fixture scale the planner would rather fetch the few
// documents and SORT them exactly — measured: with only `enable_seqscan = off`
// the plan is `Index Scan using documents_effective_time_idx` -> Sort, which is
// immune to this bug and made the case pass for the wrong reason. The test's own
// client therefore sets `enable_seqscan = off` AND `enable_sort = off` for the
// session (the live vault gets the HNSW plan on its own at 100k+ fragments),
// RESETs both in a finally, and the CONTROL asserts via EXPLAIN that the HNSW
// index really serves the scan — so a plan change fails loudly instead of
// silently greening the fix case.
// ===========================================================================

const STARVE_INACTIVE = 60; // > default ef_search (40)
const STARVE_TARGET = "target.md";

/** Near-duplicate of the query: angle `deg` in (x, y) plus a tiny unique tilt so no two vectors tie. */
function nearQuery(i: number): number[] {
  const v = atAngle(1 + i * 0.05);
  v[2 + (i % (DIM - 2))] = 0.001 * (1 + (i % 7));
  return v;
}

d("PG vector read path — filtered-HNSW starvation", () => {
  let pool: pg.Pool;
  let schema: string;
  let harness: PgTestSchema | undefined;

  beforeAll(async () => {
    // vn4rz.73: guarded, single-transaction setup (tests/integration/pg-test-schema.ts).
    harness = createPgTestSchema({
      url: URL_!,
      prefix: "clawmem_rtest_starve",
      dim: DIM,
      seed: async (c) => {
        const seed = async (i: number, path: string, active: boolean, vec: number[]) => {
          const hash = `${i}`.padStart(64, "f");
          await c.query(`INSERT INTO content (hash, doc) VALUES ($1, $2)`, [hash, `body of ${path}`]);
          await c.query(
            `INSERT INTO documents (collection, path, title, hash, active) VALUES ('starve', $1, $1, $2, $3)`,
            [path, hash, active],
          );
          await c.query(
            `INSERT INTO content_vectors (hash, seq, pos, model, embedding) VALUES ($1, 0, 0, $2, $3::vector)`,
            [hash, VAULT_MODEL, toVectorLiteral(vec)],
          );
        };
        for (let i = 0; i < STARVE_INACTIVE; i++) await seed(i, `retired-${i}.md`, false, nearQuery(i));
        // The one ACTIVE document: 30 degrees off the query, farther than every inactive row.
        await seed(STARVE_INACTIVE, STARVE_TARGET, true, atAngle(30));
        await c.query(`ANALYZE content_vectors`);
        await c.query(`ANALYZE documents`);
      },
    });
    ({ pool, schema } = harness);
    await harness.setup();
  }, PG_TEST_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.settled(); // a timed-out beforeAll finishes before anything is torn down
    await harness?.teardown(); // DROP SCHEMA … CASCADE + pool.end()
  });

  /** A client in the starvation schema with seq scans + explicit sorts disabled for the session; always reset. */
  async function withIndexForced<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO ${schema}, public`);
      await c.query("SET enable_seqscan = off");
      await c.query("SET enable_sort = off");
      return await fn(c);
    } finally {
      await c.query("RESET enable_seqscan").catch(() => {});
      await c.query("RESET enable_sort").catch(() => {});
      c.release();
    }
  }

  it("CONTROL: the fixture really starves at ef_search 40 without iterative scan, on the HNSW index", async () => {
    // Same active-fenced ANN shape the search runs, under pgvector's defaults.
    const { buildVecSearchQuery } = await import("../../src/pg/search.ts");
    const { text, values } = buildVecSearchQuery(toVectorLiteral(QUERY_VEC), null, 240);
    await withIndexForced(async c => {
      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL hnsw.iterative_scan = off");
        await c.query("SET LOCAL hnsw.ef_search = 40");
        const plan = await c.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${text}`, values);
        // vn4rz.77: the ANN query carries `cv.doc_tier`, so it is served by the
        // PARTIAL index (012). Inactive documents' vectors are still doc_tier
        // (ANY documents row counts), so the starvation reproduces through it.
        expect(plan.rows.map(r => r["QUERY PLAN"]).join("\n")).toContain("content_vectors_embedding_doc_hnsw_idx");
        const { rows } = await c.query<{ path: string }>(text, values);
        // The target exists and is active, yet the starved scan cannot see it.
        expect(rows.map(r => r.path)).not.toContain(STARVE_TARGET);
      } finally {
        await c.query("ROLLBACK");
      }
    });
  });

  it("RETURNS the active document that more than 40 inactive vectors outrank", async () => {
    const out = await withIndexForced(c =>
      pgSearchVecDetailed(c, "anything", { embedder: embedderFor(VAULT_MODEL) }));
    expect(out.degraded).toBe(false);
    expect(out.results.map(r => r.displayPath)).toEqual([`starve/${STARVE_TARGET}`]);
    expect(out.scannedFragments).toBe(1);
  });

  it("leaves neither hnsw GUC behind on the pooled connection", async () => {
    await withIndexForced(async c => {
      await pgSearchVec(c, "anything", { embedder: embedderFor(VAULT_MODEL), hnswEfSearch: 250 });
      const { rows } = await c.query<{ ef: string; it: string }>(
        "SELECT current_setting('hnsw.ef_search') AS ef, current_setting('hnsw.iterative_scan') AS it");
      expect(rows[0]!.ef).toBe("40");
      expect(rows[0]!.it).toBe("off");
    });
  });
});

// ===========================================================================
// The cheap model fence (2wx75 slice 9) keeps the EXACT semantics of the old
// DISTINCT-over-join: a model is reported only when at least one ACTIVE,
// NON-INVALIDATED, IN-SCOPE vector carries it. The distinct-model outer scan is
// unfiltered, so every model below IS in content_vectors — only the EXISTS
// probe can keep the foreign ones out.
// ===========================================================================

const FENCE_FOREIGN_INACTIVE = "foreign-inactive-model";
const FENCE_FOREIGN_INVALIDATED = "foreign-invalidated-model";
const FENCE_OUT_OF_SCOPE = "out-of-scope-model";

d("PG vector read path — cheap model fence semantics", () => {
  let pool: pg.Pool;
  let schema: string;
  let harness: PgTestSchema | undefined;

  beforeAll(async () => {
    // vn4rz.73: guarded, single-transaction setup (tests/integration/pg-test-schema.ts).
    harness = createPgTestSchema({
      url: URL_!,
      prefix: "clawmem_rtest_fence",
      dim: DIM,
      seed: async (c) => {
        const seed = async (
          i: number, collection: string, model: string, active: boolean, invalidated: boolean,
        ) => {
          const hash = `${i}`.padStart(64, "c");
          await c.query(`INSERT INTO content (hash, doc) VALUES ($1, $2)`, [hash, `fence body ${i}`]);
          await c.query(
            `INSERT INTO documents (collection, path, title, hash, active, invalidated_at)
             VALUES ($1, $2, $2, $3, $4, $5)`,
            [collection, `fence-${i}.md`, hash, active, invalidated ? new Date() : null],
          );
          await c.query(
            `INSERT INTO content_vectors (hash, seq, pos, model, embedding) VALUES ($1, 0, 0, $2, $3::vector)`,
            [hash, model, toVectorLiteral(atAngle(i * 10))],
          );
        };
        await seed(1, "scope", VAULT_MODEL, true, false);
        await seed(2, "scope", FENCE_FOREIGN_INACTIVE, false, false);
        await seed(3, "scope", FENCE_FOREIGN_INVALIDATED, true, true);
        await seed(4, "elsewhere", FENCE_OUT_OF_SCOPE, true, false);
        await c.query(`ANALYZE content_vectors`);
        await c.query(`ANALYZE documents`);
      },
    });
    ({ pool, schema } = harness);
    await harness.setup();
  }, PG_TEST_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await harness?.settled(); // a timed-out beforeAll finishes before anything is torn down
    await harness?.teardown(); // DROP SCHEMA … CASCADE + pool.end()
  });

  async function withFenceSchema<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query(`SET search_path TO ${schema}, public`);
      return await fn(c);
    } finally {
      c.release();
    }
  }

  it("CONTROL: every foreign model really is stored in content_vectors", async () => {
    const { rows } = await withFenceSchema(c =>
      c.query<{ model: string }>(`SELECT DISTINCT model FROM content_vectors ORDER BY 1`));
    expect(rows.map(r => r.model)).toEqual(
      [VAULT_MODEL, FENCE_FOREIGN_INACTIVE, FENCE_FOREIGN_INVALIDATED, FENCE_OUT_OF_SCOPE].sort());
  });

  it("reports ONLY the in-scope live model — not inactive, invalidated, or out-of-scope models", async () => {
    const models = await withFenceSchema(c => getStoredVecModels(c, ["scope"]));
    expect(models).toEqual([VAULT_MODEL]);
  });

  it("unscoped: still excludes inactive + invalidated, and DOES include the other collection's live model", async () => {
    const models = await withFenceSchema(c => getStoredVecModels(c, null));
    expect(models).toEqual([VAULT_MODEL, FENCE_OUT_OF_SCOPE].sort());
  });

  it("scoped to a collection whose only vectors belong to it reports that model alone", async () => {
    const models = await withFenceSchema(c => getStoredVecModels(c, ["elsewhere"]));
    expect(models).toEqual([FENCE_OUT_OF_SCOPE]);
  });
});
