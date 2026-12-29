import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROUTE_RULES } from "../../src/closed-collections.ts";
import { routes } from "../../src/server.ts";
import { createStore } from "../../src/store.ts";
import {
  buildFixture,
  clawmem,
  CLOSED,
  copyFixture,
  FOCUS_SESSION,
  mark,
  plantedIn,
  postQuery,
  QUERY,
  REPO_ROOT,
  startServe,
  type Fixture,
  type Serve,
} from "../helpers/closed-fixture.ts";
import { startFakeEmbedServer, type FakeEmbedServer } from "../helpers/fake-embed-server.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

/**
 * master-harness-4k2sd.2, plan tests 1, 2, 5, 7 and 8 for `clawmem serve` and `clawmem mcp`: the real
 * processes, started while nothing was closed, so each one shows that closing needs no restart.
 */
const ROOT = mkdtempSync(join(tmpdir(), "clawmem-closed-service-"));
const OPEN = { CLAWMEM_OPEN_COLLECTIONS: CLOSED };
const ROUTES = { CLAWMEM_SERVE_ROUTES: "POST /query,GET /health" };
let embed: FakeEmbedServer;
let main: Fixture;
let copies = 0;
const own = (): Fixture => copyFixture(main, join(ROOT, `copy-${++copies}`), embed.url);

beforeAll(() => {
  embed = startFakeEmbedServer({ dim: 320 });
  main = buildFixture(join(ROOT, "main"), embed.url);
});
afterAll(() => {
  embed?.stop();
  rmSync(ROOT, { recursive: true, force: true });
});

type Hits = Array<{ file: string; title: string }>;
const hitsOf = (text: string): Hits => {
  const body = JSON.parse(text) as Hits | { hits: Hits };
  return Array.isArray(body) ? body : body.hits;
};

/** The settings of port 7438 and what each of them moves into a worker. */
const SETTINGS: Array<[string, Record<string, string>]> = [
  ["no budget, no deadline", {}],
  ["a vector deadline", { CLAWMEM_QUERY_VEC_DEADLINE_MS: "120000" }],
  ["a budget", { CLAWMEM_QUERY_BUDGET_MS: "120000" }],
  [
    "a budget and a vector deadline",
    { CLAWMEM_QUERY_BUDGET_MS: "120000", CLAWMEM_QUERY_VEC_DEADLINE_MS: "120000" },
  ],
  [
    "both, the scoped scan off",
    {
      CLAWMEM_QUERY_BUDGET_MS: "120000",
      CLAWMEM_QUERY_VEC_DEADLINE_MS: "120000",
      CLAWMEM_QUERY_VEC_SCOPED_SCAN: "0",
    },
  ],
  [
    "both, one after the other",
    {
      CLAWMEM_QUERY_BUDGET_MS: "120000",
      CLAWMEM_QUERY_VEC_DEADLINE_MS: "120000",
      CLAWMEM_QUERY_FTS_VEC_OVERLAP: "0",
    },
  ],
];

describe.each(SETTINGS)("5+7: POST /query with %s", (_name, env) => {
  let f: Fixture;
  let serve: Serve;
  beforeAll(async () => {
    f = own();
    writeFileSync(join(f.root, "sessions", `${FOCUS_SESSION}.focus`), CLOSED);
    serve = await startServe(f, { env: { ...ROUTES, ...env } });
  });
  afterAll(() => serve?.stop());

  const ask = async (body: Record<string, unknown> = {}) => {
    const res = await postQuery(serve.base, { query: QUERY, limit: 20, ...body });
    return { status: res.status, text: await res.text() };
  };

  test("open it finds the planted session; closed, the next answer has nothing of it", async () => {
    const before = await ask();
    expect(before.status, before.text).toBe(200);
    expect(plantedIn(before.text), before.text).not.toEqual([]);

    mark(f, true);
    const after = await ask();
    expect(after.status, after.text).toBe(200);
    expect(plantedIn(after.text), after.text).toEqual([]);
    expect(after.text).not.toContain("degraded");
    // Everything that is open and matches: 12 harbour notes and the shared page, by its open path.
    expect(hitsOf(after.text).map((h) => h.file)).toContain("docs/shared-page.md");
    expect(hitsOf(after.text).length).toBeGreaterThanOrEqual(13);
  });

  test("named, or by the focus of a session: 403, and the service lives on", async () => {
    mark(f, true);
    for (const body of [
      { collection: CLOSED },
      { collection: "Monchujo" },
      { session_id: FOCUS_SESSION },
    ]) {
      const refused = await ask(body);
      expect(refused.status, refused.text).toBe(403);
      expect(JSON.parse(refused.text).error).toContain("monchujo search");
      expect(plantedIn(refused.text)).toEqual([]);
    }
    expect((await ask({ collection: "nosuch" })).status).toBe(400);
    expect((await ask({ collection: "docs", session_id: FOCUS_SESSION })).status).toBe(200);
    expect((await ask()).status).toBe(200);
    expect(serve.proc.exitCode).toBeNull();
  });

  test("a marker that cannot be read refuses, and the service lives on", async () => {
    mark(f, true);
    const store = createStore(f.db);
    store.db.exec("ALTER TABLE vault_flags RENAME COLUMN flag TO other");
    expect((await ask()).status).toBe(403);
    expect((await ask({ collection: "docs" })).status).toBe(403);
    store.db.exec("ALTER TABLE vault_flags RENAME COLUMN other TO flag");
    store.close();
    expect((await ask()).status).toBe(200);
  });
});

test("5: opened by the variable the service answers as before; a spent budget does not hide a refusal", async () => {
  const f = own();
  mark(f, true);
  const both = { CLAWMEM_QUERY_BUDGET_MS: "120000", CLAWMEM_QUERY_VEC_DEADLINE_MS: "120000" };
  const open = await startServe(f, { env: { ...ROUTES, ...both, ...OPEN } });
  try {
    for (const body of [{}, { collection: CLOSED }]) {
      const res = await postQuery(open.base, { query: QUERY, limit: 20, ...body });
      expect(res.status).toBe(200);
      expect(plantedIn(await res.text())).not.toEqual([]);
    }
  } finally {
    await open.stop();
  }
  const spent = await startServe(f, { env: { ...ROUTES, CLAWMEM_QUERY_BUDGET_MS: "1" } });
  try {
    expect((await postQuery(spent.base, { query: QUERY, collection: CLOSED })).status).toBe(403);
  } finally {
    await spent.stop();
  }
});

describe("1: every other route", () => {
  const request = (base: string, name: string, docid: string) => {
    const [method, path] = name.split(" ") as [string, string];
    const url = `${base}${path.replace(":docid", docid)}${path === "/documents" ? "?pattern=monchujo/*.md" : ""}`;
    const body = JSON.stringify({
      query: QUERY,
      limit: 40,
      compact: false,
      mode: "hybrid",
      collection: path === "/reindex" ? "docs" : undefined,
      dry_run: true,
    });
    return fetch(
      url,
      method === "GET" ? {} : { method, headers: { "Content-Type": "application/json" }, body },
    );
  };

  test("a server that started before the marker refuses each one that reads stored text", async () => {
    const f = own();
    const store = createStore(f.db);
    const docid = (
      store.db
        .prepare("SELECT hash FROM documents WHERE path = 'plantedpath-session.md'")
        .get() as { hash: string }
    ).hash.slice(0, 6);
    const serve = await startServe(f);
    try {
      const names = routes.map((r) => `${r.method} ${r.path}`);
      const refused = names.filter((name) => ROUTE_RULES[name] === "refused");
      const shown: string[] = [];
      for (const name of refused)
        if (plantedIn(await (await request(serve.base, name, docid)).text()).length > 0)
          shown.push(name);
      expect(shown.length, shown.join()).toBeGreaterThan(8); // open, they do show it
      store.setVaultFlag(`closed_collection:${CLOSED}`, "1");
      for (const name of names) {
        const res = await request(serve.base, name, docid);
        const text = await res.text();
        expect(plantedIn(text), `${name}: ${text}`).toEqual([]);
        expect(res.status === 403, `${name}: ${res.status}`).toBe(refused.includes(name));
      }
      expect(serve.proc.exitCode).toBeNull();
    } finally {
      store.close();
      await serve.stop();
    }
  });

  test("the service does not start with such a route open, and does with POST /query alone", async () => {
    const f = own();
    mark(f, true);
    for (const env of [
      {} as Record<string, string>,
      { CLAWMEM_SERVE_ROUTES: "POST /query,GET /export" },
    ]) {
      const run = await clawmem(f, ["serve", "--port", "0"], { env });
      expect(run.code, run.all).toBe(3);
      expect(run.stderr).toContain("GET /export");
    }
    await (await startServe(f, { env: ROUTES })).stop();
  });
});

describe("8: an MCP server that started before the marker", () => {
  /** A valid argument for each required input, aimed at the planted session. */
  const argsFor = (
    schema: { required?: string[]; properties?: Record<string, { type?: string }> },
    docid: string,
  ) =>
    Object.fromEntries(
      (schema.required ?? []).map((key) => {
        const given: Record<string, unknown> = {
          docid,
          file: `${CLOSED}/plantedpath-session.md`,
          pattern: `${CLOSED}/*.md`,
          entity: "Quayside",
          vault: "none",
          content_root: "/nowhere",
        };
        return [key, given[key] ?? QUERY];
      }),
    );

  test("refuses its next call, whatever the tool; opened by the variable it goes on", async () => {
    for (const opened of [false, true]) {
      const f = own();
      const store = createStore(f.db);
      const docid = (
        store.db
          .prepare("SELECT hash FROM documents WHERE path = 'plantedpath-session.md'")
          .get() as { hash: string }
      ).hash.slice(0, 6);
      const client = new Client({ name: "closed-tests", version: "0.0.0" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(REPO_ROOT, "src/clawmem.ts"), "mcp"],
          cwd: f.root,
          env: { ...f.env, ...(opened ? OPEN : ({} as Record<string, string>)) },
          stderr: "ignore",
        }),
      );
      try {
        const { tools } = await client.listTools();
        expect(tools.length).toBeGreaterThan(25);
        const uri = `clawmem://${CLOSED}/plantedpath-session.md`;
        expect(plantedIn(JSON.stringify(await client.readResource({ uri })))).not.toEqual([]);

        store.setVaultFlag(`closed_collection:${CLOSED}`, "1");
        if (opened) {
          for (const [name, args] of [
            ["search", { query: QUERY, limit: 40 }],
            ["get", { file: `${CLOSED}/plantedpath-session.md` }],
          ] as const) {
            expect(
              plantedIn(JSON.stringify(await client.callTool({ name, arguments: args }))),
              name,
            ).not.toEqual([]);
          }
          continue;
        }
        for (const tool of tools) {
          const args = argsFor(tool.inputSchema as Parameters<typeof argsFor>[0], docid);
          const answer = await client.callTool({ name: tool.name, arguments: args });
          const text = JSON.stringify(answer);
          expect(answer.isError, `${tool.name}: ${text}`).toBe(true);
          expect(text).toContain("monchujo search");
          expect(plantedIn(text), tool.name).toEqual([]);
        }
        await expect(client.readResource({ uri })).rejects.toThrow("closed");
      } finally {
        await client.close();
        store.close();
      }
    }
  });

  test("a named vault with a closed collection of its own refuses too", async () => {
    const f = own();
    const other = own();
    mark(other, true);
    const client = new Client({ name: "closed-tests", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(REPO_ROOT, "src/clawmem.ts"), "mcp"],
        cwd: f.root,
        env: { ...f.env, CLAWMEM_VAULTS: JSON.stringify({ other: other.db }) },
        stderr: "ignore",
      }),
    );
    try {
      const get = (vault?: string) =>
        client.callTool({
          name: "get",
          arguments: { file: `${CLOSED}/plantedpath-session.md`, vault },
        });
      expect(plantedIn(JSON.stringify(await get()))).not.toEqual([]);
      const refused = await get("other");
      expect(refused.isError).toBe(true);
      expect(plantedIn(JSON.stringify(refused))).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
