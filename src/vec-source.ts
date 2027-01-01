/**
 * Where a search over the whole vault gets its nearest passages (master-harness-vn4rz.174).
 *
 *   CLAWMEM_VEC_SOURCE=postgres           ask Postgres; unset, empty or `sqlite` is the scan in SQLite
 *   CLAWMEM_VEC_PG_BUDGET_MS=800          bound on the question to Postgres, then the SQLite scan runs
 *   CLAWMEM_VEC_PG_CONNECT_MS=400         bound on a new connection inside that budget
 *   CLAWMEM_VEC_PG_PRIVATE_COLLECTIONS=   collections to read from the private database too
 *
 * Everything else of the search stays in SQLite. A fallback is never silent: it prints one line and is
 * reported to the caller before the scan starts, so it is counted even when the deadline ends the scan.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** What served one leg: Postgres, or SQLite after Postgres gave no answer. */
export type VecSourceReport = "postgres" | "postgres_fallback";

export interface VecSourceSettings {
  budgetMs: number;
  connectMs: number;
  privateCollections: string[];
}

export const VEC_PG_BUDGET_DEFAULT_MS = 800;
export const VEC_PG_CONNECT_DEFAULT_MS = 400;

const positiveMs = (raw: string | undefined, fallback: number): number =>
  /^[1-9]\d{0,5}$/.test(raw?.trim() ?? "") ? Number(raw) : fallback;

let warnedFor: string | undefined;

/** The Postgres settings, or null when SQLite answers. An unknown source name is said once and is SQLite. */
export function vecPostgresSettings(env: Record<string, string | undefined> = process.env): VecSourceSettings | null {
  const source = env.CLAWMEM_VEC_SOURCE?.trim().toLowerCase();
  if (!source || source === "sqlite") return null;
  if (source !== "postgres") {
    if (warnedFor !== source) console.error(`[clawmem] CLAWMEM_VEC_SOURCE is neither "postgres" nor "sqlite": SQLite answers`);
    warnedFor = source;
    return null;
  }
  const budgetMs = positiveMs(env.CLAWMEM_VEC_PG_BUDGET_MS, VEC_PG_BUDGET_DEFAULT_MS);
  const connectMs = positiveMs(env.CLAWMEM_VEC_PG_CONNECT_MS, VEC_PG_CONNECT_DEFAULT_MS);
  const privateCollections = (env.CLAWMEM_VEC_PG_PRIVATE_COLLECTIONS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  return { budgetMs, connectMs, privateCollections };
}

const observers = new AsyncLocalStorage<(report: VecSourceReport) => void>();

/** Run `run`, hearing which source served each search inside it. */
export function withVecSource<T>(observer: (report: VecSourceReport) => void, run: () => Promise<T>): Promise<T> {
  return observers.run(observer, run);
}

export function reportVecSource(report: VecSourceReport): void {
  observers.getStore()?.(report);
}
