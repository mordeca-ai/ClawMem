import { describe, it, expect, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import { fakeEmbedVector } from "../helpers/fake-embed-server.ts";

/**
 * master-harness-vn4rz.165: an embedding server that cannot be reached is no attempt.
 * Three runs during an outage took 1501 documents out of vector search for good, and the
 * next run said "All documents already embedded". The real CLI against a real local server.
 */
setDefaultTimeout(0);

const CLI = new URL("../../src/clawmem.ts", import.meta.url).pathname;
const POISON = "POISONFRAGMENT";

type Row = { path: string; embed_state: string; embed_attempts: number };

class Vault {
  dir = mkdtempSync(join(tmpdir(), "vn4rz165-"));
  db = join(this.dir, "index.sqlite");
  hashes: Record<string, string> = {};
  batch = "2";

  constructor(...paths: string[]) {
    mkdirSync(join(this.dir, "docs"));
    writeFileSync(join(this.dir, "config.yaml"), `collections:\n  testcol:\n    path: ${this.dir}/docs\n    pattern: "**/*.md"\n`);
    this.store(s => {
      for (const path of paths) {
        const body = `the deploy pipeline reads the manifest of ${path}${path.startsWith("bad") ? " " + POISON : ""}`;
        const now = new Date().toISOString();
        this.hashes[path] = hashContent(body);
        s.insertContent(this.hashes[path]!, body, now);
        s.insertDocument("testcol", path, path, this.hashes[path]!, now, now);
      }
    });
  }

  store<T>(fn: (s: ReturnType<typeof createStore>) => T): T {
    const s = createStore(this.db);
    try { return fn(s); } finally { s.db.close(); }
  }

  rows(): Record<string, string> {
    const rows = this.store(s => s.db.prepare("SELECT path, embed_state, embed_attempts FROM documents ORDER BY path").all()) as Row[];
    return Object.fromEntries(rows.map(r => [r.path, `${r.embed_state} ${r.embed_attempts}`]));
  }

  async cli(url: string, args: string[]) {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAWMEM_") && k !== "INDEX_PATH"));
    const proc = Bun.spawn(["bun", CLI, ...args], {
      env: {
        ...clean, INDEX_PATH: this.db, CLAWMEM_CONFIG_DIR: this.dir, CLAWMEM_NO_LOCAL_MODELS: "true",
        CLAWMEM_EMBED_URL: url, CLAWMEM_EMBED_BATCH_SIZE: this.batch, CLAWMEM_EMBED_PROBE_WAITS_MS: "200,800",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, code };
  }

  embed(url: string, ...args: string[]) { return this.cli(url, ["embed", ...args]); }
}

/** `answer` may refuse a request (a Response) or let it be embedded (undefined). */
function server(answer: (texts: string[], batch: boolean) => Response | undefined = () => undefined) {
  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/v1/embeddings")) return new Response("not found", { status: 404 });
      const { input } = (await req.json()) as { input: string | string[] };
      const texts = Array.isArray(input) ? input : [input];
      return answer(texts, Array.isArray(input)) ?? Response.json({
        data: texts.map((t, index) => ({ index, embedding: fakeEmbedVector(t, 512) })), model: "fake-embed-a",
      });
    },
  });
  return { url: `http://127.0.0.1:${srv.port}`, port: srv.port!, stop: () => srv.stop(true) };
}

async function closedPort(): Promise<string> {
  const s = server();
  await s.stop();
  return s.url;
}

const GOOD = "synced 0";
const WAITS = "pending 0";

describe("no server at the start", () => {
  it("touches no document, however often it is tried, and the next good run embeds them", async () => {
    const v = new Vault("a.md", "b.md");
    const dead = await closedPort();
    for (let i = 0; i < 4; i++) {
      const r = await v.embed(dead);
      expect(r.err).toContain("no attempt was counted");
      expect(r.out).not.toContain("already embedded");
      expect(r.code).toBe(1);
    }
    expect(v.rows()).toEqual({ "a.md": WAITS, "b.md": WAITS });
    const s = server();
    const r = await v.embed(s.url);
    await s.stop();
    expect(r.code).toBe(0);
    expect(v.rows()).toEqual({ "a.md": GOOD, "b.md": GOOD });
  });

  it("a server that answers everything with 503 is no server either", async () => {
    const v = new Vault("a.md");
    const s = server(() => new Response("loading", { status: 503 }));
    const r = await v.embed(s.url, "--lenient");
    await s.stop();
    expect(r.code).toBe(1);
    expect(v.rows()).toEqual({ "a.md": WAITS });
  });
});

describe("the server goes away during the run", () => {
  it("keeps what was embedded, gives the attempt back and stops", async () => {
    const v = new Vault("a.md", "b.md", "c.md", "d.md", "e.md", "f.md");
    v.store(s => s.db.exec("UPDATE documents SET embed_attempts = 2, embed_state = 'failed'"));
    let batches = 0;
    let gone = false;
    const s = server((_, batch) => {
      if (batch && ++batches === 2) gone = true;
      return gone ? new Response("gone", { status: 502 }) : undefined;
    });
    const r = await v.embed(s.url, "--lenient");
    await s.stop();
    expect(r.err).toContain("4 document(s) stay on the list");
    expect(r.code).toBe(1);
    // Two of the four had been begun and got the attempt back, two were never sent.
    expect(Object.values(v.rows()).sort()).toEqual(["failed 2", "failed 2", "pending 2", "pending 2", GOOD, GOOD]);
    expect(batches).toBe(2);
  });

  it("also while a refused batch goes again one by one", async () => {
    const v = new Vault("a.md", "b.md");
    let singles = 0;
    let gone = false;
    const s = server((texts, batch) => {
      if (texts.length > 1) return new Response("too long", { status: 400 });
      if (batch && ++singles === 2) gone = true;
      return gone ? new Response("gone", { status: 502 }) : undefined;
    });
    const r = await v.embed(s.url);
    await s.stop();
    expect(r.err).toContain("Embed stopped");
    expect(singles).toBe(2);
    expect(v.rows()).toEqual({ "a.md": WAITS, "b.md": WAITS });
  });
});

describe("the server is there and one text is bad", () => {
  const names = ["a.md", "bad.md", "c.md", "d.md"];
  const want = { "a.md": GOOD, "bad.md": "failed 1", "c.md": GOOD, "d.md": GOOD };

  it("a batch refused as a whole fails only the bad one", async () => {
    const v = new Vault(...names);
    const s = server(texts => texts.some(t => t.includes(POISON)) ? new Response("input too long", { status: 400 }) : undefined);
    const r = await v.embed(s.url);
    await s.stop();
    expect(v.rows()).toEqual(want);
    expect(r.err).toContain("1 failed fragment(s)");
    expect(r.code).toBe(1);
  });

  it("a connection cut on the bad one is its own attempt, and the cooldown fails no other", async () => {
    const v = new Vault(...names);
    const s = server();
    // A TCP front that cuts the connection when the bad text comes in and passes on everything else.
    type Link = { up?: import("bun").Socket<undefined>; early: Uint8Array[] };
    const front = Bun.listen<Link>({
      hostname: "127.0.0.1", port: 0,
      socket: {
        async open(down) {
          down.data = { early: [] };
          const up = await Bun.connect({
            hostname: "127.0.0.1", port: s.port,
            socket: { data: (_, d) => { down.write(d); }, close: () => { down.end(); } },
          });
          for (const d of down.data.early.splice(0)) up.write(d);
          down.data.up = up;
        },
        data(down, d) {
          if (d.toString().includes(POISON)) { down.terminate(); return; }
          if (down.data.up) down.data.up.write(d); else down.data.early.push(new Uint8Array(d));
        },
        close(down) { down.data.up?.end(); },
      },
    });
    const r = await v.embed(`http://127.0.0.1:${front.port}`);
    front.stop(true);
    await s.stop();
    expect(r.err).toContain("cooldown");
    expect(v.rows()).toEqual(want);
  });

  it("a text that brings the server down for a moment is found, charged, and holds nobody up", async () => {
    const v = new Vault(...names);
    let downUntil = 0;
    const s = server(texts => {
      if (texts.some(t => t.includes(POISON))) downUntil = Date.now() + 500;
      return Date.now() < downUntil ? new Response("restarting", { status: 503 }) : undefined;
    });
    const r = await v.embed(s.url);
    await s.stop();
    expect(v.rows()).toEqual(want);
    expect(r.err).not.toContain("Embed stopped");
  });

  it("one passing refusal costs a text nothing, also when it is alone in its batch", async () => {
    const v = new Vault("a.md", "b.md", "c.md");
    let last = 0;
    const s = server((texts, batch) => batch && texts.length === 1 && ++last === 1 ? new Response("busy", { status: 502 }) : undefined);
    const r = await v.embed(s.url);
    await s.stop();
    expect(last).toBe(2);
    expect(r.code).toBe(0);
    expect(Object.values(v.rows())).toEqual([GOOD, GOOD, GOOD]);
  });

  for (const count of [1, 2, 4]) {
    it(`a server that takes short probes and refuses documents is at fault, ${count} on the list`, async () => {
      const v = new Vault(...["a.md", "b.md", "c.md", "d.md"].slice(0, count));
      v.batch = "50";
      let asked = 0;
      const s = server((_, batch) => { if (batch) asked++; return batch ? new Response("model broken", { status: 500 }) : undefined; });
      for (let i = 0; i < 3; i++) {
        const r = await v.embed(s.url);
        expect(r.err).toContain(`answers, but refuses every text. ${count} document(s) stay on the list`);
        expect(r.code).toBe(1);
      }
      await s.stop();
      expect(Object.values(v.rows())).toEqual(Array(count).fill(WAITS));
      expect(asked).toBe(3 * (1 + Math.min(count, 3) + 1)); // the batch, at most three single ones, the good text
    });
  }

  it("bad texts that are alone on the list are given up all the same", async () => {
    const v = new Vault("bad1.md", "bad2.md", "bad3.md", "bad4.md");
    v.batch = "50";
    const s = server(texts => texts.some(t => t.includes(POISON)) ? new Response("no", { status: 400 }) : undefined);
    for (let i = 0; i < 3; i++) await v.embed(s.url);
    const r = await v.embed(s.url);
    await s.stop();
    expect(Object.values(v.rows())).toEqual(Array(4).fill("failed 3"));
    expect(r.out).toContain("4 document(s) given up");
  });
});

describe("a run that is killed", () => {
  it("has settled the documents of the batches before", async () => {
    const v = new Vault("a.md", "b.md", "c.md", "d.md", "e.md", "f.md");
    let batches = 0;
    let before: Record<string, string> = {};
    const s = server((_, batch) => {
      if (batch && ++batches === 2) before = v.rows(); // what a kill would leave behind now
      return undefined;
    });
    await v.embed(s.url);
    await s.stop();
    expect(Object.values(before).sort()).toEqual([WAITS, WAITS, "pending 1", "pending 1", GOOD, GOOD]);
  });
});

describe("a document given up", () => {
  it("is named by every later run and by status, and --requeue-hashes brings it back", async () => {
    const v = new Vault("a.md", "bad.md");
    const s = server(texts => texts.some(t => t.includes(POISON)) ? new Response("no", { status: 400 }) : undefined);
    for (let i = 0; i < 3; i++) await v.embed(s.url);
    expect(v.rows()["bad.md"]).toBe("failed 3");
    const later = await v.embed(s.url);
    await s.stop();
    expect(later.out).toContain("1 document(s) given up");
    expect(later.out).not.toContain("already embedded");
    expect((await v.cli(s.url, ["status"])).out).toMatch(/Given up:\s+1\b/);

    const list = join(v.dir, "hashes");
    writeFileSync(list, v.hashes["bad.md"] + "\n");
    const healthy = server();
    const back = await v.embed(healthy.url, "--requeue-hashes", list);
    expect(back.code).toBe(0);
    expect(v.rows()["bad.md"]).toBe(GOOD);
    const idle = await v.embed(healthy.url);
    await healthy.stop();
    expect(idle.out).toContain("All documents already embedded");
    expect(idle.out).not.toContain("given up");
  });
});
