/**
 * Routes whose answer is acted on wait for the login-shell lookup they leave pending (the waiting
 * form of `probeStockCliAvailability`), so an agent only the login shell finds is right on the
 * first request, also when an install or an edit invalidated it while a lookup was in flight.
 * Nothing real is spawned and nothing is written: the process-wide lookup gets an injected
 * runner, and MCP's write boundary is mocked.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouteTestHarness } from './_route-test-utils.js';
import { registerCliRegistryRoutes, type CliListItem } from '../../src/web/routes/cli-registry-routes.js';
import { registerMcpSyncRoutes } from '../../src/web/routes/mcp-sync-routes.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import {
  createLoginShellLookup,
  invalidateCliExecutableResolvers,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../../src/utils/cli-executable-resolver.js';

const syncTargets = vi.hoisted(() => ({ seen: [] as Array<{ id: string; installed: boolean }> }));
vi.mock('../../src/mcp-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mcp-sync.js')>();
  return {
    ...actual,
    // The write boundary: record which targets Apply would write, write nothing.
    syncMcpServers: async (targets: Array<{ id: string; installed: boolean }>) => {
      syncTargets.seen = targets.map((t) => ({ id: t.id, installed: t.installed }));
      return { servers: [], targets: [], unsupported: [] };
    },
  };
});

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

/** A shell that answers from `where` when it runs (an install during a run is not in it). */
function shellWorld(delayMs = 30) {
  const where: Record<string, string> = {};
  const state = { failNext: 0 };
  const runner = vi.fn(async (_file: string, args: string[], _options: CliResolverAsyncCommandOptions) => {
    if (state.failNext > 0) {
      state.failNext -= 1;
      throw new Error('login shell timed out after 5000ms');
    }
    const script = args[args.length - 1];
    const names = [...script.matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
    const answer = names.map((n) => [`${BEGIN} ${n}`, ...(where[n] ? [where[n]] : []), END].join('\n')).join('\n');
    await new Promise((r) => setTimeout(r, delayMs));
    return answer;
  });
  const lookup = createLoginShellLookup({
    shellPath: '/bin/bash',
    shellArgs: ['-i', '-l'],
    runCommand: runner,
    isExecutableFile: (path) => Object.values(where).includes(path),
  });
  setProcessLoginShellLookupForTest(lookup);
  return { where, state, runner, lookup };
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify({ mcpSyncEnabled: true }));
});
afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('GET /api/clis when an install invalidates the agent while a lookup is in flight', () => {
  it('the same fetch waits for a lookup after the invalidation and shows the agent installed', async () => {
    const w = shellWorld();
    const { app } = await createRouteTestHarness(registerCliRegistryRoutes);
    const cold = await app.inject({ method: 'GET', url: '/api/clis' });
    expect((cold.json() as { data: CliListItem[] }).data.find((r) => r.id === 'antigravity')?.installed).toBe(false);

    w.lookup.request('agy');
    await nextTurn(); // a lookup that answers "absent" is in flight
    w.where.agy = '/shell/bin/agy'; // the installer finishes meanwhile
    invalidateCliExecutableResolvers(['agy']); // what forgetResolvedCli does after an install
    const res = await app.inject({ method: 'GET', url: '/api/clis' });
    expect((res.json() as { data: CliListItem[] }).data.find((r) => r.id === 'antigravity')?.installed).toBe(true);
  });
});

describe('MCP Apply with an agent only the login shell finds, its lookup due', () => {
  it('waits, and the agent is among the targets Apply writes', async () => {
    const w = shellWorld();
    w.where.agy = '/shell/bin/agy';
    const { app } = await createRouteTestHarness(registerMcpSyncRoutes);
    const res = await app.inject({ method: 'POST', url: '/api/mcp-sync' });
    expect(res.statusCode).toBe(200);
    expect(syncTargets.seen.find((t) => t.id === 'antigravity')).toEqual({ id: 'antigravity', installed: true });
  });
});

describe('creating a custom entry makes it warm before its first use', () => {
  it('the create route waits for the lookup of the new binary', async () => {
    writeFileSync(SETTINGS_PATH, JSON.stringify({ mcpSyncEnabled: true, cliManagementEnabled: true }));
    const w = shellWorld();
    w.where.mytool = '/shell/bin/mytool'; // only the login shell knows it
    const { app } = await createRouteTestHarness(registerCliRegistryRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/api/clis',
      payload: { id: 'test-mytool', label: 'My tool', shortBadge: 'MT', binaries: ['mytool'], argv: ['mytool'] },
    });
    expect(res.statusCode).toBe(200);
    const runs = w.runner.mock.calls.length;
    expect(runs).toBeGreaterThan(0); // the route waited for a run that held the new binary
    const { resolveCliBinDir } = await import('../../src/utils/cli-resolver.js');
    expect(resolveCliBinDir('test-mytool')).toBe('/shell/bin'); // warm: found at the first ask
    expect(w.runner.mock.calls.length).toBe(runs);
    await app.inject({ method: 'DELETE', url: '/api/clis/test-mytool' });
  });
});

describe('a route that invalidates retries a failed refresh once', () => {
  it('create: the first lookup fails as a whole, the retry finds the new binary', async () => {
    writeFileSync(SETTINGS_PATH, JSON.stringify({ mcpSyncEnabled: true, cliManagementEnabled: true }));
    const w = shellWorld();
    w.where.mytool2 = '/shell/bin/mytool2';
    w.state.failNext = 1;
    const { app } = await createRouteTestHarness(registerCliRegistryRoutes);
    const res = await app.inject({
      method: 'POST',
      url: '/api/clis',
      payload: { id: 'test-mytool2', label: 'My tool', shortBadge: 'MT', binaries: ['mytool2'], argv: ['mytool2'] },
    });
    expect(res.statusCode).toBe(200);
    expect(w.runner).toHaveBeenCalledTimes(2); // the failed run and its one retry
    const { resolveCliBinDir } = await import('../../src/utils/cli-resolver.js');
    expect(resolveCliBinDir('test-mytool2')).toBe('/shell/bin');
    await app.inject({ method: 'DELETE', url: '/api/clis/test-mytool2' });
  });
});

describe('a failed refresh is retried although another batch completed in between', () => {
  it('update: the refresh of the kept binary fails, a batch for the other waited name succeeds, the retry still happens', async () => {
    writeFileSync(SETTINGS_PATH, JSON.stringify({ mcpSyncEnabled: true, cliManagementEnabled: true }));
    const where: Record<string, string> = { agt8: '/old/bin/agt8' };
    const files = new Set(['/old/bin/agt8']);
    const batches: string[][] = [];
    let failNextAgt8 = false;
    let lookup!: ReturnType<typeof createLoginShellLookup>;
    const runner = vi.fn(async (_file: string, args: string[], _options: CliResolverAsyncCommandOptions) => {
      const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      batches.push(names);
      if (failNextAgt8 && names.includes('agt8')) {
        failNextAgt8 = false;
        lookup.request('oth8'); // another consumer asks while the refresh runs: a later batch
        await new Promise((r) => setTimeout(r, 20));
        throw new Error('login shell timed out after 5000ms');
      }
      const answer = names.map((n) => [`${BEGIN} ${n}`, ...(where[n] ? [where[n]] : []), END].join('\n')).join('\n');
      await new Promise((r) => setTimeout(r, 20));
      return answer;
    });
    lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner,
      isExecutableFile: (path) => files.has(path),
    });
    setProcessLoginShellLookupForTest(lookup);
    const { app } = await createRouteTestHarness(registerCliRegistryRoutes);
    const entry = { label: 'Agent', shortBadge: 'AG', argv: ['agt8'] };
    const created = await app.inject({
      method: 'POST',
      url: '/api/clis',
      payload: { id: 'test-agt8', ...entry, binaries: ['agt8'] },
    });
    expect(created.statusCode).toBe(200);
    const { resolveCliBinDir } = await import('../../src/utils/cli-resolver.js');
    expect(resolveCliBinDir('test-agt8')).toBe('/old/bin'); // warm at the old path, file still there

    where.agt8 = '/new/bin/agt8'; // a fresh shell now reports the new path
    files.add('/new/bin/agt8');
    failNextAgt8 = true;
    batches.length = 0;
    const res = await app.inject({
      method: 'PUT',
      url: '/api/clis/custom/test-agt8',
      payload: { ...entry, binaries: ['agt8', 'oth8'] },
    });
    expect(res.statusCode).toBe(200);
    expect(batches).toEqual([['agt8'], ['oth8'], ['agt8']]); // refresh fails, other batch, then the retry
    expect(resolveCliBinDir('test-agt8')).toBe('/new/bin');
    await app.inject({ method: 'DELETE', url: '/api/clis/test-agt8' });
  });
});
