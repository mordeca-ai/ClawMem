/**
 * ClawMem HTTP REST API Server
 *
 * REST interface over ClawMem's search, retrieval, and lifecycle operations.
 * Modeled after Engram's server.go — simple JSON handlers, localhost-only by default.
 *
 * Usage:
 *   clawmem serve [--port 7438] [--host 127.0.0.1]
 *
 * All endpoints require Bearer token auth when CLAWMEM_API_TOKEN is set.
 * CLAWMEM_SERVE_ROUTES limits which routes answer (see parseServeRoutes).
 */

import type { Server } from "bun";
import type { Store, SearchResult, TimelineResult } from "./store.ts";
import { enrichResults, fuseAndRerank, toRanked, RERANK_DEGENERATE_FLOOR } from "./search-utils.ts";
import { applyCompositeScoring, hasRecencyIntent, type EnrichedResult } from "./memory.ts";
import { applyMMRDiversity } from "./mmr.ts";
import { listCollections, collectionIndexOptions } from "./collections.ts";
import { ClosedCollectionError, refuseOpenRoutes, refuseRoute } from "./closed-collections.ts";
import { runCausalRetrieval, hasCausalSignal, hasTimelineSignal } from "./causal-retrieval.ts";
import { capCausalWire } from "./causal-reader.ts";
import { getDefaultLlamaCpp } from "./llm.ts";
import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_QUERY_MODEL,
  DEFAULT_RERANK_MODEL,
  extractSnippet,
  rethrowIfFatalVectorError,
} from "./store.ts";

// =============================================================================
// Types
// =============================================================================

type RouteHandler = (req: Request, url: URL, store: Store) => Promise<Response> | Response;

/** The CLI query JSON shape, returned unchanged by the persistent endpoint. */
export type QueryJsonHit = {
  file: string;
  title: string;
  score: number;
  searchScore: number;
  recencyScore: number;
  contentType: string;
};
/**
 * `collection` undefined => unscoped (exactly `clawmem query` with no `-c`). `sessionId` is the
 * caller's session, applied for that one request so session-focus precedence matches the CLI
 * path (master-harness-vn4rz.123).
 */
export type QueryHandler = (
  query: string,
  collection: string | undefined,
  limit: number,
  sessionId?: string,
  /** `performance.now()` when the request arrived: the origin of CLAWMEM_QUERY_BUDGET_MS (vn4rz.134). */
  arrivedAt?: number,
  /** `false` leaves the reranker out: the answer is in fusion order (master-harness-vn4rz.37). */
  rerank?: boolean,
) => Promise<QueryJsonHit[] | DegradedQueryResponse>;

/**
 * POST /query when the vector legs were dropped (master-harness-vn4rz.131). A healthy answer stays
 * the bare hit array `clawmem query --json` prints; this object appears only when the deadline in
 * CLAWMEM_QUERY_VEC_DEADLINE_MS actually cost the query its vector results.
 */
export type DegradedQueryResponse = {
  degraded: true;
  degraded_reason: string;
  hits: QueryJsonHit[];
};

/**
 * A request the query pipeline refuses as the CALLER's fault (unknown collection, ...). A
 * QueryHandler throws this instead of exiting; the server answers `status` with a JSON error and
 * keeps serving. master-harness-vn4rz.123: one probe naming an unknown collection used to reach
 * cmdQuery's die() -> process.exit(1) and took the whole persistent endpoint down.
 */
export class QueryRequestError extends Error {
  readonly status: number;
  constructor(message: string, status: number = 400) {
    super(message);
    this.name = "QueryRequestError";
    this.status = status;
  }
}

/** Collection names and session ids accepted on POST /query (no paths, no separators). */
const QUERY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const QUERY_SESSION_ID_MAX = 128;
/**
 * Longest query text POST /query accepts. Was 2000 (sized for OpenClaw turns); the master-harness
 * recall hook sends the whole user prompt, exactly as it passes it to `clawmem query` argv, and
 * 41% of its last 1479 live prompts were longer than 2000 chars (p95 15241, p99 18548). A cap
 * below that silently forced those prompts back onto the per-spawn path (vn4rz.123).
 */
export const QUERY_MAX_CHARS = 32_000;

// =============================================================================
// Auth
// =============================================================================

function checkAuth(req: Request, token: string | null): Response | null {
  if (!token) return null; // No token configured — open access
  const auth = req.headers.get("authorization");
  if (!auth || auth !== `Bearer ${token}`) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  return null;
}

// =============================================================================
// JSON Helpers
// =============================================================================

function jsonResponse(data: any, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "http://localhost:*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}

function jsonError(message: string, status: number = 400): Response {
  return jsonResponse({ error: message }, status);
}

async function parseBody<T>(req: Request): Promise<T | null> {
  try {
    return await req.json() as T;
  } catch {
    return null;
  }
}

function queryParam(url: URL, key: string, defaultValue?: string): string | undefined {
  return url.searchParams.get(key) ?? defaultValue;
}

function queryInt(url: URL, key: string, defaultValue: number): number {
  const val = url.searchParams.get(key);
  if (!val) return defaultValue;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function queryBool(url: URL, key: string, defaultValue: boolean): boolean {
  const val = url.searchParams.get(key);
  if (val === null) return defaultValue;
  return val === "true" || val === "1";
}

// =============================================================================
// Route Handlers
// =============================================================================

// --- Health ---

function handleHealth(_req: Request, _url: URL, store: Store): Response {
  const status = store.getStatus();
  return jsonResponse({
    status: "ok",
    service: "clawmem",
    version: "0.2.0",
    database: store.dbPath,
    documents: status.totalDocuments,
    needsEmbedding: status.needsEmbedding,
    hasVectors: status.hasVectorIndex,
  });
}

// --- Stats ---

function handleStats(_req: Request, _url: URL, store: Store): Response {
  const status = store.getStatus();
  const health = store.getIndexHealth();
  return jsonResponse({
    ...status,
    health,
    collections: status.collections,
  });
}

// --- Hybrid retrieval (BM25 + vector → RRF → rerank) ---

// Rate-limited stderr signal when a REST hybrid request falls back to fused order, so a dead or
// degenerate reranker is visible in the server log as well as in the `reranked` response field.
let restRerankFallbackCount = 0;
let lastRestRerankFallbackWarnAt = 0;
function onRestRerankFallback(reason: string): void {
  restRerankFallbackCount++;
  const now = Date.now();
  if (now - lastRestRerankFallbackWarnAt > 60_000) {
    lastRestRerankFallbackWarnAt = now;
    console.error(`[clawmem serve] hybrid rerank unavailable → fused order (${reason}); ${restRerankFallbackCount} occurrence(s) this process. Run 'clawmem doctor' to check the reranker.`);
  }
}

type HybridOutcome = { results: SearchResult[]; reranked: boolean; rerankFallback?: string };

/**
 * REST hybrid mode (master-harness-h06j): the same fusion+rerank pipeline as CLI `clawmem query`
 * (minus LLM query expansion) — BM25 + vector legs RRF-fused, top candidates reranked through the
 * store reranker and blended. Replaces the ADR-0059-rejected un-reranked max-score merge. Rerank
 * failure or degenerate scores fall back to fused order and are reported, never a 500.
 */
async function hybridSearch(store: Store, query: string, limit: number, collections?: string[]): Promise<HybridOutcome> {
  const rerankCap = Math.max(limit, 30);
  const pool = rerankCap * 2;
  const fts = store.searchFTS(query, pool, undefined, collections);
  let vec: SearchResult[] = [];
  try {
    vec = await store.searchVec(query, DEFAULT_EMBED_MODEL, pool, undefined, collections);
  } catch (e) { rethrowIfFatalVectorError(e); /* vector unavailable → BM25-only fusion */ }

  const outcome = await fuseAndRerank(
    query,
    [
      { results: fts.map(toRanked), weight: 2 },
      { results: vec.map(toRanked), weight: 2 },
    ],
    (q, docs) => store.rerank(q, docs, DEFAULT_RERANK_MODEL),
    { rerankCap, degenerateFloor: RERANK_DEGENERATE_FLOOR }
  );
  if (!outcome.reranked && outcome.fallbackReason !== "no-candidates") {
    onRestRerankFallback(outcome.fallbackReason ?? "unknown");
  }

  const byPath = new Map<string, SearchResult>();
  for (const r of [...fts, ...vec]) if (!byPath.has(r.filepath)) byPath.set(r.filepath, r);
  const results = outcome.blended.flatMap(b => {
    const r = byPath.get(b.file);
    return r ? [{ ...r, score: b.score }] : [];
  });
  return outcome.reranked
    ? { results, reranked: true }
    : { results, reranked: false, rerankFallback: outcome.fallbackReason };
}

/** Response fields for the hybrid path only; other modes' response shape is unchanged. */
function rerankFields(h: HybridOutcome | undefined): { reranked?: boolean; rerankFallback?: string } {
  if (!h) return {};
  return h.reranked ? { reranked: true } : { reranked: false, rerankFallback: h.rerankFallback };
}

// --- Unified Search ---

async function handleSearch(req: Request, _url: URL, store: Store): Promise<Response> {
  const body = await parseBody<{
    query: string;
    mode?: "auto" | "keyword" | "semantic" | "hybrid";
    collection?: string;
    compact?: boolean;
    limit?: number;
    intent?: string;
  }>(req);

  if (!body?.query) return jsonError("query is required");

  const query = body.query;
  const mode = body.mode ?? "auto";
  const limit = Math.min(body.limit ?? 10, 50);
  const compact = body.compact ?? true;
  const collections = body.collection ? body.collection.split(",").map(c => c.trim()) : undefined;

  let results: SearchResult[];
  let hybrid: HybridOutcome | undefined;

  if (mode === "keyword" || (mode === "auto" && query.split(/\s+/).length <= 3)) {
    results = store.searchFTS(query, limit * 2, undefined, collections);
  } else if (mode === "semantic") {
    try {
      results = await store.searchVec(query, DEFAULT_EMBED_MODEL, limit * 2, undefined, collections);
    } catch (e) {
      rethrowIfFatalVectorError(e);
      results = store.searchFTS(query, limit * 2, undefined, collections);
    }
  } else {
    // hybrid — BM25 + vector, RRF-fused and reranked (master-harness-h06j)
    hybrid = await hybridSearch(store, query, limit, collections);
    results = hybrid.results;
  }

  // Enrich with SAME metadata + composite scoring
  const enriched = enrichResults(store, results, query);
  const scored = applyCompositeScoring(enriched, query, (path) => store.getCoActivated(path));
  const diverse = applyMMRDiversity(scored);
  const final = diverse.slice(0, limit);

  if (compact) {
    return jsonResponse({
      query,
      mode,
      ...rerankFields(hybrid),
      count: final.length,
      results: final.map(r => ({
        docid: r.docid,
        path: r.displayPath,
        title: r.title,
        score: Math.round(r.compositeScore * 1000) / 1000,
        contentType: r.contentType,
        snippet: extractSnippet(r.body || "", query, 200).snippet,
      })),
    });
  }

  return jsonResponse({
    query,
    mode,
    ...rerankFields(hybrid),
    count: final.length,
    results: final.map(r => ({
      docid: r.docid,
      path: r.displayPath,
      title: r.title,
      score: Math.round(r.compositeScore * 1000) / 1000,
      contentType: r.contentType,
      modifiedAt: r.modifiedAt,
      confidence: r.confidence,
      body: r.body,
    })),
  });
}

// --- Document by docid or path ---

function handleGetDocument(_req: Request, url: URL, store: Store): Response {
  const docid = url.pathname.split("/").pop();
  if (!docid) return jsonError("docid is required");

  const result = store.findDocument(docid, { includeBody: true });
  if ("error" in result) {
    return jsonError(`Document not found: ${docid}`, 404);
  }

  return jsonResponse({
    docid: result.docid,
    path: result.displayPath,
    title: result.title,
    collection: result.collectionName,
    modifiedAt: result.modifiedAt,
    bodyLength: result.bodyLength,
    body: result.body,
    context: result.context,
  });
}

// --- Multi-get by pattern ---

function handleGetDocuments(_req: Request, url: URL, store: Store): Response {
  const pattern = queryParam(url, "pattern");
  if (!pattern) return jsonError("pattern query parameter is required");

  const maxBytes = queryInt(url, "max_bytes", 10240);
  const { docs, errors } = store.findDocuments(pattern, { includeBody: true, maxBytes });

  const resolved = docs.filter(d => !d.skipped).map(d => d.doc);
  return jsonResponse({
    pattern,
    count: resolved.length,
    errors,
    documents: resolved.map(d => ({
      docid: d.docid,
      path: d.displayPath,
      title: d.title,
      collection: d.collectionName,
      modifiedAt: d.modifiedAt,
      bodyLength: d.bodyLength,
      body: d.body,
    })),
  });
}

// --- Timeline ---

function handleTimeline(_req: Request, url: URL, store: Store): Response {
  const docid = url.pathname.split("/").pop();
  if (!docid) return jsonError("docid is required");

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docid}`, 404);

  const doc = store.db.prepare(
    "SELECT id FROM documents WHERE hash = ? AND active = 1 LIMIT 1"
  ).get(resolved.hash) as { id: number } | undefined;

  if (!doc) return jsonError(`Document not found: ${docid}`, 404);

  const before = queryInt(url, "before", 5);
  const after = queryInt(url, "after", 5);
  const sameCollection = queryBool(url, "same_collection", false);

  try {
    const result = store.timeline(doc.id, { before, after, sameCollection });
    return jsonResponse(result);
  } catch (err: any) {
    return jsonError(err.message, 404);
  }
}

// --- Sessions ---

function handleSessions(_req: Request, url: URL, store: Store): Response {
  const limit = queryInt(url, "limit", 10);
  const sessions = store.getRecentSessions(limit);
  return jsonResponse({ count: sessions.length, sessions });
}

// --- Collections ---

function handleCollections(_req: Request, _url: URL, store: Store): Response {
  const status = store.getStatus();
  return jsonResponse({
    count: status.collections.length,
    collections: status.collections,
  });
}

// --- Profile ---

function handleProfile(_req: Request, _url: URL, store: Store): Response {
  // Search for profile doc
  const profileResults = store.searchFTS("profile", 1);
  if (profileResults.length === 0) {
    return jsonResponse({ profile: null, message: "No profile found" });
  }
  const body = store.getDocumentBody(profileResults[0]!);
  return jsonResponse({
    path: profileResults[0]!.displayPath,
    body,
  });
}

// --- Causal Links ---

function handleCausalLinks(_req: Request, url: URL, store: Store): Response {
  const docid = url.pathname.split("/").pop();
  if (!docid) return jsonError("docid is required");
  // s342 D4: every exit is byte-bounded — the caller-controlled docid is
  // display-bounded before ANY echo (error bodies included).
  const docidEcho = docid.slice(0, 256);

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docidEcho}`, 404);

  // s342: anchor eligibility — the reader enforces the same predicate on every
  // recursive expansion; an invalidated anchor resolves to nothing here.
  const doc = store.db.prepare(
    "SELECT id FROM documents WHERE hash = ? AND active = 1 AND invalidated_at IS NULL LIMIT 1"
  ).get(resolved.hash) as { id: number } | undefined;
  if (!doc) return jsonError(`Document not found: ${docidEcho}`, 404);

  // Validate against the enum — never echo caller-controlled junk into the body.
  const rawDirection = queryParam(url, "direction", "both") ?? "both";
  if (rawDirection !== "causes" && rawDirection !== "caused_by" && rawDirection !== "both") {
    return jsonError("direction must be causes | caused_by | both");
  }
  const direction = rawDirection as "causes" | "caused_by" | "both";
  const depth = queryInt(url, "depth", 5);

  // Evidence-preserving directed edge records; the COMPLETE body is capped at
  // CAUSAL_READER_MAX_BYTES with whole-edge truncation in the reader's
  // deterministic total order, and the overflow envelope backstops the ceiling
  // unconditionally.
  const { edges, truncated } = store.findCausalLinks(doc.id, direction, depth);
  const body = capCausalWire(edges, truncated, (kept, isTruncated) => ({
    docid: docidEcho, direction, depth, count: kept.length, truncated: isTruncated, links: kept,
  }), () => ({
    docid: docidEcho, direction, depth, count: 0, truncated: true, overflow: true, links: [],
  }));
  return jsonResponse(body);
}

// --- Similar Documents ---

function handleSimilar(_req: Request, url: URL, store: Store): Response {
  const docid = url.pathname.split("/").pop();
  if (!docid) return jsonError("docid is required");

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docid}`, 404);

  const limit = queryInt(url, "limit", 5);
  const similar = store.findSimilarFiles(docid, undefined, limit);

  return jsonResponse({ docid, count: similar.length, similar });
}

// --- Evolution History ---

function handleEvolution(_req: Request, url: URL, store: Store): Response {
  const docid = url.pathname.split("/").pop();
  if (!docid) return jsonError("docid is required");

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docid}`, 404);

  const doc = store.db.prepare(
    "SELECT id, title FROM documents WHERE hash = ? AND active = 1 LIMIT 1"
  ).get(resolved.hash) as { id: number; title: string } | undefined;
  if (!doc) return jsonError(`Document not found: ${docid}`, 404);

  const limit = queryInt(url, "limit", 10);
  const timeline = store.getEvolutionTimeline(doc.id, limit);

  return jsonResponse({ docid, title: doc.title, count: timeline.length, evolution: timeline });
}

// --- Lifecycle Status ---

function handleLifecycleStatus(_req: Request, _url: URL, store: Store): Response {
  const stats = store.getLifecycleStats();
  return jsonResponse(stats);
}

// --- Lifecycle Sweep ---

async function handleLifecycleSweep(req: Request, _url: URL, store: Store): Promise<Response> {
  const body = await parseBody<{ dry_run?: boolean }>(req);
  const dryRun = body?.dry_run ?? true;

  // Load lifecycle policy from config
  const { loadVaultConfig } = await import("./config.ts");
  const config = loadVaultConfig();
  const policy = config.lifecycle
    ?? { archive_after_days: 90, type_overrides: {}, purge_after_days: null, exempt_collections: [], dry_run: dryRun };

  if (!policy) return jsonError("No lifecycle policy configured");

  const candidates = store.getArchiveCandidates(policy);

  if (dryRun) {
    return jsonResponse({
      dry_run: true,
      candidates: candidates.length,
      documents: candidates.map(c => ({
        id: c.id,
        path: `${c.collection}/${c.path}`,
        title: c.title,
        content_type: c.content_type,
        modified_at: c.modified_at,
        last_accessed_at: c.last_accessed_at,
      })),
    });
  }

  const archived = store.archiveDocuments(candidates.map(c => c.id));
  return jsonResponse({ dry_run: false, archived });
}

// --- Lifecycle Restore ---

async function handleLifecycleRestore(req: Request, _url: URL, store: Store): Promise<Response> {
  const body = await parseBody<{ query?: string; collection?: string }>(req);

  const filter: { ids?: number[]; collection?: string; sinceDate?: string } = {};
  if (body?.collection) filter.collection = body.collection;

  const restored = store.restoreArchivedDocuments(filter);
  return jsonResponse({ restored });
}

// --- Pin ---

async function handlePin(req: Request, url: URL, store: Store): Promise<Response> {
  const docid = url.pathname.split("/").slice(-2, -1)[0];
  if (!docid) return jsonError("docid is required");

  const body = await parseBody<{ unpin?: boolean }>(req);
  const unpin = body?.unpin ?? false;

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docid}`, 404);

  const doc = store.db.prepare(
    "SELECT id, collection, path FROM documents WHERE hash = ? AND active = 1 LIMIT 1"
  ).get(resolved.hash) as { id: number; collection: string; path: string } | undefined;
  if (!doc) return jsonError(`Document not found: ${docid}`, 404);

  store.pinDocument(doc.collection, doc.path, !unpin);
  return jsonResponse({ docid, pinned: !unpin });
}

// --- Snooze ---

async function handleSnooze(req: Request, url: URL, store: Store): Promise<Response> {
  const docid = url.pathname.split("/").slice(-2, -1)[0];
  if (!docid) return jsonError("docid is required");

  const body = await parseBody<{ until?: string; unsnooze?: boolean }>(req);

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docid}`, 404);

  const doc = store.db.prepare(
    "SELECT id, collection, path FROM documents WHERE hash = ? AND active = 1 LIMIT 1"
  ).get(resolved.hash) as { id: number; collection: string; path: string } | undefined;
  if (!doc) return jsonError(`Document not found: ${docid}`, 404);

  const until = body?.unsnooze ? null : (body?.until ?? new Date(Date.now() + 30 * 86400000).toISOString());
  store.snoozeDocument(doc.collection, doc.path, until);
  return jsonResponse({ docid, snoozed: !body?.unsnooze, until });
}

// --- Forget ---

async function handleForget(_req: Request, url: URL, store: Store): Promise<Response> {
  const docid = url.pathname.split("/").slice(-2, -1)[0];
  if (!docid) return jsonError("docid is required");

  const resolved = store.findDocumentByDocid(docid);
  if (!resolved) return jsonError(`Document not found: ${docid}`, 404);

  const doc = store.db.prepare(
    "SELECT id, collection, path FROM documents WHERE hash = ? AND active = 1 LIMIT 1"
  ).get(resolved.hash) as { id: number; collection: string; path: string } | undefined;
  if (!doc) return jsonError(`Document not found: ${docid}`, 404);

  store.deactivateDocument(doc.collection, doc.path, "forget");
  return jsonResponse({ docid, forgotten: true });
}

// --- Reindex ---

async function handleReindex(req: Request, _url: URL, store: Store): Promise<Response> {
  const body = await parseBody<{ collection?: string }>(req);

  const { indexCollection } = await import("./indexer.ts");
  const collections = listCollections();
  const targetCollections = body?.collection
    ? collections.filter(c => c.name === body.collection)
    : collections;

  if (targetCollections.length === 0) {
    return jsonError(`Collection not found: ${body?.collection}`, 404);
  }

  let totalAdded = 0, totalUpdated = 0, totalRemoved = 0;

  for (const coll of targetCollections) {
    const stats = await indexCollection(store, coll.name, coll.path, coll.pattern, { ...collectionIndexOptions(coll) });
    totalAdded += stats.added;
    totalUpdated += stats.updated;
    totalRemoved += stats.removed;
  }

  return jsonResponse({
    collections: targetCollections.length,
    added: totalAdded,
    updated: totalUpdated,
    removed: totalRemoved,
  });
}

// --- Export ---

function handleExport(_req: Request, _url: URL, store: Store): Response {
  const docs = store.db.prepare(`
    SELECT d.id, d.collection, d.path, d.title, d.content_type, d.confidence,
           d.access_count, d.quality_score, d.pinned, d.created_at, d.modified_at,
           d.duplicate_count, d.revision_count, d.topic_key, d.normalized_hash,
           c.doc as body
    FROM documents d
    JOIN content c ON c.hash = d.hash
    WHERE d.active = 1
    ORDER BY d.collection, d.path
  `).all() as any[];

  return jsonResponse({
    version: "1.0.0",
    exported_at: new Date().toISOString(),
    count: docs.length,
    documents: docs,
  });
}

// --- Build Graphs ---

async function handleBuildGraphs(req: Request, _url: URL, store: Store): Promise<Response> {
  const body = await parseBody<{ temporal?: boolean; semantic?: boolean }>(req);
  const doTemporal = body?.temporal ?? true;
  const doSemantic = body?.semantic ?? true;

  let temporalEdges = 0, semanticEdges = 0;

  if (doTemporal) {
    temporalEdges = store.buildTemporalBackbone();
  }
  if (doSemantic) {
    semanticEdges = await store.buildSemanticGraph();
  }

  // Same COUNTING semantics as the MCP `build_graphs` tool: the builders count rows actually
  // inserted, so an idempotent rebuild legitimately returns 0 new edges. Report the standing
  // totals alongside, or a caller reads "0" as "the graph is empty".
  //
  // The response SHAPE deliberately differs from MCP and always carries all four keys. That
  // is this endpoint's pre-existing contract — it emitted both `temporal` and `semantic`
  // unconditionally before totals existed — whereas the MCP tool includes only the graph
  // types that were requested. Narrowing REST to match would break existing callers; the
  // difference is stated here rather than papered over.
  //
  // Counts only edges whose BOTH endpoints are active — the same population the builders
  // operate on. Shared with the MCP tool via the store so the two cannot drift.
  const totalFor = (t: string) => store.countActiveRelations(t);

  return jsonResponse({
    temporal: temporalEdges,
    semantic: semanticEdges,
    temporalTotal: totalFor("temporal"),
    semanticTotal: totalFor("semantic"),
  });
}

// --- Unified Retrieve (mirrors memory_retrieve from MCP) ---

function classifyRetrievalMode(query: string): "keyword" | "semantic" | "causal" | "timeline" | "hybrid" {
  const q = query.toLowerCase();
  // Shared signal source with the MCP classifier (causal-retrieval.ts). The REST copy used to
  // recognize neither "why were" nor "because we", so those queries never routed causal here.
  if (hasTimelineSignal(q)) return "timeline";
  if (hasCausalSignal(q)) return "causal";
  if (q.length < 50 && (/[A-Z][A-Z0-9_]{2,}/.test(query) || /[\w-]+\.\w{2,4}\b/.test(q.trim()))) return "keyword";
  if (/\b(how does|explain|concept|overview|understand|what is the purpose)\b/i.test(q)) return "semantic";
  return "hybrid";
}

async function handleRetrieve(req: Request, _url: URL, store: Store): Promise<Response> {
  const body = await parseBody<{
    query: string;
    mode?: "auto" | "keyword" | "semantic" | "causal" | "timeline" | "hybrid";
    collection?: string;
    compact?: boolean;
    limit?: number;
  }>(req);

  if (!body?.query) return jsonError("query is required");

  const query = body.query;
  const requestedMode = body.mode ?? "auto";
  const mode = requestedMode === "auto" ? classifyRetrievalMode(query) : requestedMode;
  const limit = Math.min(body.limit ?? 10, 50);
  const compact = body.compact ?? true;
  const collections = body.collection ? body.collection.split(",").map(c => c.trim()) : undefined;

  let results: SearchResult[];
  let hybrid: HybridOutcome | undefined;

  if (mode === "timeline") {
    // Delegate to session log
    const sessions = store.getRecentSessions(limit);
    const lines = sessions.map(s => {
      const dur = s.endedAt
        ? `${Math.round((new Date(s.endedAt).getTime() - new Date(s.startedAt).getTime()) / 60000)}min`
        : "active";
      return `${s.sessionId.slice(0, 8)} ${s.startedAt} (${dur})${s.summary ? " — " + s.summary.slice(0, 100) : ""}`;
    });
    return jsonResponse({ query, mode: "timeline", count: sessions.length, results: lines });
  }

  if (mode === "causal") {
    // Shared intent-aware causal pipeline (v0.32.0). REST's shipped posture is preserved as an
    // EXPLICIT allowAll policy — nothing is internally filtered here, matching every other REST
    // mode. The graph stages (adaptive traversal, MPFP, causal one-hop, rerank) are NEW REST
    // capability, documented in docs/reference/rest-api.md; entity expansion stays off — its
    // only home is direct intent_search. A REST-wide visibility option is a later slice.
    const llm = getDefaultLlamaCpp();
    const causal = await runCausalRetrieval(store, llm, query, {
      stages: { traversal: true, mpfp: true, entityExpansion: false, rerank: true, causalOneHop: true },
      baseEligibility: { allowCollections: collections },
      whyObservationLane: false,
    });
    results = causal.results;
  } else if (mode === "keyword") {
    results = store.searchFTS(query, limit * 2, undefined, collections);
  } else if (mode === "semantic") {
    try {
      results = await store.searchVec(query, DEFAULT_EMBED_MODEL, limit * 2, undefined, collections);
    } catch (e) {
      rethrowIfFatalVectorError(e);
      results = store.searchFTS(query, limit * 2, undefined, collections);
    }
  } else {
    // hybrid — BM25 + vector, RRF-fused and reranked (master-harness-h06j)
    hybrid = await hybridSearch(store, query, limit, collections);
    results = hybrid.results;
  }

  const enriched = enrichResults(store, results, query);
  const scored = applyCompositeScoring(enriched, query, (path) => store.getCoActivated(path));
  const diverse = applyMMRDiversity(scored);
  const final = diverse.slice(0, limit);

  if (compact) {
    return jsonResponse({
      query, mode, ...rerankFields(hybrid), count: final.length,
      results: final.map(r => ({
        docid: r.docid, path: r.displayPath, title: r.title,
        score: Math.round(r.compositeScore * 1000) / 1000,
        contentType: r.contentType,
        snippet: extractSnippet(r.body || "", query, 200).snippet,
      })),
    });
  }

  return jsonResponse({
    query, mode, ...rerankFields(hybrid), count: final.length,
    results: final.map(r => ({
      docid: r.docid, path: r.displayPath, title: r.title,
      score: Math.round(r.compositeScore * 1000) / 1000,
      contentType: r.contentType, modifiedAt: r.modifiedAt,
      confidence: r.confidence, body: r.body,
    })),
  });
}

// =============================================================================
// Router
// =============================================================================

export type Route = {
  method: string;
  /** The route as the docs spell it, e.g. `/documents/:docid`; CLAWMEM_SERVE_ROUTES names it so. */
  path: string;
  pattern: RegExp;
  handler: RouteHandler;
};

export const routes: Route[] = [
  // Health & Stats
  { method: "GET", path: "/health",                    pattern: /^\/health$/,                 handler: handleHealth },
  { method: "GET", path: "/stats",                     pattern: /^\/stats$/,                  handler: handleStats },

  // Search & Retrieve
  { method: "POST", path: "/search",                    pattern: /^\/search$/,                 handler: handleSearch },
  { method: "POST", path: "/retrieve",                  pattern: /^\/retrieve$/,               handler: handleRetrieve },

  // Documents
  { method: "GET", path: "/documents",                 pattern: /^\/documents$/,              handler: handleGetDocuments },
  { method: "GET", path: "/documents/:docid",          pattern: /^\/documents\/([^/]+)$/,     handler: handleGetDocument },

  // Timeline
  { method: "GET", path: "/timeline/:docid",           pattern: /^\/timeline\/([^/]+)$/,      handler: handleTimeline },

  // Sessions
  { method: "GET", path: "/sessions",                  pattern: /^\/sessions$/,               handler: handleSessions },

  // Collections
  { method: "GET", path: "/collections",               pattern: /^\/collections$/,            handler: handleCollections },

  // Profile
  { method: "GET", path: "/profile",                   pattern: /^\/profile$/,                handler: handleProfile },

  // Graph
  { method: "GET", path: "/graph/causal/:docid",       pattern: /^\/graph\/causal\/([^/]+)$/, handler: handleCausalLinks },
  { method: "GET", path: "/graph/similar/:docid",      pattern: /^\/graph\/similar\/([^/]+)$/,handler: handleSimilar },
  { method: "GET", path: "/graph/evolution/:docid",    pattern: /^\/graph\/evolution\/([^/]+)$/,handler: handleEvolution },

  // Lifecycle
  { method: "GET", path: "/lifecycle/status",          pattern: /^\/lifecycle\/status$/,      handler: handleLifecycleStatus },
  { method: "POST", path: "/lifecycle/sweep",           pattern: /^\/lifecycle\/sweep$/,       handler: handleLifecycleSweep },
  { method: "POST", path: "/lifecycle/restore",         pattern: /^\/lifecycle\/restore$/,     handler: handleLifecycleRestore },

  // Document mutations
  { method: "POST", path: "/documents/:docid/pin",      pattern: /^\/documents\/([^/]+)\/pin$/,    handler: handlePin },
  { method: "POST", path: "/documents/:docid/snooze",   pattern: /^\/documents\/([^/]+)\/snooze$/, handler: handleSnooze },
  { method: "POST", path: "/documents/:docid/forget",   pattern: /^\/documents\/([^/]+)\/forget$/, handler: handleForget },

  // Maintenance
  { method: "POST", path: "/reindex",                   pattern: /^\/reindex$/,                handler: handleReindex },
  { method: "POST", path: "/graphs/build",              pattern: /^\/graphs\/build$/,          handler: handleBuildGraphs },

  // Export
  { method: "GET", path: "/export",                    pattern: /^\/export$/,                 handler: handleExport },
];

function matchRoute(method: string, pathname: string): Route | null {
  for (const route of routes) {
    if (route.method === method && route.pattern.test(pathname)) {
      return route;
    }
  }
  return null;
}

// =============================================================================
// Route limit (CLAWMEM_SERVE_ROUTES)
// =============================================================================

export const SERVE_ROUTES_ENV = "CLAWMEM_SERVE_ROUTES";
/** POST /query is answered ahead of the table (it needs the CLI pipeline), so it is named here. */
const QUERY_ROUTE = "POST /query";

const routeName = (route: Route): string => `${route.method} ${route.path}`;

/** Every route this server can answer, by name: what is open when the setting is unset. */
export const allServeRoutes = (): string[] => [QUERY_ROUTE, ...routes.map(routeName)];

/**
 * The routes the setting opens, by name: null when it is unset, which opens all of them.
 * Throws on an empty value or an entry that is not a known route, so a typo stops the start
 * instead of opening or closing something the operator did not mean.
 */
export function parseServeRoutes(raw: string | undefined): ReadonlySet<string> | null {
  if (raw === undefined) return null;
  const known = allServeRoutes();
  const entries = raw.split(",").map(entry => entry.trim());
  const bad = entries.filter(entry => !known.includes(entry));
  if (bad.length > 0) {
    const problem = raw.trim() === ""
      ? "is set but empty"
      : `has unknown route(s): ${bad.map(entry => JSON.stringify(entry)).join(", ")}`;
    throw new Error(`${SERVE_ROUTES_ENV} ${problem}. Unset it to open every route, or list some of: ${known.join(", ")}`);
  }
  return new Set(entries);
}

// =============================================================================
// Server
// =============================================================================

export function startServer(store: Store, port: number = 7438, host: string = "127.0.0.1", queryHandler?: QueryHandler) {
  // Both read once, when the server starts. A bad route setting throws before the port opens.
  const apiToken = process.env.CLAWMEM_API_TOKEN || null;
  const openRoutes = parseServeRoutes(process.env.CLAWMEM_SERVE_ROUTES);
  refuseOpenRoutes(store.db, openRoutes ?? allServeRoutes());

  return Bun.serve({
    port,
    hostname: host,
    // Bun's development mode answers GET /bun:info itself, before the checks below, and shows source
    // lines and file paths on an error. It is the default unless NODE_ENV is "production".
    development: false,
    async fetch(req) {
      const arrivedAt = performance.now();
      // A malformed Host header leaves a URL that does not parse. No handler can use it.
      const url = URL.parse(req.url);
      if (!url) return jsonError("Bad request", 400);

      // CORS preflight
      if (req.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Max-Age": "86400",
          },
        });
      }

      // Auth check
      const authError = checkAuth(req, apiToken);
      if (authError) return authError;

      // Route limit: the one check, ahead of every handler. What is open is what is listed, so a
      // route added later (in the table or below) stays closed until the setting names it. The
      // body of a refused request is never read.
      const isQuery = req.method === "POST" && url.pathname === "/query";
      const route = matchRoute(req.method, url.pathname);
      if (openRoutes) {
        const name = isQuery ? QUERY_ROUTE : route && routeName(route);
        if (!name || !openRoutes.has(name)) {
          // The log names the route, never the caller's path text.
          console.error(`[clawmem-server] ${name ?? `${req.method} (unknown path)`} refused (403): closed by ${SERVE_ROUTES_ENV}`);
          return jsonError(`Forbidden: this route is closed by ${SERVE_ROUTES_ENV}`, 403);
        }
      }

      // The full CLI query pipeline is supplied only by `clawmem serve`. Direct users of
      // startServer retain the existing REST surface without a misleading hybrid alias.
      if (isQuery && queryHandler) {
        const body = await parseBody<{ query?: unknown; collection?: unknown; limit?: unknown; session_id?: unknown; rerank?: unknown }>(req);
        // `collection` and `session_id` are OPTIONAL (absent => unscoped / no session), but
        // when present they must be a bare name: the same charset guard for both.
        if (!body || typeof body.query !== "string" || !body.query.trim() || body.query.length > QUERY_MAX_CHARS ||
            (body.collection !== undefined &&
              (typeof body.collection !== "string" || !QUERY_NAME_RE.test(body.collection))) ||
            (body.session_id !== undefined &&
              (typeof body.session_id !== "string" || body.session_id.length > QUERY_SESSION_ID_MAX ||
                !QUERY_NAME_RE.test(body.session_id))) ||
            (body.rerank !== undefined && typeof body.rerank !== "boolean") ||
            (body.limit !== undefined && (!Number.isInteger(body.limit) || (body.limit as number) < 1 || (body.limit as number) > 20))) {
          return jsonError("query, collection, session_id, rerank, or limit is invalid");
        }
        try {
          return jsonResponse(await queryHandler(
            body.query,
            body.collection as string | undefined,
            body.limit as number | undefined ?? 3,
            body.session_id as string | undefined,
            arrivedAt,
            body.rerank as boolean | undefined,
          ));
        } catch (err: any) {
          // A closed collection (403) is an answer like the request errors below; the service goes on.
          if (err instanceof QueryRequestError || err instanceof ClosedCollectionError) {
            console.error(`[clawmem-server] POST /query refused (${err.status}): ${err.message}`);
            return jsonError(err.message, err.status);
          }
          console.error("[clawmem-server] POST /query error:", err);
          return jsonError(`Internal error: ${err.message}`, 500);
        }
      }

      if (!route) {
        return jsonError(`Not found: ${req.method} ${url.pathname}`, 404);
      }

      try {
        // Checked per request too: a collection can be closed while the server runs.
        refuseRoute(store.db, routeName(route));
        return await route.handler(req, url, store);
      } catch (err: any) {
        if (err instanceof ClosedCollectionError) {
          console.error(`[clawmem-server] ${routeName(route)} refused (${err.status}): ${err.message}`);
          return jsonError(err.message, err.status);
        }
        console.error(`[clawmem-server] ${req.method} ${url.pathname} error:`, err);
        return jsonError(`Internal error: ${err.message}`, 500);
      }
    },
  });
}
