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

/** What served one leg: Postgres, SQLite after Postgres gave no answer, or SQLite because Postgres rests. */
export type VecSourceReport = "postgres" | "postgres_fallback" | "postgres_skipped";

export const VEC_PG_REST_AFTER_FAILURES = 3;
export const VEC_PG_REST_MS = 60_000;

/**
 * An outage must not cost every search its wait for a connection. After three failures in a row Postgres
 * is left alone for a minute, then it gets three more tries. Kept by the process that serves the searches:
 * a leg worker is thrown away when a deadline ends its scan, and would forget.
 */
export class PostgresRest {
  private failures = 0;
  private until = -Infinity;
  constructor(private readonly now: () => number = () => performance.now()) {}

  resting(): boolean {
    return this.now() < this.until;
  }

  hear(report: VecSourceReport): void {
    // What was asked before the rest began may still fail during it: that does not lengthen it.
    if (report === "postgres_skipped" || this.resting()) return;
    this.failures = report === "postgres" ? 0 : this.failures + 1;
    if (this.failures < VEC_PG_REST_AFTER_FAILURES) return;
    this.failures = 0;
    this.until = this.now() + VEC_PG_REST_MS;
    console.error(`[clawmem] vectors from Postgres: ${VEC_PG_REST_AFTER_FAILURES} failures in a row, SQLite scans for ${VEC_PG_REST_MS / 1000} s`);
  }
}

export interface VecSourceSettings {
  budgetMs: number;
  connectMs: number;
  privateCollections: string[];
}

export const VEC_PG_BUDGET_DEFAULT_MS = 800;
export const VEC_PG_CONNECT_DEFAULT_MS = 400;
/** With less time than this Postgres is not asked at all. */
export const VEC_PG_MIN_BUDGET_MS = 25;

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

const context = new AsyncLocalStorage<{ observer: (report: VecSourceReport) => void; skipPostgres: boolean }>();

/** Run `run`, hearing which source served each search inside it. `skipPostgres`: it rests, do not ask. */
export function withVecSource<T>(observer: (report: VecSourceReport) => void, run: () => Promise<T>, skipPostgres = false): Promise<T> {
  return context.run({ observer, skipPostgres }, run);
}

export function reportVecSource(report: VecSourceReport): void {
  context.getStore()?.observer(report);
}

export function postgresSkipped(): boolean {
  return context.getStore()?.skipPostgres ?? false;
}
