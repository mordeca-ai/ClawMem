/**
 * Closed collections: the one policy every way in uses (master-harness-4k2sd.2).
 *
 * A collection is closed by a row in the index itself (`vault_flags`, one row per collection), so
 * every program that opens the index sees it, whatever config it runs with. A process opens one for
 * itself with CLAWMEM_OPEN_COLLECTIONS. ClawMem knows only closed and open; who may read what stays
 * with the caller that sets the variable.
 *
 * There are two answers while a collection is closed. A way in that runs through the shared search
 * functions leaves its documents out. A way in that prints stored text, titles or paths by another
 * route refuses. Naming a closed collection is always refused, as a whole. The marker is read on
 * every search and never cached, so closing needs no restart; if it cannot be read, the answer is a
 * refusal. With nothing closed, every caller takes the path it took before.
 */
import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { isMainThread } from "node:worker_threads";
import { getCollection, listCollections } from "./collections.ts";
import { ClawMemError } from "./errors.ts";

export const OPEN_COLLECTIONS_ENV = "CLAWMEM_OPEN_COLLECTIONS";
/** Exit code of a refused command. 1 stays "failed", 2 "no results". */
export const EXIT_CLOSED = 3;
/** Status of a refused HTTP request. */
export const HTTP_CLOSED = 403;

const FLAG_PREFIX = "closed_collection:";

/** Collections that have a reader with a gate of its own, for the refusal to name. */
const READERS: Record<string, string> = { monchujo: "monchujo search" };

export class ClosedCollectionError extends ClawMemError {
  readonly exitCode = EXIT_CLOSED;
  readonly status = HTTP_CLOSED;
  constructor(message: string, cause?: Error) {
    super("COLLECTION_CLOSED", message, undefined, cause);
    this.name = "ClosedCollectionError";
  }
}

// =============================================================================
// The marker
// =============================================================================

/** Names are compared without case, as `-c` resolves them: another spelling is the same collection. */
const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export const includesName = (names: readonly string[], name: string): boolean =>
  names.some((n) => sameName(n, name));

type Mark = { name: string; folder: string | null };

/**
 * The rows of the marker. The value is the collection's folder when it was closed, or '1'. An index
 * without the table is from before it: nothing was ever marked there. Any other failed read refuses.
 */
function marks(db: Database): Mark[] {
  try {
    const rows = db
      .prepare(`SELECT flag, value FROM vault_flags WHERE substr(flag, 1, ?) = ? ORDER BY flag`)
      .all(FLAG_PREFIX.length, FLAG_PREFIX) as { flag: string; value: string }[];
    return rows.map(({ flag, value }) => ({
      name: flag.slice(FLAG_PREFIX.length),
      folder: isAbsolute(value) ? value : null,
    }));
  } catch (e) {
    if (!hasMarkerTable(db)) return [];
    throw unreadable(e);
  }
}

function hasMarkerTable(db: Database): boolean {
  try {
    return db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'vault_flags'`).get() !== null;
  } catch (e) {
    throw unreadable(e);
  }
}

const unreadable = (e: unknown): ClosedCollectionError =>
  new ClosedCollectionError(
    `Refused: this index does not say which collections are closed (${e instanceof Error ? e.message : String(e)})`,
    e instanceof Error ? e : undefined,
  );

/**
 * Every collection marked closed, whatever this process may open. Text that is stored for everybody
 * (the profile, CLAUDE.md files) leaves out all of these.
 */
export function markedCollections(db: Database): string[] {
  return marks(db).map((m) => m.name);
}

/** Mark `name` closed and note its folder, when known. False when it already was. */
export function markClosed(db: Database, name: string, folder?: string | null): boolean {
  const mark = marks(db).find((m) => sameName(m.name, name));
  const now = new Date().toISOString();
  if (!mark) {
    db.prepare(`INSERT OR IGNORE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`).run(
      FLAG_PREFIX + name,
      folder ? realFolder(folder) : "1",
      now,
    );
    return true;
  }
  if (folder) {
    db.prepare(`UPDATE vault_flags SET value = ?, updated_at = ? WHERE flag = ?`).run(
      realFolder(folder),
      now,
      FLAG_PREFIX + mark.name,
    );
  }
  return false;
}

/** Take the marker away. False when there was none. */
export function markOpen(db: Database, name: string): boolean {
  return (
    db.prepare(`DELETE FROM vault_flags WHERE flag = ? COLLATE NOCASE`).run(FLAG_PREFIX + name)
      .changes > 0
  );
}

/** Give the marker of a renamed collection its new name, folder included. */
export function markRenamed(db: Database, oldName: string, newName: string): void {
  const mark = marks(db).find((m) => sameName(m.name, oldName));
  if (mark && !sameName(oldName, newName)) markClosed(db, newName, mark.folder);
}

/** The folder without symbolic links, so that a detour does not hide it. */
function realFolder(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Refuse to register `path` as `name` when it is the folder of a closed collection of another name,
 * lies inside it or contains it. The registration is for everybody, so every marked one counts.
 */
export function refuseClosedFolder(db: Database, name: string, path: string): void {
  const folder = realFolder(path);
  const within = (inner: string, outer: string) =>
    inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  const hit = marks(db).find(
    (m) =>
      m.folder && !sameName(m.name, name) && (within(folder, m.folder) || within(m.folder, folder)),
  );
  if (hit) {
    throw new ClosedCollectionError(
      `Collection '${name}' is refused: its folder overlaps the one of '${hit.name}', which is closed.`,
    );
  }
}

/** Whether a stored document path (`col/path`, `clawmem://col/path` or a file path) is in `names`. */
export function pathInCollections(filepath: string, names: readonly string[]): boolean {
  if (names.length === 0) return false;
  if (isAbsolute(filepath)) {
    return listCollections().some(
      (col) => includesName(names, col.name) && filepath.startsWith(`${col.path}${sep}`),
    );
  }
  return includesName(names, filepath.replace(/^clawmem:\/\//, "").split("/")[0]!);
}

// =============================================================================
// What is closed for this process
// =============================================================================

const warnedNames = new Set<string>();

/** An unknown name warns once and changes nothing: recall must outlive the collection it opens. */
function warnUnknown(name: string): void {
  if (!isMainThread || warnedNames.has(name)) return;
  warnedNames.add(name);
  let known = false;
  try {
    known = getCollection(name) !== null;
  } catch {
    // No readable config: the name is unknown to this process either way.
  }
  if (!known) console.error(`[clawmem] ${OPEN_COLLECTIONS_ENV}: no collection '${name}'`);
}

/** The collections closed for this process now: the marker minus CLAWMEM_OPEN_COLLECTIONS. */
export function closedCollections(
  db: Database,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const marked = markedCollections(db);
  const raw = env[OPEN_COLLECTIONS_ENV];
  if (!raw) return marked;
  const open = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  for (const name of open) if (!marked.includes(name)) warnUnknown(name);
  return marked.filter((name) => !open.has(name));
}

function closedMessage(names: string[], what?: string): string {
  const list = names.map((n) => `'${n}'`).join(", ");
  const is = names.length === 1 ? `collection ${list} is` : `collections ${list} are`;
  const readers = names.flatMap((n) => (READERS[n] ? [`'${READERS[n]}' searches ${n}.`] : []));
  const head = what
    ? `${what} is refused while ${is} closed.`
    : `${is[0]!.toUpperCase()}${is.slice(1)} closed.`;
  return [head, ...readers].join(" ");
}

/**
 * What a search has to leave out. With collections named it leaves nothing out, because a closed one
 * among them refuses the whole search.
 */
export function leftOutOf(db: Database, named?: readonly string[]): string[] {
  const closed = closedCollections(db);
  if (closed.length === 0 || !named || named.length === 0) return closed;
  const asked = new Set(named.map((n) => n.trim().toLowerCase()));
  const hit = closed.filter((n) => asked.has(n.toLowerCase()));
  if (hit.length > 0) throw new ClosedCollectionError(closedMessage(hit));
  return [];
}

/**
 * Refuse a command's `-c` list, or without one its session focus, when it names a closed collection.
 * Called before the names are checked against the registered ones, so a closed collection stays
 * "closed" when it is no longer registered.
 */
export function refuseClosedScope(
  db: Database,
  flag: string | undefined,
  focusTopic: string | undefined,
): void {
  leftOutOf(db, flag?.trim() ? flag.split(",") : focusTopic?.trim() ? [focusTopic] : []);
}

/** Refuse `what` while anything is closed for this process. */
export function refuseWhileClosed(db: Database, what: string): void {
  const closed = closedCollections(db);
  if (closed.length > 0) throw new ClosedCollectionError(closedMessage(closed, what));
}

/** ` AND <column> NOT IN (...)`, in any spelling; empty when nothing is left out. */
export function leaveOutSql(
  column: string,
  leaveOut: readonly string[],
): { sql: string; params: string[] } {
  if (leaveOut.length === 0) return { sql: "", params: [] };
  return {
    sql: ` AND ${column} COLLATE NOCASE NOT IN (${leaveOut.map(() => "?").join(",")})`,
    params: [...leaveOut],
  };
}

/**
 * For the commands that read ClawMem's own `_clawmem` collection and no other (diary, the causal
 * tools): they refuse when that one is closed.
 */
export function refuseOwnCollection(db: Database): void {
  leftOutOf(db, ["_clawmem"]);
}

/** A document's path for a log line: hidden when its collection is closed, or when that is unknown. */
export function shownPath(db: Database, collection: string, path: string): string {
  try {
    return includesName(closedCollections(db), collection) ? "(closed collection)" : path;
  } catch {
    return "(path not shown)";
  }
}

// =============================================================================
// Every way in
// =============================================================================

/**
 * - `leaves-out`: runs through the shared search functions, or leaves the documents out in its SQL
 * - `refused`: prints stored text, titles or paths by another route
 * - `own-check`: refused too, but by a check inside it, because what counts is a hook name, a
 *   route, a tool call, another index file or one collection
 * - `no-stored-text`: prints none, and runs as before
 */
export type WayInRule = "leaves-out" | "refused" | "own-check" | "no-stored-text";

/** Every command of the CLI. tests/unit/closed-collections.test.ts compares this with the switch. */
export const COMMAND_RULES: Record<string, WayInRule> = {
  search: "leaves-out",
  vsearch: "leaves-out",
  query: "leaves-out",
  list: "leaves-out",
  lifecycle: "leaves-out",
  consolidate: "leaves-out",
  surface: "leaves-out",
  "update-context": "leaves-out",

  log: "refused",
  budget: "refused",
  reflect: "refused",
  profile: "refused",

  eval: "own-check",
  hook: "own-check",
  mcp: "own-check",
  serve: "own-check",
  diary: "own-check",
  "causal-audit": "own-check",
  migrate: "own-check",

  init: "no-stored-text",
  collection: "no-stored-text",
  update: "no-stored-text",
  mine: "no-stored-text",
  embed: "no-stored-text",
  status: "no-stored-text",
  setup: "no-stored-text",
  watch: "no-stored-text",
  reindex: "no-stored-text",
  "backfill-meta": "no-stored-text",
  "vec-compact": "no-stored-text",
  doctor: "no-stored-text",
  backup: "no-stored-text",
  "rerank-health": "no-stored-text",
  path: "no-stored-text",
  bootstrap: "no-stored-text",
  "install-service": "no-stored-text",
  focus: "no-stored-text",
  curate: "no-stored-text",
  help: "no-stored-text",
};

/** Every hook of `clawmem hook`. context-surfacing has a vector search of its own. */
export const HOOK_RULES: Record<string, WayInRule> = {
  "context-surfacing": "refused",
  "session-bootstrap": "leaves-out",
  "staleness-check": "leaves-out",
  "postcompact-inject": "leaves-out",
  "pretool-inject": "leaves-out",
  "decision-extractor": "no-stored-text",
  "handoff-generator": "no-stored-text",
  "feedback-loop": "no-stored-text",
  "precompact-extract": "no-stored-text",
  "curator-nudge": "no-stored-text",
};

/** Every route of `clawmem serve`. A route that is not listed counts as refused. */
export const ROUTE_RULES: Record<string, WayInRule> = {
  "POST /query": "leaves-out",

  "GET /health": "no-stored-text",
  "GET /lifecycle/status": "no-stored-text",
  "POST /reindex": "no-stored-text",
  "POST /graphs/build": "no-stored-text",
  "POST /documents/:docid/pin": "no-stored-text",
  "POST /documents/:docid/snooze": "no-stored-text",
  "POST /documents/:docid/forget": "no-stored-text",

  "GET /stats": "refused",
  "POST /search": "refused",
  "POST /retrieve": "refused",
  "GET /documents": "refused",
  "GET /documents/:docid": "refused",
  "GET /timeline/:docid": "refused",
  "GET /sessions": "refused",
  "GET /collections": "refused",
  "GET /profile": "refused",
  "GET /graph/causal/:docid": "refused",
  "GET /graph/similar/:docid": "refused",
  "GET /graph/evolution/:docid": "refused",
  "POST /lifecycle/sweep": "refused",
  "POST /lifecycle/restore": "refused",
  "GET /export": "refused",
};

function refusedRoute(name: string): boolean {
  const rule = ROUTE_RULES[name];
  return rule === undefined || rule === "refused";
}

/** Refuse one request on a route that reads stored text by itself. */
export function refuseRoute(db: Database, name: string): void {
  if (refusedRoute(name)) refuseWhileClosed(db, name);
}

/** `clawmem serve` does not start with such a route open. */
export function refuseOpenRoutes(db: Database, openRoutes: Iterable<string>): void {
  const reading = [...openRoutes].filter(refusedRoute);
  if (reading.length > 0) refuseWhileClosed(db, `A server with ${reading.join(", ")} open`);
}
