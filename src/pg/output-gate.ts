/**
 * The one place every output of the Postgres commands passes through (master-harness-4k2sd.10).
 *
 * While a command works on a collection that can hold private sessions, nothing it prints may name
 * a file or a session, or quote a word of a file's header. The commands print from many places
 * (progress, warnings, summaries, errors, the model client), so the rule sits in front of the
 * console and not at each line: a print added tomorrow is covered as well.
 *
 * It looks at the SHAPE of a name, not at a list of files: a file that is gone, a base name and an
 * absolute path are caught too. Every number stays. What has no shape, a word out of a header, is
 * held back where it is printed, with `headerText` and `headerCounts`.
 *
 * To find a broken file on purpose: CLAWMEM_OPEN_COLLECTIONS=<collection> before the command.
 * `origin-classify`, `search` and `retrieve` answer with names; that is their purpose.
 */

import { format } from "node:util";
import { OPEN_COLLECTIONS_ENV } from "../closed-collections.ts";
import { isContentClassified } from "./classify.ts";

export const NAME_NOT_SHOWN = "(name not shown)";
const HEADER_NOT_SHOWN = "(header text not shown)";

/** Names and header text of this collection stay out of the output of this process. */
export function hidesNames(
  collection: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const open = (env[OPEN_COLLECTIONS_ENV] ?? "").split(",").map((s) => s.trim());
  return isContentClassified(collection) && !open.includes(collection);
}

let hiding = false;

/**
 * Runs `fn` with the gate set for `collection`. When `fn` throws, the gate stays as it is: the
 * error is printed further up and can name the same files.
 */
export async function workingOn<T>(collection: string, fn: () => Promise<T> | T): Promise<T> {
  const before = hiding;
  hiding = hidesNames(collection);
  const result = await fn();
  hiding = before;
  return result;
}

const NOT_IN_A_NAME = "\\s\"'`(),;:=<>\\[\\]{}|";
/** A file of a kind that transcripts are kept in, with whatever folder stands before it. */
const FILE = new RegExp(`[^${NOT_IN_A_NAME}]*[.](?:md|markdown|jsonl)(?![A-Za-z0-9])`, "gi");
/** A chunk without its ending, or a bare session id, again with its folder. */
const CHUNK = new RegExp(`[^${NOT_IN_A_NAME}]*__c\\d+(?![A-Za-z0-9])`, "gi");
const SESSION = new RegExp(
  `[^${NOT_IN_A_NAME}]*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[^${NOT_IN_A_NAME}]*`, "gi");
/** What a server sent back with an error can repeat the text it was given. */
const ANSWER = /(\bHTTP \d{3}|\bJSON Parse error): [\s\S]*/;

export function withoutNames(text: string): string {
  return text
    .replace(ANSWER, "$1 (answer not shown)")
    .replace(FILE, NAME_NOT_SHOWN)
    .replace(CHUNK, NAME_NOT_SHOWN)
    .replace(SESSION, NAME_NOT_SHOWN);
}

/** A value that was read from a file's header, for a line of output. */
export function headerText(value: string): string {
  return hiding ? HEADER_NOT_SHOWN : value;
}

/** Counts by a value from the header: `a=3, b=1`, or only how many while names are hidden. */
export function headerCounts(counts: Record<string, number>): string {
  const all = Object.entries(counts);
  if (!hiding) return all.map(([k, v]) => `${k}=${v}`).join(", ");
  return `${all.length} value(s) in ${all.reduce((n, [, v]) => n + v, 0)} document(s) ${HEADER_NOT_SHOWN}`;
}

/**
 * The message of an error. The database quotes the value it refused, so then only its code; its
 * errors are the ones with a severity (a file error has a code as well, and keeps its text).
 */
export function errorText(e: unknown): string {
  const { code, severity } = (e ?? {}) as { code?: unknown; severity?: unknown };
  if (hiding && severity !== undefined) return `database error ${String(code)} (text not shown)`;
  return e instanceof Error ? e.message : String(e);
}

/**
 * Puts the gate in front of the console and of both output streams of this process. A crash that
 * nobody catches is printed here too: bun would print it itself, past the gate.
 */
export function installOutputGate(): void {
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    const print = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      if (!hiding) return print(...args);
      const text = withoutNames(format(...args));
      // A list of names has nothing left to say; the line above it gives the count.
      if (text.trim() !== NAME_NOT_SHOWN) print("%s", text);
    };
  }
  const { log } = console;
  for (const name of ["table", "dir", "dirxml", "trace", "group", "groupCollapsed"] as const) {
    const print = console[name].bind(console);
    console[name] = (...args: unknown[]) => (hiding ? log(...args) : print(...args));
  }
  const assert = console.assert.bind(console);
  console.assert = (ok?: boolean, ...args: unknown[]) => {
    if (!hiding) assert(ok, ...args);
    else if (!ok) console.error("Assertion failed", ...args);
  };
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (e: unknown) => {
      console.error(!hiding && e instanceof Error ? e.stack : errorText(e));
      process.exit(1);
    });
  }
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (!hiding) return write(chunk, ...rest);
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf-8");
      return write(withoutNames(text), ...rest);
    }) as typeof stream.write;
  }
}
