/**
 * The port of a `clawmem serve --port 0`, read from the line the serve prints when it listens.
 *
 * Tests used to look for a free port, let it go and start the serve on it a second later. On a busy
 * host another test's server took the port in between. It answered /health, so the test believed it
 * and sent it every query (master-harness-vn4rz.37, 2026-12-24: five times 501 from a Python stub).
 * With port 0 the system gives the port to the serve itself.
 *
 * No wall-clock bound (ADR-0213): a serve that dies closes its output, which ends the wait with an
 * error; one that hangs is caught by the lander's freeze watchdog.
 */
export async function servePort(
  proc: { stdout: unknown },
  stderr?: Promise<string>,
): Promise<number> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) out += decoder.decode(value, { stream: true });
    const port = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port) {
      // Keep reading: a full pipe would stop the serve.
      void (async () => {
        while (!(await reader.read()).done);
      })().catch(() => {});
      return Number(port);
    }
    if (done) throw new Error(`serve ended before it listened: ${out}${(await stderr) ?? ""}`);
  }
}
