/**
 * REINDEX (not copy) into PostgreSQL — master-harness-vn4rz.7, ADR-0162 §6.
 *
 * ===========================================================================
 * REINDEX-NOT-COPY IS A HARD RULE.
 *
 * Every document is re-read and re-embedded FROM ITS FILE-AUTHORED SOURCE. No
 * row is ever copied out of sqlite. Two reasons, both load-bearing:
 *
 *  1. The sqlite rows carry a decade of accumulated ALTER TABLE drift and
 *     filename-inferred content_types (rvzn8.2). Copying them would import the
 *     drift into the schema built to end it.
 *  2. §3's facets can be assigned at near-zero marginal cost only at the moment
 *     the source is re-parsed. A copy has nothing to assign them from.
 *
 * The sqlite database is therefore READ ONLY as a COUNT baseline, by
 * tools/clawmem-pg-parity, and never as a data source.
 * ===========================================================================
 *
 * Parsing reuses src/indexer.ts's helpers verbatim (hashContent, parseDocument,
 * extractTitle, computeQualityScore, authoredAtFromFrontmatter) rather than
 * re-implementing them, so a PG-indexed document and a sqlite-indexed document
 * are parsed identically and any parity gap is a WRITE-path gap, not a parse
 * gap.
 *
 * SCOPE is reused the same way: shouldExclude() is IMPORTED from indexer.ts, not
 * restated here, so the out-of-default-scope convention (master-harness ADR-0071:
 * a leading `_` segment — _superseded/, _quarantine/, _reviews/ — plus dotted
 * segments and EXCLUDED_DIRS) cannot drift between the two write paths. Pass D
 * added this: the parse helpers had been reused but the SCOPE predicate was
 * missed, so the PG vault held 54 documents the sqlite vault correctly refused —
 * 36 superseded ADRs among them, live and retrievable and indistinguishable at
 * query time from current content (master-harness-vn4rz.7 pass D).
 */

import { Glob } from "bun";
import { readFileSync, statSync } from "fs";
import { join } from "path";
import {
  authoredAtFromFrontmatter, computeQualityScore, extractTitle, hashContent, parseDocument,
  shouldExclude, emptyFrontmatterVocabCounts, noteFrontmatterVocab,
  type FrontmatterParseFailure, type FrontmatterVocabCounts, type DocumentMeta,
} from "../indexer.ts";
import { listCollections } from "../collections.ts";
import type { FrontmatterMap } from "../frontmatter-map.ts";
import { getDefaultLlamaCpp, formatDocForEmbedding } from "../llm.ts";
import { splitDocument } from "../splitter.ts";
import { canonicalDocId } from "../store.ts";
import { embedDim } from "./config.ts";
import { vaultIsConfigured } from "./config.ts";
import {
  assertVaultDatabase, deactivateAbsentDocuments, gcOrphanedContent, insertEmbeddingsBatch,
  invalidationSourceColumnPresent, reconcileDocTierForVault, resolveFrontmatterSupersession,
  upsertDocument, type ContentGcResult, type DocTierReconcileResult, type EmbeddingWrite,
} from "./write.ts";
import { withClient } from "./client.ts";
import { resolveVault, VAULTS, type Vault } from "./vaults.ts";
import { embedInputFingerprint } from "../embed-fingerprint.ts";
import { hidesNames, workingOn } from "./output-gate.ts";

/** Mirrors indexer.ts's brace expansion — Bun.Glob has no brace support. */
function expandBraces(pattern: string): string[] {
  const m = pattern.match(/^\{(.+)\}$/);
  return m ? m[1]!.split(",").map(s => s.trim()) : [pattern];
}

export interface ReindexOptions {
  /** Restrict to these collection names. Empty/undefined = every collection. */
  collections?: string[];
  /** Stop after N documents. For the validate-small-before-batch smoke pass. */
  limit?: number;
  /** FRAGMENTS per embed round trip (sqlite's default is 50). */
  embedBatchSize?: number;
  /** Skip embedding entirely (schema/parity smoke without touching yoshiee). */
  skipEmbed?: boolean;
  /**
   * Re-embed every fragment even when the vault already holds a COMPLETE vector
   * set for the hash (master-harness-vn4rz.86). DEFAULT FALSE: the documents
   * tier is EMBED-INCREMENTAL like the origin tier. Opt in after a splitter,
   * embed-input-format or model change, when stored vectors are stale for a
   * reason the content hash cannot see.
   */
  reembed?: boolean;
  /**
   * Deactivate PG rows whose source file is absent from the walk
   * (master-harness-vn4rz.41). DEFAULT TRUE — one-directional convergence is
   * the defect, so two-directional is the normal mode and opting out is the
   * thing that has to be asked for. Subject to sweepDecision's guards below;
   * `true` is a request, never a bypass.
   */
  sweep?: boolean;
  /**
   * Run the sfw-vault content GC after the pass (master-harness-vn4rz.49).
   * DEFAULT TRUE. See gcOrphanedContent in write.ts for the retention rule.
   */
  gc?: boolean;
  /** Receives the GC result, or a skip reason when the GC did not run. */
  onContentGc?: (r: ContentGcResult | { skipped: string }) => void;
  /**
   * Receives one doc_tier reconcile result (or skip reason) per configured
   * vault, after the GC (master-harness-vn4rz.77). The reconcile always runs;
   * it is the self-heal for the flag the partial HNSW index depends on.
   */
  onDocTierReconcile?: (r: DocTierReconcileResult | { vault: Vault; skipped: string }) => void;
  onProgress?: (msg: string) => void;
}

export interface ReindexStats {
  collection: string;
  filesSeen: number;
  documentsWritten: number;
  fragmentsEmbedded: number;
  /**
   * Distinct content hashes NOT re-embedded because the vault already held a
   * complete vector set for them (master-harness-vn4rz.86; same name and
   * meaning as origin.ts's OriginLoadStats.hashesAlreadyEmbedded). Always 0
   * under `reembed` or `skipEmbed`.
   */
  hashesAlreadyEmbedded: number;
  embedFailures: number;
  /** content_type values that fell outside the closed ADR-0058 enum, with counts. */
  contentTypeRetagBacklog: Record<string, number>;
  /**
   * Documents whose frontmatter block was present but UNPARSEABLE, path → the
   * YAML parser's own message (master-harness-vn4rz.34).
   *
   * Same shape and same reporting channel as contentTypeRetagBacklog above:
   * counted here so "N documents in this collection have unparseable
   * frontmatter, and here they are" is answerable from the reindex summary
   * instead of being swallowed. These documents lost title/description/tags/
   * domain/workstream, got a filename-INFERRED content_type (and so the wrong
   * decay curve), and had their raw YAML embedded as body prose.
   */
  frontmatterParseFailures: Record<string, string>;
  /**
   * Documents whose frontmatter PARSED but declared no usable `title` and/or
   * `content_type`, with the look-alike keys they used instead (name:, type:,
   * metadata.type) — master-harness-wzwh8. The silent sibling of
   * frontmatterParseFailures above: valid YAML under keys the indexer never
   * reads, so the declared value is dropped with no error to count. Counts
   * only (not path-keyed): the steady-state number is in the thousands.
   */
  frontmatterVocab: FrontmatterVocabCounts;
  /**
   * Files the glob matched but shouldExclude() rejected as out-of-default-scope,
   * path -> the segment that triggered the rejection (master-harness-vn4rz.7 pass D).
   *
   * Same shape and same reporting channel as contentTypeRetagBacklog and
   * frontmatterParseFailures above, and for the same reason: a SILENTLY skipped
   * file is the same class of defect as a silently swallowed parse error. "N files
   * in this collection were out of scope, and here they are, and here is why" must
   * be answerable from the reindex summary. The count is also the regression signal
   * — it going to zero on a collection that used to report a number means either
   * the archive moved or the predicate stopped firing.
   */
  skippedOutOfScope: Record<string, string>;
  /**
   * Rows retired by the absent-from-walk sweep (master-harness-vn4rz.41), and
   * which paths they were. Same reporting channel and same rationale as the
   * three maps above: a row silently retired is as much a thing that must be
   * answerable from the summary as a file silently skipped.
   */
  documentsDeactivated: number;
  deactivatedPaths: string[];
  /**
   * NON-NULL whenever the sweep did not run, carrying the specific reason.
   * Never silently skip: a collection that converges in one direction only,
   * with no line in the summary saying so, is the vn4rz.41 defect wearing a
   * green run as camouflage.
   */
  sweepSkippedReason: string | null;
  wallClockMs: number;
}

/**
 * Facet assignment. Deliberately CONSERVATIVE: a facet is set only when the
 * source declares it, otherwise 'unknown' (ADR-0162 §3 — "every facet carries an
 * explicit unknown value", and the unknown counts are a MONITORED METRIC, not a
 * shrug). Guessing audience/trust_tier from a path would manufacture a
 * classification nobody made and bury it in the data.
 *
 * `provenance` records WHO assigned the values and by WHAT rule, at load time,
 * so the classification decision stays retrievable (§3).
 */
function deriveFacets(collection: string, meta: { domain?: string }, relPath: string) {
  return {
    domain: meta.domain ?? "unknown",
    audience: "unknown" as const,
    trustTier: "unknown" as const,
    sensitivity: "unknown" as const,
    sourceRef: null,
    provenance: {
      assigned_by: "clawmem pg reindex (master-harness-vn4rz.7)",
      assigned_at: new Date().toISOString(),
      rule: "domain from frontmatter when declared, else unknown; audience/trust_tier/" +
            "sensitivity left unknown pending an explicit classification pass",
      collection,
      source_path: relPath,
    },
  };
}

/**
 * Fold one document's frontmatter-parse outcome into the collection summary
 * (master-harness-vn4rz.34).
 *
 * Extracted rather than inlined so the COUNTING is unit-testable without a
 * database — the guard this belongs to is worthless if nobody can prove the
 * number reaches the summary.
 *
 * A no-op when `err` is undefined, which covers BOTH "parsed cleanly" and
 * "declared no frontmatter". Only a document that declared a block the parser
 * refused is counted.
 */
/**
 * Fold one file's SCOPE decision into the collection summary, returning whether
 * the caller must skip it (master-harness-vn4rz.7 pass D).
 *
 * Extracted rather than inlined for the same reason noteFrontmatterFailure below
 * is: the guard is worthless if nobody can prove the number reaches the summary,
 * and that proof must not require a database.
 *
 * THE DECISION IS shouldExclude's, ALWAYS. This function never re-states the
 * exclusion rule — even the human-readable reason is derived by asking
 * shouldExclude which individual segment it objects to, so there is exactly one
 * definition of scope shared with the sqlite write path and no second copy that
 * can drift out from under it.
 */
export function noteOutOfScope(
  stats: Pick<ReindexStats, "skippedOutOfScope">,
  relPath: string,
): boolean {
  if (!shouldExclude(relPath)) return false;
  // Ask the predicate itself which segment is the offender rather than
  // re-deriving it from EXCLUDED_DIRS / the "_" and "." conventions.
  const segment = relPath.split("/").find(seg => shouldExclude(seg));
  stats.skippedOutOfScope[relPath] =
    segment === undefined
      ? "out-of-default-scope path"
      : `out-of-default-scope segment: "${segment}"`;
  return true;
}

export function noteFrontmatterFailure(
  stats: Pick<ReindexStats, "frontmatterParseFailures">,
  relPath: string,
  err: FrontmatterParseFailure | undefined,
): void {
  if (!err) return;
  stats.frontmatterParseFailures[relPath] = err.message;
}

/**
 * Decide whether the absent-from-walk sweep may run for this collection, and if
 * not, WHY (master-harness-vn4rz.41).
 *
 * A pure function taking only the option surface and the in-scope file COUNT,
 * extracted for exactly the reason noteOutOfScope and noteFrontmatterFailure
 * were: the guard is worthless if nobody can prove it fires, and that proof must
 * not require a database. Every branch below is a refusal to advance a
 * DESTRUCTIVE conclusion from evidence that cannot support it.
 *
 *   - `--no-sweep` is the operator's explicit opt-out.
 *   - A `--limit N` run has truncated the file set on purpose, so
 *     absent-from-walk does NOT imply absent-from-disk. This is the
 *     master-harness-vn4rz.40 precedent: a partial run may never advance a
 *     destructive conclusion. Note this holds for `--limit 0` too — 0 is a
 *     deliberate walk of nothing, not "unlimited".
 *   - An EMPTY in-scope walk is indistinguishable from a missing or unreadable
 *     collection root, and sweeping it would retire the whole collection.
 *     deactivateAbsentDocuments refuses this at the primitive as well.
 */
export function sweepDecision(
  opts: { sweep?: boolean; limit?: number },
  inScopeCount: number,
): { sweep: boolean; reason: string | null } {
  if (opts.sweep === false) {
    return { sweep: false, reason: "disabled by --no-sweep" };
  }
  if (opts.limit !== undefined) {
    return {
      sweep: false,
      reason:
        "partial walk: --limit N truncates the file set, so absent-from-walk " +
        "does not imply absent-from-disk",
    };
  }
  if (inScopeCount === 0) {
    return {
      sweep: false,
      reason:
        "empty walk: the glob matched no in-scope file, which is " +
        "indistinguishable from a missing/unreadable collection root — " +
        "refusing to deactivate an entire collection",
    };
  }
  return { sweep: true, reason: null };
}

/**
 * Parse one walked file and fold its outcome into the collection's summary
 * counters. The SOLE parseDocument call on the pg reindex path — exported so
 * the frontmatter_map threading (master-harness-wzwh8.1) is testable without a
 * Postgres. Passes the collection's default content_type (master-harness-vn4rz.76),
 * exactly as sqlite's indexCollection does, so both backends resolve the same
 * content_type (and ADR-0143 decay): own frontmatter value > collection default
 * > filename inference. A rejected mapped value therefore falls back to the
 * collection default first, then inference.
 */
export function parseForReindex(
  stats: Pick<ReindexStats, "frontmatterParseFailures" | "frontmatterVocab">,
  raw: string,
  rel: string,
  frontmatterMap?: FrontmatterMap,
  defaultContentType?: string,
  hidePath = false,
): { body: string; meta: DocumentMeta; title: string } {
  const parsedDoc = parseDocument(raw, rel, defaultContentType, frontmatterMap, () => (hidePath ? "(path not shown)" : null));
  const { body, meta, frontmatterError } = parsedDoc;
  // parseDocument already emitted the per-file warning; this is the COUNT
  // that reaches the summary (vn4rz.34).
  noteFrontmatterFailure(stats, rel, frontmatterError);
  // And the silent sibling: parsed, but no title / content_type (wzwh8).
  noteFrontmatterVocab(stats.frontmatterVocab, parsedDoc);
  return { body, meta, title: meta.title ?? extractTitle(raw, rel) };
}

/**
 * The frontmatter object the pg reindex feeds splitDocument (master-harness-z7o4y,
 * s1lli, 65amk). Mirrors src/embed-input.ts buildEmbedFrontmatter key-for-key —
 * title, then description, then keywords, each only when non-empty — so the sqlite
 * and pg paths cut the same fragments. `meta` is re-parsed from the source file on
 * every reindex, so no pg column is needed for keywords to be embedded; a hash
 * embedded before keywords existed is re-embedded on its next reindex because its
 * fragment count changes (hashFullyEmbedded). Pure and exported for unit tests
 * (this module is otherwise only reachable with a Postgres).
 */
export function reindexEmbedFrontmatter(
  title: string,
  meta: Pick<DocumentMeta, "description" | "keywords">,
): Record<string, unknown> {
  const frontmatter: Record<string, unknown> = { title };
  if (meta.description) frontmatter.description = meta.description;
  if (meta.keywords) frontmatter.keywords = meta.keywords;
  return frontmatter;
}

/**
 * The per-collection summary line `pg reindex` prints.
 *
 * THE PREFIX IS A CONTRACT: master-harness's tools/clawmem-pg-reindex parses
 * `<col>: N docs written, M embedded, K embed failures` and then OPTIONAL
 * trailing groups. New fields are therefore only ever APPENDED before the
 * wall-clock — `D deactivated` (master-harness-vn4rz.41), then `N already
 * embedded` (master-harness-vn4rz.86) — so an older wrapper keeps parsing a
 * newer summary. Pure and exported (cli.ts runs main() at module scope and
 * cannot be imported) so the format is unit-tested.
 */
export function formatReindexSummaryLine(
  s: Pick<
    ReindexStats,
    | "collection" | "documentsWritten" | "fragmentsEmbedded" | "embedFailures"
    | "documentsDeactivated" | "hashesAlreadyEmbedded" | "wallClockMs"
  >,
): string {
  return (
    `${s.collection}: ${s.documentsWritten} docs written, ` +
    `${s.fragmentsEmbedded} embedded, ${s.embedFailures} embed failures, ` +
    `${s.documentsDeactivated} deactivated, ` +
    `${s.hashesAlreadyEmbedded} already embedded, ` +
    `${(s.wallClockMs / 1000).toFixed(1)}s`
  );
}

/**
 * What the vault already holds for one content hash: the stored row count and
 * the highest stored seq (master-harness-vn4rz.86).
 */
export interface StoredVectorCoverage {
  rows: number;
  maxSeq: number;
}

/**
 * EMBED-INCREMENTAL decision for the documents tier (master-harness-vn4rz.86).
 *
 * A hash may be skipped ONLY when the vault already holds the COMPLETE fragment
 * set the splitter produces for it now: exactly `fragmentCount` rows with seq
 * 0..fragmentCount-1 (content_vectors' PK is (hash, seq), so rows === count and
 * maxSeq === count-1 pins the set). Anything else re-embeds:
 *   - no rows at all (new content);
 *   - a PARTIAL set (an embed failure mid-document on an earlier run);
 *   - a different count (the splitter now cuts the document differently).
 * A zero-fragment document queues nothing either way, so it is never counted
 * as "already embedded".
 *
 * Pure, so the rule is provable without a database.
 */
export function hashFullyEmbedded(
  stored: StoredVectorCoverage | undefined,
  fragmentCount: number,
): boolean {
  if (stored === undefined || fragmentCount <= 0) return false;
  return stored.rows === fragmentCount && stored.maxSeq === fragmentCount - 1;
}

/**
 * ONE batched read of the vault's stored vector coverage for `hashes`
 * (master-harness-vn4rz.86). Reads the SAME vault the vector write for these
 * hashes is routed to, with the same wrong-database tripwire the write path
 * uses (master-harness-0ynkd): a coverage read against the wrong database would
 * turn into a silently skipped embed.
 */
export async function storedVectorCoverage(
  vault: Vault,
  hashes: readonly string[],
): Promise<Map<string, StoredVectorCoverage>> {
  const out = new Map<string, StoredVectorCoverage>();
  if (hashes.length === 0) return out;
  await withClient(vault, async c => {
    await assertVaultDatabase(c, vault);
    const { rows } = await c.query<{ hash: string; n: string; max_seq: number }>(
      `SELECT hash, count(*)::text AS n, max(seq) AS max_seq
         FROM content_vectors WHERE hash = ANY($1::text[]) GROUP BY hash`,
      [[...hashes]],
    );
    for (const r of rows) out.set(r.hash, { rows: Number(r.n), maxSeq: Number(r.max_seq) });
  });
  return out;
}

/**
 * Hashes per coverage query. Bounds both the ANY($1) array and the fragments
 * held in memory between checks; a collection the size of agents-skills
 * (355 docs) resolves in one query.
 */
const COVERAGE_CHECK_BATCH = 500;

export async function reindexCollection(
  name: string,
  root: string,
  pattern: string,
  opts: ReindexOptions = {},
  /** master-harness-wzwh8.1: this collection's config frontmatter_map (opt-in). */
  frontmatterMap?: FrontmatterMap,
  /** master-harness-vn4rz.76: this collection's config content_type default. */
  defaultContentType?: string,
): Promise<ReindexStats> {
  const t0 = Date.now();
  const log = opts.onProgress ?? (() => {});
  const batchSize = opts.embedBatchSize ?? Number(process.env.CLAWMEM_EMBED_BATCH_SIZE ?? 50);
  const dim = embedDim();
  const llm = getDefaultLlamaCpp();

  const seen = new Set<string>();
  const files: string[] = [];
  for (const p of expandBraces(pattern)) {
    for (const f of new Glob(p).scanSync({ cwd: root, followSymlinks: false, absolute: false })) {
      if (!seen.has(f)) { seen.add(f); files.push(f); }
    }
  }
  files.sort();

  const stats: ReindexStats = {
    collection: name, filesSeen: files.length, documentsWritten: 0,
    fragmentsEmbedded: 0, hashesAlreadyEmbedded: 0, embedFailures: 0, contentTypeRetagBacklog: {},
    frontmatterParseFailures: {}, frontmatterVocab: emptyFrontmatterVocabCounts(),
    skippedOutOfScope: {},
    documentsDeactivated: 0, deactivatedPaths: [], sweepSkippedReason: null,
    wallClockMs: 0,
  };

  /**
   * THE SCOPE GATE, IN ONE PASS UP FRONT (master-harness-vn4rz.41).
   *
   * It used to run inside the document loop, which meant a `--limit N` run
   * stopped recording out-of-scope files at the moment it hit the limit and
   * reported a truncated skippedOutOfScope map. Hoisting it makes that count
   * COMPLETE even on a limited run — a strict improvement to the pass-D signal
   * whose whole value is that a number going to zero is noticeable.
   *
   * `inScope` IS the sweep's keep-set. The keep-set is therefore derived from
   * exactly one place: the authoritative walked file set AFTER shouldExclude.
   * Re-deriving it anywhere else would be a second copy of the scope rule, free
   * to drift — the defect class this file's header warns about twice.
   */
  const inScope = files.filter(rel => !noteOutOfScope(stats, rel));

  /**
   * FRONTMATTER SUPERSESSION (master-harness-vn4rz.84). The invalidation write
   * needs migration 014's invalidation_source column (the provenance that keeps
   * a re-index from clearing another writer's invalidation). Probed once per
   * collection. Absent + the map declares the supersession keys = refuse
   * loudly before any write: silently skipping would leave every tombstoned
   * document live in search. Absent otherwise = issue no invalidation
   * statement, which is exactly the pre-014 write.
   */
  const declaresSupersession =
    frontmatterMap?.invalidated_at !== undefined || frontmatterMap?.superseded_by !== undefined;
  const invalidationColumn = await invalidationSourceColumnPresent(resolveVault(name));
  if (!invalidationColumn && declaresSupersession) {
    throw new Error(
      `collection ${JSON.stringify(name)}: frontmatter_map declares invalidated_at/superseded_by, ` +
      `but the vault's documents table has no invalidation_source column ` +
      `(migration 014_documents_invalidation_source not applied). Run \`clawmem pg migrate\` first.`,
    );
  }
  const supersessionQueue: { path: string; ref: string }[] = [];

  /**
   * FRAGMENT-LEVEL EMBEDDING (delta amendment 1, master-harness-vn4rz.7 pass B).
   *
   * The first cut of this reindexer wrote ONE vector per document (seq=0 over the
   * whole body). sqlite does not: its embed path calls splitDocument() and writes
   * one row per semantic fragment, keyed (hash, seq), which is why the same 370
   * memory-topics documents hold 1,496 vectors there (max seq 17) and held only
   * 370 here. Document-count parity stayed GREEN across that gap — a doc-count
   * check structurally cannot see it — while within-document retrieval
   * granularity was silently destroyed. Exactly the silent-wrong-answer class.
   *
   * The fix reuses the EXISTING splitter through buildDocEmbedTask() rather than
   * re-implementing fragmentation, so the PG and sqlite paths cannot drift: same
   * fragment set, same seq ordering, same `pos` (fragment start line), same
   * fragment_type / fragment_label / canonical_id / embed_input_fp semantics, and
   * the same `label || title` rule feeding formatDocForEmbedding.
   */
  type PendingFragment = {
    hash: string; seq: number; pos: number; text: string;
    fragmentType: string; fragmentLabel: string | null; canonicalId: string;
    /** Collection-relative source path — carried for vault routing (0ynkd). */
    relPath: string;
  };
  const pending: PendingFragment[] = [];
  const hashesDone = new Set<string>();

  /**
   * EMBED-INCREMENTAL (master-harness-vn4rz.86). A new-to-this-run hash's
   * fragments wait here until one batched coverage query per vault decides
   * which hashes the vault already holds a complete vector set for; only the
   * rest reach `pending`. Without this, every run re-embedded the WHOLE
   * collection on a one-file delta (agents-skills: 355 docs / ~16.4k
   * fragments per run, ~30-38 min of embedder time). The origin tier has always
   * done this check (origin.ts, EMBED-INCREMENTAL); `reembed` opts out.
   */
  type Candidate = { hash: string; vault: Vault; fragments: PendingFragment[] };
  const candidates: Candidate[] = [];
  const resolveCandidates = async () => {
    if (candidates.length === 0) return;
    const batch = candidates.splice(0, candidates.length);
    if (opts.reembed) {
      for (const cand of batch) pending.push(...cand.fragments);
      return;
    }
    const byVault = new Map<Vault, string[]>();
    for (const cand of batch) {
      const hs = byVault.get(cand.vault);
      if (hs) hs.push(cand.hash);
      else byVault.set(cand.vault, [cand.hash]);
    }
    const coverage = new Map<Vault, Map<string, StoredVectorCoverage>>();
    for (const [v, hs] of byVault) coverage.set(v, await storedVectorCoverage(v, hs));
    for (const cand of batch) {
      if (hashFullyEmbedded(coverage.get(cand.vault)?.get(cand.hash), cand.fragments.length)) {
        stats.hashesAlreadyEmbedded++;
        continue;
      }
      pending.push(...cand.fragments);
    }
  };

  /**
   * Embed + write exactly ONE batch of fragments. sqlite chunks its flattened
   * fragment queue at a fixed batchSize; a single document can contribute up to
   * MAX_FRAGMENTS_PER_DOC fragments, so flushing "whatever accumulated" would
   * send ragged, sometimes oversized batches. Chunking here keeps the request
   * shape identical to the sqlite path's.
   */
  const embedAndWrite = async (chunk: PendingFragment[]) => {
    const pending = chunk;
    const texts = pending.map(p => p.text);
    const results = await llm.embedBatch(texts);
    const writes: EmbeddingWrite[] = [];
    for (let i = 0; i < pending.length; i++) {
      const r = results[i];
      const frag = pending[i]!;
      if (!r?.embedding) { stats.embedFailures++; continue; }
      if (r.embedding.length !== dim) {
        // Loud, immediate. Never truncate, never pad.
        throw new Error(
          `Embed endpoint returned ${r.embedding.length} dimensions for ` +
          `${frag.canonicalId} seq=${frag.seq}; the schema column is vector(${dim}). ` +
          `Refusing to write.`,
        );
      }
      writes.push({
        // master-harness-0ynkd: the collection (and the document's relative
        // path) is what routes a fragment's vectors to the same vault as its
        // document. reindex already knows both; threading them through is the
        // whole reason EmbeddingWrite.collection could be made REQUIRED.
        collection: name, path: frag.relPath,
        hash: frag.hash, seq: frag.seq, pos: frag.pos,
        embedding: r.embedding, model: r.model, endpoint: r.endpoint,
        fragmentType: frag.fragmentType,
        fragmentLabel: frag.fragmentLabel,
        canonicalId: frag.canonicalId,
        // v2 embed-input fingerprint over the text the arm ACTUALLY sent
        // (post-truncation) + the arm — src/clawmem.ts's contract, one helper
        // (master-harness-5n0ew).
        embedInputFp: embedInputFingerprint(frag.text, r),
      });
    }
    if (writes.length > 0) {
      await insertEmbeddingsBatch(writes);
      stats.fragmentsEmbedded += writes.length;
    }
  };

  const flush = async (force: boolean) => {
    if (opts.skipEmbed) { pending.length = 0; candidates.length = 0; return; }
    await resolveCandidates();
    while (pending.length >= batchSize || (force && pending.length > 0)) {
      await embedAndWrite(pending.splice(0, Math.min(batchSize, pending.length)));
    }
  };

  let n = 0;
  for (const rel of inScope) {
    // The scope gate now runs UP FRONT (see `inScope` above) rather than here,
    // so that shouldExclude's verdict — what keeps _superseded/, _reviews/,
    // dotted dirs and EXCLUDED_DIRS out of the vault, the pass-D defect: 54
    // documents, 36 of them superseded ADRs, live and retrievable — is recorded
    // for EVERY globbed file even when `limit` cuts the document loop short.
    // Iterating the already-filtered list preserves the old property that
    // skipped files do NOT consume `limit`: the smoke pass examines N real
    // documents, not N glob hits.
    if (opts.limit !== undefined && n >= opts.limit) break;
    const abs = join(root, rel);
    let raw: string;
    try {
      raw = readFileSync(abs, "utf-8");
    } catch {
      // The file STAYS in the sweep's keep-set. A transient read error (a
      // permission blip, an NFS hiccup, a file being rewritten under us) means
      // "could not read", never "does not exist" — and only the latter may
      // retire a row. Deactivating on a read failure would turn a five-second
      // outage into a silent corpus deletion.
      continue;
    }
    const hash = hashContent(raw);
    const { body, meta, title } = parseForReindex(stats, raw, rel, frontmatterMap, defaultContentType, hidesNames(name));

    // The retag backlog: counted here so the enum decision has a number attached
    // to it rather than a shrug.
    //
    // What counts as backlog is `isRetagBacklog` in write.ts, beside the conform
    // map that defines it — see its doc comment for why a preserved raw stopped
    // meaning "needs a retag" at the ADR-0058 2026-09-02 amendment.
    const ct = meta.content_type as string | undefined;
    if (ct) {
      const { narrowContentType, isRetagBacklog } = await import("./write.ts");
      if (isRetagBacklog(narrowContentType(ct))) {
        stats.contentTypeRetagBacklog[ct] = (stats.contentTypeRetagBacklog[ct] ?? 0) + 1;
      }
    }

    await upsertDocument({
      collection: name,
      path: rel,
      title,
      hash,
      body: raw,
      contentTypeRaw: ct ?? null,
      description: meta.description ?? null,
      tags: meta.tags ?? null,
      workstream: meta.workstream ?? null,
      authoredAt: authoredAtFromFrontmatter((meta as { authored_at?: unknown }).authored_at) ?? null,
      modifiedAt: statSync(abs).mtime,
      qualityScore: computeQualityScore(body, meta),
      contentHash: hash,
      origin: "fs",
      facets: deriveFacets(name, meta, rel),
      invalidation: invalidationColumn ? meta.invalidation : undefined,
    });
    if (invalidationColumn && meta.invalidation?.supersededBy) {
      supersessionQueue.push({ path: rel, ref: meta.invalidation.supersededBy });
    }
    stats.documentsWritten++;
    n++;

    if (!hashesDone.has(hash) && !opts.skipEmbed) {
      hashesDone.add(hash);
      // Inlines src/clawmem.ts::buildDocEmbedTask rather than importing it:
      // src/clawmem.ts calls main() at MODULE SCOPE, so importing it executes the
      // whole sqlite CLI against whatever argv this process happens to carry. The
      // shared thing that matters — splitDocument — is imported directly from
      // ../splitter.ts, so there is still exactly one splitter.
      //
      // `body` is the frontmatter-STRIPPED text, matching what the sqlite path
      // stores in content.doc — so the frontmatter fragment is SYNTHESIZED from
      // title/description/keywords (the master-harness-z7o4y fix, + 65amk keywords)
      // rather than re-parsed out of a body that no longer has any frontmatter to find.
      const fragments = splitDocument(body, reindexEmbedFrontmatter(title, meta));
      const canonicalId = canonicalDocId(name, rel);
      const queued: PendingFragment[] = [];
      for (let seq = 0; seq < fragments.length; seq++) {
        const frag = fragments[seq]!;
        queued.push({
          hash, seq, pos: frag.startLine,
          text: formatDocForEmbedding(frag.content, frag.label || title),
          fragmentType: frag.type, fragmentLabel: frag.label, canonicalId,
          relPath: rel,
        });
      }
      // Same vault the write path routes this document's vectors to (0ynkd).
      candidates.push({ hash, vault: resolveVault(name, rel), fragments: queued });
      if (candidates.length >= COVERAGE_CHECK_BATCH || opts.reembed) {
        await resolveCandidates();
      }
      if (pending.length >= batchSize) {
        await flush(false);
        log(
          `[${name}] ${stats.documentsWritten}/${files.length} docs, ` +
          `${stats.fragmentsEmbedded} fragments embedded, ` +
          `${stats.hashesAlreadyEmbedded} hashes already embedded`,
        );
      }
    }
  }
  await flush(true);

  // ---------------------------------------------------------------------
  // THE ABSENT-FROM-WALK SWEEP (master-harness-vn4rz.41).
  //
  // Runs AFTER the walk and after the final flush, so every file that exists
  // has already been upserted back to active=true and cannot be caught by its
  // own sweep. If the walk throws, this line is never reached and no sweep
  // runs — deliberately NOT wrapped in a try/catch, because a partially
  // completed walk's keep-set is exactly the evidence that must not drive a
  // deactivation.
  // ---------------------------------------------------------------------
  const decision = sweepDecision(opts, inScope.length);
  if (!decision.sweep) {
    stats.sweepSkippedReason = decision.reason;
  } else {
    const reason =
      `absent from reindex walk (clawmem pg reindex sweep, ` +
      `master-harness-vn4rz.41) at ${new Date().toISOString()}`;
    const res = await deactivateAbsentDocuments(name, inScope, reason);
    stats.documentsDeactivated = res.deactivated;
    stats.deactivatedPaths = res.deactivatedPaths;
    if (res.deactivated > 0) {
      log(`[${name}] sweep deactivated ${res.deactivated} document(s) absent from the walk`);
    }
  }

  // master-harness-vn4rz.84: superseded_by resolves against the collection's
  // final active set, after the walk and the sweep, so file order never
  // decides whether a replacement is found.
  const sup = await resolveFrontmatterSupersession(name, supersessionQueue);
  stats.frontmatterVocab.supersededByResolved += sup.resolved;
  stats.frontmatterVocab.supersededByUnresolved += sup.unresolved;

  stats.wallClockMs = Date.now() - t0;
  return stats;
}

/**
 * Run the doc_tier reconcile for every configured vault, ONE vault's fault
 * never failing another's pass (master-harness-vn4rz.77). A throw (e.g. nsfw
 * unreachable, or unmigrated in a way the column probe does not catch) is
 * reported through `onResult` as a `skipped` entry — never silent, never
 * fatal: the reconcile is a self-heal, and the sfw pass must not fail at its
 * very end over the other vault. `reconcile`/`configured` are test seams.
 */
export async function reconcileDocTierAllVaults(
  onResult: ReindexOptions["onDocTierReconcile"],
  reconcile: typeof reconcileDocTierForVault = reconcileDocTierForVault,
  configured: (v: Vault) => boolean = vaultIsConfigured,
): Promise<void> {
  for (const v of VAULTS) {
    if (!configured(v)) continue;
    let res: Awaited<ReturnType<typeof reconcileDocTierForVault>>;
    try {
      res = await reconcile(v);
    } catch (e) {
      res = { vault: v, skipped: `reconcile failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    onResult?.(res);
  }
}

/** Reindex every configured collection (or the named subset). */
export async function reindex(opts: ReindexOptions = {}): Promise<ReindexStats[]> {
  const wanted = new Set(opts.collections ?? []);
  const out: ReindexStats[] = [];
  for (const c of listCollections()) {
    if (wanted.size > 0 && !wanted.has(c.name)) continue;
    out.push(await workingOn(c.name, () =>
      reindexCollection(c.name, c.path, c.pattern, opts, c.frontmatter_map, c.content_type)));
  }
  // CONTENT GC (master-harness-vn4rz.49): its own transactions, AFTER the whole
  // pass, so no document upsert of this run is still pending. Orphan-hood is
  // purely referential (no documents / origin_documents row), so a --limit or
  // collection-scoped run cannot manufacture false orphans the way a truncated
  // walk manufactures false absences. SFW vault only, by construction.
  if (opts.gc === false) {
    opts.onContentGc?.({ skipped: "disabled by --no-gc" });
  } else if (!vaultIsConfigured("sfw")) {
    opts.onContentGc?.({ skipped: "sfw vault not configured" });
  } else {
    opts.onContentGc?.(await gcOrphanedContent({ vault: "sfw" }));
  }
  // DOC_TIER RECONCILE (master-harness-vn4rz.77): after the GC, so vectors it
  // just deleted are not re-examined. Migration 010's triggers keep
  // content_vectors.doc_tier current on every committed write but cannot see a
  // concurrent writer's uncommitted row; this pass closes that window. Both
  // vaults, because reindex routes collections to either (0ynkd). Cheap on a
  // converged vault: two scans, zero rows written.
  await reconcileDocTierAllVaults(opts.onDocTierReconcile);
  return out;
}
