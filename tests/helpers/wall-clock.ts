import { cpus, loadavg } from "os";

/**
 * Upper bound for a wall-clock assertion that has to survive a loaded host (vn4rz.139).
 *
 * A budget test proves "this was cut short", and what it cuts short is a known stall: a 5 s
 * sleep, a 4 s busy_timeout. A bound of "budget + small epsilon" also measures how busy the
 * machine is, so it fails on load alone. This stretches the bound with the host's run-queue
 * pressure (load/cpus), but never past `ceilingMs`, which is the required second argument: name the stall, and pass a ceiling
 * just under it, so a run that really waited it out stays red however busy the host is.
 *
 * This is still a wall-clock pass/fail bound: tools/clawmem-lander dropped its own load-scaled
 * bun --timeout for progress-based liveness (master-harness-r4qjk.788, ADR-0213), and new tests
 * should assert a progress or functional outcome and record the latency instead.
 */
export function loadScaledBound(ms: number, ceilingMs: number): number {
  const pressure = loadavg()[0]! / Math.max(1, cpus().length);
  return Math.min(ms * Math.max(1, pressure), ceilingMs);
}
