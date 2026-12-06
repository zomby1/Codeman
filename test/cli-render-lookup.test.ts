/**
 * A page load when every answer is due (the state after the backoff has run out): the render
 * asks the stock CLIs (`probeStockCliAvailabilityForDisplay`, after awaiting its imports) and THEN the
 * registry's (`isCliEntryInstalled` for jcode and custom entries). Both sets must share one
 * login shell. This mirrors renderIndexHtml's sequence in server.ts; a fresh module state stands
 * in for "every resolver due", since the resolvers' own backoff runs on the real clock.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLoginShellLookup,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../src/utils/cli-executable-resolver.js';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('a page load with every answer due', () => {
  it('asks the stock CLIs and the registry across an await, and starts ONE shell for all', async () => {
    const scripts: string[] = [];
    const runner = vi.fn(async (_file: string, args: string[], _options: CliResolverAsyncCommandOptions) => {
      const script = args[args.length - 1];
      scripts.push(script);
      const names = [...script.matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      return names.map((name) => `${BEGIN} ${name}\n${END}`).join('\n');
    });
    const lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner,
      isExecutableFile: () => false,
    });
    setProcessLoginShellLookupForTest(lookup);
    const { probeStockCliAvailabilityForDisplay, isCliEntryInstalled } =
      await import('../src/utils/cli-installed-probes.js');
    const { listClis } = await import('../src/config/cli-registry/registry.js');

    // renderIndexHtml: Promise.all of three imports and the stock probe, then the registry entries.
    const [, , , stock] = await Promise.all([
      import('../src/utils/deepseek-cli-resolver.js'),
      import('../src/utils/cloudflared-resolver.js'),
      import('../src/git-clone.js'),
      probeStockCliAvailabilityForDisplay(),
    ]);
    for (const entry of listClis()) isCliEntryInstalled(entry, stock);

    await lookup.settle();
    expect(runner).toHaveBeenCalledTimes(1);
    expect(scripts[0]).toContain(`${BEGIN} claude`);
    expect(scripts[0]).toContain(`${BEGIN} jcode`);
  });
});
