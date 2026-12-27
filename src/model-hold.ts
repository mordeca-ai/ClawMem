/**
 * The one way out to a model server (master-harness-6ih60.14).
 *
 * yoshiie, the PC that serves this vault's models, is lent to the household now and then. While
 * the marker file `remote-off` exists nothing of ours may ask it, yet every shell and every
 * `clawmem mcp` carries its address. So no caller has to remember the hold: every request to a
 * model goes through modelFetch(), which looks at the marker each time. A held address behaves
 * like a server that is down, so a search falls back to its words. Remove the marker and requests go
 * out again, at the latest after the 60 s for which a client leaves a dead server alone; no process
 * needs a restart.
 *
 * The rules are those of master-harness tools/lib/yoshiie_hold.py: only "the folder is there and
 * holds no such file" means free. A marker that cannot be looked at holds, and so does a missing
 * folder, because then we would be looking in the wrong place.
 */
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

/** yoshiie in the house and over Tailscale (infra/yoshiie-net-hold/addresses.toml), and by name. */
const HELD_ADDRESSES = new Set(["192.168.2.15", "100.83.35.52"]);
const HELD_NAME = /^yoshiie(\.|$)/;
/** Proxies on this host that pass a request on to yoshiie: rerank 8091 and 8092, expansion 8093.
 *  127.0.0.1:11435 is this host's own embedding server and is not one of them. */
const HELD_LOOPBACK_PORTS = new Set(["8091", "8092", "8093"]);
/** `clawmem serve` ports that answer the household's own assistants (exceptions.toml there). */
const HOUSEHOLD_PORTS = new Set([7438, 7440]);

let householdServer = false;
let told = false;

/**
 * Called by `clawmem serve` once it has bound its port. The two household servers may ask yoshiie
 * also while it is lent out. Two things must hold, and neither can be inherited: this process has
 * the port, and systemd started this very process (a child of a unit sees the parent's pid).
 */
export function noteServing(port: number | undefined): void {
  householdServer = port !== undefined && HOUSEHOLD_PORTS.has(port) && process.env.SYSTEMD_EXEC_PID === String(process.pid);
}

/** May this server ask while yoshiie is lent? A worker has its own copy of this module, so whoever hands it a request says so. */
export function servesHousehold(): boolean {
  return householdServer;
}

/** In a worker, before each request: take over what the main thread said (master-harness-6ih60.19). */
export function followServer(household: unknown): void {
  householdServer = household === true && process.env.SYSTEMD_EXEC_PID === String(process.pid);
}

function markerPath(): string {
  const env = (name: string) => process.env[name]?.trim() || undefined;
  return env("YOSHIIE_HOLD_MARKER") ?? join(
    env("MASTER_HARNESS_TEST_ORCHESTRATOR_SLOT_DIR")
      ?? join(env("XDG_STATE_HOME") ?? join(homedir(), ".local", "state"), "master-harness", "test-orchestrator-slots"),
    "remote-off",
  );
}

/** Why yoshiie is off limits right now, or null for free. */
export function holdReason(marker: string = markerPath()): string | null {
  try {
    lstatSync(marker);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return `the marker ${marker} cannot be read`;
    try {
      if (isAbsolute(marker) && statSync(dirname(marker)).isDirectory()) return null;
    } catch { /* no such folder: held */ }
    return `the folder of the marker ${marker} is missing`;
  }
  let said = "";
  try {
    said = readFileSync(marker, "utf-8").split(/\s+/).filter(Boolean).join(" ").slice(0, 160);
  } catch { /* its text is for people, an unreadable one holds just as well */ }
  return `remote-off${said ? `: ${said}` : ""}`;
}

/** Does a request to this address end at yoshiie? CLAWMEM_MODEL_HOLD_ALSO adds host:port pairs. */
function leadsToYoshiie(url: string): boolean {
  let at: URL;
  try { at = new URL(url); } catch { return false; } // fetch() refuses it too
  const host = at.hostname.toLowerCase().replace(/\.$/, "");
  if (HELD_ADDRESSES.has(host) || HELD_NAME.test(host)) return true;
  if ((host === "localhost" || host === "[::1]" || host === "0.0.0.0" || /^127\./.test(host)) && HELD_LOOPBACK_PORTS.has(at.port)) return true;
  return (process.env.CLAWMEM_MODEL_HOLD_ALSO ?? "").split(",").some(entry => entry.trim() !== "" && entry.trim() === at.host);
}

/** Why no request may go to this model address now, or null. */
export function modelHeld(url: string): string | null {
  return !householdServer && leadsToYoshiie(url) ? holdReason() : null;
}

/** fetch() for every request to an embedding, language or rerank model. */
export async function modelFetch(url: string, init?: RequestInit): Promise<Response> {
  const why = modelHeld(url);
  if (!why) return fetch(url, init);
  if (!told) {
    told = true; // stderr: stdout belongs to the results, and to the MCP protocol
    console.error(`[clawmem] yoshiie is off limits (${why}): models are not asked, a search goes by its words.`);
  }
  throw Object.assign(new Error(`model server held: ${why}`), { name: "ModelHeldError", code: "ECONNREFUSED" });
}
