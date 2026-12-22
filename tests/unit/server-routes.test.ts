/**
 * CLAWMEM_SERVE_ROUTES: the allowlist of routes `clawmem serve` answers.
 *
 * The cases are built from the server's own `routes` table, so a route added later is covered
 * without editing this file. All stored text is planted public text.
 */

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { connect } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { createStore, type Store } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import { routes, startServer, type QueryHandler, type Route } from "../../src/server.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

const SETTING = "CLAWMEM_SERVE_ROUTES";
const TOKEN = "TEST_FAKE_0123456789abcdef";
const PLANTED = "quokka lantern festival schedule";
/** What the two default service units set. */
const DEPLOYED = "POST /query,GET /health";

const ROOT = mkdtempSync(join(tmpdir(), "clawmem-serve-routes-"));
const CONFIG_DIR = join(ROOT, "config");
let store: Store;
let docid: string;

/** Run `fn` with these env values (undefined = unset), then put the old ones back. */
function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.keys(values).map(k => [k, process.env[k]] as const);
  const apply = (pairs: Iterable<readonly [string, string | undefined]>) => {
    for (const [k, v] of pairs) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(Object.entries(values));
  try {
    return fn();
  } finally {
    apply(saved);
  }
}

const savedConfigDir = process.env.CLAWMEM_CONFIG_DIR;

beforeAll(() => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  process.env.CLAWMEM_CONFIG_DIR = CONFIG_DIR;
  store = createStore(join(ROOT, "index.sqlite"));
  const now = new Date().toISOString();
  const hash = hashContent(PLANTED);
  store.insertContent(hash, PLANTED, now);
  store.insertDocument("planted", "festival.md", "Festival", hash, now, now);
  docid = hash.slice(0, 6);
});

afterAll(() => {
  store.close();
  if (savedConfigDir === undefined) delete process.env.CLAWMEM_CONFIG_DIR;
  else process.env.CLAWMEM_CONFIG_DIR = savedConfigDir;
  rmSync(ROOT, { recursive: true, force: true });
});

type Case = { name: string; method: string; path: string; route?: Route };

const sample = (path: string) => path.replace(/:[a-z]+/g, "abc123");

/** Every route the server knows: POST /query (served ahead of the table) and the real table. */
const CASES: Case[] = [
  { name: "POST /query", method: "POST", path: "/query" },
  ...routes.map(r => ({ name: `${r.method} ${r.path}`, method: r.method, path: sample(r.path), route: r })),
];
const ALL_NAMES = CASES.map(c => c.name);

type Rig = {
  send: (method: string, path: string, token?: string, body?: string) => Promise<Response>;
  /** Names of the handlers that ran, in order. */
  ran: string[];
  stop: () => void;
};

/** A server with `setting`, every table handler (and the query handler) replaced by a recorder. */
/** `token` is what the server is configured with; null starts it with none. */
function rig(setting: string | undefined, token: string | null = TOKEN): Rig {
  const ran: string[] = [];
  const answer = (name: string) => {
    ran.push(name);
    return new Response(JSON.stringify({ ran: name }), { headers: { "Content-Type": "application/json" } });
  };
  const originals = routes.map(r => [r, r.handler] as const);
  for (const r of routes) r.handler = () => answer(`${r.method} ${r.path}`);
  const queryHandler: QueryHandler = async () => {
    ran.push("POST /query");
    return [];
  };
  const server = withEnv({ [SETTING]: setting, CLAWMEM_API_TOKEN: token ?? undefined }, () =>
    startServer(store, 0, "127.0.0.1", queryHandler));
  return {
    ran,
    send: (method, path, auth, body) => fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(auth === undefined ? {} : { Authorization: `Bearer ${auth}` }),
      },
      body: method === "GET" || method === "HEAD" ? undefined : body ?? JSON.stringify({ query: "quokka" }),
    }),
    stop: () => {
      server.stop(true);
      for (const [r, handler] of originals) r.handler = handler;
    },
  };
}

async function expectClosed(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  if (res.body === null) return; // HEAD carries no body
  const text = await res.text();
  if (!text) return;
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(["error"]);
  expect(body.error).toContain(SETTING);
  expect(text).not.toContain("quokka");
  expect(text).not.toContain(ROOT);
}

test("each route's documented spelling matches its own pattern", () => {
  for (const r of routes) expect(r.pattern.test(sample(r.path)), r.path).toBe(true);
  expect(new Set(ALL_NAMES).size).toBe(ALL_NAMES.length);
});

describe("a closed route", () => {
  test.each(CASES)("$name: 403 with the token, 401 without or with a wrong one, handler not run", async c => {
    // Every OTHER route is open, so only this one can be what refuses.
    const r = rig(ALL_NAMES.filter(n => n !== c.name).join(","));
    try {
      await expectClosed(await r.send(c.method, c.path, TOKEN));
      expect((await r.send(c.method, c.path)).status).toBe(401);
      expect((await r.send(c.method, c.path, "TEST_FAKE_ffffffffffffffff")).status).toBe(401);
      expect(r.ran).toEqual([]);
    } finally {
      r.stop();
    }
  });

  test.each(CASES.filter(c => !DEPLOYED.split(",").includes(c.name)))(
    "$name is closed by the deployed value",
    async c => {
      const r = rig(DEPLOYED);
      try {
        await expectClosed(await r.send(c.method, c.path, TOKEN));
        expect((await r.send(c.method, c.path)).status).toBe(401);
        expect(r.ran).toEqual([]);
      } finally {
        r.stop();
      }
    },
  );

  test("is 403 also when no token is set", async () => {
    const r = rig(DEPLOYED, null);
    try {
      await expectClosed(await r.send("GET", "/export"));
      await expectClosed(await r.send("POST", `/documents/${docid}/pin`));
      expect(r.ran).toEqual([]);
      // Listed routes answer without a token, as they did before.
      expect((await r.send("GET", "/health")).status).toBe(200);
    } finally {
      r.stop();
    }
  });

  test.each([
    ["HEAD", "/export"], ["HEAD", "/health"], ["PUT", "/export"], ["PATCH", "/health"],
    ["DELETE", "/documents/abc123"], ["POST", "/export"], ["GET", "/query"], ["GET", "/nonexistent"],
    ["GET", "/health/"], ["GET", "/EXPORT"], ["GET", "//export"], ["POST", "/query/"],
  ])("%s %s (a method or path outside the list) is 403 with the token, 401 without", async (method, path) => {
    const r = rig(DEPLOYED);
    try {
      await expectClosed(await r.send(method, path, TOKEN));
      expect((await r.send(method, path)).status).toBe(401);
      expect(r.ran).toEqual([]);
    } finally {
      r.stop();
    }
  });

  test("its request body is not parsed", async () => {
    const r = rig("GET /health");
    try {
      // An open POST /query answers 400 to this; a closed one never looks.
      await expectClosed(await r.send("POST", "/query", TOKEN, "{not json"));
    } finally {
      r.stop();
    }
  });

  test("is logged by route, without the request's path text", async () => {
    const r = rig(DEPLOYED);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await r.send("GET", "/documents/abc123", TOKEN);
      await r.send("GET", "/wombat-recipes", TOKEN);
      await r.send("GET", "/health", TOKEN);
      expect(errors.mock.calls.map(call => String(call[0]))).toEqual([
        "[clawmem-server] GET /documents/:docid refused (403): closed by CLAWMEM_SERVE_ROUTES",
        "[clawmem-server] GET (unknown path) refused (403): closed by CLAWMEM_SERVE_ROUTES",
      ]);
    } finally {
      errors.mockRestore();
      r.stop();
    }
  });
});

describe("write routes with their real handlers", () => {
  test("closed: every one answers 403 and the store is unchanged", async () => {
    const snapshot = () => JSON.stringify(store.db.prepare("SELECT * FROM documents ORDER BY id").all());
    const before = snapshot();
    const server = withEnv({ [SETTING]: DEPLOYED, CLAWMEM_API_TOKEN: TOKEN }, () => startServer(store, 0));
    try {
      const writes = routes.filter(r => r.method === "POST" && !["/search", "/retrieve"].includes(r.path));
      expect(writes.length).toBeGreaterThan(0);
      for (const route of writes) {
        const res = await fetch(`http://127.0.0.1:${server.port}${route.path.replace(":docid", docid)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ dry_run: false }),
        });
        expect(res.status, route.path).toBe(403);
      }
      expect(snapshot()).toBe(before);
    } finally {
      server.stop(true);
    }
  });
});

describe("an open route", () => {
  test.each(CASES)("$name answers when it is listed", async c => {
    const r = rig(c.name);
    try {
      expect((await r.send(c.method, c.path, TOKEN)).status).toBe(200);
      expect((await r.send(c.method, c.path)).status).toBe(401);
      expect(r.ran).toEqual([c.name]);
    } finally {
      r.stop();
    }
  });

  test("spaces around the entries are ignored", async () => {
    const r = rig("  GET /health ,  POST /query  ");
    try {
      expect((await r.send("GET", "/health", TOKEN)).status).toBe(200);
      expect((await r.send("POST", "/query", TOKEN)).status).toBe(200);
    } finally {
      r.stop();
    }
  });
});

describe("unset: every route answers as before", () => {
  test.each(CASES)("$name", async c => {
    const r = rig(undefined);
    try {
      expect((await r.send(c.method, c.path, TOKEN)).status).toBe(200);
      expect(r.ran).toEqual([c.name]);
    } finally {
      r.stop();
    }
  });

  test("an unknown path and HEAD stay 404", async () => {
    const r = rig(undefined);
    try {
      expect((await r.send("GET", "/nonexistent", TOKEN)).status).toBe(404);
      expect((await r.send("HEAD", "/export", TOKEN)).status).toBe(404);
    } finally {
      r.stop();
    }
  });
});

test("the CORS preflight is answered as before and runs no handler", async () => {
  const r = rig(DEPLOYED);
  try {
    const res = await r.send("OPTIONS", "/export");
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(r.ran).toEqual([]);
  } finally {
    r.stop();
  }
});

describe("a route added later", () => {
  const later = (path: string, pattern: RegExp): Route => ({ method: "GET", path, pattern, handler: () => new Response() });

  test("is closed when the setting is set, and open when it is not", async () => {
    const added = later("/later-route", /^\/later-route$/);
    routes.push(added);
    try {
      for (const [setting, status, ran] of [
        [DEPLOYED, 403, []], [undefined, 200, ["GET /later-route"]], ["GET /later-route", 200, ["GET /later-route"]],
      ] as const) {
        const r = rig(setting);
        try {
          expect((await r.send("GET", "/later-route", TOKEN)).status).toBe(status);
          expect(r.ran).toEqual([...ran]);
        } finally {
          r.stop();
        }
      }
    } finally {
      routes.splice(routes.indexOf(added), 1);
    }
  });

  test("is closed even when an open parameter route's pattern also matches its path", async () => {
    const added = later("/documents/everything", /^\/documents\/everything$/);
    routes.unshift(added); // ahead of /documents/:docid, so the router picks it
    const r = rig("GET /documents/:docid");
    try {
      await expectClosed(await r.send("GET", "/documents/everything", TOKEN));
      expect(r.ran).toEqual([]);
    } finally {
      r.stop();
      routes.splice(routes.indexOf(added), 1);
    }
  });
});

const BAD_SETTINGS: Array<[string, string]> = [
  ["", "empty"],
  ["   ", "empty"],
  [",", '""'],
  ["POST /query,", '""'],
  ["GET /nope", '"GET /nope"'],
  ["POST /query,GET /documents/abc123", '"GET /documents/abc123"'],
  ["get /health", '"get /health"'],
  ["HEAD /health", '"HEAD /health"'],
  ["GET /health;POST /query", '"GET /health;POST /query"'],
  ["all", '"all"'],
];

describe("a bad or empty setting", () => {
  test.each(BAD_SETTINGS)("%j stops the start and names the bad entry", (setting, named) => {
    let server: ReturnType<typeof startServer> | undefined;
    try {
      expect(() => withEnv({ [SETTING]: setting }, () => { server = startServer(store, 0); }))
        .toThrow(named);
      expect(server).toBeUndefined();
    } finally {
      server?.stop(true);
    }
  });
});

/** One request as raw text, for paths and headers that fetch() would refuse or rewrite. */
function raw(port: number, head: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let reply = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(`${head}\r\nConnection: close\r\n\r\n`));
    socket.on("data", chunk => { reply += chunk.toString("latin1"); });
    socket.on("end", () => resolve(reply));
    socket.on("error", reject);
  });
}

describe("what Bun would answer by itself in development mode", () => {
  test.each([["production"], [undefined]])("NODE_ENV=%p: /bun:info and the error page stay closed", async (mode) => {
    const server = withEnv(
      { NODE_ENV: mode, CLAWMEM_API_TOKEN: TOKEN, [SETTING]: DEPLOYED },
      () => startServer(store, 0),
    );
    try {
      const port = server.port as number;
      const info = await raw(port, "GET /bun:info HTTP/1.1\r\nHost: localhost");
      expect(info).toStartWith("HTTP/1.1 401");
      const broken = await raw(port, "GET /export HTTP/1.1\r\nHost: bad host^");
      expect(broken).toStartWith("HTTP/1.1 400");
      expect(broken).not.toContain("server.ts");
      expect(broken).not.toContain(PLANTED);
      expect(broken.length).toBeLessThan(1000);
    } finally {
      server.stop(true);
    }
  });
});

describe("clawmem serve", () => {
  const REPO_ROOT = new URL("../..", import.meta.url).pathname;

  function cliEnv(setting: string | undefined): Record<string, string> {
    const env = Object.fromEntries(Object.entries(process.env as Record<string, string>)
      .filter(([k]) => !k.startsWith("CLAWMEM_")));
    return {
      ...env,
      HOME: ROOT,
      XDG_CACHE_HOME: join(ROOT, "cache"),
      INDEX_PATH: join(ROOT, "cli.sqlite"),
      CLAWMEM_CONFIG_DIR: CONFIG_DIR,
      CLAWMEM_NO_LOCAL_MODELS: "true",
      CLAWMEM_EMBED_URL: "http://127.0.0.1:9",
      CLAWMEM_API_TOKEN: TOKEN,
      ...(setting === undefined ? {} : { [SETTING]: setting }),
    };
  }

  /** Start the real CLI on a free port; returns once it listens or has exited. */
  async function launch(setting: string | undefined) {
    const proc = Bun.spawn([process.execPath, "src/clawmem.ts", "serve", "--host", "127.0.0.1", "--port", "0"], {
      cwd: REPO_ROOT, env: cliEnv(setting), stdout: "pipe", stderr: "pipe",
    });
    const stderr = new Response(proc.stderr).text();
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let out = "";
    while (!out.includes("Press Ctrl+C")) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    const port = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
    const stop = async () => {
      proc.kill();
      await proc.exited;
    };
    return { proc, out, stderr, port, stop };
  }

  test.each([
    ["", "empty"],
    ["POST /query,GET /nope", '"GET /nope"'],
  ])("refuses to start on %j", async (setting, named) => {
    const run = await launch(setting);
    try {
      expect(run.port, "it must not listen").toBeUndefined();
      expect(await run.proc.exited).not.toBe(0);
      const err = await run.stderr;
      expect(err).toContain(SETTING);
      expect(err).toContain(named);
    } finally {
      await run.stop();
    }
  });

  test("says which routes are open and enforces it", async () => {
    const run = await launch(DEPLOYED);
    try {
      expect(run.out).toContain("Open routes: POST /query, GET /health\n");
      const headers = { Authorization: `Bearer ${TOKEN}` };
      const base = `http://127.0.0.1:${run.port}`;
      expect((await fetch(`${base}/health`, { headers })).status).toBe(200);
      expect((await fetch(`${base}/export`, { method: "HEAD", headers })).status).toBe(403);
      expect((await fetch(`${base}/export`, { method: "HEAD" })).status).toBe(401);
      expect((await fetch(`${base}/export`, { headers })).status).toBe(403);
    } finally {
      await run.stop();
    }
  });

  test('says "all" when the setting is unset', async () => {
    const run = await launch(undefined);
    try {
      expect(run.out).toContain("Open routes: all\n");
    } finally {
      await run.stop();
    }
  });
});
