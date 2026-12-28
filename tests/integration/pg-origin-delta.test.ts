/**
 * origin-load writes only what is new (master-harness-vn4rz.163), against real
 * Postgres.
 *
 * Same substrate as pg-origin-classify.test.ts: two EPHEMERAL databases, created
 * and dropped per run, never the live vaults. Every transcript is SYNTHETIC. The
 * embedder is a stand-in that counts what it is asked for; nothing here reaches a
 * network.
 *
 * What "nothing was written" means here is `xmin`: any UPDATE, even one that sets
 * the same values, gives the row a new one.
 *
 * SKIPS WITH A REASON when the substrate is unreachable — never silently passes.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "bun:test";
import pg from "pg";
import { assertNotProductionDatabase, PG_TEST_SETUP_TIMEOUT_MS, PG_TEST_TEARDOWN_TIMEOUT_MS } from "./pg-test-schema.ts";
import { chmodSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { MIGRATIONS_DIR, substituteMigrationParams } from "../../src/pg/migrate.ts";
import { closePool } from "../../src/pg/client.ts";
import { setPgSchema } from "../../src/pg/config.ts";
import { resetVaultCache } from "../../src/pg/vaults.ts";
import {
  loadOriginCollection, ORIGIN_UPSERT_SQL, type OriginLoadStats, type OriginWriteReason,
} from "../../src/pg/origin.ts";
import { hashContent } from "../../src/indexer.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";

const REPO = "/home/bj/claude/master-harness";
const DIM = 768;
const PRIVATE_LINE = "assistant: $ cat ~/claude/master-harness/intelligence/operations/nsfw/x.md";

function superuserUrl(): string | null {
  const explicit = process.env.CLAWMEM_PG_SUPERUSER_URL?.trim();
  if (explicit) return explicit;
  try {
    const pw = readFileSync(`${REPO}/.secrets/local/clawmem-pg/superuser.pw`, "utf-8").trim();
    if (!pw) return null;
    return `postgres://postgres:${encodeURIComponent(pw)}@127.0.0.1:5433/postgres`;
  } catch {
    return null;
  }
}

const SU = superuserUrl();
if (!SU) {
  console.log(
    "[SKIP] pg-origin-delta: no superuser connection " +
    "(CLAWMEM_PG_SUPERUSER_URL unset and .secrets/local/clawmem-pg/superuser.pw unreadable) — " +
    "ephemeral vault databases cannot be created.",
  );
}
const d = SU ? describe : describe.skip;

const suffix = `${process.pid}_${randomBytes(4).toString("hex")}`;
const OPEN_DB = `clawmem_vaulttest_${suffix}`;
const PRIVATE_DB = `clawmem_vaulttest_nsfw_${suffix}`;

const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "CLAWMEM_CONFIG_DIR", "CLAWMEM_PG_URL", "CLAWMEM_PG_NSFW_URL",
  "CLAWMEM_PG_HOST", "CLAWMEM_PG_DATABASE", "CLAWMEM_PG_USER", "CLAWMEM_PG_PASSWORD",
];
function setEnv(k: string, v: string | undefined): void {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}
function dbUrl(db: string): string {
  const u = new URL(SU!);
  u.pathname = `/${db}`;
  return u.toString();
}

/** A synthetic chunk with every key an origin row takes from its file. */
function chunk(session: string, index: number, body: string, extra: { ts?: string; keys?: string } = {}): string {
  return (
    "---\n" +
    `ts: "${extra.ts ?? "2026-09-01T10:00:00.123Z"}"\n` +
    `session_id: ${session}\n` +
    `chunk_index: ${index}\nchunk_count: 3\n` +
    `source_path: /synthetic/${session}.jsonl\ncwd: /synthetic/work\n` +
    "git_branch: main\nversion: 2.1\ncontent_type: session-transcript\n" +
    (extra.keys ?? "") +
    `---\n\n# synthetic ${session} ${index}\n\n${body}\n`
  );
}

d("PG origin load writes only what is new (vn4rz.163)", () => {
  let admin: pg.Pool;
  const db: Record<"open" | "priv", pg.Pool> = {} as never;
  let configDir: string;
  let root: string;
  let embedded: string[] = [];

  const REASONS_ZERO: Record<OriginWriteReason, number> = {
    unreadable: 0, movedToPrivate: 0, new: 0, severalRows: 0,
    textChanged: 0, valuesChanged: 0, textMissing: 0, vectorsMissing: 0,
  };
  const only = (r: Partial<Record<OriginWriteReason, number>>) => ({ ...REASONS_ZERO, ...r });

  function put(rel: string, raw: string): string {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), raw);
    return hashContent(raw);
  }

  async function load(extra: Partial<Parameters<typeof loadOriginCollection>[0]> = {}): Promise<OriginLoadStats> {
    embedded = [];
    try {
      return await loadOriginCollection({ collection: "monchujo", root, pattern: "**/*.md", ...extra });
    } finally {
      await closePool();
    }
  }

  async function rows<T = Record<string, unknown>>(which: "open" | "priv", sql: string, params: unknown[] = []): Promise<T[]> {
    return (await db[which].query(sql, params as never[])).rows as T[];
  }
  async function count(which: "open" | "priv", sql: string, params: unknown[] = []): Promise<number> {
    return Number((await rows<{ n: string }>(which, `SELECT count(*)::text AS n FROM ${sql}`, params))[0]!.n);
  }
  /** Everything both databases hold, with the transaction that wrote each row. */
  async function physical(): Promise<unknown> {
    const out: Record<string, unknown> = {};
    for (const which of ["open", "priv"] as const) {
      out[which] = [
        await rows(which, `SELECT tableoid::regclass::text AS part, xmin::text AS x, ctid::text AS c, id, ingested_at::text AS i, active
                             FROM origin_documents ORDER BY id`),
        await rows(which, "SELECT xmin::text AS x, hash FROM content ORDER BY hash"),
        await rows(which, "SELECT xmin::text AS x, hash, seq FROM content_vectors ORDER BY hash, seq"),
        await rows(which, "SELECT relname FROM pg_class WHERE relname LIKE 'origin_documents%' ORDER BY relname"),
      ];
    }
    return out;
  }
  /** All that is stored, but the times and the row ids, which every write draws anew. */
  async function logical(): Promise<unknown> {
    const out: Record<string, unknown> = {};
    for (const which of ["open", "priv"] as const) {
      out[which] = [
        await rows(which, `SELECT (to_jsonb(o) - 'id' - 'ingested_at') #- '{provenance,assigned_at}' AS r
                             FROM origin_documents o ORDER BY path, authored_at, hash`),
        await rows(which, "SELECT hash, doc FROM content ORDER BY hash"),
        await rows(which, `SELECT to_jsonb(v) - 'embedded_at' AS r FROM content_vectors v ORDER BY hash, seq`),
      ];
    }
    return out;
  }
  async function wipe(): Promise<void> {
    for (const p of Object.values(db)) {
      await p.query("TRUNCATE origin_documents, content_vectors, documents, content RESTART IDENTITY CASCADE");
    }
    if (root) rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
  }

  function workingEmbedder(): void {
    setDefaultLlamaCpp({
      embedBatch: async (texts: string[]) => {
        embedded.push(...texts);
        return texts.map(() => ({ embedding: new Array(DIM).fill(0.1), model: "embeddinggemma", endpoint: "stand-in" }));
      },
    } as never);
  }
  async function withDeadEmbedder(run: () => Promise<void>): Promise<void> {
    setDefaultLlamaCpp({ embedBatch: async () => { throw new Error("embedder gone"); } } as never);
    try { await run(); } finally { workingEmbedder(); }
  }
  /** Put a private document into the open database, as an earlier, wrong run would have. */
  async function leaveOpenCopy(path: string): Promise<string> {
    const [p] = await rows<{ hash: string; doc: string }>("priv",
      "SELECT hash, doc FROM origin_documents JOIN content USING (hash) WHERE path = $1", [path]);
    await db.open.query("INSERT INTO content (hash, doc) VALUES ($1, $2)", [p!.hash, p!.doc]);
    await db.open.query(
      "INSERT INTO origin_documents (collection, path, title, hash) VALUES ('monchujo', $1, 't', $2)", [path, p!.hash]);
    return p!.hash;
  }

  /** Two open sessions and a private one, loaded with their vectors. */
  async function base(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      put(`2026/09/open-a__c0${i}.md`, chunk("open-a", i, `assistant: step a${i}`));
      put(`2026/09/open-b__c0${i}.md`, chunk("open-b", i, `assistant: step b${i}`));
      put(`2026/09/priv-p__c0${i}.md`, chunk("priv-p", i, i === 1 ? PRIVATE_LINE : `assistant: step p${i}`));
    }
    const s = await load();
    expect(s.recordsWritten).toBe(9);
    expect(s.delta!.written).toEqual(only({ new: 9 }));
    expect(embedded.length).toBeGreaterThan(0);
    expect(await count("open", "origin_documents")).toBe(6);
    expect(await count("priv", "origin_documents")).toBe(3);
  }

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    setPgSchema(null);
    admin = new pg.Pool({ connectionString: SU! });
    for (const [which, name] of [["open", OPEN_DB], ["priv", PRIVATE_DB]] as const) {
      await admin.query(`CREATE DATABASE ${name}`);
      db[which] = new pg.Pool({ connectionString: dbUrl(name), max: 1 });
      const c = await db[which].connect();
      try {
        await assertNotProductionDatabase(c);
        await c.query("CREATE EXTENSION IF NOT EXISTS vector");
        await c.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
        for (const f of readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith(".sql")).sort()) {
          await c.query(substituteMigrationParams(readFileSync(join(MIGRATIONS_DIR, f), "utf-8"), undefined, DIM));
        }
      } finally {
        c.release();
      }
    }
    root = mkdtempSync(join(tmpdir(), "clawmem-origindelta-root-"));
    configDir = mkdtempSync(join(tmpdir(), "clawmem-origindelta-cfg-"));
    writeFileSync(join(configDir, "index.yml"),
      `collections:\n  monchujo:\n    path: ${root}\n    pattern: "**/*.md"\n`, "utf-8");
    setEnv("CLAWMEM_CONFIG_DIR", configDir);
    for (const k of ["CLAWMEM_PG_HOST", "CLAWMEM_PG_DATABASE", "CLAWMEM_PG_USER", "CLAWMEM_PG_PASSWORD"]) setEnv(k, undefined);
    setEnv("CLAWMEM_PG_URL", dbUrl(OPEN_DB));
    setEnv("CLAWMEM_PG_NSFW_URL", dbUrl(PRIVATE_DB));
    resetVaultCache();
    workingEmbedder();
  }, PG_TEST_SETUP_TIMEOUT_MS);

  beforeEach(wipe, 60_000);

  afterAll(async () => {
    setDefaultLlamaCpp(null);
    await closePool();
    for (const p of Object.values(db)) await p.end();
    for (const k of ENV_KEYS) setEnv(k, saved[k]);
    resetVaultCache();
    for (const dir of [configDir, root]) if (dir) rmSync(dir, { recursive: true, force: true });
    if (admin) {
      for (const name of [OPEN_DB, PRIVATE_DB]) {
        await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [name]);
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      }
      await admin.end();
    }
  }, PG_TEST_TEARDOWN_TIMEOUT_MS);

  const T = 60_000;

  it("a second load of the same files writes nothing and asks for no embedding, file times apart", async () => {
    await base();
    // A record without a date and one of a foreign type: both are monitored numbers.
    put("2026/09/odd__c00.md", "---\nsession_id: odd\ncontent_type: something-else\n---\n\n# odd\n\nassistant: x\n");
    // A byte order mark and bytes that are not UTF-8: both readers have to make the same text of them.
    writeFileSync(join(root, "2026/09/bytes__c00.md"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# bytes\n\nassistant: "), Buffer.from([0xff, 0xc3, 0x28, 0x0a])]));
    // More files than the reading pass has open at once: none may get its neighbour's text.
    for (let i = 0; i < 70; i++) put(`2026/08/many__c${i}.md`, chunk("many", i, `assistant: many ${i}`));
    await load();
    const before = await physical();
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(join(root, "2026/09/open-a__c00.md"), later, later);

    const s = await load();
    expect(s.recordsWritten).toBe(0);
    expect(s.filesSeen).toBe(81);
    expect(s.delta).toMatchObject({ unchanged: 81, written: REASONS_ZERO, leftOut: 0, openCopies: 0, changedColumns: {} });
    expect(embedded).toEqual([]);
    expect(await physical()).toEqual(before);
    for (const r of await rows<{ path: string; hash: string }>("open", "SELECT path, hash FROM origin_documents")) {
      expect(r).toEqual({ path: r.path, hash: hashContent(readFileSync(join(root, r.path), "utf-8")) });
    }
    // What the collection is stays visible though nothing was written.
    expect(s).toMatchObject({
      unassigned: 2, recordTypeBacklog: { "something-else": 1 }, classifiedNsfwDocs: 3, classifiedNsfwSessions: 1,
    });
  }, T);

  it("one new file among many: exactly that one is written", async () => {
    await base();
    const before = await rows("open", "SELECT id, xmin::text AS x FROM origin_documents ORDER BY id");
    put("2026/10/open-c__c00.md", chunk("open-c", 0, "assistant: brand new", { ts: "2026-10-02T00:00:00Z" }));
    const s = await load();
    expect(s.recordsWritten).toBe(1);
    expect(s.delta).toMatchObject({ unchanged: 9, written: only({ new: 1 }) });
    expect(s.perMonth).toEqual({ origin_documents_2026_10: 1 });
    expect(await rows("open", "SELECT id, xmin::text AS x FROM origin_documents WHERE path NOT LIKE '%open-c%' ORDER BY id")).toEqual(before);
    expect(embedded.every(t => t.includes("brand new") || t.includes("open-c"))).toBe(true);
    expect(embedded.length).toBeGreaterThan(0);
  }, T);

  it("a changed text is written", async () => {
    await base();
    const hash = put("2026/09/open-a__c01.md", chunk("open-a", 1, "assistant: another text"));
    const s = await load();
    expect(s.delta).toMatchObject({ unchanged: 8, written: only({ textChanged: 1 }) });
    expect(await rows("open", "SELECT hash FROM origin_documents WHERE path = '2026/09/open-a__c01.md'")).toEqual([{ hash }]);
    expect((await load()).recordsWritten).toBe(0);
  }, T);

  it("a new title rule rewrites what it touches, the text being the same", async () => {
    await base();
    put("2026/09/open-t__c00.md", chunk("open-t", 0, "assistant: t", { keys: "headline: Mapped title\n" }));
    await load();
    const s = await load({ frontmatterMap: { title: "headline" } });
    expect(s.delta).toMatchObject({ unchanged: 9, written: only({ valuesChanged: 1 }), changedColumns: { title: 1 } });
    expect(await rows("open", "SELECT title FROM origin_documents WHERE path LIKE '%open-t%'")).toEqual([{ title: "Mapped title" }]);
  }, T);

  it("another authored_at is written, whether the file or the row has changed", async () => {
    await base();
    // The file: a new ts is a new text as well, and as before the key gives it a second row.
    put("2026/09/open-a__c00.md", chunk("open-a", 0, "assistant: step a0", { ts: "2026-09-05T10:00:00Z" }));
    expect((await load()).delta!.written).toEqual(only({ textChanged: 1 }));
    expect(await count("open", "origin_documents WHERE path = '2026/09/open-a__c00.md'")).toBe(2);
    // The row: only the date is off.
    await db.open.query(
      "UPDATE origin_documents SET authored_at = authored_at + interval '1 second' WHERE path = '2026/09/open-b__c00.md'");
    const s = await load();
    expect(s.delta!.written).toEqual(only({ severalRows: 1, valuesChanged: 1 }));
    expect(s.delta!.changedColumns).toEqual({ authored_at: 1 });
    expect(await count("open", "origin_documents WHERE path = '2026/09/open-b__c00.md' AND authored_at = '2026-09-01T10:00:00.123Z'")).toBe(1);
  }, T);

  // One entry for each column the upsert sets. The first test in this group reads
  // the columns out of the SQL itself, so a column added there without an entry
  // here is red, and an entry whose column is not compared is red in its own run.
  const ALTERED: Record<string, string> = {
    title: "'another title'",
    hash: "(SELECT hash FROM content WHERE hash <> origin_documents.hash ORDER BY hash LIMIT 1)",
    authored_at_source: "'frontmatter-authored-at'",
    record_type: "'unknown'",
    record_type_raw: "NULL",
    session_id: "'another-session'",
    chunk_index: "NULL",
    chunk_count: "chunk_count + 1",
    source_path: "NULL",
    cwd: "'/another'",
    git_branch: "''",
    agent_version: "'2.10'",
    provenance: "jsonb_set(provenance, '{content_classification,ambiguous}', '[\"job-search\"]')",
  };
  it("every column the upsert sets has an entry in the table below", () => {
    const set = [...ORIGIN_UPSERT_SQL.matchAll(/(\w+)\s*=\s*([\w.]+(?:\(\))?)/g)].map(m => [m[1]!, m[2]!]);
    expect(set.filter(([c, v]) => v !== `EXCLUDED.${c}`).sort())
      .toEqual([["active", "origin_documents.active"], ["ingested_at", "now()"]]);
    expect(set.filter(([c, v]) => v === `EXCLUDED.${c}`).map(([c]) => c!).sort()).toEqual(Object.keys(ALTERED).sort());
  });
  it("a row that differs in any ONE of those columns is written again", async () => {
    await base();
    const path = "2026/09/open-a__c02.md";
    const good = await logical();
    for (const [column, sql] of Object.entries(ALTERED)) {
      const was = await rows("open", `SELECT ${column}::text AS v FROM origin_documents WHERE path = $1`, [path]);
      await db.open.query(`UPDATE origin_documents SET ${column} = ${sql} WHERE path = $1`, [path]);
      expect(await rows("open", `SELECT ${column}::text AS v FROM origin_documents WHERE path = $1`, [path])).not.toEqual(was);
      const s = await load();
      expect({ column, ...s.delta }).toMatchObject({
        column, unchanged: 8, changedColumns: { [column]: 1 },
        written: only(column === "hash" ? { textChanged: 1 } : { valuesChanged: 1 }),
      });
      expect({ column, state: await logical() }).toEqual({ column, state: good });
    }
  }, 120_000);
  it("provenance counts without its assigned_at", async () => {
    await base();
    await db.open.query(`UPDATE origin_documents SET provenance = jsonb_set(provenance, '{assigned_at}', '"2020-01-01T00:00:00Z"')`);
    expect((await load()).delta).toMatchObject({ unchanged: 9, written: REASONS_ZERO });
  }, T);

  it("what cannot be compared is never called unchanged", async () => {
    await base();
    // YAML reads this as a date; what the driver makes of it in a text column depends on the host.
    put("2026/09/open-d__c00.md", chunk("open-d", 0, "assistant: d").replace("cwd: /synthetic/work", "cwd: 2026-01-01"));
    await load();
    for (const stored of ["cwd", "NULL"]) {
      await db.open.query(`UPDATE origin_documents SET cwd = ${stored} WHERE path LIKE '%open-d%'`);
      expect((await load()).delta).toMatchObject({ unchanged: 9, written: only({ valuesChanged: 1 }), changedColumns: { cwd: 1 } });
    }
  }, T);

  it("a private chunk that cannot be read does not open its session: the load stops and writes nothing", async () => {
    await base();
    // One private chunk of three; without it the other two look open.
    const file = join(root, "2026/09/priv-p__c01.md");
    put("2026/09/open-new__c00.md", chunk("open-new", 0, "assistant: new"));
    const before = await physical();
    chmodSync(file, 0o000);
    try {
      for (const opts of [{}, { dryRun: true }, { full: true }]) {
        if (opts.dryRun) { // From here on the file is empty instead: a write that broke off.
          chmodSync(file, 0o644);
          writeFileSync(file, "\n");
        }
        await expect(load(opts)).rejects.toThrow("1 of 10 files of monchujo cannot be read or are empty. Nothing was written");
        await expect(load(opts)).rejects.toThrow(/ingest its session again: 2026\/09\/priv-p__c01\.md$/);
        expect(await physical()).toEqual(before);
      }
    } finally {
      put("2026/09/priv-p__c01.md", chunk("priv-p", 1, PRIVATE_LINE));
    }
    // Readable again, the next run has it all.
    expect(await load()).toMatchObject({ recordsWritten: 1, leftForNextRun: 0 });
    expect(await count("open", "origin_documents WHERE path LIKE '%priv-p%'")).toBe(0);
  }, T);

  it("a session stays private when the chunk that made it so is deleted or gets another session", async () => {
    const chunkFile = "2026/09/priv-p__c01.md";
    const gone: Record<string, () => void> = {
      deleted: () => rmSync(join(root, chunkFile)),
      "another session": () => { put(chunkFile, chunk("other", 1, PRIVATE_LINE)); },
    };
    for (const [how, act] of Object.entries(gone)) for (const full of [false, true]) {
      await wipe();
      await base();
      act();
      put("2026/09/priv-p__c03.md", chunk("priv-p", 3, "assistant: a new, harmless chunk"));
      const s = await load({ full });
      const at = { how, full };
      expect({ ...at, open: await count("open", "origin_documents WHERE path LIKE '%priv-p%'") }).toEqual({ ...at, open: 0 });
      expect({ ...at, priv: await count("priv", "origin_documents WHERE path LIKE '%priv-p__c03%'") }).toEqual({ ...at, priv: 1 });
      expect({ ...at, kept: s.keptPrivateSessions > 0, left: s.openCopiesLeft }).toEqual({ ...at, kept: true, left: 0 });
      // It settles: nothing is written again and again because the reason is another one now.
      const again = await load();
      expect({ ...at, written: again.delta!.written, columns: again.delta!.changedColumns })
        .toEqual({ ...at, written: REASONS_ZERO, columns: {} });
    }
  }, 120_000);

  it("what is known as private is known by its path and by its session, each alone", async () => {
    await base();
    // The path alone: a harmless private chunk now names a session nobody knows.
    put("2026/09/priv-p__c00.md", chunk("never-seen", 0, "assistant: step p0"));
    // The session alone: a new file, and none of the old ones is left.
    put("2026/09/priv-q__c00.md", chunk("priv-q", 0, PRIVATE_LINE));
    await load();
    rmSync(join(root, "2026/09/priv-q__c00.md"));
    put("2026/12/later.md", chunk("priv-q", 1, "assistant: harmless"));
    expect(await load()).toMatchObject({ recordsWritten: 1, openCopiesLeft: 0 });
    expect(await count("open", "origin_documents WHERE path LIKE '%priv-%' OR path LIKE '%later%'")).toBe(0);
    expect(await count("priv", "origin_documents WHERE path = '2026/12/later.md'")).toBe(1);
  }, T);

  it("an open row whose file was renamed goes with its session; where the file was deleted it stays and is counted", async () => {
    await base();
    const text = (rel: string) => hashContent(readFileSync(join(root, rel), "utf-8"));
    const renamed = text("2026/09/open-a__c00.md"), deleted = text("2026/09/open-a__c01.md");
    mkdirSync(join(root, "2026/10"), { recursive: true });
    renameSync(join(root, "2026/09/open-a__c00.md"), join(root, "2026/10/open-a__c00.md"));
    rmSync(join(root, "2026/09/open-a__c01.md"));
    put("2026/09/open-a__c03.md", chunk("open-a", 3, PRIVATE_LINE));
    expect((await load({ dryRun: true })).delta!.openRowsWithoutFile).toBe(2);
    for (let run = 0; run < 2; run++) {
      const s = await load();
      expect(await rows("open", "SELECT path FROM origin_documents WHERE path LIKE '%open-a%'")).toEqual([{ path: "2026/09/open-a__c01.md" }]);
      expect(await count("open", "content WHERE hash = $1", [renamed])).toBe(0);
      expect(await count("open", "content WHERE hash = $1", [deleted])).toBe(1);
      expect(s.openCopiesLeft).toBe(1);
    }
    // An open session's row without a file is none of this, and stays as it always did.
    rmSync(join(root, "2026/09/open-b__c00.md"));
    expect(await load()).toMatchObject({ openCopiesLeft: 1, delta: { openRowsWithoutFile: 1 } });
    expect(await count("open", "origin_documents WHERE path LIKE '%open-b__c00%'")).toBe(1);
  }, T);

  /** open-a turns private; the open row of its c00 has no file any more, but c00's text is safe. */
  async function renamedAndPrivate(): Promise<{ path: string; hash: string }> {
    const path = "2026/09/open-a__c00.md";
    const hash = hashContent(readFileSync(join(root, path), "utf-8"));
    renameSync(join(root, path), join(root, "2026/09/open-a__c09.md"));
    put("2026/09/open-a__c03.md", chunk("open-a", 3, PRIVATE_LINE));
    return { path, hash };
  }

  it("of two open rows for one lost file only the one whose text is safe goes; an only copy is never deleted", async () => {
    await base();
    const { path, hash } = await renamedAndPrivate();
    const only = "a text that lies nowhere else";
    await db.open.query("INSERT INTO content (hash, doc) VALUES ($1, $2)", [hashContent(only), only]);
    await db.open.query(
      `INSERT INTO origin_documents (collection, path, title, hash, authored_at, session_id)
       VALUES ('monchujo', $1, 't', $2, '2026-08-01T00:00:00Z', 'open-a')`, [path, hashContent(only)]);
    for (let run = 0; run < 2; run++) {
      const s = await load();
      expect(await rows("open", "SELECT hash FROM origin_documents WHERE path = $1", [path])).toEqual([{ hash: hashContent(only) }]);
      expect(await count("open", "content WHERE hash = $1", [hash])).toBe(0);
      expect(await count("open", "content WHERE hash = $1", [hashContent(only)])).toBe(1);
      expect(s.openCopiesLeft).toBe(1);
    }
  }, T);

  it("a private text that is not the one of its checksum does not make the open one superfluous", async () => {
    await base();
    const { path, hash } = await renamedAndPrivate();
    await load({ limit: 0 }); // compare only; nothing private is written yet
    // The private database has the checksum, but another text; and the file is gone too.
    rmSync(join(root, "2026/09/open-a__c09.md"));
    await db.priv.query("INSERT INTO content (hash, doc) VALUES ($1, 'WRONG')", [hash]);
    await db.priv.query("INSERT INTO origin_documents (collection, path, title, hash, session_id) VALUES ('monchujo', 'lost.md', 't', $1, 'open-a')", [hash]);
    expect((await load()).openCopiesLeft).toBeGreaterThan(0);
    expect(await count("open", "origin_documents WHERE path = $1", [path])).toBe(1);
    expect(await count("open", "content WHERE hash = $1", [hash])).toBe(1);
  }, T);

  it("an old open row of a private session goes although its path belongs to an open session now", async () => {
    await base();
    // c00's path: an older row of open-a, and since then a file of another session.
    const { path, hash } = await renamedAndPrivate();
    put(path, chunk("open-z", 0, "assistant: z", { ts: "2026-09-02T10:00:00Z" }));
    const s = await load();
    expect(await rows("open", "SELECT session_id FROM origin_documents WHERE path = $1", [path])).toEqual([{ session_id: "open-z" }]);
    expect(await count("open", "content WHERE hash = $1", [hash])).toBe(0);
    expect(s.openCopiesLeft).toBe(0);
    // Where its text is not safe it stays, and is counted.
    await db.open.query("INSERT INTO content (hash, doc) VALUES ('x1', 'elsewhere nowhere')");
    await db.open.query(
      `INSERT INTO origin_documents (collection, path, title, hash, authored_at, session_id)
       VALUES ('monchujo', $1, 't', 'x1', '2026-08-01T00:00:00Z', 'open-a')`, [path]);
    expect((await load()).openCopiesLeft).toBe(1);
    expect(await count("open", "content WHERE hash = 'x1'")).toBe(1);
  }, T);

  it("a row in the old documents table that keeps a private text open is counted", async () => {
    await base();
    const hash = await leaveOpenCopy("2026/09/priv-p__c02.md");
    await db.open.query(
      "INSERT INTO documents (collection, path, title, hash) VALUES ('monchujo', 'old.md', 't', $1)", [hash]);
    expect((await load()).openCopiesLeft).toBe(1);
  }, T);

  it("a session id that YAML reads as a truth value names the same session in the file and in the row", async () => {
    put("2026/09/t__c00.md", chunk("true", 0, PRIVATE_LINE));
    await load();
    rmSync(join(root, "2026/09/t__c00.md"));
    put("2026/12/u__c00.md", chunk("true", 1, "assistant: harmless"));
    await load();
    expect(await count("open", "origin_documents")).toBe(0);
    expect(await count("priv", "origin_documents WHERE path LIKE '%u__c00%'")).toBe(1);
  }, T);

  it("an open copy is found and removed when every file is private", async () => {
    for (let i = 0; i < 3; i++) put(`2026/09/priv-p__c0${i}.md`, chunk("priv-p", i, PRIVATE_LINE));
    await load();
    const hash = await leaveOpenCopy("2026/09/priv-p__c02.md");
    expect(await load()).toMatchObject({ recordsWritten: 0, openCopiesLeft: 0, delta: { unchanged: 3, openCopies: 1 } });
    expect(await count("open", "content WHERE hash = $1", [hash])).toBe(0);
  }, T);

  it("open copies go although the embedder fails: those found first, and those of this run", async () => {
    await base();
    const old = await leaveOpenCopy("2026/09/priv-p__c02.md");
    put("2026/09/open-a__c03.md", chunk("open-a", 3, PRIVATE_LINE));
    await withDeadEmbedder(async () => {
      // Two to a batch: it fails while files are still waiting to be written.
      await expect(load({ embedBatchSize: 2 })).rejects.toThrow("embedder gone");
    });
    expect(await count("open", "content WHERE hash = $1", [old])).toBe(0);
    const moved = await rows<{ path: string }>("priv", "SELECT path FROM origin_documents WHERE path LIKE '%open-a%'");
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.length).toBeLessThan(4);
    expect(await count("open", "origin_documents WHERE path = ANY($1::text[])", [moved.map(m => m.path)])).toBe(0);
    expect(await load()).toMatchObject({ openCopiesLeft: 0 });
    expect(await count("open", "origin_documents WHERE path LIKE '%open-a%'")).toBe(0);
  }, T);

  it("open copies found by the comparison go before anything is written, so a failing write does not keep them", async () => {
    await base();
    const old = await leaveOpenCopy("2026/09/priv-p__c02.md");
    put("2026/09/open-n__c00.md", chunk("open-n", 0, "assistant: n"));
    await db.open.query("CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no write today'; END $$ LANGUAGE plpgsql");
    await db.open.query("CREATE TRIGGER refuse BEFORE INSERT ON origin_documents FOR EACH ROW EXECUTE FUNCTION refuse()");
    try {
      await expect(load()).rejects.toThrow("no write today");
    } finally {
      await db.open.query("DROP FUNCTION refuse() CASCADE");
    }
    expect(await count("open", "content WHERE hash = $1", [old])).toBe(0);
  }, T);

  it("a copy that --limit leaves open is counted, not passed over", async () => {
    await base();
    put("2026/09/open-a__c03.md", chunk("open-a", 3, PRIVATE_LINE));
    expect((await load({ limit: 1 })).openCopiesLeft).toBe(2);
    expect((await load()).openCopiesLeft).toBe(0);
  }, T);

  it("a stored text that is not the one of its checksum, or a missing search entry, is written again", async () => {
    await base();
    const path = "2026/09/open-b__c00.md";
    const good = readFileSync(join(root, path), "utf-8");
    const state = async () => (await rows("open",
      "SELECT c.doc, o.fts IS NOT NULL AS fts FROM origin_documents o JOIN content c USING (hash) WHERE o.path = $1", [path]))[0];
    for (const harm of [
      ["UPDATE content SET doc = 'WRONG' WHERE hash = $1", hashContent(good)],
      ["UPDATE origin_documents SET fts = NULL WHERE path = $1", path],
    ] as const) {
      await db.open.query(harm[0], [harm[1]]);
      expect((await load()).delta).toMatchObject({ unchanged: 8, written: only({ textMissing: 1 }) });
      expect(await state()).toEqual({ doc: good, fts: true });
    }
  }, T);

  it("the comparison refuses when both names lead to one database", async () => {
    await base();
    for (const [open, priv] of [[PRIVATE_DB, PRIVATE_DB], [OPEN_DB, OPEN_DB]] as const) {
      setEnv("CLAWMEM_PG_URL", dbUrl(open));
      setEnv("CLAWMEM_PG_NSFW_URL", dbUrl(priv));
      try {
        await expect(load({ dryRun: true })).rejects.toThrow(/database/i);
      } finally {
        setEnv("CLAWMEM_PG_URL", dbUrl(OPEN_DB));
        setEnv("CLAWMEM_PG_NSFW_URL", dbUrl(PRIVATE_DB));
      }
    }
    expect((await load({ dryRun: true })).delta!.unchanged).toBe(9);
  }, T);

  it("without private sessions an unreadable file is left alone and counted, the others are written", async () => {
    await base();
    const collection = "synthetic-plain";
    await load({ collection });
    const path = "2026/09/open-a__c00.md";
    const row = () => rows("open", "SELECT xmin::text AS x FROM origin_documents WHERE collection = $1 AND path = $2", [collection, path]);
    const before = await row();
    put("2026/09/open-new__c00.md", chunk("open-new", 0, "assistant: new"));
    chmodSync(join(root, path), 0o000);
    try {
      for (const dryRun of [true, false]) {
        const s = await load({ collection, dryRun });
        expect(s).toMatchObject({ leftForNextRun: 1, delta: { unchanged: 8, leftOut: 0, written: only({ new: 1 }) } });
      }
      expect(await load({ collection, full: true })).toMatchObject({ recordsWritten: 9, leftForNextRun: 1 });
    } finally {
      chmodSync(join(root, path), 0o644);
    }
    expect(await row()).toEqual(before);
    expect(await load({ collection })).toMatchObject({ recordsWritten: 0, leftForNextRun: 0, delta: { unchanged: 10 } });
  }, T);

  it("a file that changes while the load runs is not written under the old verdict, and the next run has it", async () => {
    for (const full of [false, true]) {
      await wipe();
      await base();
      const path = "2026/09/open-n__c00.md";
      put(path, chunk("open-n", 0, "assistant: harmless"));
      const secret = chunk("open-n", 0, PRIVATE_LINE);
      const s = await load({
        full,
        // The capture rewrites the file after the reading pass, before it is written.
        readRaw: abs => {
          if (abs.endsWith(path)) writeFileSync(abs, secret);
          return readFileSync(abs, "utf-8");
        },
      });
      expect(s).toMatchObject({ recordsWritten: full ? 9 : 0, leftForNextRun: 1 });
      if (!full) expect(s.delta!.leftOut).toBe(0);
      expect(await count("open", "content WHERE hash = $1", [hashContent(secret)])).toBe(0);
      expect(await load()).toMatchObject({ recordsWritten: 1, leftForNextRun: 0 });
      expect(await count("open", "content WHERE hash = $1", [hashContent(secret)])).toBe(0);
      expect(await count("priv", "origin_documents WHERE path = $1", [path])).toBe(1);
    }
  }, T);

  it("vectors missing for one checksum: embedded again, unless embedding is off", async () => {
    await base();
    const [r] = await rows<{ hash: string }>("priv", "SELECT hash FROM origin_documents WHERE path = '2026/09/priv-p__c00.md'");
    await db.priv.query("DELETE FROM content_vectors WHERE hash = $1", [r!.hash]);
    expect((await load({ skipEmbed: true })).delta).toMatchObject({ unchanged: 9, written: REASONS_ZERO });
    const s = await load();
    expect(s.delta).toMatchObject({ unchanged: 8, written: only({ vectorsMissing: 1 }) });
    expect(s.fragmentsEmbedded).toBe(embedded.length);
    expect(embedded.length).toBeGreaterThan(0);
    expect(await count("priv", "content_vectors WHERE hash = $1", [r!.hash])).toBe(embedded.length);
  }, T);

  /** One document of several parts; every call of the embedder fails for the parts named. */
  const LONG = "2026/09/open-l__c00.md";
  function long(): string {
    const part = (h: string) => `## ${h}\n\n${`${h} words of a longer part. `.repeat(40)}\n\n`;
    return put(LONG, chunk("open-l", 0, part("One") + part("Two") + part("Three")));
  }
  async function failing(parts: number[], run: () => Promise<void>): Promise<void> {
    setDefaultLlamaCpp({
      embedBatch: async (texts: string[]) => {
        embedded.push(...texts);
        return texts.map((_, i) => parts.includes(i) ? null : { embedding: new Array(DIM).fill(0.1), model: "embeddinggemma", endpoint: "stand-in" });
      },
    } as never);
    try { await run(); } finally { workingEmbedder(); }
  }

  it("a document with ONE missing part is not done: the next load embeds that part and no other", async () => {
    await base();
    const hash = long();
    const seqs = async () => (await rows<{ seq: number; x: string }>("open",
      "SELECT seq, xmin::text AS x FROM content_vectors WHERE hash = $1 ORDER BY seq", [hash]));
    await failing([1], async () => {
      const s = await load();
      expect(s.embedFailures).toBe(1);
    });
    const begun = await seqs();
    expect(begun.length).toBeGreaterThan(2);
    expect(begun.map(b => b.seq)).not.toContain(1);
    expect((await load({ dryRun: true })).delta!.written).toEqual(only({ vectorsMissing: 1 }));
    // It fails again: it is said again, not passed over.
    await failing([0], async () => {
      expect((await load()).embedFailures).toBe(1);
      expect(embedded.length).toBe(1);
    });
    const s = await load();
    expect([embedded.length, s.fragmentsEmbedded, s.embedFailures]).toEqual([1, 1, 0]);
    const done = await seqs();
    expect(done.map(b => b.seq)).toEqual(Array.from({ length: begun.length + 1 }, (_, i) => i));
    expect(done.filter(b => b.seq !== 1)).toEqual(begun);
    expect(await load()).toMatchObject({ recordsWritten: 0, delta: { unchanged: 10 } });
    // The full load goes by the same rule.
    await db.open.query("DELETE FROM content_vectors WHERE hash = $1 AND seq = 2", [hash]);
    await load({ full: true });
    expect(embedded.length).toBe(1);
    expect((await seqs()).length).toBe(begun.length + 1);
  }, T);

  it("one text the endpoint refuses does not keep the others of its batch out, and a dead endpoint is not asked for each", async () => {
    for (const s of ["a", "b", "bad", "c", "d"]) put(`2026/09/s-${s}__c00.md`, chunk(`s-${s}`, 0, `assistant: ${s === "bad" ? "POISON" : s}`));
    let calls = 0;
    const refusing = (refuses: (t: string) => boolean) => setDefaultLlamaCpp({
      embedBatch: async (texts: string[]) => {
        calls++;
        const bad = texts.some(refuses);
        return texts.map(() => bad ? null : { embedding: new Array(DIM).fill(0.1), model: "embeddinggemma", endpoint: "stand-in" });
      },
    } as never);
    try {
      refusing(() => true);
      expect(await load()).toMatchObject({ embedFailures: 5, fragmentsEmbedded: 0 });
      expect(calls).toBe(1 + 3);
      for (let run = 0; run < 2; run++) {
        refusing(t => t.includes("POISON"));
        expect(await load()).toMatchObject({ embedFailures: 1, fragmentsEmbedded: run === 0 ? 4 : 0 });
      }
    } finally { workingEmbedder(); }
    expect((await rows("open", "SELECT DISTINCT hash FROM content_vectors")).length).toBe(4);
    expect(await load()).toMatchObject({ embedFailures: 0, fragmentsEmbedded: 1 });
  }, T);

  it("the lock needs no place in the pool, and a load that loses it stops before its next write", async () => {
    // The pool is made anew for each load(), so it reads this.
    process.env.CLAWMEM_PG_POOL_MAX = "1";
    try { await base(); } finally { delete process.env.CLAWMEM_PG_POOL_MAX; }
    for (let i = 0; i < 3; i++) put(`2026/09/open-n__c0${i}.md`, chunk("open-n", i, `assistant: n${i}`));
    let killed = false;
    const run = load({
      readRaw: abs => {
        if (!killed) {
          killed = true;
          // Another process ends the connection; this one learns of it while it writes the first file.
          Bun.spawnSync([process.execPath, "-e", `
            const pg = require("pg"); const c = new pg.Client({ connectionString: process.env.U }); await c.connect();
            await c.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"); await c.end();`],
            { env: { ...process.env, U: dbUrl(OPEN_DB) }, cwd: join(import.meta.dir, "../..") });
        }
        return readFileSync(abs, "utf-8");
      },
    });
    await expect(run).rejects.toThrow("the connection that holds the lock is gone");
    expect(await count("open", "origin_documents WHERE path LIKE '%open-n%'")).toBeLessThan(3);
    expect(await load()).toMatchObject({ openCopiesLeft: 0 });
    expect(await count("open", "origin_documents WHERE path LIKE '%open-n%'")).toBe(3);
  }, T);

  it("a text that somebody else begins to use while it is being removed keeps its vectors too", async () => {
    await base();
    const hash = await leaveOpenCopy("2026/09/priv-p__c02.md");
    const vector = `[${new Array(DIM).fill(0.1).join(",")}]`;
    await db.open.query("INSERT INTO content_vectors (hash, seq, pos, model, embedding) VALUES ($1, 0, 0, 'embeddinggemma', $2::vector)", [hash, vector]);
    const writer = new pg.Client({ connectionString: dbUrl(OPEN_DB) });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("INSERT INTO documents (collection, path, title, hash) VALUES ('notes', 'n.md', 't', $1)", [hash]);
      const run = load();
      for (let i = 0; i < 200; i++) { // until the removal waits for the writer
        if (await count("open", "pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") > 0) break;
        await Bun.sleep(50);
      }
      await writer.query("COMMIT");
      await run;
    } finally {
      await writer.end();
    }
    expect(await count("open", "content WHERE hash = $1", [hash])).toBe(1);
    expect(await count("open", "content_vectors WHERE hash = $1", [hash])).toBe(1);
  }, T);

  it("a second load of the collection refuses while one runs; a dry run and another collection do not", async () => {
    await base();
    put("2026/09/open-n__c00.md", chunk("open-n", 0, "assistant: n"));
    const other = async (extra: object) => {
      const before = embedded; // load() starts its own list
      try { return await loadOriginCollection({ collection: "monchujo", root, pattern: "**/*.md", ...extra }); } finally { embedded = before; }
    };
    const said: unknown[] = [];
    let asked = false;
    setDefaultLlamaCpp({
      embedBatch: async (texts: string[]) => {
        if (!asked) {
          asked = true;
          said.push(await other({}).then(() => "ran", e => (e as Error).message));
          said.push(await other({ dryRun: true }).then(s => s.recordsWritten, e => (e as Error).message));
          said.push(await other({ collection: "synthetic-plain", skipEmbed: true }).then(s => s.recordsWritten, e => (e as Error).message));
        }
        return texts.map(() => ({ embedding: new Array(DIM).fill(0.1), model: "embeddinggemma", endpoint: "stand-in" }));
      },
    } as never);
    try { await load(); } finally { workingEmbedder(); }
    expect(said).toEqual(["origin-load: another load of monchujo is running; nothing was done", 0, 10]);
    // The lock is gone with the load, also with one that failed.
    await withDeadEmbedder(async () => {
      put("2026/09/open-o__c00.md", chunk("open-o", 0, "assistant: o"));
      await expect(loadOriginCollection({ collection: "monchujo", root, pattern: "**/*.md" })).rejects.toThrow("embedder gone");
    });
    // Asked of the server: this process keeps its connection, and a connection may take its own lock twice.
    expect(await count("open", "pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).toBe(0);
    expect(await loadOriginCollection({ collection: "monchujo", root, pattern: "**/*.md" })).toMatchObject({ embedFailures: 0 });
    expect((await load()).recordsWritten).toBe(0);
  }, T);

  it("a text cannot be missing by itself: the foreign key takes the row along. Should it be, it is written", async () => {
    await base();
    const path = "2026/09/open-b__c01.md";
    const [r] = await rows<{ hash: string }>("open", "SELECT hash FROM origin_documents WHERE path = $1", [path]);
    await db.open.query("DELETE FROM content WHERE hash = $1", [r!.hash]);
    expect(await count("open", "origin_documents WHERE path = $1", [path])).toBe(0);
    expect((await load()).delta!.written).toEqual(only({ new: 1 }));
    // Only with the foreign keys switched off (a restore does that) can a row lose its text.
    await db.open.query("SET session_replication_role = replica");
    try {
      await db.open.query("DELETE FROM content WHERE hash = $1", [r!.hash]);
    } finally {
      await db.open.query("SET session_replication_role = DEFAULT");
    }
    expect(await count("open", "origin_documents WHERE path = $1", [path])).toBe(1);
    expect((await load()).delta!.written).toEqual(only({ textMissing: 1 }));
    expect(await count("open", "content WHERE hash = $1", [r!.hash])).toBe(1);
  }, T);

  it("ONE new private chunk moves its whole old session, and nothing of it stays open", async () => {
    await base();
    put("2026/09/open-a__c03.md", chunk("open-a", 3, PRIVATE_LINE));
    const s = await load();
    expect(s.delta).toMatchObject({ unchanged: 6, written: only({ movedToPrivate: 3, new: 1 }), openCopies: 3 });
    expect(await count("priv", "origin_documents WHERE session_id = 'open-a'")).toBe(4);
    const hashes = (await rows<{ hash: string }>("priv", "SELECT hash FROM origin_documents WHERE session_id = 'open-a'")).map(x => x.hash);
    expect(await count("priv", "content WHERE hash = ANY($1::text[])", [hashes])).toBe(4);
    expect((await rows("priv", "SELECT DISTINCT hash FROM content_vectors WHERE hash = ANY($1::text[])", [hashes])).length).toBe(4);
    expect(await count("open", "origin_documents WHERE path LIKE '%open-a%'")).toBe(0);
    expect(await count("open", "content WHERE hash = ANY($1::text[])", [hashes])).toBe(0);
    expect(await count("open", "content_vectors WHERE hash = ANY($1::text[])", [hashes])).toBe(0);
    expect((await load()).delta).toMatchObject({ unchanged: 10, openCopies: 0 });
  }, T);

  it("an open copy left behind by an UNCHANGED private document is removed: row, text and vector", async () => {
    await base();
    const priv = await rows<{ hash: string; path: string; doc: string }>("priv",
      "SELECT o.hash, o.path, c.doc FROM origin_documents o JOIN content c USING (hash) ORDER BY path");
    const vector = `[${new Array(DIM).fill(0.1).join(",")}]`;
    const putOpen = async (hash: string, doc: string, row?: string) => {
      await db.open.query("INSERT INTO content (hash, doc) VALUES ($1, $2)", [hash, doc]);
      await db.open.query(
        "INSERT INTO content_vectors (hash, seq, pos, model, embedding) VALUES ($1, 0, 0, 'embeddinggemma', $2::vector)", [hash, vector]);
      if (row) await db.open.query(
        "INSERT INTO origin_documents (collection, path, title, hash, authored_at) VALUES ('monchujo', $1, 't', $2, '2026-09-01T10:00:00Z')", [row, hash]);
    };
    const open = await rows("open", "SELECT id, xmin::text AS x FROM origin_documents ORDER BY id");
    const old = "synthetic older text of the second document";
    await putOpen(priv[0]!.hash, priv[0]!.doc, priv[0]!.path); // row and text
    await putOpen(hashContent(old), old, priv[1]!.path);       // a row with an OLDER text
    await putOpen(priv[2]!.hash, priv[2]!.doc);                // the text alone
    const privBefore = await rows("priv", "SELECT id, xmin::text AS x FROM origin_documents ORDER BY id");

    const dry = await load({ dryRun: true });
    expect(dry.delta!.openCopies).toBe(3);
    expect(await count("open", "content WHERE hash = $1", [priv[0]!.hash])).toBe(1);

    const s = await load();
    expect(s.recordsWritten).toBe(0);
    expect(s.delta).toMatchObject({ unchanged: 9, openCopies: 3 });
    expect(s.sfwResidueRemoved).toEqual({ originRows: 2, contentRows: 3, vectorRows: 3 });
    const gone = [...priv.map(p => p.hash), hashContent(old)];
    expect(await count("open", "content WHERE hash = ANY($1::text[])", [gone])).toBe(0);
    expect(await count("open", "content_vectors WHERE hash = ANY($1::text[])", [gone])).toBe(0);
    expect(await rows("open", "SELECT id, xmin::text AS x FROM origin_documents ORDER BY id")).toEqual(open);
    expect(await rows("priv", "SELECT id, xmin::text AS x FROM origin_documents ORDER BY id")).toEqual(privBefore);
  }, T);

  it("two rows for one path: the path is written as before, the other row stays", async () => {
    await base();
    const path = "2026/09/open-b__c02.md";
    await db.open.query(
      `INSERT INTO origin_documents (collection, path, title, hash, authored_at, active)
       SELECT collection, path, title, hash, authored_at + interval '1 day', false FROM origin_documents WHERE path = $1`, [path]);
    const s = await load();
    expect(s.delta).toMatchObject({ unchanged: 8, written: only({ severalRows: 1 }) });
    expect(await rows("open", "SELECT active FROM origin_documents WHERE path = $1 ORDER BY authored_at", [path]))
      .toEqual([{ active: true }, { active: false }]);
  }, T);

  it("an archived row stays archived, unchanged or written again", async () => {
    await base();
    const path = "2026/09/open-b__c00.md";
    const state = () => rows("open", "SELECT active, archived_at IS NOT NULL AS archived FROM origin_documents WHERE path = $1", [path]);
    await db.open.query("UPDATE origin_documents SET active = false, archived_at = now() WHERE path = $1", [path]);
    expect((await load()).recordsWritten).toBe(0);
    expect(await state()).toEqual([{ active: false, archived: true }]);
    put(path, chunk("open-b", 0, "assistant: changed while archived"));
    expect((await load()).recordsWritten).toBe(1);
    expect(await state()).toEqual([{ active: false, archived: true }]);
  }, T);

  /** One of everything: new, changed, altered, bare, stray, archived, turned private, left open. */
  async function mix(): Promise<void> {
    await base();
    await db.open.query("UPDATE origin_documents SET active = false WHERE path LIKE '%open-b__c00%'");
    await db.open.query("UPDATE origin_documents SET cwd = 'x', chunk_index = 9 WHERE path LIKE '%open-b__c01%'");
    await db.open.query(
      `INSERT INTO origin_documents (collection, path, title, hash, authored_at)
       SELECT collection, path, 'stray', hash, authored_at + interval '1 day' FROM origin_documents WHERE path LIKE '%open-b__c02%'`);
    await db.priv.query("DELETE FROM content_vectors WHERE hash = (SELECT hash FROM origin_documents WHERE path LIKE '%priv-p__c00%')");
    const [p] = await rows<{ hash: string; path: string; doc: string }>("priv",
      "SELECT hash, path, doc FROM origin_documents JOIN content USING (hash) WHERE path LIKE '%priv-p__c02%'");
    await db.open.query("INSERT INTO content (hash, doc) VALUES ($1, $2)", [p!.hash, p!.doc]);
    await db.open.query(
      "INSERT INTO origin_documents (collection, path, title, hash) VALUES ('monchujo', $1, 't', $2)", [p!.path, p!.hash]);
    put("2026/09/open-a__c03.md", chunk("open-a", 3, PRIVATE_LINE));
    put("2026/09/priv-p__c01.md", chunk("priv-p", 1, `${PRIVATE_LINE}\nassistant: more`));
    put("2026/11/open-n__c00.md", chunk("open-n", 0, "assistant: n", { ts: "2026-11-01T00:00:00Z" }));
  }

  it("the new way and --full end in the same database state", async () => {
    await mix();
    const s = await load();
    expect(s.delta!.written).toEqual(only({
      new: 2, movedToPrivate: 3, severalRows: 1, valuesChanged: 1, vectorsMissing: 1, textChanged: 1,
    }));
    expect(s.delta!.unchanged).toBe(2);
    const newWay = await logical();
    await wipe();
    await mix();
    const f = await load({ full: true });
    expect(f.recordsWritten).toBe(11);
    expect(f.delta).toBeNull();
    expect(newWay).toEqual(await logical());
    expect([s.classifiedNsfwDocs, s.classifiedNsfwSessions]).toEqual([f.classifiedNsfwDocs, f.classifiedNsfwSessions]);
  }, 120_000);

  it("--dry-run writes nothing, embeds nothing, and says what the load then does", async () => {
    await mix();
    const before = await physical();
    const dry = await load({ dryRun: true });
    expect(await physical()).toEqual(before);
    expect(embedded).toEqual([]);
    expect(dry.recordsWritten).toBe(0);
    const real = await load();
    expect(real.recordsWritten).toBe(9);
    const { dryRun: a, readMs: _1, compareMs: _2, ...said } = dry.delta!;
    const { dryRun: b, readMs: _3, compareMs: _4, ...done } = real.delta!;
    expect([a, b]).toEqual([true, false]);
    expect(said).toEqual(done);
    for (const k of ["filesSeen", "perMonth", "unassigned", "recordTypeBacklog", "classifiedNsfwDocs", "classifiedNsfwSessions", "ambiguousSessions"] as const) {
      expect({ k, v: dry[k] }).toEqual({ k, v: real[k] });
    }
    await expect(load({ dryRun: true, full: true })).rejects.toThrow("--full");
  }, T);

  it("--limit and --month choose among what has to be written; the dry run chooses the same", async () => {
    await base();
    for (let i = 0; i < 3; i++) put(`2026/10/open-l__c0${i}.md`, chunk("open-l", i, `assistant: l${i}`, { ts: "2026-10-01T00:00:00Z" }));
    put("2026/11/open-m__c00.md", chunk("open-m", 0, "assistant: m", { ts: "2026-11-01T00:00:00Z" }));
    for (const [opts, n] of [[{ limit: 2 }, 2], [{ month: "2026-11" }, 1], [{}, 1]] as const) {
      const dry = await load({ ...opts, dryRun: true });
      const s = await load(opts);
      expect(s.recordsWritten).toBe(n);
      expect(s.delta!.written.new).toBe(n);
      expect([dry.delta!.written, dry.delta!.leftOut]).toEqual([s.delta!.written, s.delta!.leftOut]);
      expect(s.delta!.unchanged + n + s.delta!.leftOut).toBe(13);
    }
  }, T);

  it("the command line: the summary line keeps its form, a dry run has another, no path or title in it", async () => {
    await base();
    await closePool();
    put("2026/09/undated__c00.md", "---\nsession_id: undated\n---\n\n# Undated title\n\nassistant: x\n");
    const run = (...flags: string[]) => {
      const p = Bun.spawnSync([process.execPath, "src/pg/cli.ts", "origin-load", "--collection", "monchujo", "--no-embed", ...flags],
        { cwd: join(import.meta.dir, "../.."), env: { ...process.env } });
      return { code: p.exitCode, out: p.stdout.toString() };
    };
    // The form tools/clawmem-pg-reindex reads (_ORIGIN_SUMMARY_RE).
    const summary = /^(\S+): (\d+) records written of (\d+) seen, (\d+) hashes already embedded \(not re-embedded\), (\d+) fragments embedded, (\d+) embed failures/m;
    const dry = run("--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/^DRY RUN monchujo: 10 files seen, nothing written/);
    expect(dry.out).toContain("9 unchanged; would write: 1 new,");
    expect(dry.out).not.toMatch(summary);
    expect(dry.out).not.toContain("undated__c00");
    expect(dry.out).not.toContain("Undated title");
    expect(await count("open", "origin_documents")).toBe(6);
    const real = run();
    expect(real.out.match(summary)?.slice(1)).toEqual(["monchujo", "1", "10", "0", "0", "0"]);
    expect(real.out).toContain("9 unchanged; written: 1 new,");
    // The form tools/clawmem-pg-reindex reads (_ORIGIN_LEFT_RE), in every kind of run.
    for (const out of [dry.out, real.out]) expect(out).toMatch(/^  0 left for the next run \(/m);
    // Said by a run that wrote; a dry run cannot know it (_ORIGIN_OPEN_RE there).
    expect(real.out).toMatch(/^  0 copies of private sessions left in the open database$/m);
    expect(dry.out).not.toContain("left in the open database");
    const full = run("--full");
    expect(full.out.match(summary)?.slice(1, 4)).toEqual(["monchujo", "10", "10"]);
    expect(full.out).toMatch(/^  0 left for the next run \(/m);
    expect(run("--full", "--dry-run").code).toBe(1);
  }, T);

  it("no command names a planted file or quotes its header, whatever it prints (4k2sd.10)", async () => {
    await base();
    await closePool();
    const PLANTS = ["plantedpath", "zorblatt", "wumpletype"];
    const broken = "2026/09/plantedpath-broken__c00.md";
    const plant = () => {
      put(broken, "---\ntitle: !zorblatt x\n---\n\nplain\n");
      put("2026/09/plantedpath-type__c00.md", chunk("plantedpath-type", 0, "assistant: t").replace("session-transcript", "wumpletype"));
    };
    const found = new Set<string>();
    const run = (args: string[], open = false) => {
      const env: Record<string, string | undefined> = { ...process.env, INDEX_PATH: join(configDir, "none.sqlite") };
      if (open) env.CLAWMEM_OPEN_COLLECTIONS = "monchujo";
      else delete env.CLAWMEM_OPEN_COLLECTIONS;
      const p = Bun.spawnSync([process.execPath, "src/pg/cli.ts", ...args], { cwd: join(import.meta.dir, "../.."), env });
      const all = p.stdout.toString() + p.stderr.toString();
      const names = PLANTS.filter(w => all.includes(w));
      if (open) names.forEach(w => found.add(w));
      else expect({ args, names, all: names.length ? all : "" }).toEqual({ args, names: [], all: "" });
      return { code: p.exitCode, all };
    };
    const load = ["origin-load", "--collection", "monchujo", "--no-embed"];
    const reindex = ["reindex", "--collection", "monchujo", "--no-embed"];
    plant();
    for (const open of [false, true]) {
      expect(run([...load, "--dry-run"], open).code).toBe(0);
      const full = run([...load, "--full"], open);
      expect(full.code).toBe(0);
      expect(full.all).toMatch(/: 1 record\(s\) with no resolvable authored_at/);
      // An empty file stops the load, and its error lists the file.
      put(broken, "");
      const stopped = run(load, open);
      expect(stopped.code).toBe(1);
      expect(stopped.all).toContain("1 of 11 files of monchujo cannot be read or are empty");
      expect(stopped.all.includes("plantedpath-broken")).toBe(open);
      plant();
      expect(run(reindex, open).all).toContain("UNPARSEABLE FRONTMATTER: 1 document(s)");
      rmSync(join(root, broken));
      const gone = run(reindex, open);
      expect(gone.all).toContain("deactivated: 1 document(s)");
      expect(gone.all.includes("plantedpath-broken")).toBe(open);
      plant();
      for (const other of [
        ["origin-lifecycle-sync", "--collection", "monchujo", "--sqlite-db", "/none/plantedpath__c1.md"],
        ["status"], ["origin-partitions"], ["gc", "--dry-run"], ["no-such-command"],
      ]) run(other, open);
    }
    // Control: with the collection opened the same runs do print all three.
    expect([...found].sort()).toEqual([...PLANTS].sort());
  }, T);

  it("reindex of everything hides the private collection only, in one run (4k2sd.10)", async () => {
    await closePool();
    const docs = join(configDir, "docs");
    mkdirSync(docs, { recursive: true });
    const bad = (word: string) => `---\ntitle: !${word} x\n---\n\nbody of ${word}\n`;
    put("2026/09/plantedpath-broken__c00.md", bad("zorblatt"));
    writeFileSync(join(docs, "openpath-broken.md"), bad("quuxtag"));
    const config = join(configDir, "index.yml");
    const before = readFileSync(config, "utf-8");
    writeFileSync(config, `${before}  docs:\n    path: ${docs}\n    pattern: "**/*.md"\n`);
    // An embedding server that refuses and repeats what it was given.
    const echo = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async req => new Response(await req.text(), { status: 400 }),
    });
    try {
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.CLAWMEM_OPEN_COLLECTIONS;
      env.CLAWMEM_EMBED_URL = `http://127.0.0.1:${echo.port}`;
      env.CLAWMEM_NO_LOCAL_MODELS = "true";
      const run = async (...flags: string[]) => {
        const p = Bun.spawn([process.execPath, "src/pg/cli.ts", "reindex", "--no-gc", ...flags],
          { cwd: join(import.meta.dir, "../.."), env, stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return out + err;
      };
      for (const all of [await run(), await run("--collection", "docs,monchujo")]) {
        expect(all).toContain("HTTP 400 (answer not shown)");
        expect(all).toMatch(/HTTP 400: .*body of quuxtag/);
        expect(all.match(/UNPARSEABLE FRONTMATTER: 1 document/g)?.length).toBe(2);
        for (const w of ["plantedpath", "zorblatt"]) expect(all).not.toContain(w);
        for (const w of ["openpath-broken.md", "quuxtag"]) expect(all).toContain(w);
      }
    } finally {
      writeFileSync(config, before);
      echo.stop(true);
    }
  }, T);
});
