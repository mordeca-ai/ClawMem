/**
 * Staleness Check Hook - SessionStart
 *
 * Fires at session start. Finds documents that have a review_by date
 * in the past and haven't been updated recently. Injects a gentle
 * reminder to review them.
 */

import type { Store } from "../store.ts";
import type { HookInput, HookOutput } from "../hooks.ts";
import { leaveOutSql, leftOutOf } from "../closed-collections.ts";
import {
  makeContextOutput,
  makeEmptyOutput,
  estimateTokens,
  logInjection,
} from "../hooks.ts";
import { dropPrivate } from "./private-filter.ts";

// =============================================================================
// Config
// =============================================================================

const MAX_STALE_NOTES = 5;
const MAX_TOKEN_BUDGET = 250;
const STALE_DAYS = 30;

// =============================================================================
// Handler
// =============================================================================

export async function stalenessCheck(
  store: Store,
  input: HookInput
): Promise<HookOutput> {
  const now = new Date();

  // Find documents with review_by in the past
  const reviewDue = findReviewDue(store, now);

  // Find documents not modified in STALE_DAYS
  const stale = findStaleByAge(store, now);

  // Merge and deduplicate
  const allStale = new Map<string, { title: string; path: string; reason: string }>();

  for (const d of reviewDue) {
    allStale.set(d.path, d);
  }
  for (const d of stale) {
    if (!allStale.has(d.path)) {
      allStale.set(d.path, d);
    }
  }

  // Auto-archive only if the policy opts in (runs regardless of stale report results)
  try {
    const { loadVaultConfig } = await import("../config.ts");
    const config = loadVaultConfig();
    // Opt-in: an unattended SessionStart archive has no cap and no canary, so a policy written
    // for a guarded explicit sweep must not also fire here.
    if (config.lifecycle?.session_start_archive === true) {
      const candidates = store.getArchiveCandidates(config.lifecycle);
      if (candidates.length > 0 && !config.lifecycle.dry_run) {
        const archived = store.archiveDocuments(candidates.map(c => c.id));
        if (archived > 0 && input.sessionId) {
          store.insertUsage({
            sessionId: input.sessionId,
            timestamp: now.toISOString(),
            hookName: "lifecycle-archive",
            injectedPaths: candidates.map(c => `${c.collection}/${c.path}`),
            estimatedTokens: 0,
            wasReferenced: 0,
          });
        }
      }
      // No physical deletion here, regardless of `purge_after_days` — which is inert as of
      // v0.30.0, because ClawMem deletes no document row on any path.
      //
      // This hook ran the delete until v0.30.0, and was the worst possible host for it:
      // unattended on SessionStart, no model and no operator in the loop, the count
      // discarded, all inside the silent catch below. Archival above is reversible via
      // `lifecycle_restore`; a delete is not. See the retention note in src/store.ts.
    }
  } catch {
    // Fail-open: lifecycle errors never block the hook
  }

  if (allStale.size === 0) return makeEmptyOutput("staleness-check");

  // Build context within budget
  const entries = [...allStale.values()].slice(0, MAX_STALE_NOTES);
  const lines = ["**Notes needing review:**"];
  const paths: string[] = [];
  let tokens = estimateTokens(lines[0]!);

  for (const entry of entries) {
    const line = `- ${entry.title} (${entry.path}) — ${entry.reason}`;
    const lineTokens = estimateTokens(line);
    if (tokens + lineTokens > MAX_TOKEN_BUDGET && lines.length > 1) break;
    lines.push(line);
    paths.push(entry.path);
    tokens += lineTokens;
  }

  if (lines.length <= 1) return makeEmptyOutput("staleness-check");

  // Log injection
  if (input.sessionId) {
    logInjection(store, input.sessionId, "staleness-check", paths, tokens);
  }

  return makeContextOutput(
    "staleness-check",
    `<vault-staleness>\n${lines.join("\n")}\n</vault-staleness>`
  );
}

// =============================================================================
// Finders
// =============================================================================

function findReviewDue(
  store: Store,
  now: Date
): { title: string; path: string; reason: string }[] {
  const nowStr = now.toISOString();

  try {
    const closed = leaveOutSql("collection", leftOutOf(store.db));
    const rows = store.db.prepare(`
      SELECT collection, path, title, review_by
      FROM documents
      WHERE active = 1
        AND review_by IS NOT NULL
        AND review_by != ''
        AND review_by <= ?${closed.sql}
      ORDER BY review_by ASC
      LIMIT ?
    `).all(nowStr, ...closed.params, MAX_STALE_NOTES) as { collection: string; path: string; title: string; review_by: string }[];

    return dropPrivate(rows).map(r => ({
      title: r.title,
      path: `${r.collection}/${r.path}`,
      reason: `review due ${r.review_by.slice(0, 10)}`,
    }));
  } catch {
    return [];
  }
}

function findStaleByAge(
  store: Store,
  now: Date
): { title: string; path: string; reason: string }[] {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - STALE_DAYS);

  const stale = dropPrivate(store.getStaleDocuments(cutoff.toISOString()));

  return stale.slice(0, MAX_STALE_NOTES).map(d => ({
    title: d.title,
    path: `${d.collection}/${d.path}`,
    reason: `not modified since ${d.modifiedAt.slice(0, 10)}`,
  }));
}
