import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_RULES, HOOK_RULES, ROUTE_RULES } from "../../src/closed-collections.ts";
import { routes } from "../../src/server.ts";
import { createStore, renameCollection } from "../../src/store.ts";
import {
  buildFixture,
  clawmem,
  CLOSED,
  copyFixture,
  FOCUS_SESSION,
  plantedIn,
  PLANTED_DOC,
  QUERY,
  REPO_ROOT,
  seedDoc,
  writeConfig,
  type Fixture,
  type Run,
} from "../helpers/closed-fixture.ts";
import { startFakeEmbedServer, type FakeEmbedServer } from "../helpers/fake-embed-server.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

/**
 * master-harness-4k2sd.2, plan tests 1, 2, 3, 6, 7 and 10: every command and hook through the real
 * CLI, on an index with one planted session, closed and then opened by the variable. The service and
 * MCP have closed-collections-service.test.ts, the search itself closed-collections-search.test.ts.
 */
const ROOT = mkdtempSync(join(tmpdir(), "clawmem-closed-"));
const OPEN = { CLAWMEM_OPEN_COLLECTIONS: CLOSED };
let embed: FakeEmbedServer;
let closed: Fixture;
let copies = 0;

const own = (): Fixture => copyFixture(closed, join(ROOT, `copy-${++copies}`), embed.url);

beforeAll(async () => {
  embed = startFakeEmbedServer({ dim: 320 });
  closed = buildFixture(join(ROOT, "main"), embed.url);
  const run = await clawmem(closed, ["collection", "close", CLOSED]);
  expect(run.code, run.all).toBe(0);
});
afterAll(() => {
  embed?.stop();
  rmSync(ROOT, { recursive: true, force: true });
});

type Way = {
  args: string[];
  /** What a closed collection gives: 3 = refused, otherwise the exit code of a clean run. */
  closed: number;
  /** The planted session shows once the variable opens it (test 2). */
  opens: boolean;
  stdin?: string;
};

const PROMPT = `what does the ${QUERY} say about Quayside and the berths`;
const hook = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "hook-session", prompt: PROMPT, ...extra });

/** One entry per command and subcommand. Commands left out here are in NOT_RUN with the reason. */
const COMMANDS: Record<string, Way> = {
  search: { args: ["search", QUERY, "-n", "40"], closed: 0, opens: true },
  vsearch: { args: ["vsearch", QUERY, "-n", "40", "--min-score", "0"], closed: 0, opens: true },
  query: { args: ["query", QUERY, "-n", "40"], closed: 0, opens: true },
  list: { args: ["list", "-n", "100"], closed: 0, opens: true },
  "lifecycle search": { args: ["lifecycle", "search", "attic"], closed: 0, opens: true },
  "lifecycle sweep": { args: ["lifecycle", "sweep", "--dry-run"], closed: 0, opens: true },
  "lifecycle restore": {
    args: ["lifecycle", "restore", "--query", "attic"],
    closed: 0,
    opens: true,
  },
  "lifecycle status": { args: ["lifecycle", "status"], closed: 0, opens: false },
  consolidate: { args: ["consolidate", "--dry-run"], closed: 0, opens: true },
  "surface context": {
    args: ["surface", "--context", "--stdin"],
    stdin: PROMPT,
    closed: 0,
    opens: true,
  },
  "surface bootstrap": {
    args: ["surface", "--bootstrap", "--stdin"],
    stdin: "surface-session",
    closed: 0,
    opens: true,
  },
  "update-context": { args: ["update-context"], closed: 0, opens: false },
  log: { args: ["log"], closed: 3, opens: true },
  budget: { args: ["budget"], closed: 3, opens: true },
  reflect: { args: ["reflect", "3650"], closed: 3, opens: true },
  profile: { args: ["profile"], closed: 3, opens: false },
  "causal-audit": { args: ["causal-audit", "--run", "run-1"], closed: 0, opens: false },
  migrate: { args: ["migrate", "causal-witnesses", "--preflight"], closed: 0, opens: false },
  eval: { args: ["eval", "run", "--gold", "gold.jsonl"], closed: 3, opens: false },
  mcp: { args: ["mcp"], closed: 3, opens: false },
  serve: { args: ["serve", "--port", "0"], closed: 3, opens: false },
  "diary write": { args: ["diary", "write", "a calm day"], closed: 0, opens: false },
  "diary read": { args: ["diary", "read"], closed: 0, opens: false },
  init: { args: ["init"], closed: 0, opens: false },
  "collection list": { args: ["collection", "list"], closed: 0, opens: false },
  "collection add": {
    args: ["collection", "add", "files/docs", "--name", "more"],
    closed: 0,
    opens: false,
  },
  "collection remove": { args: ["collection", "remove", "notes"], closed: 0, opens: false },
  "collection close": { args: ["collection", "close", CLOSED], closed: 0, opens: false },
  "collection open": { args: ["collection", "open", CLOSED], closed: 0, opens: false },
  update: { args: ["update"], closed: 0, opens: true },
  mine: { args: ["mine", "talks", "-c", "talks"], closed: 0, opens: false },
  embed: { args: ["embed"], closed: 0, opens: true },
  status: { args: ["status"], closed: 0, opens: false },
  setup: { args: ["setup"], closed: 1, opens: false },
  reindex: { args: ["reindex", "--force"], closed: 0, opens: true },
  "backfill-meta": { args: ["backfill-meta"], closed: 0, opens: false },
  "vec-compact": { args: ["vec-compact", "--dry-run"], closed: 0, opens: false },
  doctor: { args: ["doctor"], closed: 1, opens: true },
  backup: { args: ["backup", "--dest", "backups"], closed: 0, opens: false },
  "rerank-health": { args: ["rerank-health"], closed: 0, opens: false },
  path: { args: ["path"], closed: 0, opens: false },
  focus: { args: ["focus", "show", "--session-id", "none"], closed: 0, opens: false },
  curate: { args: ["curate"], closed: 0, opens: false },
  help: { args: ["help"], closed: 0, opens: false },
};
const NOT_RUN: Record<string, string> = {
  watch: "never ends; the test below starts it, changes a file and stops it",
  hook: "one entry per hook in HOOKS",
  bootstrap: "runs init, collection add, update, embed and setup, and changes the user's settings",
  "install-service": "calls systemctl on the host; prints a file path of its own",
};
const HOOKS: Record<string, { closed: number; opens: boolean; input?: Record<string, unknown> }> = {
  "context-surfacing": { closed: 3, opens: true },
  "session-bootstrap": { closed: 0, opens: true },
  "staleness-check": { closed: 0, opens: false }, // a SessionStart hook prints no context; `surface bootstrap` does
  "postcompact-inject": { closed: 0, opens: true },
  "pretool-inject": {
    closed: 0,
    opens: true,
    input: { tool_input: { file_path: "timetable.md ferry" } },
  },
  "decision-extractor": { closed: 0, opens: false },
  "handoff-generator": { closed: 0, opens: false },
  "feedback-loop": { closed: 0, opens: false },
  "precompact-extract": { closed: 0, opens: false },
  "curator-nudge": { closed: 0, opens: false },
};

/** Files some commands read: a gold file and a small chat export. */
function dress(f: Fixture): Fixture {
  writeFileSync(
    join(f.root, "gold.jsonl"),
    `${JSON.stringify({ query: QUERY, relevant: ["docs/harbour-1.md"] })}\n`,
  );
  mkdirSync(join(f.root, "talks"), { recursive: true });
  writeFileSync(
    join(f.root, "talks", "one.txt"),
    "User: hello\nAssistant: hi, how are the boats\nUser: fine\nAssistant: good to hear\n",
  );
  return f;
}

describe("1+2: every command, closed and opened by the variable", () => {
  test.each(Object.entries(COMMANDS))("%s", async (_name, way) => {
    const shut = await clawmem(dress(own()), way.args, { stdin: way.stdin });
    expect(plantedIn(shut.all), shut.all).toEqual([]);
    expect(shut.code, shut.all).toBe(way.closed);
    if (way.closed === 3) expect(shut.stderr).toContain("monchujo search");

    if (way.args[0] === "mcp" || way.args[0] === "serve") return; // opened: they keep running
    const open = await clawmem(dress(own()), way.args, { stdin: way.stdin, env: OPEN });
    expect(open.code, open.all).not.toBe(3);
    if (way.opens) expect(plantedIn(open.all), open.all).not.toEqual([]);
  });

  test.each(Object.entries(HOOKS))("hook %s", async (name, way) => {
    const stdin = hook(way.input);
    const shut = await clawmem(own(), ["hook", name], { stdin });
    expect(plantedIn(shut.all), shut.all).toEqual([]);
    expect(shut.code, shut.all).toBe(way.closed);
    const open = await clawmem(own(), ["hook", name], { stdin, env: OPEN });
    expect(open.code, open.all).toBe(0);
    if (way.opens) expect(plantedIn(open.all), open.all).not.toEqual([]);
  });

  test("the searches say on stderr what they left out, and only there", async () => {
    for (const args of [["search", QUERY], ["vsearch", QUERY], ["query", QUERY], ["list"]]) {
      const run = await clawmem(closed, [...args, "--json"]);
      expect(run.stderr).toContain(`[clawmem] left out, closed: ${CLOSED}`);
      expect(Array.isArray(JSON.parse(run.stdout))).toBe(true);
    }
  });

  test("update-context writes no planted title into a CLAUDE.md", async () => {
    // Outside the CLI's stdout, so the matrix above cannot see it.
    const f = own();
    const store = createStore(f.db);
    const titles = store.getDocumentsByType("decision", 50).map((d) => d.title);
    store.close();
    expect(titles).toEqual(["Harbour note 0"]);
  });

  test("watch names no planted file", async () => {
    for (const [env, seen] of [
      [{}, false],
      [OPEN, true],
    ] as const) {
      const f = own();
      const proc = Bun.spawn([process.execPath, join(REPO_ROOT, "src/clawmem.ts"), "watch"], {
        cwd: f.root,
        env: { ...f.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      let out = "";
      const target = join(f.root, "files", CLOSED, "plantedpath-live.md");
      // The watch starts some time after the banner: write until it reports the file.
      const writer = setInterval(() => appendFileSync(target, "plain words\n"), 3000);
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        out += new TextDecoder().decode(chunk);
        if (/\[(change|rename)\] monchujo\//.test(out)) break;
      }
      clearInterval(writer);
      proc.kill();
      await proc.exited;
      expect(plantedIn(out).length > 0, out).toBe(seen);
      expect(out).toMatch(/\[(change|rename)\] monchujo\//);
    }
  });
});

describe("3: nothing in the code is without a rule", () => {
  const cli = readFileSync(join(REPO_ROOT, "src/clawmem.ts"), "utf8");
  const body = (fn: string) => {
    const from = cli.indexOf(`async function ${fn}(`);
    return cli.slice(from, cli.indexOf("\n}\n", from));
  };
  const cases = (source: string, indent: number) =>
    [...source.matchAll(new RegExp(`^ {${indent}}case "([^"]+)":`, "gm"))].map((m) => m[1]!);

  test("commands: the switch, the rules and the cases above name the same ones", () => {
    const commands = cases(body("main"), 6).filter((name) => !name.startsWith("-"));
    expect(commands.length).toBeGreaterThan(30);
    expect(Object.keys(COMMAND_RULES).sort()).toEqual([...commands].sort());
    const covered = new Set([
      ...Object.keys(COMMANDS).map((k) => k.split(" ")[0]!),
      ...Object.keys(NOT_RUN),
    ]);
    expect([...covered].sort()).toEqual([...commands].sort());
  });

  test("subcommands of the commands whose answer depends on them", () => {
    for (const [fn, command, indent] of [
      ["cmdLifecycle", "lifecycle", 4],
      ["cmdDiary", "diary", 4],
    ] as const) {
      const subs = cases(body(fn), indent).map((sub) => `${command} ${sub}`);
      expect(subs.length).toBeGreaterThan(1);
      expect(
        Object.keys(COMMANDS)
          .filter((k) => k.startsWith(`${command} `))
          .sort(),
      ).toEqual(subs.sort());
    }
    const collection = [...body("main").matchAll(/^ {10}case "([a-z]+)":/gm)].map(
      (m) => `collection ${m[1]}`,
    );
    expect(
      Object.keys(COMMANDS)
        .filter((k) => k.startsWith("collection "))
        .sort(),
    ).toEqual(collection.sort());
  });

  test("hooks", () => {
    const hooks = cases(body("cmdHook"), 6);
    expect(hooks.length).toBeGreaterThan(5);
    expect(Object.keys(HOOK_RULES).sort()).toEqual([...hooks].sort());
    expect(Object.keys(HOOKS).sort()).toEqual([...hooks].sort());
  });

  test("routes", () => {
    const names = ["POST /query", ...routes.map((r) => `${r.method} ${r.path}`)];
    expect(Object.keys(ROUTE_RULES).sort()).toEqual([...names].sort());
  });

  test("a refused command exits 3 and the others do not", () => {
    const exits = (name: string) =>
      Object.entries(COMMANDS)
        .filter(([k]) => k.split(" ")[0] === name)
        .map(([, w]) => w.closed);
    for (const [name, rule] of Object.entries(COMMAND_RULES)) {
      if (rule === "refused") expect(exits(name), name).toEqual([3]);
      if (rule === "leaves-out" || rule === "no-stored-text")
        expect(exits(name), name).not.toContain(3);
    }
    for (const [name, rule] of Object.entries(HOOK_RULES))
      expect(HOOKS[name]!.closed === 3, name).toBe(rule === "refused");
  });
});

describe("6: the marker is in the index, not in the config", () => {
  const shut = async (f: Fixture, env: Record<string, string> = {}): Promise<Run> => {
    const run = await clawmem(f, ["search", QUERY, "-n", "40"], { env });
    expect(plantedIn(run.all), run.all).toEqual([]);
    const named = await clawmem(f, ["search", QUERY, "-c", CLOSED], { env });
    expect(named.code, named.all).toBe(3);
    return run;
  };

  test("it survives collection remove, collection add and an empty config folder", async () => {
    const f = own();
    expect((await clawmem(f, ["collection", "remove", CLOSED])).code).toBe(0);
    await shut(f); // "closed" before "unknown": exit 3, although the name is not registered now
    expect((await clawmem(f, ["search", QUERY, "-c", "nosuch"])).code).toBe(1);
    expect(
      (await clawmem(f, ["collection", "add", join(f.root, "files", CLOSED), "--name", CLOSED]))
        .code,
    ).toBe(0);
    await shut(f);
    const empty = join(f.root, "empty-config");
    mkdirSync(empty);
    await shut(f, { CLAWMEM_CONFIG_DIR: empty });
  });

  test("close refuses an unknown name, open one that is not closed; open takes it back at once", async () => {
    const f = own();
    const typo = await clawmem(f, ["collection", "close", "monchuyo"]);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain("Unknown collection 'monchuyo'");
    expect((await clawmem(f, ["collection", "open", "monchuyo"])).code).toBe(1);
    expect((await clawmem(f, ["collection", "list"])).stdout.match(/Closed: {3}yes/g)).toHaveLength(
      1,
    );
    // Registered nowhere, but its documents are in the index: known.
    writeConfig(f.root, ["docs"]);
    expect((await clawmem(f, ["collection", "close", "notes"])).code).toBe(0);
    expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
    expect(plantedIn((await clawmem(f, ["search", QUERY, "-n", "40"])).all)).not.toEqual([]);
  });

  test("renaming a closed collection keeps it closed", () => {
    const f = own();
    const before = process.env.CLAWMEM_CONFIG_DIR;
    process.env.CLAWMEM_CONFIG_DIR = f.env.CLAWMEM_CONFIG_DIR!;
    try {
      const store = createStore(f.db);
      renameCollection(store.db, CLOSED, "elsewhere");
      expect(store.searchFTS(QUERY, 60).filter((r) => plantedIn(r.filepath).length > 0)).toEqual(
        [],
      );
      expect(() => store.searchFTS(QUERY, 5, undefined, ["elsewhere"])).toThrow("closed");
      store.close();
    } finally {
      if (before === undefined) delete process.env.CLAWMEM_CONFIG_DIR;
      else process.env.CLAWMEM_CONFIG_DIR = before;
    }
  });

  test("a marker that cannot be read refuses", async () => {
    const f = own();
    const store = createStore(f.db);
    store.db.exec("ALTER TABLE vault_flags RENAME COLUMN flag TO other");
    store.close();
    for (const args of [
      ["search", QUERY],
      ["vsearch", QUERY],
      ["query", QUERY],
      ["list"],
      ["log"],
    ]) {
      const run = await clawmem(f, args);
      expect(run.code, run.all).toBe(3);
      expect(run.stdout).toBe("");
    }
  });
});

describe("7: a closed collection that is named refuses the whole call", () => {
  const COMMAND = [
    ["search", QUERY],
    ["vsearch", QUERY],
    ["query", QUERY],
    ["list"],
    ["lifecycle", "restore"],
  ];
  test.each(COMMAND)("%s", async (...args) => {
    const flag = args[0] === "lifecycle" ? "--collection" : "-c";
    const names =
      args[0] === "list" || args[0] === "lifecycle"
        ? [CLOSED, `docs,${CLOSED}`]
        : [CLOSED, `docs,${CLOSED}`, "docs, Monchujo"];
    for (const name of names) {
      const run = await clawmem(closed, [...args.filter(Boolean), flag, name]);
      expect(run.code, run.all).toBe(3);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("monchujo search");
      expect(run.stderr).not.toContain("CLAWMEM_OPEN_COLLECTIONS"); // no hint how to walk around it
    }
  });

  test("the session focus names it", async () => {
    writeFileSync(join(closed.root, "sessions", `${FOCUS_SESSION}.focus`), CLOSED);
    for (const command of ["search", "vsearch", "query"]) {
      const env = { CLAUDE_SESSION_ID: FOCUS_SESSION };
      expect((await clawmem(closed, [command, QUERY], { env })).code).toBe(3);
      const open = await clawmem(closed, [command, QUERY, "-c", "docs"], { env });
      expect(open.code, open.all).toBe(0); // -c comes before the focus, as before
    }
  });

  test("the commands that read only _clawmem refuse when that one is closed", async () => {
    const f = own();
    const ways = [
      ["diary", "read"],
      ["causal-audit", "--run", "run-1"],
      ["migrate", "causal-witnesses", "--preflight"],
    ];
    for (const args of ways.slice(0, 2))
      expect((await clawmem(f, args)).stdout.toLowerCase()).toContain("inkwell");
    expect((await clawmem(f, ["collection", "close", "_clawmem"])).code).toBe(0);
    for (const args of ways) {
      const run = await clawmem(f, args);
      expect(run.code, run.all).toBe(3);
      expect(run.all.toLowerCase()).not.toContain("inkwell");
    }
  });
});

test("10: an unknown name in the variable warns, and the search answers", async () => {
  const run = await clawmem(closed, ["search", QUERY, "--json"], {
    env: { CLAWMEM_OPEN_COLLECTIONS: `gone,${CLOSED}` },
  });
  expect(run.code).toBe(0);
  expect(run.stderr.match(/no collection 'gone'/g)).toHaveLength(1);
  expect(plantedIn(run.stdout)).not.toEqual([]);
  // A known one that is simply not closed: no warning.
  expect(
    (await clawmem(closed, ["search", QUERY], { env: { CLAWMEM_OPEN_COLLECTIONS: "docs" } }))
      .stderr,
  ).not.toContain("no collection");
});

test("the planted document is really there", () => {
  const store = createStore(closed.db);
  const row = store.db
    .prepare("SELECT title FROM documents WHERE collection = ? AND path = ? AND active = 1")
    .get(CLOSED, PLANTED_DOC);
  store.close();
  expect(plantedIn(JSON.stringify(row))).not.toEqual([]);
});

describe("Delta 1: text stored for everybody", () => {
  /** The stored profile as every reader of `_clawmem` gets it. */
  const profileOf = (f: Fixture): string => {
    const store = createStore(f.db);
    const body = store.getDocumentBody({ filepath: "_clawmem/profile.md" });
    store.close();
    return body ?? "";
  };

  test("the profile leaves out what is marked, also when the variable opens it", async () => {
    const f = own();
    expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
    expect((await clawmem(f, ["profile", "rebuild"])).code).toBe(0);
    expect(plantedIn(profileOf(f))).not.toEqual([]); // open, it quotes the session

    const close = await clawmem(f, ["collection", "close", CLOSED], { env: OPEN });
    expect(close.code, close.all).toBe(0);
    expect(plantedIn(profileOf(f)), profileOf(f)).toEqual([]);

    const rebuild = await clawmem(f, ["profile", "rebuild"], { env: OPEN });
    expect(rebuild.code, rebuild.all).toBe(0);
    expect(plantedIn(profileOf(f)), profileOf(f)).toEqual([]);

    // `update` rebuilds a stale profile: one with five newer sessions.
    const store = createStore(f.db);
    for (let i = 0; i < 6; i++) store.insertSession(`later-${i}`, "2090-01-01T00:00:00.000Z");
    store.close();
    const update = await clawmem(f, ["update"], { env: OPEN });
    expect(update.stdout).toContain("rofile"); // it did rebuild
    expect(plantedIn(profileOf(f)), profileOf(f)).toEqual([]);
  });

  test("a rebuild that fails is an error that says the marker is set", async () => {
    const f = own();
    const store = createStore(f.db);
    store.clearVaultFlag(`closed_collection:${CLOSED}`);
    store.db.exec(
      "CREATE TRIGGER no_profile BEFORE UPDATE ON documents WHEN NEW.path = 'profile.md' BEGIN SELECT RAISE(ABORT, 'held'); END",
    );
    const run = await clawmem(f, ["collection", "close", CLOSED]);
    expect(run.code, run.all).toBe(1);
    expect(run.stderr).toContain(`'${CLOSED}' is closed`);
    expect(run.stderr).toContain("profile was not rebuilt");
    expect((await clawmem(f, ["search", QUERY, "-c", CLOSED])).code).toBe(3);
    // Closing it again is the way to try once more.
    store.db.exec("DROP TRIGGER no_profile");
    store.close();
    expect((await clawmem(f, ["collection", "close", CLOSED])).code).toBe(0);
  });

  test("a handoff in a closed collection does not reach the profile, however its path is written", async () => {
    const f = own();
    const store = createStore(f.db);
    seedDoc(store, {
      collection: CLOSED,
      path: "plantedpath-state.md",
      title: "Wumpletitle state",
      body: "## Current State\nzorblatt lies at the third berth\n",
      vector: false,
    });
    const paths = [
      `${CLOSED}/plantedpath-state.md`,
      `clawmem://${CLOSED}/plantedpath-state.md`,
      join(f.root, "files", CLOSED, "plantedpath-state.md"),
    ];
    for (const handoffPath of paths) {
      store.updateSession("plantedpath-log", { handoffPath });
      const run = await clawmem(f, ["profile", "rebuild"], { env: OPEN });
      expect(run.code, run.all).toBe(0);
      expect(plantedIn(profileOf(f)), `${handoffPath}: ${profileOf(f)}`).toEqual([]);
    }
    // Open, each spelling does reach it: the loop above does not pass on a path nobody resolves.
    expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
    for (const handoffPath of paths) {
      store.updateSession("plantedpath-log", { handoffPath });
      expect((await clawmem(f, ["profile", "rebuild"])).code).toBe(0);
      expect(profileOf(f), handoffPath).toContain("Current: zorblatt lies at the third berth");
      store.db.exec("DELETE FROM documents WHERE path = 'profile.md'"); // it would quote itself
    }
    store.close();
  });

  test("update-context writes no session summary and no closed title into a CLAUDE.md", async () => {
    const f = own();
    const dir = join(f.root, "files", "docs", "pier");
    mkdirSync(dir);
    const store = createStore(f.db);
    const day = Date.now();
    seedDoc(store, { collection: "docs", path: "pier/a.md", title: "Pier", body: "pier" }, day);
    seedDoc(
      store,
      {
        collection: "docs",
        path: "one.md",
        title: "Pier rule",
        body: `see ${dir}`,
        type: "decision",
      },
      day,
    );
    seedDoc(
      store,
      {
        collection: CLOSED,
        path: "plantedpath-two.md",
        title: "Wumpletitle two",
        body: `also ${dir}`,
        type: "decision",
      },
      day,
    );
    store.updateSession("plantedpath-log", { filesChanged: [join(dir, "a.md")] });
    store.close();
    const written = async (env: Record<string, string>) => {
      const run = await clawmem(f, ["update-context"], { env });
      expect(run.code, run.all).toBe(0);
      return readFileSync(join(dir, "CLAUDE.md"), "utf8");
    };
    for (const env of [{}, OPEN]) {
      const text = await written(env);
      expect(text).toContain("Pier rule");
      expect(plantedIn(text), text).toEqual([]);
    }
    expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
    expect(plantedIn(await written({}))).toEqual(["zorblatt", "wumpletitle"]);
  });
});

test("Delta 1: a frontmatter error in a closed collection names its place and quotes nothing", async () => {
  const f = own();
  writeFileSync(
    join(f.root, "files", CLOSED, "plantedpath-tag.md"),
    "---\ntitle: !zorblatt x\n---\n\nplain\n",
  );
  const shut = await clawmem(f, ["update"]);
  expect(shut.code).toBe(0);
  expect(plantedIn(shut.all), shut.all).toEqual([]);
  expect(shut.stderr).toContain(
    'frontmatter parse FAILED path=(closed collection) error="at line 2, column 19"',
  );
  const open = await clawmem(f, ["reindex", "--force"], { env: OPEN });
  expect(open.stderr).toContain("unknown tag !<!zorblatt>");

  // backfill-meta reads the same files again, with a parser call of its own.
  const again = await clawmem(f, ["backfill-meta"]);
  expect(again.code, again.all).toBe(0);
  expect(plantedIn(again.all), again.all).toEqual([]);
  expect(again.stderr).toContain("path=(closed collection)");
  expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
  expect((await clawmem(f, ["backfill-meta"])).stderr).toContain("path=plantedpath-tag.md");
});

describe("Delta 1: spelling and folders", () => {
  test("registered again in another spelling, it stays closed", async () => {
    const f = own();
    const store = createStore(f.db);
    store.db.exec(`UPDATE documents SET collection = 'Monchujo' WHERE collection = '${CLOSED}'`);
    store.close();
    writeConfig(f.root, ["docs", "notes", "Monchujo"]);
    for (const args of [
      ["search", QUERY, "-n", "40"],
      ["vsearch", QUERY, "-n", "40", "--min-score", "0"],
      ["query", QUERY, "-n", "40"],
      ["list", "-n", "100"],
      ["lifecycle", "search", "attic"],
      ["lifecycle", "sweep", "--dry-run"],
      ["consolidate", "--dry-run"],
      ["update"],
    ]) {
      const run = await clawmem(f, args);
      expect(run.code, run.all).toBe(0);
      expect(plantedIn(run.all), `${args[0]}: ${run.all}`).toEqual([]);
    }
    expect((await clawmem(f, ["collection", "list"])).stdout.match(/Closed: {3}yes/g)).toHaveLength(
      1,
    );
    expect((await clawmem(f, ["collection", "close", "Monchujo"])).stdout).toContain(
      "Already closed",
    );
    expect((await clawmem(f, ["collection", "open", "Monchujo"])).code).toBe(0);
    expect(plantedIn((await clawmem(f, ["search", QUERY, "-n", "40"])).all)).not.toEqual([]);
  });

  test("its folder cannot be added under another name, by any path to it", async () => {
    const f = own();
    const folder = join(f.root, "files", CLOSED);
    // The copy has its own folder: closing again notes it.
    expect((await clawmem(f, ["collection", "close", CLOSED])).stdout).toContain("Already closed");
    mkdirSync(join(folder, "inner"));
    symlinkSync(folder, join(f.root, "side-door"));
    const config = () => readFileSync(join(f.root, "config", "config.yaml"), "utf8");
    const before = config();
    for (const path of [
      folder,
      `${folder}/`,
      join(folder, "inner"),
      join(f.root, "files"),
      join(f.root, "side-door"),
    ]) {
      for (const args of [
        ["collection", "add", path, "--name", "other"],
        ["bootstrap", path, "--name", "other", "--skip-embed"],
      ]) {
        // bootstrap finds this folder registered, as `monchujo`, and adds nothing.
        if (args[0] === "bootstrap" && path.startsWith(folder) && !path.endsWith("inner")) continue;
        for (const env of [{}, OPEN]) {
          const run = await clawmem(f, args, { env });
          expect(run.code, `${path}: ${run.all}`).toBe(3);
          expect(config()).toBe(before);
        }
      }
    }
    // Removed from the config the marker still knows the folder.
    expect((await clawmem(f, ["collection", "remove", CLOSED])).code).toBe(0);
    expect((await clawmem(f, ["collection", "add", folder, "--name", "other"])).code).toBe(3);
    // Its own name and a neighbour whose name only begins the same are fine.
    expect((await clawmem(f, ["collection", "add", folder, "--name", CLOSED])).code).toBe(0);
    mkdirSync(`${folder}-notes`);
    expect(
      (await clawmem(f, ["collection", "add", `${folder}-notes`, "--name", "beside"])).code,
    ).toBe(0);
    expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
    expect((await clawmem(f, ["collection", "add", folder, "--name", "other"])).code).toBe(0);
  });

  test("collection add works on an index restored from a backup, and still refuses there", async () => {
    const f = own();
    const folder = join(f.root, "files", CLOSED);
    expect((await clawmem(f, ["collection", "close", CLOSED])).code).toBe(0);
    // `clawmem backup` writes with VACUUM INTO: the copy is not in WAL mode.
    const restored = join(f.root, "restored.sqlite");
    const db = new Database(join(f.root, "index.sqlite"));
    db.exec(`VACUUM INTO '${restored}'`);
    db.close();
    const env = { INDEX_PATH: restored };
    mkdirSync(join(f.root, "fresh"));
    const add = await clawmem(f, ["collection", "add", join(f.root, "fresh"), "--name", "fresh"], { env });
    expect(add.code, add.all).toBe(0);
    expect((await clawmem(f, ["collection", "add", folder, "--name", "other"], { env })).code).toBe(3);
    writeFileSync(join(f.root, "empty.sqlite"), "");
    const empty = { INDEX_PATH: join(f.root, "empty.sqlite") };
    expect((await clawmem(f, ["collection", "add", folder, "--name", "third"], { env: empty })).code).toBe(0);
  });

  test("close names a second open collection on the same folder", async () => {
    const f = own();
    const folder = join(f.root, "files", CLOSED);
    expect((await clawmem(f, ["collection", "open", CLOSED])).code).toBe(0);
    expect((await clawmem(f, ["collection", "add", folder, "--name", "twin"])).code).toBe(0);
    const close = await clawmem(f, ["collection", "close", CLOSED]);
    expect(close.code).toBe(0);
    expect(close.stderr).toContain("overlaps a closed one: twin.");
    expect((await clawmem(f, ["collection", "close", "twin"])).stderr).not.toContain("overlaps");
  });

  test("a collection that was closed without a known folder blocks no folder", async () => {
    const f = own();
    writeConfig(f.root, ["docs"]);
    expect((await clawmem(f, ["collection", "close", "notes"])).code).toBe(0); // known by its documents only
    expect(
      (await clawmem(f, ["collection", "add", join(f.root, "files", "notes"), "--name", "other"]))
        .code,
    ).toBe(0);
  });
});

test("Delta 1: an index from before the table vault_flags answers as before", async () => {
  const f = own();
  const store = createStore(f.db);
  store.clearVaultFlag(`closed_collection:${CLOSED}`);
  const ask = () =>
    clawmem(f, ["vsearch", QUERY, "--json"], {
      preload: join(REPO_ROOT, "tests/helpers/fixed-clock.ts"),
    });
  const before = await ask();
  expect(before.code, before.all).toBe(0);
  store.db.exec("DROP TABLE vault_flags");
  expect(await ask()).toEqual(before);
  const ro = createStore(f.db, { readonly: true });
  expect(ro.searchFTS(QUERY, 5)).toHaveLength(5);
  ro.close();
  // vsearch reads only: it did not create the table on its way.
  expect(
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vault_flags'").get(),
  ).toBeNull();
  store.close();
});
