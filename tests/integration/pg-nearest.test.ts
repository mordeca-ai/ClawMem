/**
 * Meaning search from Postgres (master-harness-vn4rz.174): src/pg/nearest.ts, migration 016 and the
 * branch in searchVec that asks them. Real Postgres, a real SQLite index, a false embedding server.
 *
 * Run through `clawmem-lander pg-itest -- bun test tests/integration/pg-nearest.test.ts`, which gives
 * two throwaway databases. Skips without them.
 *
 * Every text has a header in Postgres' copy and none in SQLite's, as in production: the same document
 * has two checksums, so a join by checksum finds nothing here either.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import pg from "pg";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgTestSchema, quoteIdent, PG_TEST_SETUP_TIMEOUT_MS, type PgTestSchema } from "./pg-test-schema.ts";
import { fakeEmbedVector, startFakeEmbedServer, type FakeEmbedServer } from "../helpers/fake-embed-server.ts";
import { servePort } from "../helpers/serve-port.ts";
import { toVectorLiteral } from "../../src/pg/client.ts";
import { setPgSchema } from "../../src/pg/config.ts";
import { buildNearestQuery, closeNearestPools, EXACT_PLANNER_SETTINGS, NEAREST_PLANNER_SETTINGS, nearestPassages } from "../../src/pg/nearest.ts";
import { hashContent } from "../../src/indexer.ts";
import { markClosed, markOpen } from "../../src/closed-collections.ts";
import { createStore, type SearchResult, type Store } from "../../src/store.ts";
import { withVecSource, type VecSourceReport } from "../../src/vec-source.ts";
import { createWorkerLegPool } from "../../src/vec-legs.ts";

setDefaultTimeout(0); // no wall clock in a test (ADR-0213)

const OPEN = process.env.CLAWMEM_PG_URL;
const PRIVATE = process.env.CLAWMEM_PG_NSFW_URL;
const d = OPEN && PRIVATE ? describe : describe.skip;
if (!OPEN || !PRIVATE) console.log("[SKIP] pg-nearest: needs CLAWMEM_PG_URL and CLAWMEM_PG_NSFW_URL");

const DIM = 768;
const MODEL = "fake-embed-a";
const Q = "orbital ferry schedule";
/** Nothing listens there. A closed port is not refused on this host, so the connection's own bound ends it. */
const NOWHERE = "postgres://x:y@127.0.0.1:1/clawmem_itest_none";
const REPO = new URL("../..", import.meta.url).pathname;

type Fixture = { collection: string; path: string; body: string; sqlite: "active" | "archived" | "invalidated" | "absent"; open?: "active" | "archived"; private?: "active" };
const DOCS: Fixture[] = [
  { collection: "notes", path: "ferry.md", body: "orbital ferry schedule for the week", sqlite: "active", open: "active" },
  { collection: "notes", path: "dock.md", body: "docking bay rota and ferry crews", sqlite: "active", open: "active" },
  { collection: "notes", path: "gone.md", body: "orbital ferry schedule retired note", sqlite: "archived", open: "active" },
  { collection: "notes", path: "wrong.md", body: "orbital ferry schedule proven wrong", sqlite: "invalidated", open: "active" },
  { collection: "notes", path: "never-here.md", body: "orbital ferry schedule elsewhere", sqlite: "absent", open: "active" },
  { collection: "monchujo", path: "records/one.md", body: "orbital ferry schedule asked in a session", sqlite: "active", open: "active" },
  { collection: "monchujo", path: "records/old.md", body: "orbital ferry schedule old session", sqlite: "active", open: "archived" },
  { collection: "monchujo", path: "records/private.md", body: "orbital ferry schedule private session", sqlite: "active", private: "active" },
  { collection: "persona", path: "diary.md", body: "orbital ferry schedule persona diary", sqlite: "active", private: "active" },
];
const ARCHIVED_OR_ABSENT = ["notes/gone.md", "notes/wrong.md", "notes/never-here.md"];

const inPostgres = (f: Fixture) => `---\ntitle: ${f.path}\n---\n${f.body}`;

async function seedPg(c: pg.PoolClient, which: "open" | "private"): Promise<void> {
  for (const f of DOCS) {
    const state = f[which];
    if (!state) continue;
    const hash = hashContent(inPostgres(f));
    await c.query("INSERT INTO content (hash, doc) VALUES ($1, $2)", [hash, inPostgres(f)]);
    const transcript = f.collection === "monchujo" || which === "private";
    await c.query(
      `INSERT INTO ${transcript ? "origin_documents" : "documents"} (collection, path, title, hash, active) VALUES ($1, $2, $2, $3, $4)`,
      [f.collection, f.path, hash, state === "active"],
    );
    await c.query("INSERT INTO content_vectors (hash, seq, model, embedding) VALUES ($1, 0, $2, $3::vector)",
      [hash, MODEL, toVectorLiteral(fakeEmbedVector(f.body, DIM))]);
  }
  if (which === "open") return;
  // 600 passages of a persona, all nearer to the prompt than the one private transcript
  await c.query("INSERT INTO content (hash, doc) SELECT 'near-' || i, 'x' FROM generate_series(1, 600) i");
  await c.query("INSERT INTO origin_documents (collection, path, title, hash) SELECT 'persona', 'near-' || i, 't', 'near-' || i FROM generate_series(1, 600) i");
  await c.query(`INSERT INTO content_vectors (hash, model, embedding)
    SELECT 'near-' || i, $2, ARRAY(SELECT x + (random() - 0.5) * 0.001 + 0 * i FROM unnest($1::float8[]) x)::vector FROM generate_series(1, 600) i`, [fakeEmbedVector(Q, DIM), MODEL]);
}

d("meaning search from Postgres (vn4rz.174)", () => {
  let open: PgTestSchema;
  let secret: PgTestSchema;
  let embed: FakeEmbedServer;
  let store: Store;
  const root = mkdtempSync(join(tmpdir(), "clawmem-pg-nearest-"));
  const db = join(root, "index.sqlite");
  const before = { ...process.env };
  const reports: VecSourceReport[] = [];

  beforeAll(async () => {
    open = createPgTestSchema({ url: OPEN!, prefix: "nearest", dim: DIM, seed: c => seedPg(c, "open") });
    secret = createPgTestSchema({ url: PRIVATE!, prefix: "nearest_p", dim: DIM, seed: c => seedPg(c, "private") });
    await Promise.all([open.setup(), secret.setup()]);
    // One schema name is configured for both databases, so the second takes the first one's.
    await secret.pool.query(`ALTER SCHEMA ${quoteIdent(secret.schema)} RENAME TO ${quoteIdent(open.schema)}`);
    embed = startFakeEmbedServer({ dim: DIM, model: MODEL });
    Object.assign(process.env, {
      CLAWMEM_EMBED_URL: embed.url, CLAWMEM_EMBED_MODEL: MODEL, CLAWMEM_NO_LOCAL_MODELS: "true",
      CLAWMEM_PG_SCHEMA: open.schema, CLAWMEM_CONFIG_DIR: root, CLAWMEM_VEC_SCAN_TEST_LOG: join(root, "scan.log"),
      CLAWMEM_VEC_PG_BUDGET_MS: "60000", CLAWMEM_VEC_PG_CONNECT_MS: "60000",
    });
    setPgSchema(open.schema);
    store = createStore(db);
    store.ensureVecTable(DIM);
    const now = new Date().toISOString();
    for (const f of DOCS) {
      if (f.sqlite === "absent") continue;
      const hash = hashContent(f.body);
      store.insertContent(hash, f.body, now);
      store.insertDocument(f.collection, f.path, f.path, hash, now, now);
      if (f.sqlite === "archived") store.db.prepare("UPDATE documents SET active = 0 WHERE path = ?").run(f.path);
      else if (f.sqlite === "invalidated") store.db.prepare("UPDATE documents SET invalidated_at = ? WHERE path = ?").run(now, f.path);
      else store.insertEmbedding(hash, 0, 0, new Float32Array(fakeEmbedVector(f.body, DIM)), MODEL, now, "full", undefined, `${f.collection}/${f.path}`);
    }
  }, PG_TEST_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await closeNearestPools();
    store?.close();
    embed?.stop();
    setPgSchema(null);
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
    await open?.settled();
    await secret?.settled();
    await secret?.pool.query(`DROP SCHEMA IF EXISTS ${quoteIdent(open.schema)} CASCADE`).catch(() => {});
    await Promise.all([open?.teardown(), secret?.teardown()]);
    rmSync(root, { recursive: true, force: true });
  }, PG_TEST_SETUP_TIMEOUT_MS);

  afterEach(async () => {
    await closeNearestPools();
    delete process.env.CLAWMEM_VEC_SOURCE;
    delete process.env.CLAWMEM_VEC_PG_PRIVATE_COLLECTIONS;
    process.env.CLAWMEM_VEC_PG_BUDGET_MS = "60000";
    process.env.CLAWMEM_VEC_PG_CONNECT_MS = "60000";
    process.env.CLAWMEM_PG_URL = OPEN;
    process.env.CLAWMEM_PG_NSFW_URL = PRIVATE;
  });

  const scans = async () => (await Bun.file(join(root, "scan.log")).text().catch(() => "")).split("\n").filter(Boolean).length;
  const paths = (r: SearchResult[]) => r.map(x => x.displayPath);
  async function search(source?: "postgres", collections?: string[]): Promise<{ results: SearchResult[]; scanned: number }> {
    if (source) process.env.CLAWMEM_VEC_SOURCE = source;
    else delete process.env.CLAWMEM_VEC_SOURCE;
    reports.length = 0;
    const at = await scans();
    const results = await withVecSource(r => reports.push(r), () => store.searchVec(Q, MODEL, 10, undefined, collections));
    return { results, scanned: (await scans()) - at };
  }

  it("gives SQLite's answer without SQLite's scan, for everything both stores hold", async () => {
    const sqlite = await search();
    expect(sqlite.scanned).toBe(1);
    expect(reports).toEqual([]);
    const postgres = await search("postgres");
    expect(postgres.scanned).toBe(0);
    expect(reports).toEqual(["postgres"]);
    const both = ["notes/ferry.md", "monchujo/records/one.md", "notes/dock.md"];
    expect(paths(postgres.results)).toEqual(both);
    const same = sqlite.results.filter(r => both.includes(r.displayPath));
    expect(postgres.results.map(r => ({ ...r, score: 0 }))).toEqual(same.map(r => ({ ...r, score: 0 })));
    postgres.results.forEach((r, i) => expect(r.score).toBeCloseTo(same[i]!.score, 3));
  });

  it("never brings back what is archived, invalidated or absent here, though Postgres still has it", async () => {
    const asked = await nearestPassages(fakeEmbedVector(Q, DIM), { model: MODEL, passages: 60, budgetMs: 60_000, connectMs: 60_000, privateCollections: [] });
    expect(asked.map(h => `${h.collection}/${h.path}`)).toEqual(expect.arrayContaining(ARCHIVED_OR_ABSENT));
    const { results } = await search("postgres");
    for (const p of ARCHIVED_OR_ABSENT) expect(paths(results)).not.toContain(p);
  });

  it("asks the private database only for the collections it is told", async () => {
    expect(paths((await search("postgres")).results)).not.toContain("monchujo/records/private.md");
    process.env.CLAWMEM_VEC_PG_PRIVATE_COLLECTIONS = "monchujo";
    const { results } = await search("postgres");
    expect(paths(results)).toContain("monchujo/records/private.md");
    expect(paths(results)).not.toContain("persona/diary.md");
  });

  it("leaves a search of named collections, and one with closed collections, to SQLite", async () => {
    expect((await search("postgres", ["notes"])).scanned).toBe(1);
    expect(reports).toEqual([]);
    markClosed(store.db, "monchujo");
    try {
      const { results } = await search("postgres");
      expect(reports).toEqual([]);
      expect(paths(results)).toContain("notes/ferry.md");
      expect(paths(results).filter(p => p.startsWith("monchujo/"))).toEqual([]);
    } finally {
      markOpen(store.db, "monchujo");
    }
  });

  it("leaves out a collection that is closed while the question is on its way", async () => {
    const locker = await open.pool.connect();
    try {
      await locker.query(`BEGIN; LOCK TABLE ${quoteIdent(open.schema)}.origin_documents IN ACCESS EXCLUSIVE MODE`);
      const asked = search("postgres");
      while ((await open.pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'clawmem-nearest-sfw' AND wait_event_type = 'Lock' AND datname = current_database()")).rowCount === 0) await Bun.sleep(20);
      markClosed(store.db, "monchujo");
      await locker.query("ROLLBACK");
      const { results } = await asked;
      expect(reports).toEqual(["postgres"]);
      expect(paths(results)).toContain("notes/ferry.md");
      expect(paths(results).filter(x => x.startsWith("monchujo/"))).toEqual([]);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
      markOpen(store.db, "monchujo");
    }
  });

  /** Stands before the real Postgres. Once it sees the question for the nearest passages it does as told. */
  async function proxy(onQuestion: (sql: string) => "pass" | "drop" | "silence", to = OPEN!): Promise<{ url: string; connections: () => number; close: () => void }> {
    const target = new URL(to);
    const sockets = new Set<Socket>();
    let n = 0;
    const server = createServer(client => {
      n++;
      const up = connect(Number(target.port), target.hostname);
      let quiet = false;
      for (const s of [client, up]) { sockets.add(s); s.on("error", () => {}); s.on("close", () => { client.destroy(); up.destroy(); }); }
      client.on("data", b => {
        const act = b.includes("near AS MATERIALIZED") ? onQuestion(b.toString()) : "pass";
        if (act === "drop") client.destroy();
        else if (act === "silence") quiet = true;
        if (act === "pass" && !quiet) up.write(b);
      });
      up.on("data", b => { if (!quiet) client.write(b); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = new URL(to);
    url.hostname = "127.0.0.1";
    url.port = String((server.address() as AddressInfo).port);
    return { url: url.href, connections: () => n, close: () => { server.close(); for (const s of sockets) s.destroy(); } };
  }

  /** What each database was asked, in order: by its index, or exactly. */
  async function asked(passages: number, privateCollections: string[]): Promise<{ open: string[]; private: string[]; paths: string[] }> {
    const heard = { open: [] as string[], private: [] as string[] };
    const note = (to: string[]) => (sql: string) => {
      const tier = sql.includes("FROM origin_documents d") ? "transcripts" : "documents";
      to.push(`${tier} ${sql.includes("no index has this expression") ? "exactly" : "by index"}`);
      return "pass" as const;
    };
    const [a, b] = [await proxy(note(heard.open)), await proxy(note(heard.private), PRIVATE!)];
    process.env.CLAWMEM_PG_URL = a.url;
    process.env.CLAWMEM_PG_NSFW_URL = b.url;
    try {
      const hits = await nearestPassages(fakeEmbedVector(Q, DIM), { model: MODEL, passages, budgetMs: 60_000, connectMs: 60_000, privateCollections });
      return { ...heard, paths: hits.map(h => `${h.collection}/${h.path}`) };
    } finally {
      await closeNearestPools();
      a.close();
      b.close();
    }
  }

  // An index walk may miss a passage that is there, which cannot be staged on a small table: so what is tested
  // is the question, not a miss.
  it("asks the private database exactly, and finds the one wanted among hundreds of nearer others", async () => {
    const r = await asked(1, ["monchujo"]);
    expect(r.private).toEqual(["transcripts exactly"]);
    expect(r.paths).toContain("monchujo/records/private.md");
    expect(r.paths.filter(x => x.startsWith("persona/"))).toEqual([]);
  });

  it("asks the open database by its indexes, and again exactly only when an answer is short", async () => {
    expect((await asked(1, [])).open).toEqual(["documents by index", "transcripts by index"]);
    // Five active documents and one active transcript: three are enough documents, not enough transcripts.
    expect((await asked(3, [])).open).toEqual(["documents by index", "transcripts by index", "transcripts exactly"]);
  });

  it("is not fooled by one text stored under many paths: that is one passage, not many", async () => {
    const t = `${quoteIdent(open.schema)}.origin_documents`;
    await open.pool.query(`INSERT INTO ${t} (collection, path, title, hash) SELECT 'monchujo', 'copies/' || i, 't', $1 FROM generate_series(1, 5) i`,
      [hashContent(inPostgres(DOCS.find(f => f.path === "records/one.md")!))]);
    try {
      expect((await asked(3, [])).open).toEqual(["documents by index", "transcripts by index", "transcripts exactly"]);
    } finally {
      await open.pool.query(`DELETE FROM ${t} WHERE path LIKE 'copies/%'`);
    }
  });

  it("asks again exactly when the index gives nothing at all", async () => {
    const t = `${quoteIdent(open.schema)}.origin_documents`;
    await open.pool.query(`UPDATE ${t} SET active = false WHERE path = 'records/one.md'`);
    try {
      expect((await asked(1, [])).open).toEqual(["documents by index", "transcripts by index", "transcripts exactly"]);
    } finally {
      await open.pool.query(`UPDATE ${t} SET active = true WHERE path = 'records/one.md'`);
    }
  });

  it("calls a question cut at its deadline a timeout, whichever timer comes first", async () => {
    let armed = false;
    const p = await proxy(() => (armed ? "silence" : "pass"));
    process.env.CLAWMEM_PG_URL = p.url;
    const real = globalThis.setTimeout;
    const ask = (budgetMs: number) => nearestPassages(fakeEmbedVector(Q, DIM), { model: MODEL, passages: 1, budgetMs, connectMs: 60_000, privateCollections: [] });
    try {
      await ask(60_000); // connects
      armed = true;
      // The cut comes 300 ms before the deadline and the caller's own timer a second after it, so the
      // connection's own report always arrives first. A very slow host leaves the cut where it was.
      const moved = (f: () => void, ms?: number, ...r: unknown[]) =>
        real(f, ms === 2000 ? 3000 : ms !== undefined && ms > 1500 && ms < 2000 ? ms - 300 : ms, ...(r as []));
      globalThis.setTimeout = moved as unknown as typeof setTimeout;
      expect(await ask(2000).catch((e: { reason?: string }) => e.reason)).toBe("timeout");
    } finally {
      globalThis.setTimeout = real;
      await closeNearestPools();
      p.close();
    }
  });

  it("keeps its connection when the deadline of an answered question passes", async () => {
    const p = await proxy(() => "pass");
    process.env.CLAWMEM_PG_URL = p.url;
    try {
      const ask = (budgetMs: number) => nearestPassages(fakeEmbedVector(Q, DIM), { model: MODEL, passages: 1, budgetMs, connectMs: 60_000, privateCollections: [] });
      await ask(60_000); // connects
      let budget = 500;
      while (!(await ask(budget).then(() => true, () => false))) budget *= 2; // a slow host needs longer
      const before = p.connections();
      await Bun.sleep(budget + 200);
      await ask(60_000);
      expect(p.connections()).toBe(before);
    } finally {
      await closeNearestPools();
      p.close();
    }
  });

  describe("falls back to the scan, and says so", () => {
    it("when the connection drops in mid-question", async () => {
      const p = await proxy(() => "drop");
      process.env.CLAWMEM_PG_URL = p.url;
      try {
        await expectFallback();
        const row = await timingRow({ CLAWMEM_VEC_SOURCE: "postgres" }); // in a worker of its own process
        expect([row.vec_pg, row.vec_pg_fallback, row.vec_leg_failed]).toEqual([0, 1, 0]);
      } finally {
        p.close();
      }
    });

    it("when questions are never answered, and the connections they held come back", async () => {
      let asked = 0;
      const p = await proxy(() => (++asked <= 2 ? "silence" : "pass"));
      process.env.CLAWMEM_PG_URL = p.url;
      try {
        process.env.CLAWMEM_VEC_PG_BUDGET_MS = "1500";
        while (asked < 2) await expectFallback(); // two is all the pool holds
        process.env.CLAWMEM_VEC_PG_BUDGET_MS = "60000";
        expect((await search("postgres")).scanned).toBe(0);
        expect(reports).toEqual(["postgres"]);
      } finally {
        p.close();
      }
    });

    it("and leaves the scan its share of a caller's own deadline", async () => {
      const locker = await open.pool.connect();
      try {
        await locker.query(`BEGIN; LOCK TABLE ${quoteIdent(open.schema)}.origin_documents IN ACCESS EXCLUSIVE MODE`);
        process.env.CLAWMEM_VEC_SOURCE = "postgres"; // budget: a minute, as everywhere here
        reports.length = 0;
        const results = await withVecSource(r => reports.push(r), () => store.searchVec(Q, MODEL, 10, undefined, undefined, undefined, Date.now() + 20_000));
        expect(reports).toEqual(["postgres_fallback"]);
        expect(paths(results)).toContain("notes/ferry.md");
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
    });

    it("with one line of fixed words: no address, no password, no error text", async () => {
      const said: string[] = [];
      const real = console.error;
      console.error = (...a: unknown[]) => { said.push(a.join(" ")); };
      process.env.CLAWMEM_PG_URL = NOWHERE;
      process.env.CLAWMEM_VEC_PG_CONNECT_MS = "200";
      try {
        await search("postgres");
      } finally {
        console.error = real;
      }
      expect(said).toEqual(["[clawmem] vectors from Postgres: unreachable; SQLite scans instead"]);
    });

    async function expectFallback(): Promise<void> {
      const sqlite = await search();
      const seen = embed.seen.length;
      const fallen = await search("postgres");
      expect(reports).toEqual(["postgres_fallback"]);
      expect(fallen.scanned).toBe(1);
      expect(fallen.results).toEqual(sqlite.results);
      expect(embed.seen.length - seen).toBe(1); // the prompt is embedded once, not again for the scan
    }

    it("when nothing listens", async () => {
      process.env.CLAWMEM_PG_URL = NOWHERE;
      process.env.CLAWMEM_VEC_PG_CONNECT_MS = "200"; // the budget stays at a minute: the connection's bound must end it
      const started = performance.now();
      await expectFallback();
      expect(performance.now() - started).toBeLessThan(50_000);
    });

    it("when the connection is taken but never answered", async () => {
      const silent: Server = createServer(() => {});
      await new Promise<void>(resolve => silent.listen(0, "127.0.0.1", resolve));
      process.env.CLAWMEM_PG_URL = `postgres://x:y@127.0.0.1:${(silent.address() as { port: number }).port}/clawmem_itest_none`;
      process.env.CLAWMEM_VEC_PG_CONNECT_MS = "200";
      try {
        await expectFallback();
      } finally {
        silent.close();
      }
    });

    it("when only the private database is out of reach", async () => {
      process.env.CLAWMEM_VEC_PG_PRIVATE_COLLECTIONS = "monchujo";
      process.env.CLAWMEM_PG_NSFW_URL = NOWHERE;
      await nearestPassages(fakeEmbedVector(Q, DIM), { model: MODEL, passages: 1, budgetMs: 60_000, connectMs: 60_000, privateCollections: [] });
      process.env.CLAWMEM_VEC_PG_CONNECT_MS = "200"; // the open database has its connection: this bounds the private one alone
      await expectFallback();
    });

    it("when nothing is configured", async () => {
      delete process.env.CLAWMEM_PG_URL;
      await expectFallback();
    });

    it("when the question is stuck behind a lock, and the next one is served again", async () => {
      const locker = await open.pool.connect();
      try {
        await locker.query(`BEGIN; LOCK TABLE ${quoteIdent(open.schema)}.origin_documents IN ACCESS EXCLUSIVE MODE`);
        process.env.CLAWMEM_VEC_PG_BUDGET_MS = "300";
        await expectFallback();
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
      process.env.CLAWMEM_VEC_PG_BUDGET_MS = "60000";
      expect((await search("postgres")).scanned).toBe(0);
      expect(reports).toEqual(["postgres"]);
    });

    it("when one stored vector is of another model", async () => {
      const t = `${quoteIdent(open.schema)}.content_vectors`;
      const hash = hashContent(inPostgres(DOCS[1]!));
      await open.pool.query(`UPDATE ${t} SET model = 'zz-other' WHERE hash = $1`, [hash]);
      try {
        await expectFallback();
      } finally {
        await open.pool.query(`UPDATE ${t} SET model = $2 WHERE hash = $1`, [hash, MODEL]);
      }
    });
  });

  it("the leg worker reports a fallback BEFORE its scan, so a deadline cannot hide it", async () => {
    // A process of its own: a worker gets the environment its process started with.
    const driver = `
      import { createWorkerLegPool } from ${JSON.stringify(join(REPO, "src/vec-legs.ts"))};
      const o = { dbPath: ${JSON.stringify(db)}, model: "${MODEL}", limit: 10 };
      const pool = createWorkerLegPool(1, o); const heard = [];
      await pool.runLegOn("${Q}", { ...o, onVecSource: r => heard.push([r, performance.now()]) });
      console.log(JSON.stringify({ heard: heard.map(h => h[0]), early: performance.now() - heard[0][1] }));
      process.exit(0);`;
    const env = { ...process.env, CLAWMEM_VEC_SOURCE: "postgres", CLAWMEM_PG_URL: NOWHERE, CLAWMEM_VEC_PG_CONNECT_MS: "200",
      CLAWMEM_VEC_SCAN_TEST_BLOCK_MS: "1500" }; // a native sleep where the scan would be
    const p = Bun.spawn([process.execPath, "-e", driver], { env, cwd: REPO, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (!out) throw new Error(err.slice(0, 500));
    const said = JSON.parse(out);
    expect(said.heard).toEqual(["postgres_fallback"]);
    expect(said.early).toBeGreaterThan(1000);
  });

  it("serve skips Postgres after three failures, across requests, and counts each", async () => {
    const env = { ...process.env, INDEX_PATH: db, CLAWMEM_QUERY_TIMING: "1", CLAWMEM_QUERY_VEC_DEADLINE_MS: "60000", CLAWMEM_QUERY_EXPAND: "off",
      CLAWMEM_RERANK_URL: embed.url, CLAWMEM_VEC_SOURCE: "postgres", CLAWMEM_PG_URL: NOWHERE, CLAWMEM_VEC_PG_CONNECT_MS: "200" };
    const p = Bun.spawn([process.execPath, join(REPO, "src/clawmem.ts"), "serve", "--host", "127.0.0.1", "--port", "0"], { env, stdout: "pipe", stderr: "pipe" });
    const err = new Response(p.stderr).text();
    try {
      const port = await servePort(p, err);
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`http://127.0.0.1:${port}/query`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: Q }) });
        expect(r.status).toBe(200);
        expect(JSON.stringify(await r.json())).toContain("ferry.md");
      }
    } finally {
      p.kill();
    }
    const rows = (await err).split("\n").filter(l => l.startsWith("[query-timing] ")).map(l => JSON.parse(l.slice(15)).counts);
    expect(rows.map(c => [c.vec_pg, c.vec_pg_fallback, c.vec_pg_skipped])).toEqual([[0, 1, 0], [0, 1, 0], [0, 1, 0], [0, 0, 1], [0, 0, 1]]);
  });

  async function timingRow(extra: Record<string, string>): Promise<Record<string, number>> {
    const env = { ...process.env, INDEX_PATH: db, CLAWMEM_QUERY_TIMING: "1", CLAWMEM_QUERY_VEC_DEADLINE_MS: "60000",
      CLAWMEM_QUERY_EXPAND: "off", CLAWMEM_RERANK_URL: embed.url, CLAWMEM_FOCUS_ROOT: join(root, "focus"), ...extra };
    const p = Bun.spawn([process.execPath, join(REPO, "src/clawmem.ts"), "query", Q, "--json"], { env, stdout: "pipe", stderr: "pipe" });
    const [err] = await Promise.all([new Response(p.stderr).text(), new Response(p.stdout).text(), p.exited]);
    const line = err.split("\n").find(l => l.startsWith("[query-timing] "));
    if (!line) throw new Error(`no timing row: ${err.slice(0, 500)}`);
    return JSON.parse(line.slice("[query-timing] ".length)).counts;
  }

  it("the timing row counts what served the search; without the setting it is as before", async () => {
    const [off, on, down] = [
      await timingRow({}),
      await timingRow({ CLAWMEM_VEC_SOURCE: "postgres" }),
      await timingRow({ CLAWMEM_VEC_SOURCE: "postgres", CLAWMEM_PG_URL: NOWHERE, CLAWMEM_VEC_PG_CONNECT_MS: "200" }),
    ];
    expect(Object.keys(off).filter(k => k.startsWith("vec_pg"))).toEqual([]);
    expect([on.vec_pg, on.vec_pg_fallback]).toEqual([1, 0]);
    expect([down.vec_pg, down.vec_pg_fallback]).toEqual([0, 1]);
  });

  it("the planner takes each tier's own index, and it finds what an exact search finds", async () => {
    await open.withSchema(async c => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT setseed(0.174)");
        for (const [table, n] of [["documents", 1000], ["origin_documents", 1000]] as const) {
          await c.query(`INSERT INTO content (hash, doc) SELECT '${table}-' || i, 'filler' FROM generate_series(1, ${n}) i`);
          await c.query(`INSERT INTO ${table} (collection, path, title, hash) SELECT 'filler', '${table}-' || i, 't', '${table}-' || i FROM generate_series(1, ${n}) i`);
          await c.query(`INSERT INTO content_vectors (hash, model, embedding)
            SELECT '${table}-' || i, '${MODEL}', ARRAY(SELECT random() - 0.5 + 0 * i.i FROM generate_series(1, ${DIM}))::vector FROM generate_series(1, ${n}) i(i)`);
        }
        await c.query("ANALYZE content_vectors; ANALYZE documents; ANALYZE origin_documents; ANALYZE content");
        await c.query(`${NEAREST_PLANNER_SETTINGS}; SET LOCAL hnsw.ef_search = 400`);
        const probe = [toVectorLiteral(fakeEmbedVector(Q, DIM)), 20];
        for (const [tier, index] of [["documents", "content_vectors_embedding_doc_hnsw_idx"], ["transcripts", "content_vectors_embedding_transcript_hnsw_idx"]] as const) {
          const sql = buildNearestQuery(tier, DIM, false, false);
          const plan = (await c.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`, probe)).rows.map(r => r["QUERY PLAN"]).join("\n");
          expect(plan).toContain(index);
          const key = (r: { path: string }) => r.path;
          const found = (await c.query<{ path: string }>(sql, probe)).rows.map(key);
          await c.query(`SAVEPOINT exact; ${EXACT_PLANNER_SETTINGS}`);
          const exactSql = buildNearestQuery(tier, DIM, false, true);
          const exactPlan = (await c.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${exactSql}`, probe)).rows.map(r => r["QUERY PLAN"]).join("\n");
          expect(exactPlan).not.toContain("hnsw");
          const exact = (await c.query<{ path: string }>(exactSql, probe)).rows.map(key);
          await c.query("ROLLBACK TO exact");
          expect(exact).toHaveLength(20);
          expect(found.filter(p => exact.includes(p)).length).toBeGreaterThanOrEqual(16);
        }
      } finally {
        await c.query("ROLLBACK");
      }
    });
  });
});
