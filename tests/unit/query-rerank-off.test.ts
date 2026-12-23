import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

/**
 * master-harness-vn4rz.37 — `query --no-rerank` and `POST /query {"rerank": false}` answer in
 * fusion order and never call the reranker, through the real CLI and the real `clawmem serve`.
 * The fake reranker turns the order round, so an answer it touched is visible in the hits too.
 */
const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const ROOT = mkdtempSync(join(tmpdir(), "clawmem-rerank-off-"));
const DB = join(ROOT, "index.sqlite");
const DOCS = 12;
const QUERY = "orbital ferry schedule";

let rerankCalls = 0;
let fake: ReturnType<typeof Bun.serve>;
let serve: ReturnType<typeof Bun.spawn>;
let base = "";

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("CLAWMEM_") && key !== "INDEX_PATH") out[key] = value;
  }
  const url = `http://127.0.0.1:${fake.port}`;
  return {
    ...out,
    INDEX_PATH: DB,
    CLAWMEM_CONFIG_DIR: ROOT,
    CLAWMEM_EMBED_URL: url,
    CLAWMEM_RERANK_URL: url,
    CLAWMEM_NO_LOCAL_MODELS: "true",
    CLAWMEM_DISABLE_FTS_BYPASS: "true",
    CLAWMEM_QUERY_EXPAND: "off",
  };
}

beforeAll(async () => {
  mkdirSync(join(ROOT, "docs"));
  writeFileSync(join(ROOT, "config.yaml"), `collections:\n  testcol:\n    path: ${join(ROOT, "docs")}\n    pattern: "**/*.md"\n`);
  const store = createStore(DB);
  const now = new Date().toISOString();
  for (let i = 0; i < DOCS; i++) {
    const body = `# Ferry note ${i}\n\n${`${QUERY} `.repeat(DOCS - i)}\nnote ${i}\n`;
    const hash = hashContent(body + i);
    store.insertContent(hash, body, now);
    store.insertDocument("testcol", `note-${i}.md`, `Ferry note ${i}`, hash, now, now);
  }
  store.close();

  fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/rerank")) return new Response("no embedding here", { status: 500 });
      rerankCalls++;
      const { documents } = (await req.json()) as { documents: string[] };
      return Response.json({ results: documents.map((_, index) => ({ index, relevance_score: (index + 1) / documents.length })) });
    },
  });

  serve = Bun.spawn([process.execPath, "src/clawmem.ts", "serve", "--host", "127.0.0.1", "--port", "0"], {
    cwd: REPO_ROOT, env: env(), stdout: "pipe", stderr: "ignore",
  });
  let out = "";
  for await (const chunk of serve.stdout as ReadableStream<Uint8Array>) {
    out += new TextDecoder().decode(chunk);
    const port = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port) { base = `http://127.0.0.1:${port}`; break; }
  }
  expect(base, `serve ended without a port: ${out}`).not.toBe("");
});

afterAll(() => {
  serve?.kill();
  fake?.stop(true);
  rmSync(ROOT, { recursive: true, force: true });
});

/** One run on an empty rerank cache: the files it answered with and how often it asked the reranker. */
async function counted(run: () => Promise<Array<{ file: string }>>): Promise<{ files: string[]; calls: number }> {
  const store = createStore(DB);
  store.db.exec("DELETE FROM llm_cache");
  store.close();
  const before = rerankCalls;
  const hits = await run();
  return { files: hits.map(h => h.file), calls: rerankCalls - before };
}

async function post(extra: Record<string, unknown>): Promise<Array<{ file: string }>> {
  const res = await fetch(`${base}/query`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: QUERY, limit: 3, ...extra }),
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(Array.isArray(body), `not a healthy answer: ${JSON.stringify(body)}`).toBe(true);
  return body as Array<{ file: string }>;
}

async function cli(...flags: string[]): Promise<Array<{ file: string }>> {
  const proc = Bun.spawn([process.execPath, "src/clawmem.ts", "query", QUERY, "--json", "-n", "3", ...flags], {
    cwd: REPO_ROOT, env: env(), stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(code, `query failed: ${err}`).toBe(0);
  return JSON.parse(out);
}

describe.each([
  ["clawmem serve", () => post({}), () => post({ rerank: true }), () => post({ rerank: false })],
  ["command line", () => cli(), () => cli(), () => cli("--no-rerank")],
])("reranker off: %s", (_name, byDefault, on, off) => {
  test("the reranker is called unless the caller switches it off", async () => {
    const usual = await counted(byDefault);
    expect(usual.calls).toBeGreaterThan(0);
    expect(await counted(on)).toEqual(usual);

    const without = await counted(off);
    expect(without.calls).toBe(0);
    expect(without.files).toHaveLength(3);
    expect(without.files).not.toEqual(usual.files);
  });
});
