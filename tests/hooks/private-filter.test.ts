/**
 * No hook puts a private document into a prompt (master-harness-cemwq.13).
 *
 * Each hook runs over a store holding, for every document type it prints, one public document
 * and the same document in four private places. The public one must appear (or the hook printed
 * nothing and the test proves nothing) and the canary must not. All documents are planted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { HookInput, HookOutput } from "../../src/hooks.ts";
import { contextSurfacing } from "../../src/hooks/context-surfacing.ts";
import { postcompactInject } from "../../src/hooks/postcompact-inject.ts";
import { pretoolInject } from "../../src/hooks/pretool-inject.ts";
import { dropPrivate, isPrivateDocument, isPrivatePath } from "../../src/hooks/private-filter.ts";
import { sessionBootstrap } from "../../src/hooks/session-bootstrap.ts";
import { getDecisionsForDirectory, getSessionsForDirectory } from "../../src/directory-context.ts";
import { buildDynamicProfile, updateProfile } from "../../src/profile.ts";
import { clearConfigCache } from "../../src/collections.ts";
import { decisionExtractor } from "../../src/hooks/decision-extractor.ts";
import { DEFAULT_EMBED_MODEL, setDefaultLlamaCpp } from "../../src/llm.ts";
import { canonicalDocId } from "../../src/store.ts";
import { stalenessCheck } from "../../src/hooks/staleness-check.ts";
import { resetVaultCache } from "../../src/pg/vaults.ts";
import type { Store } from "../../src/store.ts";
import { createTestStore, seedDocuments, type SeedDoc } from "../helpers/test-store.ts";

const CANARY = "CANARYPRIVATE";
const PUBLIC = "PUBLICMARKER";
const TOPIC = "harbor lighthouse maintenance schedule";

/** Make every document due for review since `date`, the public one longest. */
function markDue(date: string): void {
  store.db.prepare("UPDATE documents SET review_by = ?").run(date);
  store.db.prepare("UPDATE documents SET review_by = '2019-01-01' WHERE title LIKE ?").run(`${PUBLIC}%`);
}

/** [collection, directory]: by name, by declared vault, and by path inside a public collection. */
const PRIVATE: [string, string][] = [
  ["bj-corpus", "intelligence/personal/bj/approved"],
  ["openclaw-workspace", "memory"],
  ["later-private", "notes"],
  ["docs", "intelligence/personal/bj/approved"],
];

let dir: string;
let store: Store;
const savedConfigDir = process.env.CLAWMEM_CONFIG_DIR;

function goodConfig(): void {
  writeFileSync(
    join(dir, "index.yml"),
    "collections:\n" +
      `  docs:\n    path: ${dir}\n    pattern: "**/*.md"\n` +
      `  later-private:\n    path: ${dir}\n    pattern: "**/*.md"\n    vault: nsfw\n`,
  );
  clearConfigCache();
  resetVaultCache();
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "clawmem-private-filter-"));
  goodConfig();
  process.env.CLAWMEM_CONFIG_DIR = dir;
  resetVaultCache();
});

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAWMEM_CONFIG_DIR;
  else process.env.CLAWMEM_CONFIG_DIR = savedConfigDir;
  resetVaultCache();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  store = createTestStore();
});

/**
 * The same document once in public and once in each private place. The public one is the newest,
 * so a read that takes only the newest few returns it together with private ones.
 */
function seedEverywhere(name: string, extra: Partial<SeedDoc> = {}): void {
  const doc = (collection: string, folder: string, mark: string): SeedDoc => ({
    collection,
    path: `${folder}/${name}.md`,
    title: `${mark} ${name} ${TOPIC}`,
    body: `${mark} ${name}. The ${TOPIC} lives in src/${name}/lighthouse.ts and is reviewed weekly.`,
    qualityScore: 0.9,
    ...extra,
  });
  seedDocuments(store, [
    doc("docs", "guide", PUBLIC),
    ...PRIVATE.map(([collection, folder]) => ({
      ...doc(collection, folder, CANARY),
      modifiedAt: new Date(Date.now() - 60000).toISOString(),
    })),
  ]);
}

function input(extra: Partial<HookInput> = {}): HookInput {
  return { prompt: "", sessionId: "s1", hookEventName: "test", ...extra } as HookInput;
}

function expectOnlyPublic(output: HookOutput): void {
  const text = JSON.stringify(output);
  expect(text).toContain(PUBLIC);
  expect(text).not.toContain(CANARY);
  for (const [collection, folder] of PRIVATE) expect(text).not.toContain(`${collection}/${folder}`);
}

describe("isPrivateDocument", () => {
  it("drops every private place, by parts and by displayPath", () => {
    for (const [collection, folder] of PRIVATE) {
      expect(isPrivateDocument({ collection, path: `${folder}/x.md` })).toBe(true);
      expect(isPrivateDocument({ displayPath: `${collection}/${folder}/x.md` })).toBe(true);
    }
  });

  it("drops what cannot be judged", () => {
    for (const displayPath of ["", "no-collection.md", "/x.md"]) {
      expect(isPrivateDocument({ displayPath })).toBe(true);
    }
    expect(isPrivateDocument({})).toBe(true);
  });

  it("keeps public documents, in order", () => {
    const docs = [{ displayPath: "docs/b.md" }, { displayPath: "other/a.md" }];
    expect(dropPrivate(docs)).toEqual(docs);
    expect(isPrivateDocument({ displayPath: "docs/intelligence/personal/bjorn/x.md" })).toBe(false);
  });
});

describe("hook output", () => {
  it("context-surfacing", async () => {
    seedEverywhere("plan");
    expectOnlyPublic(await contextSurfacing(store, input({ prompt: `what is the ${TOPIC} plan` })));
  });

  it("context-surfacing returns nothing when only private documents match", async () => {
    seedDocuments(store, [
      { collection: "bj-corpus", path: "a.md", title: `${CANARY} ${TOPIC}`, body: `${CANARY} ${TOPIC}` },
    ]);
    expect(store.searchFTS(TOPIC, 5)).toHaveLength(1); // the search does find it
    const output = await contextSurfacing(store, input({ prompt: TOPIC }));
    expect(output.hookSpecificOutput?.additionalContext ?? "").toBe("");
  });

  it("context-surfacing, deep profile: expansion hits, and what the reranker is sent", async () => {
    for (const name of ["one", "two", "three"]) seedEverywhere(name);
    seedDocuments(store, [
      { collection: "docs", path: "guide/buoy.md", title: `${PUBLIC} buoy`, body: "buoy inventory" },
      { collection: "bj-corpus", path: "b.md", title: `${CANARY} buoy`, body: `${CANARY} buoy inventory` },
    ]);
    const sent: string[] = [];
    store.expandQuery = async () => [{ type: "lex", text: "buoy", query: "buoy" } as never];
    store.rerank = async (_query, docs) => {
      sent.push(...docs.map((doc) => `${doc.file} ${doc.text}`));
      return docs.map((doc) => ({ file: doc.file, score: 0.9 }));
    };
    const saved = process.env.CLAWMEM_PROFILE;
    process.env.CLAWMEM_PROFILE = "deep";
    try {
      expectOnlyPublic(await contextSurfacing(store, input({ prompt: `${TOPIC} reviewed weekly` })));
    } finally {
      if (saved === undefined) delete process.env.CLAWMEM_PROFILE;
      else process.env.CLAWMEM_PROFILE = saved;
    }
    expect(sent.join()).toContain("buoy inventory"); // the expansion hit got this far
    expect(sent.join()).not.toContain(CANARY);
  });

  it("pretool-inject", async () => {
    seedEverywhere("tool");
    const toolInput = { file_path: "src/tool/lighthouse.ts" };
    expectOnlyPublic(await pretoolInject(store, input({ toolInput } as Partial<HookInput>)));
  });

  for (const contentType of ["decision", "preference", "problem", "deductive", "handoff"]) {
    it(`session-bootstrap: ${contentType}`, async () => {
      seedEverywhere(contentType, { contentType });
      expectOnlyPublic(await sessionBootstrap(store, input()));
    });
  }

  it("session-bootstrap: a private handoff is not read, newest or named by the session", async () => {
    const path = "memory/h.md";
    seedDocuments(store, [
      { collection: "openclaw-workspace", path, title: CANARY, body: CANARY, contentType: "handoff" },
    ]);
    expect(JSON.stringify(await sessionBootstrap(store, input()))).not.toContain(CANARY);
    store.db
      .prepare("INSERT INTO session_log (session_id, started_at, handoff_path) VALUES (?, ?, ?)")
      .run("earlier", new Date().toISOString(), `openclaw-workspace/${path}`);
    const output = await sessionBootstrap(store, input({ sessionId: "s2" }));
    expect(JSON.stringify(output)).not.toContain(CANARY);
  });

  it("session-bootstrap: notes to review", async () => {
    seedEverywhere("stale");
    markDue("2020-01-01");
    expectOnlyPublic(await sessionBootstrap(store, input()));
  });

  // This hook's event takes no output today; what it picked is in the usage log it writes.
  it("staleness-check: long overdue, and due yesterday", async () => {
    for (const due of ["2020-01-01", new Date(Date.now() - 86400000).toISOString()]) {
      store = createTestStore();
      seedEverywhere("review");
      markDue(due);
      await stalenessCheck(store, input());
      const picked = store.db.prepare("SELECT injected_paths FROM context_usage").all();
      expect(JSON.stringify(picked)).toContain("docs/guide/review.md");
      for (const [collection, folder] of PRIVATE) {
        expect(JSON.stringify(picked)).not.toContain(`${collection}/${folder}`);
      }
    }
  });

  for (const contentType of ["decision", "antipattern"]) {
    it(`postcompact-inject: ${contentType}`, async () => {
      seedEverywhere(contentType, { contentType });
      expectOnlyPublic(await postcompactInject(store, input()));
    });
  }

  it("postcompact-inject: vault search", async () => {
    seedEverywhere("search");
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(join(dir, "memory", "precompact-state.md"), `## Last User Request\n\n${TOPIC}\n`);
    expectOnlyPublic(await postcompactInject(store, input({ transcriptPath: join(dir, "t.jsonl") })));
  });
});

// What is made from documents and read by everybody, and what leaves for another model.
describe("derived text", () => {
  const rows = (sql: string, ...args: string[]) => store.db.prepare(sql).run(...args);
  const session = (path: string, summary: string | null = null) =>
    rows("INSERT OR REPLACE INTO session_log (session_id, started_at, handoff_path, summary) VALUES ('earlier', ?, ?, ?)",
      new Date().toISOString(), path, summary as string);

  for (const contentType of ["decision", "hub", "progress"]) {
    it(`the stored profile: ${contentType}`, async () => {
      seedEverywhere(contentType, { contentType, body: `- ${PUBLIC} bullet of the harbor\n` });
      rows("UPDATE content SET doc = replace(doc, ?, ?) WHERE hash IN (SELECT hash FROM documents WHERE title LIKE ?)", PUBLIC, CANARY, `${CANARY}%`);
      expect(updateProfile(store)).toBe("rebuilt");
      const body = String(store.getDocumentBody({ filepath: "_clawmem/profile.md", displayPath: "_clawmem/profile.md" } as never));
      expect(body).toContain(PUBLIC);
      expect(body).not.toContain(CANARY);
    });
  }

  it("the stored profile does not quote an older one of itself", () => {
    seedDocuments(store, [
      { collection: "_clawmem", path: "profile.md", title: "User Profile", body: `- ${CANARY} bullet of an old profile\n`, contentType: "hub" },
      { collection: "docs", path: "guide/hub.md", title: "hub", body: `- ${PUBLIC} bullet of the harbor\n`, contentType: "hub" },
    ]);
    expect(updateProfile(store)).toBe("rebuilt");
    const body = String(store.getDocumentBody({ filepath: "_clawmem/profile.md", displayPath: "_clawmem/profile.md" } as never));
    expect(body).toContain(PUBLIC);
    expect(body).not.toContain(CANARY);
  });

  it("the profile reads a public handoff and no private one, in all three spellings of its path", () => {
    const body = (mark: string) => `## Current State\n${mark} lies at the third berth\n`;
    seedDocuments(store, [
      { collection: "docs", path: "guide/h.md", title: "h", body: body(PUBLIC), contentType: "handoff" },
      ...PRIVATE.map(([collection, folder]) => ({ collection, path: `${folder}/h.md`, title: "h", body: body(CANARY), contentType: "handoff" })),
    ]);
    session("docs/guide/h.md");
    expect(buildDynamicProfile(store).join()).toContain(PUBLIC);
    for (const [collection, folder] of PRIVATE) {
      const file = collection === "docs" || collection === "later-private" ? [`${dir}/${folder}/h.md`] : []; // those with a folder in the config
      for (const path of [`${collection}/${folder}/h.md`, `clawmem://${collection}/${folder}/h.md`, ...file]) {
        session(path);
        expect(buildDynamicProfile(store).join(), path).not.toContain(CANARY);
      }
    }
  });

  it("a rebuild with a config that cannot be read fails and keeps the stored profile", () => {
    seedDocuments(store, [{ collection: "docs", path: "guide/hub.md", title: "hub", body: `- ${PUBLIC} bullet of the harbor\n`, contentType: "hub" }]);
    expect(updateProfile(store)).toBe("rebuilt");
    writeFileSync(join(dir, "index.yml"), "collections: [unclosed\n  x: {");
    clearConfigCache();
    try { expect(() => updateProfile(store)).toThrow(); } finally { goodConfig(); }
    expect(String(store.getDocumentBody({ filepath: "_clawmem/profile.md", displayPath: "_clawmem/profile.md" } as never))).toContain(PUBLIC);
  });

  it("sessions for a CLAUDE.md", () => {
    const changed = JSON.stringify(["/srv/harbor/src/x.ts"]);
    const found = () => getSessionsForDirectory(store, "/srv/harbor/src").map((s) => s.summary).join();
    session("handoffs/h.md", `${PUBLIC} summary`);
    rows("UPDATE session_log SET files_changed = ?", changed);
    expect(found()).toContain(PUBLIC);
    session("openclaw-workspace/memory/h.md", `${CANARY} summary`);
    rows("UPDATE session_log SET files_changed = ?", changed);
    expect(found()).not.toContain(CANARY);
  });

  it("isPrivatePath", () => {
    writeFileSync(join(dir, "index.yml"), `collections:\n  docs:\n    path: ${dir}/pub\n    pattern: "*"\n  later-private:\n    path: ${dir}/priv\n    pattern: "*"\n    vault: nsfw\n  nested:\n    path: ${dir}/pub/inner\n    pattern: "*"\n    vault: nsfw\n`);
    clearConfigCache(); resetVaultCache();
    try {
      for (const path of ["docs/a.md", "clawmem://docs/a.md", `${dir}/pub/a.md`, "handoffs/a.md"]) expect(isPrivatePath(path), path).toBe(false);
      for (const path of ["later-private/a.md", "clawmem://later-private/a.md", `${dir}/priv/a.md`, `${dir}/pub/inner/a.md`, "clawmem://bj-corpus/a.md",
        "/x/intelligence/personal/bj/a.md", `${dir}/pub/intelligence/personal/bj/a.md`, `${dir}/elsewhere.md`, `${dir}/public/a.md`, "a.md", ""]) {
        expect(isPrivatePath(path), path).toBe(true);
      }
    } finally { goodConfig(); }
  });

  it("session-bootstrap: no summary of a session whose handoff is private", async () => {
    session("handoffs/gone.md", `${PUBLIC} summary`);
    expect(JSON.stringify(await sessionBootstrap(store, input({ sessionId: "s2" })))).toContain(PUBLIC);
    session("openclaw-workspace/memory/gone.md", `${CANARY} summary`);
    expect(JSON.stringify(await sessionBootstrap(store, input({ sessionId: "s3" })))).not.toContain(CANARY);
  });

  it("decisions for a CLAUDE.md", () => {
    seedEverywhere("decision", { contentType: "decision", body: "about /srv/harbor/src/x.ts" });
    const titles = getDecisionsForDirectory(store, "/srv/harbor/src").map((d) => d.title).join();
    expect(titles).toContain(PUBLIC);
    expect(titles).not.toContain(CANARY);
  });

  it("a collection declared private while the process runs", () => {
    const doc = { collection: "docs", path: "a.md" };
    expect(isPrivateDocument(doc)).toBe(false);
    writeFileSync(join(dir, "index.yml"), `collections:\n  docs:\n    path: ${dir}\n    pattern: "*"\n    vault: nsfw\n`);
    clearConfigCache();
    try { expect(isPrivateDocument(doc)).toBe(true); } finally { goodConfig(); }
  });

  it("a config that cannot be read: nothing of a declared collection is public", async () => {
    seedDocuments(store, [{ collection: "later-private", path: "n/p.md", title: `${CANARY} harbor`, body: CANARY, contentType: "antipattern" }]);
    writeFileSync(join(dir, "index.yml"), "collections: [unclosed\n  x: {");
    clearConfigCache(); resetVaultCache();
    try {
      expect(isPrivateDocument({ collection: "later-private", path: "n/p.md" })).toBe(true);
      expect(isPrivatePath(`${dir}/n/p.md`)).toBe(true);
      expect(JSON.stringify(await postcompactInject(store, input()))).not.toContain(CANARY);
    } finally { goodConfig(); }
    expect(isPrivateDocument({ collection: "docs", path: "a.md" })).toBe(false);
  });

  it("decision-extractor: what the contradiction judge is sent", async () => {
    let sent = "";
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      sent += await request.text();
      return Response.json({ content: [{ type: "text", text: "[]" }], stop_reason: "end_turn", model: "m" });
    } });
    const env = { CLAWMEM_JUDGE_URL: `http://127.0.0.1:${server.port}`, CLAWMEM_JUDGE_PROVIDER: "anthropic", CLAWMEM_JUDGE_API_KEY: "x" };
    const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    const seen = "The harbor lighthouse maintenance uses a weekly schedule";
    const observed = `<observation>\n  <type>decision</type>\n  <title>Harbor lighthouse plan</title>\n  <facts>\n    <fact>${seen}</fact>\n  </facts>\n  <narrative>Chosen for the harbor.</narrative>\n</observation>`;
    const unit = new Float32Array([1, 0, 0, 0]);
    setDefaultLlamaCpp({
      generate: async (p: string) => ({ text: p.includes("--- TRANSCRIPT ---") ? observed : "[]", model: "f", done: true }),
      embed: async () => ({ embedding: unit, model: DEFAULT_EMBED_MODEL }),
      rerank: async () => ({ results: [] }),
    } as never);
    try {
      store.ensureVecTable(4);
      for (const [collection, mark] of [["docs", PUBLIC], ["bj-corpus", CANARY], ["later-private", CANARY]] as const) {
        const path = "decisions/d.md";
        seedDocuments(store, [{ collection, path, title: mark, body: `${mark} ${seen}`, contentType: "decision" }]);
        const { hash } = store.db.prepare("SELECT hash FROM documents WHERE collection = ?").get(collection) as { hash: string };
        store.insertEmbedding(hash, 0, 0, unit, DEFAULT_EMBED_MODEL, new Date().toISOString(), "full", undefined, canonicalDocId(collection, path));
      }
      const transcriptPath = join(dir, "judge.jsonl");
      writeFileSync(transcriptPath, ["user", "assistant", "user", "assistant"].map((role, i) =>
        JSON.stringify({ role, content: `decision ${i}: we adopt the weekly schedule for the harbor lighthouse maintenance` })).join("\n") + "\n");
      await decisionExtractor(store, input({ sessionId: "judge-test-session", transcriptPath }));
    } finally {
      server.stop(true);
      setDefaultLlamaCpp(null);
      for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    expect(sent).toContain(PUBLIC); // it was asked, and with a document
    expect(sent).not.toContain(CANARY);
  });
});
