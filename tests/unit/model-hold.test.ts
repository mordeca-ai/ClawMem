import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdReason, modelHeld } from "../../src/model-hold.ts";
import { Database } from "bun:sqlite";
import { LlamaCpp } from "../../src/llm.ts";
import { fakeEmbedVector } from "../helpers/fake-embed-server.ts";

/**
 * master-harness-6ih60.14: while the marker stands no clawmem process asks yoshiie. The real CLI
 * and the real MCP server against a listener that counts every connection, not only requests.
 */
setDefaultTimeout(0);

const ROOT = new URL("../..", import.meta.url).pathname;
const CLI = join(ROOT, "src/clawmem.ts");
const TEXT = "the deploy pipeline reads the manifest";
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "6ih6014-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** Embeddings, chat, rerank and /api/show behind a raw listener, so that a bare connect counts. */
function models() {
  let embeds = 0;
  const http = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.json().catch(() => ({})) as any;
      if (path === "/v1/embeddings") {
        embeds++;
        const texts: string[] = [body.input].flat();
        return Response.json({ model: "embeddinggemma", data: texts.map((t, index) => ({ index, embedding: fakeEmbedVector(t, 512) })) });
      }
      if (path === "/v1/rerank") return Response.json({ results: body.documents.map((_: string, index: number) => ({ index, relevance_score: 0.5 })) });
      if (path === "/v1/chat/completions" && JSON.stringify(body).includes("Extract named entities"))
        return Response.json({ choices: [{ message: { content: '[{"name":"Kubernetes","type":"tool"},{"name":"Forgejo","type":"service"}]' } }] });
      if (path === "/v1/chat/completions") return Response.json({ choices: [{ message: { content: "lex: deploy pipeline\nvec: deploy manifest" } }] });
      return Response.json({}, { status: 404 });
    },
  });
  let connections = 0;
  const front = Bun.listen<{ up?: any; wait: Uint8Array[] }>({
    port: 0, hostname: "127.0.0.1",
    socket: {
      open(s) {
        connections++;
        s.data = { wait: [] };
        Bun.connect({
          port: http.port!, hostname: "127.0.0.1",
          socket: {
            open(up) { s.data.up = up; for (const b of s.data.wait) up.write(b); },
            data(_, b) { s.write(b); },
            close() { s.end(); },
          },
        });
      },
      data(s, b) { if (s.data.up) s.data.up.write(b); else s.data.wait.push(new Uint8Array(b)); },
      close(s) { s.data?.up?.end(); },
    },
  });
  return { host: `127.0.0.1:${front.port}`, count: () => connections, embeds: () => embeds, stop: () => { front.stop(true); http.stop(true); } };
}

// Binds a free port and reports the asked one, because 7438 itself belongs to the live service.
const FREE_PORT = `const real = Bun.serve;
(Bun as any).serve = (o: any) => {
  const s: any = (real as any)({ ...o, port: 0 });
  console.log("REAL PORT " + s.port);
  return new Proxy(s, { get: (t, k) => k === "port" ? o.port : typeof t[k] === "function" ? t[k].bind(t) : t[k] });
};
`;

class Vault {
  dir = temp();
  slots = join(this.dir, "slots");
  marker = join(this.slots, "remote-off");
  constructor(readonly host: string) {
    mkdirSync(join(this.dir, "docs"));
    mkdirSync(this.slots);
    writeFileSync(join(this.dir, "port.ts"), FREE_PORT);
    writeFileSync(join(this.dir, "docs/a.md"), `# Deploy\n\n${TEXT}\n`);
    writeFileSync(join(this.dir, "config.yaml"), `collections:\n  testcol:\n    path: ${this.dir}/docs\n    pattern: "**/*.md"\n`);
  }
  hold(on: boolean) { if (on) writeFileSync(this.marker, "lent to the household"); else rmSync(this.marker, { force: true }); }
  env(more: Record<string, string> = {}) {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAWMEM_") && k !== "INDEX_PATH"));
    const url = `http://${this.host}`;
    return {
      ...clean, INDEX_PATH: join(this.dir, "index.sqlite"), CLAWMEM_CONFIG_DIR: this.dir, CLAWMEM_NO_LOCAL_MODELS: "true",
      CLAWMEM_EMBED_URL: url, CLAWMEM_LLM_URL: url, CLAWMEM_RERANK_URL: url, CLAWMEM_ENABLE_AMEM: "true",
      CLAWMEM_MODEL_HOLD_ALSO: this.host, YOSHIIE_HOLD_MARKER: this.marker, CLAWMEM_EMBED_PROBE_WAITS_MS: "1", ...more,
    };
  }
  async cli(args: string[], more: Record<string, string> = {}) {
    const p = Bun.spawn(["bun", CLI, ...args], { env: this.env(more), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  }
}

describe("the real CLI", () => {
  it("makes no connection while the marker stands, still finds words, and connects again without it", async () => {
    const m = models();
    try {
      const v = new Vault(m.host);
      v.hold(true);
      const update = await v.cli(["update"]);
      expect(update.code).toBe(0);
      const embed = await v.cli(["embed"]);
      for (const args of [["search", "deploy"], ["query", "deploy pipeline"]]) {
        const r = await v.cli(args);
        expect(r.out).toContain("a.md");
        if (args[0] === "query") expect(r.err.split("yoshiie is off limits").length - 1).toBe(1); // one line
      }
      await v.cli(["vsearch", "deploy"]);
      expect(embed.err + embed.out).toContain("off limits");
      expect(m.count()).toBe(0);

      v.hold(false); // the control: the same commands do reach the listener
      expect((await v.cli(["embed"])).code).toBe(0);
      const embedded = m.count();
      expect(embedded).toBeGreaterThan(0);
      expect((await v.cli(["query", "deploy pipeline"])).out).toContain("a.md");
      expect(m.count()).toBeGreaterThan(embedded);
    } finally { m.stop(); }
  });
});

describe("a document read while the marker stands", () => {
  it("keeps the entities it has and gets the missing ones afterwards", async () => {
    const m = models();
    try {
      const v = new Vault(m.host);
      const mentions = () => {
        const db = new Database(join(v.dir, "index.sqlite"), { readonly: true });
        try { return (db.query("SELECT count(*) n FROM entity_mentions").get() as { n: number }).n; } finally { db.close(); }
      };
      v.hold(true);
      expect((await v.cli(["update"])).code).toBe(0);
      expect(mentions()).toBe(0);
      expect(m.count()).toBe(0);
      v.hold(false);
      await v.cli(["reindex", "--enrich"]);
      expect(mentions()).toBe(2);
      writeFileSync(join(v.dir, "docs/a.md"), `# Deploy\n\n${TEXT} again\n`);
      v.hold(true);
      await v.cli(["reindex", "--enrich"]);
      expect(mentions()).toBe(2);
    } finally { m.stop(); }
  });
});

describe("each kind of request", () => {
  // A client of its own per kind: after one refusal it leaves the server alone for 60 s by itself.
  const kinds: Record<string, (l: LlamaCpp) => Promise<unknown>> = {
    embed: l => l.embed(TEXT),
    embedBatch: l => l.embedBatch([TEXT, "another text"]),
    generate: l => l.generate("say something"),
    judge: l => l.generateJudgeChat({ system: "s", user: "u", maxTokens: 5 } as any),
  };
  for (const [kind, ask] of Object.entries(kinds)) it(`${kind} is held, and goes out without the marker`, async () => {
    const m = models(), v = new Vault(m.host), saved = { ...process.env };
    Object.assign(process.env, { CLAWMEM_NO_LOCAL_MODELS: "true", CLAWMEM_MODEL_HOLD_ALSO: m.host, YOSHIIE_HOLD_MARKER: v.marker, CLAWMEM_EMBED_PROBE_WAITS_MS: "3600000" });
    const client = () => new LlamaCpp({ remoteEmbedUrl: `http://${m.host}`, remoteLlmUrl: `http://${m.host}` });
    try {
      v.hold(true);
      await ask(client());
      expect(await client().remoteEmbedAnswers()).toBe(false); // at once, not after the waits
      expect(m.count()).toBe(0);
      v.hold(false);
      await ask(client());
      expect(m.count()).toBeGreaterThan(0);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      m.stop();
    }
  });
});

describe("the MCP server", () => {
  it("follows the marker while it runs", async () => {
    const m = models();
    const v = new Vault(m.host);
    let p: ReturnType<typeof Bun.spawn> | undefined;
    try {
      v.hold(false);
      expect((await v.cli(["update"])).code).toBe(0);
      expect((await v.cli(["embed"])).code).toBe(0);
      v.hold(true);
      const before = m.count();
      p = Bun.spawn(["bun", CLI, "mcp"], { env: v.env(), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      const reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
      let buf = "", id = 0;
      const send = (o: object) => { (p!.stdin as any).write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n"); (p!.stdin as any).flush(); };
      const call = async (method: string, params: object): Promise<any> => {
        const my = ++id; send({ id: my, method, params });
        for (;;) {
          for (let nl; (nl = buf.indexOf("\n")) >= 0;) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            const msg = JSON.parse(line);
            if (msg.id === my) return msg;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("the MCP server ended");
          buf += new TextDecoder().decode(value);
        }
      };
      await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      send({ method: "notifications/initialized" });
      const text = (r: any) => JSON.stringify(r.result ?? r.error);
      expect(text(await call("tools/call", { name: "search", arguments: { query: "deploy" } }))).toContain("a.md");
      expect(text(await call("tools/call", { name: "query", arguments: { query: "deploy pipeline" } }))).toContain("a.md");
      await call("tools/call", { name: "vsearch", arguments: { query: "deploy pipeline" } });
      await call("tools/call", { name: "memory_retrieve", arguments: { query: "why did the deploy pipeline change" } });
      await call("tools/call", { name: "intent_search", arguments: { query: "deploy manifest" } });
      expect(m.count()).toBe(before);

      v.hold(false); // the same process, no restart
      await call("tools/call", { name: "query", arguments: { query: "manifest of the pipeline" } });
      expect(m.count()).toBeGreaterThan(before);
    } finally { p?.kill(); await p?.exited; m.stop(); }
  });
});

describe("clawmem serve", () => {
  /** Starts `serve` and asks it once. `exact` = systemd started this very process. */
  async function asked(port: number, exact: boolean, more: Record<string, string> = {}) {
    const m = models();
    const v = new Vault(m.host);
    let p: ReturnType<typeof Bun.spawn> | undefined;
    try {
      expect((await v.cli(["update"])).code).toBe(0);
      expect((await v.cli(["embed"])).code).toBe(0); // with vectors, so that the question is embedded
      v.hold(true);
      const before = m.count(), embedsBefore = m.embeds();
      // The shell keeps its pid through exec, as bin/clawmem does under systemd.
      const start = `${exact ? "export SYSTEMD_EXEC_PID=$$; " : ""}exec "$@"`;
      p = Bun.spawn(["bash", "-c", start, "_", "bun", "--preload", join(v.dir, "port.ts"), CLI, "serve", "--port", String(port)],
        { env: v.env({ SYSTEMD_EXEC_PID: "1", ...more }), stdout: "pipe", stderr: "ignore" });
      const reader = (p.stdout as ReadableStream<Uint8Array>).getReader();
      let out = "", real: string | undefined;
      while (!real) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`serve ended: ${out}`);
        out += new TextDecoder().decode(value);
        real = /REAL PORT (\d+)/.exec(out)?.[1];
      }
      const r = await fetch(`http://127.0.0.1:${real}/query`, { method: "POST", body: JSON.stringify({ query: "deploy pipeline" }), headers: { "content-type": "application/json" } });
      expect(await r.text()).toContain("a.md");
      return { connections: m.count() - before, embeds: m.embeds() - embedsBefore };
    } finally { p?.kill(); await p?.exited; m.stop(); }
  }
  // 6ih60.19: a worker embeds the question, with a deadline (as the live units have one) and without. It has its own
  // copy of model-hold.ts; before, it held the household too, and only the rerank request went out.
  const DEADLINE = { CLAWMEM_QUERY_VEC_DEADLINE_MS: "600000", CLAWMEM_QUERY_BUDGET_MS: "0" };
  for (const [how, more] of Object.entries({ "with default settings": {}, "with a deadline": DEADLINE })) {
    for (const port of [7438, 7440]) it(`lets the household's server ${port} ask, also for the embedded question, ${how}`, async () => {
      expect((await asked(port, true, more)).embeds).toBeGreaterThan(0);
    });
    it(`holds the recall server, and a household port that systemd did not start, ${how}`, async () => {
      expect(await asked(7439, true, more)).toEqual({ connections: 0, embeds: 0 });
      expect(await asked(7438, false, more)).toEqual({ connections: 0, embeds: 0 });
    });
  }
});

describe("the marker", () => {
  it("means free only when its folder is there and holds no such file", () => {
    const d = temp(), marker = join(d, "remote-off");
    expect(holdReason(marker)).toBeNull();
    writeFileSync(marker, "");
    expect(holdReason(marker)).toBe("remote-off");
    writeFileSync(marker, "BJ:\n lent  out ");
    expect(holdReason(marker)).toBe("remote-off: BJ: lent out");
    expect(holdReason(join(d, "gone", "remote-off"))).toContain("is missing");
    expect(holdReason("remote-off")).toContain("is missing");
    if (process.getuid?.() !== 0) {
      const shut = join(d, "shut");
      mkdirSync(shut); chmodSync(shut, 0o000);
      try { expect(holdReason(join(shut, "remote-off"))).toContain("cannot be read"); } finally { chmodSync(shut, 0o700); }
    }
  });

  it("holds every address that ends at yoshiie, and no other", () => {
    const d = temp(), before = process.env.YOSHIIE_HOLD_MARKER;
    writeFileSync(join(d, "remote-off"), "");
    process.env.YOSHIIE_HOLD_MARKER = join(d, "remote-off");
    try {
      for (const u of ["http://192.168.2.15:11434", "http://100.83.35.52:8090/v1/rerank", "http://yoshiie:11434", "http://YOSHIIE.lan/v1",
        "http://localhost:8091/v1/rerank", "http://yoshiie.:11434", "http://localhost.:8091", "http://0.0.0.0:8092", "http://127.0.0.1:8092", "http://[::1]:8093"]) expect([u, modelHeld(u) !== null]).toEqual([u, true]);
      for (const u of ["http://127.0.0.1:11435", "http://localhost:8088", "http://192.168.2.5:8091", "http://192.168.2.150:11434",
        "https://api.openai.com", "http://yoshiies.example", "not a url"]) expect([u, modelHeld(u)]).toEqual([u, null]);
    } finally { if (before === undefined) delete process.env.YOSHIIE_HOLD_MARKER; else process.env.YOSHIIE_HOLD_MARKER = before; }
  });

  it("is asked by every request to a model: no bare fetch is left in src", () => {
    const own = new Set(["model-hold.ts", "openclaw/tools.ts"]); // openclaw/tools.ts asks clawmem serve, no model
    const bare: string[] = [];
    for (const f of readdirSync(join(ROOT, "src"), { recursive: true }) as string[]) {
      if (!f.endsWith(".ts") || own.has(f)) continue;
      readFileSync(join(ROOT, "src", f), "utf-8").split("\n").forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "");
        if (/(?<![\w."'])fetch\s*\(|\?\?\s*fetch\b|=\s*fetch\b|globalThis\.fetch|Bun\.fetch/.test(code) && !/async fetch\(/.test(code)) bare.push(`${f}:${i + 1}`);
      });
    }
    expect(bare).toEqual([]);
  });
});

describe("a trial index", () => {
  it("never writes the live settings, and does write its own", async () => {
    const v = new Vault("127.0.0.1:9"), home = temp();
    const live = join(home, ".config/clawmem/index.yml");
    mkdirSync(join(home, ".config/clawmem"), { recursive: true });
    writeFileSync(live, "collections: {}\n");
    const add = ["collection", "add", join(v.dir, "docs"), "--name", "trial"];
    const env = { ...v.env(), HOME: home } as Record<string, string>;
    delete env.CLAWMEM_CONFIG_DIR;
    delete env.XDG_CACHE_HOME;
    const run = async (e: Record<string, string>) => {
      const p = Bun.spawn(["bun", CLI, ...add], { env: e, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { text: out + err, code };
    };
    const refused = await run(env);
    expect(refused.code).not.toBe(0);
    expect(refused.text).toContain("CLAWMEM_CONFIG_DIR");
    expect(readFileSync(live, "utf-8")).toBe("collections: {}\n");

    const own = temp();
    expect((await run({ ...env, CLAWMEM_CONFIG_DIR: own })).code).toBe(0);
    expect(existsSync(join(own, "index.yml"))).toBe(true);
    expect(readFileSync(live, "utf-8")).toBe("collections: {}\n");

    // An index moved by XDG_CACHE_HOME is a trial as well.
    const { INDEX_PATH: _, ...moved } = { ...env, XDG_CACHE_HOME: temp() } as Record<string, string>;
    expect((await run(moved as Record<string, string>)).code).not.toBe(0);
    expect(readFileSync(live, "utf-8")).toBe("collections: {}\n");

    // The live index named by its own path is no trial.
    expect((await run({ ...env, INDEX_PATH: join(home, ".cache/clawmem/index.sqlite") })).code).toBe(0);
    expect(readFileSync(live, "utf-8")).toContain("trial");
  });
});
