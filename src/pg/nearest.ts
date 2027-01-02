/**
 * The nearest passages to one prompt, asked from PostgreSQL (master-harness-vn4rz.174).
 *
 * This is the scan half of `searchVec` (src/store.ts) and nothing more: it answers with collection,
 * path, passage number and distance. It never returns text, a title or a checksum. The caller looks
 * every hit up in its own index, so what is archived, closed or deleted there stays out.
 *
 * Collection and path are the join, not the checksum: SQLite keys a document by its body, Postgres
 * by the whole file, so the same text has two checksums.
 *
 * Two questions, because documents and transcripts have an index each (migrations 012 and 016). Each
 * ORDER BY and its doc_tier predicate must match its index word for word, or the planner scans the table.
 *
 * AN INDEX WALK CAN MISS. It stops after 20,000 rows, and even without that limit it does not reach every
 * row (11,856 of 12,000 in a trial), so it may return too little although more is there. An answer shorter
 * than asked is therefore asked again exactly, and the private database, where the wanted collection is a small
 * part, is always asked exactly (20,465 passages on 2027-01-01: median 300 ms at load 70).
 *
 * Any failure throws. The caller falls back and says so; an empty answer always means "nothing near".
 */
import pg from "pg";
import { embedDim, pgSchema, resolvePgConfig } from "./config.ts";
import { toVectorLiteral } from "./client.ts";
import type { Vault } from "./vaults.ts";

export interface NearestPassage {
  collection: string;
  path: string;
  seq: number;
  distance: number;
}

/** Why Postgres gave no answer. Fixed words: they reach logs and counters, a message could carry text. */
export type NearestFailure = "timeout" | "no_time" | "unreachable" | "model_mismatch" | "empty_store" | "not_configured" | "query_failed";

export class NearestUnavailableError extends Error {
  constructor(readonly reason: NearestFailure) {
    super(`Postgres gave no vector answer: ${reason}`);
    this.name = "NearestUnavailableError";
  }
}

export type NearestTier = "documents" | "transcripts";

export interface NearestOpts {
  /** The model that embedded the prompt. Stored vectors of any other model refuse the search. */
  model: string;
  /** Passages to return for each tier. */
  passages: number;
  /** Bound on the whole question, connection included. */
  budgetMs: number;
  /** Bound on a new connection. Short: on this host a closed port stays silent instead of refusing. */
  connectMs: number;
  /** Collections to read from the private database as well. Empty: it is not asked. */
  privateCollections: string[];
}

/**
 * For the transaction of a question only. No sort and no hash or merge join: what is left for the inner
 * ORDER BY is the vector index, read in order until the LIMIT, whatever the planner's estimates say.
 */
export const NEAREST_PLANNER_SETTINGS =
  "SET LOCAL enable_sort = off; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off; SET LOCAL hnsw.iterative_scan = strict_order";

/** The same for an exact question, which has to sort. */
export const EXACT_PLANNER_SETTINGS = "SET LOCAL enable_sort = on; SET LOCAL enable_hashjoin = on; SET LOCAL enable_mergejoin = on";

/** One tier's question, its rows in no order. `$1` the prompt's vector, `$2` the number of passages, `$3` the collections, if limited. */
export function buildNearestQuery(tier: NearestTier, dim: number, limited: boolean, exact: boolean): string {
  const [table, predicate, indexed, active] = tier === "documents"
    ? ["documents", "cv.doc_tier", "cv.embedding <=> $1::vector", "d.active AND d.invalidated_at IS NULL"]
    : ["origin_documents", "NOT cv.doc_tier", `(cv.embedding::halfvec(${dim})) <=> $1::halfvec(${dim})`, "d.active"];
  const distance = exact ? "cv.embedding <=> $1::vector" : indexed;
  const scope = limited ? " AND d.collection = ANY($3::text[])" : "";
  return `
    WITH near AS MATERIALIZED (
      SELECT cv.hash, cv.seq, ${distance} AS distance
      FROM content_vectors cv
      WHERE ${predicate}
        AND EXISTS (SELECT 1 FROM ${table} d WHERE d.hash = cv.hash AND ${active}${scope})
      ORDER BY ${exact ? `(${distance}) + 0 -- no index has this expression` : distance}
      LIMIT $2
    )
    SELECT d.collection, d.path, near.seq, near.distance, (SELECT count(*)::int FROM near) AS passages
    FROM near JOIN ${table} d ON d.hash = near.hash AND ${active}${scope}`;
}

/** hnsw.ef_search: at least the passages asked for, in pgvector's range. */
export function nearestEfSearch(passages: number): number {
  return Math.min(1000, Math.max(100, Math.ceil(passages)));
}

// Own small pools, not client.ts's: a prompt must not queue behind a reindex in the same process, and a
// connection that hangs has to fail inside the budget of a search.
const pools = new Map<Vault, pg.Pool>();

function poolFor(vault: Vault, connectMs: number): pg.Pool {
  let pool = pools.get(vault);
  if (!pool) {
    let connectionString: string;
    try {
      connectionString = resolvePgConfig(vault).connectionString;
    } catch {
      throw new NearestUnavailableError("not_configured");
    }
    pool = new pg.Pool({
      connectionString,
      max: 2,
      idleTimeoutMillis: 300_000,
      connectionTimeoutMillis: connectMs,
      allowExitOnIdle: true,
      application_name: `clawmem-nearest-${vault}`,
    });
    pool.on("error", () => {}); // an idle connection that dies is replaced by the next search
    pools.set(vault, pool);
  }
  return pool;
}

export async function closeNearestPools(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map(p => p.end().catch(() => {})));
}

function failureOf(e: unknown): NearestUnavailableError {
  if (e instanceof NearestUnavailableError) return e;
  const code = String((e as { code?: unknown } | null)?.code ?? "");
  const message = e instanceof Error ? e.message : "";
  if (code === "57014" || /timeout/i.test(message)) return new NearestUnavailableError("timeout");
  if (/^(ECONN|EPIPE|08|57P)/.test(code) || /terminat/i.test(message)) {
    return new NearestUnavailableError("unreachable");
  }
  return new NearestUnavailableError("query_failed");
}

/** Cut a connection whose answer nobody waits for any more; its question then fails and gives it back. */
function cut(c: pg.PoolClient): void {
  (c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
}

async function askVault(vault: Vault, vector: string, opts: NearestOpts, deadline: number, collections: string[] | null): Promise<NearestPassage[]> {
  const left = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms < 1) throw new NearestUnavailableError("timeout");
    return ms;
  };
  const c = await poolFor(vault, opts.connectMs).connect().catch(() => {
    throw new NearestUnavailableError("unreachable");
  });
  let broken = true;
  // A connection in use has no error listener of the pool: without one, a dropped socket ends the process.
  // The question that was running on it is rejected by itself.
  const dropped = () => {};
  c.on("error", dropped);
  // The server's own timeout ends a slow question, but not one whose answer never arrives.
  let late = false;
  const silent = setTimeout(() => {
    late = true;
    cut(c);
  }, Math.max(0, deadline - performance.now()));
  try {
    const schema = pgSchema();
    await c.query(`BEGIN READ ONLY;
      SET LOCAL search_path TO ${schema ? `${c.escapeIdentifier(schema)}, public` : "DEFAULT"};
      SET LOCAL statement_timeout = ${left()};
      SET LOCAL hnsw.ef_search = ${nearestEfSearch(opts.passages)}`);
    const models = (await c.query<{ lo: string | null; hi: string | null }>(
      "SELECT min(model) AS lo, max(model) AS hi FROM content_vectors")).rows[0];
    if (!models?.lo) throw new NearestUnavailableError("empty_store");
    if (models.lo !== opts.model || models.hi !== opts.model) throw new NearestUnavailableError("model_mismatch");
    const hits: NearestPassage[] = [];
    // The private database is asked for named transcripts only; its documents are none of recall's.
    const tiers: NearestTier[] = collections ? ["transcripts"] : ["documents", "transcripts"];
    for (const tier of tiers) {
      const values: unknown[] = [vector, opts.passages];
      if (collections) values.push(collections);
      const ask = async (exact: boolean) => {
        await c.query(`${exact ? EXACT_PLANNER_SETTINGS : NEAREST_PLANNER_SETTINGS}; SET LOCAL statement_timeout = ${left()}`);
        return (await c.query<NearestPassage & { passages: number }>(buildNearestQuery(tier, embedDim(), !!collections, exact), values)).rows;
      };
      let rows = await ask(!!collections);
      // Counted in passages: one text stored under many paths gives many rows.
      if (!collections && (rows[0]?.passages ?? 0) < opts.passages) rows = await ask(true);
      for (const r of rows) hits.push({ collection: r.collection, path: r.path, seq: Number(r.seq), distance: Number(r.distance) });
    }
    await c.query("COMMIT");
    broken = false;
    return hits;
  } catch (e) {
    // A connection cut at the deadline reports itself as broken; the reason is the time.
    throw late ? new NearestUnavailableError("timeout") : e;
  } finally {
    clearTimeout(silent);
    // After a failure the connection is thrown away: its transaction may still be open. It keeps its
    // listener, because it may still report its own end.
    if (!broken) c.off("error", dropped);
    c.release(broken);
  }
}

/**
 * The passages nearest to `embedding`, all sources merged by distance. One source that fails fails the
 * question: an answer without the transcripts would look whole.
 */
export async function nearestPassages(embedding: ArrayLike<number>, opts: NearestOpts): Promise<NearestPassage[]> {
  const deadline = performance.now() + opts.budgetMs;
  const vector = toVectorLiteral(embedding);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const asked = Promise.all([
      askVault("sfw", vector, opts, deadline, null),
      ...(opts.privateCollections.length > 0 ? [askVault("nsfw", vector, opts, deadline, opts.privateCollections)] : []),
    ]);
    asked.catch(() => {}); // a late failure after the budget is nobody's any more
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new NearestUnavailableError("timeout")), opts.budgetMs);
    });
    return (await Promise.race([asked, late])).flat().sort((a, b) =>
      a.distance - b.distance || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.seq - b.seq));
  } catch (e) {
    throw failureOf(e);
  } finally {
    clearTimeout(timer);
  }
}
