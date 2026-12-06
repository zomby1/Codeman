/**
 * The start-up lookup retries once when its run failed as a whole (a timeout, a crash), so one
 * failed run does not leave both resolver families in their first backoff. Not when it ran and
 * found nothing. Nothing real is spawned.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

async function freshModules(outcomes: Array<'fail' | 'find' | 'none'>) {
  vi.resetModules();
  const R = await import('../src/utils/cli-executable-resolver.js');
  const runner = vi.fn(async (_f: string, args: string[]) => {
    const outcome = outcomes.shift() ?? 'find';
    if (outcome === 'fail') throw new Error('login shell timed out after 5000ms');
    const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
    const found = (n: string) => outcome === 'find' && n === 'agy';
    return names.map((n) => [`${BEGIN} ${n}`, ...(found(n) ? ['/shell/bin/agy'] : []), END].join('\n')).join('\n');
  });
  R.setProcessLoginShellLookupForTest(
    R.createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner,
      isExecutableFile: (path) => path === '/shell/bin/agy',
    })
  );
  const P = await import('../src/utils/cli-installed-probes.js');
  const CR = await import('../src/utils/cli-resolver.js');
  const AG = await import('../src/utils/antigravity-cli-resolver.js');
  return { R, P, CR, AG, runner };
}

afterEach(() => vi.resetModules());

describe('the start-up lookup retries one failed run', () => {
  it('first run fails, the retry finds: both resolver families find the agent at their first ask', async () => {
    const { P, CR, AG, runner } = await freshModules(['fail', 'find']);
    await P.startCliAvailabilityLookup();
    expect(runner).toHaveBeenCalledTimes(2);
    expect(AG.isAntigravityAvailable()).toBe(true); // the per-CLI module
    expect(CR.resolveCliBinDir('antigravity')).toBe('/shell/bin'); // the registry
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('a run that completed and found nothing is not retried', async () => {
    const { P, CR, runner } = await freshModules(['none', 'find']);
    await P.startCliAvailabilityLookup();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(CR.resolveCliBinDir('antigravity')).toBeNull(); // nothing found, and no second run
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('two failures: the start goes on after the retry, no third run', async () => {
    const { P, runner } = await freshModules(['fail', 'fail', 'find']);
    await P.startCliAvailabilityLookup();
    expect(runner).toHaveBeenCalledTimes(2);
  });
});
