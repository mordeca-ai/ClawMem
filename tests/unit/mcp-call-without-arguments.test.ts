/**
 * An MCP call that leaves `arguments` out counts as an empty call (master-harness-xbgy1.212).
 *
 * Up to SDK 1.26 such a call failed the input check. Since 1.32 it reaches the handler of every tool
 * without a required field, so the defaults of the tools that change the vault are all that stands
 * between a careless call and an archived document. The policy below says dry_run: false on purpose:
 * only the tool's own default may hold the sweep back.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { clearConfigCache } from "../../src/config.ts";
import { hashContent } from "../../src/indexer.ts";
import { buildMcpServer } from "../../src/mcp.ts";
import { createStore, type Store } from "../../src/store.ts";

// ADR-0213: liveness is the lander's freeze watchdog, not a per-test wall-clock bound.
setDefaultTimeout(0);

const ENV = ["INDEX_PATH", "CLAWMEM_CONFIG_DIR", "CLAWMEM_VAULTS"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const root = mkdtempSync(join(tmpdir(), "clawmem-no-arguments-"));

let store: Store;
let client: Client;
let closeAllStores: () => void;

const activeDocs = (): number =>
  (store.db.prepare("SELECT count(*) AS n FROM documents WHERE active = 1").get() as { n: number }).n;
const textOf = (result: unknown): string =>
  (result as { content: { text: string }[] }).content.map((c) => c.text).join("\n");

beforeAll(async () => {
  process.env.INDEX_PATH = join(root, "index.sqlite");
  process.env.CLAWMEM_CONFIG_DIR = root;
  delete process.env.CLAWMEM_VAULTS;
  writeFileSync(
    join(root, "index.yml"),
    ["collections: {}", "lifecycle:", "  archive_after_days: 30", "  type_overrides: {}", "  dry_run: false", ""].join("\n"),
  );
  clearConfigCache();

  store = createStore(process.env.INDEX_PATH);
  const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
  const hash = hashContent("a note nobody has opened for a year");
  store.insertContent(hash, "a note nobody has opened for a year", old);
  store.insertDocument("user", "stale.md", "Stale", hash, old, old);

  const built = buildMcpServer();
  closeAllStores = built.closeAllStores;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "no-arguments", version: "0.0.0" });
  await Promise.all([client.connect(clientSide), built.server.connect(serverSide)]);
});

afterAll(() => {
  closeAllStores?.();
  store?.close();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  clearConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe("an MCP call without arguments", () => {
  it("is still refused by a tool with a required field", async () => {
    const result = await client.callTool({ name: "search" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Invalid arguments for tool search");
  });

  it("only previews lifecycle_sweep and archives nothing", async () => {
    const result = await client.callTool({ name: "lifecycle_sweep" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("Would archive 1 document(s)");
    expect(textOf(result)).toContain("user/stale.md");
    expect(activeDocs()).toBe(1);
  });

  it("control: the same document is archived when dry_run is false", async () => {
    const result = await client.callTool({ name: "lifecycle_sweep", arguments: { dry_run: false } });
    expect(textOf(result)).toContain("archived 1 document(s)");
    expect(activeDocs()).toBe(0);
  });
});
