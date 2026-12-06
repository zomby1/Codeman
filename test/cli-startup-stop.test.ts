/**
 * A stop() while start() waits for the start-up CLI lookup: the lookup is aborted, and start()
 * goes no further: it restores nothing and does not listen. Nothing real is spawned.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLoginShellLookup,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../src/utils/cli-executable-resolver.js';
import { WebServer } from '../src/web/server.js';

afterEach(() => setProcessLoginShellLookupForTest(undefined));

describe('stop during the start-up lookup', () => {
  it('start() does not go on to restore or listen', async () => {
    let started!: () => void;
    const runStarted = new Promise<void>((r) => (started = r));
    const runner = vi.fn(
      (_f: string, _a: string[], options: CliResolverAsyncCommandOptions) =>
        new Promise<string>((_resolve, reject) => {
          started();
          options.signal.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    setProcessLoginShellLookupForTest(
      createLoginShellLookup({
        shellPath: '/bin/bash',
        shellArgs: ['-i', '-l'],
        runCommand: runner,
        isExecutableFile: () => false,
      })
    );
    const server = new WebServer(0, false, true, '127.0.0.1');
    const app = (server as unknown as { app: { listen: (...a: unknown[]) => unknown } }).app;
    const listen = vi.spyOn(app, 'listen');
    const restore = vi.spyOn(server as unknown as { restoreMuxSessions: () => Promise<unknown> }, 'restoreMuxSessions');
    const starting = server.start();
    try {
      await runStarted; // start() is waiting for the lookup
    } finally {
      await server.stop();
      await starting;
    }
    expect(runner.mock.calls[0][2].signal.aborted).toBe(true);
    expect(listen).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });
});
