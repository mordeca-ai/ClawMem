/**
 * Preload for a child process whose output is compared byte for byte: scores carry a recency part, so
 * the wall clock stands still. Timers and performance.now() run on.
 */
const AT = Date.UTC(2026, 11, 21);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args: unknown[]) {
    // @ts-expect-error the overloads of Date take any of these
    super(...(args.length === 0 ? [AT] : args));
  }
  static override now(): number {
    return AT;
  }
} as DateConstructor;
