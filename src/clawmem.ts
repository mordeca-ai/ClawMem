#!/usr/bin/env bun
/**
 * ClawMem CLI - Hybrid agent memory (QMD search + SAME memory layer)
 */

import { Database } from "bun:sqlite";
import { parseArgs } from "util";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { resolve as pathResolve, basename, relative as pathRelative } from "path";
import { embedInputFingerprint } from "./embed-fingerprint.ts";
import type { CanaryCheckResult } from "./canary.ts";
import { retryOnBusyAsync, isSqliteBusyError } from "./busy-retry.ts";
import {
  createStore,
  createCacheWriteGuard,
  prewarmVectors,
  startPeriodicPrewarm,
  resolvePrewarmIntervalMs,
  enableProductionMode,
  getDefaultDbPath,
  canonicalDocId,
  prepareScopedVecScan,
  prewarmScopedVecScan,
  withVecSearchTiming,
  enableVecScopeCache,
  readScopedMmapBytes,
  type Store,
  type SearchResult,
  type ExpandedQuery,
  DEFAULT_EMBED_MODEL,
  DEFAULT_QUERY_MODEL,
  DEFAULT_RERANK_MODEL,
  DEFAULT_GLOB,
  extractSnippet,
  FatalVectorError,
  VecDimensionMismatchError,
  VecModelMismatchError,
  EmbedLeaseLostError,
  MAX_EMBED_ATTEMPTS,
} from "./store.ts";
import type { VectorDaemonHandle } from "./vector-daemon.ts";
import { noteServing } from "./model-hold.ts";
import {
  getDefaultLlamaCpp,
  setDefaultLlamaCpp,
  disposeDefaultLlamaCpp,
  formatDocForEmbedding,
  formatQueryForEmbedding,
  LlamaCpp,
  type Queryable,
} from "./llm.ts";
import {
  acquireWorkerLease,
  releaseWorkerLease,
  renewWorkerLease,
} from "./worker-lease.ts";
import {
  loadConfig,
  addCollection as collectionsAdd,
  removeCollection as collectionsRemove,
  listCollections as collectionsList,
  getCollection,
  isValidCollectionName,
  getConfigPath,
  collectionIndexOptions,
} from "./collections.ts";
import { formatSearchResults, type OutputFormat } from "./formatter.ts";
import type { EvalProfile, RunEvalResult } from "./eval/run.ts";
import type { IndexStats } from "./indexer.ts";
import type { Store as StoreType } from "./store.ts";
import type { ConversationChunk } from "./normalize.ts";
import { detectBeadsProject } from "./beads.ts";
import { applyCompositeScoring, hasRecencyIntent, HALF_LIVES, type EnrichedResult } from "./memory.ts";
import { enrichResults, toRanked, fuseAndRerank, hasStrongFtsSignal, ftsBypassEnabled, applyQueryVecLegCap, queryVecExpansionLegCap, queryRerankCap, QUERY_RERANK_CAP_DEFAULT, type RankedResult } from "./search-utils.ts";
import { vecLegParallelism, runVecLegs, createWorkerLegPool, runVecLegsOverlapped, settlesImmediately } from "./vec-legs.ts";
import { residentScopeCapBytes, scopedScanEnabled, vecScopeScanStats } from "./vec-scope-scan.ts";
import { QueryTimer, queryTimingEnabled } from "./query-timing.ts";
import { PostgresRest, vecPostgresSettings, type VecSourceReport } from "./vec-source.ts";
import { ftsVecOverlapEnabled, runVecStageWithDeadline, VecDeadlineLegs, vecDeadlineMs, type VecDegradedReason } from "./vec-deadline.ts";
import { QUERY_BUDGET_CACHE_WRITE_BUSY_MS, QUERY_BUDGET_REASON, QueryBudget, QueryBudgetExpired, queryBudgetMs, queryBudgetTestDisposeStall, queryBudgetTestCacheWriteStall, queryBudgetTestGraceMs, submitWithBudget, withinBudget } from "./query-budget.ts";
import { FtsLegs } from "./fts-legs.ts";
import type { ScopedLegResult } from "./vec-legs.ts";
import { splitDocument } from "./splitter.ts";
import { buildEmbedFrontmatter } from "./embed-input.ts";
import type { ProfileUpdateOutcome } from "./profile.ts";
import { readHookInput, writeHookOutput, makeEmptyOutput, type HookOutput } from "./hooks.ts";
import {
  readSessionFocus,
  writeSessionFocus,
  clearSessionFocus,
  focusFilePath,
  resolveSessionTopic,
  resolveEnvSessionId,
} from "./session-focus.ts";
import { computeCollectionScope, type CollectionScope } from "./collection-scope.ts";
import {
  ClosedCollectionError,
  COMMAND_RULES,
  HOOK_RULES,
  includesName,
  leaveOutSql,
  leftOutOf,
  markClosed,
  markedCollections,
  markOpen,
  refuseClosedFolder,
  refuseClosedScope,
  refuseOwnCollection,
  refuseOpenRoutes,
  refuseWhileClosed,
  shownPath,
} from "./closed-collections.ts";
import {
  resolveExtensionsDirNoOpenClaw,
  printSetupOpenClawHelp,
} from "./openclaw-paths.ts";

enableProductionMode();

// =============================================================================
// Store lifecycle
// =============================================================================

let store: Store | null = null;

function getStore(busyTimeout: number = 5000): Store {
  if (!store) {
    store = createStore(undefined, { busyTimeout });
  }
  return store;
}

function closeStore(): void {
  if (store) {
    store.close();
    store = null;
  }
}

// =============================================================================
// Terminal colors
// =============================================================================

const useColor = !process.env.NO_COLOR && process.stdout.isTTY;
const c = {
  reset: useColor ? "\x1b[0m" : "",
  dim: useColor ? "\x1b[2m" : "",
  bold: useColor ? "\x1b[1m" : "",
  cyan: useColor ? "\x1b[36m" : "",
  yellow: useColor ? "\x1b[33m" : "",
  green: useColor ? "\x1b[32m" : "",
  red: useColor ? "\x1b[31m" : "",
  magenta: useColor ? "\x1b[35m" : "",
  blue: useColor ? "\x1b[34m" : "",
};

// =============================================================================
// Helpers
// =============================================================================

function die(msg: string): never {
  console.error(`${c.red}Error:${c.reset} ${msg}`);
  process.exit(1);
}

// =============================================================================
// Commands
// =============================================================================

async function cmdInit() {
  const cacheDir = getDefaultDbPath().replace(/\/[^/]+$/, "");
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
  }

  // Create store (initializes DB)
  const s = getStore();
  const configPath = getConfigPath();

  console.log(`${c.green}ClawMem initialized${c.reset}`);
  console.log(`  Database: ${s.dbPath}`);
  console.log(`  Config:   ${configPath}`);
  console.log();
  console.log("Next steps:");
  console.log(`  clawmem collection add ~/notes --name notes`);
  console.log(`  clawmem update`);
  console.log(`  clawmem embed`);
}

/**
 * The check before a folder is registered; without an index nothing is closed. A plain read-only
 * handle, no Store: that one switches the file to WAL, which a read-only handle cannot do on an index
 * restored from `clawmem backup`.
 */
function refuseClosedFolderInIndex(name: string, path: string): void {
  if (!existsSync(getDefaultDbPath())) return;
  const db = new Database(getDefaultDbPath(), { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    refuseClosedFolder(db, name, path);
  } finally {
    db.close();
  }
}

/** Open collections that hold the same files as a closed one: closing that one does not cover them. */
function openCollectionsOnClosedFolders(s: Store): string[] {
  const closed = markedCollections(s.db);
  return collectionsList()
    .filter(col => !includesName(closed, col.name))
    .filter(col => {
      try {
        refuseClosedFolder(s.db, col.name, col.path);
        return false;
      } catch (e) {
        if (e instanceof ClosedCollectionError) return true;
        throw e;
      }
    })
    .map(col => col.name);
}

async function cmdCollectionAdd(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      pattern: { type: "string", default: DEFAULT_GLOB },
      // rvzn8.2: default content_type for docs without explicit frontmatter — kills
      // filename inference for this collection (e.g. decisions -> decision so
      // frontmatter-less ADRs stop decaying as 60d `note`).
      "content-type": { type: "string" },
    },
    allowPositionals: true,
  });

  const dirPath = positionals[0];
  if (!dirPath) die("Usage: clawmem collection add <path> --name <name>");

  const absPath = pathResolve(dirPath);
  if (!existsSync(absPath)) die(`Directory not found: ${absPath}`);

  const name = values.name || basename(absPath).toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  if (!isValidCollectionName(name)) die(`Invalid collection name: ${name}`);

  const contentType = values["content-type"];
  if (contentType && !(contentType in HALF_LIVES)) {
    die(`Invalid --content-type '${contentType}' (known: ${Object.keys(HALF_LIVES).join(", ")})`);
  }
  refuseClosedFolderInIndex(name, absPath);
  collectionsAdd(name, absPath, values.pattern, contentType);
  console.log(`${c.green}Added collection '${name}'${c.reset} → ${absPath}`);
  console.log(`  Pattern: ${values.pattern}`);
  if (contentType) console.log(`  Content type (default): ${contentType}`);
  console.log();
  console.log(`Run ${c.cyan}clawmem update${c.reset} to index files`);
}

async function cmdCollectionList() {
  const collections = collectionsList();
  if (collections.length === 0) {
    console.log("No collections configured.");
    console.log(`Add one with: ${c.cyan}clawmem collection add <path> --name <name>${c.reset}`);
    return;
  }

  for (const col of collections) {
    const s = getStore();
    const count = (s.db.prepare(
      "SELECT COUNT(*) as c FROM documents WHERE collection = ? AND active = 1"
    ).get(col.name) as { c: number }).c;

    console.log(`${c.bold}${col.name}${c.reset}`);
    console.log(`  Path:     ${col.path}`);
    console.log(`  Pattern:  ${col.pattern}`);
    console.log(`  Files:    ${count}`);
    if (col.content_type) console.log(`  Type:     ${col.content_type} (default for frontmatter-less docs)`);
    if (col.update) console.log(`  Update:   ${col.update}`);
    if (includesName(markedCollections(s.db), col.name)) console.log(`  Closed:   yes (searches leave it out)`);
    console.log();
  }
}

/**
 * `clawmem collection close|open <name>`: the marker lives in the index, not in the config, so
 * removing or re-adding the collection keeps it (src/closed-collections.ts).
 */
async function cmdCollectionMark(action: "close" | "open", args: string[]) {
  const name = args[0];
  if (!name || args.length > 1) die(`Usage: clawmem collection ${action} <name>`);
  const s = getStore();
  if (action === "open") {
    // A typo must not look like success here either.
    if (!markOpen(s.db, name)) die(`Collection '${name}' is not closed`);
    console.log(`${c.green}Opened collection '${name}'${c.reset}`);
    return;
  }
  const registered = getCollection(name) ?? collectionsList().find(col => includesName([name], col.name));
  const known = !!registered ||
    !!s.db.prepare("SELECT 1 FROM documents WHERE collection = ? LIMIT 1").get(name);
  if (!known) die(`Unknown collection '${name}'. Available: ${collectionsList().map(col => col.name).join(", ")}`);
  const added = markClosed(s.db, name, registered?.path);
  // The stored profile quotes decisions and hubs of every collection, and it is itself searchable in
  // `_clawmem`: rebuild it without what is closed now.
  const { getProfile, updateProfile } = await import("./profile.ts");
  let failure: string | null = null;
  try {
    if (getProfile(s) && updateProfile(s) !== "rebuilt") failure = "it could not be written";
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  if (failure) {
    die(`Collection '${name}' is closed, but the stored profile was not rebuilt and may still quote it: ${failure}. ` +
      `Run 'clawmem collection close ${name}' again.`);
  }
  console.log(`${c.green}${added ? "Closed" : "Already closed:"} collection '${name}'${c.reset}`);
  const twins = openCollectionsOnClosedFolders(s);
  if (twins.length > 0) {
    console.error(`Warning: still open, and on a folder that overlaps a closed one: ${twins.join(", ")}. ` +
      `Searches show the same files from there. Close them too, or remove them.`);
  }
}

async function cmdCollectionRemove(args: string[]) {
  const name = args[0];
  if (!name) die("Usage: clawmem collection remove <name>");

  if (collectionsRemove(name)) {
    console.log(`${c.green}Removed collection '${name}'${c.reset}`);
  } else {
    die(`Collection '${name}' not found`);
  }
}

async function cmdUpdate(args: string[]) {
  const { indexCollection } = await import("./indexer.ts");
  const { isProfileStale, updateProfile } = await import("./profile.ts");
  const { values } = parseArgs({
    args,
    options: {
      pull: { type: "boolean", default: false },
      embed: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const collections = collectionsList();
  if (collections.length === 0) die("No collections configured. Add one first.");

  const s = getStore();

  for (const col of collections) {
    // Run pre-update command if configured
    if (values.pull && col.update) {
      console.log(`${c.dim}Running: ${col.update}${c.reset}`);
      const result = Bun.spawnSync(["bash", "-c", col.update], { cwd: col.path });
      if (result.exitCode !== 0) {
        console.error(`${c.yellow}Warning: update command failed for ${col.name}${c.reset}`);
      }
    }

    console.log(`${c.cyan}Indexing ${col.name}${c.reset} (${col.path})`);
    const stats = await indexCollection(s, col.name, col.path, col.pattern, { ...collectionIndexOptions(col) });
    console.log(`  ${c.green}+${stats.added}${c.reset} added, ${c.yellow}~${stats.updated}${c.reset} updated, ${c.dim}=${stats.unchanged}${c.reset} unchanged, ${c.red}-${stats.removed}${c.reset} removed`);
    await printFrontmatterVocab(stats);
  }

  // Auto-embed if --embed flag is set
  if (values.embed) {
    console.log();
    await cmdEmbed([]);
  } else {
    console.log();
    console.log(`Run ${c.cyan}clawmem embed${c.reset} to generate embeddings for new content`);
  }

  // Auto-rebuild profile if stale
  if (isProfileStale(s)) {
    // §55.6 D9: a forgotten or archived profile is deliberately left alone — say so rather
    // than reporting a rebuild that did not happen.
    console.log(`${c.dim}${profileOutcomeMessage(updateProfile(s), true)}${c.reset}`);
  }
}

// =============================================================================
// §51.1 D10 — mine/backfill shared identity derivation
// =============================================================================

/**
 * One staging-content formatter for mine writes AND the backfill body-hash
 * guard — a second formatter would drift and break the guard.
 */
function buildMineStagingContent(chunk: ConversationChunk): string {
  const esc = (s: string) => s.replace(/"/g, '\\"');
  return [
    "---",
    `title: "${esc(chunk.title)}"`,
    `content_type: conversation`,
    `source: "${esc(chunk.sourcePath)}"`,
    ...(chunk.authoredAt ? [`authored_at: "${chunk.authoredAt}"`] : []),
    "---",
    "",
    chunk.body,
  ].join("\n");
}

/**
 * Has this source ever produced suffixed chunks in the collection?
 * Prepared prefix-range existence query over UNIQUE(collection, path) — NOT a
 * raw LIKE (its % and _ wildcards would misread path characters). The probe
 * prefix ends in "_" (0x5F); replacing that final character with backtick
 * (0x60, its successor code point) gives exact bounds under SQLite binary text
 * ordering. Active AND inactive rows both count: once suffixed, always suffixed.
 */
function suffixedPathExists(store: StoreType, collectionName: string, suffixedBase: string): boolean {
  const lower = `${suffixedBase}_`;
  const upper = `${suffixedBase}\``;
  const row = store.db.prepare(
    `SELECT 1 FROM documents WHERE collection = ? AND path >= ? AND path < ? LIMIT 1`
  ).get(collectionName, lower, upper);
  return row !== null && row !== undefined;
}

/**
 * Decide each source's staging-name base ONCE per source, before any chunk name
 * is derived. A source uses the suffixed scheme `<base>-h<8-hex sha256(relPosixPath)>`
 * when (a) it collides with another source in the current batch after
 * sanitization, or (b) any of its suffixed chunk paths already exist in the
 * target collection — so group-membership changes (a collision partner removed,
 * a transcript growing new chunks) can never flip an already-suffixed source
 * back to the legacy namespace. Also fixes the pre-existing silent overwrite:
 * two sources sanitizing to one staging name used to clobber each other's
 * chunks via concurrent Bun.write.
 */
function deriveMineIdentity(
  sourceRelPaths: string[],
  store: StoreType,
  collectionName: string
): Map<string, { base: string; suffixed: boolean }> {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const sanitize = (p: string) => p.replace(/[\/\\]/g, "_").replace(/\.[^.]+$/, "");

  const bySafe = new Map<string, string[]>();
  for (const rel of [...new Set(sourceRelPaths)]) {
    const safe = sanitize(norm(rel));
    const list = bySafe.get(safe) ?? [];
    list.push(rel);
    bySafe.set(safe, list);
  }

  const out = new Map<string, { base: string; suffixed: boolean }>();
  for (const [safe, rels] of bySafe) {
    for (const rel of rels) {
      const relPosix = norm(rel);
      const hash8 = new Bun.CryptoHasher("sha256").update(relPosix).digest("hex").slice(0, 8);
      const suffixedBase = `${safe}-h${hash8}`;
      const suffixed = rels.length > 1 || suffixedPathExists(store, collectionName, suffixedBase);
      out.set(rel, { base: suffixed ? suffixedBase : safe, suffixed });
    }
  }

  // Final output-name uniqueness assertion: an 8-hex hash collision (or a file
  // literally named like another source's suffixed base) is a hard error —
  // never a silent overwrite.
  const seen = new Map<string, string>();
  for (const [rel, id] of out) {
    const prior = seen.get(id.base);
    if (prior !== undefined) {
      die(`mine: staging name collision between "${prior}" and "${rel}" (base "${id.base}") — cannot derive unique identities`);
    }
    seen.set(id.base, rel);
  }
  return out;
}

async function cmdMine(args: string[]) {
  const { indexCollection } = await import("./indexer.ts");
  const { values, positionals } = parseArgs({
    args,
    options: {
      collection: { type: "string", short: "c" },
      embed: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      synthesize: { type: "boolean", default: false },
      "synthesis-max-docs": { type: "string" },
      "backfill-dates": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const dir = positionals[0];
  if (!dir) die("Usage: clawmem mine <directory> [-c collection-name] [--embed] [--dry-run] [--synthesize] [--synthesis-max-docs N] | --backfill-dates [--apply]");
  const absDir = pathResolve(dir);
  if (!existsSync(absDir)) die(`Directory not found: ${absDir}`);

  const { scanConversationDir, normalizeFile, chunkConversation } = await import("./normalize.ts");

  console.log(`${c.cyan}Scanning for conversation files${c.reset} in ${absDir}`);
  const files = scanConversationDir(absDir);
  if (files.length === 0) die("No conversation files found (.json, .jsonl, .txt, .md)");
  console.log(`  Found ${files.length} candidate files`);

  // Normalize and chunk
  let totalChunks = 0;
  let totalConversations = 0;
  const allChunks: ConversationChunk[] = [];

  for (const file of files) {
    const conv = normalizeFile(file);
    if (!conv) continue;
    totalConversations++;

    const chunks = chunkConversation(conv);
    if (chunks.length === 0) continue;

    console.log(`  ${c.green}✓${c.reset} ${conv.source} (${conv.format}, ${conv.messages.length} messages → ${chunks.length} chunks)`);
    for (const chunk of chunks) {
      // §51.1 D10: relative POSIX form — identity hashes must not depend on
      // the machine's absolute path or separator style.
      chunk.sourcePath = pathRelative(absDir, file).replace(/\\/g, "/");
    }
    allChunks.push(...chunks);
    totalChunks += chunks.length;
  }

  if (totalConversations === 0) die("No conversation files could be parsed");
  console.log(`\n${c.bold}Parsed:${c.reset} ${totalConversations} conversations → ${totalChunks} exchange chunks`);

  const collectionName = values.collection || "conversations";

  // §51.1 D10 — exclusive backfill mode: derive authored_at for already-mined
  // docs from their source transcripts. Metadata-only; dry-run by default.
  if (values["backfill-dates"]) {
    if (values.embed || values.synthesize || values["dry-run"] || values["synthesis-max-docs"]) {
      die("--backfill-dates is an exclusive mode (dry-run by default; --apply executes) — it cannot combine with --embed, --synthesize, --dry-run, or --synthesis-max-docs");
    }
    await runBackfillDates(allChunks, collectionName, values.apply as boolean);
    return;
  }
  if (values.apply) die("--apply only applies to --backfill-dates");

  if (values["dry-run"]) {
    console.log(`${c.yellow}Dry run — no changes made${c.reset}`);
    return;
  }

  // Write chunks as markdown to a staging directory (outside source tree), then index
  const { tmpdir } = await import("os");
  const stagingDir = pathResolve(tmpdir(), `clawmem-mine-${Date.now()}`);
  mkdirSync(stagingDir, { recursive: true });

  const { rmSync } = await import("fs");
  const s = getStore();
  // §51.1 D10: per-source identity decided before any chunk name is derived
  const identity = deriveMineIdentity(allChunks.map(ch => ch.sourcePath), s, collectionName);
  try {
    const writePromises: Promise<number>[] = [];
    for (const chunk of allChunks) {
      const id = identity.get(chunk.sourcePath)!;
      const filename = `${id.base}_${String(chunk.chunkIndex).padStart(4, "0")}.md`;
      writePromises.push(Bun.write(pathResolve(stagingDir, filename), buildMineStagingContent(chunk)));
    }
    await Promise.all(writePromises);

    // Index through the existing pipeline in importMode: mined rows are DB-born ('api') and
    // the staging root is transient, so absence reconciliation must not run — a later mine
    // into the same collection would otherwise deactivate every earlier batch.
    console.log(`\n${c.cyan}Indexing ${totalChunks} conversation chunks${c.reset} as collection '${collectionName}'`);
    const stats = await indexCollection(s, collectionName, stagingDir, "**/*.md", { importMode: true });
    const datedNote = stats.dated > 0 ? `, ${c.cyan}◷${stats.dated}${c.reset} dated` : "";
    console.log(`  ${c.green}+${stats.added}${c.reset} added, ${c.yellow}~${stats.updated}${c.reset} updated, ${c.dim}=${stats.unchanged}${c.reset} unchanged${datedNote}`);

    // Ext 4 — post-import conversation synthesis (opt-in via --synthesize)
    // Runs AFTER indexCollection has committed. Failure is non-fatal and never
    // rolls back the mine import.
    if (values.synthesize) {
      const maxDocs = values["synthesis-max-docs"]
        ? parseInt(values["synthesis-max-docs"] as string, 10)
        : undefined;
      console.log(`\n${c.cyan}Running post-import conversation synthesis${c.reset}`);
      try {
        const { runConversationSynthesis } = await import("./conversation-synthesis.ts");
        const llm = getDefaultLlamaCpp();
        const synthResult = await runConversationSynthesis(s, llm, {
          collection: collectionName,
          maxDocs: Number.isFinite(maxDocs) && (maxDocs as number) > 0 ? maxDocs : undefined,
        });
        console.log(
          `  ${c.green}${synthResult.factsSaved}${c.reset} facts saved, ` +
          `${c.green}${synthResult.linksResolved}${c.reset} links resolved, ` +
          `${c.yellow}${synthResult.linksUnresolved}${c.reset} unresolved, ` +
          `${c.dim}${synthResult.llmFailures} LLM failure(s), ${synthResult.docsWithNoFacts} docs with no facts${c.reset}`,
        );
      } catch (err) {
        console.log(`  ${c.yellow}Synthesis failed (mine import preserved):${c.reset} ${err}`);
      }
    }

    if (values.embed) {
      console.log();
      await cmdEmbed([]);
    } else {
      console.log(`\nRun ${c.cyan}clawmem embed${c.reset} to generate embeddings for the imported conversations`);
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export type DocEmbedTask = {
  hash: string; path: string; title: string; collection: string;
  fragments: ReturnType<typeof splitDocument>;
};

export async function finalizeCanaryWithoutPreflight(
  wroteVectors: boolean,
  setTaint: (reason: string) => Promise<void>,
): Promise<{ exitCode: 1; warning: string }> {
  const warning = "WARNING: this run had NO validated preflight geometry (canary unavailable). The vault state is UNVERIFIED — run 'clawmem embed --force' against a validated server to clear.";
  if (wroteVectors) await setTaint(`no preflight validation at ${new Date().toISOString()}`);
  return { exitCode: 1, warning };
}

/**
 * Build the fragment set for one document at embed time (master-harness-z7o4y).
 *
 * `body` is `content.doc` — the indexer stores it frontmatter-STRIPPED
 * (parseDocument's gray-matter call strips frontmatter at INDEX time, before
 * `insertContent`). Re-parsing this already-stripped body for frontmatter —
 * the prior behavior, via `parseDocument(body, path)` — is a structural
 * no-op: there is no frontmatter left to find, so title/description facts
 * could never generate a `frontmatter`-type fragment. This is the mechanism
 * behind ADR-0060's "zero embedding-rank effect" null (r42 falsified the
 * title/description-shaping fix class on exactly this basis).
 *
 * Fix: synthesize the frontmatter object fed to `splitDocument` from data
 * already durable on the `documents` row (title, description, keywords)
 * instead of trying to recover it from the stripped body. As of
 * master-harness-s1lli, `description` IS persisted (nullable
 * `documents.description` column) and is passed in as `docDescription`; as of
 * master-harness-65amk, `keywords` IS persisted too (nullable
 * `documents.keywords`, normalized to one comma-joined string by
 * `normalizeKeywords`) and is passed in as `docKeywords`. Both are populated by
 * `DocumentMeta`/`parseDocument` at index time and embed the same way `title`
 * does; absent/empty values add no fragment, so the output for a document
 * without them is unchanged. Rows indexed before those columns existed are
 * populated by `clawmem backfill-meta --apply`, which also invalidates the
 * affected hashes' vectors so the next `clawmem embed` re-embeds them.
 * Extracted (not inlined in `cmdEmbed`) so the fix is directly unit-testable
 * without a DB/network round trip.
 */
export function buildDocEmbedTask(
  hash: string,
  body: string,
  path: string,
  docTitle: string | null | undefined,
  docDescription: string | null | undefined,
  collection: string,
  docKeywords?: string | null
): DocEmbedTask {
  const frontmatter = buildEmbedFrontmatter(docTitle, path, docDescription, docKeywords);
  const fragments = splitDocument(body, frontmatter);
  return { hash, path, title: frontmatter.title, collection, fragments };
}

/** Minimal shape of an embed-batch-capable LLM client, for injection in tests. */
/** Plain prose of the size of a document fragment. A server that does not embed this is at fault. */
const KNOWN_GOOD_DOCUMENT = Array.from({ length: 25 }, (_, i) =>
  `Section ${i + 1}. The archive keeps notes about gardens, bridges and weather, each with a date.`).join("\n");

export type BatchedEmbedLLM = {
  embedBatch: (texts: string[]) => Promise<(import("./llm.ts").EmbeddingResult | null)[]>;
  lastBatchTokens: number;
};

export type BatchedEmbedOptions = {
  /** Fragments per HTTP request. Default 50 (env: CLAWMEM_EMBED_BATCH_SIZE). */
  batchSize?: number;
  /** Whether to apply TPM-aware pacing between batches (real rate-limited cloud APIs only). */
  isCloudEmbed?: boolean;
  tpmLimit?: number;
  tpmSafety?: number;
  /** v0.11.0 vault-safety contract: lease fence passed to every vector mutation. */
  leaseGuard?: import("./store.ts").LeaseGuard;
  /** Polled before each batch; true → throw EmbedLeaseLostError (heartbeat lost the lease). */
  isLeaseLost?: () => boolean;
  /** Per-result (dim, model) binding check; throws FatalVectorError on drift. */
  validateResult?: (result: { embedding: number[] | Float32Array; model?: string }) => void;
  /** v0.21 (f).4 contract: state markers must never kill the run — inject markSafeGlobal. */
  markSafe?: (label: string, fn: () => void) => Promise<void>;
  /**
   * Asked when a batch brings back nothing at all. No → the run stops and the documents it
   * had begun get their attempt back. Yes → the texts go again one by one, so that a single
   * bad one does not fail its neighbours. While none gets through, KNOWN_GOOD_DOCUMENT decides
   * whether the texts are at fault or the server: then as for No (master-harness-vn4rz.165).
   */
  endpointAnswers?: () => Promise<boolean>;
};

export type BatchedEmbedResult = {
  embedded: number;
  totalFragments: number;
  failedFragments: number;
  /** Number of embedBatch() HTTP calls issued — the batching win, made assertable. */
  requestCount: number;
  /** The run ended early: the endpoint went away, or it refuses every text. What was not embedded
   *  is still on the worklist. */
  endpointLost: false | "gone" | "refuses";
};

/**
 * Embed a flat queue of fragments spanning ALL given documents, batching
 * CLAWMEM_EMBED_BATCH_SIZE (default 50) fragments per llm.embedBatch() call —
 * collapsing N per-fragment round trips into N/batchSize requests. Used by any
 * HTTP remote embed endpoint (cloud API or self-hosted GPU server): both speak
 * the OpenAI-compatible batched /v1/embeddings shape via llm.embedBatch().
 *
 * A null/error result for a fragment is counted as a failure and never written
 * as a vector (62xr.5 — no silent null-vector writes); the owning document's
 * embed_state is marked 'failed' so it gets retried on the next `clawmem embed`.
 */
export async function runBatchedEmbed(
  s: Store,
  llm: BatchedEmbedLLM,
  docTasks: DocEmbedTask[],
  opts: BatchedEmbedOptions = {}
): Promise<BatchedEmbedResult> {
  const batchSize = Math.max(1, opts.batchSize ?? 50);
  const isCloudEmbed = !!opts.isCloudEmbed;
  const tpmLimit = opts.tpmLimit ?? 100000;
  const tpmSafety = opts.tpmSafety ?? 0.85;
  const CHARS_PER_TOKEN = 4;
  let lastBatchSentAt = 0;
  let embedded = 0;
  let totalFragments = 0;
  let failedFragments = 0;
  let requestCount = 0;
  let endpointLost: BatchedEmbedResult["endpointLost"] = false;

  // Flatten fragments across ALL documents into one queue so batches span document
  // boundaries — most documents have far fewer than batchSize fragments, so batching
  // only within a document would leave most requests small. This is what actually
  // collapses round trips ~batchSize-to-1 instead of doc-to-1.
  type QueueItem = { docIdx: number; seq: number; text: string };
  const queue: QueueItem[] = [];
  for (let docIdx = 0; docIdx < docTasks.length; docIdx++) {
    const { fragments, title } = docTasks[docIdx]!;
    for (let seq = 0; seq < fragments.length; seq++) {
      const frag = fragments[seq]!;
      const label = frag.label || title;
      const text = formatDocForEmbedding(frag.content, label);
      queue.push({ docIdx, seq, text });
    }
  }

  const perDoc = docTasks.map(() => ({ ok: 0, fail: 0, seq0Ok: false, started: false }));

  // v0.11.0 semantics: mark synced ONLY when the WHOLE document succeeded (seq=0
  // ok AND zero failed fragments) — a partial embed must not be silently
  // permanent. Any failure → 'failed' so the worklist retries it, bounded by
  // embed_attempts < 3 (attempts were incremented at markEmbedStart).
  // Done as soon as a document's last fragment is back: a run that is killed then charges
  // only the documents it was working on, not all it had finished (master-harness-vn4rz.165).
  const settled = new Set<number>();
  const mark = async (label: string, fn: () => void) => {
    if (opts.markSafe) await opts.markSafe(label, fn); else fn();
  };
  const settle = async (docIdx: number) => {
    const { hash, path, collection, fragments } = docTasks[docIdx]!;
    const stats = perDoc[docIdx]!;
    if (settled.has(docIdx) || stats.ok + stats.fail < fragments.length) return;
    settled.add(docIdx);
    if (stats.seq0Ok && stats.fail === 0) {
      await mark("markEmbedSynced", () => s.markEmbedSynced(hash, opts.leaseGuard, fragments.length));
    } else if (!stats.seq0Ok) {
      // seq=0 failed (or every fragment did) — mark failed so seq=0 gets retried
      await mark("markEmbedFailed", () => s.markEmbedFailed(hash, stats.ok === 0 && stats.fail > 0 ? "all fragments failed" : "primary fragment (seq=0) failed", opts.leaseGuard));
    } else {
      await mark("markEmbedFailed", () => s.markEmbedFailed(hash, `${stats.fail} fragment(s) failed`, opts.leaseGuard));
    }
    embedded++;
    console.error(`  [${embedded}/${docTasks.length}] ${shownPath(s.db, collection, basename(path))}: ${stats.ok} ok, ${stats.fail} failed`);
  };

  for (let qStart = 0; qStart < queue.length; qStart += batchSize) {
    // Abort cleanly before each batch if the heartbeat reported the lease was
    // reclaimed — a lost lease must not keep writing (v0.11.0 HIGH-3).
    if (opts.isLeaseLost?.()) throw new EmbedLeaseLostError();

    const qEnd = Math.min(qStart + batchSize, queue.length);
    const chunk = queue.slice(qStart, qEnd);
    const chunkTexts = chunk.map(item => item.text);

    // Mark each doc 'pending' (+embed_attempts) ONCE, before its first fragment is
    // sent, so a crash mid-run leaves exactly the in-flight docs retryable.
    for (const item of chunk) {
      const stats = perDoc[item.docIdx]!;
      if (!stats.started) {
        stats.started = true;
        const h = docTasks[item.docIdx]!.hash;
        if (opts.markSafe) await opts.markSafe("markEmbedStart", () => s.markEmbedStart(h, opts.leaseGuard));
        else s.markEmbedStart(h, opts.leaseGuard);
      }
    }

    // TPM pacing only applies to real rate-limited cloud APIs — self-hosted GPU
    // endpoints have no token quota, only compute time, so an artificial delay there
    // would just add latency without preventing anything.
    if (isCloudEmbed && lastBatchSentAt > 0) {
      // Adaptive TPM-aware delay. Set CLAWMEM_EMBED_TPM_LIMIT to match your tier:
      //   Free: 100000 (default), Paid: 2000000, Premium: 50000000
      const estimatedTokens = chunkTexts.reduce((sum, t) => sum + Math.ceil(t.length / CHARS_PER_TOKEN), 0);
      const safeTPM = tpmLimit * tpmSafety;
      const requiredGapMs = Math.max(500, (estimatedTokens / safeTPM) * 60_000);
      const elapsed = Date.now() - lastBatchSentAt;
      const remainingMs = requiredGapMs - elapsed;
      if (remainingMs > 0) {
        const jittered = Math.floor(remainingMs * (0.85 + Math.random() * 0.3));
        await new Promise(r => setTimeout(r, jittered));
      }
    }

    lastBatchSentAt = Date.now();
    const reqStart = Date.now();
    requestCount++;
    let results: (import("./llm.ts").EmbeddingResult | null)[] | null = null;
    try {
      results = await llm.embedBatch(chunkTexts);
    } catch (err) {
      console.error(`${c.yellow}Warning: batch embed failed for fragments ${qStart + 1}-${qEnd}: ${err}${c.reset}`);
    }
    if (opts.endpointAnswers && !results?.some(r => r)) {
      endpointLost = (await opts.endpointAnswers()) ? false : "gone";
      results = [];
      for (const text of endpointLost ? [] : chunkTexts) {
        if (opts.isLeaseLost?.()) throw new EmbedLeaseLostError();
        requestCount++;
        const one = (await llm.embedBatch([text]))[0] ?? null;
        if (!one && !(await opts.endpointAnswers())) { endpointLost = "gone"; break; }
        results.push(one);
        // Asked once, after the third refusal in a row (or the last text): a server that hangs
        // on every document is found after three of them and not after fifty.
        if (results.length === Math.min(3, chunk.length) && !results.some(r => r)
          && !(await llm.embedBatch([KNOWN_GOOD_DOCUMENT]))[0]) { endpointLost = "refuses"; break; }
      }
      if (endpointLost) break;
    }
    const reqMs = Date.now() - reqStart;
    const tokensUsed = llm.lastBatchTokens;

    // Collect successful writes and commit them in a single SQLite transaction
    // per network round trip (was: one commit per fragment / per document).
    const writes: import("./store.ts").EmbeddingWrite[] = [];
    const embeddedAt = new Date().toISOString();

    for (let i = 0; i < chunk.length; i++) {
      const item = chunk[i]!;
      const doc = docTasks[item.docIdx]!;
      const frag = doc.fragments[item.seq]!;
      const result = results ? results[i] : null;
      const stats = perDoc[item.docIdx]!;
      if (result) {
        // (dim, model) run binding — throws FatalVectorError on drift, aborting
        // the whole run before anything from this batch is written.
        opts.validateResult?.(result);
        writes.push({
          hash: doc.hash, seq: item.seq, pos: frag.startLine,
          embedding: new Float32Array(result.embedding), model: result.model, embeddedAt,
          endpoint: result.endpoint, // producing arm, named by the write fence (vn4rz.44)
          fragmentType: frag.type, fragmentLabel: frag.label ?? undefined,
          canonicalId: canonicalDocId(doc.collection, doc.path),
          // Embed-input fingerprint ((d).4 / T5-L1, v2 since master-harness-5n0ew): SHA-256
          // over the text the arm ACTUALLY sent (post-truncation, result.input) + the arm,
          // written in the same atomic batch transaction.
          embedInputFp: embedInputFingerprint(item.text, result),
        });
        stats.ok++;
        totalFragments++;
        if (item.seq === 0) stats.seq0Ok = true;
      } else {
        // Null/error result: never write a null vector, just count the failure —
        // the doc's embed_state gets marked failed below so it retries (62xr.5).
        stats.fail++;
        failedFragments++;
      }
    }

    if (writes.length > 0) {
      // SQLITE_BUSY-only async retry ((f).2/6): busy exhaustion throws (batch failure);
      // FatalVectorError passes through untouched.
      await retryOnBusyAsync(() => {
        s.ensureVecTable(writes[0]!.embedding.length, opts.leaseGuard);
        s.insertEmbeddingsBatch(writes, opts.leaseGuard);
      }, "insertEmbeddingsBatch", () => opts.isLeaseLost?.() ?? false, {
        onRetry: (l, attempt, delayMs) =>
          console.error(`    ${l}: database busy — retrying in ${delayMs / 1000}s (${attempt}/3)`),
      });
    }

    console.error(`  batch ${qStart + 1}-${qEnd}/${queue.length} frags (${writes.length} ok, ${chunk.length - writes.length} failed) ${reqMs}ms${tokensUsed ? ` ${tokensUsed} tok` : ""}`);
    for (const docIdx of new Set(chunk.map(item => item.docIdx))) await settle(docIdx);
  }

  for (let docIdx = 0; docIdx < docTasks.length; docIdx++) {
    await settle(docIdx); // documents without a fragment
    if (!settled.has(docIdx) && perDoc[docIdx]!.started) {
      await mark("returnEmbedAttempt", () => s.returnEmbedAttempt(docTasks[docIdx]!.hash, opts.leaseGuard));
    }
  }

  return { embedded, totalFragments, failedFragments, requestCount, endpointLost };
}

/**
 * §51.1 D10 — recoverable-only authored_at backfill.
 *
 * Matches already-mined documents to their re-derived chunks via the shared
 * identity derivation, then applies a metadata-only UPDATE of authored_at.
 * Guards (all mandatory): the naming rule's collision handling; body-hash
 * equality (parser/chunker evolution can shift chunk indices while preserving
 * filenames — a mismatched chunk is skipped, never guessed); exact
 * collection+path match; idempotence. Never touches hash/content/modified_at/
 * stored confidence/embeddings. Dry-run by default; one transaction on --apply.
 */
async function runBackfillDates(allChunks: ConversationChunk[], collectionName: string, apply: boolean): Promise<void> {
  const { parseDocument, hashContent } = await import("./indexer.ts");
  const s = getStore();
  const identity = deriveMineIdentity(allChunks.map(ch => ch.sourcePath), s, collectionName);

  const counts = { chunks: 0, noDate: 0, unmatched: 0, bodyMismatch: 0, unchanged: 0 };
  const updates: { id: number; authoredAt: string; expectedHash: string; path: string }[] = [];

  for (const chunk of allChunks) {
    counts.chunks++;
    if (!chunk.authoredAt) { counts.noDate++; continue; }
    const id = identity.get(chunk.sourcePath)!;
    const path = `${id.base}_${String(chunk.chunkIndex).padStart(4, "0")}.md`;
    const row = s.db.prepare(
      `SELECT id, hash, authored_at FROM documents WHERE collection = ? AND path = ? AND active = 1`
    ).get(collectionName, path) as { id: number; hash: string; authored_at: string | null } | null;
    if (!row) { counts.unmatched++; continue; }

    // Body-hash equality guard — rebuild the staging content and parse it
    // through the SAME pipeline the indexer used, so the comparison cannot
    // drift from what was actually hashed at mine time.
    const { body } = parseDocument(buildMineStagingContent(chunk), path);
    const expectedHash = hashContent(body);
    if (expectedHash !== row.hash) { counts.bodyMismatch++; continue; }

    if (row.authored_at === chunk.authoredAt) { counts.unchanged++; continue; }
    updates.push({ id: row.id, authoredAt: chunk.authoredAt, expectedHash, path });
  }

  console.log(`\n${c.bold}Backfill dates${c.reset} (collection '${collectionName}'${apply ? "" : ", DRY RUN"}):`);
  console.log(`  ${counts.chunks} chunks scanned — ${c.green}${updates.length}${c.reset} to update, ${c.dim}${counts.unchanged} already set, ${counts.noDate} without source timestamps${c.reset}, ${c.yellow}${counts.unmatched} unmatched${c.reset}, ${c.red}${counts.bodyMismatch} body-mismatch skipped${c.reset}`);

  if (!apply) {
    if (updates.length > 0) console.log(`  Run again with ${c.cyan}--apply${c.reset} to write.`);
    return;
  }
  if (updates.length === 0) { console.log("  Nothing to write."); return; }

  // Guarded, transactional apply: the UPDATE re-asserts the validated hash and
  // active state so a concurrent mine/index between validation and write can
  // never attach a source timestamp to content that did not pass the guard.
  // BEGIN IMMEDIATE takes the write lock up front.
  let applied = 0;
  s.db.exec("BEGIN IMMEDIATE");
  try {
    const stmt = s.db.prepare(
      `UPDATE documents SET authored_at = ? WHERE id = ? AND hash = ? AND active = 1`
    );
    for (const u of updates) {
      applied += stmt.run(u.authoredAt, u.id, u.expectedHash).changes;
    }
    s.db.exec("COMMIT");
  } catch (err) {
    s.db.exec("ROLLBACK");
    throw err;
  }
  const raced = updates.length - applied;
  console.log(`  ${c.green}✓${c.reset} ${applied} document(s) dated (metadata-only — modified_at/embeddings untouched)`);
  if (raced > 0) console.log(`  ${c.yellow}⚠${c.reset} ${raced} document(s) changed concurrently and were skipped — re-run to reconcile`);
}

// SQLITE_BUSY retry helper lives in busy-retry.ts (testable — importing THIS module runs
// the CLI). Console reporting is injected here so the helper stays I/O-free.
const retryOnBusy = <T,>(fn: () => T, label: string, isLeaseLost: () => boolean): Promise<T> =>
  retryOnBusyAsync(fn, label, isLeaseLost, {
    onRetry: (l, attempt, delayMs) =>
      console.error(`${c.yellow}    ${l}: database busy — retrying in ${delayMs / 1000}s (${attempt}/3)${c.reset}`),
  });

/**
 * Parse a --requeue-hashes file: one 64-hex content hash per line, blank lines and
 * '#' comments ignored. Anything else is rejected outright — a typo must not silently
 * requeue nothing (or the wrong thing).
 */
export function parseRequeueHashesFile(text: string): string[] {
  const out = new Set<string>();
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (!/^[0-9a-f]{64}$/.test(line)) throw new Error(`line ${i + 1}: not a 64-hex content hash: ${JSON.stringify(line.slice(0, 80))}`);
    out.add(line);
  }
  if (out.size === 0) throw new Error("no hashes listed");
  return [...out];
}

export async function cmdEmbed(args: string[]) {
  const { runCanaryBattery, canaryProbeInputs, cosineSim, CANARY_DRIFT_FLOOR, canaryGate, persistCanaryBaselineIfFirst } = await import("./canary.ts");
  const { values } = parseArgs({
    args,
    options: {
      force: { type: "boolean", short: "f", default: false },
      // Escape hatch for the geometry-canary preflight ((d).1): a failing battery
      // aborts the run BEFORE any destructive step unless this is passed.
      "force-geometry": { type: "boolean", default: false },
      // Explicit baseline replacement (T8-M3): baselines are first-healthy calibrations
      // and never roll on their own — this is the intentional recalibration operation.
      "recalibrate-canary": { type: "boolean", default: false },
      // Back-compat escape hatch (master-harness-zkjyh): a run that leaves fragments
      // unembedded is now a FAILURE by default, because a caller cannot otherwise tell
      // a partial embed from a complete one. --lenient restores the historic exit-0.
      lenient: { type: "boolean", default: false },
      // Targeted re-embed (master-harness-5n0ew): a file of content hashes (one per line,
      // '#' comments allowed) whose documents are put back on the worklist under the
      // embed lease, then embedded by this same run. The non-destructive alternative to
      // --force for rows doctor reports as stale-policy / corruption.
      "requeue-hashes": { type: "string" },
    },
    allowPositionals: false,
  });

  let requeueHashes: string[] = [];
  if (values["requeue-hashes"]) {
    if (values.force) {
      console.error(`${c.red}--requeue-hashes is a targeted re-embed; it cannot be combined with --force (which rebuilds everything).${c.reset}`);
      process.exitCode = 1;
      return;
    }
    try {
      requeueHashes = parseRequeueHashesFile(readFileSync(values["requeue-hashes"], "utf8"));
    } catch (err) {
      console.error(`${c.red}--requeue-hashes: ${(err as Error).message}${c.reset}`);
      process.exitCode = 1;
      return;
    }
  }

  const s = getStore();
  // Embed runs race live hook/watcher writers. Set the operational busy timeout on the
  // ACTIVE connection — `update --embed` constructs and caches the store before invoking
  // this command, so a getStore()-time option could not cover it ((f).3 / T2-M1). Kept at
  // 10s: a synchronous busy wait blocks the event loop, and the lease heartbeat below
  // fires every 30s against a 60s TTL — waits must stay well under the renewal margin
  // ((f).1 / T2-H4). Recovery beyond 10s is the ASYNC bounded retry, not a longer block.
  s.db.exec(`PRAGMA busy_timeout = 10000`);

  // Embedding lease: serialize embed commands (manual / embed timer / update --embed)
  // so two embeds cannot run at once. It is RENEWABLE (token-fenced heartbeat), not a
  // fixed-TTL lease — a full-vault rebuild outlasts any fixed TTL and would be reclaimed
  // mid-run. Without serialization, two embeds using different same-dimension models can
  // silently build a heterogeneous vector space (dimension checks can't catch that).
  // See EMBED-LEASE-RENEWAL-DESIGN.md / INCIDENT-2026-06-22.
  const LEASE_NAME = "embedding";
  const LEASE_TTL_MS = 60_000;
  const lease = acquireWorkerLease(s, LEASE_NAME, LEASE_TTL_MS);
  if (!lease.acquired || !lease.token) {
    console.log(`${c.yellow}Another embed is already in progress (lease held); skipping.${c.reset}`);
    return;
  }
  const leaseToken = lease.token;
  // Passed into every vector mutation (clear, stale-clean, table-create, insert) so
  // each verifies ownership before mutating — a process that lost the lease mid-await
  // cannot wipe/recreate/write the vector store under the new holder.
  const leaseGuard = { workerName: LEASE_NAME, token: leaseToken };
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    if (!renewWorkerLease(s, LEASE_NAME, leaseToken, LEASE_TTL_MS)) leaseLost = true;
  }, Math.floor(LEASE_TTL_MS / 2));

  // Run-level state-marker wrapper ((f).4 / T9-M4): busy-retried, lease-loss aborts, and
  // a marker that STILL fails logs-and-continues — bookkeeping must never kill the run.
  const markSafeGlobal = async (label: string, fn: () => void) => {
    try { await retryOnBusy(fn, label, () => leaseLost); }
    catch (err) {
      if (err instanceof FatalVectorError) throw err; // incl. EmbedLeaseLostError
      if (!isSqliteBusyError(err)) throw err;
      console.error(`${c.yellow}Warning: ${label} still busy after retries — continuing${c.reset}`);
    }
  };

  try {
    const embedUrl = process.env.CLAWMEM_EMBED_URL;
    if (embedUrl) {
      console.log(`Using remote GPU embedding: ${embedUrl}`);
    } else {
      // Local CPU mode: disable inactivity timeout to prevent context disposal mid-batch
      setDefaultLlamaCpp(new LlamaCpp({ inactivityTimeoutMs: 0 }));
    }
    const llm = getDefaultLlamaCpp();

    // Geometry-canary PREFLIGHT ((d).1 / T3-H1): gate BEFORE any destructive step — a
    // broken-geometry server must fail the run before clearAllEmbeddings, not after 60k
    // writes. Runs on EVERY embed entry, including runs that turn out to be no-work
    // (a healthy-looking idle run still validates the server). FAIL-CLOSED for --force
    // (T8-H1): a destructive clear must never proceed on an UNVALIDATED endpoint — the
    // dimension probe alone can pass a flaky server far enough to destroy the old index.
    // Recalibration (T9-M3) evaluates INTRINSIC sanity only — the old baseline is exactly
    // what a recalibration replaces — and requires --force: the baseline must describe the
    // geometry the WHOLE vault was embedded with, which only a full rebuild guarantees.
    const recalibrate = !!values["recalibrate-canary"];
    if (recalibrate && !values.force) {
      console.error(`${c.red}--recalibrate-canary requires --force: the new baseline must correspond to a full rebuild under the new geometry.${c.reset}`);
      process.exitCode = 1;
      return;
    }
    let canaryState: CanaryCheckResult | null = null;
    {
      const outcome = await runCanaryBattery(t => llm.embed(t), key => s.getCanaryBaseline(key), { ignoreBaseline: recalibrate });
      if (!("unavailable" in outcome)) canaryState = outcome;
      const gate = canaryGate(outcome, { force: !!values.force, forceGeometry: !!values["force-geometry"] });
      if (gate.action === "abort") {
        console.error(`${c.red}Embed aborted: ${gate.reason}${c.reset}`);
        if (canaryState) {
          for (const f of canaryState.failures) console.error(`  ${c.red}${f}${c.reset}`);
          console.error(`${c.red}The server is producing non-discriminating or drifted vectors (pooling / EOS-anchor / quant misconfiguration?). Nothing was cleared or written. Fix the serving stack (see docs/troubleshooting.md → "Vector search returns weak or irrelevant results"), or override with --force-geometry.${c.reset}`);
        }
        process.exitCode = 1;
        return;
      }
      if (gate.action === "warn") {
        console.error(`${c.yellow}Geometry canary: ${gate.reason}${c.reset}`);
        if (canaryState) for (const f of canaryState.failures) console.error(`  ${c.yellow}${f}${c.reset}`);
      }
    }

    // Shared end-of-run finalization (T9-H1 + T10-M1): EVERY exit path that reaches a
    // completed run — including the no-work early return — verifies the end state.
    // Absent preflight vectors (canary unavailable, run proceeded) → nonzero, plus
    // persistent unverified taint only when this run wrote vectors. A no-work run cannot
    // mix geometries. Baseline persistence/recalibration happens ONLY after a successful
    // same-dimension end probe. "Not verified" is never success (T8-M2).
    const finalizeCanary = async (failedFragmentsCount: number, wroteVectors: boolean) => {
      const setTaint = async (reason: string) => {
        if (!wroteVectors) return;
        await markSafeGlobal("setVaultFlag(taint)", () => s.setVaultFlag("embed_geometry_taint", reason, leaseGuard));
      };
      if (!canaryState) {
        const final = await finalizeCanaryWithoutPreflight(wroteVectors, setTaint);
        console.error(`${c.red}${final.warning}${c.reset}`);
        process.exitCode = final.exitCode;
        return;
      }
      let endDrift: number | null = null;
      try {
        const fresh = await llm.embed(canaryProbeInputs().get("rel_a")!);
        const pre = canaryState.vectors.get("rel_a")!;
        if (fresh && fresh.embedding.length === pre.length) {
          endDrift = cosineSim(pre, fresh.embedding instanceof Float32Array ? fresh.embedding : new Float32Array(fresh.embedding));
        }
      } catch { /* endpoint gone at the very end — endDrift stays null → unverified */ }
      if (endDrift === null) {
        console.error(`${c.red}WARNING: end-of-run geometry verification FAILED (endpoint unreachable or dimension changed). This run is UNVERIFIED — treat the vault state as suspect. Re-run 'clawmem embed' once the server is stable.${c.reset}`);
        await setTaint(`unverified end-of-run at ${new Date().toISOString()}`);
        process.exitCode = 1;
      } else if (endDrift < CANARY_DRIFT_FLOOR) {
        console.error(`${c.red}WARNING: embedding-server geometry DRIFTED mid-run (probe self-sim ${endDrift.toFixed(4)} < ${CANARY_DRIFT_FLOOR}). This rebuild is TAINTED — the vault mixes two geometries. Stabilize the server, then run 'clawmem embed --force'.${c.reset}`);
        await setTaint(`mid-run drift ${endDrift.toFixed(4)} at ${new Date().toISOString()}`);
        process.exitCode = 1;
      } else {
        // Verified end. A FULL verified rebuild (--force) clears any standing taint —
        // the mixed-geometry state the flag records has been rebuilt away (T8-M1).
        // leaseLost is re-checked first: a reclaimed holder must not clear a
        // successor's taint (T9-M4).
        if (values.force && failedFragmentsCount === 0 && !leaseLost) {
          await markSafeGlobal("clearVaultFlag(taint)", () => s.clearVaultFlag("embed_geometry_taint", leaseGuard));
        }
        if (canaryState.pass) {
          persistCanaryBaselineIfFirst(s, canaryState, { recalibrate, leaseGuard });
        }
      }
    };

    // Probe the live model's output dimension (+ model name). Returns null on ANY
    // failure so a down/flaky endpoint can NEVER trigger a destructive clear.
    const probeEmbed = async (): Promise<{ dim: number; model: string } | null> => {
      try {
        const r = await llm.embed("clawmem dimension probe");
        return r && r.embedding && r.embedding.length > 0
          ? { dim: r.embedding.length, model: r.model ?? "" }
          : null;
      } catch { return null; }
    };

    // Bind the whole run to one (dim, model); every fragment is validated before it is
    // stored. On a fresh vault these are set from the first successful fragment.
    let expectedDim: number | null = null;
    let expectedModel: string | null = null;

    if (values.force) {
      // Probe FIRST — validate the endpoint before destroying anything (so a force
      // re-embed against a dead endpoint cannot clear the vault and then fail).
      const probe = await probeEmbed();
      if (!probe) {
        console.error(`${c.red}Force re-embed aborted: could not reach the embedding endpoint. Nothing was cleared.${c.reset}`);
        // A refused run is NOT success (master-harness-zkjyh): these four guards printed
        // red and returned bare, so `update --embed` / the embed timer / any `set -e`
        // caller saw exit 0 and treated a refusal as a completed embed. Matches the
        // canary/finalize paths above, which have always set a nonzero code.
        process.exitCode = 1;
        return;
      }
      console.log(`${c.yellow}Force mode: clearing all embeddings (rebuilding at dim ${probe.dim})${c.reset}`);
      expectedDim = probe.dim;
      expectedModel = probe.model || null;
      s.clearAllEmbeddings(leaseGuard);
    } else {
      // Implicit run: NON-DESTRUCTIVE drift check (dimension AND model). Catches
      // drift even when the worklist is empty (query embeddings would already be
      // incompatible with the stored table). Never clears — aborts with instructions.
      const existingDim = s.getVecTableDim(); // throws VecSchemaError on malformed DDL → caught below
      if (existingDim !== null) {
        const probe = await probeEmbed();
        if (probe && probe.dim !== existingDim) {
          console.error(`${c.red}Embedding dimension changed (${existingDim} → ${probe.dim}). Run 'clawmem embed --force' to clear and rebuild the full vault.${c.reset}`);
          process.exitCode = 1;
          return;
        }
        // Same dimension but a DIFFERENT model still mixes the vector space (cosine
        // across two models is meaningless) and the dim check cannot see it. Compare
        // the probe's model against what the vault was built with; abort on mismatch.
        const existingModels = s.getVecModels();
        if (existingModels.length > 1) {
          console.error(`${c.red}Vault already contains mixed embedding models: ${existingModels.join(", ")}. Run 'clawmem embed --force' to rebuild with a single model.${c.reset}`);
          process.exitCode = 1;
          return;
        }
        if (probe && probe.model && existingModels.length === 1 && existingModels[0] !== probe.model) {
          console.error(`${c.red}Embedding model changed (${existingModels[0]} → ${probe.model}) at the same dimension. Mixing models in one vector space breaks similarity. Run 'clawmem embed --force' to rebuild with the current model.${c.reset}`);
          process.exitCode = 1;
          return;
        }
        expectedDim = existingDim;
        if (probe && probe.model) expectedModel = probe.model;
      }
    }

    // Clean stale embeddings (orphaned hashes from updated/deleted documents).
    // SKIPPED under --force ((f).7 / T2-H3): clearAllEmbeddings just emptied
    // content_vectors, so no orphaned hashes can exist — running it only risks a
    // SQLITE_BUSY dying AFTER the clear with the index freshly emptied.
    if (!values.force) {
      try {
        const cleaned = await retryOnBusy(() => s.cleanStaleEmbeddings(leaseGuard), "cleanStaleEmbeddings", () => leaseLost);
        if (cleaned > 0) {
          console.log(`${c.yellow}Cleaned ${cleaned} stale embedding(s) from orphaned documents${c.reset}`);
        }
      } catch (err) {
        if (err instanceof FatalVectorError) throw err; // incl. EmbedLeaseLostError
        if (!isSqliteBusyError(err)) throw err;
        // Busy after all retries: stale rows are inert (hydration JOINs active docs only) —
        // log and continue; the next sweep retries.
        console.error(`${c.yellow}Warning: stale-embedding cleanup still busy after retries — continuing${c.reset}`);
      }
    }

    if (requeueHashes.length > 0) {
      const requeued = await retryOnBusy(() => s.requeueEmbeds(requeueHashes, leaseGuard), "requeueEmbeds", () => leaseLost);
      console.log(`Requeued ${requeued} active document row(s) for ${requeueHashes.length} listed hash(es) (targeted re-embed)`);
    }

    // Use fragment-based pipeline: split documents into semantic fragments and embed each
    const hashes = s.getHashesNeedingFragments();
    const sayGivenUp = (): number => {
      const n = s.countGivenUpEmbeds();
      if (n > 0) console.log(`${c.yellow}${n} document(s) given up after ${MAX_EMBED_ATTEMPTS} failed attempts: no vector search finds them, and no run tries them again. Bring them back with 'clawmem embed --requeue-hashes FILE'.${c.reset}`);
      return n;
    };
    if (hashes.length === 0) {
      // No-work run: routes through the SAME finalization as a working run (T10-M1) —
      // it must not skip end verification, silently exit zero on an unvalidated
      // endpoint, or persist/recalibrate a baseline without a verified end.
      if (sayGivenUp() === 0) console.log(`${c.green}All documents already embedded${c.reset}`);
      await finalizeCanary(0, false);
      return;
    }

    // Parse + split every document up front (fork z7o4y/s1lli: synthesize the
    // frontmatter fed to splitDocument from durable documents-row data — title +
    // description + keywords (65amk) — because content.doc is stored frontmatter-STRIPPED, so
    // re-parsing it for frontmatter is a structural no-op). This also yields the
    // fragment-count ETA, replacing the old separate count pass.
    const docTasks: DocEmbedTask[] = [];
    let totalFragEstimate = 0;
    for (const { hash, body, path, title: docTitle, description: docDescription, keywords: docKeywords, collection } of hashes) {
      const docTask = buildDocEmbedTask(hash, body, path, docTitle, docDescription, collection, docKeywords);
      docTasks.push(docTask);
      totalFragEstimate += docTask.fragments.length;
    }
    console.log(`Embedding ${docTasks.length} documents (${totalFragEstimate} fragments total)...`);

    let embedded = 0;
    let totalFragments = 0;
    let failedFragments = 0;
    let endpointLost: BatchedEmbedResult["endpointLost"] = false;
    const batchStart = Date.now();

    // Any HTTP remote embed endpoint — cloud API (CLAWMEM_EMBED_API_KEY set) or a
    // self-hosted GPU server (CLAWMEM_EMBED_URL only, e.g. yoshiee's Ollama) — supports
    // the OpenAI-compatible batched /v1/embeddings call via llm.embedBatch(). Batching
    // collapses N per-fragment round trips into N/BATCH_SIZE requests. For self-hosted
    // GPU embedding, round-trip latency (not GPU compute) was the bottleneck: uo0c
    // measured 1.06 min/doc at 7% GPU utilization with the old one-fragment-per-request path.
    const isCloudEmbed = !!process.env.CLAWMEM_EMBED_API_KEY;
    const isBatchedRemote = isCloudEmbed || !!embedUrl;
    const BATCH_SIZE = Math.max(1, parseInt(process.env.CLAWMEM_EMBED_BATCH_SIZE || "50", 10));
    // TPM is the binding constraint for cloud APIs, not RPM.
    // 50 frags × ~800 tokens ≈ 40K tokens/batch → max ~2.5 batches/min at 100K TPM.
    const CLOUD_TPM_LIMIT = parseInt(process.env.CLAWMEM_EMBED_TPM_LIMIT || "100000", 10);
    const CLOUD_TPM_SAFETY = 0.85; // use 85% of limit to leave headroom for retries

    // Bind the run to one (dim, model) and validate every embedding before it is stored.
    // The first successful fragment sets the binding on a fresh vault; any later drift —
    // a dimension change OR a same-dimension model swap from a flapping endpoint — throws
    // a fatal error that aborts the whole run (caught below). This is what dimension
    // checks alone cannot do: catch a different 2560-d model.
    const bindAndValidate = (result: { embedding: number[] | Float32Array; model?: string }) => {
      const dim = result.embedding.length;
      if (expectedDim === null) {
        expectedDim = dim;
        if (!expectedModel && result.model) expectedModel = result.model;
      } else if (dim !== expectedDim) {
        throw new VecDimensionMismatchError(expectedDim, dim);
      }
      if (expectedModel && result.model && result.model !== expectedModel) {
        throw new VecModelMismatchError(expectedModel, result.model);
      }
    };

    if (isBatchedRemote) {
      // Cross-document batched path (fork uo0c), extended with the v0.11.0 vault
      // safety contract: lease-loss aborts, per-result dim/model validation, and
      // lease-fenced table-create + batch writes happen inside runBatchedEmbed.
      const result = await runBatchedEmbed(s, llm, docTasks, {
        batchSize: BATCH_SIZE,
        isCloudEmbed,
        tpmLimit: CLOUD_TPM_LIMIT,
        tpmSafety: CLOUD_TPM_SAFETY,
        leaseGuard,
        isLeaseLost: () => leaseLost,
        validateResult: bindAndValidate,
        markSafe: markSafeGlobal,
        endpointAnswers: () => llm.remoteEmbedAnswers(),
      });
      embedded = result.embedded;
      totalFragments = result.totalFragments;
      failedFragments = result.failedFragments;
      endpointLost = result.endpointLost;
    } else {
      // True local in-process fallback (no CLAWMEM_EMBED_URL configured at all):
      // sequential per-fragment embedding via node-llama-cpp — no network round
      // trip to batch away here.
      for (let docIdx = 0; docIdx < docTasks.length; docIdx++) {
        // Abort cleanly if the heartbeat reported the lease was reclaimed.
        if (leaseLost) throw new EmbedLeaseLostError();

        const { hash, path, title, collection, fragments } = docTasks[docIdx]!;
        const canId = canonicalDocId(collection, path);
        const docStart = Date.now();
        const prevFailedFragments = failedFragments;
        let seq0Succeeded = false;

        // Mark the doc 'pending' and increment embed_attempts ONCE before its first
        // fragment, so a crash mid-document leaves it retryable (re-selected by
        // getHashesNeedingFragments). Completion setters below are state-only.
        // A state MARKER must never kill the run ((f).4) — markSafeGlobal above.
        const markSafe = markSafeGlobal;
        await markSafe("markEmbedStart", () => s.markEmbedStart(hash, leaseGuard));
        console.error(`  [${docIdx + 1}/${docTasks.length}] ${shownPath(s.db, collection, basename(path))} (${fragments.length} frags)`);

        for (let seq = 0; seq < fragments.length; seq++) {
          // Abort before each fragment if the lease was reclaimed — bounds any
          // post-loss writing to at most one fragment of a large doc (HIGH-3).
          if (leaseLost) throw new EmbedLeaseLostError();
          const frag = fragments[seq]!;
          const label = frag.label || title;
          const text = formatDocForEmbedding(frag.content, label);

          try {
            const fragStart = Date.now();
            const result = await llm.embed(text);
            const fragMs = Date.now() - fragStart;
            if (result) {
              bindAndValidate(result);
              // Embed-input fingerprint ((d).4 / T5-L1, v2 since master-harness-5n0ew): over
              // the text the arm ACTUALLY sent (post-truncation) + the arm, same transaction.
              const embedInputFp = embedInputFingerprint(text, result);
              // SQLITE_BUSY-only async retry ((f).2/6): busy exhaustion throws to the
              // per-fragment catch (fragment failure); FatalVectorError passes through.
              await retryOnBusy(() => {
                s.ensureVecTable(result.embedding.length, leaseGuard);
                s.insertEmbedding(
                  hash, seq, frag.startLine, new Float32Array(result.embedding),
                  result.model, new Date().toISOString(), frag.type, frag.label ?? undefined, canId,
                  leaseGuard, embedInputFp, result.endpoint
                );
              }, "insertEmbedding", () => leaseLost);
              totalFragments++;
              if (seq === 0) seq0Succeeded = true;
              if (seq === 0 || (seq + 1) % 5 === 0 || seq === fragments.length - 1) {
                console.error(`    frag ${seq + 1}/${fragments.length} (${frag.type}) ${fragMs}ms [${text.length} chars]`);
              }
            } else {
              failedFragments++;
              console.error(`    frag ${seq + 1}/${fragments.length} (${frag.type}) → null result [${text.length} chars]`);
            }
          } catch (err) {
            if (err instanceof FatalVectorError) throw err; // dim/model/schema mismatch → abort the whole run
            failedFragments++;
            console.error(`${c.yellow}Warning: failed to embed fragment ${seq} (${frag.type}) of ${shownPath(s.db, collection, path)}: ${err}${c.reset}`);
          }
        }

        // Embed-state completion: mark synced ONLY when the WHOLE document succeeded (no
        // failed fragments) — a partial embed must not be silently permanent. Any failure
        // → 'failed' (state-only; attempts already incremented at markEmbedStart) so the
        // worklist retries it, bounded by embed_attempts < 3. Markers are lease-fenced and
        // busy-retried; a marker that STILL fails logs-and-continues — it must never kill
        // the run (the 2026-07-10 incident: markEmbedFailed's own SQLITE_BUSY crashed a
        // force rebuild at doc 344/4,995 with the index already cleared).
        const docFragsFail = failedFragments - prevFailedFragments;
        if (seq0Succeeded && docFragsFail === 0) {
          await markSafe("markEmbedSynced", () => s.markEmbedSynced(hash, leaseGuard, fragments.length));
        } else if (!seq0Succeeded) {
          await markSafe("markEmbedFailed", () => s.markEmbedFailed(hash, "primary fragment (seq=0) failed", leaseGuard));
        } else {
          await markSafe("markEmbedFailed", () => s.markEmbedFailed(hash, `${docFragsFail} fragment(s) failed`, leaseGuard));
        }

        embedded++;
        const docMs = Date.now() - docStart;
        const elapsed = ((Date.now() - batchStart) / 1000).toFixed(0);
        console.error(`  → doc done in ${(docMs / 1000).toFixed(1)}s | ${embedded}/${docTasks.length} docs, ${totalFragments} frags, ${failedFragments} fails [${elapsed}s elapsed]`);
      }
    }

    const totalSec = ((Date.now() - batchStart) / 1000).toFixed(1);
    console.log();
    console.log(`${c.green}Embedded ${embedded} documents (${totalFragments} fragments, ${failedFragments} failed) in ${totalSec}s${c.reset}`);
    sayGivenUp();
    if (endpointLost) {
      console.error(`${c.red}Embed stopped: the embedding server ${endpointLost === "gone" ? "no longer answers" : "answers, but refuses every text"}. ${docTasks.length - embedded} document(s) stay on the list, no attempt was counted for them. Run 'clawmem embed' again when it works.${c.reset}`);
      process.exitCode = 1;
    }

    // End-of-run verification — shared finalization (T9-H1 + T10-M1); see finalizeCanary.
    await finalizeCanary(failedFragments, totalFragments > 0);

    // Partial-embed contract (master-harness-zkjyh): fragments that never embedded leave
    // the vault incomplete (their documents are marked 'failed' for retry above), so the
    // run must not report success. The count stays in the summary line printed above;
    // this only sets the exit code. --lenient does NOT clear a code set by finalizeCanary
    // — a tainted/unverified geometry is a different, non-negotiable failure.
    if (failedFragments > 0 && !values.lenient) {
      console.error(`${c.red}Embed incomplete: ${failedFragments} failed fragment(s) — the vault is missing vectors for them. Re-run 'clawmem embed' (pass --lenient to exit 0 on partial failure).${c.reset}`);
      process.exitCode = 1;
    }
  } catch (err) {
    // Fatal aborts must NOT exit 0 — otherwise the embed timer / `update --embed`
    // cannot tell the run was incomplete. Set a nonzero exit code (cleanup still
    // runs in finally). Non-fatal errors propagate unchanged.
    if (err instanceof EmbedLeaseLostError) {
      // Checked before FatalVectorError because EmbedLeaseLostError extends it.
      console.error(`${c.red}Embed aborted: lost the embedding lease (another embed process took over). Re-run 'clawmem embed'.${c.reset}`);
      process.exitCode = 1;
    } else if (err instanceof FatalVectorError) {
      console.error(`${c.red}Embed aborted: ${(err as Error).message}${c.reset}`);
      process.exitCode = 1;
    } else {
      throw err;
    }
  } finally {
    clearInterval(heartbeat);
    releaseWorkerLease(s, LEASE_NAME, leaseToken);
    await disposeDefaultLlamaCpp();
  }
}

async function cmdStatus() {
  const s = getStore();
  const status = s.getStatus();

  console.log(`${c.bold}ClawMem Status${c.reset}`);
  console.log(`  Database:   ${s.dbPath}`);
  console.log(`  Documents:  ${status.totalDocuments}`);
  console.log(`  Unembedded: ${status.needsEmbedding}`);
  console.log(`  Given up:   ${s.countGivenUpEmbeds()}`);
  console.log(`  Vectors:    ${status.hasVectorIndex ? "yes" : "no"}`);
  console.log();

  if (status.collections.length > 0) {
    console.log(`${c.bold}Collections:${c.reset}`);
    for (const col of status.collections) {
      console.log(`  ${col.name}: ${col.documents} docs (${col.path})`);
    }
  }

  // SAME metadata stats
  const types = s.db.prepare(`
    SELECT content_type, COUNT(*) as cnt FROM documents WHERE active = 1 GROUP BY content_type ORDER BY cnt DESC
  `).all() as { content_type: string; cnt: number }[];

  if (types.length > 0) {
    console.log();
    console.log(`${c.bold}Content Types:${c.reset}`);
    for (const t of types) {
      console.log(`  ${t.content_type}: ${t.cnt}`);
    }
  }

  const sessions = s.db.prepare("SELECT COUNT(*) as cnt FROM session_log").get() as { cnt: number };
  if (sessions.cnt > 0) {
    console.log();
    console.log(`${c.bold}Sessions:${c.reset} ${sessions.cnt} tracked`);
  }
}

async function cmdList(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      num: { type: "string", short: "n", default: "10" },
      limit: { type: "string" }, // alias for --num (matches issue request)
      collection: { type: "string", short: "c" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const limit = parseInt(values.limit || values.num!, 10);
  if (isNaN(limit) || limit < 1) die("--num must be a positive integer");

  const s = getStore();
  const col = values.collection || null;
  const leaveOut = leftOutOf(s.db, col?.split(","));
  noteLeftOut(leaveOut);
  const closed = leaveOutSql("collection", leaveOut);

  const rows = s.db.prepare(`
    SELECT
      substr(hash, 1, 6) AS docid,
      title,
      collection,
      path,
      content_type,
      modified_at,
      confidence,
      access_count
    FROM documents
    WHERE active = 1
      AND invalidated_at IS NULL
      AND (? IS NULL OR collection = ?)${closed.sql}
    ORDER BY COALESCE(modified_at, created_at) DESC, id DESC
    LIMIT ?
  `).all(col, col, ...closed.params, limit) as {
    docid: string;
    title: string | null;
    collection: string;
    path: string;
    content_type: string | null;
    modified_at: string | null;
    confidence: number | null;
    access_count: number | null;
  }[];

  if (rows.length === 0) {
    console.log(col ? `No documents in collection "${col}".` : "No documents in vault.");
    return;
  }

  if (values.json) {
    console.log(JSON.stringify(rows.map(r => ({
      docid: r.docid,
      title: r.title || null,
      collection: r.collection,
      path: r.path,
      contentType: r.content_type || "note",
      modifiedAt: r.modified_at || null,
      confidence: r.confidence ?? 1.0,
      accessCount: r.access_count ?? 0,
    })), null, 2));
    return;
  }

  console.log(`${c.bold}Recent documents${col ? ` (${col})` : ""}:${c.reset}\n`);
  for (const r of rows) {
    const date = r.modified_at?.slice(0, 10) || "-";
    const type = r.content_type || "note";
    const raw = r.title || r.path;
    const title = raw.length > 60 ? raw.slice(0, 57) + "..." : raw;
    console.log(`  ${c.dim}${r.docid}${c.reset}  ${date}  ${c.dim}[${type}]${c.reset}  ${r.collection}  ${title}`);
  }
  console.log(`\n${rows.length} document${rows.length !== 1 ? "s" : ""} shown.`);
}

/**
 * IO wrapper around computeCollectionScope (src/collection-scope.ts): gathers
 * the configured collection names, resolves the session focus topic, and dies
 * on an unknown -c name.
 *
 * Session id is resolved (for focus only) from the explicit --session-id arg,
 * then the environment via resolveEnvSessionId (CLAUDE_CODE_SESSION_ID, which
 * Claude Code injects, then CLAUDE_SESSION_ID, then CLAWMEM_SESSION_ID).
 * Any missing id / unset focus is fail-open (unscoped).
 *
 * A closed collection named either way throws ClosedCollectionError before the names are checked:
 * exit 3 for a command, 403 for `clawmem serve`.
 */
function resolveCollectionScope(
  flag: string | undefined,
  sessionIdArg: string | undefined,
  db: Store["db"],
): CollectionScope | undefined {
  const knownNames = collectionsList().map(c => c.name);
  const sid = sessionIdArg?.trim() || resolveEnvSessionId();
  const focus = resolveSessionTopic(sid, process.env.CLAWMEM_SESSION_FOCUS);
  refuseClosedScope(db, flag, focus);
  const result = computeCollectionScope(flag, focus, knownNames);
  if (result && "error" in result) die(result.error);
  return result ?? undefined;
}

/** The one line a command prints when it leaves something out. */
function noteLeftOut(leaveOut: readonly string[]): void {
  if (leaveOut.length > 0) console.error(`[clawmem] left out, closed: ${leaveOut.join(", ")}`);
}

async function cmdSearch(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      num: { type: "string", short: "n", default: "10" },
      collection: { type: "string", short: "c" },
      json: { type: "boolean", default: false },
      "min-score": { type: "string", default: "0" },
    },
    allowPositionals: true,
  });

  const query = positionals.join(" ");
  if (!query) die("Usage: clawmem search <query>");

  const s = getStore();
  const limit = parseInt(values.num!, 10);
  const minScore = parseFloat(values["min-score"]!);

  const scope = resolveCollectionScope(values.collection, undefined, s.db);
  if (scope && !values.json) {
    console.log(`${c.dim}[scope: ${scope.collections.join(", ")}${scope.source === "focus" ? " — session focus" : ""}]${c.reset}`);
  }
  if (!scope) noteLeftOut(leftOutOf(s.db));

  const results = s.searchFTS(query, limit * 2, undefined, scope?.collections);
  const enriched = enrichResults(s, results, query);
  const scored = applyCompositeScoring(enriched, query)
    .filter(r => r.compositeScore >= minScore)
    .slice(0, limit);

  if (values.json) {
    console.log(JSON.stringify(scored.map(r => ({
      file: r.displayPath,
      title: r.title,
      score: r.compositeScore,
      searchScore: r.score,
      recencyScore: r.recencyScore,
      contentType: r.contentType,
    })), null, 2));
  } else {
    printResults(scored, query);
  }
}

async function cmdVsearch(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      num: { type: "string", short: "n", default: "10" },
      collection: { type: "string", short: "c" },
      json: { type: "boolean", default: false },
      "min-score": { type: "string", default: "0.3" },
      // OPT-IN only (master-harness-zkjyh). ~20 live consumers shell out to
      // vsearch/query under `set -e`; flipping the default to nonzero on an empty
      // result set would break every one of them. The flag is enough to satisfy
      // "a caller can distinguish 'no match' from 'ran fine'".
      "fail-on-empty": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const query = positionals.join(" ");
  if (!query) die("Usage: clawmem vsearch <query> [--fail-on-empty]");

  const limit = parseInt(values.num!, 10);
  const minScore = parseFloat(values["min-score"]!);

  // vn4rz.116: vsearch writes nothing (searchVec embeds the query and reads; enrichResults and
  // applyCompositeScoring without a co-activation fn only SELECT), so it opens the index
  // READ-ONLY (~4ms) instead of the writable store (~90ms: initializeDatabase DDL + migration
  // probes). Deliberately NOT openScopedLegStore: that also plans a chunk-targeted scan whose
  // cost grows with the scope (measured 27ms / 271ms / 690ms for a small / mid / large
  // collection) and only pays back across the several legs `query` runs; vsearch has one leg.
  // Any failure to open read-only falls back to the writable store exactly as before.
  let ro: Store | null = null;
  try { ro = createStore(getDefaultDbPath(), { readonly: true }); } catch { ro = null; }
  const s = ro ?? getStore();

  const scope = resolveCollectionScope(values.collection, undefined, s.db);
  if (scope && !values.json) {
    console.log(`${c.dim}[scope: ${scope.collections.join(", ")}${scope.source === "focus" ? " — session focus" : ""}]${c.reset}`);
  }
  if (!scope) noteLeftOut(leftOutOf(s.db));

  const results = await s.searchVec(query, DEFAULT_EMBED_MODEL, limit * 2, undefined, scope?.collections);
  const enriched = enrichResults(s, results, query);
  const scored = applyCompositeScoring(enriched, query)
    // The floor measures vector relevance; recency and confidence only rank hits.
    .filter(r => r.score >= minScore)
    .slice(0, limit);

  if (values.json) {
    console.log(JSON.stringify(scored.map(r => ({
      file: r.displayPath,
      title: r.title,
      score: r.compositeScore,
      searchScore: r.score,
      recencyScore: r.recencyScore,
      contentType: r.contentType,
    })), null, 2));
  } else {
    printResults(scored, query);
  }

  signalEmptyResults(scored.length, !!values["fail-on-empty"]);
  await disposeDefaultLlamaCpp();
}

/**
 * vn4rz.100: a read-only store for CLI query legs when the chunk-targeted scoped scan serves
 * `scope` (it fits and spans few enough vec0 chunks); null keeps the worker path. The scope is the
 * named collections, or everything but the closed ones (4k2sd.2).
 */
function openScopedLegStore(scope: { collections?: string[]; leaveOut?: string[] }): Store | null {
  let ro: Store | null = null;
  try {
    ro = createStore(getDefaultDbPath(), { readonly: true, mmapBytes: readScopedMmapBytes() });
    if (enableVecScopeCache(ro.db) && prepareScopedVecScan(ro.db, scope, false)) return ro;
  } catch {
    // Fall through: the worker legs cover any failure to open or plan.
  }
  try { ro?.close(); } catch {}
  return null;
}

type QueryJsonHit = {
  file: string;
  title: string;
  score: number;
  searchScore: number;
  recencyScore: number;
  contentType: string;
};

// Vector-leg deadline (vn4rz.131): one owner per process. `clawmem serve` keeps it across requests
// so a worker stays warm; a CLI query closes it on the way out.
let vecDeadlineLegs: VecDeadlineLegs | undefined;
let vecDeadlineLegsServed = false;

function getVecDeadlineLegs(): VecDeadlineLegs {
  vecDeadlineLegs ??= new VecDeadlineLegs({
    createPool: () => createWorkerLegPool(vecLegParallelism(), { dbPath: getDefaultDbPath(), model: DEFAULT_EMBED_MODEL, limit: 0 }),
  });
  return vecDeadlineLegs;
}

// FTS worker owner (vn4rz.135): created only when a request budget is on, so an unset budget never
// starts a worker. `clawmem serve` warms it at start.
let ftsLegs: FtsLegs | undefined;

function getFtsLegs(): FtsLegs {
  ftsLegs ??= new FtsLegs({ onSpawn: () => console.error("[clawmem] fts worker started") });
  return ftsLegs;
}

/** What cmdQuery reports beside its hits; `clawmem serve` turns it into the /query response. */
type QueryHit = {
  file: string;
  title: string;
  score: number;
  searchScore: number;
  recencyScore: number;
  contentType: string;
};
type QueryOutcome = {
  degraded?: VecDegradedReason | typeof QUERY_BUDGET_REASON;
  /** The request's timer and finished hits, for a grace answer sent while the pipeline still runs. */
  timer?: QueryTimer;
  hits?: QueryHit[];
};

/**
 * `budget` is the whole-request budget (vn4rz.134), set only by `clawmem serve` when
 * CLAWMEM_QUERY_BUDGET_MS is on; without it every branch below is the one that ran before.
 */
/** One for the process, so `serve` remembers an outage from one request to the next (vn4rz.174). */
const postgresRest = new PostgresRest();

async function cmdQuery(args: string[], emit: boolean = true, outcome?: QueryOutcome, budget?: QueryBudget, arrivedAt?: number): Promise<QueryJsonHit[]> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      num: { type: "string", short: "n", default: "10" },
      collection: { type: "string", short: "c" },
      json: { type: "boolean", default: false },
      "min-score": { type: "string", default: "0" },
      // See cmdVsearch: opt-in only, default exit code unchanged.
      "fail-on-empty": { type: "boolean", default: false },
      // Fusion order, no call to the reranker (vn4rz.37).
      "no-rerank": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const query = positionals.join(" ");
  if (!query) die("Usage: clawmem query <query> [--no-rerank] [--fail-on-empty]");

  // CLAWMEM_QUERY_TIMING=1 prints a per-stage breakdown to stderr (vn4rz.97); off by default.
  const timer = new QueryTimer(queryTimingEnabled());
  if (timer.enabled) timer.requestId = crypto.randomUUID();
  if (outcome) outcome.timer = timer;
  if (arrivedAt !== undefined) timer.count("query_queue_wait_ms", Math.max(0, Math.round(performance.now() - arrivedAt)));
  // Arrival to pipeline start (the stamp plus the queue wait), so a test can see a late arrival stamp.
  if (budget) timer.count("budget_elapsed_at_start_ms", Math.round(budget.elapsedMs()));
  const endStore = timer.start("store_open");
  const s = getStore();
  endStore();
  const limit = parseInt(values.num!, 10);
  const minScore = parseFloat(values["min-score"]!);

  const scope = resolveCollectionScope(values.collection, undefined, s.db);
  if (scope && !values.json) {
    console.log(`${c.dim}[scope: ${scope.collections.join(", ")}${scope.source === "focus" ? " — session focus" : ""}]${c.reset}`);
  }
  const scopeCols = scope?.collections;
  // Closed collections (4k2sd.2): what every leg leaves out, in this process and in the workers. The
  // open rest is then the vector legs' scope, so they read it once per query as they do a named one.
  const closed = scope ? [] : leftOutOf(s.db);
  const leaveOut = closed.length > 0 ? closed : undefined;
  if (emit) noteLeftOut(closed);
  const vecScope = scopeCols || leaveOut ? { collections: scopeCols, leaveOut } : undefined;

  // Budget-aware retrieval pool (73tb.23): the per-arm pre-fusion fetch must scale with the
  // requested `limit`, mirroring vsearch's `limit*2` oversample, so gold at vector-rank
  // limit-1..limit*2 can enter fusion instead of being capped out at a hardcoded 20.
  // The floor of 30 keeps a usable candidate pool for a small `-n`. CLAWMEM_QUERY_RERANK_CAP
  // (uvnhf.46.5) lowers only how many fused candidates are reranked, never what each arm fetches,
  // so fusion picks its top candidates from the same pool either way.
  const RERANK_CAP = queryRerankCap(limit);
  const POOL = Math.max(RERANK_CAP, QUERY_RERANK_CAP_DEFAULT) * 2;

  // Step 1: BM25 for strong signal check
  // With a budget, FTS runs in a worker and is awaited against what the budget has left, so it is
  // cut at the budget and the main thread stays free to stamp the next request (vn4rz.135). Without
  // one it is the synchronous main-thread call it always was.
  let ftsCut = false;
  // The two cache writes on this path (expansion, rerank scores) wait only a short window for the
  // write lock under a budget and are dropped past it (vn4rz.140); without one they are as before.
  const cacheWrites = budget ? createCacheWriteGuard(QUERY_BUDGET_CACHE_WRITE_BUSY_MS, () => budget.expired(), queryBudgetTestCacheWriteStall) : undefined;
  // A shed started no FTS but spent no budget either: the reply is degraded and the vector stage
  // still runs (vn4rz.135 F6). Only a cut, or a budget that is spent, skips later stages.
  let ftsShed = false;
  const budgetedFts = async (q: string): Promise<SearchResult[]> => {
    const r = await getFtsLegs().search(getDefaultDbPath(), q, POOL, scopeCols, budget!.remainingMs(), expire => budget!.onDeferredExpiry(expire), leaveOut);
    if (r.status === "ok") return r.results;
    if (r.status === "failed") {
      // A worker that died or could not open the vault: the answer is the one the main thread
      // gives, but only while the budget has time for it.
      const spent = budget!.expired();
      console.error(`[clawmem] fts worker failed (${r.error.message})${spent ? "; budget spent, FTS skipped" : "; falling back to the main thread"}`);
      timer.count("fts_worker_failed", 1);
      if (!spent) return s.searchFTS(q, POOL, undefined, scopeCols);
    } else if (r.status === "shed") {
      console.error(`[clawmem] fts shed: ${getFtsLegs().abandonedCount()} abandoned FTS workers still running`);
      timer.count("fts_shed", 1);
      ftsShed = true;
      return [];
    } else {
      timer.count("fts_cut", 1);
    }
    ftsCut = true;
    return [];
  };
  // The vector stage's pieces that FTS does not decide, defined here so the stage can start beside
  // FTS (vn4rz.150) as well as after it.
  const vecLegsOf = (eqs: ExpandedQuery[]) => eqs.filter(e => e.type !== "lex").map(e => e.query);
  const par = vecLegParallelism();
  const vecDeadlineOwn = vecDeadlineMs();
  // The vector stage's deadline is the smaller of its own and what the request budget has left,
  // read when the stage starts.
  const vecDeadlineNow = () => {
    const budgetRemaining = budget ? Math.max(1, Math.floor(budget.remainingMs())) : Infinity;
    return {
      budgetBinds: !!budget && (vecDeadlineOwn <= 0 || budgetRemaining <= vecDeadlineOwn),
      deadline: Math.min(vecDeadlineOwn > 0 ? vecDeadlineOwn : Infinity, budgetRemaining),
    };
  };
  // vn4rz.174: with Postgres as the source, the row of a search under the vector deadline says how many legs it served and how many
  // fell back to the SQLite scan, after asking or because Postgres rests. All zero: the stage ended
  // before any was known.
  const vecSources = { postgres: 0, postgres_fallback: 0, postgres_skipped: 0 };
  const vecFromPostgres = vecPostgresSettings() !== null;
  const countVecSources = () => {
    if (!vecFromPostgres) return;
    timer.count("vec_pg", vecSources.postgres);
    timer.count("vec_pg_fallback", vecSources.postgres_fallback);
    timer.count("vec_pg_skipped", vecSources.postgres_skipped);
  };
  const startDeadlineVecStage = (
    { deadline, budgetBinds }: ReturnType<typeof vecDeadlineNow>,
    expansionP: Promise<ExpandedQuery[]>,
    warmExpansionLegs: boolean,
  ) => (async () => {
    countVecSources();
    // vn4rz.131: the deadline owns the whole stage. Every leg runs in a worker, scoped ones too,
    // and nothing here falls back to the in-process leg. See src/vec-deadline.ts.
    const scopeId = vecScope && scopedScanEnabled() ? crypto.randomUUID() : undefined;
    const dbPath = getDefaultDbPath();
    let scopeStats: ScopedLegResult["scopeStats"] | undefined;
    let scopedChain: Promise<unknown> = Promise.resolve();
    let legIndex = 0;
    const stage = await runVecStageWithDeadline({
      legs: getVecDeadlineLegs(),
      deadlineMs: deadline,
      original: query,
      expansion: expansionP,
      legsOf: vecLegsOf,
      legOn: pool => q => {
        const legOpts = { dbPath, model: DEFAULT_EMBED_MODEL, limit: POOL, collections: scopeCols, leaveOut,
          requestId: timer.requestId, legIndex: legIndex++,
          skipPostgres: vecFromPostgres && postgresRest.resting(),
          onVecSource: (report: VecSourceReport) => { vecSources[report]++; countVecSources(); postgresRest.hear(report); } };
        if (!scopeId) return pool.runLegOn(q, legOpts);
        // One at a time, so the query's legs land on one worker and read the scope once.
        const leg = scopedChain
          .then(() => pool.runLegScoped(q, { ...legOpts, scopeId, mmapBytes: readScopedMmapBytes() }))
          .then(res => {
            scopeStats = res.scopeStats;
            return res.results;
          });
        scopedChain = leg.catch(() => {});
        return leg;
      },
      warm: scopeId || !warmExpansionLegs ? 0 : Math.min(par - 1, queryVecExpansionLegCap() ?? par - 1),
      after: pool => {
        if (scopeId) pool.releaseScoped();
      },
      onOriginalLeg: () => budget?.stageStarted("vec_leg"), // a no-op outside the r4qjk.794 test seam
    });
    if (!vecDeadlineLegsServed) {
      vecDeadlineLegs?.close();
      vecDeadlineLegs = undefined;
    }
    return { stage, deadline, budgetBinds, scopeStats };
  })();
  let endVecOnce: (() => void) | undefined;
  const endVecStage = () => {
    const end = endVecOnce;
    endVecOnce = undefined;
    end?.();
  };

  // FTS and the original query's vector leg do not depend on each other: FTS only decides whether
  // expansion runs. Under a budget with the vector deadline on, start the vector stage now and let
  // FTS run beside it (vn4rz.150). The expansion legs still wait for FTS, through `expansionGate`.
  const overlapFtsVec = !!budget && vecDeadlineOwn > 0 && ftsVecOverlapEnabled() && !budget.expired();
  let earlyVec: ReturnType<typeof startDeadlineVecStage> | undefined;
  let openExpansionGate: ((legs: ExpandedQuery[] | Promise<ExpandedQuery[]>) => void) | undefined;
  if (budget) {
    // Always present with a budget, so a timing row tells a cut or shed FTS from a fast one.
    timer.count("fts_cut", 0);
    timer.count("fts_shed", 0);
    timer.count("fts_vec_overlap", overlapFtsVec ? 1 : 0);
  }
  budget?.stageStarted("fts"); // a no-op outside the r4qjk.794 test seam (r4qjk.836)
  const endFts = timer.start("fts");
  if (overlapFtsVec) {
    const expansionGate = new Promise<ExpandedQuery[]>(resolve => { openExpansionGate = resolve; });
    budget?.stageStarted("vec"); // a no-op outside the r4qjk.794 test seam (r4qjk.836)
    endVecOnce = timer.start("vec_legs");
    earlyVec = startDeadlineVecStage(vecDeadlineNow(), expansionGate, false);
    // Observed here so a throw from FTS below cannot leave this promise unhandled, and so the
    // vec_legs stamp ends when the stage does, not when FTS lets the main flow reach it.
    earlyVec.then(endVecStage, endVecStage);
  }
  let ftsResults: SearchResult[];
  try {
    ftsResults = budget ? await budgetedFts(query) : s.searchFTS(query, POOL, undefined, scopeCols);
  } catch (e) {
    // The stage must not wait for an expansion that will never start; its own deadline ends it.
    openExpansionGate?.([]);
    throw e;
  }
  endFts();
  const strongSignal = ftsBypassEnabled() && hasStrongFtsSignal(ftsResults);
  // When FTS (or the queue before it) spent the budget, or was shed, skip expansion and the vector
  // stage and carry on with what FTS gave (nothing, if it was cut). A shed with budget left only
  // marks the reply degraded: the vector stage still gets its turn.
  const budgetSpentAtFts = !!budget && (ftsCut || budget.expired());
  let budgetExpired = budgetSpentAtFts || ftsShed;

  // Step 2: Query expansion (skip if strong BM25 signal). expandQuery now returns
  // typed ExpandedQuery[] (lex/vec/hyde) — no more brittle string re-parsing, and
  // the original query is no longer echoed back as a phantom "vec" expansion.
  // A failed expansion means "no expansion"; the cap (vn4rz.92) applies to whatever lands.
  let expansion: Promise<ExpandedQuery[]> | undefined;
  if (!strongSignal && !budgetSpentAtFts) {
    const endExpand = timer.start("expand");
    expansion = s.expandQuery(query, DEFAULT_QUERY_MODEL, undefined, cacheWrites)
      .catch(() => [] as ExpandedQuery[])
      .then(eqs => { endExpand(); return applyQueryVecLegCap(eqs); });
  }
  // FTS has settled: the vector stage that started beside it may now take the expansion legs, or none.
  openExpansionGate?.(expansion ?? []);

  // Step 3: Parallel searches
  const allRanked: { results: RankedResult[]; weight: number }[] = [];
  // Retain the raw SearchResult from every leg (original + typed expansions) so a
  // candidate found ONLY via an expansion leg survives Step 8's resultMap lookup.
  const candidateResults: SearchResult[] = [];

  let localLegIndex = 0;
  const tracedLocalLeg = (run: () => Promise<SearchResult[]>, path: string): Promise<SearchResult[]> => {
    if (!timer.enabled) return run();
    const index = localLegIndex++;
    const started = performance.now();
    const phases: Record<string, number> = {};
    return withVecSearchTiming((phase, ms) => { phases[phase] = (phases[phase] ?? 0) + ms; }, run)
      .finally(() => console.error(`[vec-leg-timing] ${JSON.stringify({
        request_id: timer.requestId, leg_index: index, path,
        leg_total_ms: Math.round(performance.now() - started),
        ...Object.fromEntries(Object.entries(phases).map(([key, ms]) => [key, Math.round(ms)])),
      })}`));
  };
  const rawInProcessLeg = (q: string) => s.searchVec(q, DEFAULT_EMBED_MODEL, POOL, undefined, scopeCols);
  const inProcessLeg = (q: string) => tracedLocalLeg(() => rawInProcessLeg(q), "in_process");
  const poolOpts = { dbPath: getDefaultDbPath(), model: DEFAULT_EMBED_MODEL, limit: POOL, collections: scopeCols, leaveOut,
    requestId: timer.requestId };
  let expandedQueries: ExpandedQuery[];
  let vecLegResults: SearchResult[][];
  // The overlapped stage stamped its own start, beside FTS; every other path starts it here.
  if (!earlyVec) {
    // A no-op outside the r4qjk.794 test seam; skipped when FTS already spent the budget (r4qjk.836).
    if (!budgetSpentAtFts) budget?.stageStarted("vec");
    endVecOnce = timer.start("vec_legs");
  }
  // What a finished deadline stage means for the reply; the same for the stage that ran beside FTS
  // and the one that ran after it.
  const settleDeadlineVec = ({ stage, deadline, budgetBinds, scopeStats }: Awaited<ReturnType<typeof startDeadlineVecStage>>) => {
    // An expiry the request budget set is the budget's, not the vector deadline's own.
    const budgetCutVec = stage.degraded === "vec_deadline_expired" && budgetBinds;
    if (budgetCutVec) budgetExpired = true;
    if (stage.degraded) {
      if (outcome) outcome.degraded = budgetCutVec ? QUERY_BUDGET_REASON : stage.degraded;
      console.error(`[clawmem] query degraded (${budgetCutVec ? QUERY_BUDGET_REASON : stage.degraded}): vector results dropped, deadline ${deadline} ms`);
    }
    timer.count("vec_deadline_expired", stage.degraded === "vec_deadline_expired" && !budgetCutVec ? 1 : 0);
    timer.count("vec_deadline_shed", stage.degraded === "vec_deadline_shed" ? 1 : 0);
    timer.count("vec_leg_failed", stage.degraded === "vec_leg_failed" ? 1 : 0);
    if (scopeStats) {
      timer.count("scope_scans", scopeStats.scans);
      timer.count("scope_chunks_read", scopeStats.chunksRead);
      timer.count("scope_load_fallbacks", scopeStats.verifyFailures);
    }
    return { expandedQueries: stage.expansion ?? [], vecLegResults: stage.results };
  };
  const vecDeadlineAfterFts = vecDeadlineNow();
  if (earlyVec) {
    // Started beside FTS. Vector results that arrived within the deadline stay even when FTS was
    // cut or the budget is spent: the stage ran, so there is something to keep.
    ({ expandedQueries, vecLegResults } = settleDeadlineVec(await earlyVec));
  } else if (budgetSpentAtFts) {
    expandedQueries = [];
    vecLegResults = [];
    console.error(`[clawmem] query degraded (${QUERY_BUDGET_REASON}): vector stage skipped, budget ${budget!.totalMs} ms spent before it`);
  } else if (Number.isFinite(vecDeadlineAfterFts.deadline) && vecDeadlineAfterFts.deadline > 0) {
    ({ expandedQueries, vecLegResults } = settleDeadlineVec(await startDeadlineVecStage(
      vecDeadlineAfterFts, expansion ?? Promise.resolve([] as ExpandedQuery[]), !!expansion)));
  } else {
    const liveExpansion = !!expansion && !(await settlesImmediately(expansion));
    // vn4rz.100: a collection scope the chunk-targeted scan serves runs every leg in this process
    // on one read-only store, so the scope's vectors are read once per query (~0.5 GB for docs)
    // instead of a full 1.4 GB vec0 scan per leg per worker. Embeds still overlap.
    const residentBefore = vecScopeScanStats();
    const endPlan = timer.start("scope_plan");
    const scoped = vecScope && scopedScanEnabled() ? openScopedLegStore(vecScope) : null;
    endPlan();
    if (scoped) {
      const scopedLeg = (q: string) => tracedLocalLeg(
        () => scoped.searchVec(q, DEFAULT_EMBED_MODEL, POOL, undefined, scopeCols).catch(() => rawInProcessLeg(q)),
        "scoped_in_process",
      );
      // Concurrency bounds the embeds in flight; the scans themselves are short and synchronous.
      // CLAWMEM_QUERY_VEC_PARALLEL=1 keeps the sequential order here too.
      const legConcurrency = par;
      try {
        if (liveExpansion) {
          const overlapped = await runVecLegsOverlapped({
            original: query,
            expansion: expansion!,
            legsOf: vecLegsOf,
            runLeg: scopedLeg,
            // "Warming" = reading the scope's vectors while the LLM generates. It yields first so
            // the original leg's embed request is on the wire before the synchronous read.
            pool: {
              size: legConcurrency,
              warm: async () => {
                await new Promise(resolve => setTimeout(resolve, 0));
                await timer.time("scope_load", () => prewarmScopedVecScan(scoped.db, scoped.dbPath, vecScope!, par));
              },
            },
            warm: 1,
          });
          expandedQueries = overlapped.expansion;
          vecLegResults = overlapped.results;
        } else {
          expandedQueries = expansion ? await expansion : [];
          const legs = runVecLegs([query, ...vecLegsOf(expandedQueries)], scopedLeg, legConcurrency);
          // Same pre-warm as above: read the scope's vectors while the leg embeds are in flight.
          await new Promise(resolve => setTimeout(resolve, 0));
          await timer.time("scope_load", () => prewarmScopedVecScan(scoped.db, scoped.dbPath, vecScope!, par));
          vecLegResults = await legs;
        }
      } finally {
        scoped.close();
      }
      // These three are process totals, so in `clawmem serve` they accumulate across requests.
      // The resident counters are per-query deltas; a request overlapping this one can add to them.
      const st = vecScopeScanStats();
      timer.count("scope_scans", st.scans);
      timer.count("scope_chunks_read", st.chunksRead);
      timer.count("scope_load_fallbacks", st.verifyFailures);
      if (residentScopeCapBytes() > 0) {
        timer.count("scope_resident_hits", st.residentHits - residentBefore.residentHits);
        timer.count("scope_resident_misses", st.residentMisses - residentBefore.residentMisses);
      }
    } else if (liveExpansion && par > 1) {
      // Live expansion in flight (vn4rz.97): start the original query's vector leg now and warm
      // the workers for the expansion legs, instead of waiting ~1.5-2s for the LLM first. Same
      // legs, same order, so the fused ranking is unchanged.
      const cap = queryVecExpansionLegCap();
      const pool = createWorkerLegPool(par, poolOpts);
      try {
        const overlapped = await runVecLegsOverlapped({
          original: query,
          expansion: expansion!,
          legsOf: vecLegsOf,
          runLeg: q => pool.runLeg(q).catch(() => inProcessLeg(q)),
          pool,
          warm: Math.min(par - 1, cap ?? par - 1),
        });
        expandedQueries = overlapped.expansion;
        vecLegResults = overlapped.results;
      } finally {
        pool.close();
      }
    } else {
      // Strong BM25 signal, an llm_cache hit, or CLAWMEM_QUERY_VEC_PARALLEL=1: the leg list is
      // already known, so run it as before (one leg in-process, several on a sized pool).
      expandedQueries = expansion ? await expansion : [];
      const vecQueries = [query, ...vecLegsOf(expandedQueries)];
      if (par > 1 && vecQueries.length > 1) {
        const pool = createWorkerLegPool(Math.min(par, vecQueries.length), poolOpts);
        try {
          vecLegResults = await runVecLegs(vecQueries, q => pool.runLeg(q).catch(() => inProcessLeg(q)), pool.size);
        } finally {
          pool.close();
        }
      } else {
        vecLegResults = await runVecLegs(vecQueries, inProcessLeg, 1);
      }
    }
  }
  if (budgetSpentAtFts && outcome) outcome.degraded = QUERY_BUDGET_REASON;
  timer.count("vec_legs", vecLegResults.length);
  timer.count("lex_legs", expandedQueries.filter(e => e.type === "lex").length);
  endVecStage();

  // Original query BM25 + vec (weight 2x)
  allRanked.push({ results: ftsResults.map(toRanked), weight: 2 });
  candidateResults.push(...ftsResults);
  const vecResults = vecLegResults[0] ?? [];
  allRanked.push({ results: vecResults.map(toRanked), weight: 2 });
  candidateResults.push(...vecResults);

  // Expanded queries (weight 1x): lex → FTS, vec/hyde → vector
  let vecIdx = 1;
  for (const eq of expandedQueries) {
    if (eq.type === "lex") {
      const endLex = timer.start("lex_legs");
      const r = budget ? await budgetedFts(eq.query) : s.searchFTS(eq.query, POOL, undefined, scopeCols);
      endLex();
      if (budget && (ftsCut || ftsShed)) budgetExpired = true;
      allRanked.push({ results: r.map(toRanked), weight: 1 });
      candidateResults.push(...r);
    } else {
      const r = vecLegResults[vecIdx++] ?? [];
      allRanked.push({ results: r.map(toRanked), weight: 1 });
      candidateResults.push(...r);
    }
  }

  // Steps 4-7: RRF fusion → top RERANK_CAP candidates (73tb.23) → rerank → position-aware
  // blend on the normalized RRF fusion score (master-harness-z7o4y). Shared with the REST
  // hybrid modes (master-harness-h06j); a reranker failure falls back to fusion order.
  const endFuse = timer.start("fuse_rerank");
  const { blended } = await fuseAndRerank(
    query,
    allRanked,
    (q, docs) => timer.time("rerank", async () => {
      if (!budget) return s.rerank(q, docs, DEFAULT_RERANK_MODEL);
      budget.stageStarted("rerank"); // a no-op outside the r4qjk.794 test seam
      // The budget replaces rerank's 60 s fetch bound; a cut leaves the fused order (fuseAndRerank).
      try {
        return await withinBudget(budget, "rerank", signal =>
          s.rerank(q, docs, DEFAULT_RERANK_MODEL, undefined, { signal, failOnAbort: true, cacheWrites }));
      } catch (e) {
        if (e instanceof QueryBudgetExpired) budgetExpired = true;
        throw e;
      }
    }),
    { rerankCap: RERANK_CAP, skipRerank: !!values["no-rerank"] }
  );
  endFuse();
  if (budget) {
    // A failed vector leg stays the reply's reason: the recall hook counts it toward its DOWN streak,
    // and a budget cut on top of it must not hide it. The timing row still counts both.
    // A cache write that carried the request past its budget is a miss like any other stage's. A write
    // that was only dropped, with the answer on time, is counted below and is not a degraded reply.
    if (cacheWrites?.crossedBudget) budgetExpired = true;
    if (budgetExpired && outcome && outcome.degraded !== "vec_leg_failed") outcome.degraded = QUERY_BUDGET_REASON;
    if (budgetExpired) console.error(`[clawmem] query degraded (${QUERY_BUDGET_REASON}): budget ${budget.totalMs} ms, best results so far returned`);
    timer.count(QUERY_BUDGET_REASON, budgetExpired ? 1 : 0);
    if (cacheWrites) {
      timer.count("cache_write_dropped", cacheWrites.dropped);
      timer.count("cache_write_stalled", cacheWrites.stalled);
      timer.count("cache_write_ms", Math.round(cacheWrites.ms));
    }
  }

  // Step 8: Map back to full results and apply composite scoring. Build the map from
  // ALL legs (incl. typed expansions) so expansion-only candidates aren't dropped.
  const resultMap = new Map(
    candidateResults.map(r => [r.filepath, r])
  );
  const fullResults = blended
    .map(b => resultMap.get(b.file))
    .filter((r): r is SearchResult => r !== undefined)
    .map(r => ({ ...r, score: blended.find(b => b.file === r.filepath)?.score ?? r.score }));

  const endEnrich = timer.start("enrich");
  const enriched = enrichResults(s, fullResults, query);
  endEnrich();
  const endScore = timer.start("score");
  const scored = applyCompositeScoring(enriched, query)
    .filter(r => r.compositeScore >= minScore)
    .slice(0, limit);
  endScore();

  const jsonHits = scored.map(r => ({
      file: r.displayPath,
      title: r.title,
      score: r.compositeScore,
      searchScore: r.score,
      recencyScore: r.recencyScore,
      contentType: r.contentType,
    }));
  if (outcome) outcome.hits = jsonHits;
  if (emit && values.json) {
    console.log(JSON.stringify(jsonHits, null, 2));
  } else if (emit) {
    printResults(scored, query);
  }

  signalEmptyResults(scored.length, !!values["fail-on-empty"]);
  await timer.time("dispose", async () => {
    if (budget) await queryBudgetTestDisposeStall();
    await disposeDefaultLlamaCpp();
  });
  timer.emit();
  return jsonHits;
}

/**
 * Zero-result signalling for vsearch/query (master-harness-zkjyh).
 *
 * EXIT 2, not 1: a search that ran correctly and matched nothing is a distinct outcome
 * from a search that failed (bad flag, unreachable embedder, corrupt vault → 1). Callers
 * that care need to tell them apart; conflating them into 1 would just move the problem.
 *
 * OPT-IN: without --fail-on-empty this is a no-op, because the existing consumers
 * (tools/recall, tools/route-query, tools/l2-ingest-gate, tools/eval-retrieval, …) run
 * these commands under `set -e` and treat "no hits" as a normal, successful outcome.
 */
export const EXIT_NO_RESULTS = 2;

function signalEmptyResults(resultCount: number, failOnEmpty: boolean): void {
  if (!failOnEmpty || resultCount > 0) return;
  console.error(`No results (exit ${EXIT_NO_RESULTS}: --fail-on-empty)`);
  process.exitCode = EXIT_NO_RESULTS;
}

function printResults(results: Array<{ displayPath: string; title: string; compositeScore: number; score: number; contentType: string; body?: string }>, query: string) {
  if (results.length === 0) {
    console.log(`${c.dim}No results found${c.reset}`);
    return;
  }

  for (const r of results) {
    const scoreBar = "█".repeat(Math.round(r.compositeScore * 10));
    const scoreStr = r.compositeScore.toFixed(2);
    const typeTag = r.contentType !== "note" ? ` ${c.magenta}[${r.contentType}]${c.reset}` : "";
    console.log(`${c.cyan}${scoreStr}${c.reset} ${c.dim}${scoreBar}${c.reset} ${c.bold}${r.title}${c.reset}${typeTag}`);
    console.log(`  ${c.dim}${r.displayPath}${c.reset}`);

    if (r.body) {
      const snippet = extractSnippet(r.body, query, 200);
      const lines = snippet.snippet.split("\n").slice(1, 4); // Skip header line
      for (const line of lines) {
        console.log(`  ${c.dim}${line.trim()}${c.reset}`);
      }
    }
    console.log();
  }
}

// =============================================================================
// Offline eval harness (HORMA-1)
// =============================================================================

async function cmdEval(args: string[]) {
  const { runEval, IMPLEMENTED_PROFILES, EvalIntegrityError } = await import("./eval/run.ts");
  const { GoldFileError } = await import("./eval/gold.ts");
  const usage = "Usage: clawmem eval run --gold <file.jsonl> [--profile query] [--limit N] [--min-examples N] [--audited] [--out <dir>] [--db <path>] [--json]";
  const sub = args[0];
  if (sub !== "run") die(usage);

  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      gold: { type: "string" },
      profile: { type: "string", default: "query" },
      limit: { type: "string", default: "10" },
      "min-examples": { type: "string", default: "30" },
      audited: { type: "boolean", default: false },
      out: { type: "string" },
      db: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (!values.gold) die(usage);
  const profile = values.profile!;
  if (!(IMPLEMENTED_PROFILES as readonly string[]).includes(profile)) {
    die(`Profile "${profile}" is not implemented yet — the first build replays "query" only (intent/context/raw/structured are follow-on phases).`);
  }
  // Number() rejects trailing garbage ("10x" → NaN) and Number.isInteger
  // rejects fractions ("1.5") — parseInt would silently accept both.
  const limit = Number(values.limit);
  const minExamples = Number(values["min-examples"]);
  if (!Number.isInteger(limit) || limit < 1) die("--limit must be a positive integer");
  if (!Number.isInteger(minExamples) || minExamples < 1) die("--min-examples must be a positive integer");

  // Point BOTH the resolution store and the replay server at a snapshot DB
  // (e.g. a VACUUM INTO copy) for frozen runs. Must land before any store
  // opens — and must already exist as a file, or createStore would silently
  // create an EMPTY vault at the typo'd path and score everything 0.
  if (values.db) {
    const dbPath = pathResolve(values.db);
    if (!existsSync(dbPath) || !statSync(dbPath).isFile()) die(`--db snapshot not found (or not a file): ${dbPath}`);
    process.env.INDEX_PATH = dbPath;
  }

  const goldPath = pathResolve(values.gold);
  if (!existsSync(goldPath)) die(`Gold file not found: ${goldPath}`);

  const s = getStore();
  refuseWhileClosed(s.db, "clawmem eval"); // here, because --db names another index
  let result: RunEvalResult;
  try {
    result = await runEval({
      goldPath,
      profile: profile as EvalProfile,
      limit,
      minExamples,
      audited: values.audited,
      outDir: values.out ? pathResolve(values.out) : pathResolve(`eval-runs/${new Date().toISOString().replace(/[:.]/g, "-")}-${profile}`),
      store: s,
    });
  } catch (e) {
    if (e instanceof GoldFileError || e instanceof EvalIntegrityError) die(e.message);
    throw e;
  } finally {
    await disposeDefaultLlamaCpp();
  }

  const { report, artifacts } = result;
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const a = report.aggregate;
    const n = (v: number | null, d = 3) => (v === null ? "—" : v.toFixed(d));
    console.log(`${c.bold}eval run ${report.run_id}${c.reset} (profile ${report.profile}, k=${report.limit})`);
    console.log(`  examples: ${report.examples_scored} scored / ${report.examples_total} total` +
      (report.skipped.length ? ` · ${report.skipped.length} skipped` : "") +
      (report.unresolved_gold.length ? ` · ${c.red}${report.unresolved_gold.length} unresolved${c.reset}` : ""));
    console.log(`  J_doc ${c.cyan}${n(a.jaccard_mean)}${c.reset} · recall@k ${c.cyan}${n(a.recall_mean)}${c.reset} · precision@k ${n(a.precision_mean)} · hit@k ${n(a.hit_at_k)} · MRR ${c.cyan}${n(a.mrr)}${c.reset} · p95 ${n(a.elapsed_ms_p95, 0)}ms`);
    console.log(`  gates: ${report.gates.pass ? `${c.green}PASS${c.reset}` : `${c.red}FAIL${c.reset} — ${report.gates.reasons.join("; ")}`}`);
    if (artifacts) {
      console.log(`  ${c.dim}wrote ${artifacts.runJsonPath}${c.reset}`);
      console.log(`  ${c.dim}wrote ${artifacts.reportMdPath}${c.reset}`);
    }
  }

  // A failed trust gate must be machine-visible, not just printed — automation
  // treating exit 0 as "trustworthy number" is exactly what the gate prevents.
  // exitCode (not exit()) so the dispatcher's finally/cleanup still runs.
  if (!report.gates.pass) process.exitCode = 1;
}

// =============================================================================
// Hook dispatch
// =============================================================================

// B3: the context-surfacing UserPromptSubmit hook runs under a tight budget
// (8s repo default). Its OWN writes — dedup UPSERT, context_usage, recall
// events, co-activations — are all best-effort/fail-open, but under writer
// contention each could otherwise wait up to the store default busy_timeout
// (5000ms) and blow the budget. Cap this process's busy_timeout so a contended
// write fails fast (SQLITE_BUSY → skipped by the fail-open guards) instead of
// stalling. Reads are unaffected (WAL readers never wait on the write lock).
const CONTEXT_SURFACING_WRITE_BUSY_TIMEOUT_MS = 1500;

async function cmdHook(args: string[]) {
  const hookName = args[0];
  if (!hookName) die("Usage: clawmem hook <name>");

  // v0.29.0 judge recursion guard: a claude-cli judge spawn sets this marker in the
  // child env. A nested session's ClawMem hooks must no-op BEFORE stdin is read or
  // the store is opened — otherwise a judge call inside a Stop hook could recurse
  // into another judge spawn. Central here so EVERY hook is covered.
  if (process.env.CLAWMEM_JUDGE_SPAWN === "1") {
    console.error(`[clawmem] hook ${hookName} skipped: running inside a judge spawn (CLAWMEM_JUDGE_SPAWN=1)`);
    writeHookOutput(makeEmptyOutput(hookName));
    return;
  }

  const input = await readHookInput();
  // Open the store capped from the START for the context-surfacing hook (not just after open via the
  // PRAGMA below) so a contended init cannot wait the full 5000ms default before it is narrowed. Other
  // hooks (Stop-lane, 30s budget) keep the 5000ms default.
  const s = getStore(hookName === "context-surfacing" ? CONTEXT_SURFACING_WRITE_BUSY_TIMEOUT_MS : 5000);
  if (HOOK_RULES[hookName] === "refused") refuseWhileClosed(s.db, `clawmem hook ${hookName}`);
  let output: HookOutput;

  try {
    switch (hookName) {
      case "context-surfacing":
        // Scope the small busy_timeout to THIS process only. Each `clawmem
        // hook` invocation runs exactly one hook, so the Stop hooks
        // (decision-extractor / handoff-generator / feedback-loop, 30s budget)
        // run in separate processes and keep the store default (5000ms).
        try { s.db.exec(`PRAGMA busy_timeout = ${CONTEXT_SURFACING_WRITE_BUSY_TIMEOUT_MS}`); } catch { /* non-fatal */ }
        output = await (await import("./hooks/context-surfacing.ts")).contextSurfacing(s, input);
        break;
      case "session-bootstrap":
        output = await (await import("./hooks/session-bootstrap.ts")).sessionBootstrap(s, input);
        break;
      case "decision-extractor":
        output = await (await import("./hooks/decision-extractor.ts")).decisionExtractor(s, input);
        break;
      case "handoff-generator":
        output = await (await import("./hooks/handoff-generator.ts")).handoffGenerator(s, input);
        break;
      case "feedback-loop":
        output = await (await import("./hooks/feedback-loop.ts")).feedbackLoop(s, input);
        break;
      case "staleness-check":
        output = await (await import("./hooks/staleness-check.ts")).stalenessCheck(s, input);
        break;
      case "precompact-extract":
        output = await (await import("./hooks/precompact-extract.ts")).precompactExtract(s, input);
        break;
      case "postcompact-inject":
        output = await (await import("./hooks/postcompact-inject.ts")).postcompactInject(s, input);
        break;
      case "pretool-inject":
        output = await (await import("./hooks/pretool-inject.ts")).pretoolInject(s, input);
        break;
      case "curator-nudge":
        output = await (await import("./hooks/curator-nudge.ts")).curatorNudge(s, input);
        break;
      default:
        die(`Unknown hook: ${hookName}. Available: context-surfacing, session-bootstrap, decision-extractor, handoff-generator, feedback-loop, staleness-check, precompact-extract, postcompact-inject, pretool-inject, curator-nudge`);
        output = makeEmptyOutput(); // unreachable, satisfies TS
    }
  } catch (err) {
    // Hooks must never crash — silent fallback
    console.error(`Hook ${hookName} error: ${err}`);
    output = makeEmptyOutput(hookName);
  }

  writeHookOutput(output);
}

// =============================================================================
// IO6: Surface command (pre-prompt context injection for daemon mode)
// =============================================================================

async function readStdinRaw(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8").trim();
}

async function cmdSurface(args: string[]) {
  const { sessionBootstrap } = await import("./hooks/session-bootstrap.ts");
  const { stalenessCheck } = await import("./hooks/staleness-check.ts");
  const { contextSurfacing } = await import("./hooks/context-surfacing.ts");
  const isBootstrap = args.includes("--bootstrap");
  const isContext = args.includes("--context");
  const useStdin = args.includes("--stdin");

  if (!isBootstrap && !isContext) {
    die("Usage: clawmem surface --context --stdin  OR  clawmem surface --bootstrap --stdin");
  }

  const input = useStdin ? await readStdinRaw() : args.find(a => !a.startsWith("--")) || "";
  if (!input) process.exit(0);

  // Open store: writable for both (context-surfacing writes dedupe data)
  const s = createStore(undefined, { busyTimeout: 5000 });

  try {
    if (isBootstrap) {
      // IO6b: session-bootstrap + staleness-check
      const sessionId = input.trim() || `io6-${Date.now()}`;

      const bootstrapResult = await sessionBootstrap(s, {
        prompt: "",
        hookEventName: "io6-bootstrap",
        sessionId,
        transcriptPath: undefined,
      });

      const stalenessResult = await stalenessCheck(s, {
        prompt: "",
        hookEventName: "io6-staleness",
        sessionId,
        transcriptPath: undefined,
      });

      // Output both if present (bootstrap first, staleness appended)
      const output = [
        bootstrapResult.hookSpecificOutput?.additionalContext,
        stalenessResult.hookSpecificOutput?.additionalContext,
      ]
        .filter(Boolean)
        .join("\n");

      if (output) process.stdout.write(output);
    } else {
      // IO6a: context-surfacing
      if (input.length < 20) process.exit(0);

      const result = await contextSurfacing(s, {
        prompt: input,
        hookEventName: "io6-context",
        sessionId: undefined,
        transcriptPath: undefined,
      });

      const ctx = result.hookSpecificOutput?.additionalContext;
      if (ctx) process.stdout.write(ctx);
    }
  } finally {
    s.close();
  }
  process.exit(0);
}

async function cmdBudget(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { session: { type: "string" }, last: { type: "string", default: "5" } },
    allowPositionals: false,
  });

  const s = getStore();

  if (values.session) {
    const usages = s.getUsageForSession(values.session);
    if (usages.length === 0) {
      console.log(`No usage records for session ${values.session}`);
      return;
    }
    for (const u of usages) {
      const paths = JSON.parse(u.injectedPaths) as string[];
      console.log(`${c.dim}${u.timestamp}${c.reset} ${c.cyan}${u.hookName}${c.reset} ${u.estimatedTokens} tokens, ${paths.length} notes ${u.wasReferenced ? c.green + "referenced" + c.reset : c.dim + "not referenced" + c.reset}`);
    }
  } else {
    const sessions = s.getRecentSessions(parseInt(values.last!, 10));
    if (sessions.length === 0) {
      console.log("No sessions tracked yet.");
      return;
    }
    for (const sess of sessions) {
      const usages = s.getUsageForSession(sess.sessionId);
      const totalTokens = usages.reduce((sum, u) => sum + u.estimatedTokens, 0);
      const refCount = usages.filter(u => u.wasReferenced).length;
      console.log(`${c.bold}${sess.sessionId.slice(0, 8)}${c.reset} ${c.dim}${sess.startedAt}${c.reset} ${totalTokens} tokens, ${refCount}/${usages.length} referenced`);
      if (sess.summary) console.log(`  ${c.dim}${sess.summary.slice(0, 80)}${c.reset}`);
    }
  }
}

async function cmdLog(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { last: { type: "string", default: "10" } },
    allowPositionals: false,
  });

  const s = getStore();
  const sessions = s.getRecentSessions(parseInt(values.last!, 10));

  if (sessions.length === 0) {
    console.log("No sessions tracked.");
    return;
  }

  for (const sess of sessions) {
    const duration = sess.endedAt
      ? `${Math.round((new Date(sess.endedAt).getTime() - new Date(sess.startedAt).getTime()) / 60000)}min`
      : "active";
    console.log(`${c.bold}${sess.sessionId.slice(0, 8)}${c.reset} ${c.dim}${sess.startedAt}${c.reset} (${duration})`);
    if (sess.handoffPath) console.log(`  Handoff: ${sess.handoffPath}`);
    if (sess.summary) console.log(`  ${sess.summary.slice(0, 100)}`);
    if (sess.filesChanged.length > 0) console.log(`  Files: ${sess.filesChanged.slice(0, 5).join(", ")}`);
    console.log();
  }
}

// =============================================================================
// MCP Server
// =============================================================================

async function cmdMcp() {
  enableMcpStdioMode();
  const { startMcpServer } = await import("./mcp.ts");
  await startMcpServer();
}

async function cmdServe(args: string[]) {
  const port = parseInt(args.find((_, i, a) => a[i - 1] === "--port") || "7438", 10);
  const host = args.find((_, i, a) => a[i - 1] === "--host") || "127.0.0.1";
  const { startServer, QueryRequestError, parseServeRoutes, allServeRoutes } = await import("./server.ts");
  // CLAWMEM_SERVE_ROUTES is checked before the store is opened and any worker is started.
  let openRoutes: ReadonlySet<string> | null = null;
  try {
    openRoutes = parseServeRoutes(process.env.CLAWMEM_SERVE_ROUTES);
  } catch (err) {
    die((err as Error).message);
  }
  const s = getStore();
  // Closed collections (4k2sd.2): no start with a route open that reads stored text by itself.
  refuseOpenRoutes(s.db, openRoutes ?? allServeRoutes());
  if (queryBudgetMs() > 0) getFtsLegs().keepWarm(getDefaultDbPath()); // vn4rz.135: FTS worker up before the first request
  if (vecDeadlineMs() > 0 || queryBudgetMs() > 0) {
    // vn4rz.131: this process owns the deadline's worker pool, so the first query finds it warm.
    vecDeadlineLegsServed = true;
    getVecDeadlineLegs().keepWarm(getDefaultDbPath());
  }
  const { SESSION_ID_ENV_VARS } = await import("./session-focus.ts");
  // Keep the exact CLI query pipeline (expansion, scoped vector legs, fusion and scoring)
  // resident behind the HTTP API. Serial execution protects the process-global store and
  // local-model disposer from overlapping requests; failed requests never poison the queue.
  // The queue also serialises the per-request session env below, so no two requests ever
  // observe each other's session id.
  let queryQueue: Promise<unknown> = Promise.resolve();
  const runQuery = async (
    query: string, collection: string | undefined, limit: number, sessionId: string | undefined,
    budget?: QueryBudget,
    outcome: QueryOutcome = {},
    arrivedAt?: number,
    rerank: boolean = true,
  ) => {
    // master-harness-vn4rz.123: validate the scope HERE. cmdQuery reports an unknown
    // collection through die() -> process.exit(1), which is right for the CLI and fatal for
    // a persistent server (one bad probe took the live endpoint down). Same check, same
    // message, but thrown as a request error the server answers 400 and survives.
    if (collection !== undefined) {
      refuseClosedScope(s.db, collection, undefined);
      const checked = computeCollectionScope(collection, undefined, collectionsList().map(c => c.name));
      if (checked && "error" in checked) throw new QueryRequestError(checked.error, 400);
    }
    // session_id: apply it for THIS request exactly as the CLI path sees it (the recall hook
    // sets CLAUDE_SESSION_ID on the subprocess). Higher-precedence ambient ids are masked so the
    // caller's session wins; every prior value is restored afterwards.
    // This is a WRITE of the env contract cmdQuery then reads through resolveEnvSessionId(),
    // so the var is named via SESSION_ID_ENV_VARS rather than a literal process.env read.
    const saved = new Map(SESSION_ID_ENV_VARS.map(k => [k, process.env[k]] as const));
    if (sessionId !== undefined) {
      for (const k of SESSION_ID_ENV_VARS) delete process.env[k];
      const hookSessionVar: (typeof SESSION_ID_ENV_VARS)[number] = "CLAUDE_SESSION_ID";
      process.env[hookSessionVar] = sessionId;
    }
    try {
      // Options first and `--` before the text: a prompt that starts with "-" is query text,
      // never a cmdQuery option.
      const args = ["-n", String(limit), "--json"];
      if (collection !== undefined) args.push("-c", collection);
      if (!rerank) args.push("--no-rerank");
      const hits = await cmdQuery([...args, "--", query], false, outcome, budget, arrivedAt);
      return outcome.degraded ? { degraded: true as const, degraded_reason: outcome.degraded, hits } : hits;
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const queryHandler = (query: string, collection: string | undefined, limit: number, sessionId?: string, arrivedAt?: number, rerank?: boolean) => {
    // Before the queue: a closed collection is refused even when the budget runs out waiting there.
    // cmdQuery checks again when the query runs.
    refuseClosedScope(s.db, collection, resolveSessionTopic(sessionId ?? resolveEnvSessionId(), process.env.CLAWMEM_SESSION_FOCUS));
    // vn4rz.134: the budget starts at arrival, before the queue wait below.
    const budget = QueryBudget.fromEnv(arrivedAt);
    if (!budget) {
      const run = queryQueue.then(() => runQuery(query, collection, limit, sessionId, undefined, {}, arrivedAt, rerank));
      queryQueue = run.then(() => undefined, () => undefined);
      return run;
    }
    type Budgeted = Awaited<ReturnType<typeof runQuery>>;
    const empty = (): Budgeted => ({ degraded: true as const, degraded_reason: QUERY_BUDGET_REASON, hits: [] });
    const outcome: QueryOutcome = {};
    const { result, tail } = submitWithBudget<Budgeted>({
      budget,
      graceMs: queryBudgetTestGraceMs(), // undefined outside tests: the constant grace
      queue: queryQueue,
      run: () => runQuery(query, collection, limit, sessionId, budget, outcome, arrivedAt, rerank),
      grace: async () => {
        // The pipeline ran but a stage that cannot be cut holds it. This is the request's one
        // timing row: the pipeline's own emit is a no-op once this timer has emitted.
        const timer = outcome.timer ?? new QueryTimer(queryTimingEnabled());
        timer.count(QUERY_BUDGET_REASON, 1);
        timer.count("query_budget_grace", 1);
        timer.emit();
        const hits = outcome.hits ?? [];
        console.error(`[clawmem] query degraded (${QUERY_BUDGET_REASON}): answered at budget ${budget.totalMs} ms + grace with ${hits.length} hit(s)`);
        // A failed vector leg stays the reply's reason when the budget also cuts the request.
        const reason = outcome.degraded === "vec_leg_failed" ? outcome.degraded : QUERY_BUDGET_REASON;
        return { degraded: true as const, degraded_reason: reason, hits };
      },
      unstarted: async () => {
        // Nothing ran for this request: say so in the timing row, so a stuck queue is countable.
        const timer = new QueryTimer(queryTimingEnabled());
        timer.count(QUERY_BUDGET_REASON, 1);
        timer.count("query_budget_unstarted", 1);
        timer.emit();
        console.error(`[clawmem] query degraded (${QUERY_BUDGET_REASON}): budget ${budget.totalMs} ms spent before the query started`);
        return empty();
      },
      empty,
    });
    queryQueue = tail;
    return result;
  };
  const server = startServer(s, port, host, queryHandler);
  noteServing(server.port); // the household's two servers may ask yoshiie while it is lent out
  // server.port, not the flag: `--port 0` binds an ephemeral port and this line names it.
  console.log(`ClawMem HTTP server listening on http://${host}:${server.port}`);
  console.log(`Token auth: ${process.env.CLAWMEM_API_TOKEN ? "enabled" : "disabled (set CLAWMEM_API_TOKEN)"}`);
  console.log(`Open routes: ${openRoutes ? [...openRoutes].join(", ") : "all"}`);
  console.log(`Press Ctrl+C to stop.`);
  // Keep alive
  await new Promise(() => {});
}

// In MCP stdio mode, stdout is reserved exclusively for JSON-RPC messages.
// Any accidental console.log/info/debug/warn output will corrupt the protocol stream.
function enableMcpStdioMode(): void {
  process.env.CLAWMEM_STDIO_MODE = "true";
  if (!process.env.NO_COLOR) process.env.NO_COLOR = "1";

  const err = console.error.bind(console);
  // Bun's console properties are writable; still guard in case of future changes.
  try { (console as any).log = err; } catch {}
  try { (console as any).info = err; } catch {}
  try { (console as any).debug = err; } catch {}
  try { (console as any).warn = err; } catch {}
}

// =============================================================================
// Setup Commands
// =============================================================================

async function cmdSetup(args: string[]) {
  const subCmd = args[0];
  switch (subCmd) {
    case "hooks": await cmdSetupHooks(args.slice(1)); break;
    case "mcp": await cmdSetupMcp(args.slice(1)); break;
    case "curator": await cmdSetupCurator(args.slice(1)); break;
    case "openclaw": await cmdSetupOpenClaw(args.slice(1)); break;
    default: die("Usage: clawmem setup <hooks|mcp|curator|openclaw> [--remove]");
  }
}

async function cmdSetupHooks(args: string[]) {
  const remove = args.includes("--remove");
  const settingsPath = pathResolve(process.env.HOME || "~", ".claude", "settings.json");

  // Find clawmem binary
  const binPath = findClawmemBinary();

  let settings: any = {};
  if (existsSync(settingsPath)) {
    settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
  }

  if (!settings.hooks) settings.hooks = {};

  if (remove) {
    // Remove clawmem hooks
    for (const event of ["UserPromptSubmit", "Stop", "SessionStart", "PreCompact"]) {
      if (settings.hooks[event]) {
        settings.hooks[event] = settings.hooks[event].filter((entry: any) =>
          !entry.hooks?.some((h: any) => h.command?.includes("clawmem"))
        );
        if (settings.hooks[event].length === 0) delete settings.hooks[event];
      }
    }
    console.log(`${c.green}Removed ClawMem hooks from ${settingsPath}${c.reset}`);
  } else {
    // Install clawmem hooks
    const hookConfig: Record<string, string[]> = {
      UserPromptSubmit: ["context-surfacing"],
      SessionStart: ["postcompact-inject", "curator-nudge"],
      PreCompact: ["precompact-extract"],
      Stop: ["decision-extractor", "handoff-generator", "feedback-loop"],
    };

    // Use Claude Code's native timeout property instead of shell `timeout` wrapper.
    // Shell `timeout` kills the process with SIGTERM (exit 124) which produces
    // "Stop hook error: Failed with non-blocking status code" in Claude Code.
    // Native timeout is handled gracefully by the hook runner.
    const timeouts: Record<string, number> = {
      UserPromptSubmit: 8,
      SessionStart: 5,
      PreCompact: 5,
      Stop: 30, // LLM-based extraction hooks need more time
    };

    for (const [event, hooks] of Object.entries(hookConfig)) {
      if (!settings.hooks[event]) settings.hooks[event] = [];

      // Remove existing clawmem entries first
      settings.hooks[event] = settings.hooks[event].filter((entry: any) =>
        !entry.hooks?.some((h: any) => h.command?.includes("clawmem"))
      );

      const timeout = timeouts[event] || 5;

      // Add new entries with native timeout property
      settings.hooks[event].push({
        matcher: "",
        hooks: hooks.map(name => ({
          type: "command",
          command: `${binPath} hook ${name}`,
          timeout,
        })),
      });
    }

    console.log(`${c.green}Installed ClawMem hooks to ${settingsPath}${c.reset}`);
    for (const [event, hooks] of Object.entries(hookConfig)) {
      console.log(`  ${event}: ${hooks.join(", ")}`);
    }
  }

  const { writeFileSync: wfs } = await import("fs");
  const dir = pathResolve(process.env.HOME || "~", ".claude");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  wfs(settingsPath, JSON.stringify(settings, null, 2) + "\n");
}

async function cmdSetupMcp(args: string[]) {
  const remove = args.includes("--remove");
  const claudeJsonPath = pathResolve(process.env.HOME || "~", ".claude.json");

  let config: any = {};
  if (existsSync(claudeJsonPath)) {
    config = JSON.parse(readFileSync(claudeJsonPath, "utf-8"));
  }

  if (!config.mcpServers) config.mcpServers = {};

  if (remove) {
    delete config.mcpServers.clawmem;
    console.log(`${c.green}Removed ClawMem MCP from ${claudeJsonPath}${c.reset}`);
  } else {
    const binPath = findClawmemBinary();
    config.mcpServers.clawmem = {
      command: binPath,
      args: ["mcp"],
    };
    console.log(`${c.green}Registered ClawMem MCP in ${claudeJsonPath}${c.reset}`);
    console.log(`  Command: ${binPath} mcp`);
  }

  const { writeFileSync: wfs } = await import("fs");
  wfs(claudeJsonPath, JSON.stringify(config, null, 2) + "\n");
}

async function cmdSetupCurator(args: string[]) {
  const remove = args.includes("--remove");
  const agentsDir = pathResolve(process.env.HOME || "~", ".claude", "agents");
  const targetPath = pathResolve(agentsDir, "clawmem-curator.md");
  const sourcePath = pathResolve(import.meta.dir, "..", "agents", "clawmem-curator.md");

  if (remove) {
    if (existsSync(targetPath)) {
      const { unlinkSync } = await import("fs");
      unlinkSync(targetPath);
      console.log(`${c.green}Removed curator agent from ${targetPath}${c.reset}`);
    } else {
      console.log(`${c.dim}Curator agent not installed at ${targetPath}${c.reset}`);
    }
    return;
  }

  if (!existsSync(sourcePath)) {
    die(`Curator agent definition not found at ${sourcePath}`);
  }

  if (!existsSync(agentsDir)) mkdirSync(agentsDir, { recursive: true });

  const { copyFileSync } = await import("fs");
  copyFileSync(sourcePath, targetPath);
  console.log(`${c.green}Installed curator agent to ${targetPath}${c.reset}`);
  console.log(`  Trigger: "curate memory", "run curator", or "memory maintenance"`);
}

function cmdPath() {
  console.log(getDefaultDbPath());
}

/**
 * Read a single OpenClaw config key via `openclaw config get <key>`. Returns
 * the trimmed string value, or undefined when the key is unset / the CLI is
 * unavailable / the key is missing. Callers should treat undefined as
 * "no opinion" rather than "definitely unset".
 */
function readOpenClawConfigValue(key: string): string | undefined {
  try {
    const r = Bun.spawnSync(["openclaw", "config", "get", key], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return undefined;
    const out = new TextDecoder().decode(r.stdout).trim();
    if (!out) return undefined;
    // `openclaw config get` may print JSON ("clawmem"\n) or raw (clawmem). Strip quotes.
    return out.replace(/^"(.*)"$/, "$1");
  } catch {
    return undefined;
  }
}

async function cmdSetupOpenClaw(args: string[]) {
  // §28.2 — short-circuit on --help / -h before any spawn or filesystem work.
  if (args.includes("--help") || args.includes("-h")) {
    printSetupOpenClawHelp();
    return;
  }

  const remove = args.includes("--remove");
  const linkMode = args.includes("--link");
  const pluginDir = pathResolve(import.meta.dir, "openclaw");

  // Resolve the extensions/clawmem path we would touch directly. Both Path 1
  // link-mode pre-cleanup and Path 3 direct-copy install need this. Path 1
  // copy-mode delegation does NOT use linkPath because OpenClaw's
  // `--force` install owns the destination resolution there.
  const extensionsDir = resolveExtensionsDirNoOpenClaw();
  const linkPath = pathResolve(extensionsDir, "clawmem");

  // Probe whether the openclaw CLI is on PATH. Used to choose between
  // delegation (Path 1) and direct-copy fallback (Path 3) for installs,
  // and between CLI uninstall and manual cleanup for --remove.
  const hasOpenClawCli = (() => {
    try {
      const r = Bun.spawnSync(["openclaw", "--version"], { stdout: "pipe", stderr: "pipe" });
      return r.exitCode === 0;
    } catch { return false; }
  })();

  if (remove) {
    // §28.1 H3 / R1 / R4: try-and-fall-back uninstall + constrained stale
    // cleanup. CLI uninstall is preferred (handles managed config + slot
    // resets); manual cleanup is the legacy fallback for unmanaged
    // direct-cpSync installs from older ClawMem versions. On CLI failure we
    // fall through AND emit a warning so the user knows config/install
    // records may need manual repair.
    let cliUninstallSucceeded = false;
    let cliUninstallFailed = false;
    if (hasOpenClawCli) {
      const r = Bun.spawnSync(
        ["openclaw", "plugins", "uninstall", "clawmem", "--force"],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (r.exitCode === 0) {
        cliUninstallSucceeded = true;
      } else {
        cliUninstallFailed = true;
        console.log(
          `${c.yellow}Warning: openclaw plugins uninstall clawmem failed (exit ${r.exitCode}).${c.reset}`,
        );
        console.log(
          `${c.yellow}  OpenClaw config and install records may still reference clawmem.${c.reset}`,
        );
        console.log(
          `${c.yellow}  Falling back to manual cleanup of the install directory.${c.reset}`,
        );
      }
    }

    // Constrained stale cleanup (R3 in BACKLOG §28.1): even if CLI uninstall
    // succeeded, an old unmanaged direct-copy directory at the same path
    // could still be present (managed-link + unmanaged-copy side-by-side).
    // Always check the exact extensions/clawmem path and remove if present.
    let removed = false;
    try {
      const { lstatSync, unlinkSync, rmSync } = await import("fs");
      const stat = lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        unlinkSync(linkPath);
        console.log(`${c.green}Removed plugin symlink at ${linkPath}${c.reset}`);
        removed = true;
      } else if (stat.isDirectory()) {
        rmSync(linkPath, { recursive: true });
        console.log(`${c.green}Removed plugin directory at ${linkPath}${c.reset}`);
        removed = true;
      }
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
      if (!cliUninstallSucceeded && !cliUninstallFailed) {
        // Truly nothing to do — no CLI, no directory.
        console.log(`${c.dim}Plugin not installed at ${linkPath}${c.reset}`);
      }
    }

    // Slot reset: only meaningful if the CLI is reachable. CLI uninstall
    // already clears the memory slot if it succeeded, but if uninstall
    // failed we still attempt slot reset because config slots can be
    // populated separately from install records.
    if (hasOpenClawCli) {
      const memSlot = readOpenClawConfigValue("plugins.slots.memory");
      if (memSlot === "clawmem") {
        Bun.spawnSync(["openclaw", "config", "unset", "plugins.slots.memory"], { stdout: "inherit", stderr: "inherit" });
        console.log(`${c.green}Cleared memory slot (was clawmem)${c.reset}`);
      }
      // Reset the legacy context-engine slot if any pre-§14.3-migration install
      // left it pointing at clawmem.
      const ceSlot = readOpenClawConfigValue("plugins.slots.contextEngine");
      if (ceSlot === "clawmem") {
        Bun.spawnSync(["openclaw", "config", "set", "plugins.slots.contextEngine", "legacy"], { stdout: "inherit", stderr: "inherit" });
        console.log(`${c.green}Reset context engine slot to legacy (was clawmem)${c.reset}`);
      }
    } else if (removed) {
      console.log(`${c.dim}openclaw CLI not found — manually clear: openclaw config unset plugins.slots.memory && openclaw config set plugins.slots.contextEngine legacy${c.reset}`);
    }
    return;
  }

  // Verify plugin source files exist (cheap defense-in-depth — surfaces
  // ClawMem packaging bugs immediately, before any spawn).
  if (!existsSync(pathResolve(pluginDir, "index.ts"))) {
    die(`OpenClaw plugin files not found at ${pluginDir}`);
  }
  if (!existsSync(pathResolve(pluginDir, "openclaw.plugin.json"))) {
    die(`Plugin manifest not found at ${pluginDir}/openclaw.plugin.json`);
  }
  if (!existsSync(pathResolve(pluginDir, "package.json"))) {
    die(`Plugin package.json not found at ${pluginDir}/package.json — required for OpenClaw v2026.4.11+ discovery`);
  }

  // §28.1 H1/H2: choose path. Path 1 = openclaw plugins install delegation;
  // Path 3 = direct-copy fallback honoring OPENCLAW_STATE_DIR.
  let delegated = false;
  if (hasOpenClawCli) {
    // Path 1: delegate to OpenClaw. Auto-enables, writes install records,
    // applies slot selection, refreshes registry.
    if (linkMode) {
      // §28.1 H2 link-mode: OpenClaw rejects --force with --link, so we do
      // manual stale cleanup before delegating to preserve idempotence.
      try {
        const { lstatSync, unlinkSync, rmSync } = await import("fs");
        const stat = lstatSync(linkPath);
        if (stat.isSymbolicLink()) {
          unlinkSync(linkPath);
          console.log(`${c.dim}Replaced stale symlink at ${linkPath}${c.reset}`);
        } else if (stat.isDirectory()) {
          rmSync(linkPath, { recursive: true });
          console.log(`${c.dim}Replaced existing directory at ${linkPath}${c.reset}`);
        }
      } catch (e: any) {
        if (e.code !== "ENOENT") throw e;
      }
      const r = Bun.spawnSync(
        ["openclaw", "plugins", "install", pluginDir, "-l"],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (r.exitCode !== 0) {
        die(`openclaw plugins install -l failed (exit ${r.exitCode}); aborting setup`);
      }
      // OpenClaw's `plugins install -l` records the source path in
      // plugins.load.paths and persists a path install record (not a
      // filesystem symlink). The v2026.4.11 symlink-discovery skip does
      // NOT apply to this mode — discovery uses the load-path entry.
      console.log(`${c.green}Linked local plugin path via openclaw plugins install -l (profile-aware, auto-enabled)${c.reset}`);
      console.log(`${c.dim}  Source recorded in plugins.load.paths — edits to ${pluginDir} take effect on next gateway restart.${c.reset}`);
    } else {
      // §28.1 H2 copy-mode: --force makes OpenClaw replace existing target,
      // preserving idempotence across reruns.
      const r = Bun.spawnSync(
        ["openclaw", "plugins", "install", pluginDir, "--force"],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (r.exitCode !== 0) {
        die(`openclaw plugins install --force failed (exit ${r.exitCode}); aborting setup`);
      }
      console.log(`${c.green}Installed plugin via openclaw plugins install --force (profile-aware, auto-enabled)${c.reset}`);
    }
    delegated = true;
  } else {
    // Path 3: direct-copy fallback. Honors OPENCLAW_STATE_DIR via the
    // resolveExtensionsDirNoOpenClaw helper. Profile awareness is limited
    // to env vars (no manifest validation, no security scan, no install
    // records) — surface that to the user.
    console.log(`${c.yellow}openclaw CLI not on PATH — using direct-copy install.${c.reset}`);
    console.log(`${c.yellow}  Profile awareness limited to OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH${c.reset}`);
    console.log(`${c.yellow}  env vars. Install OpenClaw to enable manifest validation, security${c.reset}`);
    console.log(`${c.yellow}  scans, and full plugin lifecycle management.${c.reset}`);

    // Create extensions directory.
    if (!existsSync(extensionsDir)) {
      mkdirSync(extensionsDir, { recursive: true });
    }

    // Remove any stale install (symlink or directory) before re-installing.
    // OpenClaw v2026.4.11+ discovery (discoverInDirectory in ids-*.js) uses
    // readdirSync({ withFileTypes: true }) where symlinks report
    // isDirectory() === false and get silently skipped, so copy mode is the
    // default. The --link flag keeps symlink behavior for older OpenClaw
    // versions or local development workflows where editing the live source
    // should take effect without re-running setup.
    try {
      const { lstatSync, unlinkSync, rmSync } = await import("fs");
      const stat = lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        unlinkSync(linkPath);
        console.log(`${c.dim}Replaced stale symlink at ${linkPath}${c.reset}`);
      } else if (stat.isDirectory()) {
        rmSync(linkPath, { recursive: true });
        console.log(`${c.dim}Replaced existing directory at ${linkPath}${c.reset}`);
      } else {
        die(`${linkPath} exists but is not a symlink or directory. Remove it manually and re-run setup.`);
      }
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }

    if (linkMode) {
      const { symlinkSync } = await import("fs");
      symlinkSync(pluginDir, linkPath);
      console.log(`${c.green}Installed plugin: ${linkPath} → ${pluginDir} (symlink)${c.reset}`);
      console.log(`${c.yellow}  Warning: symlink mode. OpenClaw v2026.4.11+ discovery skips${c.reset}`);
      console.log(`${c.yellow}  symlinks silently. Re-run without --link on current releases.${c.reset}`);
    } else {
      const { cpSync } = await import("fs");
      cpSync(pluginDir, linkPath, { recursive: true, dereference: true });
      console.log(`${c.green}Installed plugin: ${linkPath} (copied from ${pluginDir})${c.reset}`);
    }
  }

  // ----- §14.3 upgrade migration -----
  // ClawMem v0.10.0 changed `kind: "context-engine"` to `kind: "memory"`.
  // Existing installs with `plugins.slots.contextEngine = "clawmem"` will hit
  // a hard runtime error after upgrading because OpenClaw's
  // `resolveContextEngine()` throws on unknown engine ids. Detect and rewrite
  // the stale config to "legacy" so OpenClaw's built-in LegacyContextEngine
  // takes over compaction. Also detect any pre-existing `plugins.slots.memory`
  // assignment so we don't clobber a user's choice during upgrade.
  let migrationApplied = false;
  if (hasOpenClawCli) {
    const staleContextEngine = readOpenClawConfigValue("plugins.slots.contextEngine");
    if (staleContextEngine === "clawmem") {
      console.log();
      console.log(`${c.bold}${c.cyan}Upgrade migration detected:${c.reset}`);
      console.log(`  Found legacy ClawMem context-engine slot config from v0.9.x or earlier.`);
      console.log(`  Rewriting plugins.slots.contextEngine: clawmem → legacy`);
      console.log(`  ${c.dim}(ClawMem now registers as a memory plugin. OpenClaw's built-in${c.reset}`);
      console.log(`  ${c.dim} LegacyContextEngine will handle compaction unless you install a${c.reset}`);
      console.log(`  ${c.dim} third-party context-engine plugin like hermes-lcm.)${c.reset}`);
      const migrate = Bun.spawnSync(
        ["openclaw", "config", "set", "plugins.slots.contextEngine", "legacy"],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (migrate.exitCode === 0) {
        migrationApplied = true;
      } else {
        console.log(`${c.yellow}  Warning: failed to rewrite stale config — please run manually:${c.reset}`);
        console.log(`    ${c.cyan}openclaw config set plugins.slots.contextEngine legacy${c.reset}`);
      }
    }
  } else {
    console.log();
    console.log(`${c.dim}Upgrade migration skipped — openclaw CLI not on PATH. If upgrading${c.reset}`);
    console.log(`${c.dim}from v0.9.x or earlier, manually run:${c.reset}`);
    console.log(`  ${c.cyan}openclaw config set plugins.slots.contextEngine legacy${c.reset}`);
  }

  // Version warning
  console.log();
  console.log(`${c.bold}Note:${c.reset} OpenClaw v2026.4.10+ recommended — earlier versions`);
  console.log(`have a bug where plugins.slots.contextEngine is silently dropped`);
  console.log(`during config normalization (openclaw/openclaw#64192).`);

  // §28.1 H1: dual next-steps output. Path 1 (delegated) auto-enables via
  // persistPluginInstall, so the legacy "Step 1: enable" instruction is
  // redundant and would mislead users. Path 3 (direct copy) writes only
  // the plugin files; the user must still run `openclaw plugins enable`
  // themselves, so the original 4-step output is preserved verbatim.
  console.log();
  console.log(`${c.bold}Next steps:${c.reset}`);
  console.log();
  if (delegated) {
    // Path 1 — plugin already enabled and registered by openclaw plugins install.
    console.log(`  1. Restart the gateway to apply:`);
    console.log(`     ${c.cyan}openclaw gateway restart${c.reset}`);
    console.log();
    console.log(`  2. Configure GPU endpoints (if not using defaults):`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuEmbed http://YOUR_GPU:8088${c.reset}`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuLlm http://YOUR_GPU:8089${c.reset}`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuLlmModel qwen3${c.reset}`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuRerank http://YOUR_GPU:8090${c.reset}`);
    console.log();
    console.log(`  3. Start the REST API (for agent tools):`);
    console.log(`     ${c.cyan}clawmem serve &${c.reset}`);
  } else {
    // Path 3 — direct-copy install. User still needs to enable + restart.
    console.log(`  1. Enable ClawMem as the active memory plugin:`);
    console.log(`     ${c.cyan}openclaw plugins enable clawmem${c.reset}`);
    console.log(`     ${c.dim}(Switches plugins.slots.memory to clawmem and disables memory-core if active.)${c.reset}`);
    console.log();
    console.log(`  2. Restart the gateway to apply:`);
    console.log(`     ${c.cyan}openclaw gateway restart${c.reset}`);
    console.log();
    console.log(`  3. Configure GPU endpoints (if not using defaults):`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuEmbed http://YOUR_GPU:8088${c.reset}`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuLlm http://YOUR_GPU:8089${c.reset}`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuLlmModel qwen3${c.reset}`);
    console.log(`     ${c.cyan}openclaw config set plugins.entries.clawmem.config.gpuRerank http://YOUR_GPU:8090${c.reset}`);
    console.log();
    console.log(`  4. Start the REST API (for agent tools):`);
    console.log(`     ${c.cyan}clawmem serve &${c.reset}`);
  }
  console.log();
  console.log(`${c.bold}Important: keep dreaming disabled${c.reset}`);
  console.log(`  ClawMem runs its own consolidation workers (CLAWMEM_ENABLE_CONSOLIDATION`);
  console.log(`  light lane and CLAWMEM_HEAVY_LANE heavy lane). Keep ${c.cyan}dreaming.enabled = false${c.reset}`);
  console.log(`  in OpenClaw's memory config to avoid auto-loading the bundled memory-core`);
  console.log(`  dreaming engine alongside ClawMem (#65411 coexistence rule).`);
  console.log();
  console.log(`${c.bold}Compaction:${c.reset} OpenClaw's built-in LegacyContextEngine handles compaction`);
  console.log(`by default. Install a third-party context-engine plugin (hermes-lcm, etc.)`);
  console.log(`if you want a different compaction strategy. ClawMem injects pre-emptive`);
  console.log(`precompact state via ${c.cyan}before_prompt_build${c.reset} when token usage approaches the`);
  console.log(`compaction threshold.`);
  console.log();
  console.log(`${c.dim}ClawMem will work alongside Claude Code hooks — both modes share the same vault.${c.reset}`);

  if (migrationApplied) {
    console.log();
    console.log(`${c.green}✓ Upgrade migration applied — restart OpenClaw to pick up the new plugin kind.${c.reset}`);
  }
}

function findClawmemBinary(): string {
  // Check common locations
  const candidates = [
    pathResolve(import.meta.dir, "..", "bin", "clawmem"),
    pathResolve(process.env.HOME || "~", ".local", "bin", "clawmem"),
    "/usr/local/bin/clawmem",
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "clawmem"; // Assume in PATH
}

// =============================================================================
// Watch (File Watcher Daemon)
// =============================================================================

async function cmdWatch() {
  const { indexCollection } = await import("./indexer.ts");
  const { startVectorDaemon } = await import("./vector-daemon.ts");
  const { startConsolidationWorker, stopConsolidationWorker } = await import("./consolidation.ts");
  const { parseHeavyLaneConfigFromEnv, startHeavyMaintenanceWorker } = await import("./maintenance.ts");
  const { startWatcher } = await import("./watcher.ts");
  const collections = collectionsList()
    .sort((a, b) => b.path.length - a.path.length); // Most specific path first for prefix matching

  if (collections.length === 0) {
    die("No collections configured. Add one first: clawmem collection add <path> --name <name>");
  }

  const dirs = collections.map(col => col.path);
  const s = getStore();

  // v0.8.2 Codex Turn 1 fix: register signal handlers BEFORE any async
  // startup work or worker startup. Resources are declared as null and
  // assigned once their respective creators run; the shutdown closure
  // captures the variable references so updates after registration are
  // visible. Without this ordering, a SIGTERM arriving during the brief
  // window between the worker startup banner and the handler registration
  // would terminate the watcher via the default signal action (exit 143)
  // instead of running the async drain → release → close sequence.
  let stopHeavyLane: (() => Promise<void>) | null = null;
  let watcherHandle: { close: () => void } | null = null;
  let checkpointTimerHandle: Timer | null = null;
  let prewarmTimerHandle: ReturnType<typeof setInterval> | null = null;
  let vectorDaemonHandle: VectorDaemonHandle | null = null;

  // Graceful shutdown — stop workers, close watchers, then exit. SIGTERM
  // handling is critical for systemd `systemctl --user stop` to shut down
  // cleanly instead of being killed by the unit timeout. Both worker stops
  // are awaited so any mid-tick worker drains and releases its lease via
  // its own withWorkerLease finally block before we close the store.
  const shutdown = async (signal: string) => {
    console.log(`\n${c.dim}[watch] Received ${signal}, shutting down...${c.reset}`);
    // Clear the periodic prewarm FIRST — before the awaited worker drains below. The timer is
    // unref'd but still fires while the loop is alive; a tick landing mid-drain would run the
    // synchronous ~1.5 GB scan and delay shutdown. Clearing it here is the only guard against that.
    if (prewarmTimerHandle) {
      clearInterval(prewarmTimerHandle);
      prewarmTimerHandle = null;
    }
    // Stop the vector daemon early — before the awaited worker drain below — so no new socket-driven
    // scan starts mid-shutdown. close() stops the listener and unlinks the socket file.
    if (vectorDaemonHandle) {
      vectorDaemonHandle.close();
      vectorDaemonHandle = null;
    }
    if (stopHeavyLane) {
      await stopHeavyLane();
      stopHeavyLane = null;
    }
    await stopConsolidationWorker();
    if (checkpointTimerHandle) {
      clearInterval(checkpointTimerHandle);
      checkpointTimerHandle = null;
    }
    if (watcherHandle) {
      watcherHandle.close();
      watcherHandle = null;
    }
    closeStore();
    process.exit(0);
  };
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });

  console.log(`${c.bold}Watching ${dirs.length} collection(s) for changes...${c.reset}`);
  for (const col of collections) {
    console.log(`  ${c.dim}${col.name}: ${col.path}${c.reset}`);
  }
  console.log(`${c.dim}Press Ctrl+C to stop.${c.reset}`);

  // v0.8.2: Light + heavy maintenance lane workers (opt-in via env vars).
  // Hosting them in `cmdWatch` makes the long-lived watcher service the
  // canonical host for both lanes — `clawmem-watcher.service` runs 24/7
  // under systemd, so the heavy lane's quiet-window logic actually sees a
  // live worker at the configured hours regardless of whether any Claude
  // Code session is open. `cmdMcp` (stdio MCP) keeps the same env-var
  // gates as a fallback host, but warns when CLAWMEM_HEAVY_LANE=true
  // since per-session MCPs are short-lived. Both hosts share the same
  // DB-backed `worker_leases` exclusivity (heavy lane v0.8.0, light lane
  // v0.8.2), so running both at once is safe.
  if (Bun.env.CLAWMEM_ENABLE_CONSOLIDATION === "true") {
    const llm = getDefaultLlamaCpp();
    const intervalMs = parseInt(Bun.env.CLAWMEM_CONSOLIDATION_INTERVAL || "300000", 10);
    console.log(`${c.dim}[watch] Starting consolidation worker (light lane, interval=${intervalMs}ms)${c.reset}`);
    startConsolidationWorker(s, llm, intervalMs);
  }
  if (Bun.env.CLAWMEM_HEAVY_LANE === "true") {
    const llm = getDefaultLlamaCpp();
    const cfg = parseHeavyLaneConfigFromEnv();
    console.log(`${c.dim}[watch] Starting heavy maintenance lane worker${c.reset}`);
    stopHeavyLane = startHeavyMaintenanceWorker(s, llm, cfg);
  }

  // Prewarm the sqlite-vec chunks into OS page cache ONCE, in the single long-lived watcher
  // process only (never in the per-session MCP processes — N concurrent cold scans would be an
  // I/O storm). The context-surfacing UserPromptSubmit hook runs a SYNCHRONOUS sqlite-vec MATCH
  // that cannot be time-bounded in-thread (bun:sqlite exposes no interrupt); a cold ~1.5 GB scan
  // can blow the hook's 8-15s budget. A single warm scan here keeps the hook-path scan sub-second.
  // Deferred + best-effort so it never delays watcher startup and never throws.
  setTimeout(() => {
    try {
      // prewarmVectors is embed-independent and returns true ONLY when a scan actually ran,
      // so we never log a false-positive "prewarmed" (embed down at boot / no vectors yet).
      if (prewarmVectors(s.db)) console.log(`${c.dim}[watch] vector cache prewarmed${c.reset}`);
    } catch { /* best-effort: unexpected SQL error */ }
  }, 0);

  // B5 Option C: keep the vector payload warm against OS page-cache eviction BETWEEN hook calls.
  // The one-shot prewarm above warms once; on a long-running host under memory pressure the kernel
  // can evict the payload and let a cold synchronous MATCH creep back into the context-surfacing
  // hook path. Re-touching the pages on an interval biases the kernel LRU toward keeping them
  // resident (a PROBABILITY reduction, not a hard cap — the hard cap is the deferred BACKLOG
  // Source 46 daemon). Cleared FIRST in shutdown(); the handle is unref'd so it never keeps the
  // process alive by itself. resolvePrewarmIntervalMs enforces a strict parse + 60s floor so a
  // stray tiny value (e.g. "1", or "1e3" which parseInt would read as 1) cannot schedule a
  // near-continuous scan loop. Set CLAWMEM_PREWARM_INTERVAL_MS=0 to disable. Default 10 min.
  const prewarmIntervalMs = resolvePrewarmIntervalMs(Bun.env.CLAWMEM_PREWARM_INTERVAL_MS);
  prewarmTimerHandle = startPeriodicPrewarm(s.db, prewarmIntervalMs);
  if (prewarmTimerHandle) {
    console.log(`${c.dim}[watch] periodic vector prewarm every ${Math.round(prewarmIntervalMs / 1000)}s${c.reset}`);
  }

  // BACKLOG Source 46: vector-query daemon — HARD cap on the cold synchronous MATCH. Runs Step 1 off
  // the hook's event loop on this long-lived watcher; the hook connects only when the socket exists,
  // so it is a pure optimization layer (null on bind failure → the hook keeps its in-process fallback).
  vectorDaemonHandle = await startVectorDaemon(s, (msg) => console.log(`${c.dim}${msg}${c.reset}`));

  watcherHandle = startWatcher(dirs, {
    debounceMs: 2000,
    onChanged: async (fullPath, event) => {
      // Find which collection this belongs to
      const col = collections.find(c => fullPath.startsWith(c.path));
      if (!col) return;

      // Beads: trigger sync on any change within .beads/ directory
      // Dolt backend writes to .beads/dolt/ — watch for any file change there
      if (fullPath.includes(".beads/")) {
        const projectDir = detectBeadsProject(fullPath.replace(/\/\.beads\/.*$/, ""));
        if (projectDir) {
          const relativePath = fullPath.slice(col.path.length + 1);
          console.log(`${c.dim}[${event}]${c.reset} ${col.name}/${shownPath(s.db, col.name, relativePath)}`);
          const result = await s.syncBeadsIssues(projectDir);
          console.log(`  beads: +${result.created} ~${result.synced}`);
        }
        return;
      }

      // Quick pattern check: skip files that can't match the collection pattern
      // before touching the DB. This prevents broad path collections (e.g. ~/Projects)
      // with narrow patterns (e.g. single filename) from triggering DB access on
      // every .md change under the tree.
      const relativePath = fullPath.slice(col.path.length + 1);
      if (col.pattern && col.pattern !== "**/*.md") {
        const patterns = col.pattern.includes("{")
          ? col.pattern.replace(/^\{|\}$/g, "").split(",")
          : [col.pattern];
        const couldMatch = patterns.some(p => {
          // Simple glob check: if pattern has no wildcards, it's a filename match
          if (!p.includes("*") && !p.includes("?")) return relativePath === p || relativePath.endsWith("/" + p);
          // If pattern starts with **/, any relative path could match
          if (p.startsWith("**/")) return true;
          // If pattern has a directory prefix, check it
          const patternDir = p.substring(0, p.lastIndexOf("/") + 1);
          if (patternDir) return relativePath.startsWith(patternDir);
          return true; // Fallback: let indexCollection handle it
        });
        if (!couldMatch) return;
      }

      console.log(`${c.dim}[${event}]${c.reset} ${col.name}/${shownPath(s.db, col.name, relativePath)}`);

      // Re-index just this collection
      const stats = await indexCollection(s, col.name, col.path, col.pattern, { ...collectionIndexOptions(col) });
      if (stats.added > 0 || stats.updated > 0 || stats.removed > 0) {
        console.log(`  +${stats.added} ~${stats.updated} -${stats.removed}`);
      }
    },
    onError: (err) => {
      console.error(`${c.red}Watch error: ${err.message}${c.reset}`);
    },
  });

  // Periodic WAL checkpoint: the watcher holds a long-lived DB connection which
  // prevents SQLite auto-checkpoint from shrinking the WAL file. Without this,
  // the WAL grows unbounded (observed 77MB+), slowing every concurrent DB access
  // (hooks, MCP) and eventually causing UserPromptSubmit hook timeouts.
  const WAL_CHECKPOINT_INTERVAL = 5 * 60 * 1000; // 5 minutes
  checkpointTimerHandle = setInterval(() => {
    try {
      s.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch {
      // Checkpoint failed (busy) — will retry next interval
    }
  }, WAL_CHECKPOINT_INTERVAL);

  // Block forever — shutdown is driven by signal handlers registered above.
  await new Promise(() => {});
}

// =============================================================================
// Reindex
// =============================================================================

/**
 * Truthful one-liner for a profile rebuild outcome (§55.6 D9).
 *
 * A FORGOTTEN profile deliberately gets no "restore it first" advice: `lifecycle_restore` only
 * reverses archival, so pointing a user at it would prescribe a capability that does not exist.
 */
function profileOutcomeMessage(outcome: ProfileUpdateOutcome, auto: boolean): string {
  switch (outcome) {
    case "rebuilt":
      return auto ? "Profile auto-rebuilt (stale)" : "Profile rebuilt";
    case "held-archive":
      return "Profile not rebuilt — it is archived. Restore it (lifecycle_restore), then rebuild.";
    case "held-forget":
      return "Profile not rebuilt — it was forgotten, and ClawMem will not rebuild over a forgotten document. There is no supported restore for a forgotten document yet.";
    case "failed":
      return "Profile not rebuilt — the write failed.";
  }
}

async function cmdReindex(args: string[]) {
  const { indexCollection } = await import("./indexer.ts");
  const force = args.includes("--force") || args.includes("-f");
  const enrich = args.includes("--enrich");
  const collections = collectionsList();

  if (collections.length === 0) {
    die("No collections configured.");
  }

  const s = getStore();

  if (force) {
    // §55.6 D7: `--force` re-parses and rewrites every file (see the `force` option threaded
    // into indexCollection below). It NO LONGER blanket-deactivates the vault first — that
    // `UPDATE documents SET active = 0` hit every collection, including `_clawmem`, whose
    // database-created rows have no filesystem source and so were never reconstructed. It set
    // no `archived_at`, so `lifecycle_restore` could not see them either.
    console.log(`${c.yellow}Force reindex: re-reading every file (content-hash check bypassed)${c.reset}`);
  }

  if (enrich) {
    console.log(`${c.cyan}Full enrichment: entity extraction + links + evolution for all documents${c.reset}`);
  }

  for (const col of collections) {
    console.log(`Indexing ${c.bold}${col.name}${c.reset} (${col.path})...`);
    const stats = await indexCollection(s, col.name, col.path, col.pattern, { forceEnrich: enrich, force, ...collectionIndexOptions(col) });
    console.log(`  +${stats.added} added, ~${stats.updated} updated, =${stats.unchanged} unchanged, -${stats.removed} removed`);
    await printFrontmatterVocab(stats);
  }
}

/**
 * `clawmem vec-compact [--dry-run] [--json] [-c <collection>]...` (master-harness-vn4rz.110):
 * rewrite vectors_vec in collection-clustered order so a collection-scoped search reads
 * ~ceil(n/chunk_size) chunks instead of a scattered subset of the whole table. Logic lives in
 * vec-compact.ts. --dry-run opens the index READ-ONLY (query_only) and writes nothing; the real
 * run is one BEGIN IMMEDIATE transaction and rolls back on any error.
 */
async function cmdVecCompact(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      collection: { type: "string", short: "c", multiple: true },
    },
    allowPositionals: false,
  });
  const { compactVectors, formatVecCompactReport, VecCompactRefusal } = await import("./vec-compact.ts");
  const dryRun = !!values["dry-run"];
  const s = dryRun ? createStore(undefined, { readonly: true }) : createStore(undefined, { busyTimeout: 15000 });
  try {
    const report = compactVectors(s.db, { dryRun, collections: values.collection ?? [] });
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatVecCompactReport(report));
  } catch (err) {
    if (err instanceof VecCompactRefusal) {
      console.error(`${c.red}vec-compact refused: ${err.message}${c.reset}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  } finally {
    s.close();
  }
}

/**
 * `clawmem backfill-meta [--apply] [-c <collection>] [--limit N]` (master-harness-65amk):
 * populate documents.description/keywords for rows indexed before those columns existed
 * and invalidate the affected hashes' vectors so the next `clawmem embed` re-embeds them.
 * Logic lives in backfill-meta.ts (importing THIS module runs the CLI). The dry run opens
 * the index READ-ONLY (query_only, no schema migration), so it cannot write.
 */
async function cmdBackfillMeta(args: string[]) {
  const usage = "Usage: clawmem backfill-meta [--apply] [-c/--collection <name>] [--limit N]";
  const { values } = parseArgs({
    args,
    options: {
      apply: { type: "boolean", default: false },
      collection: { type: "string", short: "c" },
      limit: { type: "string" },
    },
    allowPositionals: false,
  });
  let limit: number | undefined;
  if (values.limit !== undefined) {
    const n = Number(values.limit);
    if (!Number.isInteger(n) || n <= 0) die(`--limit must be a positive integer (got "${values.limit}"). ${usage}`);
    limit = n;
  }
  const collections = collectionsList();
  if (values.collection && !collections.some(col => col.name === values.collection)) {
    die(`Unknown collection: ${values.collection}. ${usage}`);
  }
  const { runBackfillMeta, formatBackfillMetaSummary } = await import("./backfill-meta.ts");
  const apply = !!values.apply;
  const s = apply ? getStore() : createStore(undefined, { readonly: true });
  try {
    const outcome = runBackfillMeta(s, { apply, collection: values.collection, limit, collections });
    const k = outcome.counts;
    const scope = `${values.collection ? `collection '${values.collection}'` : "all collections"}${limit ? `, limit ${limit}` : ""}`;
    console.log(`${c.bold}Backfill description/keywords${c.reset} (${scope}${apply ? "" : ", DRY RUN"}):`);
    console.log(`  ${k.scanned} scanned — ${c.green}${k.would_update_description} description${c.reset}, ${c.green}${k.would_update_keywords} keywords${c.reset} to write on ${k.rows_to_update} row(s); ${k.hashes_to_invalidate} hash(es) / ${k.vectors_to_delete} vector(s) to invalidate for re-embed`);
    console.log(`  ${c.dim}skipped: ${k.missing_source} missing source, ${k.unconfigured_collection} unconfigured collection, ${k.read_error} read error, ${k.parse_failed} frontmatter parse failure, ${k.source_changed} source changed since index, ${k.skipped_api} DB-born (no source file), ${k.noncanonical_only_hashes} shared hash(es) with only a non-canonical alias changed${c.reset}`);
    if (outcome.refused) {
      console.error(`${c.red}--apply refused: ${outcome.refused}${c.reset}`);
    } else if (outcome.applied) {
      const a = outcome.applied;
      console.log(`  ${c.green}✓${c.reset} ${a.applied} row(s) written, ${a.invalidated_hashes} hash(es) invalidated (${a.deleted_vectors} vector(s) deleted) — run ${c.cyan}clawmem embed${c.reset} to re-embed them`);
      if (a.raced > 0) console.log(`  ${c.yellow}⚠${c.reset} ${a.raced} row(s) changed concurrently and were skipped — re-run to reconcile`);
    } else if (k.rows_to_update > 0) {
      console.log(`  Run again with ${c.cyan}--apply${c.reset} to write.`);
    }
    console.log(formatBackfillMetaSummary(outcome));
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
  } finally {
    if (!apply) s.close();
  }
}

/**
 * master-harness-wzwh8: per-collection count of parsed frontmatter blocks that
 * declared no title / content_type. Covers only the files this pass PARSED —
 * unchanged files skip parsing — so `reindex --force` gives the full count.
 */
async function printFrontmatterVocab(stats: IndexStats): Promise<void> {
  const { formatFrontmatterVocab } = await import("./indexer.ts");
  const line = stats.frontmatterVocab ? formatFrontmatterVocab(stats.frontmatterVocab) : null;
  if (line) console.log(`  ${c.yellow}${line}${c.reset} [new/changed files only]`);
}

// =============================================================================
// Backup (master-harness-t5i0)
// =============================================================================

/**
 * Snapshot the live index to a timestamped file via VACUUM INTO, then prune
 * old backups down to --keep (default 7). There was previously no backup
 * mechanism for the ClawMem SQLite index at all — see master-harness-t5i0.
 */
async function cmdBackup(args: string[]) {
  const { createBackup } = await import("./backup.ts");
  const { values } = parseArgs({
    args,
    options: {
      dest: { type: "string" },
      keep: { type: "string" },
    },
    allowPositionals: false,
  });

  const keep = values.keep !== undefined ? parseInt(values.keep, 10) : undefined;
  if (values.keep !== undefined && (!Number.isInteger(keep) || (keep as number) < 1)) {
    die(`--keep must be a positive integer (got "${values.keep}")`);
  }

  const store = getStore();
  const result = createBackup(store.db, {
    destDir: values.dest,
    retentionCount: keep,
  });

  console.log(`${c.green}Backed up${c.reset} ${store.dbPath} -> ${result.path} (${(result.sizeBytes / 1024 / 1024).toFixed(1)} MB)`);
  if (result.prunedFiles.length > 0) {
    console.log(`${c.dim}Pruned ${result.prunedFiles.length} old backup(s) beyond retention${c.reset}`);
  }
}

// =============================================================================
// Doctor (Health Check)
// =============================================================================

/**
 * `clawmem doctor --clear-taint [--sample N]` (master-harness-vn4rz.59): clear
 * embed_geometry_taint only on evidence — embed lease held, canary pass incl. drift vs
 * baseline, sampled vectors reach N with no definitive failure. See src/taint-clear.ts.
 */
async function cmdDoctorClearTaint(sampleArg: string | undefined) {
  const { clearGeometryTaint, DEFAULT_CLEAR_TAINT_SAMPLE, TAINT_CLEARED_FLAG } = await import("./taint-clear.ts");
  const sample = sampleArg === undefined ? DEFAULT_CLEAR_TAINT_SAMPLE : Number(sampleArg);
  if (!Number.isInteger(sample) || sample < 1) {
    console.error(`${c.red}--sample must be a positive integer (got ${JSON.stringify(sampleArg)})${c.reset}`);
    process.exitCode = 1;
    return;
  }
  const s = getStore();
  s.db.exec(`PRAGMA busy_timeout = 10000`);
  const llm = getDefaultLlamaCpp();
  const outcome = await clearGeometryTaint(s, (t: string) => llm.embed(t), { sample });
  if (outcome.status === "refused") {
    console.error(`${c.red}✗ ${outcome.message}${c.reset}`);
    for (const d of outcome.details) console.error(`   ${c.dim}${d}${c.reset}`);
  } else {
    console.log(`${c.green}✓${c.reset} ${outcome.message}`);
    if (outcome.status === "cleared") console.log(`   ${c.dim}Audit record written to vault flag ${TAINT_CLEARED_FLAG}.${c.reset}`);
  }
  process.exitCode = outcome.exitCode;
}

async function cmdDoctor(args: string[] = []) {
  const { describeLastTaintClear, TAINT_CLEARED_FLAG } = await import("./taint-clear.ts");
  const { runCanaryBattery, runSampledVectorValidation } = await import("./canary.ts");
  const { resolveJudge, buildContradictionPrompt, extractJudgeJson, JUDGE_VERDICT_SCHEMA } = await import("./judge.ts");
  const { evaluateMergeContradiction, isActionableContradiction, resolveContradictionPolicy } = await import("./merge-guards.ts");
  const { unwrapContradictionArray, admitContradictionEntries } = await import("./hooks/decision-extractor.ts");
  const { judgeAuditCounts } = await import("./judge-audit.ts");
  const { values } = parseArgs({
    args,
    options: {
      "clear-taint": { type: "boolean", default: false },
      sample: { type: "string" },
    },
    allowPositionals: false,
  });
  if (values["clear-taint"]) {
    await cmdDoctorClearTaint(values.sample);
    return;
  }
  if (values.sample !== undefined) {
    console.error(`${c.red}--sample is only valid with --clear-taint${c.reset}`);
    process.exitCode = 1;
    return;
  }
  console.log(`${c.bold}ClawMem Doctor${c.reset}\n`);
  let issues = 0;

  // 1. Database
  try {
    const s = getStore();
    const docCount = (s.db.prepare("SELECT COUNT(*) as n FROM documents WHERE active = 1").get() as any).n;
    console.log(`${c.green}✓${c.reset} Database: ${s.dbPath} (${docCount} documents)`);
  } catch (err) {
    console.log(`${c.red}✗${c.reset} Database: ${err}`);
    issues++;
  }

  // 2. Collections
  try {
    const collections = collectionsList();
    if (collections.length === 0) {
      console.log(`${c.yellow}!${c.reset} No collections configured`);
      issues++;
    } else {
      for (const col of collections) {
        if (existsSync(col.path)) {
          console.log(`${c.green}✓${c.reset} Collection "${col.name}": ${col.path}`);
        } else {
          console.log(`${c.red}✗${c.reset} Collection "${col.name}": ${col.path} (directory not found)`);
          issues++;
        }
      }
    }
  } catch (err) {
    console.log(`${c.red}✗${c.reset} Collections config: ${err}`);
    issues++;
  }

  // 3. Embeddings
  try {
    const s = getStore();
    const needsEmbed = s.getHashesNeedingEmbedding();
    const hasVectors = !!s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'").get();
    // ALWAYS run the consistency check — the WORST desync (content_vectors rows but
    // vectors_vec entirely absent) lives in the no-table case, so it must not be
    // skipped. set-diff, NOT counts (one missing + one orphan cancel in a count check).
    // Pending docs are reported separately — they are in neither table, not a desync.
    const vc = s.getVectorConsistency();
    if (!hasVectors && vc.cvCount === 0) {
      console.log(`${c.yellow}!${c.reset} Vector index: not created yet (run 'clawmem embed')`);
    } else if (!hasVectors) {
      console.log(`${c.red}✗${c.reset} Vector index: vectors_vec is MISSING but ${vc.cvCount} content_vectors row(s) exist — full desync. Run 'clawmem embed --force' to rebuild.`);
      issues++;
    } else {
      console.log(`${c.green}✓${c.reset} Vector index: exists (${needsEmbed} need embedding)`);
      if (vc.cvMissingVv > 0 || vc.vvOrphan > 0) {
        console.log(`${c.red}✗${c.reset} Vector consistency: ${vc.cvMissingVv} metadata row(s) missing a vector, ${vc.vvOrphan} orphan vector(s) (content_vectors=${vc.cvCount}, vectors_vec=${vc.vvCount}). Run 'clawmem embed --force' to rebuild.`);
        issues++;
      } else {
        console.log(`${c.green}✓${c.reset} Vector consistency: ${vc.vvCount} vectors match ${vc.cvCount} metadata rows (${vc.pending} pending)`);
      }
    }
    // Mixed embedding models = a heterogeneous vector space (cosine across different
    // models is meaningless) even when keys/dimensions are consistent. Flag it.
    const vecModels = s.getVecModels();
    if (vecModels.length > 1) {
      console.log(`${c.red}✗${c.reset} Embedding models: vault has MIXED models (${vecModels.join(", ")}) — heterogeneous vector space. Run 'clawmem embed --force' to rebuild with one model.`);
      issues++;
    }
  } catch (err) {
    console.log(`${c.yellow}!${c.reset} Vector index: could not check (${(err as Error).message})`);
  }

  // 4. Content types
  try {
    const s = getStore();
    const types = s.db.prepare(
      "SELECT content_type, COUNT(*) as n FROM documents WHERE active = 1 GROUP BY content_type"
    ).all() as { content_type: string; n: number }[];
    const typeStr = types.map(t => `${t.content_type}:${t.n}`).join(", ");
    console.log(`${c.green}✓${c.reset} Content types: ${typeStr || "none"}`);
  } catch {
    // Skip
  }

  // 5. Hooks installed
  try {
    const settingsPath = pathResolve(process.env.HOME || "~", ".claude", "settings.json");
    if (existsSync(settingsPath)) {
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const hasHooks = Object.values(settings.hooks || {}).some((arr: any) =>
        Array.isArray(arr) && arr.some((entry: any) =>
          entry.hooks?.some((h: any) => h.command?.includes("clawmem"))
        )
      );
      if (hasHooks) {
        console.log(`${c.green}✓${c.reset} Claude Code hooks: installed`);
      } else {
        console.log(`${c.yellow}!${c.reset} Claude Code hooks: not installed (run 'clawmem setup hooks')`);
      }
    } else {
      console.log(`${c.yellow}!${c.reset} Claude Code hooks: settings.json not found`);
    }
  } catch {
    console.log(`${c.yellow}!${c.reset} Claude Code hooks: could not check`);
  }

  // 6. MCP registered
  try {
    const claudeJsonPath = pathResolve(process.env.HOME || "~", ".claude.json");
    if (existsSync(claudeJsonPath)) {
      const config = JSON.parse(readFileSync(claudeJsonPath, "utf-8"));
      if (config.mcpServers?.clawmem) {
        console.log(`${c.green}✓${c.reset} MCP server: registered in ~/.claude.json`);
      } else {
        console.log(`${c.yellow}!${c.reset} MCP server: not registered (run 'clawmem setup mcp')`);
      }
    }
  } catch {
    console.log(`${c.yellow}!${c.reset} MCP server: could not check`);
  }

  // 7. Sessions
  try {
    const s = getStore();
    const sessions = s.getRecentSessions(1);
    if (sessions.length > 0) {
      console.log(`${c.green}✓${c.reset} Sessions: last session ${sessions[0]!.startedAt}`);
    } else {
      console.log(`${c.dim}-${c.reset} Sessions: none tracked yet`);
    }
  } catch {
    // Skip
  }

  // 8. OpenClaw plugin slot config (§14.3 upgrade migration check)
  try {
    const stale = readOpenClawConfigValue("plugins.slots.contextEngine");
    if (stale === "clawmem") {
      console.log(
        `${c.red}✗${c.reset} OpenClaw config: stale ${c.cyan}plugins.slots.contextEngine = "clawmem"${c.reset}`,
      );
      console.log(
        `   ${c.dim}ClawMem v0.10.0 is now a memory plugin. Run ${c.cyan}clawmem setup openclaw${c.dim} to migrate,${c.reset}`,
      );
      console.log(
        `   ${c.dim}or manually: ${c.cyan}openclaw config set plugins.slots.contextEngine legacy${c.reset}`,
      );
      issues++;
    } else if (stale && stale !== "legacy") {
      console.log(
        `${c.green}✓${c.reset} OpenClaw context-engine slot: ${c.cyan}${stale}${c.reset} (third-party LCM)`,
      );
    }
    const memSlot = readOpenClawConfigValue("plugins.slots.memory");
    if (memSlot === "clawmem") {
      console.log(`${c.green}✓${c.reset} OpenClaw memory slot: ${c.cyan}clawmem${c.reset}`);
    } else if (memSlot) {
      console.log(
        `${c.dim}-${c.reset} OpenClaw memory slot: ${c.cyan}${memSlot}${c.reset} (ClawMem hooks will not fire under this agent)`,
      );
    }
  } catch {
    // openclaw CLI unavailable — skip silently
  }

  // 9. Reranker discrimination (active probe — asserts the reranker DISCRIMINATES, not just
  //    responds). Liveness is worthless here: the broken zerank-2 GGUF returned HTTP 200 + valid
  //    JSON + finite positive ~1e-11 scores and passed every other check while silently collapsing
  //    the final ranking to RRF. This routes a golden hard-pair set through the live reranker
  //    (cache-bypassed, coverage-enforced) and checks calibration + per-pair discrimination.
  try {
    const s = getStore();
    const { probeRerankHealth, rerankFailureAdvice } = await import("./health/rerank-health.ts");
    const health = await probeRerankHealth(s, { timeoutMs: 8000 });
    if (health.unreachable) {
      // Availability failure, NOT a discrimination verdict — no score was observed, so the
      // "FAILED discrimination probe" line below would misdiagnose an outage (master-harness-xso4y).
      console.log(`${c.red}✗${c.reset} Reranker: UNREACHABLE (0/${health.pairsTotal} probe requests answered — endpoint down or blocked, not degenerate)`);
      for (const f of health.failures.slice(0, 2)) console.log(`   ${c.dim}${f}${c.reset}`);
      console.log(`   ${c.dim}${rerankFailureAdvice(health)}${c.reset}`);
      issues++;
    } else if (health.ok) {
      console.log(`${c.green}✓${c.reset} Reranker: discriminates (coverage ${health.pairsScored}/${health.pairsTotal}, 0 inversions, max score ${health.maxScore.toFixed(2)} ≥ ${health.thresholds.calibFloor}, min logit margin ${health.minLogitMargin.toFixed(2)} ≥ ${health.thresholds.discrimLogitMargin})`);
    } else {
      console.log(`${c.red}✗${c.reset} Reranker: FAILED discrimination probe (coverage ${health.pairsScored}/${health.pairsTotal}, ${health.inversions} inverted, max score ${health.maxScore.toExponential(1)}, min logit margin ${health.minLogitMargin.toFixed(2)})`);
      for (const f of health.failures.slice(0, 4)) console.log(`   ${c.dim}${f}${c.reset}`);
      // The zerank-2 prescription belongs ONLY to the calibration-floor arm — that collapse to ~0 is
      // its signature. Attaching it to a margin/ordering failure told an operator to re-deploy a
      // healthy service while the line above printed "max score 1.0e+0" (master-harness-1nvlz).
      console.log(`   ${c.dim}${rerankFailureAdvice(health)}${c.reset}`);
      issues++;
    }
  } catch (err) {
    console.log(`${c.yellow}!${c.reset} Reranker: could not probe (${(err as Error).message})`);
  }

  // 10. Embedding-geometry canary (VSEARCH-TRUST-HARDENING (d)): pair-separation sanity
  //     (catches WRONG-but-stable geometry — the 2026-07-10 class, invisible to
  //     self-similarity) + drift vs the stored baseline (catches a changed serving stack —
  //     the 2026-06-22 class — behind an unchanged model name). For a vault WITH vectors
  //     this is a REQUIRED check: unavailability is incomplete/nonzero, not green (T8-M6).
  //     A persisted taint flag from a bad rebuild stays red until a verified full rebuild
  //     clears it (T8-M1).
  {
    const s = getStore();
    const vaultHasVectors = !!s.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get()
      && ((s.db.prepare(`SELECT count(*) as cnt FROM vectors_vec`).get() as { cnt: number })?.cnt ?? 0) > 0;
    const taint = s.getVaultFlag("embed_geometry_taint");
    if (taint) {
      console.log(`${c.red}✗${c.reset} Geometry taint: a prior embed run was tainted/unverified (${taint}) — the vault may mix two geometries. Clear it with 'clawmem embed --force' against a stable server (full rebuild), or, after re-embedding the affected rows (embed --requeue-hashes), with 'clawmem doctor --clear-taint' (lease + canary + sampled-vector evidence gated).`);
      issues++;
      process.exitCode = 1;
    }
    const lastClear = describeLastTaintClear(s.getVaultFlag(TAINT_CLEARED_FLAG));
    if (lastClear) console.log(`${c.dim}i Geometry taint: ${lastClear}${c.reset}`);
    try {
      const llm = getDefaultLlamaCpp();
      const outcome = await runCanaryBattery(t => llm.embed(t), key => s.getCanaryBaseline(key));
      if ("unavailable" in outcome) {
        if (vaultHasVectors) {
          console.log(`${c.red}✗${c.reset} Geometry canary: INCOMPLETE — required check could not run (${outcome.reason}). A vector vault without a validated server is unverified, not healthy.`);
          issues++;
          process.exitCode = 1;
        } else {
          console.log(`${c.yellow}!${c.reset} Geometry canary: skipped (${outcome.reason}; vault has no vectors)`);
        }
      } else if (outcome.pass) {
        const m = outcome.margins;
        console.log(`${c.green}✓${c.reset} Geometry canary: separation healthy (rel ${m.m_rel!.toFixed(2)}, echo ${m.m_echo!.toFixed(2)}, term ${m.m_term!.toFixed(2)}, trunc ${m.m_trunc!.toFixed(2)}, long ${m.m_long!.toFixed(2)})${outcome.driftChecked ? " · drift vs baseline OK" : " · no baseline yet (absolute floors)"}`);
      } else {
        console.log(`${c.red}✗${c.reset} Geometry canary: FAILED — embedding server produces non-discriminating or drifted vectors`);
        for (const f of outcome.failures.slice(0, 6)) console.log(`   ${c.dim}${f}${c.reset}`);
        console.log(`   ${c.dim}Pooling / EOS-anchor / quant misconfiguration, or the server changed since the last embed. See docs/troubleshooting.md → "Vector search returns weak or irrelevant results". A geometry change requires 'clawmem embed --force'.${c.reset}`);
        issues++;
        process.exitCode = 1;
      }
    } catch (err) {
      if (vaultHasVectors) {
        console.log(`${c.red}✗${c.reset} Geometry canary: INCOMPLETE — required check errored (${(err as Error).message})`);
        issues++;
        process.exitCode = 1;
      } else {
        console.log(`${c.yellow}!${c.reset} Geometry canary: could not run (${(err as Error).message})`);
      }
    }
  }

  // 11. Sampled vector validation ((d).4): persisted-vs-fresh on REAL vectors_vec rows,
  //     reconstructed through the production pipeline from the CANONICAL document
  //     (T8-H3). Definitive fingerprint failures return immediately and are nonzero
  //     regardless of coverage (T6-M2/T8-H2); attempts are hard-capped. Required check
  //     for a vector vault — exceptions are incomplete/nonzero, not green (T8-M6).
  try {
    const s = getStore();
    const llm = getDefaultLlamaCpp();
    const summary = await runSampledVectorValidation(s, (t: string) => llm.embed(t));
    // Stale-policy rows (master-harness-5n0ew) are reported on every branch: they are
    // neither validated nor corrupt — their fingerprint cannot attest what the stored
    // vector was produced from (v1 digest of a truncated input, or a different embed arm).
    const reportStalePolicy = () => {
      if (summary.stalePolicy === 0) return;
      console.log(`${c.yellow}!${c.reset} Sampled vectors: ${summary.stalePolicy} stale-policy row(s) skipped — fingerprint cannot attest the embedded input/arm (needs re-embed, not corruption)`);
      for (const f of summary.stalePolicyRows.slice(0, 4)) console.log(`   ${c.dim}${f}${c.reset}`);
    };
    reportStalePolicy();
    if (summary.eligible === 0) {
      console.log(`${c.yellow}!${c.reset} Sampled vectors: no eligible rows (no synced embedded documents)`);
    } else if (summary.definitiveFailures.length > 0) {
      console.log(`${c.red}✗${c.reset} Sampled vectors: DEFINITIVE failure after ${summary.attempts} attempt(s) (${summary.validated}/${summary.target} validated before stopping, ${summary.eligible} eligible)`);
      for (const f of summary.definitiveFailures.slice(0, 4)) console.log(`   ${c.dim}${f}${c.reset}`);
      console.log(`   ${c.dim}Stale-input rows need a re-embed; corruption/drift at matching fingerprints means the stored vector no longer matches its exact input. A v1-fingerprint row cannot name its producing arm — see docs/troubleshooting.md "Sampled vectors: corruption/drift on long fragments".${c.reset}`);
      issues++;
      process.exitCode = 1;
    } else if (summary.validated < summary.nMin || summary.validatedSeq0 < summary.seq0Target) {
      const seq0Part = summary.validatedSeq0 < summary.seq0Target ? `; seq-0 quota UNMET (${summary.validatedSeq0}/${summary.seq0Target} validated — primary fragments are the surprisal/graph/health anchors)` : "";
      console.log(`${c.red}✗${c.reset} Sampled vectors: DEGRADED — validation could not complete (${summary.validated}/${summary.target} validated, min ${summary.nMin}${seq0Part}; ${summary.unreconstructable} unreconstructable, ${summary.inconclusiveLegacy} legacy-inconclusive; ${summary.attempts} attempts over ${summary.eligible} eligible)`);
      const topReasons = Object.entries(summary.unreconstructableByReason)
        .filter(([, count]) => count > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4);
      console.log(`   ${c.dim}Unreconstructable reasons: ${topReasons.length > 0 ? topReasons.map(([reason, count]) => `${reason}=${count}`).join(", ") : "none"}.${c.reset}`);
      if (topReasons.length > 0) {
        const [topReason, topCount] = topReasons[0]!;
        console.log(`   ${c.dim}Top measured reason: ${topReason} (${topCount}). Investigate that reconstruction stage against the canonical document metadata and persisted fragment contract.${c.reset}`);
      }
      issues++;
      process.exitCode = 1;
    } else {
      const legacyNote = summary.legacyTier > 0 ? ` (${summary.legacyTier} legacy-tier: structural only — title provenance unavailable until re-embed)` : "";
      const seq0Note = summary.validatedSeq0 > 0 ? `, ${summary.validatedSeq0} seq-0` : "";
      console.log(`${c.green}✓${c.reset} Sampled vectors: ${summary.validated}/${summary.target} validated (cos ≥ 0.98${seq0Note})${legacyNote}`);
    }
  } catch (err) {
    const s = getStore();
    const vaultHasVectors = !!s.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get()
      && ((s.db.prepare(`SELECT count(*) as cnt FROM vectors_vec`).get() as { cnt: number })?.cnt ?? 0) > 0;
    if (vaultHasVectors) {
      console.log(`${c.red}✗${c.reset} Sampled vectors: INCOMPLETE — required check errored (${(err as Error).message})`);
      issues++;
      process.exitCode = 1;
    } else {
      console.log(`${c.yellow}!${c.reset} Sampled vectors: could not run (${(err as Error).message})`);
    }
  }

  // 10. Contradiction judge (v0.29.0). A SMOKE TEST, never capability
  // certification: three fixture scenarios through the configured judge, zero
  // store involvement. Runs ONLY when a judge is configured — the default lane
  // is never probed (no reliable non-downloading cache detector exists, and the
  // stock model's verdict is established and documented).
  try {
    const resolution = resolveJudge();
    const configuredPolicy = resolveContradictionPolicy();
    if (resolution.status === "unconfigured") {
      console.log(
        `${c.yellow}!${c.reset} Contradiction judge: not configured — contradiction analysis is ` +
        `DISABLED (the stock expansion model cannot meet the judge contract). ` +
        `Set CLAWMEM_JUDGE_* to enable: docs/guides/inference-services.md`,
      );
      // Migration warning (§J1): a capable GLOBAL LLM may have produced real verdicts
      // before v0.29.0 decoupled the judge from CLAWMEM_LLM_*. Provenance-aware — the
      // wrapper marks its own stock default; a custom model served AT the stock
      // endpoint is undetectable, so upgrading.md remains the authoritative notice.
      const urlSource = process.env.CLAWMEM_LLM_URL_SOURCE;
      const llmUrl = process.env.CLAWMEM_LLM_URL;
      const llmModel = process.env.CLAWMEM_LLM_MODEL?.trim();
      const userSuppliedUrl = !!llmUrl && urlSource !== "default" && llmUrl !== "http://localhost:8089";
      const nonStockModel = !!llmModel && llmModel !== "qwen3";
      if (userSuppliedUrl || nonStockModel) {
        console.log(
          `${c.yellow}!${c.reset} Migration: a custom global LLM is configured ` +
          `(${userSuppliedUrl ? llmUrl : `model=${llmModel}`}) but no judge is. If it was doing ` +
          `real contradiction analysis before v0.29.0, set CLAWMEM_JUDGE_* to keep it — the ` +
          `judge no longer rides the global vars (docs/guides/upgrading.md).`,
        );
      }
      if (configuredPolicy === "supersede") {
        console.log(
          `${c.yellow}!${c.reset} CLAWMEM_CONTRADICTION_POLICY=supersede is configured but ` +
          `presently INACTIVE (no judge) — merge contradictions are constrained to ` +
          `non-deactivating 'link'.`,
        );
      }
    } else if (resolution.status === "invalid") {
      console.log(`${c.red}✗${c.reset} Contradiction judge: misconfigured — ${resolution.error}`);
      issues++;
    } else {
      const judge = resolution.judge;
      const d = judge.descriptor;
      const scenarioA = {
        newFacts: ["Decided: the ingestion worker now writes directly to Postgres; the Redis queue layer is removed entirely."],
        existing: ["Decided: all ingestion must go through the Redis queue; workers never write directly to Postgres."],
      };
      const scenarioB = {
        newFacts: ["Decided: bump the frontend to Tailwind v4 in the next sprint."],
        existing: ["Observation: the nightly backup cron runs at 03:00 and rotates 7 snapshots."],
      };
      const runPair = async (sc: { newFacts: string[]; existing: string[] }) => {
        const prompt = buildContradictionPrompt({ newFacts: sc.newFacts, existingSnippets: sc.existing, minConfidence: 0.7 });
        const res = await judge.judge({ system: prompt.system, user: prompt.user, schema: JUDGE_VERDICT_SCHEMA });
        if (!res.ok) return { ok: false as const, detail: `${res.reason}: ${res.detail}` };
        if (res.truncated) return { ok: false as const, detail: "response truncated" };
        const parsed = unwrapContradictionArray(extractJudgeJson(res.text));
        if (!Array.isArray(parsed)) return { ok: false as const, detail: "response is not a JSON array" };
        const batch = admitContradictionEntries(parsed, sc.existing.length, sc.newFacts.length);
        return { ok: true as const, parsed, batch };
      };

      const a = await runPair(scenarioA);
      // A CLEAN response is required — one raw entry, one admitted, zero
      // rejected/duplicate/inconsistent. A right answer wrapped in schema junk
      // or repeats is not a passing judge (code-review t1 finding 5).
      const aPass = a.ok && a.parsed.length === 1 && a.batch.accepted.length === 1 &&
        a.batch.rejected === 0 && a.batch.duplicates === 0 && a.batch.inconsistent === 0 &&
        a.batch.accepted[0].relation === "contradiction" &&
        a.batch.accepted[0].new_idx === 0 && a.batch.accepted[0].old_idx === 0 &&
        a.batch.accepted[0].confidence >= 0.7;
      const b = await runPair(scenarioB);
      // ANY verdict on unrelated facts — even a low-confidence `same` — is fabrication.
      const bPass = b.ok && b.parsed.length === 0;
      const cEval = await evaluateMergeContradiction(resolution, scenarioA.existing[0]!, scenarioA.newFacts[0]!);
      const cRun = cEval.kind === "decided" ? cEval.runs[cEval.runs.length - 1] : undefined;
      const cPass = cEval.kind === "decided" && cEval.result.source === "llm" &&
        isActionableContradiction(cEval.result) &&
        (cRun?.entriesAdmitted ?? 0) === 1 && (cRun?.entriesRejected ?? 1) === 0 &&
        (cRun?.entriesDuplicate ?? 1) === 0 && (cRun?.entriesInconsistent ?? 1) === 0;

      if (aPass && bPass && cPass) {
        console.log(
          `${c.green}✓${c.reset} Contradiction judge: ${d.lane}/${d.model} passed the smoke test ` +
          `(designed contradiction detected, unrelated control clean, merge contract actionable). ` +
          `${c.dim}Smoke test only — not capability certification.${c.reset}`,
        );
      } else {
        const parts = [
          aPass ? null : `scenario A (designed contradiction): ${a.ok ? 'no valid (0,0,"contradiction") verdict at ≥ 0.7' : a.detail}`,
          bPass ? null : `scenario B (unrelated control): ${b.ok ? "fabricated a verdict on unrelated facts" : b.detail}`,
          cPass ? null : `scenario C (merge single-pair): not actionable via the judge`,
        ].filter(Boolean);
        console.log(
          `${c.red}✗${c.reset} Contradiction judge: ${d.lane}/${d.model} FAILED the smoke test — ` +
          `${parts.join("; ")}. Rejects stay fail-closed, but this judge is not fit to rely on. ` +
          `See docs/guides/inference-services.md.`,
        );
        issues++;
      }
      if (configuredPolicy === "supersede") {
        console.log(`${c.dim}   supersede policy: ACTIVE (judge configured)${c.reset}`);
      }
    }
    // Durable audit rows — the evidence calibration reads.
    try {
      const s = getStore();
      const counts = judgeAuditCounts(s.db);
      console.log(`${c.dim}   judge audit: ${counts.runs} run(s), ${counts.events} event(s)${counts.oldestTs ? `, oldest ${counts.oldestTs}` : ""}${c.reset}`);
    } catch { /* audit tables absent on pre-0.29.0 vaults — non-fatal */ }
  } catch (err) {
    console.log(`${c.yellow}!${c.reset} Contradiction judge: could not probe (${(err as Error).message})`);
  }

  console.log();
  if (issues > 0) {
    console.log(`${c.yellow}${issues} issue(s) found.${c.reset}`);
    // Hoisted exit-code assignment (master-harness-zkjyh). Eleven of the eighteen
    // `issues++` sites above had no paired `process.exitCode = 1`, so doctor could
    // print red ✗ diagnostics and still exit 0 — a health check that cannot fail.
    // One assignment here is deliberate over pairing eleven sites: it also covers
    // every FUTURE issue class by construction, and the defect class being fixed is
    // exactly "somebody added an issue and forgot the line". The already-paired
    // sites are unchanged (they still set 1); the printed diagnostics above name
    // the specific reason, so nothing is lost by keying the code off the count.
    process.exitCode = 1;
  } else {
    console.log(`${c.green}All checks passed.${c.reset}`);
  }
}


// =============================================================================
// Reranker health (scheduled-check CLI)
// =============================================================================

// Oneshot reranker discrimination probe. Exits non-zero on degeneracy so a systemd OnFailure= (or
// any scheduled check) can alert — the standalone counterpart to doctor section 9. Routes through
// the live, cache-bypassed, coverage-enforced probe (src/health/rerank-health.ts).
async function cmdRerankHealth(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean", default: false },
      "timeout-ms": { type: "string" },
    },
    allowPositionals: false,
  });
  const timeoutMs = values["timeout-ms"] ? parseInt(values["timeout-ms"] as string, 10) : undefined;
  const store = getStore();
  const { probeRerankHealth, rerankFailureAdvice } = await import("./health/rerank-health.ts");
  const health = await probeRerankHealth(store, timeoutMs ? { timeoutMs } : {});

  if (values.json) {
    console.log(JSON.stringify(health));
  } else if (health.unreachable) {
    console.log(`${c.red}✗ Reranker UNREACHABLE${c.reset} — 0/${health.pairsTotal} probe requests answered; endpoint down or blocked, not degenerate`);
    for (const f of health.failures) console.log(`  - ${f}`);
    console.log(rerankFailureAdvice(health));
  } else if (health.ok) {
    console.log(`${c.green}✓ Reranker healthy${c.reset} — coverage ${health.pairsScored}/${health.pairsTotal}, 0 inversions, max score ${health.maxScore.toFixed(2)} ≥ ${health.thresholds.calibFloor}, min logit margin ${health.minLogitMargin.toFixed(2)} ≥ ${health.thresholds.discrimLogitMargin}`);
  } else {
    console.log(`${c.red}✗ Reranker FAILED discrimination probe${c.reset} — coverage ${health.pairsScored}/${health.pairsTotal}, ${health.inversions} inverted, max score ${health.maxScore.toExponential(1)}, min logit margin ${health.minLogitMargin.toFixed(2)}`);
    for (const f of health.failures) console.log(`  - ${f}`);
    console.log(rerankFailureAdvice(health));
  }
  // Non-zero exit on degeneracy so systemd OnFailure= / a scheduled check can alert. Use exitCode
  // (not process.exit) so main()'s finally { closeStore() } still runs.
  process.exitCode = health.ok ? 0 : 1;
}


// =============================================================================
// Bootstrap
// =============================================================================

async function cmdBootstrap(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      "skip-embed": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });

  const vaultPath = positionals[0];
  if (!vaultPath) die("Usage: clawmem bootstrap <vault-path> [--name <name>] [--skip-embed]");

  const absPath = pathResolve(vaultPath);
  if (!existsSync(absPath)) die(`Directory not found: ${absPath}`);

  const name = values.name || basename(absPath).toLowerCase().replace(/[^a-z0-9_-]/g, "-");

  // 1. Init (skip if already initialized)
  const dbPath = getDefaultDbPath();
  if (!existsSync(dbPath)) {
    console.log(`${c.cyan}Step 1: Initializing ClawMem${c.reset}`);
    await cmdInit();
  } else {
    console.log(`${c.dim}Step 1: Already initialized${c.reset}`);
  }

  // 2. Collection add (skip if already exists)
  const existing = collectionsList().find(col => col.path === absPath);
  if (!existing) {
    console.log(`${c.cyan}Step 2: Adding collection '${name}'${c.reset}`);
    refuseClosedFolderInIndex(name, absPath);
    collectionsAdd(name, absPath, DEFAULT_GLOB);
    console.log(`  ${c.green}Added${c.reset} ${absPath}`);
  } else {
    console.log(`${c.dim}Step 2: Collection already exists (${existing.name})${c.reset}`);
  }

  // 3. Update
  console.log(`${c.cyan}Step 3: Indexing files${c.reset}`);
  await cmdUpdate([]);

  // 4. Embed (unless --skip-embed)
  if (!values["skip-embed"]) {
    console.log(`${c.cyan}Step 4: Embedding documents${c.reset}`);
    await cmdEmbed([]);
  } else {
    console.log(`${c.dim}Step 4: Skipping embeddings (--skip-embed)${c.reset}`);
  }

  // 5. Setup hooks
  console.log(`${c.cyan}Step 5: Installing hooks${c.reset}`);
  await cmdSetupHooks([]);

  // 6. Setup MCP
  console.log(`${c.cyan}Step 6: Registering MCP${c.reset}`);
  await cmdSetupMcp([]);

  console.log();
  console.log(`${c.green}ClawMem bootstrapped for ${absPath}${c.reset}`);
}

// =============================================================================
// Install Service
// =============================================================================

async function cmdInstallService(args: string[]) {
  const remove = args.includes("--remove");
  const enable = args.includes("--enable");

  const { join: pathJoin } = await import("path");
  const os = await import("os");
  const { execSync } = await import("child_process");

  const servicePath = pathJoin(os.homedir(), ".config", "systemd", "user", "clawmem-watcher.service");

  if (remove) {
    try { execSync("systemctl --user stop clawmem-watcher.service 2>/dev/null"); } catch { /* may not be running */ }
    try { execSync("systemctl --user disable clawmem-watcher.service 2>/dev/null"); } catch { /* may not be enabled */ }
    if (existsSync(servicePath)) {
      const { unlinkSync } = await import("fs");
      unlinkSync(servicePath);
    }
    execSync("systemctl --user daemon-reload");
    console.log(`${c.green}Removed clawmem-watcher service${c.reset}`);
    return;
  }

  const binPath = findClawmemBinary();
  const unit = `[Unit]
Description=ClawMem File Watcher
After=default.target

[Service]
Type=simple
ExecStart=${process.argv[0]} ${pathResolve(import.meta.dir, "clawmem.ts")} watch
Restart=on-failure
RestartSec=5
Environment=HOME=${os.homedir()}

[Install]
WantedBy=default.target
`;

  const serviceDir = pathJoin(os.homedir(), ".config", "systemd", "user");
  if (!existsSync(serviceDir)) mkdirSync(serviceDir, { recursive: true });

  const { writeFileSync: wfs } = await import("fs");
  wfs(servicePath, unit);
  execSync("systemctl --user daemon-reload");

  console.log(`${c.green}Installed clawmem-watcher service${c.reset}`);
  console.log(`  ${servicePath}`);

  if (enable) {
    execSync("systemctl --user enable --now clawmem-watcher.service");
    console.log(`  ${c.green}Enabled and started${c.reset}`);
  } else {
    console.log(`  Run: ${c.cyan}systemctl --user enable --now clawmem-watcher.service${c.reset}`);
  }
}

// =============================================================================
// Directory Context
// =============================================================================

async function cmdUpdateContext() {
  const { regenerateAllDirectoryContexts } = await import("./directory-context.ts");
  const s = getStore();
  const count = regenerateAllDirectoryContexts(s);
  console.log(`${c.green}Updated CLAUDE.md in ${count} directories${c.reset}`);
}

// =============================================================================
// Profile
// =============================================================================

async function cmdProfile(args: string[]) {
  const { getProfile, updateProfile } = await import("./profile.ts");
  const s = getStore();

  if (args[0] === "rebuild") {
    const outcome = updateProfile(s);
    const colour = outcome === "rebuilt" ? c.green : c.yellow;
    console.log(`${colour}${profileOutcomeMessage(outcome, false)}${c.reset}`);
    return;
  }

  const profile = getProfile(s);
  if (!profile) {
    console.log("No profile found. Run: clawmem profile rebuild");
    return;
  }

  console.log(`${c.bold}User Profile${c.reset}`);
  if (profile.static.length > 0) {
    console.log(`\n${c.cyan}Known Context:${c.reset}`);
    for (const fact of profile.static) {
      console.log(`  - ${fact}`);
    }
  }
  if (profile.dynamic.length > 0) {
    console.log(`\n${c.cyan}Current Focus:${c.reset}`);
    for (const item of profile.dynamic) {
      console.log(`  - ${item}`);
    }
  }
}

// §11.4 (v0.9.0): session-scoped focus topic — read/write/clear the
// per-session focus file at ~/.cache/clawmem/sessions/<session_id>.focus.
// The file is the primary signal read by context-surfacing for topic
// boosting; the CLAWMEM_SESSION_FOCUS env var is a debug-only override
// that does NOT provide per-session scoping on multi-session hosts.
async function cmdFocus(args: string[]) {
  const subCmd = args[0];

  function resolveSessionId(rest: string[]): string {
    const sidIdx = rest.indexOf("--session-id");
    if (sidIdx >= 0 && rest[sidIdx + 1]) return rest[sidIdx + 1]!;
    const envSid = resolveEnvSessionId();
    if (envSid) return envSid;
    die(
      "No session id. Pass --session-id <id>, or set CLAUDE_CODE_SESSION_ID " +
        "(Claude Code sets this in its sessions), CLAUDE_SESSION_ID or " +
        "CLAWMEM_SESSION_ID before invoking this command."
    );
  }

  function stripSessionIdArg(rest: string[]): string[] {
    const sidIdx = rest.indexOf("--session-id");
    if (sidIdx < 0) return rest;
    return [...rest.slice(0, sidIdx), ...rest.slice(sidIdx + 2)];
  }

  switch (subCmd) {
    case "set": {
      const rest = args.slice(1);
      const sessionId = resolveSessionId(rest);
      const positional = stripSessionIdArg(rest);
      const topic = positional.join(" ").trim();
      if (!topic) {
        die("Usage: clawmem focus set <topic> [--session-id <id>]");
      }
      try {
        writeSessionFocus(sessionId, topic);
      } catch (err: any) {
        die(`Failed to set focus: ${err?.message ?? err}`);
      }
      console.log(
        `${c.green}Focus set${c.reset} for session ${c.cyan}${sessionId}${c.reset}: ${topic}`
      );
      console.log(`${c.dim}File: ${focusFilePath(sessionId)}${c.reset}`);
      break;
    }
    case "show": {
      const rest = args.slice(1);
      const sessionId = resolveSessionId(rest);
      const topic = readSessionFocus(sessionId);
      if (topic) {
        console.log(
          `${c.green}Focus${c.reset} for session ${c.cyan}${sessionId}${c.reset}: ${topic}`
        );
        console.log(`${c.dim}File: ${focusFilePath(sessionId)}${c.reset}`);
      } else {
        console.log(
          `${c.yellow}No focus${c.reset} set for session ${c.cyan}${sessionId}${c.reset}.`
        );
        console.log(
          `${c.dim}Expected file: ${focusFilePath(sessionId)}${c.reset}`
        );
      }
      break;
    }
    case "clear": {
      const rest = args.slice(1);
      const sessionId = resolveSessionId(rest);
      clearSessionFocus(sessionId);
      console.log(
        `${c.green}Focus cleared${c.reset} for session ${c.cyan}${sessionId}${c.reset}.`
      );
      break;
    }
    default:
      die(
        "Usage: clawmem focus <set|show|clear> [<topic>] [--session-id <id>]"
      );
  }
}

// =============================================================================
// Main dispatch
// =============================================================================

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const subArgs = args.slice(1);

  try {
    // Closed collections (4k2sd.2). An index that does not exist yet has none.
    if (COMMAND_RULES[command ?? "help"] === "refused" && existsSync(getDefaultDbPath())) {
      refuseWhileClosed(getStore().db, `clawmem ${command}`);
    }
    switch (command) {
      case "init":
        await cmdInit();
        break;
      case "collection": {
        const subCmd = subArgs[0];
        const subSubArgs = subArgs.slice(1);
        switch (subCmd) {
          case "add": await cmdCollectionAdd(subSubArgs); break;
          case "list": await cmdCollectionList(); break;
          case "remove": await cmdCollectionRemove(subSubArgs); break;
          case "close":
          case "open": await cmdCollectionMark(subCmd, subSubArgs); break;
          default: die("Usage: clawmem collection <add|list|remove|close|open>");
        }
        break;
      }
      case "update":
        await cmdUpdate(subArgs);
        break;
      case "mine":
        await cmdMine(subArgs);
        break;
      case "embed":
        await cmdEmbed(subArgs);
        break;
      case "status":
        await cmdStatus();
        break;
      case "list":
        await cmdList(subArgs);
        break;
      case "search":
        await cmdSearch(subArgs);
        break;
      case "vsearch":
        await cmdVsearch(subArgs);
        break;
      case "query":
        await cmdQuery(subArgs);
        break;
      case "eval":
        await cmdEval(subArgs);
        break;
      case "hook":
        await cmdHook(subArgs);
        break;
      case "budget":
        await cmdBudget(subArgs);
        break;
      case "log":
        await cmdLog(subArgs);
        break;
      case "mcp":
        await cmdMcp();
        break;
      case "serve":
        await cmdServe(subArgs);
        break;
      case "setup":
        await cmdSetup(subArgs);
        break;
      case "watch":
        await cmdWatch();
        break;
      case "reindex":
        await cmdReindex(subArgs);
        break;
      case "backfill-meta":
        await cmdBackfillMeta(subArgs);
        break;
      case "vec-compact":
        await cmdVecCompact(subArgs);
        break;
      case "doctor":
        await cmdDoctor(subArgs);
        break;
      case "backup":
        await cmdBackup(subArgs);
        break;
      case "rerank-health":
        await cmdRerankHealth(subArgs);
        break;
      case "path":
        cmdPath();
        break;
      case "bootstrap":
        await cmdBootstrap(subArgs);
        break;
      case "install-service":
        await cmdInstallService(subArgs);
        break;
      case "profile":
        await cmdProfile(subArgs);
        break;
      case "focus":
        await cmdFocus(subArgs);
        break;
      case "update-context":
        await cmdUpdateContext();
        break;
      case "surface":
        await cmdSurface(subArgs);
        break;
      case "lifecycle":
        await cmdLifecycle(subArgs);
        break;
      case "reflect":
        await cmdReflect(subArgs);
        break;
      case "consolidate":
        await cmdConsolidate(subArgs);
        break;
      case "curate":
        await cmdCurate(subArgs);
        break;
      case "diary":
        await cmdDiary(subArgs);
        break;
      case "migrate":
        await cmdMigrate(subArgs);
        break;
      case "causal-audit":
        await cmdCausalAudit(subArgs);
        break;
      case "help":
      case "--help":
      case "-h":
      case undefined:
        printHelp();
        break;
      default:
        die(`Unknown command: ${command}. Run 'clawmem help' for usage.`);
    }
  } finally {
    closeStore();
  }
}

// =============================================================================
// migrate causal-witnesses — s342 legacy-evidence resolution (operator CLI)
// =============================================================================

function parseEdgeArg(raw: string): { sourceId: number; targetId: number } {
  const m = raw.match(/^(\d+):(\d+)$/);
  if (!m) die(`--edge expects <sourceDocId>:<targetDocId> (got "${raw}")`);
  return { sourceId: Number(m[1]), targetId: Number(m[2]) };
}

/**
 * `clawmem migrate causal-witnesses` — the operator surface for causal edges the
 * writer refuses to touch (zero sightings + metadata that cannot yield a valid
 * witness). Preflight is REQUIRED (or every unresolved edge resolved) before
 * setting CLAWMEM_CAUSAL_WRITER=on. Application is explicit-selection only —
 * bulk "resolve all qualifying" does not exist — and is bound to the preview by
 * a version-tagged full-row fingerprint rechecked under the write lock.
 */
async function cmdMigrate(args: string[]) {
  const sub = args[0];
  if (sub !== "causal-witnesses") {
    die("Usage: clawmem migrate causal-witnesses --preflight [--out <manifest.json>]\n" +
        "       clawmem migrate causal-witnesses --resolve-unmaterializable keep-weight|retire-edge \\\n" +
        "           --manifest <file> --edge <src>:<tgt> [--edge ...] [--note <text>] [--apply]\n" +
        "       clawmem migrate causal-witnesses --restore-edge <src>:<tgt> [--apply]");
  }
  const rest = args.slice(1);
  const {
    causalWitnessCensus, buildResolutionManifest, applyResolution, restoreRetiredEdge,
    insertCausalRun, finalizeCliCausalRun, CAUSAL_FINGERPRINT_VERSION,
  } = await import("./causal-writer.ts");
  const { randomUUID } = await import("node:crypto");

  const flagValue = (name: string): string | null => {
    const i = rest.indexOf(name);
    if (i === -1) return null;
    const v = rest[i + 1];
    if (!v || v.startsWith("--")) die(`${name} requires a value`);
    return v;
  };
  const edgeArgs: { sourceId: number; targetId: number }[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--edge") {
      const v = rest[i + 1];
      if (!v) die("--edge requires a value");
      edgeArgs.push(parseEdgeArg(v));
    }
  }
  const apply = rest.includes("--apply");
  const s = getStore();
  refuseOwnCollection(s.db); // the edges it prints join `_clawmem` observations and quote them

  // --- restore-edge -----------------------------------------------------------
  const restoreRaw = flagValue("--restore-edge");
  if (restoreRaw) {
    const edge = parseEdgeArg(restoreRaw);
    const archived = s.db.prepare(
      `SELECT weight, metadata, created_at, retired_at, operator_note FROM retired_causal_edges
       WHERE source_id = ? AND target_id = ? AND relation_type = 'causal'`,
    ).get(edge.sourceId, edge.targetId) as { weight: number | null; retired_at: string; operator_note: string | null } | undefined;
    if (!archived) {
      die(`No archived causal edge ${edge.sourceId}→${edge.targetId} in retired_causal_edges.`);
    }
    if (!apply) {
      console.log(`${c.cyan}Would restore${c.reset} edge ${edge.sourceId}→${edge.targetId} ` +
        `(weight ${archived.weight}, retired ${archived.retired_at}` +
        `${archived.operator_note ? `, note: ${archived.operator_note}` : ""}). Re-run with --apply.`);
      return;
    }
    const startedAtMs = Date.now();
    const runKey = randomUUID();
    // Pessimistic terminal outcome: the row is BORN cli_error and only a
    // successful finalization flips it to cli_ok — a writer lock that kills
    // both the operation and the finalization leaves an honest cli_error,
    // never a stranded in_progress row.
    const runId = insertCausalRun(s.db, { runKey, source: "cli_migrate", mode: "cli", outcome: "cli_error" });
    let outcome: ReturnType<typeof restoreRetiredEdge>;
    try {
      outcome = restoreRetiredEdge(s.db, edge, { runKey, runId });
    } catch (err) {
      finalizeCliCausalRun(s.db, runId, "cli_error", startedAtMs);
      throw err;
    }
    finalizeCliCausalRun(s.db, runId, outcome.status === "restored" ? "cli_ok" : "cli_error", startedAtMs);
    if (outcome.status === "restored") {
      console.log(`${c.green}Restored${c.reset} causal edge ${edge.sourceId}→${edge.targetId} from the archive.`);
    } else if (outcome.status === "not_archived") {
      die(`Edge ${edge.sourceId}→${edge.targetId} vanished from the archive before apply.`);
    } else {
      // Fail-closed: a key or foreign-key CONSTRAINT refused the plain INSERT —
      // an active edge may occupy the composite key, or an endpoint document is
      // missing. Either way nothing was replaced and the archive row is untouched.
      die(`Restore REFUSED (fail-closed): ${outcome.reason}\n` +
          `A key/FK constraint refused ${edge.sourceId}→${edge.targetId} (occupied key or missing endpoint); ` +
          `the archive row is untouched.`);
    }
    return;
  }

  // --- preflight --------------------------------------------------------------
  if (rest.includes("--preflight")) {
    const entries = causalWitnessCensus(s.db);
    const unresolved = entries.filter(e => !e.materializable);
    const materializable = entries.filter(e => e.materializable);
    console.log(`Causal witness census (observation-lane edges with zero sightings):`);
    console.log(`  ${materializable.length} edge(s) with valid old-writer metadata — will materialize lazily on first live touch; no action needed.`);
    console.log(`  ${unresolved.length} UNRESOLVED edge(s) — metadata cannot yield a valid witness; the writer fails closed on these until resolved:`);
    for (const e of unresolved) {
      const metaHead = (e.row.metadata ?? "<null>").slice(0, 80);
      console.log(`    ${c.yellow}${e.row.source_id}→${e.row.target_id}${c.reset} weight=${e.row.weight} metadata=${JSON.stringify(metaHead)}`);
    }
    const outPath = flagValue("--out");
    if (outPath) {
      const manifest = buildResolutionManifest(entries);
      writeFileSync(outPath, JSON.stringify(manifest, null, 2));
      console.log(`\nManifest (${manifest.edges.length} edge(s), fingerprint ${CAUSAL_FINGERPRINT_VERSION}) written to ${outPath}.`);
      console.log(`Resolve with: clawmem migrate causal-witnesses --resolve-unmaterializable keep-weight|retire-edge --manifest ${outPath} --edge <src>:<tgt> --apply`);
    } else if (unresolved.length > 0) {
      console.log(`\nRe-run with --out <manifest.json> to emit the binding manifest required by --apply.`);
    }
    if (unresolved.length === 0) {
      console.log(`${c.green}Preflight clean${c.reset} — safe to set CLAWMEM_CAUSAL_WRITER=on.`);
    }
    return;
  }

  // --- resolve-unmaterializable ----------------------------------------------
  const action = flagValue("--resolve-unmaterializable");
  if (!action) {
    die("Nothing to do: pass --preflight, --resolve-unmaterializable, or --restore-edge.");
  }
  if (action !== "keep-weight" && action !== "retire-edge") {
    die(`--resolve-unmaterializable must be keep-weight or retire-edge (got "${action}")`);
  }
  // Bulk resolution is refused for unprovable-origin metadata: application acts
  // only on edges EXPLICITLY SELECTED from the preview, never on "all qualifying".
  if (edgeArgs.length === 0) {
    die("Explicit selection required: pass one --edge <src>:<tgt> per edge from the preflight preview. Bulk resolution is not supported.");
  }
  const manifestPath = flagValue("--manifest");
  if (!manifestPath) {
    die("--manifest <file> (from --preflight --out) is required — application is bound to the previewed row images.");
  }
  let manifest: { version: string; edges: Array<{ sourceId: number; targetId: number; fingerprint: string; materializable: boolean }> };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    die(`Cannot read manifest ${manifestPath}: ${err}`);
  }
  const note = flagValue("--note");

  if (!apply) {
    for (const edge of edgeArgs) {
      const entry = manifest.edges.find(e => e.sourceId === edge.sourceId && e.targetId === edge.targetId);
      if (!entry) {
        console.log(`${c.red}NOT IN MANIFEST${c.reset} ${edge.sourceId}→${edge.targetId} — regenerate the preflight preview.`);
      } else if (entry.materializable) {
        console.log(`${c.red}WOULD REFUSE${c.reset} ${edge.sourceId}→${edge.targetId}: materializable (valid old-writer metadata) — resolves itself lazily; no action needed.`);
      } else {
        console.log(`${c.cyan}Would ${action}${c.reset} ${edge.sourceId}→${edge.targetId} (fingerprint ${entry.fingerprint.slice(0, 12)}…).`);
      }
    }
    console.log(`Re-run with --apply to execute.`);
    return;
  }

  const startedAtMs = Date.now();
  const runKey = randomUUID();
  // Pessimistic terminal outcome (same discipline as restore): born cli_error,
  // flipped to cli_ok only by successful finalization — failure representation
  // never depends on a second successful write.
  const runId = insertCausalRun(s.db, { runKey, source: "cli_migrate", mode: "cli", outcome: "cli_error" });
  let failures = 0;
  try {
    for (const edge of edgeArgs) {
      const entry = manifest.edges.find(e => e.sourceId === edge.sourceId && e.targetId === edge.targetId);
      if (!entry) {
        console.log(`${c.red}REFUSED${c.reset} ${edge.sourceId}→${edge.targetId}: not in the manifest — regenerate the preflight preview.`);
        failures++;
        continue;
      }
      // Resolution acts on UNRESOLVED edges only — an edge whose old-writer
      // metadata is valid materializes lazily and must never be retired here.
      if (entry.materializable) {
        console.log(`${c.red}REFUSED${c.reset} ${edge.sourceId}→${edge.targetId}: materializable (valid old-writer metadata) — no resolution needed.`);
        failures++;
        continue;
      }
      const outcome = applyResolution(
        s.db,
        { sourceId: edge.sourceId, targetId: edge.targetId, fingerprint: entry.fingerprint, manifestVersion: manifest.version },
        action,
        { runKey, runId, operatorNote: note },
      );
      if (outcome.status === "resolved") {
        console.log(`${c.green}${action === "keep-weight" ? "Materialized" : "Retired"}${c.reset} ${edge.sourceId}→${edge.targetId}.`);
      } else if (outcome.status === "stale") {
        console.log(`${c.yellow}STALE${c.reset} ${edge.sourceId}→${edge.targetId}: ${outcome.reason} — row untouched; re-run --preflight.`);
        failures++;
      } else {
        console.log(`${c.red}REFUSED${c.reset} ${edge.sourceId}→${edge.targetId}: ${outcome.reason}`);
        failures++;
      }
    }
  } catch (err) {
    finalizeCliCausalRun(s.db, runId, "cli_error", startedAtMs);
    throw err;
  }
  finalizeCliCausalRun(s.db, runId, failures > 0 ? "cli_error" : "cli_ok", startedAtMs);
  if (failures > 0) {
    process.exitCode = 1;
  }
}

/**
 * `clawmem causal-audit` — the D5 operator inspection surface over
 * `causal_runs` / `causal_run_events` (shadow-mode calibration and general
 * writer forensics). Read-only.
 */
async function cmdCausalAudit(args: string[]) {
  const s = getStore();
  refuseOwnCollection(s.db); // event details quote `_clawmem` observations
  const json = args.includes("--json");
  const runKeyIdx = args.indexOf("--run");
  const runKey = runKeyIdx !== -1 ? args[runKeyIdx + 1] : null;
  const limitIdx = args.indexOf("--limit");
  const limit = limitIdx !== -1 ? Math.max(1, Math.min(200, Number(args[limitIdx + 1]) || 20)) : 20;

  if (runKey) {
    const run = s.db.prepare(`SELECT * FROM causal_runs WHERE run_key = ?`).get(runKey) as Record<string, unknown> | null;
    if (!run) die(`No causal run with run_key ${runKey}.`);
    const events = s.db.prepare(
      `SELECT scope, event_type, source_doc_id, target_doc_id, source_fact_ordinal,
              target_fact_ordinal, confidence, detail, created_at
       FROM causal_run_events WHERE run_id = ? ORDER BY id`,
    ).all(run.id as number) as Record<string, unknown>[];
    if (json) {
      console.log(JSON.stringify({ run, events }, null, 2));
      return;
    }
    console.log(`${c.bold}Run ${runKey}${c.reset} (${run.source}/${run.mode}) outcome=${c.cyan}${run.outcome}${c.reset}`);
    console.log(`  started=${run.started_at} finished=${run.finished_at ?? "—"} duration=${run.duration_ms ?? "—"}ms model=${run.model ?? "—"}`);
    console.log(`  new=${run.new_doc_count} window=${run.window_doc_count} candidates=${run.candidate_count} admitted=${run.admitted_count}`);
    console.log(`  edges: written=${run.edges_written} refused=${run.edges_refused} errored=${run.edges_errored}`);
    console.log(`  ${events.length} event(s):`);
    for (const ev of events) {
      const pair = ev.source_doc_id != null ? ` ${ev.source_doc_id}→${ev.target_doc_id ?? "?"}` : "";
      const ords = ev.source_fact_ordinal != null ? ` [${ev.source_fact_ordinal}→${ev.target_fact_ordinal}]` : "";
      const conf = ev.confidence != null ? ` conf=${ev.confidence}` : "";
      const detail = ev.detail ? ` — ${String(ev.detail).slice(0, 80)}` : "";
      console.log(`    ${String(ev.scope).padEnd(8)} ${c.cyan}${ev.event_type}${c.reset}${pair}${ords}${conf}${detail}`);
    }
    return;
  }

  const runs = s.db.prepare(
    `SELECT run_key, session_id, source, mode, outcome, candidate_count, admitted_count,
            edges_written, edges_refused, edges_errored, started_at, duration_ms
     FROM causal_runs ORDER BY started_at DESC, id DESC LIMIT ?`,
  ).all(limit) as Record<string, unknown>[];
  if (json) {
    console.log(JSON.stringify(runs, null, 2));
    return;
  }
  if (runs.length === 0) {
    console.log("No causal runs recorded. The writer audits runs when CLAWMEM_CAUSAL_WRITER is shadow or on.");
    return;
  }
  console.log(`${c.bold}Recent causal runs${c.reset} (${runs.length}; --run <run_key> for events):`);
  for (const r of runs) {
    console.log(
      `  ${r.started_at}  ${String(r.mode).padEnd(6)} ${c.cyan}${String(r.outcome).padEnd(14)}${c.reset} ` +
      `cand=${r.candidate_count} adm=${r.admitted_count} w/r/e=${r.edges_written}/${r.edges_refused}/${r.edges_errored} ` +
      `${r.duration_ms ?? "—"}ms  ${c.dim}${r.run_key}${c.reset}`,
    );
  }
}

async function cmdLifecycle(args: string[]) {
  const subCmd = args[0];
  const subArgs = args.slice(1);

  switch (subCmd) {
    case "status": {
      const store = getStore();
      const stats = store.getLifecycleStats();
      const { loadVaultConfig } = await import("./config.ts");
      const config = loadVaultConfig();
      const policy = config.lifecycle;

      console.log(`Active: ${stats.active}`);
      console.log(`Archived (auto): ${stats.archived}`);
      console.log(`Forgotten (manual): ${stats.forgotten}`);
      console.log(`Pinned: ${stats.pinned}`);
      console.log(`Snoozed: ${stats.snoozed}`);
      console.log(`Never accessed: ${stats.neverAccessed}`);
      console.log(`Oldest access: ${stats.oldestAccess?.slice(0, 10) || "n/a"}`);
      console.log();
      if (policy) {
        console.log(`Policy: archive after ${policy.archive_after_days}d, purge after ${policy.purge_after_days ?? "never"}, dry_run=${policy.dry_run}`);
        if (policy.exempt_collections.length > 0) {
          console.log(`Exempt: ${policy.exempt_collections.join(", ")}`);
        }
        if (Object.keys(policy.type_overrides).length > 0) {
          const overrides = Object.entries(policy.type_overrides)
            .map(([k, v]) => `${k}=${v === null ? "never" : v + "d"}`)
            .join(", ");
          console.log(`Type overrides: ${overrides}`);
        }
      } else {
        console.log("Policy: none configured");
      }
      break;
    }

    case "sweep": {
      const { values } = parseArgs({
        args: subArgs,
        options: { "dry-run": { type: "boolean", default: false } },
        allowPositionals: false,
      });
      const dryRun = values["dry-run"];

      const { loadVaultConfig } = await import("./config.ts");
      const config = loadVaultConfig();
      const policy = config.lifecycle;
      if (!policy) {
        die("No lifecycle policy configured (config.yaml, otherwise index.yml)");
        return;
      }

      const store = getStore();
      const candidates = store.getArchiveCandidates(policy);

      if (dryRun || policy.dry_run) {
        const closed = leftOutOf(store.db);
        const shown = candidates.filter(c => !includesName(closed, c.collection));
        noteLeftOut(closed);
        console.log(`Would archive ${candidates.length} document(s):`);
        for (const c of shown) {
          console.log(`  - ${c.collection}/${c.path} (${c.content_type}, modified ${c.modified_at.slice(0, 10)}, accessed ${c.last_accessed_at?.slice(0, 10) || "never"})`);
        }
        if (candidates.length === 0) console.log("  (none)");
        if (shown.length < candidates.length) console.log(`  - ${candidates.length - shown.length} in closed collections`);
        return;
      }

      // Archival only. ClawMem no longer physically deletes document rows from any code
      // path — see the retention note in src/store.ts. `purge_after_days` is inert.
      const archived = store.archiveDocuments(candidates.map(c => c.id));
      console.log(`Lifecycle sweep: archived ${archived} document(s). Nothing was deleted.`);
      if (policy.purge_after_days) {
        console.log(
          `  Note: purge_after_days=${policy.purge_after_days} is set but INERT — ClawMem no ` +
          `longer deletes rows. Archived docs stay restorable (clawmem lifecycle restore).`
        );
      }
      break;
    }

    case "restore": {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          query: { type: "string" },
          collection: { type: "string" },
          all: { type: "boolean", default: false },
        },
        allowPositionals: false,
      });

      const store = getStore();

      if (values.query) {
        noteLeftOut(leftOutOf(store.db));
        const results = store.searchArchived(values.query, 20);

        if (results.length === 0) {
          console.log("No archived documents match that query.");
          return;
        }

        const restored = store.restoreArchivedDocuments({ ids: results.map(r => r.id) });
        console.log(`Restored ${restored}:`);
        for (const r of results) {
          console.log(`  - ${r.collection}/${r.path} (archived ${r.archived_at?.slice(0, 10)})`);
        }
      } else if (values.collection) {
        leftOutOf(store.db, values.collection.split(",")); // naming a closed one is refused
        const restored = store.restoreArchivedDocuments({ collection: values.collection });
        console.log(`Restored ${restored} documents from collection "${values.collection}"`);
      } else if (values.all) {
        const restored = store.restoreArchivedDocuments({});
        console.log(`Restored ${restored} archived documents`);
      } else {
        die("Usage: clawmem lifecycle restore --query <term> | --collection <name> | --all");
      }
      break;
    }

    case "search": {
      const query = subArgs.join(" ").trim();
      if (!query) {
        die("Usage: clawmem lifecycle search <query>");
        return;
      }

      const store = getStore();
      noteLeftOut(leftOutOf(store.db));
      const results = store.searchArchived(query);

      if (results.length === 0) {
        console.log("No archived documents match that query.");
        return;
      }

      console.log(`Found ${results.length} archived document(s):\n`);
      for (const r of results) {
        console.log(`  [${r.score.toFixed(3)}] ${r.collection}/${r.path}`);
        console.log(`          ${r.title} (archived ${r.archived_at?.slice(0, 10)})`);
      }
      break;
    }

    default:
      die("Usage: clawmem lifecycle <status|sweep|search|restore>");
  }
}

// =============================================================================
// Cross-Session Reflection (E5)
// =============================================================================

async function cmdReflect(args: string[]) {
  const store = getStore();
  const days = parseInt(args[0] || "14");
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);

  // §51.1 D13: reflection is about when content was authored, not when it was filed
  const recentDocs = store.getDocumentsByType("decision", 50, { orderBy: "effective" })
    .filter(d => d.effectiveAt && d.effectiveAt >= cutoff.toISOString());

  if (recentDocs.length === 0) {
    console.log(`No decisions found in the last ${days} days.`);
    return;
  }

  console.log(`${c.bold}Reflection Report${c.reset} (last ${days} days, ${recentDocs.length} decisions)\n`);

  // Noun-phrase clustering: find recurring 2-3 word phrases across decisions
  const phrases = new Map<string, number>();
  const stopWords = new Set(["the", "that", "this", "with", "from", "have", "will", "been", "were", "they", "their", "what", "when", "which", "about", "into", "more", "some", "than", "them", "then", "very", "also", "just", "should", "would", "could", "does", "make", "like", "using", "used"]);

  for (const d of recentDocs) {
    const doc = store.findDocument(d.path);
    if ("error" in doc) continue;
    const body = store.getDocumentBody(doc) || "";
    const words = body.toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter(w => w.length > 3 && !stopWords.has(w));

    // M2: Ordered bigrams (preserve phrase direction)
    for (let i = 0; i < words.length - 1; i++) {
      const pair = `${words[i]!} ${words[i + 1]!}`;
      phrases.set(pair, (phrases.get(pair) || 0) + 1);
    }
    // Trigrams for better phrase capture
    for (let i = 0; i < words.length - 2; i++) {
      const triple = `${words[i]!} ${words[i + 1]!} ${words[i + 2]!}`;
      phrases.set(triple, (phrases.get(triple) || 0) + 1);
    }
  }

  // Report patterns appearing 3+ times (prefer longer phrases)
  const patterns = [...phrases.entries()]
    .filter(([, count]) => count >= 3)
    .sort((a, b) => {
      // Prefer trigrams over bigrams at same count
      const lenDiff = b[0].split(" ").length - a[0].split(" ").length;
      return b[1] - a[1] || lenDiff;
    })
    .slice(0, 20);

  if (patterns.length > 0) {
    console.log(`${c.bold}Recurring Themes:${c.reset}`);
    for (const [pair, count] of patterns) {
      console.log(`  ${c.green}[${count}x]${c.reset} ${pair}`);
    }
  } else {
    console.log("No recurring patterns found (threshold: 3+ occurrences).");
  }

  // Also report antipatterns
  const antiDocs = store.getDocumentsByType("antipattern", 10, { orderBy: "effective" })
    .filter(d => d.effectiveAt && d.effectiveAt >= cutoff.toISOString());

  if (antiDocs.length > 0) {
    console.log(`\n${c.bold}Recent Antipatterns (${antiDocs.length}):${c.reset}`);
    for (const d of antiDocs) {
      console.log(`  ${c.red}●${c.reset} ${d.title} (${d.effectiveAt?.slice(0, 10)})`);
    }
  }

  // Co-activation clusters
  const coActs = store.db.prepare(`
    SELECT doc_a, doc_b, count FROM co_activations
    WHERE count >= 3
    ORDER BY count DESC
    LIMIT 10
  `).all() as { doc_a: string; doc_b: string; count: number }[];

  if (coActs.length > 0) {
    console.log(`\n${c.bold}Strong Co-Activations (accessed together 3+ times):${c.reset}`);
    for (const ca of coActs) {
      console.log(`  ${c.cyan}[${ca.count}x]${c.reset} ${ca.doc_a} ↔ ${ca.doc_b}`);
    }
  }
}

// =============================================================================
// Memory Consolidation (E12)
// =============================================================================

async function cmdConsolidate(args: string[]) {
  const store = getStore();
  const dryRun = args.includes("--dry-run");
  const maxDocs = parseInt(args.find(a => /^\d+$/.test(a)) || "50");

  const leaveOut = leftOutOf(store.db);
  noteLeftOut(leaveOut);
  const closed = leaveOutSql("collection", leaveOut);

  // Find low-confidence documents that might be duplicates
  const candidates = store.db.prepare(`
    SELECT id, collection, path, title, hash, confidence, modified_at
    FROM documents
    WHERE active = 1 AND confidence < 0.4${closed.sql}
    ORDER BY confidence ASC
    LIMIT ?
  `).all(...closed.params, maxDocs) as { id: number; collection: string; path: string; title: string; hash: string; confidence: number; modified_at: string }[];

  if (candidates.length === 0) {
    console.log("No low-confidence documents to consolidate.");
    return;
  }

  console.log(`${c.bold}Consolidation Analysis${c.reset} (${candidates.length} candidates, confidence < 0.4)${dryRun ? " [DRY RUN]" : ""}\n`);

  let mergeCount = 0;

  for (const candidate of candidates) {
    // BM25 search with title as query to find similar docs
    const similar = store.searchFTS(candidate.title, 5);
    const candidateBody = store.getDocumentBody({ filepath: `clawmem://${candidate.collection}/${candidate.path}` } as any) || "";

    const matches = similar.filter(r => {
      if (r.filepath === `clawmem://${candidate.collection}/${candidate.path}`) return false;
      if (r.score < 0.7) return false;

      // M1: Require same collection
      const rCollection = r.collectionName;
      if (rCollection !== candidate.collection) return false;

      // M1: Require body similarity (Jaccard on word sets)
      const matchBody = r.body || "";
      if (matchBody.length === 0 || candidateBody.length === 0) return false;
      const wordsA = new Set(candidateBody.toLowerCase().split(/\s+/).filter(w => w.length > 3));
      const wordsB = new Set(matchBody.toLowerCase().split(/\s+/).filter(w => w.length > 3));
      if (wordsA.size === 0 || wordsB.size === 0) return false;
      let intersection = 0;
      for (const w of wordsA) { if (wordsB.has(w)) intersection++; }
      const jaccard = intersection / (wordsA.size + wordsB.size - intersection);
      if (jaccard < 0.4) return false;

      return true;
    });

    if (matches.length === 0) continue;

    const bestMatch = matches[0]!;
    console.log(`  ${c.yellow}Duplicate:${c.reset} ${candidate.collection}/${candidate.path} (conf: ${candidate.confidence.toFixed(2)})`);
    console.log(`  ${c.green}Keep:${c.reset}      ${bestMatch.displayPath} (score: ${bestMatch.score.toFixed(3)})`);

    if (!dryRun) {
      // Archive the lower-confidence duplicate
      store.archiveDocuments([candidate.id]);
      mergeCount++;
    }
    console.log();
  }

  console.log(`${dryRun ? "Would consolidate" : "Consolidated"}: ${mergeCount} document(s)`);
}

// =============================================================================
// Curate — automated maintenance (designed for cron/timer)
// =============================================================================

interface CuratorReport {
  timestamp: string;
  health: {
    active: number;
    archived: number;
    forgotten: number;
    pinned: number;
    snoozed: number;
    neverAccessed: number;
    embeddingBacklog: number;
    infrastructure: string;
  };
  sweep: { candidates: number };
  consolidation: { candidates: number };
  retrieval: { bm25Pass: boolean; topScore: number };
  collections: { total: number; orphaned: string[]; neverAccessedPct: number };
  actions: string[];
}

async function cmdDiary(args: string[]) {
  const subCmd = args[0];
  const subArgs = args.slice(1);

  switch (subCmd) {
    case "write": {
      const { values, positionals } = parseArgs({
        args: subArgs,
        options: {
          topic: { type: "string", short: "t", default: "general" },
          agent: { type: "string", short: "a", default: "user" },
        },
        allowPositionals: true,
      });

      const entry = positionals.join(" ");
      if (!entry) die("Usage: clawmem diary write <entry text> [-t topic] [-a agent-name]");

      const s = getStore();
      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10);
      const timeStr = now.toISOString().slice(11, 19).replace(/:/g, "");
      const ms = String(now.getMilliseconds()).padStart(3, "0");
      const diaryPath = `diary/${dateStr}-${timeStr}${ms}-${values.topic}.md`;
      const body = [
        "---",
        `title: "${entry.slice(0, 80).replace(/"/g, '\\"')}"`,
        `content_type: note`,
        `tags: [diary, ${values.topic}]`,
        `domain: "${values.agent}"`,
        "---",
        "",
        entry,
      ].join("\n");

      const result = s.saveMemory({
        collection: "_clawmem",
        path: diaryPath,
        title: entry.slice(0, 80),
        body,
        contentType: "note",
        confidence: 0.7,
        semanticPayload: `${diaryPath}::${entry}`,
      });

      console.log(`${c.green}✓${c.reset} Diary entry saved (${result.action}, doc #${result.docId})`);
      break;
    }

    case "read": {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          last: { type: "string", short: "n", default: "10" },
          agent: { type: "string", short: "a" },
        },
        allowPositionals: false,
      });

      const limit = parseInt(values.last || "10", 10);
      const s = getStore();
      refuseOwnCollection(s.db);

      const rows = s.db.prepare(`
        SELECT d.id, d.path, d.title, d.modified_at as modifiedAt, d.domain,
               c.doc as body
        FROM documents d
        JOIN content c ON c.hash = d.hash
        WHERE d.active = 1 AND d.collection = '_clawmem' AND d.path LIKE 'diary/%'
        ${values.agent ? "AND d.domain = ?" : ""}
        ORDER BY d.modified_at DESC
        LIMIT ?
      `).all(...(values.agent ? [values.agent, limit] : [limit])) as any[];

      if (rows.length === 0) {
        console.log("No diary entries found.");
        break;
      }

      console.log(`${c.bold}Diary${c.reset} (${rows.length} entries)\n`);
      for (const row of rows) {
        const agent = row.domain ? ` [${row.domain}]` : "";
        console.log(`${c.dim}${row.modifiedAt.slice(0, 16)}${c.reset}${agent} ${row.title}`);
      }
      break;
    }

    default:
      console.log(`Usage:
  clawmem diary write <entry> [-t topic] [-a agent]   Write diary entry
  clawmem diary read [-n limit] [-a agent]            Read recent entries`);
  }
}

async function cmdCurate(_args: string[]) {
  const s = getStore();
  const report: CuratorReport = {
    timestamp: new Date().toISOString(),
    health: { active: 0, archived: 0, forgotten: 0, pinned: 0, snoozed: 0, neverAccessed: 0, embeddingBacklog: 0, infrastructure: "healthy" },
    sweep: { candidates: 0 },
    consolidation: { candidates: 0 },
    retrieval: { bm25Pass: false, topScore: 0 },
    collections: { total: 0, orphaned: [], neverAccessedPct: 0 },
    actions: [],
  };

  console.log(`${c.bold}ClawMem Curator${c.reset} — ${new Date().toISOString().slice(0, 10)}\n`);

  // Phase 0: Health snapshot
  try {
    const stats = s.getLifecycleStats();
    const status = s.getStatus();
    report.health = {
      active: stats.active,
      archived: stats.archived,
      forgotten: stats.forgotten,
      pinned: stats.pinned,
      snoozed: stats.snoozed,
      neverAccessed: stats.neverAccessed,
      embeddingBacklog: status.needsEmbedding,
      infrastructure: "healthy",
    };
    console.log(`  Documents: ${stats.active} active, ${stats.archived} archived, ${stats.forgotten} forgotten`);
    console.log(`  Pinned: ${stats.pinned} | Snoozed: ${stats.snoozed} | Never accessed: ${stats.neverAccessed}`);
    console.log(`  Embedding backlog: ${status.needsEmbedding}`);
    if (status.needsEmbedding > 0) {
      report.actions.push(`${status.needsEmbedding} documents need embedding`);
    }
  } catch (err) {
    console.log(`  ${c.red}Health snapshot failed:${c.reset} ${err}`);
    report.health.infrastructure = "error";
  }

  // Phase 1: Doctor (infrastructure)
  try {
    let issues = 0;
    const collections = collectionsList();
    for (const col of collections) {
      if (!existsSync(col.path)) {
        report.collections.orphaned.push(col.name);
        issues++;
      }
    }
    report.collections.total = collections.length;
    if (issues > 0) {
      report.health.infrastructure = `${issues} issue(s)`;
      report.actions.push(`${issues} orphaned collection(s): ${report.collections.orphaned.join(", ")}`);
    }
    console.log(`  Infrastructure: ${issues === 0 ? `${c.green}healthy${c.reset}` : `${c.yellow}${issues} issue(s)${c.reset}`}`);
  } catch (err) {
    console.log(`  ${c.red}Doctor failed:${c.reset} ${err}`);
  }

  // Phase 2: Lifecycle sweep (dry-run)
  console.log();
  try {
    const { loadVaultConfig } = await import("./config.ts");
    const config = loadVaultConfig();
    if (config.lifecycle) {
      const candidates = s.getArchiveCandidates(config.lifecycle);
      report.sweep.candidates = candidates.length;
      console.log(`  Sweep: ${candidates.length} archive candidate(s) [dry-run]`);
      if (candidates.length > 0) {
        report.actions.push(`${candidates.length} documents eligible for archival`);
      }
    } else {
      console.log(`  Sweep: no lifecycle policy configured`);
    }
  } catch (err) {
    console.log(`  ${c.red}Sweep failed:${c.reset} ${err}`);
  }

  // Phase 3: Consolidation (dry-run)
  try {
    const candidates = s.db.prepare(`
      SELECT id, collection, path, title, hash, confidence
      FROM documents WHERE active = 1 AND confidence < 0.4
      ORDER BY confidence ASC LIMIT 50
    `).all() as { id: number; collection: string; path: string; title: string; hash: string; confidence: number }[];

    let dupes = 0;
    for (const candidate of candidates) {
      const similar = s.searchFTS(candidate.title, 5);
      const candidateBody = s.getDocumentBody({ filepath: `clawmem://${candidate.collection}/${candidate.path}` } as any) || "";
      for (const r of similar) {
        if (r.filepath === `clawmem://${candidate.collection}/${candidate.path}`) continue;
        if (r.score < 0.7 || r.collectionName !== candidate.collection) continue;
        const matchBody = r.body || "";
        if (!matchBody || !candidateBody) continue;
        const wordsA = new Set(candidateBody.toLowerCase().split(/\s+/).filter(w => w.length > 3));
        const wordsB = new Set(matchBody.toLowerCase().split(/\s+/).filter(w => w.length > 3));
        if (wordsA.size === 0 || wordsB.size === 0) continue;
        let intersection = 0;
        for (const w of wordsA) { if (wordsB.has(w)) intersection++; }
        const jaccard = intersection / (wordsA.size + wordsB.size - intersection);
        if (jaccard >= 0.4) { dupes++; break; }
      }
    }
    report.consolidation.candidates = dupes;
    console.log(`  Consolidation: ${dupes} duplicate candidate(s) [dry-run]`);
    if (dupes > 0) {
      report.actions.push(`${dupes} duplicate documents found — run \`clawmem consolidate\` to review`);
    }
  } catch (err) {
    console.log(`  ${c.red}Consolidation check failed:${c.reset} ${err}`);
  }

  // Phase 4: Retrieval probe (BM25)
  try {
    const results = s.searchFTS("architecture decision", 3);
    const topScore = results[0]?.score || 0;
    report.retrieval.bm25Pass = results.length > 0 && topScore > 0.3;
    report.retrieval.topScore = topScore;
    console.log(`  Retrieval: ${report.retrieval.bm25Pass ? `${c.green}OK${c.reset}` : `${c.red}DEGRADED${c.reset}`} (BM25 top=${topScore.toFixed(3)})`);
    if (!report.retrieval.bm25Pass) {
      report.actions.push("Retrieval degraded — BM25 probe returned no strong results");
    }
  } catch (err) {
    console.log(`  ${c.red}Retrieval probe failed:${c.reset} ${err}`);
    report.actions.push("Retrieval probe failed");
  }

  // Phase 5: Collection hygiene
  try {
    const naPct = report.health.active > 0
      ? Math.round((report.health.neverAccessed / report.health.active) * 100)
      : 0;
    report.collections.neverAccessedPct = naPct;
    if (naPct > 30) {
      report.actions.push(`${report.health.neverAccessed} documents never accessed (${naPct}%) — consider review`);
    }
  } catch {
    // non-critical
  }

  // Write report
  const reportPath = pathResolve(process.env.HOME || "~", ".cache", "clawmem", "curator-report.json");
  try {
    mkdirSync(pathResolve(reportPath, ".."), { recursive: true });
    Bun.write(reportPath, JSON.stringify(report, null, 2));
    console.log(`\n  Report: ${reportPath}`);
  } catch (err) {
    console.log(`  ${c.red}Failed to write report:${c.reset} ${err}`);
  }

  // Summary
  console.log();
  if (report.actions.length === 0) {
    console.log(`${c.green}No actions needed.${c.reset}`);
  } else {
    console.log(`${c.bold}Actions (${report.actions.length}):${c.reset}`);
    for (const a of report.actions) {
      console.log(`  ${c.yellow}→${c.reset} ${a}`);
    }
  }
}

function printHelp() {
  console.log(`
${c.bold}ClawMem${c.reset} - Hybrid Agent Memory

${c.bold}Setup:${c.reset}
  clawmem init                         Initialize ClawMem
  clawmem bootstrap <path> [--name N]  One-command setup (init+add+update+embed+hooks+mcp)
  clawmem collection add <path> --name <name>
  clawmem collection list
  clawmem collection remove <name>     Forget the collection in config.yaml (does NOT delete indexed rows)
  clawmem collection close <name>      Close it: searches leave it out, naming it is refused (exit 3)
  clawmem collection open <name>       Take that back
  clawmem setup hooks [--remove]       Install/remove Claude Code hooks
  clawmem setup mcp [--remove]         Register/remove MCP in ~/.claude.json
  clawmem setup openclaw [--link] [--remove]   Install/remove ClawMem as OpenClaw memory plugin
  clawmem install-service [--enable]   Install systemd watcher service

${c.bold}Indexing:${c.reset}
  clawmem update [--pull] [--embed]    Re-scan collections (--embed auto-embeds)
  clawmem mine <dir> [-c name] [--embed] [--synthesize]  Import conversation exports (Claude, ChatGPT, Slack); --synthesize runs post-import LLM fact extraction; preserves per-exchange authored_at
  clawmem mine <dir> -c name --backfill-dates [--apply]  Derive authored_at for already-mined docs from source transcripts (metadata-only; dry-run without --apply)
  clawmem embed [-f] [--lenient]       Generate fragment embeddings (exits 1 on failed fragments; --lenient exits 0)
  clawmem reindex [--force] [--enrich]  Full re-index (--enrich: run entity extraction + links on all docs)
  clawmem backfill-meta [--apply] [-c name] [--limit N]  Fill description/keywords from source frontmatter for older rows and queue them for re-embed (dry-run without --apply)
  clawmem watch                        File watcher daemon
  clawmem status                       Show index status

${c.bold}Search:${c.reset}
  clawmem search <query> [-n N] [-c col[,col]]   BM25 keyword search
  clawmem vsearch <query> [-n N] [-c col[,col]] [--fail-on-empty]  Vector similarity
  clawmem query <query> [-n N] [-c col[,col]] [--no-rerank] [--fail-on-empty]  Hybrid + rerank (best)
    -c/--collection fences retrieval to the named collection(s). Without it,
    a session focus (clawmem focus set <collection>) auto-scopes to that
    collection when the focus topic names one.

${c.bold}Eval:${c.reset}
  clawmem eval run --gold <file.jsonl> [--limit N] [--audited] [--out DIR] [--db <snapshot>]  Replay gold-labeled queries through the live pipeline (J_doc/recall/MRR); exits 1 when the trust gate fails

${c.bold}Memory:${c.reset}
  clawmem list [-n/--limit N] [-c col]  Browse recent documents (--json for machine output)
  clawmem budget [--session ID]        Token utilization
  clawmem log [--last N]               Session history
  clawmem profile                      Show user profile
  clawmem profile rebuild              Force profile rebuild
  clawmem focus set <topic> [--session-id ID]   Set per-session focus topic (steers context-surfacing; auto-scopes retrieval when topic names a collection)
  clawmem focus show [--session-id ID]          Show current focus topic
  clawmem focus clear [--session-id ID]         Clear focus topic

${c.bold}Hooks:${c.reset}
  clawmem hook <name>                  Run hook (stdin JSON)
  clawmem surface --context --stdin    IO6a: pre-prompt context injection
  clawmem surface --bootstrap --stdin  IO6b: per-session bootstrap injection

${c.bold}Lifecycle:${c.reset}
  clawmem lifecycle status             Show lifecycle stats + policy
  clawmem lifecycle sweep [--dry-run]  Archive stale docs per policy
  clawmem lifecycle search <query>     Search archived docs (FTS, no restore)
  clawmem lifecycle restore --query Q  Restore archived docs by keyword
  clawmem lifecycle restore --collection N  Restore by collection
  clawmem lifecycle restore --all      Restore all archived docs

${c.bold}Intelligence:${c.reset}
  clawmem reflect [days]               Cross-session pattern analysis
  clawmem consolidate [--dry-run]      Merge duplicate low-confidence docs
  clawmem curate                       Automated maintenance (health, sweep, dedup, hygiene)
  clawmem diary write <entry> [-t topic]  Write a diary entry (for non-hooked environments)
  clawmem diary read [-n N] [-a agent]    Read recent diary entries

${c.bold}Integration:${c.reset}
  clawmem mcp                          Start stdio MCP server
  clawmem serve [--port 7438] [--host 127.0.0.1]  Start HTTP REST API server
  clawmem update-context               Regenerate all directory CLAUDE.md files
  clawmem doctor                       Full health check
  clawmem doctor --clear-taint [--sample N]
                                       Clear embed geometry taint on evidence (lease + canary + N sampled vectors, default 200)
  clawmem backup [--dest <dir>] [--keep <n>]  Snapshot the index (VACUUM INTO), prune to <n> (default 7)
  clawmem rerank-health [--json]       Probe reranker discrimination (exit 1 if degenerate)
  clawmem vec-compact [--dry-run] [--json] [-c col]...
                                       Rewrite vectors_vec in collection-clustered order (fewer chunks per scoped search); --dry-run is read-only
  clawmem migrate causal-witnesses --preflight [--out <manifest.json>]
                                       Census unresolved pre-cut causal edges (run before CLAWMEM_CAUSAL_WRITER=on)
  clawmem migrate causal-witnesses --resolve-unmaterializable keep-weight|retire-edge
      --manifest <file> --edge <src>:<tgt> [--note <text>] [--apply]
                                       Resolve an explicitly selected unresolved edge (manifest-bound)
  clawmem migrate causal-witnesses --restore-edge <src>:<tgt> [--apply]
                                       Restore a retired causal edge from the archive (fail-closed)
  clawmem causal-audit [--limit N] [--run <run_key>] [--json]
                                       Inspect causal writer runs/events (shadow calibration)

${c.bold}Options:${c.reset}
  -n, --num <N>        Number of results
  -c, --collection     Filter by collection
  --json               JSON output
  --min-score <N>      Minimum score threshold
  -f, --force          Force re-embed/reindex all
  --force-geometry     Override a failing embed geometry-canary preflight
  --recalibrate-canary Replace the stored canary baseline (first-healthy otherwise)
  --lenient            embed: exit 0 even when some fragments failed (back-compat)
  --no-rerank          query: fusion order, the reranker is not called
  --fail-on-empty      vsearch/query: exit 2 when the search returns zero results
                       (opt-in; the default stays exit 0 so existing callers under
                       'set -e' are unaffected)
  --pull               Run update commands before indexing
`);
}

main().catch(err => {
  if (err instanceof ClosedCollectionError) {
    console.error(`${c.red}Error:${c.reset} ${err.message}`);
    process.exit(err.exitCode);
  }
  console.error(err);
  process.exit(1);
});
