/**
 * Why the start-up asks the registry's resolver for the stock ids too: when the per-CLI module
 * finds the binary in one of its own search directories (and so requests no shell) while the
 * registry entry does not list that directory, only the registry's ask puts the binary into the
 * start-up run; without it the registry resolver (the Run gate and the session spawn read it)
 * misses at its first ask. The per-CLI module is mocked as having found agy by directory.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLoginShellLookup,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../src/utils/cli-executable-resolver.js';

vi.mock('../src/utils/antigravity-cli-resolver.js', () => ({
  isAntigravityAvailable: () => true, // found in one of its own search directories: no shell asked
  resolveAntigravityDir: () => '/opt/antigravity/bin',
}));

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('the start-up asks both resolver families', () => {
  it('the registry finds a binary only its own ask put into the start-up run', async () => {
    const runner = vi.fn(async (_f: string, args: string[], _o: CliResolverAsyncCommandOptions) => {
      const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      return names.map((n) => [`${BEGIN} ${n}`, ...(n === 'agy' ? ['/shell/bin/agy'] : []), END].join('\n')).join('\n');
    });
    setProcessLoginShellLookupForTest(
      createLoginShellLookup({
        shellPath: '/bin/bash',
        shellArgs: ['-i', '-l'],
        runCommand: runner,
        isExecutableFile: (path) => path === '/shell/bin/agy',
      })
    );
    const { startCliAvailabilityLookup } = await import('../src/utils/cli-installed-probes.js');
    const { resolveCliBinDir } = await import('../src/utils/cli-resolver.js');
    await startCliAvailabilityLookup();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(resolveCliBinDir('antigravity')).toBe('/shell/bin'); // the registry's first ask
    expect(runner).toHaveBeenCalledTimes(1);
  });
});
