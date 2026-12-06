/**
 * GET /api/clis after an install or a custom-entry edit: an agent only the login shell finds must
 * read as installed on that one fetch. Asking schedules its login-shell lookup (the lookup never
 * runs on the caller's stack), so the route asks, waits (bounded) for that lookup and asks again.
 * Nothing real is spawned: the process-wide lookup is replaced by one with an injected runner.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRouteTestHarness } from './_route-test-utils.js';
import { registerCliRegistryRoutes, type CliListItem } from '../../src/web/routes/cli-registry-routes.js';
import {
  createLoginShellLookup,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../../src/utils/cli-executable-resolver.js';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('GET /api/clis and the login-shell lookup', () => {
  it('shows an agent only the login shell finds as installed on the first fetch', async () => {
    const runner = vi.fn(async (_file: string, args: string[], _options: CliResolverAsyncCommandOptions) => {
      const script = args[args.length - 1];
      const names = [...script.matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      await new Promise((r) => setTimeout(r, 50));
      return names
        .map((name) => [`${BEGIN} ${name}`, ...(name === 'agy' ? ['/shell/bin/agy'] : []), END].join('\n'))
        .join('\n');
    });
    setProcessLoginShellLookupForTest(
      createLoginShellLookup({
        shellPath: '/bin/bash',
        shellArgs: ['-i', '-l'],
        runCommand: runner,
        isExecutableFile: (path) => path === '/shell/bin/agy',
      })
    );
    const { app } = await createRouteTestHarness(registerCliRegistryRoutes);
    const res = await app.inject({ method: 'GET', url: '/api/clis' });
    expect(res.statusCode).toBe(200);
    const rows = (res.json() as { data: CliListItem[] }).data;
    expect(rows.find((row) => row.id === 'antigravity')?.installed).toBe(true);
    expect(rows.find((row) => row.id === 'omp')?.installed).toBe(false);
    expect(runner).toHaveBeenCalledTimes(1); // one shell for every binary the list asked about
  });
});
