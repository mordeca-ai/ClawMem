/**
 * Test seam for the vector-leg deadline (master-harness-vn4rz.131). A no-op unless one of these
 * is set; nothing in production sets them.
 *
 *   CLAWMEM_VEC_SCAN_TEST_BLOCK_MS     block the calling thread this long just before the scan
 *   CLAWMEM_VEC_SCAN_TEST_BLOCK_MATCH  only block when the query text contains this string
 *   CLAWMEM_VEC_SCAN_TEST_LOG          append one line per scan naming the thread: main|worker
 *
 * The leg-worker seam (`vecLegTestSeam`, master-harness-r4qjk.841) sits earlier, where a worker
 * takes a message, and is a no-op unless one of these is set:
 *
 *   CLAWMEM_VEC_LEG_TEST_LOG           append one line per event: `warm` when a worker has opened
 *                                      the vault and answered a pre-warm, `entry` when a leg
 *                                      message is taken, before its embed
 *   CLAWMEM_VEC_LEG_TEST_BLOCK_MS      block the worker this long at `entry` (a native sleep,
 *                                      so a terminate cannot end it), before the embed
 *   CLAWMEM_VEC_SCAN_TEST_BLOCK_MATCH  only block when the query text contains this string
 *
 * A test that needs workers abandoned inside a block cannot rely on a leg reaching the scan
 * seam inside a wall-clock deadline: under CPU starvation the worker boot and the embed outlast
 * it, the leg is terminated before the scan and nothing stays abandoned. It waits on `warm`
 * (a loaded worker) and blocks at `entry`, so a leg is abandoned by being taken, not by being fast.
 *
 * Bun.sleepSync on purpose: it is a native sleep that Worker.terminate() cannot interrupt, the
 * same way it cannot interrupt a vec0 scan inside sqlite3_step (measured on Bun 1.3.13).
 */
import { appendFileSync } from "node:fs";

export function vecScanTestSeam(
  query: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const log = env.CLAWMEM_VEC_SCAN_TEST_LOG;
  if (log) appendFileSync(log, `${Bun.isMainThread ? "main" : "worker"}\n`);
  const ms = Number(env.CLAWMEM_VEC_SCAN_TEST_BLOCK_MS);
  if (!(ms > 0)) return;
  const match = env.CLAWMEM_VEC_SCAN_TEST_BLOCK_MATCH;
  if (match && !query.includes(match)) return;
  Bun.sleepSync(ms);
}

export type VecLegTestEvent = "warm" | "entry";

/** Worker side of the leg seam (see the header). Inert unless CLAWMEM_VEC_LEG_TEST_LOG or _BLOCK_MS is set. */
export function vecLegTestSeam(
  event: VecLegTestEvent,
  query: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const log = env.CLAWMEM_VEC_LEG_TEST_LOG;
  if (log) appendFileSync(log, `${event}\n`);
  if (event !== "entry") return;
  const ms = Number(env.CLAWMEM_VEC_LEG_TEST_BLOCK_MS);
  if (!(ms > 0)) return;
  const match = env.CLAWMEM_VEC_SCAN_TEST_BLOCK_MATCH;
  if (match && !query.includes(match)) return;
  Bun.sleepSync(ms);
}
