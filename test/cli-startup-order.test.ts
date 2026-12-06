/**
 * The server finishes the first login-shell lookup before it restores a session or listens, so a
 * CLI only the login shell knows is found by any resolver at its first ask afterwards, also by a
 * resolver built after the start, with no second shell run. Nothing real is spawned: the
 * process-wide lookup gets an injected runner.
 */
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCliExecutableResolver,
  createLoginShellLookup,
  createProductionCliResolverHost,
  setProcessLoginShellLookupForTest,
} from '../src/utils/cli-executable-resolver.js';
import { WebServer } from '../src/web/server.js';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';
const SHELL_MS = 200;

afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('server start order', () => {
  it('does not listen until the start-up lookup is done; a resolver built afterwards finds a shell-only agent at once', async () => {
    let server: WebServer | null = null;
    const listeningDuringRun: boolean[] = [];
    const runner = vi.fn(async (_f: string, args: string[]) => {
      const httpServer = (server as unknown as { app?: { server?: { listening?: boolean } } } | null)?.app?.server;
      listeningDuringRun.push(Boolean(httpServer?.listening));
      const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      await new Promise((r) => setTimeout(r, SHELL_MS));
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
    server = new WebServer(0, false, true, '127.0.0.1');
    try {
      await server.start();
      expect(runner).toHaveBeenCalledTimes(1);
      expect(listeningDuringRun).toEqual([false]); // the run happened before listen()
      // A resolver built after the start: the hint answers its first ask, no second run.
      const late = createCliExecutableResolver({ binary: 'agy', searchDirs: [] }, createProductionCliResolverHost());
      expect(late.resolve()).toMatchObject({ binaryPath: '/shell/bin/agy', source: 'login-shell' });
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await server.stop();
    }
  });

  it('awaits the lookup before the session restore and before listen() (source order)', () => {
    // The restore is skipped in test mode, so its place is pinned by the source.
    const src = readFileSync(resolvePath(import.meta.dirname, '../src/web/server.ts'), 'utf8');
    const start = src.indexOf('  async start(): Promise<void> {');
    const lookup = src.indexOf('await startCliAvailabilityLookup();', start);
    const restore = src.indexOf('await this.restoreMuxSessions();', start);
    const listen = src.indexOf('await this.app.listen(', start);
    expect(start).toBeGreaterThan(0);
    expect(lookup).toBeGreaterThan(start);
    expect(lookup).toBeLessThan(restore);
    expect(lookup).toBeLessThan(listen);
  });
});
