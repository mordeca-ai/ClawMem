/**
 * Runs vector legs on the real worker pool for closed-collections-search.test.ts. A process of its
 * own, because a worker takes the environment its process started with: an embed endpoint set later
 * inside `bun test` never reaches it.
 *
 *   bun closed-leg-driver.ts <index> <model> <query> <collection to leave out>
 */
import { createWorkerLegPool } from "../../src/vec-legs.ts";

const [dbPath, model, query, closed] = process.argv.slice(2) as [string, string, string, string];
const opts = { dbPath, model, limit: 60 };
const leaveOut = [closed];
const pool = createWorkerLegPool(1, { ...opts, leaveOut });
const everything = await pool.runLegOn(query, opts);
const byPool = await pool.runLeg(query);
const byCall = await pool.runLegOn(query, { ...opts, leaveOut });
const scoped = await pool.runLegScoped(query, { ...opts, leaveOut, scopeId: "one", mmapBytes: 0 });
pool.close();
console.log(JSON.stringify({ everything, byPool, byCall, scoped }));
