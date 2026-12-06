/**
 * The bug itself, at server start: with every CLI missing and a slow interactive login shell, the
 * start-up lookup (`startCliAvailabilityLookup()`, which the server awaits before it restores
 * sessions or listens) costs ONE shell run off the event loop, covering every binary both resolver
 * families ask about. Afterwards the page's probe neither waits nor starts a lookup inside the
 * backoff. Nothing real is spawned: the process-wide lookup is replaced by one with an injected
 * asynchronous runner.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLoginShellLookup,
  invalidateCliExecutableResolvers,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../src/utils/cli-executable-resolver.js';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';
const SHELL_MS = 300;

afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('server start with missing CLIs and a slow login shell', () => {
  it('one shell run for all of them, off the event loop; later page loads neither wait nor spawn', async () => {
    const scripts: string[] = [];
    let answered = 0; // runs whose shell has answered
    const runner = vi.fn((_file: string, args: string[], _options: CliResolverAsyncCommandOptions) => {
      const script = args[args.length - 1];
      scripts.push(script);
      const names = [...script.matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      const out = names.map((name) => `${BEGIN} ${name}\n${END}`).join('\n'); // nothing found
      return new Promise<string>((resolve) =>
        setTimeout(() => {
          answered += 1;
          resolve(out);
        }, SHELL_MS)
      );
    });
    setProcessLoginShellLookupForTest(
      createLoginShellLookup({
        shellPath: '/bin/bash',
        shellArgs: ['-i', '-l'],
        runCommand: runner,
        isExecutableFile: () => false,
      })
    );
    const { probeStockCliAvailabilityForDisplay, startCliAvailabilityLookup } =
      await import('../src/utils/cli-installed-probes.js');

    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 5);
    try {
      await startCliAvailabilityLookup(); // what the server awaits before restore and listen
      expect(answered).toBe(1); // it waited for the shell
      // Time is the subject here: ~300 ms of shell at a 5 ms tick is ~60 ticks; asking for a
      // third of that leaves room for a slow machine and still fails a blocked loop (0 ticks).
      expect(ticks).toBeGreaterThanOrEqual(Math.floor(SHELL_MS / 5 / 3));
    } finally {
      clearInterval(ticker);
    }
    expect(runner).toHaveBeenCalledTimes(1);
    for (const binary of [
      'claude',
      'opencode',
      'codex',
      'gemini',
      'agy',
      'pi',
      'grok',
      'dsh',
      'omp',
      'copilot',
      'jcode',
    ]) {
      expect(scripts[0]).toContain(`${BEGIN} ${binary}`);
    }

    // A later page: inside the backoff, no shell and no wait.
    await probeStockCliAvailabilityForDisplay();
    expect(runner).toHaveBeenCalledTimes(1);

    // A page whose question leaves a lookup due does not wait for it: the page only shows. It
    // returns before that run's shell has answered.
    invalidateCliExecutableResolvers(['claude']);
    await probeStockCliAvailabilityForDisplay();
    expect(answered).toBe(1);
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(2)); // the run it requested
  });
});
