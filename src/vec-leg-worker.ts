import {
  createStore,
  enableVecScopeCache,
  FatalVectorError,
  prepareScopedVecScan,
  prewarmScopedVecScan,
  rethrowIfFatalVectorError,
  withVecSearchTiming,
  type SearchResult,
  type Store,
} from "./store.ts";
import { resetVecScopeScanStats, vecScopeScanStats, type VecScopeScanStats } from "./vec-scope-scan.ts";

import { postWorkerLoaded } from "./worker-load-guard.ts";
import { vecLegTestSeam } from "./vec-scan-test-seam.ts";
import { queryTimingEnabled } from "./query-timing.ts";
import { withVecSource } from "./vec-source.ts";

declare var self: Worker;

// One read-only connection per database path. A long-lived pool (MCP server) can serve
// several vaults; each worker opens a path at most once and keeps the handle warm.
const stores = new Map<string, Store>();

function storeFor(dbPath: string): Store {
  let st = stores.get(dbPath);
  if (!st) {
    st = createStore(dbPath, { readonly: true });
    stores.set(dbPath, st);
  }
  return st;
}

// The current query's scoped store (deadline path, vn4rz.131). It holds the scope's vectors, so
// it lives only as long as that query: the next scope id or a release closes it.
let scoped: { scopeId: string; store: Store | null } | null = null;

function releaseScoped(): void {
  try { scoped?.store?.close(); } catch {}
  scoped = null;
}

/** What a leg searches: named collections, or everything but the closed ones the caller read. */
type LegScope = { collections?: string[]; leaveOut?: string[] };

function scopedStoreFor(scopeId: string, dbPath: string, scope: LegScope, mmapBytes: number): Store | null {
  if (scoped?.scopeId === scopeId) return scoped.store;
  releaseScoped();
  resetVecScopeScanStats();
  let ro: Store | null = null;
  try {
    ro = createStore(dbPath, { readonly: true, mmapBytes });
    if (enableVecScopeCache(ro.db) && prepareScopedVecScan(ro.db, scope, false)) {
      scoped = { scopeId, store: ro };
      return ro;
    }
  } catch {
    // Fall through: the plain leg covers any failure to open or plan.
  }
  try { ro?.close(); } catch {}
  scoped = { scopeId, store: null };
  return null;
}

/**
 * One scoped leg, reading the scope's vectors while the embed is in flight as the CLI's in-process
 * scoped path does. The load stays on this thread: a nested read worker outlives terminate()
 * (measured on Bun 1.3.13), so it would escape the deadline.
 */
async function runScopedLeg(
  scopeId: string, dbPath: string, model: string, query: string, limit: number, scope: LegScope, mmapBytes: number,
  timing?: Record<string, number>,
): Promise<{ results: SearchResult[]; scopeStats: VecScopeScanStats }> {
  const ro = scopedStoreFor(scopeId, dbPath, scope, mmapBytes);
  const search = (st: Store) => st.searchVec(query, model, limit, undefined, scope.collections, undefined, undefined, scope.leaveOut);
  let results: SearchResult[];
  if (ro) {
    try {
      const leg = search(ro);
      leg.catch(() => {}); // Observed below; stops an early rejection reading as unhandled.
      await new Promise(resolve => setTimeout(resolve, 0));
      const loadStarted = performance.now();
      try { await prewarmScopedVecScan(ro.db, ro.dbPath, scope, 1); }
      finally { if (timing) timing.scope_load_ms = performance.now() - loadStarted; }
      results = await leg;
    } catch (e) {
      rethrowIfFatalVectorError(e);
      results = await search(storeFor(dbPath));
    }
  } else {
    results = await search(storeFor(dbPath));
  }
  return { results, scopeStats: vecScopeScanStats() };
}

self.onmessage = async (ev: MessageEvent) => {
  const { id, dbPath, model, query, limit, collections, detailed, dateRange, excludeCollections, warm, scopeId, mmapBytes,
    requestId, legIndex, queuedAt, leaveOut, skipPostgres } = ev.data;
  if (ev.data.releaseScoped) {
    releaseScoped();
    return;
  }
  const trace = typeof requestId === "string" && queryTimingEnabled();
  const timing: Record<string, number> = {};
  const started = performance.now();
  const measure = <T>(run: () => Promise<T>): Promise<T> => trace
    ? withVecSearchTiming((phase, ms) => { timing[phase] = (timing[phase] ?? 0) + ms; }, run)
    : run();
  try {
    if (!warm) vecLegTestSeam("entry", query); // test-only: inert unless its env vars are set
    if (scopeId) {
      const results = await measure(() => runScopedLeg(scopeId, dbPath, model, query, limit, { collections, leaveOut }, mmapBytes, timing));
      self.postMessage({ id, ok: true, results });
      return;
    }
    const st = storeFor(dbPath);
    if (warm) {
      // Pre-warm (vn4rz.97): the worker is up and the vault is open; no search runs.
      self.postMessage({ id, ok: true, results: null });
      vecLegTestSeam("warm", query); // test-only: inert unless its env var is set
      return;
    }
    const results = detailed
      ? await measure(() => st.searchVecDetailed(query, model, limit, { collections, dateRange, excludeCollections, leaveOut }))
      : await withVecSource(
        vecSource => self.postMessage({ id, vecSource }),
        () => measure(() => st.searchVec(query, model, limit, undefined, collections, undefined, undefined, leaveOut)),
        skipPostgres,
      );
    self.postMessage({ id, ok: true, results });
  } catch (e) {
    self.postMessage({
      id,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      fatalName: e instanceof FatalVectorError ? e.name : undefined,
    });
  } finally {
    if (trace) console.error(`[vec-leg-timing] ${JSON.stringify({
      request_id: requestId, leg_index: legIndex,
      worker_queue_wait_ms: typeof queuedAt === "number" ? Math.max(0, Date.now() - queuedAt - (performance.now() - started)) : null,
      leg_total_ms: Math.round(performance.now() - started),
      ...Object.fromEntries(Object.entries(timing).map(([k, v]) => [k, Math.round(v)])),
    })}`);
  }
};

// Last statement of module evaluation: from here a terminate is safe (src/worker-load-guard.ts).
postWorkerLoaded();
