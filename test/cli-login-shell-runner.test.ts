/**
 * The production runner of the login-shell lookup (`spawnCollectStdout`), with real short-lived
 * processes. They are plain `/bin/sh -c` scripts, never an interactive login shell, so they read
 * no start-up file of the machine running the suite.
 *
 * ⚠️ The runner settles on the shell's exit, never on the stdout pipe's `'close'`: a background
 * process (or a foreground command that outlives a killed shell) keeps the pipe open, and a run
 * settled on `'close'` stayed in flight for as long as that process lived.
 */
import { describe, expect, it } from 'vitest';
import { spawnCollectStdout } from '../src/utils/cli-executable-resolver.js';

const SH = '/bin/sh';
const run = (script: string, timeout = 2000, signal: AbortSignal = new AbortController().signal) =>
  spawnCollectStdout(SH, ['-c', script], { timeout, killSignal: 'SIGKILL', signal });

/** How long `promise` took to settle, and how. */
async function timed(promise: Promise<string>): Promise<{ ms: number; out?: string; error?: string }> {
  const started = performance.now();
  try {
    const out = await promise;
    return { ms: performance.now() - started, out };
  } catch (err) {
    return { ms: performance.now() - started, error: (err as Error).message };
  }
}

describe.skipIf(process.platform === 'win32')('spawnCollectStdout (the lookup shell runner)', () => {
  it('resolves with what a shell that exits 0 printed', async () => {
    const result = await timed(run("printf 'a\\nb\\n'"));
    expect(result.out).toBe('a\nb\n');
  });

  it('rejects on a non-zero exit', async () => {
    const result = await timed(run('echo partial; exit 3'));
    expect(result.error).toMatch(/exited with 3/);
  });

  it('a shell that exits 0 while a background process holds stdout: the answer comes at once', async () => {
    const result = await timed(run('sleep 6 & echo found', 5000));
    expect(result.out).toBe('found\n');
    expect(result.ms).toBeLessThan(4000); // not when the holder ends (6 s); wide for a slow machine
  });

  it('a shell hung in a foreground command, with a pipe holder: rejected at the timeout', async () => {
    const result = await timed(run('sleep 6 & echo partial; sleep 6', 300));
    expect(result.error).toMatch(/timed out after 300ms/);
    expect(result.ms).toBeGreaterThanOrEqual(290);
    expect(result.ms).toBeLessThan(4000); // not when the foreground command or the holder ends (6 s)
  });

  it('an abort (server stop) kills the shell and rejects at once', async () => {
    const controller = new AbortController();
    const pending = timed(run('sleep 6', 10000, controller.signal));
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(result.error).toMatch(/aborted/);
    expect(result.ms).toBeLessThan(4000); // not when the shell ends (6 s) or times out (10 s)
  });

  it('an already aborted signal starts nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await timed(run('echo never', 1000, controller.signal));
    expect(result.error).toMatch(/aborted/);
  });

  it('keeps the TAIL of a long output: the markers come last', async () => {
    // 300 000 bytes of noise from a "start-up file", then the answer.
    const result = await timed(run("head -c 300000 /dev/zero | tr '\\0' x; echo; echo __END_MARKER__"));
    expect(result.out?.endsWith('__END_MARKER__\n')).toBe(true);
    expect(result.out?.length).toBeLessThanOrEqual(256 * 1024);
  });
});
