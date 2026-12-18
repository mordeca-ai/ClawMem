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
import { dropPrivate, isPrivateDocument } from "../../src/hooks/private-filter.ts";
import { sessionBootstrap } from "../../src/hooks/session-bootstrap.ts";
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

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "clawmem-private-filter-"));
  writeFileSync(
    join(dir, "index.yml"),
    "collections:\n" +
      `  docs:\n    path: ${dir}\n    pattern: "**/*.md"\n` +
      `  later-private:\n    path: ${dir}\n    pattern: "**/*.md"\n    vault: nsfw\n`,
  );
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
