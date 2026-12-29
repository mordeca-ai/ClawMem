/**
 * ClawMem Indexer - Vault walking, frontmatter parsing, SAME metadata extraction
 *
 * Combines QMD's document indexing with SAME's frontmatter metadata system.
 */

import { Glob } from "bun";
import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "fs";
import { basename, relative } from "path";
import matter from "gray-matter";
import { createHash } from "crypto";
import type { Store } from "./store.ts";
import { shownPath } from "./closed-collections.ts";
import { inferContentType, confidenceScore, type ContentType, type HalfLifeTable } from "./memory.ts";
import { getDefaultLlamaCpp } from "./llm.ts";
import {
  applyFrontmatterMap, frontmatterInstant, readFrontmatterInvalidation, supersededByPathCandidate,
  type FrontmatterInvalidation, type FrontmatterMap, type FrontmatterMapOutcome,
} from "./frontmatter-map.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * A frontmatter block that WAS present and that the YAML parser REFUSED.
 *
 * This is deliberately distinct from "the document declared no frontmatter":
 * an absent block is a legitimate authoring choice, a rejected block is a
 * defect in the document that silently costs it its metadata. Before
 * master-harness-vn4rz.34 the two were indistinguishable to every caller,
 * because parseDocument's `catch` swallowed the error whole.
 */
export interface FrontmatterParseFailure {
  /** The relativePath parseDocument was called with — i.e. the offending document. */
  path: string;
  /** gray-matter / js-yaml's own message, first line, verbatim. */
  message: string;
}

export interface ParsedDocument {
  body: string;
  meta: DocumentMeta;
  /**
   * Set ONLY when a frontmatter block failed to parse. Absent means either
   * "parsed cleanly" or "no frontmatter declared" — a caller that needs to
   * tell a parse FAILURE from a declared absence keys off this field's
   * presence, not off `meta` being empty.
   */
  frontmatterError?: FrontmatterParseFailure;
  /**
   * Which of the three frontmatter outcomes this document had
   * (master-harness-wzwh8): no block at all, a block that parsed, or a block
   * the parser refused (the vn4rz.34 case, which also sets frontmatterError).
   */
  frontmatter: "absent" | "parsed" | "failed";
  /**
   * Set ONLY when a block parsed cleanly but did not yield a usable `title`
   * and/or `content_type` (master-harness-wzwh8). Diagnostic only: it never
   * changes any `meta` value.
   */
  vocabGap?: FrontmatterVocabGap;
  /**
   * Set ONLY when the collection declared a frontmatter_map AND a block parsed
   * (master-harness-wzwh8.1): which fields the map filled, and any mapped
   * content_type value that was rejected (not a valid ContentType).
   */
  frontmatterMap?: FrontmatterMapOutcome;
}

/**
 * Frontmatter keys that look like a title / content type but that
 * parseDocument does NOT read. Recorded so a gap count says WHY a document is
 * title-less ("declared name:") rather than only THAT it is.
 */
export type UnconsumedFrontmatterKey = "name" | "type" | "metadata.type";

/**
 * A frontmatter block that parsed cleanly yet declared no usable `title` and/or
 * no usable `content_type` (master-harness-wzwh8). Unlike vn4rz.34's parse
 * failure there is no error here — the YAML is valid, it just uses keys the
 * indexer never reads — which is exactly why it went uncounted.
 */
export interface FrontmatterVocabGap {
  /** No string `title` — the stored title falls back to the first heading / filename. */
  titleMissing: boolean;
  /** No string `content_type` — falls back to the collection default / filename inference. */
  contentTypeMissing: boolean;
  /** Unconsumed look-alike keys the block DID declare, in fixed order. */
  declaredKeys: UnconsumedFrontmatterKey[];
}

/**
 * Per-collection fold of parseDocument outcomes (master-harness-wzwh8).
 * `examined` counts every document folded in, whatever its outcome.
 */
export interface FrontmatterVocabCounts {
  examined: number;
  noFrontmatter: number;
  unparseable: number;
  titleless: number;
  titlelessDeclaringName: number;
  contentTypeless: number;
  contentTypelessDeclaringType: number;
  contentTypelessDeclaringMetadataType: number;
  /**
   * master-harness-wzwh8.1: fills made by a collection's frontmatter_map, kept
   * separate from canonical `title:` / `content_type:` so a mapped fill is never
   * mistaken for an authored one. Always 0 on a collection without a map.
   */
  titleMapped: number;
  contentTypeMapped: number;
  /** Mapped content_type values that were not a valid ContentType and so NOT stored. */
  contentTypeMapRejected: number;
  /**
   * master-harness-vn4rz.84: parsed documents that declared a supersession
   * tombstone through the collection's frontmatter_map. Always 0 without the
   * invalidated_at / superseded_by map keys.
   */
  invalidatedByFrontmatter: number;
  /** Mapped invalidated_at values that were not an ISO date/datetime and so NOT applied. */
  invalidatedAtMapRejected: number;
  /**
   * Write outcomes, filled after the pass: superseded_by references that
   * resolved to a replacement document id, and those that did not (the
   * tombstone still applies; the superseded_by column stays NULL).
   */
  supersededByResolved: number;
  supersededByUnresolved: number;
}

export function emptyFrontmatterVocabCounts(): FrontmatterVocabCounts {
  return {
    examined: 0, noFrontmatter: 0, unparseable: 0,
    titleless: 0, titlelessDeclaringName: 0,
    contentTypeless: 0, contentTypelessDeclaringType: 0, contentTypelessDeclaringMetadataType: 0,
    titleMapped: 0, contentTypeMapped: 0, contentTypeMapRejected: 0,
    invalidatedByFrontmatter: 0, invalidatedAtMapRejected: 0,
    supersededByResolved: 0, supersededByUnresolved: 0,
  };
}

/**
 * Fold one parsed document into the collection counts. Pure, so both the
 * sqlite indexer and `pg reindex` share one definition of what is counted.
 */
export function noteFrontmatterVocab(
  counts: FrontmatterVocabCounts,
  doc: Pick<ParsedDocument, "frontmatter" | "vocabGap" | "frontmatterMap">
    & { meta?: Pick<DocumentMeta, "invalidation"> },
): void {
  counts.examined++;
  if (doc.frontmatter === "absent") { counts.noFrontmatter++; return; }
  if (doc.frontmatter === "failed") { counts.unparseable++; return; }
  const mapped = doc.frontmatterMap;
  if (mapped) {
    if (mapped.titleMapped) counts.titleMapped++;
    if (mapped.contentTypeMapped) counts.contentTypeMapped++;
    if (mapped.contentTypeRejected !== undefined) counts.contentTypeMapRejected++;
    if (mapped.invalidatedAtRejected !== undefined) counts.invalidatedAtMapRejected++;
  }
  if (doc.meta?.invalidation) counts.invalidatedByFrontmatter++;
  const gap = doc.vocabGap;
  if (!gap) return;
  if (gap.titleMissing) {
    counts.titleless++;
    if (gap.declaredKeys.includes("name")) counts.titlelessDeclaringName++;
  }
  if (gap.contentTypeMissing) {
    counts.contentTypeless++;
    if (gap.declaredKeys.includes("type")) counts.contentTypelessDeclaringType++;
    if (gap.declaredKeys.includes("metadata.type")) counts.contentTypelessDeclaringMetadataType++;
  }
}

/**
 * One summary line, or null when no parsed block lacked a title/content_type
 * and no frontmatter_map fill/rejection/tombstone happened (same
 * report-only-when-non-zero convention as the vn4rz.34 counter). On a
 * collection without a map the line is byte-identical to phase 1; the
 * `; frontmatter_map ...` tail appears only when the map filled or rejected a
 * title/content_type, and the `; supersession ...` tail (master-harness-vn4rz.84)
 * only when a tombstone was declared, resolved or rejected.
 */
export function formatFrontmatterVocab(c: FrontmatterVocabCounts): string | null {
  const mappedAny = c.titleMapped + c.contentTypeMapped + c.contentTypeMapRejected > 0;
  const supersessionAny =
    c.invalidatedByFrontmatter + c.invalidatedAtMapRejected +
    c.supersededByResolved + c.supersededByUnresolved > 0;
  if (c.titleless === 0 && c.contentTypeless === 0 && !mappedAny && !supersessionAny) return null;
  let line =
    `frontmatter: ${c.titleless} title-less (${c.titlelessDeclaringName} declare name:), ` +
    `${c.contentTypeless} content_type-less (${c.contentTypelessDeclaringType} declare type:, ` +
    `${c.contentTypelessDeclaringMetadataType} declare metadata.type); ` +
    `${c.noFrontmatter} without frontmatter, ${c.unparseable} unparseable (of ${c.examined} examined)`;
  if (mappedAny) {
    line +=
      `; frontmatter_map filled ${c.titleMapped} title, ${c.contentTypeMapped} content_type, ` +
      `rejected ${c.contentTypeMapRejected} content_type value(s)`;
  }
  if (supersessionAny) {
    line +=
      `; supersession ${c.invalidatedByFrontmatter} tombstoned, ` +
      `superseded_by ${c.supersededByResolved} resolved / ${c.supersededByUnresolved} unresolved, ` +
      `rejected ${c.invalidatedAtMapRejected} invalidated_at value(s)`;
  }
  return line;
}

/** Build the gap record from gray-matter's `data`; undefined when there is no gap. */
function frontmatterVocabGap(
  data: unknown,
  title: string | undefined,
  contentType: string | undefined,
): FrontmatterVocabGap | undefined {
  if (title !== undefined && contentType !== undefined) return undefined;
  const declaredKeys: UnconsumedFrontmatterKey[] = [];
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    if (d.name != null) declaredKeys.push("name");
    if (d.type != null) declaredKeys.push("type");
    const m = d.metadata;
    if (m !== null && typeof m === "object" && !Array.isArray(m) && (m as Record<string, unknown>).type != null) {
      declaredKeys.push("metadata.type");
    }
  }
  return { titleMissing: title === undefined, contentTypeMissing: contentType === undefined, declaredKeys };
}

/**
 * Normalize a frontmatter `keywords` value to the single string persisted in
 * `documents.keywords` (master-harness-65amk).
 *
 * - YAML list → elements joined with ", " (the same separator splitDocument's
 *   extractFrontmatter uses for arrays, so the embedded text is identical
 *   whichever form the author wrote). String/number/boolean elements are
 *   stringified and trimmed; empty, null and object elements are dropped.
 * - string → trimmed, otherwise stored verbatim (not re-split).
 * - anything else (number, boolean, Date, object, null) → undefined, the same
 *   runtime type guard `title`/`description` get against gray-matter coercion.
 * An empty result is undefined, so "no keywords" never writes or embeds anything.
 */
export function normalizeKeywords(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") continue;
      const part = String(item).trim();
      if (part) parts.push(part);
    }
    return parts.length > 0 ? parts.join(", ") : undefined;
  }
  return undefined;
}

export interface DocumentMeta {
  title?: string;
  description?: string;
  /**
   * master-harness-65amk: frontmatter `keywords`, normalized to ONE string
   * (see normalizeKeywords) — persisted to documents.keywords and embedded as a
   * `frontmatter` fragment labeled `keywords`.
   */
  keywords?: string;
  tags?: string[];
  domain?: string;
  workstream?: string;
  content_type?: ContentType;
  review_by?: string;
  /** §51.1: authorship time (UTC ISO) from frontmatter; null = declared-but-invalid or absent → clears/leaves per branch */
  authored_at?: string | null;
  /**
   * master-harness-vn4rz.84: the document's own supersession tombstone, read
   * through the collection's frontmatter_map. Same tri-state as authored_at:
   * an object APPLIES the tombstone, null CLEARS a frontmatter-sourced one
   * (and only that), undefined (frontmatter parse failure) leaves stored state.
   */
  invalidation?: FrontmatterInvalidation | null;
}

// =============================================================================
// Authored-at Frontmatter Adapter (§51.1 D5)
// =============================================================================

// Strict date-only form, normalized to UTC midnight. Acceptance must not depend
// on YAML quoting: quoted "2025-03-01" (string) and unquoted 2025-03-01
// (gray-matter coerces to Date) are equivalent. The parser itself lives in
// frontmatter-map.ts (frontmatterInstant) so the mapped invalidated_at
// (master-harness-vn4rz.84) shares this exact definition.

/**
 * Frontmatter-specific adapter, distinct from the transcript rule: gray-matter
 * has already discarded the lexical form, so Date instances are validated as
 * finite Dates rather than re-parsed as RFC3339 strings. Returns UTC ISO or
 * null (invalid/absent). Date-only precision is legitimate for hand-dated
 * notes — sub-day uncertainty is insignificant against ClawMem's half-lives.
 */
export function authoredAtFromFrontmatter(value: unknown): string | null {
  return frontmatterInstant(value);
}

export interface IndexStats {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  /** §51.1: dated-only metadata transitions (authored_at set without touching modified_at / A-MEM) */
  dated: number;
  /**
   * master-harness-wzwh8: frontmatter vocabulary gaps among the documents this
   * pass actually PARSED (new, changed, reactivated, or every file under
   * `--force`). Unchanged files take the content-hash short-circuit and are not
   * parsed, so an incremental pass reports only what it touched. Optional so
   * callers that build their own aggregate IndexStats keep compiling.
   */
  frontmatterVocab?: FrontmatterVocabCounts;
  /**
   * master-harness-vn4rz.154: changed documents whose body hash stayed the same but whose
   * embedded frontmatter (title / description / keywords) changed, requeued for re-embed.
   * Optional for the same reason as frontmatterVocab.
   */
  requeuedFrontmatter?: number;
}

// =============================================================================
// Exclusion Rules
// =============================================================================

export const EXCLUDED_DIRS = new Set([
  "_PRIVATE",
  ".clawmem",
  ".git",
  ".obsidian",
  ".logseq",
  ".foam",
  ".dendron",
  ".trash",
  ".stversions",
  "node_modules",
  ".cache",
  "vendor",
  "dist",
  "build",
  "gits",
  "scraped",
]);

export function shouldExclude(relativePath: string): boolean {
  const segments = relativePath.split("/");
  // Leading "_" = out-of-default-scope convention (master-harness ADR-0071:
  // _superseded/, _quarantine/, _reviews/ archive dirs must never be indexed).
  return segments.some(
    s => EXCLUDED_DIRS.has(s) || (s.startsWith(".") && s !== ".") || s.startsWith("_")
  );
}

// =============================================================================
// Content Hashing
// =============================================================================

/**
 * master-harness-vn4rz.154: true when a field that feeds an embedded fragment (title,
 * description, keywords) differs between `prev` and the row as written now. Read back from
 * the row rather than recomputed from frontmatter, so "unchanged" means exactly what the
 * write path stored (undefined leaves a column untouched).
 */
export function embeddedFrontmatterChanged(
  db: Database,
  docId: number,
  prev: { title: string; description: string | null; keywords: string | null },
): boolean {
  const now = db.prepare("SELECT title, description, keywords FROM documents WHERE id = ?").get(docId) as
    { title: string; description: string | null; keywords: string | null } | null;
  if (!now) return false;
  return now.title !== prev.title
    || (now.description ?? null) !== (prev.description ?? null)
    || (now.keywords ?? null) !== (prev.keywords ?? null);
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

// =============================================================================
// Title Extraction
// =============================================================================

export function extractTitle(content: string, filename: string): string {
  const lines = content.split("\n");
  for (const line of lines) {
    const match = line.match(/^#+\s+(.+)/);
    if (match?.[1]) return match[1].trim();
  }
  return basename(filename).replace(/\.(md|txt)$/i, "");
}

// =============================================================================
// Frontmatter Parsing
// =============================================================================

/**
 * `frontmatterMap` (master-harness-wzwh8.1) is the collection's OPT-IN key map;
 * undefined = canonical keys only, byte-for-byte the pre-map behaviour. Every
 * indexing path passes it from the same collection config entry (sqlite via
 * collectionIndexOptions, pg reindex / origin-load from the listed collection).
 *
 * `hiddenPath` stands in for the path of a closed collection's document in a warning. The parser's
 * message quotes the frontmatter, so then only the place of the error is named.
 */
export function parseDocument(
  content: string,
  relativePath: string,
  defaultContentType?: string,
  frontmatterMap?: FrontmatterMap,
  hiddenPath: () => string | null = () => null,
): ParsedDocument {
  // gray-matter coerces YAML values: `title: 2023-09-27` → Date, `title: true` → boolean.
  // All frontmatter fields must be runtime-checked to prevent SQLite binding errors.
  const str = (v: unknown): string | undefined =>
    typeof v === "string" ? v || undefined : undefined;
  try {
    // The `{}` is load-bearing, not noise (master-harness-vn4rz.34).
    //
    // gray-matter memoizes by content string — but ONLY on the no-options call
    // path (`if (!options) { ...matter.cache[content]... }`), and it writes the
    // cache entry BEFORE parsing. So when the YAML parser throws, the
    // half-built, EMPTY result stays cached: every later call on identical
    // content returns that empty parse and never throws again. The failure
    // would then be warned about and counted exactly once per process, and any
    // subsequent document with byte-identical content would be silently
    // mis-parsed with `frontmatterError` absent — i.e. the guard below would
    // report a clean parse for a malformed document.
    // Passing an options object takes the uncached path. Parsing is otherwise
    // unchanged: gray-matter fills every default from `{}`.
    const parsed = matter(content, {});
    const { data, content: body } = parsed;
    // master-harness-wzwh8: was a block PRESENT? gray-matter reports "---\n---"
    // with matter === "" but isEmpty === true, and no block at all as
    // matter === "" with isEmpty false.
    const blockPresent = parsed.matter !== "" || (parsed as { isEmpty?: boolean }).isEmpty === true;
    // master-harness-wzwh8.1: canonical keys first; the collection's map fills
    // only what they left absent. Without a map these ARE the canonical values.
    let title = str(data.title);
    let declaredContentType = str(data.content_type);
    let mapOutcome: FrontmatterMapOutcome | undefined;
    // master-harness-vn4rz.84: null unless the map declares the supersession
    // keys AND the document fills one; null CLEARS a frontmatter-sourced
    // invalidation on write. The bare `invalidated_at:` / `superseded_by:` keys
    // are deliberately not read without a map (see frontmatter-map.ts).
    let invalidation: FrontmatterInvalidation | null = null;
    if (frontmatterMap && blockPresent) {
      const m = applyFrontmatterMap(data, frontmatterMap, title, declaredContentType);
      title = m.title;
      declaredContentType = m.contentType;
      mapOutcome = m.outcome;
      const inv = readFrontmatterInvalidation(data, frontmatterMap);
      invalidation = inv.invalidation;
      if (inv.invalidatedAtRejected !== undefined) {
        mapOutcome.invalidatedAtRejected = inv.invalidatedAtRejected;
      }
    }
    const vocabGap = blockPresent
      ? frontmatterVocabGap(data, title, declaredContentType)
      : undefined;
    return {
      body,
      frontmatter: blockPresent ? "parsed" : "absent",
      ...(vocabGap ? { vocabGap } : {}),
      ...(mapOutcome ? { frontmatterMap: mapOutcome } : {}),
      meta: {
        title,
        description: str(data.description),
        keywords: normalizeKeywords(data.keywords),
        tags: Array.isArray(data.tags) ? data.tags.map(String) : undefined,
        domain: str(data.domain),
        workstream: str(data.workstream),
        // Precedence (rvzn8.2): explicit frontmatter > per-collection default > filename
        // inference. A configured default KILLS inference for the collection.
        // A mapped value reaching here is already a valid ContentType (a rejected
        // one was dropped by applyFrontmatterMap), so it falls through like absence.
        content_type: (declaredContentType as ContentType)
          || (defaultContentType as ContentType | undefined)
          || inferContentType(relativePath),
        review_by: str(data.review_by),
        // §51.1: string | null — null means "not validly declared", which CLEARS
        // on the changed-content path (frontmatter is authoritative there).
        authored_at: authoredAtFromFrontmatter(data.authored_at),
        invalidation,
      },
    };
  } catch (err) {
    // A frontmatter block WAS present and the YAML parser refused it.
    //
    // The fallback BEHAVIOUR is unchanged (master-harness-vn4rz.34 deliberately
    // changed visibility, not parsing semantics): the whole content stays as
    // body, content_type falls back to the per-collection default or filename
    // inference, and authored_at stays undefined (= leave any stored value
    // untouched) because a parse failure is not a declared absence.
    //
    // What changed is that the failure is no longer SILENT. It used to be a
    // bare `catch {}`, and that cost three things at once, none of them
    // observable by anyone:
    //   1. title/description/tags/domain/workstream were dropped;
    //   2. content_type was NOT dropped — it fell through to filename
    //      inference, so the document got a CONFIDENTLY WRONG declared type
    //      rather than an absent one, and with it the wrong decay curve
    //      (cf. ADR-0143's amendment: inference mis-typed 100 of 118 ADRs);
    //   3. the raw YAML stayed in the body and was embedded as prose,
    //      polluting the vector layer with metadata text.
    // A malformed document must STAY malformed and become VISIBLE — the fix is
    // never to widen the parser or pre-sanitize the YAML.
    const message = (err instanceof Error ? err.message : String(err)).split("\n")[0]!;
    const hidden = hiddenPath();
    const at = (err as { mark?: { line: number; column: number } } | null)?.mark;
    const place = at ? `at line ${at.line + 1}, column ${at.column + 1}` : "place unknown";
    console.warn(
      `[indexer] frontmatter parse FAILED path=${hidden ?? relativePath} error=${JSON.stringify(hidden === null ? message : place)} ` +
      `— title/description/tags/domain/workstream DROPPED, content_type fell back to inference, ` +
      `raw frontmatter retained in body (will be embedded as prose)`,
    );
    return {
      body: content,
      meta: {
        content_type: (defaultContentType as ContentType | undefined) || inferContentType(relativePath),
      },
      frontmatterError: { path: relativePath, message },
      frontmatter: "failed",
    };
  }
}

// =============================================================================
// Quality Scoring
// =============================================================================

export function computeQualityScore(body: string, meta: DocumentMeta): number {
  let score = 0.3; // Base

  // Length signals
  if (body.length > 200) score += 0.1;
  if (body.length > 500) score += 0.1;

  // Structure signals
  if (/^##\s+/m.test(body)) score += 0.1;
  if (/^[-*]\s+/m.test(body)) score += 0.05;

  // Decision/commitment keywords
  if (/\b(decided?\s+to|chose|will\s+use|switching\s+to|going\s+with|selected|adopted)\b/i.test(body)) {
    score += 0.15;
  }

  // Correction keywords
  if (/\b(fix(ed)?|bug|resolved|corrected|patched|root\s+cause)\b/i.test(body)) {
    score += 0.1;
  }

  // Frontmatter richness: +0.05 per populated field, max +0.15
  let metaBonus = 0;
  if (meta.tags && meta.tags.length > 0) metaBonus += 0.05;
  if (meta.domain) metaBonus += 0.05;
  if (meta.workstream) metaBonus += 0.05;
  score += Math.min(0.15, metaBonus);

  // Penalty for trivial stubs
  if (body.length < 50) score -= 0.1;

  return Math.max(0, Math.min(1.0, score));
}

// =============================================================================
// Frontmatter supersession writes (master-harness-vn4rz.84)
// =============================================================================

/**
 * The `invalidation_source` a frontmatter tombstone is written with. It is the
 * ONLY source a re-index may clear: an invalidation written by the decision
 * extractor ('contradiction') or a legacy row with a NULL source survives every
 * re-index, because the file never declared it and so cannot retract it.
 */
export const FRONTMATTER_INVALIDATION_SOURCE = "frontmatter";

/**
 * Apply (object) or clear (null) one document's frontmatter tombstone on its
 * sqlite row; undefined (frontmatter parse failure) writes nothing. Returns
 * true when the row now carries a frontmatter-sourced invalidation, so the
 * caller can queue its superseded_by reference for resolution.
 *
 *   - APPLY never overwrites an invalidation from another source: the WHERE
 *     admits only a live row or one this path already owns. An explicit
 *     invalidated_at wins; otherwise the row keeps its earlier frontmatter
 *     stamp, else gets index time (`now`). superseded_by is reset here and
 *     re-resolved after the pass (resolveSupersededBy).
 *   - CLEAR touches only rows whose invalidation_source is 'frontmatter'.
 */
export function writeFrontmatterInvalidation(
  db: Database,
  docId: number,
  invalidation: FrontmatterInvalidation | null | undefined,
  now: string,
): boolean {
  if (invalidation === undefined) return false;
  if (invalidation === null) {
    db.prepare(
      `UPDATE documents SET invalidated_at = NULL, invalidation_source = NULL, superseded_by = NULL
        WHERE id = $id AND invalidation_source = $src`,
    ).run({ $id: docId, $src: FRONTMATTER_INVALIDATION_SOURCE });
    return false;
  }
  const res = db.prepare(
    `UPDATE documents
        SET invalidated_at = COALESCE($at, CASE WHEN invalidation_source = $src THEN invalidated_at END, $now),
            invalidation_source = $src,
            superseded_by = NULL
      WHERE id = $id AND (invalidated_at IS NULL OR invalidation_source = $src)`,
  ).run({ $at: invalidation.at, $now: now, $id: docId, $src: FRONTMATTER_INVALIDATION_SOURCE });
  return res.changes > 0;
}

/**
 * Resolve a superseded_by reference to the replacement's document id within
 * the same collection: the exact collection-relative path of an active
 * document first, then a title that exactly ONE other active document
 * carries. A document never resolves to itself. null = unresolved.
 */
export function resolveSupersededBy(
  db: Database,
  collection: string,
  docId: number,
  ref: string,
): number | null {
  const byPath = db.prepare(
    `SELECT id FROM documents WHERE collection = ? AND path = ? AND active = 1 AND id != ? LIMIT 1`,
  ).get(collection, supersededByPathCandidate(ref), docId) as { id: number } | null;
  if (byPath) return byPath.id;
  const byTitle = db.prepare(
    `SELECT id FROM documents WHERE collection = ? AND title = ? AND active = 1 AND id != ? LIMIT 2`,
  ).all(collection, ref, docId) as { id: number }[];
  return byTitle.length === 1 ? byTitle[0]!.id : null;
}

// =============================================================================
// Collection Indexing
// =============================================================================

// Expand top-level brace patterns into individual glob strings.
// e.g. "{MEMORY.md,memory/x.md}" => ["MEMORY.md", "memory/x.md"]
// Patterns without braces pass through unchanged.
function expandBraces(pattern: string): string[] {
  const match = pattern.match(/^\{(.+)\}$/);
  if (!match) return [pattern];
  return match[1]!.split(",").map(s => s.trim());
}

/**
 * Collections that are never reconciled against a filesystem root (§55.6 D5).
 *
 * `_clawmem` holds DB-created memory — observations, handoffs, deductions — which has no file
 * behind it. Reconciling it against any root deactivates every row and nothing brings them back.
 * §55.1 required reserving it for one tool; enforcing it in the reconciler covers every present
 * and future caller instead.
 */
export const RESERVED_COLLECTIONS = new Set(["_clawmem"]);

export async function indexCollection(
  store: Store,
  collectionName: string,
  collectionPath: string,
  pattern: string = "**/*.md",
  options?: {
    forceEnrich?: boolean; force?: boolean; importMode?: boolean; defaultContentType?: string;
    /** master-harness-wzwh8.1: the collection's frontmatter_map; pass via collectionIndexOptions(). */
    frontmatterMap?: FrontmatterMap;
    /** master-harness-vn4rz.94: the collection's half_lives override (stored confidence); via collectionIndexOptions(). */
    halfLives?: HalfLifeTable;
  }
): Promise<IndexStats> {
  if (RESERVED_COLLECTIONS.has(collectionName)) {
    throw new Error(
      `Collection '${collectionName}' is database-created memory and has no filesystem source; ` +
      `it cannot be reconciled against a root.`,
    );
  }
  const frontmatterVocab = emptyFrontmatterVocabCounts();
  const stats: IndexStats = { added: 0, updated: 0, unchanged: 0, removed: 0, dated: 0, frontmatterVocab };
  const activePaths = new Set<string>();

  // importMode: an additive DB-born ingest routed through the filesystem pipeline via a
  // TRANSIENT staging root (`clawmem mine`). Rows are stamped origin 'api' — on insert AND on
  // every update path, so a re-imported changed chunk never flips to 'fs' — and the
  // whole-collection absence reconciliation below is skipped: absence from one run's staging
  // snapshot means nothing, and a later import into the same collection must never deactivate
  // earlier batches.
  const rowOrigin = options?.importMode ? "api" as const : "fs" as const;

  // Get LLM instance for A-MEM enrichment
  const llm = getDefaultLlamaCpp();

  // Bun.Glob doesn't support brace expansion {a,b,c} — expand manually
  const patterns = expandBraces(pattern);
  const seen = new Set<string>();
  const allEntries: string[] = [];
  for (const p of patterns) {
    const glob = new Glob(p);
    for (const f of glob.scanSync({ cwd: collectionPath, followSymlinks: false, absolute: false })) {
      if (!seen.has(f)) {
        seen.add(f);
        allEntries.push(f);
      }
    }
  }

  // Collect doc IDs that need post-index enrichment (deferred until after commit)
  const enrichQueue: { docId: number; isNew: boolean }[] = [];

  // master-harness-vn4rz.84: superseded_by references, resolved after the walk
  // (and after the absence sweep) so a replacement indexed later in this same
  // pass, in any file order, is found.
  const supersessionQueue: { docId: number; ref: string }[] = [];
  const applyInvalidation = (docId: number, meta: DocumentMeta, now: string): void => {
    if (writeFrontmatterInvalidation(store.db, docId, meta.invalidation, now) && meta.invalidation?.supersededBy) {
      supersessionQueue.push({ docId, ref: meta.invalidation.supersededBy });
    }
  };

  // Wrap all DB writes in a transaction for atomicity
  store.db.exec("BEGIN");
  try {
    for (const relativePath of allEntries) {
      if (shouldExclude(relativePath)) continue;

      activePaths.add(relativePath);
      const shown = () => shownPath(store.db, collectionName, relativePath);
      const hidden = () => (shown() === relativePath ? null : shown());
      const absolutePath = `${collectionPath}/${relativePath}`;

      let content: string;
      let mtime: Date;
      try {
        content = readFileSync(absolutePath, "utf-8");
        mtime = statSync(absolutePath).mtime;
      } catch {
        continue; // File may have been deleted between scan and read
      }

      const contentHash = hashContent(content);
      const now = new Date().toISOString();

      // Check if document already exists
      const existing = store.findActiveDocument(collectionName, relativePath);

      if (existing) {
        // Check if content changed via content hash
        const existingRow = store.db.prepare(
          "SELECT content_hash, authored_at, origin, invalidation_source, superseded_by FROM documents WHERE id = ?"
        ).get(existing.id) as {
          content_hash: string | null; authored_at: string | null; origin: string | null;
          invalidation_source: string | null; superseded_by: number | null;
        } | null;

        // Ownership-collision boundary: a row explicitly owned by the OPPOSITE origin is
        // never silently taken over — the same rule saveMemory enforces for API writes onto
        // filesystem rows, applied symmetrically (an import colliding with a real file, or a
        // file appearing at an API row's path). Skip the write and surface it; NULL is the
        // only claimable state, adopted by the first writer to touch it.
        if (existingRow?.origin != null && existingRow.origin !== rowOrigin) {
          console.warn(
            `[indexer] ownership collision: ${collectionName}/${shown()} is ` +
            `'${existingRow.origin}'-owned; ${rowOrigin === "api" ? "import" : "filesystem"} write skipped`,
          );
          continue;
        }

        // §55.6 D7: `--force` re-parses and rewrites every file by bypassing this
        // content-hash short-circuit. It replaces a blanket `UPDATE documents SET active = 0`
        // that deactivated EVERY row in the vault — including `_clawmem` rows, which have no
        // filesystem source and so were never reconstructed, with no `archived_at` and
        // therefore no supported restore.
        if (existingRow?.content_hash === contentHash && !options?.force) {
          stats.unchanged++;
          // Origin adoption on the unchanged path: legacy NULL rows heal to their owner HERE
          // — there is no open-time backfill (content_hash proves nothing about ownership;
          // mined imports write it too), and this short-circuit is the only write path an
          // unchanged file ever takes.
          if (existingRow.origin === null) {
            store.db.prepare("UPDATE documents SET origin = ? WHERE id = ?").run(rowOrigin, existing.id);
          }
          // §51.1 D5: unchanged-row adoption — a NULL row whose frontmatter
          // already declares authored_at adopts it metadata-only (no modified_at
          // bump, no A-MEM). The frontmatter-block substring pre-check gates the
          // full parse so undated vaults pay near-zero.
          if (existingRow.authored_at === null && content.startsWith("---")) {
            const fmEnd = content.indexOf("\n---", 3);
            if (fmEnd !== -1 && content.slice(0, fmEnd).includes("authored_at")) {
              const { meta: adoptMeta } = parseDocument(content, relativePath, options?.defaultContentType, options?.frontmatterMap, hidden);
              if (typeof adoptMeta.authored_at === "string") {
                store.updateDocumentMeta(existing.id, { authored_at: adoptMeta.authored_at });
                stats.dated++;
              }
            }
          }
          // master-harness-vn4rz.84: an unchanged tombstone whose superseded_by
          // did not resolve when it was written is retried on every pass, so a
          // replacement written AFTER the tombstone is linked without touching
          // the superseded file. Only these rows pay the parse.
          if (existingRow.invalidation_source === FRONTMATTER_INVALIDATION_SOURCE && existingRow.superseded_by === null) {
            const { meta: tombMeta } = parseDocument(content, relativePath, options?.defaultContentType, options?.frontmatterMap, hidden);
            if (tombMeta.invalidation?.supersededBy) {
              supersessionQueue.push({ docId: existing.id, ref: tombMeta.invalidation.supersededBy });
            }
          }
          if (options?.forceEnrich) {
            // --enrich: queue unchanged docs for full enrichment (entity extraction, links)
            enrichQueue.push({ docId: existing.id, isNew: true });
          }
          continue;
        }

        // Content changed — parse, then check for the §51.1 dated-only
        // transition first: body and every persisted metadata field unchanged
        // with only authored_at differing → update authored_at + content_hash
        // only. modified_at is preserved, stored confidence stays untouched,
        // and no A-MEM enrichment is queued — re-mining an existing vault dates
        // documents without operational side-effects.
        const parsedDoc = parseDocument(content, relativePath, options?.defaultContentType, options?.frontmatterMap, hidden);
        noteFrontmatterVocab(frontmatterVocab, parsedDoc);
        const { body, meta } = parsedDoc;
        const title = (typeof meta.title === "string" && meta.title) ? meta.title : extractTitle(body, relativePath);
        const docHash = hashContent(body);
        const contentType = meta.content_type || inferContentType(relativePath);

        // master-harness-vn4rz.84: before the dated-only short-circuit below,
        // which `continue`s past the normal write — a tombstone added in the
        // same edit as an authored_at change must still land.
        applyInvalidation(existing.id, meta, now);

        const prev = store.db.prepare(
          "SELECT hash, title, domain, workstream, tags, content_type, review_by, authored_at, description, keywords FROM documents WHERE id = ?"
        ).get(existing.id) as { hash: string; title: string; domain: string | null; workstream: string | null; tags: string | null; content_type: string; review_by: string | null; authored_at: string | null; description: string | null; keywords: string | null } | null;

        // "Unchanged" per field mirrors what the normal path would write: fields
        // the normal path leaves untouched (undefined) count as unchanged.
        const datedOnly = prev !== null
          && meta.authored_at !== undefined
          && (meta.authored_at ?? null) !== prev.authored_at
          && docHash === prev.hash
          && title === prev.title
          && (meta.domain === undefined || meta.domain === (prev.domain ?? undefined))
          && (meta.workstream === undefined || meta.workstream === (prev.workstream ?? undefined))
          && (meta.tags === undefined || JSON.stringify(meta.tags) === prev.tags)
          && contentType === prev.content_type
          && (meta.review_by === undefined || meta.review_by === (prev.review_by ?? undefined));

        if (datedOnly) {
          store.updateDocumentMeta(existing.id, { authored_at: meta.authored_at });
          store.db.prepare("UPDATE documents SET content_hash = ?, origin = ? WHERE id = ?").run(contentHash, rowOrigin, existing.id);
          stats.dated++;
          continue;
        }

        store.insertContent(docHash, body, now);
        store.updateDocument(existing.id, title, docHash, mtime.toISOString());

        // Update SAME metadata
        store.updateDocumentMeta(existing.id, {
          domain: meta.domain,
          workstream: meta.workstream,
          description: meta.description,
          keywords: meta.keywords,
          tags: meta.tags ? JSON.stringify(meta.tags) : undefined,
          content_type: contentType,
          review_by: meta.review_by,
          confidence: confidenceScore(contentType, mtime, 0, undefined, undefined, undefined, options?.halfLives),
          quality_score: computeQualityScore(body, meta),
          // §51.1: authoritative on the changed path — string sets, null clears,
          // undefined (frontmatter parse failure) leaves the stored value.
          authored_at: meta.authored_at,
        });

        // Update content_hash for next incremental check
        store.db.prepare("UPDATE documents SET content_hash = ?, origin = ? WHERE id = ?").run(contentHash, rowOrigin, existing.id);

        // master-harness-vn4rz.154: vectors are keyed on the BODY hash, but title, description
        // and keywords are embedded too (s1lli / 65amk frontmatter fragments). A frontmatter-
        // only edit keeps the body hash, so the reset_embed_on_hash_change trigger never fires
        // and the stale fragments stayed live (a repaired description was still served from
        // its truncated predecessor). Requeue the hash; the embedder rebuilds every fragment
        // and markEmbedSynced prunes seqs the new layout no longer produces. State-only: the
        // indexer does not hold the embedding lease, so it never deletes vectors itself.
        if (prev !== null && docHash === prev.hash && embeddedFrontmatterChanged(store.db, existing.id, prev)) {
          store.db.prepare(
            "UPDATE documents SET embed_state = 'pending', embed_attempts = 0, embed_error = NULL WHERE hash = ? AND active = 1"
          ).run(docHash);
          stats.requeuedFrontmatter = (stats.requeuedFrontmatter ?? 0) + 1;
        }

        // Defer A-MEM enrichment until after commit
        enrichQueue.push({ docId: existing.id, isNew: false });

        stats.updated++;
      } else {
        // Check for an inactive doc at the same path — reactivate instead of inserting.
        // §55.6 D9: ONLY a row this reconciler deactivated for absence may come back. A row
        // deactivated by `memory_forget` or by lifecycle archival is a memory decision, and
        // reactivating it silently undid that decision — measured: a forget on a file-backed
        // document survived only until the next `.md` change in its collection.
        // NULL = legacy pre-migration row, treated as 'absent' so it is not stranded.
        const inactiveRow = store.db.prepare(
          "SELECT id, hash, deactivated_reason, origin FROM documents WHERE collection = ? AND path = ? AND active = 0"
        ).get(collectionName, relativePath) as { id: number; hash: string; deactivated_reason: string | null; origin: string | null } | null;

        // Forgotten / archived: leave it alone. Skipping the file — rather than falling through
        // to the insert branch — is load-bearing: inserting would create a SECOND row at the
        // same (collection, path) and resurrect the content under a new id, which is the same
        // bug wearing a different shape.
        if (inactiveRow && inactiveRow.deactivated_reason !== null && inactiveRow.deactivated_reason !== "absent") {
          continue;
        }

        // Ownership-collision boundary (same rule as the active branch): an inactive row
        // explicitly owned by the opposite origin is neither reactivated nor shadowed by a
        // second insert at its path. Skip the file; resolving the collision is a deliberate
        // operator action, never an indexing side effect.
        if (inactiveRow && inactiveRow.origin != null && inactiveRow.origin !== rowOrigin) {
          console.warn(
            `[indexer] ownership collision: ${collectionName}/${shown()} (inactive) is ` +
            `'${inactiveRow.origin}'-owned; ${rowOrigin === "api" ? "import" : "filesystem"} write skipped`,
          );
          continue;
        }
        const inactive = inactiveRow;

        const parsedDoc = parseDocument(content, relativePath, options?.defaultContentType, options?.frontmatterMap, hidden);
        noteFrontmatterVocab(frontmatterVocab, parsedDoc);
        const { body, meta } = parsedDoc;
        const title = (typeof meta.title === "string" && meta.title) ? meta.title : extractTitle(body, relativePath);
        const docHash = hashContent(body);
        const contentType = meta.content_type || inferContentType(relativePath);

        store.insertContent(docHash, body, now);

        if (inactive) {
          // Reactivate existing row. §55.6 D9: clear the provenance on the way back.
          store.db.prepare("UPDATE documents SET active = 1, hash = ?, title = ?, modified_at = ?, content_hash = ?, origin = ?, deactivated_reason = NULL WHERE id = ?")
            .run(docHash, title, mtime.toISOString(), contentHash, rowOrigin, inactive.id);
          store.updateDocumentMeta(inactive.id, {
            domain: meta.domain,
            workstream: meta.workstream,
            description: meta.description,
            keywords: meta.keywords,
            tags: meta.tags ? JSON.stringify(meta.tags) : undefined,
            content_type: contentType,
            review_by: meta.review_by,
            confidence: confidenceScore(contentType, mtime, 0, undefined, undefined, undefined, options?.halfLives),
            quality_score: computeQualityScore(body, meta),
            authored_at: meta.authored_at,
          });
          applyInvalidation(inactive.id, meta, now);
          enrichQueue.push({ docId: inactive.id, isNew: false });
        } else {
          // Truly new document
          store.insertDocument(collectionName, relativePath, title, docHash, now, mtime.toISOString(), meta.description ?? null, rowOrigin, meta.keywords ?? null);
          const newDoc = store.findActiveDocument(collectionName, relativePath);
          if (newDoc) {
            store.updateDocumentMeta(newDoc.id, {
              domain: meta.domain,
              workstream: meta.workstream,
              description: meta.description,
              keywords: meta.keywords,
              tags: meta.tags ? JSON.stringify(meta.tags) : undefined,
              content_type: contentType,
              review_by: meta.review_by,
              confidence: confidenceScore(contentType, mtime, 0, undefined, undefined, undefined, options?.halfLives),
              quality_score: computeQualityScore(body, meta),
              authored_at: meta.authored_at,
            });
            store.db.prepare("UPDATE documents SET content_hash = ? WHERE id = ?").run(contentHash, newDoc.id);
            applyInvalidation(newDoc.id, meta, now);
            enrichQueue.push({ docId: newDoc.id, isNew: true });
          }
        }

        stats.added++;
      }
    }

    // Deactivate documents that no longer exist on disk. Origin-aware: only rows the
    // filesystem indexer owns (origin = 'fs') are enumerated — DB-born rows (hooks,
    // saveMemory, beads, REST; origin = 'api') have no backing file BY DESIGN, and
    // reconciling them against disk deactivated them on every pass. NULL-origin legacy
    // rows are exempt too (fail-safe; they are adopted by the next writer to touch them —
    // there is no backfill, and content_hash proves nothing about ownership since mined
    // imports write it too). Skipped entirely in importMode: the
    // staging root is transient, so absence from it means nothing.
    if (!options?.importMode) {
      const storedPaths = store.getReconcilableDocumentPaths(collectionName);
      for (const storedPath of storedPaths) {
        if (!activePaths.has(storedPath)) {
          // §55.6 D9: record WHY. Only 'absent' is reversible by a later reconciliation.
          store.deactivateDocument(collectionName, storedPath, "absent");
          stats.removed++;
        }
      }
    }

    // master-harness-vn4rz.84: resolve superseded_by against the collection's
    // final active set. Unresolved leaves the column NULL; the tombstone stands.
    for (const { docId, ref } of supersessionQueue) {
      const target = resolveSupersededBy(store.db, collectionName, docId, ref);
      store.db.prepare("UPDATE documents SET superseded_by = ? WHERE id = ? AND invalidation_source = ?")
        .run(target, docId, FRONTMATTER_INVALIDATION_SOURCE);
      if (target === null) frontmatterVocab.supersededByUnresolved++;
      else frontmatterVocab.supersededByResolved++;
    }

    store.db.exec("COMMIT");
  } catch (err) {
    store.db.exec("ROLLBACK");
    throw err;
  }

  // A-MEM enrichment runs after successful commit (LLM calls should not block transaction)
  // forceEnrich overrides isNew to true — triggers full pipeline (entity extraction, links, evolution)
  for (const { docId, isNew } of enrichQueue) {
    await store.postIndexEnrich(llm, docId, options?.forceEnrich ? true : isNew);
  }

  return stats;
}
