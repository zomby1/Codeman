/**
 * Run waits for the login-shell lookup for every mode, Claude included: the HTTP launch routes
 * pre-flight only external CLIs, and for the others they wait (bounded) at the same point, before
 * any session exists, so a Claude only the login shell knows is found at the first Run. Nothing
 * real is spawned: the process-wide lookup gets an injected runner, and the session start is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMockRouteContext, safeRmHomeTree } from '../mocks/index.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import { CASES_DIR } from '../../src/web/route-helpers.js';
import { getDataDir } from '../../src/config/instance.js';
import { Session } from '../../src/session.js';
import {
  createLoginShellLookup,
  invalidateCliExecutableResolvers,
  setProcessLoginShellLookupForTest,
} from '../../src/utils/cli-executable-resolver.js';
import { resolveCliBinDir } from '../../src/utils/cli-resolver.js';
import { getCli } from '../../src/config/cli-registry/registry.js';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

function claudeOnlyInTheLoginShell() {
  const state = { runs: 0, done: 0 };
  const runner = vi.fn(async (_f: string, args: string[]) => {
    state.runs += 1;
    const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
    await new Promise((r) => setTimeout(r, 50));
    state.done += 1;
    return names
      .map((n) => [`${BEGIN} ${n}`, ...(n === 'claude' ? ['/shell-only/bin/claude'] : []), END].join('\n'))
      .join('\n');
  });
  setProcessLoginShellLookupForTest(
    createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner,
      isExecutableFile: (path) => path === '/shell-only/bin/claude',
    })
  );
  invalidateCliExecutableResolvers(['claude']); // every Claude resolver starts due, as after its backoff
  return state;
}

let app: FastifyInstance;
let workingDir: string;

beforeEach(async () => {
  vi.spyOn(Session.prototype, 'startInteractive').mockResolvedValue(undefined);
  workingDir = await mkdtemp(join(tmpdir(), 'codeman-run-waits-'));
  app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  registerSessionRoutes(app, createMockRouteContext());
  installRouteErrorHandler(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
  setProcessLoginShellLookupForTest(undefined);
  await rm(workingDir, { recursive: true, force: true });
  safeRmHomeTree(CASES_DIR);
});

describe('Run waits for Claude too', () => {
  it('POST /api/sessions: the lookup has answered before the response, and the binary is found', async () => {
    const state = claudeOnlyInTheLoginShell();
    const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { workingDir, mode: 'claude' } });
    expect(res.statusCode).toBe(200);
    expect(state.done).toBe(1); // the route waited for the run
    expect(resolveCliBinDir('claude')).toBe('/shell-only/bin'); // the launch path's resolver finds it
    expect(state.runs).toBe(1);
  });

  it('POST /api/quick-start: the same', async () => {
    const state = claudeOnlyInTheLoginShell();
    const res = await app.inject({
      method: 'POST',
      url: '/api/quick-start',
      payload: { caseName: 'run-waits-claude', mode: 'claude' },
    });
    expect(res.statusCode).toBe(200);
    expect(state.done).toBe(1);
    expect(resolveCliBinDir('claude')).toBe('/shell-only/bin');
  });
});

describe('an attach to a remote session does not wait', () => {
  it('POST /api/sessions with attachRemoteSession needs no local binary: no lookup is awaited', async () => {
    const hosts = join(getDataDir(), 'remote-hosts.json');
    await mkdir(getDataDir(), { recursive: true });
    await writeFile(hosts, JSON.stringify([{ id: 'h-run-waits', label: 'Remote', host: '192.0.2.10', username: 'j' }]));
    try {
      const state = claudeOnlyInTheLoginShell();
      const res = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: {
          mode: 'claude',
          attachRemoteSession: { hostId: 'h-run-waits', remoteSessionName: 'codeman-abc12345' },
        },
      });
      expect(res.statusCode).toBe(200);
      expect(state.done).toBe(0); // answered without waiting for a local lookup
    } finally {
      await rm(hosts, { force: true });
    }
  });
});

describe('a remote attach of a pre-flighted mode waits at the gate, as the gate always ran for it', () => {
  it('POST /api/sessions with an external mode and attachRemoteSession: the lookup has answered before the response', async () => {
    const mode = 'codex';
    expect(getCli(mode)?.capabilities.external).toBe(true);
    const hosts = join(getDataDir(), 'remote-hosts.json');
    await mkdir(getDataDir(), { recursive: true });
    await writeFile(
      hosts,
      JSON.stringify([{ id: 'h-run-waits-ext', label: 'Remote', host: '192.0.2.11', username: 'j' }])
    );
    try {
      const state = { runs: 0, done: 0 };
      const runner = vi.fn(async (_f: string, args: string[]) => {
        state.runs += 1;
        const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
        await new Promise((r) => setTimeout(r, 50));
        state.done += 1;
        return names.map((n) => `${BEGIN} ${n}\n${END}`).join('\n');
      });
      setProcessLoginShellLookupForTest(
        createLoginShellLookup({
          shellPath: '/bin/bash',
          shellArgs: ['-i', '-l'],
          runCommand: runner,
          isExecutableFile: () => false,
        })
      );
      invalidateCliExecutableResolvers(['codex']);
      await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { mode, attachRemoteSession: { hostId: 'h-run-waits-ext', remoteSessionName: 'codeman-abc12346' } },
      });
      expect(state.runs).toBeGreaterThan(0);
      expect(state.done).toBe(state.runs); // every run it started had answered before the response
    } finally {
      await rm(hosts, { force: true });
    }
  });
});
