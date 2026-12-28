/**
 * One gate stands in front of every output of the Postgres commands (master-harness-4k2sd.10).
 * The end-to-end half, every command as a process of its own, is in
 * tests/integration/pg-origin-delta.test.ts. This half needs no database.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  errorText, headerCounts, headerText, hidesNames, NAME_NOT_SHOWN, withoutNames, workingOn,
} from "../../src/pg/output-gate.ts";
import { OriginWriteReadBackError } from "../../src/pg/origin.ts";

const UUID = "0a1b2c3d-0000-4000-8000-0123456789ab";
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.CLAWMEM_OPEN_COLLECTIONS;
  delete process.env.CLAWMEM_OPEN_COLLECTIONS;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWMEM_OPEN_COLLECTIONS;
  else process.env.CLAWMEM_OPEN_COLLECTIONS = saved;
});

describe("a name goes, whatever stands around it", () => {
  test.each([
    [`    2026-09/${UUID}__c001.md`, `    ${NAME_NOT_SHOWN}`],
    [`/home/x/collection/2026-09/${UUID}__c001.md: gone`, `${NAME_NOT_SHOWN}: gone`],
    [`path "2026-09/plantedpath__c1.md": columns [title]`, `path "${NAME_NOT_SHOWN}": columns [title]`],
    [`{"path":"a/plantedpath__c1.md","n":3}`, `{"path":"${NAME_NOT_SHOWN}","n":3}`],
    [`session ${UUID} kept`, `session ${NAME_NOT_SHOWN} kept`],
    [`chunk plantedpath__c12 left`, `chunk ${NAME_NOT_SHOWN} left`],
    [`restore a/plantedpath__c1.md, b/plantedpath__c2.md, ...`, `restore ${NAME_NOT_SHOWN}, ${NAME_NOT_SHOWN}, ...`],
    [`from /x/plantedpath.JSONL)`, `from ${NAME_NOT_SHOWN})`],
    ["Remote batch embed HTTP 500: could not embed 'plantedpath\nand more'", "Remote batch embed HTTP 500 (answer not shown)"],
    ['Remote batch embed error: SyntaxError: JSON Parse error: Unexpected identifier "planted"',
      "Remote batch embed error: SyntaxError: JSON Parse error (answer not shown)"],
  ])("%s", (line, shown) => expect(withoutNames(line)).toBe(shown));

  test("the read-back error, as it is thrown", () => {
    const text = withoutNames(new OriginWriteReadBackError("monchujo", "a/plantedpath__c1.md", ["title"]).message);
    expect(text).not.toContain("plantedpath");
    expect(text).toContain("columns [title]");
  });
});

test("the lines tools/clawmem-pg-reindex reads pass unchanged", () => {
  for (const line of [
    "monchujo: 12 records written of 77149 seen, 0 hashes already embedded (not re-embedded), 3 fragments embedded, 0 embed failures, 12.3s",
    "  0 left for the next run (not readable, or changed while this one ran)",
    "  0 copies of private sessions left in the open database",
    "    origin_documents_2026_09            12",
    "origin-load: part 3 of 0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9 was not embedded",
  ]) expect(withoutNames(line)).toBe(line);
});

describe("when the gate is set", () => {
  test("only for a collection that can hold private sessions, and not when it is opened", () => {
    expect(hidesNames("monchujo", {})).toBe(true);
    expect(hidesNames("memory-topics", {})).toBe(false);
    expect(hidesNames("monchujo", { CLAWMEM_OPEN_COLLECTIONS: "docs, monchujo" })).toBe(false);
    expect(hidesNames("monchujo", { CLAWMEM_OPEN_COLLECTIONS: "docs" })).toBe(true);
  });

  test("header text and database errors give a count or a code", async () => {
    const refused = Object.assign(new Error('invalid input syntax: "zorblatt"'), { code: "22007", severity: "ERROR" });
    await workingOn("monchujo", () => {
      expect(headerText("zorblatt")).not.toContain("zorblatt");
      expect(headerCounts({ zorblatt: 2, wumple: 3 })).toBe("2 value(s) in 5 document(s) (header text not shown)");
      expect(errorText(refused)).toBe("database error 22007 (text not shown)");
    });
    await workingOn("monchujo", () =>
      expect(errorText(Object.assign(new Error("EPERM: not permitted"), { code: "EPERM" }))).toBe("EPERM: not permitted"));
    expect(headerText("zorblatt")).toBe("zorblatt");
    expect(headerCounts({ zorblatt: 2, wumple: 3 })).toBe("zorblatt=2, wumple=3");
    expect(errorText(refused)).toContain("zorblatt");
  });
});

/** What a process prints that installs the gate, by every way out it has. */
function printed(collection: string, env: Record<string, string> = {}, last = 'throw new Error("thrown " + name);'): string {
  const code = `
    const g = await import(${JSON.stringify(join(import.meta.dir, "../../src/pg/output-gate.ts"))});
    g.installOutputGate();
    const name = "2026-09/plantedpath__c1.md";
    async function run() {
      await g.workingOn(${JSON.stringify(collection)}, async () => {
        for (const k of ["log", "info", "warn", "error", "debug"]) console[k]("by " + k, name);
        console.log({ path: name });
        console.table([{ table: name }]);
        console.dir({ dir: name });
        console.group("by group", name);
        console.groupEnd();
        console.assert(false, "by assert", name);
        process.stdout.write("by stdout " + name + "\\n");
        process.stderr.write(new TextEncoder().encode("by stderr " + name + "\\n"));
        await Promise.resolve();
        ${last}
      });
    }
    await run().catch(e => console.error(g.errorText(e)));`;
  const p = Bun.spawnSync([process.execPath, "-e", code], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env } });
  return p.stdout.toString() + p.stderr.toString();
}
const WAYS = ["by log", "by info", "by warn", "by error", "by debug", "by stdout", "by stderr", "thrown", "path:",
  "table:", "dir:", "by group", "by assert"];

test("every way out of the process passes the gate, the error after a failure too", () => {
  const text = printed("monchujo");
  for (const way of WAYS) expect(text).toContain(way);
  expect(text).not.toContain("plantedpath");
});

test.each([
  ["a throw in a timer", 'setTimeout(() => { throw new Error("late " + name); }, 1); await new Promise(r => setTimeout(r, 200));'],
  ["a rejection nobody waits for", 'Promise.reject(new Error("late " + name)); await new Promise(r => setTimeout(r, 200));'],
])("a crash passes the gate as well: %s", (_what, last) => {
  const text = printed("monchujo", {}, last);
  expect(text).toContain("late");
  expect(text).not.toContain("plantedpath");
  expect(printed("docs", {}, last)).toContain("late 2026-09/plantedpath__c1.md");
  // Another collection keeps all that bun prints of an error, its cause among it.
  expect(printed("docs", {}, last.replace("+ name)", '+ name, { cause: new Error("root cause") })'))).toContain("root cause");
});

test("control: another collection, or an opened one, keeps every name", () => {
  for (const text of [printed("docs"), printed("monchujo", { CLAWMEM_OPEN_COLLECTIONS: "monchujo" })])
    expect(text.split("plantedpath").length - 1).toBeGreaterThanOrEqual(WAYS.length);
});
