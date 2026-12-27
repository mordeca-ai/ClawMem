import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatQueryForEmbedding, setDefaultLlamaCpp } from "../../src/llm.ts";
import {
  createStore,
  prepareScopedVecScan,
  searchVecDetailed,
  searchVecMatch,
  type SearchResult,
  type Store,
} from "../../src/store.ts";
import { resetVecScopeScanStats, vecScopeScanStats } from "../../src/vec-scope-scan.ts";
import { FtsLegs } from "../../src/fts-legs.ts";
import { searchVecBounded, startVectorDaemon } from "../../src/vector-daemon.ts";
import type { ScopedLegResult } from "../../src/vec-legs.ts";
import {
  fakeEmbedVector,
  startFakeEmbedServer,
  type FakeEmbedServer,
} from "../helpers/fake-embed-server.ts";
import {
  buildFixture,
  clawmem,
  CLOSED,
  EMBED_DIM,
  EMBED_MODEL,
  GOLDEN_DAY,
  mark,
  plantedIn,
  postQuery,
  QUERY,
  REPO_ROOT,
  seedDoc,
  startServe,
  type Fixture,
} from "../helpers/closed-fixture.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

/**
 * master-harness-4k2sd.2, plan tests 4 and 9, and the search below them: what the workers carry, the
 * exact vector search over what is open, and that an index with nothing closed searches as before.
 */
const ROOT = mkdtempSync(join(tmpdir(), "clawmem-closed-search-"));
const CLOCK = join(REPO_ROOT, "tests/helpers/fixed-clock.ts");
const GOLDEN = join(REPO_ROOT, "tests/fixtures/closed-collections-v0.36.100.json");
let embed: FakeEmbedServer;
let plain: Fixture;

const fakeLlm = {
  embed: async (text: string) => ({
    embedding: fakeEmbedVector(text, EMBED_DIM),
    model: EMBED_MODEL,
  }),
} as never;

beforeAll(() => {
  embed = startFakeEmbedServer({ dim: EMBED_DIM });
  plain = buildFixture(join(ROOT, "plain"), embed.url, GOLDEN_DAY);
  setDefaultLlamaCpp(fakeLlm);
});
afterAll(() => {
  setDefaultLlamaCpp(null);
  embed?.stop();
  rmSync(ROOT, { recursive: true, force: true });
});

describe("4: nothing closed, same bytes as before", () => {
  /** Every search command and POST /query, on a standing clock. */
  async function outputs(env: Record<string, string>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const command of ["search", "vsearch", "query"]) {
      for (const args of [[], ["--json"], ["-c", CLOSED], ["-n", "40", "--json"]]) {
        const run = await clawmem(plain, [command, QUERY, ...args], { env, preload: CLOCK });
        expect(run.code, run.all).toBe(0);
        out[[command, ...args].join(" ")] = run.stdout;
      }
    }
    const serve = await startServe(plain, { env, preload: CLOCK });
    for (const body of [{}, { limit: 20 }, { collection: CLOSED }]) {
      const res = await postQuery(serve.base, { query: QUERY, ...body });
      expect(res.status).toBe(200);
      out[`POST /query ${JSON.stringify(body)}`] = await res.text();
    }
    await serve.stop();
    return out;
  }

  test("the output of v0.36.100, recorded with that version", async () => {
    // CLAWMEM_RECORD_GOLDEN=1 rewrites the file. Do that only with a checkout of v0.36.100.
    const now = await outputs({});
    if (process.env.CLAWMEM_RECORD_GOLDEN === "1")
      writeFileSync(GOLDEN, `${JSON.stringify(now, null, 2)}\n`);
    expect(now).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
    expect(plantedIn(now["query --json"]!)).not.toEqual([]);
  });

  test("the same when the variable opens everything that is closed", async () => {
    mark(plain, true);
    try {
      expect(await outputs({ CLAWMEM_OPEN_COLLECTIONS: CLOSED })).toEqual(
        JSON.parse(readFileSync(GOLDEN, "utf8")),
      );
    } finally {
      mark(plain, false);
    }
  });

  test("the statements are the same too, but for the one that reads the marker", async () => {
    const store = createStore(plain.db);
    const seen: string[] = [];
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => {
      seen.push(sql);
      return prepare(sql);
    }) as typeof store.db.prepare;
    store.searchFTS(QUERY, 10);
    await store.searchVec(QUERY, EMBED_MODEL, 10);
    store.close();
    expect(seen.some((sql) => sql.includes("vault_flags"))).toBe(true);
    expect(seen.filter((sql) => /NOT IN/.test(sql))).toEqual([]);
    expect(seen.filter((sql) => /MATCH \? AND k = \?\s*$/.test(sql))).toHaveLength(1); // one plain vec0 scan
  });
});

describe("the workers leave out what the message carries", () => {
  // The index has no marker, so only the message can keep the planted session out.
  const planted = (results: SearchResult[]) =>
    results.filter((r) => plantedIn(r.filepath).length > 0).length;

  test("words", async () => {
    const legs = new FtsLegs();
    try {
      const all = await legs.search(plain.db, QUERY, 60, undefined, 120_000);
      const left = await legs.search(plain.db, QUERY, 60, undefined, 120_000, undefined, [CLOSED]);
      if (all.status !== "ok" || left.status !== "ok")
        throw new Error(`${all.status} ${left.status}`);
      expect(planted(all.results)).toBeGreaterThan(5);
      expect(planted(left.results)).toBe(0);
      const shouted = await legs.search(plain.db, QUERY, 60, undefined, 120_000, undefined, ["MONCHUJO"]);
      expect(shouted).toEqual(left); // another spelling is the same collection
      expect(left.results.length).toBe(all.results.length - planted(all.results));
    } finally {
      legs.close();
    }
  });

  test("vectors: the plain leg and the scoped one", async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        join(REPO_ROOT, "tests/helpers/closed-leg-driver.ts"),
        plain.db,
        EMBED_MODEL,
        QUERY,
        CLOSED,
      ],
      { env: plain.env, stdout: "pipe", stderr: "pipe" },
    );
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code, err).toBe(0);
    const { everything, byPool, byCall, scoped } = JSON.parse(out) as {
      everything: SearchResult[];
      byPool: SearchResult[];
      byCall: SearchResult[];
      scoped: ScopedLegResult;
    };
    expect(planted(everything)).toBeGreaterThan(5);
    for (const results of [byPool, byCall, scoped.results]) {
      expect(planted(results)).toBe(0);
      expect(results.length).toBeGreaterThan(10);
    }
    expect(scoped.scopeStats.loads).toBe(1); // it read the open vectors once
    expect(scoped.results).toEqual(byCall);
  });
});

describe("9: an index that is mostly closed still answers in full", () => {
  const LIMIT = 30;
  let store: Store;
  let open: { path: string; text: string }[];

  beforeAll(() => {
    store = createStore(join(ROOT, "mostly.sqlite"));
    store.db.exec("BEGIN");
    // More closed documents than one vec0 search can return (4096), all nearer to the question than
    // any open one, so a search that drops them afterwards comes back empty. The 40 open ones lie at
    // both ends of the index.
    open = [];
    const openDoc = (i: number) => {
      const d = {
        collection: i % 2 ? "notes" : "docs",
        path: `open-${i}.md`,
        title: `Open ${i}`,
        body: `${QUERY} beside ${"other words ".repeat(3 + i)} ${i}`,
      };
      seedDoc(store, d);
      open.push({ path: `clawmem://${d.collection}/${d.path}`, text: `${d.title} ${d.body}` });
    };
    for (let i = 0; i < 20; i++) openDoc(i);
    for (let i = 0; i < 4200; i++) {
      seedDoc(store, {
        collection: CLOSED,
        path: `plantedpath-${i}.md`,
        title: QUERY,
        body: `${QUERY} ${QUERY} zorblatt${i}`,
      });
    }
    for (let i = 20; i < 40; i++) openDoc(i);
    store.db.exec("COMMIT");
    store.setVaultFlag(`closed_collection:${CLOSED}`, "1");
  });
  afterAll(() => store.close());

  /** The right answer, computed without the code under test. */
  const exact = (limit: number): string[] => {
    const q = fakeEmbedVector(formatQueryForEmbedding(QUERY), EMBED_DIM);
    const near = (text: string) =>
      fakeEmbedVector(text, EMBED_DIM).reduce((sum, x, i) => sum + x * q[i]!, 0);
    return [...open]
      .sort((a, b) => near(b.text) - near(a.text))
      .slice(0, limit)
      .map((d) => d.path);
  };

  test("words and vectors both give the full number of open hits", async () => {
    expect(store.searchFTS(QUERY, LIMIT)).toHaveLength(LIMIT);
    resetVecScopeScanStats();
    const hits = await store.searchVec(QUERY, EMBED_MODEL, LIMIT);
    expect(hits.map((r) => r.filepath)).toEqual(exact(LIMIT));
    expect(vecScopeScanStats()).toMatchObject({ loads: 1, declined: 0 });
    expect((await store.searchVec(QUERY, EMBED_MODEL, 60)).map((r) => r.filepath)).toEqual(
      exact(40),
    );
  });

  test("when the scoped scan declines, vec0 gives the same exact answer over the open vectors", async () => {
    const usual = await searchVecDetailed(store.db, QUERY, EMBED_MODEL, LIMIT);
    const declined = await searchVecDetailed(store.db, QUERY, EMBED_MODEL, LIMIT, {
      scopedScanMaxFragments: 1,
    });
    expect(declined.results).toEqual(usual.results);
    // Seven fragments per scan: it has to scan again until the answer is full.
    const rounds = await searchVecDetailed(store.db, QUERY, EMBED_MODEL, LIMIT, {
      scopedScanMaxFragments: 1,
      escalationCap: 7,
    });
    expect(rounds.results).toEqual(usual.results);
    expect(rounds.degraded).toBe(false);
    expect(rounds.results).toHaveLength(LIMIT);
  });

  test("an answer the deadline cuts short is marked", async () => {
    const real = Date.now;
    let calls = 0;
    // Three checks pass (before and after the embed, before the scan), then the time is up.
    Date.now = () => (calls++ < 4 ? 0 : 10);
    try {
      const cut = await searchVecDetailed(store.db, QUERY, EMBED_MODEL, LIMIT, {
        scopedScanMaxFragments: 1,
        escalationCap: 7,
        deadlineMs: 5,
      });
      expect(cut.results.length).toBeLessThan(LIMIT);
      expect(cut.degraded).toBe(true);
      expect(plantedIn(JSON.stringify(cut))).toEqual([]);
    } finally {
      Date.now = real;
    }
  });

  test("a running vector daemon, which scans everything, does not shorten the answer", async () => {
    const before = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = join(plain.root, "run");
    let scans = 0;
    const daemon = await startVectorDaemon(
      store,
      () => {},
      async (query, model, limit) => {
        scans++;
        return searchVecMatch(store.db, query, model, limit);
      },
    );
    try {
      const hits = await searchVecBounded(store, QUERY, EMBED_MODEL, LIMIT);
      expect(scans).toBe(1);
      expect(hits.map((r) => r.filepath)).toEqual(exact(LIMIT));
    } finally {
      daemon?.close();
      if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = before;
    }
  });

  test("a date range without a collection stays inside what is open", async () => {
    const dateRange = { start: "2020-01-01", end: "2030-01-01" };
    const hits = await store.searchVec(QUERY, EMBED_MODEL, LIMIT, undefined, undefined, dateRange);
    expect(hits).toHaveLength(LIMIT);
    expect(plantedIn(JSON.stringify(hits))).toEqual([]);
    expect(
      plantedIn(JSON.stringify(store.searchFTS(QUERY, LIMIT, undefined, undefined, dateRange))),
    ).toEqual([]);
  });

  test("the raised limits hold only for this case", () => {
    // Named, `monchujo` spans most chunks: declined as before. The open rest is taken.
    store.clearVaultFlag(`closed_collection:${CLOSED}`);
    expect(prepareScopedVecScan(store.db, { collections: [CLOSED] }, false)).toBe(false);
    expect(prepareScopedVecScan(store.db, {}, false)).toBe(false);
    store.setVaultFlag(`closed_collection:${CLOSED}`, "1");
    expect(prepareScopedVecScan(store.db, {}, false)).toBe(true);
  });

  test("the command gives them in full as well", async () => {
    const f: Fixture = {
      root: join(ROOT, "plain"),
      db: store.dbPath,
      env: { ...plain.env, INDEX_PATH: store.dbPath },
    };
    expect(existsSync(f.db)).toBe(true);
    for (const command of ["search", "vsearch", "query"]) {
      const run = await clawmem(f, [command, QUERY, "-n", "20", "--json", "--min-score", "0"]);
      expect(JSON.parse(run.stdout), run.stderr).toHaveLength(20);
      expect(plantedIn(run.all)).toEqual([]);
    }
  });
});
