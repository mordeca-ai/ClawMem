/**
 * master-harness-vn4rz.154 — a frontmatter-only edit must re-embed.
 *
 * Vectors are keyed on the BODY hash, but title / description / keywords are embedded as
 * frontmatter fragments too (s1lli / 65amk). Before the fix, editing only a memory file's
 * description kept the body hash, so the reset_embed_on_hash_change trigger never fired and
 * the description fragment stayed embedded from the old text (live case: five leaves kept the
 * truncated `BJ 2026-06-07 (PR` vector after their descriptions were repaired).
 *
 *   F1  description-only edit  -> updated, requeued (pending), selected by the embed worklist
 *   F2  title-only / keywords-only edits requeue too
 *   F3  negative control: a frontmatter edit to a NON-embedded field (tags) does not requeue
 *   F4  markEmbedSynced(hash, guard, n) prunes fragment rows at seq >= n (content_vectors
 *       and vectors_vec), and leaves seqs < n untouched; omitted n prunes nothing
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { unlinkSync, rmSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { indexCollection } from "../../src/indexer.ts";

const TEST_ROOT = mkdtempSync(join(tmpdir(), "clawmem-fm-reembed-"));
const TEST_DB = join(TEST_ROOT, "test.sqlite");
const COLL = join(TEST_ROOT, "coll");
const NAME = "fmre";

const fakeLlm = {
  embed: async () => null,
  embedBatch: async () => [],
  generate: async () => null,
  modelExists: async () => ({ name: "fake", exists: true }),
};

let store: Store;

beforeAll(() => {
  try { unlinkSync(TEST_DB); } catch { /* absent */ }
  Bun.env.INDEX_PATH = TEST_DB;
  mkdirSync(COLL, { recursive: true });
  setDefaultLlamaCpp(fakeLlm as never);
  store = createStore();
});

afterAll(() => {
  try { store?.close(); } catch { /* already closed */ }
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

const BODY = "\nThe rule. Consumers query the local corpus, never the live API.\n";
const doc = (fm: string) => `---\n${fm}\n---\n${BODY}`;

function row(path: string) {
  return store.db.prepare(
    `SELECT id, hash, embed_state, embed_attempts, description, title, keywords FROM documents WHERE collection = ? AND path = ? AND active = 1`,
  ).get(NAME, path) as { id: number; hash: string; embed_state: string; embed_attempts: number; description: string | null; title: string; keywords: string | null };
}

/** Pretend the embedder finished this doc: state synced, attempts reset. */
function markSynced(hash: string) {
  store.db.prepare(`UPDATE documents SET embed_state = 'synced', embed_attempts = 0 WHERE hash = ?`).run(hash);
}

function inWorklist(hash: string): boolean {
  return store.getHashesNeedingFragments().some(h => h.hash === hash);
}

describe("F1: description-only edit requeues the body hash", () => {
  it("updated + requeued + selected by the worklist, body hash unchanged", async () => {
    writeFileSync(join(COLL, "a.md"), doc("title: Own the corpus\ndescription: BJ 2026-06-07 (PR"));
    await indexCollection(store, NAME, COLL, "**/*.md");
    const before = row("a.md");
    markSynced(before.hash);
    // a synced doc with vectors is not in the worklist; seed seq 0 so the
    // "missing seq 0" branch cannot select it for an unrelated reason
    store.db.prepare(
      `INSERT OR REPLACE INTO content_vectors (hash, seq, pos, model, embedded_at, fragment_type) VALUES (?, 0, 0, 'm', '2026-10-29T00:00:00Z', 'full')`,
    ).run(before.hash);
    expect(inWorklist(before.hash)).toBe(false);

    writeFileSync(join(COLL, "a.md"), doc('title: Own the corpus\ndescription: "Own the corpus over the live API: consumers never depend on it"'));
    const s = await indexCollection(store, NAME, COLL, "**/*.md");
    const after = row("a.md");

    expect(after.hash).toBe(before.hash);              // body untouched -> same vector key
    expect(after.description).toContain("Own the corpus over the live API");
    expect(s.updated).toBe(1);
    expect(s.requeuedFrontmatter).toBe(1);
    expect(after.embed_state).toBe("pending");
    expect(after.embed_attempts).toBe(0);
    expect(inWorklist(after.hash)).toBe(true);
  });
});

describe("F2: title-only and keywords-only edits requeue too", () => {
  it("title change", async () => {
    writeFileSync(join(COLL, "b.md"), doc("title: Old title\ndescription: a stable description long enough"));
    await indexCollection(store, NAME, COLL, "**/*.md");
    markSynced(row("b.md").hash);
    writeFileSync(join(COLL, "b.md"), doc("title: New title\ndescription: a stable description long enough"));
    const s = await indexCollection(store, NAME, COLL, "**/*.md");
    expect(s.requeuedFrontmatter).toBe(1);
    expect(row("b.md").embed_state).toBe("pending");
  });

  it("keywords change", async () => {
    writeFileSync(join(COLL, "c.md"), doc("title: Kw\ndescription: a stable description long enough\nkeywords: [alpha]"));
    await indexCollection(store, NAME, COLL, "**/*.md");
    const before = row("c.md");
    markSynced(before.hash);
    writeFileSync(join(COLL, "c.md"), doc("title: Kw\ndescription: a stable description long enough\nkeywords: [alpha, beta]"));
    const s = await indexCollection(store, NAME, COLL, "**/*.md");
    expect(row("c.md").keywords).not.toBe(before.keywords);
    expect(s.requeuedFrontmatter).toBe(1);
    expect(row("c.md").embed_state).toBe("pending");
  });
});

describe("F3: negative control — non-embedded frontmatter does not requeue", () => {
  it("a tags-only edit updates the row but leaves embed_state synced", async () => {
    writeFileSync(join(COLL, "d.md"), doc("title: Tags\ndescription: a stable description long enough\ntags: [x]"));
    await indexCollection(store, NAME, COLL, "**/*.md");
    markSynced(row("d.md").hash);
    writeFileSync(join(COLL, "d.md"), doc("title: Tags\ndescription: a stable description long enough\ntags: [x, y]"));
    const s = await indexCollection(store, NAME, COLL, "**/*.md");
    expect(s.updated).toBe(1);
    expect(s.requeuedFrontmatter ?? 0).toBe(0);
    expect(row("d.md").embed_state).toBe("synced");
  });
});

describe("F4: markEmbedSynced prunes fragment seqs the new layout no longer has", () => {
  it("seq >= n removed from content_vectors and vectors_vec; seq < n kept; omitted n prunes nothing", () => {
    const hash = "f4hash0000000000000000000000000000000000000000000000000000000000";
    store.ensureVecTable(4);
    for (let seq = 0; seq < 5; seq++) {
      store.insertEmbedding(hash, seq, seq, new Float32Array([1, 0, 0, seq]), "m", "2026-12-05T00:00:00Z", seq === 0 ? "full" : "section");
    }
    const cvSeqs = () => (store.db.prepare(`SELECT seq FROM content_vectors WHERE hash = ? ORDER BY seq`).all(hash) as { seq: number }[]).map(r => r.seq);
    const vecCount = () => (store.db.prepare(`SELECT count(*) AS n FROM vectors_vec WHERE hash_seq LIKE ?`).get(`${hash}_%`) as { n: number }).n;
    expect(cvSeqs()).toEqual([0, 1, 2, 3, 4]);
    expect(vecCount()).toBe(5);

    store.markEmbedSynced(hash);                 // no count: legacy behaviour, nothing pruned
    expect(cvSeqs()).toEqual([0, 1, 2, 3, 4]);

    store.markEmbedSynced(hash, undefined, 3);   // the re-embed produced 3 fragments
    expect(cvSeqs()).toEqual([0, 1, 2]);
    expect(vecCount()).toBe(3);
  });
});
