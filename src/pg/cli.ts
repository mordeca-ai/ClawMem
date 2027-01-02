#!/usr/bin/env bun
/**
 * `bun src/pg/cli.ts <migrate|reindex|status>` — the PG-path entry point
 * (master-harness-vn4rz.7).
 *
 * Deliberately a SEPARATE entry point from src/clawmem.ts: the PG path is
 * additive and must not be reachable by accident from the sqlite CLI while both
 * writers coexist (ADR-0162 §6).
 */

import { applyMigrations } from "./migrate.ts";
import { closePool, withClient } from "./client.ts";
import { resolvePgConfig } from "./config.ts";
import { isVault, type Vault } from "./vaults.ts";
import { formatReindexSummaryLine, reindex } from "./reindex.ts";
import { pgSearchVec } from "./search.ts";
import { retrieveCli } from "./retrieve.ts";
import {
  assertSchemaGeometry, CONTENT_GC_DEFAULTS, gcOrphanedContent, getVecModels, type ContentGcResult,
  type DocTierReconcileResult,
} from "./write.ts";
import {
  classifyOriginCollection, dropLegacyDocumentRows, dropPartitionsBefore, listPartitions,
  loadOriginCollection,
} from "./origin.ts";
import { resolvePgCollectionScope } from "./focus-scope.ts";
import { defaultSqlitePath, syncOriginLifecycle } from "./origin-lifecycle.ts";
import { listCollections } from "../collections.ts";
import { formatFrontmatterVocab } from "../indexer.ts";
import { errorText, headerCounts, headerText, hidesNames, installOutputGate, workingOn } from "./output-gate.ts";

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function printContentGc(r: ContentGcResult | { skipped: string }): void {
  if ("skipped" in r) {
    console.log(`content gc SKIPPED: ${r.skipped}`);
    return;
  }
  console.log(
    `content gc (${r.vault}${r.dryRun ? ", DRY RUN" : ""}): eligible ${r.eligibleContent} content / ` +
    `${r.eligibleVectors} vectors, within grace ${r.withinGraceContent}, deleted ` +
    `${r.contentDeleted} content / ${r.vectorsDeleted} vectors in ${r.batches} batch(es)` +
    (r.capped ? ", CAPPED (run again to continue)" : ""),
  );
}

/** One line per vault: what the doc_tier self-heal repaired (master-harness-vn4rz.77). */
function printDocTierReconcile(r: DocTierReconcileResult | { vault: Vault; skipped: string }): void {
  if ("skipped" in r) {
    console.log(`doc_tier reconcile (${r.vault}) SKIPPED: ${r.skipped}`);
    return;
  }
  console.log(
    `doc_tier reconcile (${r.vault}): marked true ${r.markedTrue}, marked false ` +
    `${r.markedFalse} in ${r.wallClockMs}ms`,
  );
}

/**
 * Which vault the command targets (master-harness-0ynkd). Defaults to "sfw" so
 * every existing invocation is byte-identical; `--vault nsfw` reads the
 * CLAWMEM_PG_NSFW_* namespace instead. Deliberately NOT inferred from anything:
 * pointing a migration at the wrong database is exactly the class of mistake
 * this bead is closing, so the operator says it out loud.
 */
function vaultFlag(argv: string[]): Vault {
  const raw = flagValue(argv, "--vault");
  if (raw === undefined) return "sfw";
  if (!isVault(raw)) {
    throw new Error(`--vault must be "sfw" or "nsfw", got ${JSON.stringify(raw)}`);
  }
  return raw;
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  // `retrieve` (master-harness-2wx75 slice 7) is dispatched BEFORE the shared
  // vault/config resolution below: its contract is ONE JSON object on stdout
  // even when config resolution fails, so it owns its own flag parsing and
  // error mapping (src/pg/retrieve.ts). It also spells the sfw vault "public".
  if (cmd === "retrieve") {
    process.exit(await retrieveCli(argv));
  }
  // `gc` (master-harness-vn4rz.49) is SFW-only by construction: the nsfw vault
  // is refused here, before any config is resolved or a pool opened, and again
  // inside gcOrphanedContent.
  if (cmd === "gc") {
    const v = vaultFlag(argv);
    const num = (name: string) => {
      const raw = flagValue(argv, name);
      return raw === undefined ? undefined : Number(raw);
    };
    const r = await gcOrphanedContent({
      vault: v,
      dryRun: argv.includes("--dry-run"),
      batchSize: num("--batch-size"),
      maxBatches: num("--max-batches"),
      graceSeconds: num("--grace-seconds"),
    });
    printContentGc(r);
    await closePool();
    return;
  }
  // `origin-classify` (master-harness-vn4rz.66) touches NO database, so it is
  // dispatched before any PG config is resolved: it must run (and prove its
  // routing) on a host with no vault connection configured at all.
  if (cmd === "origin-classify") {
    const name = flagValue(argv, "--collection");
    if (!name) throw new Error("origin-classify requires --collection <name>");
    const c = listCollections().find(x => x.name === name);
    if (!c) throw new Error(`no collection ${name} in the clawmem index config`);
    const r = classifyOriginCollection({ collection: c.name, root: c.path, pattern: c.pattern });
    // CONTENT-FREE: session keys, chunk basenames, signal ids, counts, hashes.
    // Never a title, a body line or a directory path.
    if (argv.includes("--json")) {
      console.log(JSON.stringify(r, null, 2));
    } else {
      for (const s of r.sessions) {
        console.log(
          `${s.session}  vault=${s.vault} docs=${s.docs} ` +
          `private=${s.private.join(",") || "-"} ambiguous=${s.ambiguous.join(",") || "-"}`);
        for (let i = 0; i < s.chunks.length; i++) console.log(`    ${s.chunks[i]}  ${s.hashes[i]}`);
      }
      const t = r.totals;
      console.log(
        `${r.collection}: ${t.files} file(s), ${t.sessions} session(s) -- nsfw ${t.nsfwSessions} ` +
        `session(s) / ${t.nsfwDocs} doc(s), sfw ${t.sfwSessions} session(s) / ${t.sfwDocs} doc(s), ` +
        `${t.ambiguousSessions} sfw session(s) with ambiguous signals (reported, not routed)`);
    }
    return;
  }
  const vault = vaultFlag(argv);
  const cfg = resolvePgConfig(vault);

  switch (cmd) {
    case "origin-lifecycle-sync": {
      const name = flagValue(argv, "--collection");
      if (!name) throw new Error("origin-lifecycle-sync requires --collection <name>");
      const result = await syncOriginLifecycle(name, flagValue(argv, "--sqlite-db") ?? defaultSqlitePath(), vault);
      console.log(`${name}: lifecycle sync ${result.sourceRows} source rows, ${result.changedRows} PG rows changed (${vault})`);
      break;
    }
    case "migrate": {
      const r = await applyMigrations(undefined, vault);
      console.log(`vault:   ${vault}`);
      console.log(`target:  ${cfg.safeLabel}`);
      console.log(`applied: ${r.applied.length ? r.applied.join(", ") : "(none)"}`);
      console.log(`already: ${r.skipped.length ? r.skipped.join(", ") : "(none)"}`);
      break;
    }
    case "status": {
      await withClient(vault, async c => {
        const dim = await assertSchemaGeometry(c);
        const models = await getVecModels(c);
        const { rows } = await c.query<{ collection: string; n: string }>(
          "SELECT collection, count(*)::text AS n FROM documents WHERE active GROUP BY 1 ORDER BY 1",
        );
        console.log(`vault:      ${vault}`);
        console.log(`target:     ${cfg.safeLabel}`);
        console.log(`embed dim:  ${dim}`);
        console.log(`vec models: ${models.length ? models.join(", ") : "(none embedded yet)"}`);
        for (const r of rows) console.log(`  ${r.collection.padEnd(28)} ${r.n.padStart(7)}`);
      });
      break;
    }
    // -------------------------------------------------------------------
    // READ PATH (master-harness-2wx75). Exercises the vector arm end to end:
    // embed the query with the SAME formatting the write path used, fence on
    // model identity, ANN over content_vectors, join documents.
    // -------------------------------------------------------------------
    case "search": {
      const q = flagValue(argv, "--query");
      if (!q) throw new Error("search requires --query <text>");
      const cols = flagValue(argv, "--collection");
      const limitRaw = flagValue(argv, "--limit");
      const timeoutRaw = flagValue(argv, "--timeout-ms");
      await withClient(vault, async c => {
        const results = await pgSearchVec(c, q, {
          collections: resolvePgCollectionScope(
            cols ? cols.split(",").map(s => s.trim()) : undefined,
            listCollections().map(x => x.name),
          ),
          limit: limitRaw ? Number(limitRaw) : undefined,
          timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
        });
        console.log(`vault:  ${vault}`);
        console.log(`target: ${cfg.safeLabel}`);
        console.log(`query:  ${q}`);
        console.log(`results: ${results.length}`);
        for (const r of results) {
          console.log(
            `  ${r.score.toFixed(4)}  ${r.displayPath}` +
            (r.fragmentLabel ? `  [${r.fragmentType ?? "?"}: ${r.fragmentLabel}]` : ""),
          );
          console.log(`          ${r.filepath}  docid=${r.docid} pos=${r.chunkPos ?? 0}`);
        }
      });
      break;
    }
    case "reindex": {
      const gcLines: (ContentGcResult | { skipped: string })[] = [];
      const tierLines: Parameters<typeof printDocTierReconcile>[0][] = [];
      const cols = flagValue(argv, "--collection");
      const limitRaw = flagValue(argv, "--limit");
      const stats = await reindex({
        collections: cols ? cols.split(",").map(s => s.trim()) : undefined,
        limit: limitRaw ? Number(limitRaw) : undefined,
        skipEmbed: argv.includes("--no-embed"),
        // EMBED-INCREMENTAL is the default (master-harness-vn4rz.86): a hash the
        // vault already holds a complete vector set for is not re-embedded.
        // --reembed restores the full re-embed, for after a splitter / embed
        // input format / model change.
        reembed: argv.includes("--reembed"),
        // Two-directional convergence is the DEFAULT (master-harness-vn4rz.41);
        // --no-sweep is the opt-out, never the other way around.
        sweep: !argv.includes("--no-sweep"),
        embedBatchSize: argv.includes("--batch-size") ? Number(flagValue(argv, "--batch-size")) : undefined,
        gc: !argv.includes("--no-gc"),
        onContentGc: r => gcLines.push(r),
        onDocTierReconcile: r => tierLines.push(r),
        onProgress: m => console.log(m),
      });
      for (const s of stats) await workingOn(s.collection, () => {
        console.log(formatReindexSummaryLine(s));
        // NEVER SILENTLY SKIP. A one-directional run that says nothing about
        // being one-directional is the vn4rz.41 defect wearing a green run as
        // camouflage, so the reason is always printed when there is one.
        if (s.sweepSkippedReason !== null) {
          console.log(`  sweep SKIPPED: ${s.sweepSkippedReason}`);
        }
        // Same channel and same reason as the three reports below: a row the
        // sweep retired must be answerable from the summary, by path.
        if (s.deactivatedPaths.length > 0) {
          console.log(
            `  deactivated: ${s.deactivatedPaths.length} document(s) whose source file ` +
            `was ABSENT from the walk were set active=false (soft — the rows and their ` +
            `vectors are retained, and a file that returns reactivates on the next run):`,
          );
          for (const path of s.deactivatedPaths) console.log(`    ${path}`);
        }
        // Reported HERE, in the reindex summary, and deliberately NOT in
        // `clawmem status` / `pg status` (master-harness-vn4rz.34). Both status
        // verbs are pure reads of stored row state; "this document's frontmatter
        // did not parse" is a SCAN-TIME fact with no column behind it. Surfacing
        // it there would mean either a schema migration to persist it, or turning
        // a cheap status read into a full filesystem walk of every collection.
        // Neither is warranted for a signal whose natural moment is the scan that
        // produced it — which is also why contentTypeRetagBacklog below reports
        // here rather than inventing a second channel.
        // Same channel, same reason as the two reports below: a file the scan
        // silently dropped is as much a defect as one whose parse it silently
        // swallowed (master-harness-vn4rz.7 pass D). Reported even though it is
        // the EXPECTED steady state — the number going to zero on a collection
        // that used to report one is itself the signal.
        const skipped = Object.entries(s.skippedOutOfScope);
        if (skipped.length > 0) {
          console.log(
            `  out of default scope: ${skipped.length} file(s) matched the glob but ` +
            `were NOT indexed (master-harness ADR-0071 — leading '_' segments such as ` +
            `_superseded/ / _reviews/, dotted segments, and EXCLUDED_DIRS):`,
          );
          for (const [path, why] of skipped) console.log(`    ${path}: ${why}`);
        }
        const fmFailures = Object.entries(s.frontmatterParseFailures);
        if (fmFailures.length > 0) {
          console.log(
            `  UNPARSEABLE FRONTMATTER: ${fmFailures.length} document(s) — metadata ` +
            `(title/description/tags/domain/workstream) was DROPPED, content_type was ` +
            `INFERRED from the filename, and the raw YAML was embedded as body prose:`,
          );
          for (const [path, msg] of fmFailures) console.log(`    ${path}: ${headerText(msg)}`);
        }
        // The silent sibling of the line above (master-harness-wzwh8): the block
        // parsed, but under keys the indexer never reads, so the title fell back
        // to the first heading and content_type to filename inference.
        const vocabLine = formatFrontmatterVocab(s.frontmatterVocab);
        if (vocabLine) console.log(`  ${vocabLine}`);
        const backlog = Object.entries(s.contentTypeRetagBacklog);
        if (backlog.length > 0) {
          console.log(
            `  retag backlog (content_type outside the closed ADR-0058 enum, ` +
            `stored as 'unknown' with the raw value in content_type_raw): ` +
            headerCounts(s.contentTypeRetagBacklog),
          );
        }
      });
      for (const g of gcLines) printContentGc(g);
      for (const t of tierLines) printDocTierReconcile(t);
      break;
    }
    // ---------------------------------------------------------------------
    // ORIGIN TIER (master-harness-vn4rz.8) — the ONE sanctioned copy path.
    // Kept as its own verb rather than folded into `reindex` precisely so the
    // copy/reindex boundary is visible at the command line: `reindex` may never
    // copy, `origin-load` may never reindex.
    // ---------------------------------------------------------------------
    case "origin-load": {
      const name = flagValue(argv, "--collection");
      if (!name) throw new Error("origin-load requires --collection <name>");
      const c = listCollections().find(x => x.name === name);
      if (!c) throw new Error(`no collection ${name} in the clawmem index config`);
      const limitRaw = flagValue(argv, "--limit");
      const s = await loadOriginCollection({
        collection: c.name, root: c.path, pattern: c.pattern,
        frontmatterMap: c.frontmatter_map,
        month: flagValue(argv, "--month"),
        limit: limitRaw ? Number(limitRaw) : undefined,
        skipEmbed: argv.includes("--no-embed"),
        embedBatchSize: argv.includes("--batch-size")
          ? Number(flagValue(argv, "--batch-size")) : undefined,
        vault,
        full: argv.includes("--full"),
        dryRun: argv.includes("--dry-run"),
        onProgress: m => console.log(m),
      });
      // A dry run opens its first line with other words, so that a caller which
      // looks for the summary of a load never takes it for one.
      if (s.delta?.dryRun) console.log(
        `DRY RUN ${s.collection}: ${s.filesSeen} files seen, nothing written, ` +
        `${(s.wallClockMs / 1000).toFixed(1)}s`);
      else console.log(
        `${s.collection}: ${s.recordsWritten} records written of ${s.filesSeen} seen, ` +
        `${s.hashesAlreadyEmbedded} hashes already embedded (not re-embedded), ` +
        `${s.fragmentsEmbedded} fragments embedded, ${s.embedFailures} embed failures, ` +
        `${(s.wallClockMs / 1000).toFixed(1)}s`);
      // Counts only (master-harness-vn4rz.163): what the comparison found.
      if (s.delta) {
        const d = s.delta, w = d.written;
        console.log(
          `  ${d.unchanged} unchanged; ${d.dryRun ? "would write" : "written"}: ${w.new} new, ` +
          `${w.textChanged} text changed, ${w.valuesChanged} values changed, ` +
          `${w.movedToPrivate} moved to private, ${w.severalRows} with several rows for one path, ` +
          `${w.vectorsMissing} vectors missing, ${w.textMissing} text missing, ` +
          `${w.unreadable} not readable at first; ${d.leftOut} left out (--month, --limit)`);
        const cols = Object.entries(d.changedColumns).sort();
        if (cols.length) console.log(`  columns that differ: ${cols.map(([k, v]) => `${k}=${v}`).join(", ")}`);
        console.log(
          `  private documents with a copy in the open database: ${d.openCopies}, ` +
          `open rows of private sessions without a file: ${d.openRowsWithoutFile}; ` +
          `files read in ${(d.readMs / 1000).toFixed(1)}s, compared in ${(d.compareMs / 1000).toFixed(1)}s`);
      } else console.log("  full load: every file written, nothing compared");
      // Always printed: above 0 the caller must come back (tools/clawmem-pg-reindex reads it).
      console.log(`  ${s.leftForNextRun} left for the next run (not readable, or changed while this one ran)`);
      if (s.openCopiesLeft !== null)
        console.log(`  ${s.openCopiesLeft} copies of private sessions left in the open database`);
      if (s.keptPrivateSessions > 0)
        console.log(`  ${s.keptPrivateSessions} session(s) kept private because the private database holds them, not because of their files`);
      console.log("  per-partition:");
      for (const [k, v] of Object.entries(s.perMonth).sort())
        console.log(`    ${k.padEnd(32)} ${String(v).padStart(7)}`);
      // ALWAYS printed, including when it is zero. The DEFAULT partition is a
      // monitored number, not a catch-all nobody revisits (migration 004,
      // DESIGN DECISION (b)); a reader of a green run has to see the count.
      console.log(
        `  DEFAULT partition (origin_documents_unassigned): ${s.unassigned} record(s) ` +
        `with no resolvable authored_at`);
      if (!s.delta?.dryRun) for (const p of s.unassignedPaths) console.log(`    ${p}`);
      const backlog = Object.entries(s.recordTypeBacklog);
      console.log(
        `  record_type outside the closed origin vocabulary: ` +
        (backlog.length ? headerCounts(s.recordTypeBacklog) : "(none)") +
        ` -- stored as 'unknown' with the raw value in record_type_raw`);
      // ALWAYS printed, zeros included (master-harness-vn4rz.66): counts only,
      // never a path or a matched string. All zero means the collection is not
      // content-classified or the vault was given explicitly as nsfw.
      const rr = s.sfwResidueRemoved;
      console.log(
        `  content classification: ${s.classifiedNsfwDocs} doc(s) in ${s.classifiedNsfwSessions} ` +
        `session(s) routed nsfw; ${s.ambiguousSessions} sfw session(s) with ambiguous signals ` +
        `(reported, not routed)`);
      console.log(
        `  sfw residue removed: ${rr.originRows} origin row(s), ${rr.contentRows} content row(s), ` +
        `${rr.vectorRows} vector row(s)`);
      break;
    }
    case "origin-partitions": {
      for (const p of await listPartitions(vault)) {
        console.log(
          `${p.partition_name.padEnd(32)} ${p.is_default ? "DEFAULT" : p.bound_expr}  ` +
          `${(Number(p.total_bytes) / 1048576).toFixed(1)} MiB`);
      }
      break;
    }
    case "origin-drop-legacy": {
      const name = flagValue(argv, "--collection");
      if (!name) throw new Error("origin-drop-legacy requires --collection <name>");
      const apply = argv.includes("--apply");
      const r = await dropLegacyDocumentRows(name, vault, { apply });
      console.log(
        `${name}: ${r.inDocuments} rows in documents, ${r.inOrigin} in origin_documents, ` +
        `${r.missing} unmatched. ${apply ? `DELETED ${r.deleted}` : "DRY RUN (pass --apply)"}`);
      break;
    }
    case "origin-retention": {
      const before = flagValue(argv, "--before");
      if (!before) throw new Error("origin-retention requires --before YYYY-MM-DD");
      const apply = argv.includes("--apply");
      const r = await dropPartitionsBefore(before, vault, { apply });
      console.log(`cutoff ${before} -- DETACH + DROP (never a DELETE sweep)`);
      console.log(`  detach mode: ${r.detachMode} -- ${r.detachModeReason}`);
      console.log(`  ${apply ? "dropped" : "would drop"}: ${r.dropped.join(", ") || "(none)"}`);
      console.log(`  kept:    ${r.kept.join(", ") || "(none)"}`);
      console.log(
        `  refused (DEFAULT partition has no upper bound; dropping it is unbounded ` +
        `data loss, never retention): ${r.refusedDefault.join(", ") || "(none)"}`);
      if (!apply) console.log("  DRY RUN -- pass --apply to execute");
      break;
    }
    default:
      console.error(
        "usage: bun src/pg/cli.ts <migrate|status|reindex|search|retrieve|origin-load|origin-lifecycle-sync|origin-classify|origin-partitions|" +
        "origin-drop-legacy|origin-retention|gc> [--vault sfw|nsfw] " +
        "[--collection a,b] [--limit N] [--no-embed] [--reembed] [--no-sweep] [--month YYYY-MM] " +
        "[--before DATE] [--apply] [--query TEXT] [--timeout-ms N] [--no-gc] [origin-classify: --json] " +
        `[gc: --dry-run --batch-size N (${CONTENT_GC_DEFAULTS.batchSize}) ` +
        `--max-batches N (${CONTENT_GC_DEFAULTS.maxBatches}) --grace-seconds N (${CONTENT_GC_DEFAULTS.graceSeconds})] ` +
        "[origin-load: --full --dry-run]\n" +
        "\n" +
        "origin-load reads every file and writes only those that are not in the database as they\n" +
        "would be written.\n" +
        "  --full           write every file, compare nothing\n" +
        "  --dry-run        compare and count only; writes nothing, embeds nothing (not with --full)\n" +
        "  --month YYYY-MM  with --full: load this month only. Otherwise: every file is compared,\n" +
        "                   and of those to be written only the ones of this month are\n" +
        "  --limit N        with --full: load the first N files. Otherwise: write at most N of\n" +
        "                   those that have to be written; unchanged files do not count\n" +
        "  Names and header text of a collection that can hold private sessions are not printed.\n" +
        "  To find a broken file: CLAWMEM_OPEN_COLLECTIONS=<name> before the command.\n" +
        "  Copies of private documents in the open database are removed in every case but --dry-run,\n" +
        "  whatever --month and --limit say, once the private copy is complete.",
      );
      process.exit(2);
  }
  await closePool();
}

/** These answer with names, for the person who asked. Every other command works on a collection. */
const ANSWERS_WITH_NAMES = ["search", "retrieve", "origin-classify"];

function run(): Promise<void> {
  const [cmd, ...argv] = process.argv.slice(2);
  const named = (flagValue(argv, "--collection") ?? "").split(",").map(s => s.trim()).find(c => hidesNames(c));
  return named && !ANSWERS_WITH_NAMES.includes(cmd ?? "") ? workingOn(named, main) : main();
}

installOutputGate();
run().catch(async e => {
  console.error(errorText(e));
  await closePool();
  process.exit(1);
});
