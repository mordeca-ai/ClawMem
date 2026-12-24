/**
 * A limit in turns of the event loop instead of milliseconds (master-harness-vn4rz.37).
 *
 * For a test whose other side lives in this same process (a unix socket server, an interval): every
 * turn polls the sockets and runs the timers that are due, so a side that is alive answers within a
 * few turns however slow the host is, and one that never answers ends the test red instead of
 * leaving it hanging. A slow or stopped host makes the turns longer, never fewer.
 */
export async function withinTurns<T>(what: string, answer: Promise<T>, turns = 2000): Promise<T> {
  let settled = false;
  const watched = answer.finally(() => {
    settled = true;
  });
  const spent = (async (): Promise<never> => {
    for (let i = 0; i < turns && !settled; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`no ${what} after ${turns} turns of the event loop`);
  })();
  spent.catch(() => {}); // the loser of the race must not surface as an unhandled rejection
  return Promise.race([watched, spent]);
}
