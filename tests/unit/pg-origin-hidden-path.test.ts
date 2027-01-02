/**
 * The Postgres origin pass reads transcripts, private ones among them. Its warning about a broken
 * header names neither the file nor a word of the header when the collection can hold private
 * sessions (master-harness-4k2sd.2). No database needed: this is the reading half.
 */

import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { surveyOriginFiles } from "../../src/pg/origin.ts";

const root = mkdtempSync(join(tmpdir(), "clawmem-origin-hidden-"));
const FILE = "plantedpath-a.md";
writeFileSync(join(root, FILE), "---\ntitle: !zorblatt x\n---\n\nplain\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function warnings(hidePath: boolean): Promise<string> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await surveyOriginFiles(root, [FILE], { classified: false, hidePath, onProgress() {} });
    return warn.mock.calls.flat().join("\n");
  } finally {
    warn.mockRestore();
  }
}

test("a broken header of a possibly private file gives only its place", async () => {
  const text = await warnings(true);
  expect(text).toContain('path=(path not shown) error="at line 2, column');
  expect(text).not.toContain("plantedpath");
  expect(text).not.toContain("zorblatt");
});

test("control: any other collection still gets the file and the reason", async () => {
  const text = await warnings(false);
  expect(text).toContain(`path=${FILE}`);
  expect(text).toContain("zorblatt");
});
