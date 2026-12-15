import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import {
  QUERY_RERANK_CAP_DEFAULT,
  queryRerankCap,
} from "../../src/search-utils.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

/**
 * master-harness-uvnhf.46.5 — CLAWMEM_QUERY_RERANK_CAP sets how many fused candidates a `query`
 * sends to the reranker. Covered here:
 *   1. env parsing, and the floor at `limit`
 *   2. CLI wiring: the rerank endpoint receives exactly that many documents, they are the first
 *      ones of the default run's pool, and the answer is as long as asked for
 */

const KNOB = "CLAWMEM_QUERY_RERANK_CAP";
const CLI = new URL("../../src/clawmem.ts", import.meta.url).pathname;
const DOCS = 40;

function withKnob<T>(value: string | undefined, fn: () => T): T {
  const saved = process.env[KNOB];
  if (value === undefined) delete process.env[KNOB];
  else process.env[KNOB] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[KNOB];
    else process.env[KNOB] = saved;
  }
}

describe("queryRerankCap — env parsing", () => {
  it("keeps the default when unset, empty, zero, negative, fractional or non-numeric", () => {
    for (const v of [undefined, "", "  ", "0", "-1", "1.5", "ten", "10x"]) {
      expect(withKnob(v, () => queryRerankCap(3))).toBe(
        QUERY_RERANK_CAP_DEFAULT,
      );
    }
  });

  it("takes a positive integer, above or below the default", () => {
    expect(withKnob("10", () => queryRerankCap(3))).toBe(10);
    expect(withKnob(" 12 ", () => queryRerankCap(3))).toBe(12);
    expect(withKnob("50", () => queryRerankCap(3))).toBe(50);
  });

  it("never goes below the limit, with or without the knob", () => {
    expect(withKnob("10", () => queryRerankCap(25))).toBe(25);
    expect(withKnob(undefined, () => queryRerankCap(45))).toBe(45);
  });
});

describe("CLI query — the cap reaches the reranker (subprocess)", () => {
  it("sends the top n fused candidates and returns as many hits as asked for", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawmem-rerank-cap-"));
    const docs = join(dir, "docs");
    mkdirSync(docs);
    writeFileSync(
      join(dir, "config.yaml"),
      `collections:\n  testcol:\n    path: ${docs}\n    pattern: "**/*.md"\n`,
    );
    const db = join(dir, "index.sqlite");
    const store = createStore(db);
    try {
      const now = new Date().toISOString();
      for (let i = 0; i < DOCS; i++) {
        // More repeats of the query terms for a lower i, so the keyword order is fixed.
        const body = `# Ferry note ${i}\n\n${"orbital ferry schedule ".repeat(DOCS - i)}\nnote ${i}\n`;
        const hash = hashContent(body + i);
        store.insertContent(hash, body, now);
        store.insertDocument(
          "testcol",
          `note-${i}.md`,
          `Ferry note ${i}`,
          hash,
          now,
          now,
        );
      }
    } finally {
      store.db.close();
    }

    const reranked: string[][] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (!new URL(req.url).pathname.endsWith("/rerank")) {
          return new Response("no embedding here", { status: 500 });
        }
        const { documents } = (await req.json()) as { documents: string[] };
        reranked.push(documents);
        return Response.json({
          results: documents.map((_, index) => ({
            index,
            relevance_score: 1 - index / 100,
          })),
        });
      },
    });

    /** One `query` run: the documents the reranker got, and the number of hits returned. */
    async function run(
      limit: number,
      cap?: string,
    ): Promise<{ sent: string[]; hits: number }> {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (
          value !== undefined &&
          !key.startsWith("CLAWMEM_") &&
          key !== "INDEX_PATH"
        )
          env[key] = value;
      }
      const url = `http://127.0.0.1:${server.port}`;
      Object.assign(env, {
        INDEX_PATH: db,
        CLAWMEM_CONFIG_DIR: dir,
        CLAWMEM_EMBED_URL: url,
        CLAWMEM_RERANK_URL: url,
        CLAWMEM_NO_LOCAL_MODELS: "true",
        CLAWMEM_DISABLE_FTS_BYPASS: "true",
        CLAWMEM_QUERY_EXPAND: "off",
      });
      if (cap !== undefined) env[KNOB] = cap;
      // Rerank scores are cached per document: a fresh cache makes every run send its whole set.
      const fresh = createStore(db);
      fresh.db.exec("DELETE FROM llm_cache");
      fresh.db.close();
      const start = reranked.length;
      const proc = Bun.spawn(
        [
          process.execPath,
          CLI,
          "query",
          "orbital ferry schedule",
          "--json",
          "-n",
          String(limit),
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, `query failed: ${stderr}`).toBe(0);
      return {
        sent: reranked.slice(start).flat(),
        hits: JSON.parse(stdout).length,
      };
    }

    try {
      const byDefault = await run(3);
      expect(byDefault.sent).toHaveLength(QUERY_RERANK_CAP_DEFAULT);
      expect(byDefault.hits).toBe(3);

      const capped = await run(3, "10");
      expect(capped.sent).toEqual(byDefault.sent.slice(0, 10));
      expect(capped.hits).toBe(3);

      const belowLimit = await run(20, "10");
      expect(belowLimit.sent).toHaveLength(20);
      expect(belowLimit.hits).toBe(20);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
