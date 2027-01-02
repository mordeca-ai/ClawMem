/**
 * ClawMem Search Utilities — Shared enrichment and fusion functions
 *
 * Consolidates duplicated code from clawmem.ts, mcp.ts, and context-surfacing.ts.
 */

import type { Store, SearchResult } from "./store.ts";
import type { EnrichedResult } from "./memory.ts";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "./collections.ts";

/**
 * Runtime floor below which the whole reranker output is treated as degenerate (→ RRF fallback).
 * Permissive by design: its only job is to catch the near-zero collapse (the deprecated zerank-2
 * GGUF maxed at 8.03e-7), NOT to grade quality. A working zerank-2-seq scores >= ~0.1, so it never
 * false-trips a healthy reranker. Distinct from the stricter doctor CALIB_FLOOR (rerank-health.ts).
 */
export const RERANK_DEGENERATE_FLOOR = 1e-4;

export interface BlendRerankOptions {
  /** Reranker dominance in the blend (default 0.9). */
  rerankWeight?: number;
  /** Reranker is treated as unusable (→ RRF fallback) unless some score exceeds this floor. */
  degenerateFloor?: number;
  /** Invoked when the reranker is unusable and the blend silently falls back to pure RRF order. */
  onFallback?: (reason: string) => void;
}

// =============================================================================
// Result Enrichment
// =============================================================================

/**
 * Join search results with SAME metadata from the documents table.
 * Adds content_type, modified_at, access_count, confidence to each result.
 *
 * Also surfaces the provenance columns needed by the un-promoted-observation
 * down-weight (ADR-0112 inv.3 / master-harness-4vhh): observation_type and
 * invalidated_at. The WHERE clause already pins active = 1, so any enriched row
 * satisfies the predicate's `active = 1` term by construction; collection is
 * available via the spread `collectionName`.
 */
const ENRICH_COLUMNS = `content_type, observation_type, modified_at, authored_at, access_count, confidence, domain, workstream, tags,
             quality_score, pinned, last_accessed_at, duplicate_count, revision_count, invalidated_at`;

/**
 * Look up one result's documents row by its display path (`<collection>/<path>`).
 *
 * The lookup used to match `(collection || '/' || path) = ?`. SQLite cannot use an index for
 * that expression, so each result scanned the whole documents table: about 10-35ms per result
 * on a 46k-document vault, 0.25-1.1s for a 30-candidate hybrid query (vn4rz.97). Collection
 * names cannot contain '/' (isValidCollectionName), so splitting at the first '/' gives the
 * same row through UNIQUE(collection, path). A miss falls back to the old expression, so a
 * hand-edited collection name containing '/' still resolves exactly as before.
 */
export function lookupEnrichRow(db: Store["db"], displayPath: string): any | null {
  const slash = displayPath.indexOf("/");
  if (slash > 0) {
    const row = db.prepare(`
      SELECT ${ENRICH_COLUMNS}
      FROM documents
      WHERE active = 1 AND collection = ? AND path = ?
      LIMIT 1
    `).get(displayPath.slice(0, slash), displayPath.slice(slash + 1));
    if (row) return row;
  }
  return db.prepare(`
      SELECT ${ENRICH_COLUMNS}
      FROM documents
      WHERE active = 1 AND (collection || '/' || path) = ?
      LIMIT 1
    `).get(displayPath) ?? null;
}

export function enrichResults(
  store: Store,
  results: SearchResult[],
  _query: string
): EnrichedResult[] {
  return results.map(r => {
    const row = lookupEnrichRow(store.db, r.displayPath);

    return {
      ...r,
      contentType: row?.content_type ?? "note",
      observationType: row?.observation_type ?? null,
      invalidatedAt: row?.invalidated_at ?? null,
      modifiedAt: row?.modified_at ?? r.modifiedAt,
      authoredAt: row?.authored_at ?? null,
      accessCount: row?.access_count ?? 0,
      confidence: row?.confidence ?? 0.5,
      qualityScore: row?.quality_score ?? 0.5,
      pinned: !!(row?.pinned),
      lastAccessedAt: row?.last_accessed_at ?? null,
      duplicateCount: row?.duplicate_count ?? 1,
      revisionCount: row?.revision_count ?? 1,
    } as EnrichedResult;
  });
}

// =============================================================================
// Ranked Result Type (for RRF)
// =============================================================================

export type RankedResult = {
  file: string;
  displayPath: string;
  title: string;
  body: string;
  score: number;
};

/** Resolve a virtual result to its source file, so overlapping collections share an identity. */
export function physicalPathKey(file: string, roots: Record<string, string>): string {
  const match = /^clawmem:\/\/([^/]+)\/(.+)$/.exec(file);
  if (!match) return file;
  const root = roots[match[1]!];
  if (!root) return file;
  const absolute = resolve(root, match[2]!);
  try { return realpathSync(absolute); } catch { return absolute; }
}

function collectionRoots(): Record<string, string> {
  return Object.fromEntries(Object.entries(loadConfig().collections).map(([name, col]) => [name, col.path]));
}

/** Preserve rank order while removing another collection's copy of the same source file. */
export function uniquePhysicalResults<T extends { filepath: string }>(
  results: T[], limit: number, roots?: Record<string, string>,
): T[] {
  if (limit <= 0) return [];
  const physicalRoots = roots ?? (results.some(r => r.filepath.startsWith("clawmem://"))
    ? collectionRoots() : {});
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const result of results) {
    const key = physicalPathKey(result.filepath, physicalRoots);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(result);
    if (unique.length >= limit) break;
  }
  return unique;
}

// =============================================================================
// Reciprocal Rank Fusion
// =============================================================================

/**
 * Merge multiple ranked result lists using Reciprocal Rank Fusion.
 * k=60 is the standard RRF constant. Top-rank bonuses reward results
 * that appear at rank 0 (+0.05) or rank 1-2 (+0.02).
 */
export function reciprocalRankFusion(
  resultLists: RankedResult[][],
  weights: number[],
  k: number = 60,
  roots?: Record<string, string>,
): RankedResult[] {
  // Validate weights match result lists when explicitly provided
  if (weights.length > 0 && weights.length !== resultLists.length) {
    throw new Error(
      `weights length (${weights.length}) must match resultLists length (${resultLists.length})`
    );
  }

  // Validate k is finite and positive
  if (!Number.isFinite(k) || k <= 0) k = 60;

  // Validate all weights are finite and non-negative
  for (let w = 0; w < weights.length; w++) {
    if (!Number.isFinite(weights[w]) || weights[w]! < 0) {
      weights[w] = 1;
    }
  }

  const physicalRoots = roots ?? (resultLists.some(list => list.some(r => r.file.startsWith("clawmem://")))
    ? collectionRoots() : {});

  const scores = new Map<string, { score: number; result: RankedResult; bestRank: number }>();

  for (let i = 0; i < resultLists.length; i++) {
    const list = resultLists[i]!;
    const weight = weights[i] ?? 1;
    if (weight === 0) continue; // Skip zero-weight lists entirely
    const seenInArm = new Set<string>();
    let uniqueRank = 0;
    for (let rank = 0; rank < list.length; rank++) {
      const r = list[rank]!;
      const key = physicalPathKey(r.file, physicalRoots);
      if (seenInArm.has(key)) continue; // One source file gets one vote per arm.
      seenInArm.add(key);
      const existing = scores.get(key);
      const rrfScore = weight / (k + uniqueRank + 1);
      const bonus = uniqueRank === 0 ? 0.05 : uniqueRank <= 2 ? 0.02 : 0;
      const total = rrfScore + bonus;

      if (existing) {
        existing.score += total;
        if (uniqueRank < existing.bestRank) {
          existing.result = r;
          existing.bestRank = uniqueRank;
        }
      } else {
        scores.set(key, { score: total, result: r, bestRank: uniqueRank });
      }
      uniqueRank++;
    }
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .map(v => ({ ...v.result, score: v.score }));
}

// =============================================================================
// Rerank / RRF Score Blend
// =============================================================================

/**
 * Blend a cross-encoder reranker's scores with the upstream RRF ranking.
 *
 * The reranker is the dominant relevance signal; normalized RRF contributes a thin tiebreaker.
 * An earlier blend used `w·(1/rrfRank)` with `w≥0.75` on the top tier, which made RRF rank-1
 * mathematically immovable by the reranker (0.75·(1/1) exceeds any rank-2 ceiling) — the
 * reranker could never promote the best document to the top. This blend normalizes the RRF
 * score to [0,1] and gives the reranker the dominant weight, so a strong rerank score CAN
 * promote a doc over RRF #1. Harness-validated 2026-06-25 against NL+KW known-item recall:
 * lifts recall@1-5 and MRR@10 with no material pooled recall@10 regression.
 *
 * Falls back to pure RRF order when the reranker is unavailable or returned no usable signal
 * (empty, or all-zero — e.g. a total remote+local failure). Maps over `candidates` (not the
 * rerank output) so partial rerank coverage can never drop a candidate; an unscored doc takes
 * rerank score 0 (so it sorts on its thin `(1-rerankWeight)·rrfNorm` term) and unscored docs
 * preserve their relative RRF order among themselves.
 *
 * @param candidates - RRF-ordered candidates; `score` is the RRF fusion score (positive).
 * @param reranked - reranker output `{file, score in [0,1]}`; may be empty/partial/all-zero/degenerate.
 * @param options - bare number (rerankWeight, back-compat) OR { rerankWeight, degenerateFloor, onFallback }.
 * @returns candidates re-scored and sorted by blended score descending.
 */
export function blendRerank(
  candidates: { file: string; score: number }[],
  reranked: { file: string; score: number }[],
  options: number | BlendRerankOptions = {}
): { file: string; score: number }[] {
  const opts: BlendRerankOptions = typeof options === "number" ? { rerankWeight: options } : options;
  const rerankWeight = opts.rerankWeight ?? 0.9;
  const degenerateFloor = opts.degenerateFloor ?? RERANK_DEGENERATE_FLOOR;

  const rerankScoreMap = new Map(reranked.map(r => [r.file, r.score]));
  // Usable iff at least one score clears the degenerate floor. The old check (`> 0`) let the broken
  // reranker's ~1e-11 scores through as "usable", contributing ~nothing at weight 0.9 — a silent
  // collapse to RRF order. The floor closes that hole; onFallback makes the degrade visible.
  const rerankUsable = reranked.length > 0 && reranked.some(r => Number.isFinite(r.score) && r.score > degenerateFloor);
  if (!rerankUsable && opts.onFallback) {
    opts.onFallback(
      reranked.length === 0
        ? "reranker returned no scores"
        : `all ${reranked.length} rerank scores <= degenerate floor ${degenerateFloor}`
    );
  }
  const maxRrf = candidates.reduce((m, c) => Math.max(m, c.score), 0) || 1;
  return candidates
    .map(c => {
      const rrfNorm = c.score / maxRrf; // [0,1]
      if (!rerankUsable) return { file: c.file, score: rrfNorm };
      const rr = rerankScoreMap.get(c.file);
      const rerankScore = Number.isFinite(rr) ? (rr as number) : 0;
      return { file: c.file, score: (1 - rerankWeight) * rrfNorm + rerankWeight * rerankScore };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * Convert a SearchResult to a RankedResult for use in RRF.
 */
export function toRanked(r: SearchResult): RankedResult {
  return {
    file: r.filepath,
    displayPath: r.displayPath,
    title: r.title,
    body: r.body || "",
    score: r.score,
  };
}

/**
 * Map RRF-fused results back to their originating SearchResults, carrying the FUSED
 * score. Downstream consumers — graph-traversal anchors, composite enrichment — must
 * see the fusion's relevance scale, not a raw single-channel score (S49.1 U2: the
 * query_plan graph clause used to drop the fused score, anchoring traversal on raw
 * FTS values). First occurrence wins when a doc appears in multiple channels
 * (matching the previous `find`-based lookups); fused entries with no originating
 * SearchResult are dropped.
 */
export function attachRrfScores(fused: RankedResult[], originals: SearchResult[]): SearchResult[] {
  const byPath = new Map<string, SearchResult>();
  for (const r of originals) {
    if (!byPath.has(r.filepath)) byPath.set(r.filepath, r);
  }
  return fused
    .map(fr => { const orig = byPath.get(fr.file); return orig ? { ...orig, score: fr.score } : null; })
    .filter((r): r is SearchResult => r !== null);
}

/**
 * BM25 strong-signal check on ftsScoreFromBm25-scale results: the top hit is strong
 * (≥ 0.85 ⇔ |bm25| ≥ 5.67) AND clearly separated from #2 (gap ≥ 0.15; a missing #2
 * counts as 0, so a lone WEAK hit does not qualify). Callers use this to skip LLM
 * query expansion when the keyword answer is unambiguous.
 */
export function hasStrongFtsSignal(results: SearchResult[]): boolean {
  if (results.length === 0) return false;
  const top = results[0]!.score;
  const second = results.length > 1 ? results[1]!.score : 0;
  return top >= 0.85 && (top - second) >= 0.15;
}

/**
 * Ops escape hatch for the BM25 strong-signal bypass: CLAWMEM_DISABLE_FTS_BYPASS=true
 * forces the full expansion path on every query (both the MCP `query` pipeline and the
 * CLI `query` consume this). Read at call time so A/B harnesses and tests can toggle
 * per invocation; `hasStrongFtsSignal` itself stays pure.
 */
export function ftsBypassEnabled(): boolean {
  return process.env.CLAWMEM_DISABLE_FTS_BYPASS !== "true";
}

// =============================================================================
// Query expansion off switch (master-harness-vn4rz.125)
// =============================================================================

/**
 * True when CLAWMEM_QUERY_EXPAND is exactly `off`: query expansion makes no LLM call and adds
 * no legs, so a query runs only as written. Read at call time, like ftsBypassEnabled.
 */
export function queryExpansionDisabled(): boolean {
  return process.env.CLAWMEM_QUERY_EXPAND === "off";
}

// =============================================================================
// Rerank cap for hybrid query (master-harness-uvnhf.46.5)
// =============================================================================

/** Fused candidates `query` reranks by default, when `limit` asks for fewer. */
export const QUERY_RERANK_CAP_DEFAULT = 30;

/**
 * How many fused candidates a `query` sends to the reranker, read from
 * CLAWMEM_QUERY_RERANK_CAP. Unset, empty, or anything but a positive integer keeps the
 * default of 30. Never below `limit`: the candidates past the cap are dropped from the
 * answer, so a smaller cap would return fewer hits than asked for.
 *
 * Why it exists: the reranker scores every candidate, so its time grows with the cap. A
 * caller that keeps 3 hits under a turn-time budget has no use for 30 scores (the rerank
 * was 559-820 ms of a 0.8-1.2 s query). Read at call time, like the other query knobs.
 */
export function queryRerankCap(limit: number): number {
  const raw = process.env.CLAWMEM_QUERY_RERANK_CAP?.trim();
  const cap = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : QUERY_RERANK_CAP_DEFAULT;
  return Math.max(limit, cap);
}

// =============================================================================
// Vector-leg cap for hybrid query (master-harness-vn4rz.92)
// =============================================================================

/**
 * Cap on the number of EXPANSION vector legs (vec + hyde) a hybrid query runs, read from
 * CLAWMEM_QUERY_VEC_EXPANSION_LEGS. Returns `undefined` (no cap: the historical behaviour)
 * when the variable is unset, empty, or not a non-negative integer. `0` keeps only the
 * original-query vector leg.
 *
 * Why it exists: every vector leg pays a whole-table sqlite-vec vec0 flat scan (~1.0-1.4s on
 * the 341k-fragment live vault, independent of collection scope — vn4rz.89), and the CLI and
 * MCP `query` pipelines run 1 + N of them in sequence. Lex legs are cheap FTS and are never
 * capped. Read at call time, like ftsBypassEnabled, so A/B harnesses can toggle per process.
 */
export function queryVecExpansionLegCap(): number | undefined {
  const raw = process.env.CLAWMEM_QUERY_VEC_EXPANSION_LEGS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

/**
 * Keep at most `cap` vector expansion legs (vec/hyde) from a typed expansion list; lex legs
 * always pass. `cap === undefined` returns the input unchanged.
 *
 * Which legs survive: hyde first, then vec, each in generation order. A vec leg is a
 * paraphrase of the original query, so its embedding sits close to the original leg's
 * (which always runs at 2x weight) and its hits largely duplicate it; the hyde leg is a
 * hypothetical answer passage, which lands in answer-shaped regions the query embedding
 * misses. The hyde leg is also exempt from the anchor gate, so it is the one vector
 * expansion that survives when the model does not know the query's jargon.
 *
 * The survivors keep their original relative order, so a capped run's fusion lists are
 * a prefix-preserving subset of the uncapped run's.
 */
export function capVectorExpansions<T extends { type: "lex" | "vec" | "hyde" }>(
  expanded: readonly T[],
  cap: number | undefined,
): T[] {
  if (cap === undefined) return expanded.slice();
  const vectorIdx = expanded
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.type !== "lex");
  if (vectorIdx.length <= cap) return expanded.slice();
  const keep = new Set(
    [...vectorIdx.filter(({ e }) => e.type === "hyde"), ...vectorIdx.filter(({ e }) => e.type === "vec")]
      .slice(0, cap)
      .map(({ i }) => i),
  );
  return expanded.filter((e, i) => e.type === "lex" || keep.has(i));
}

/**
 * capVectorExpansions under the env cap, for the CLI and MCP `query` call sites. When the cap
 * drops legs it says so on stderr (counts only, no query text — hook/MCP stdout stays clean),
 * so a capped run is visible in logs.
 */
export function applyQueryVecLegCap<T extends { type: "lex" | "vec" | "hyde" }>(expanded: readonly T[]): T[] {
  const cap = queryVecExpansionLegCap();
  const kept = capVectorExpansions(expanded, cap);
  if (kept.length < expanded.length) {
    const before = expanded.filter(e => e.type !== "lex").length;
    const after = kept.filter(e => e.type !== "lex").length;
    console.error(`[query] vec-leg cap ${cap}: running ${after}/${before} expansion vector legs`);
  }
  return kept;
}

// =============================================================================
// Fusion + Rerank Blending (master-harness-z7o4y)
// =============================================================================

/**
 * Blend RRF fusion evidence with cross-encoder rerank scores.
 *
 * Prior (buggy) shape recomputed a purely positional `1 / rrfRank` figure —
 * "what slot did this land in, in the truncated candidate list" — and threw
 * away the RRF score itself. RRF's whole point is that a document present
 * near the top of MULTIPLE ranked lists (e.g. rank-1 lexical AND rank-7
 * vector) accumulates a materially higher fused score than a document that
 * merely occupies a similar ordinal position in a single list. The
 * positional-only formula erased that distinction: two candidates at
 * adjacent ranks got near-identical `1/rank` inputs regardless of how many
 * arms actually agreed on them or how strongly. That is the textbook fusion
 * defect master-harness-z7o4y reproduced: a dual-arm-strong document (rank-1
 * lexical 0.522 + rank-7 vector 0.436) fused BELOW single-arm competitors —
 * absent through k=30, surfacing only at k=40 with a fused score lower than
 * either constituent arm.
 *
 * Fix: normalize each candidate's actual RRF fusion score (not its rank
 * index) against the max RRF score in the candidate pool, and blend that
 * against the rerank score. `candidates` MUST already be sorted descending
 * by RRF score (both call sites pass `reciprocalRankFusion`'s output
 * directly, which is sorted that way) — rank-tier weighting is preserved
 * from the original design (favor the fusion signal more heavily for
 * top-ranked candidates, lean on the reranker more for the long tail), only
 * the *base* fusion signal changes from "1/rank" to "normalized RRF score".
 */
export function blendFusionAndRerank(
  candidates: RankedResult[],
  reranked: { file: string; score: number }[]
): { file: string; score: number }[] {
  const rrfRankMap = new Map(candidates.map((r, i) => [r.file, i + 1]));
  const rrfScoreMap = new Map(candidates.map(r => [r.file, r.score]));
  const maxRrfScore = candidates.reduce((m, r) => Math.max(m, r.score), 0);

  const blended = reranked.map(r => {
    const rrfRank = rrfRankMap.get(r.file) || candidates.length;
    const rawRrfScore = rrfScoreMap.get(r.file) ?? 0;
    const normalizedRrf = maxRrfScore > 0 ? rawRrfScore / maxRrfScore : 0;

    let rrfWeight: number;
    if (rrfRank <= 3) rrfWeight = 0.75;
    else if (rrfRank <= 10) rrfWeight = 0.60;
    else rrfWeight = 0.40;

    const blendedScore = rrfWeight * normalizedRrf + (1 - rrfWeight) * r.score;
    return { file: r.file, score: blendedScore };
  });
  blended.sort((a, b) => b.score - a.score);
  return blended;
}

// =============================================================================
// Fusion + rerank pipeline (shared by CLI `query` and the REST hybrid modes)
// =============================================================================

/** Scores a candidate pool; the store's `rerank(query, docs, model)` bound to a model. */
export type RerankFn = (
  query: string,
  docs: { file: string; text: string }[]
) => Promise<{ file: string; score: number }[]>;

export interface FuseAndRerankOptions {
  /** Max fused candidates sent to the reranker (CLI: max(limit, 30)). */
  rerankCap: number;
  /** RRF k constant (default 60). */
  k?: number;
  /** Per-doc text sent to the reranker is truncated to this many chars (default 4000). */
  maxDocChars?: number;
  /**
   * When set, a reranker whose every score is <= this floor is treated as unusable and the
   * pipeline falls back to fused order (reported as `reranked: false`, reason `degenerate`).
   * Unset preserves the CLI's historical behavior (degenerate scores are still blended).
   */
  degenerateFloor?: number;
  /** Never call the reranker: fusion order, `reranked: false`, reason `skipped` (vn4rz.37). */
  skipRerank?: boolean;
}

export interface FuseAndRerankResult {
  /** Fused candidates (RRF order, capped at `rerankCap`). */
  candidates: RankedResult[];
  /** Final order: fusion blended with rerank scores, or fusion order when not reranked. */
  blended: { file: string; score: number }[];
  /** True only when the reranker returned usable scores for the candidate pool. */
  reranked: boolean;
  /** Why rerank did not apply (`error: ...`, `degenerate`, `no-candidates`, `skipped`). */
  fallbackReason?: string;
}

/**
 * RRF-fuse ranked lists, rerank the top `rerankCap` candidates, and blend (blendFusionAndRerank).
 * A reranker failure NEVER throws: it falls back to the fused order and says so via
 * `reranked: false` + `fallbackReason` (master-harness-h06j — the REST hybrid cliff was silent).
 */
export async function fuseAndRerank(
  query: string,
  lists: { results: RankedResult[]; weight: number }[],
  rerankFn: RerankFn,
  opts: FuseAndRerankOptions
): Promise<FuseAndRerankResult> {
  const fused = reciprocalRankFusion(
    lists.map(l => l.results),
    lists.map(l => l.weight),
    opts.k ?? 60
  );
  const candidates = fused.slice(0, opts.rerankCap);
  const fusionOrder = () => blendFusionAndRerank(
    candidates,
    candidates.map(r => ({ file: r.file, score: r.score }))
  );

  if (candidates.length === 0) {
    return { candidates, blended: [], reranked: false, fallbackReason: "no-candidates" };
  }
  if (opts.skipRerank) return { candidates, blended: fusionOrder(), reranked: false, fallbackReason: "skipped" };

  let scores: { file: string; score: number }[];
  try {
    const maxChars = opts.maxDocChars ?? 4000;
    scores = await rerankFn(query, candidates.map(r => ({ file: r.file, text: r.body.slice(0, maxChars) })));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { candidates, blended: fusionOrder(), reranked: false, fallbackReason: `error: ${msg}` };
  }

  if (opts.degenerateFloor !== undefined) {
    const max = scores.reduce((m, r) => Math.max(m, Number.isFinite(r.score) ? r.score : 0), 0);
    if (scores.length === 0 || max <= opts.degenerateFloor) {
      return { candidates, blended: fusionOrder(), reranked: false, fallbackReason: "degenerate" };
    }
  }

  return { candidates, blended: blendFusionAndRerank(candidates, scores), reranked: true };
}
