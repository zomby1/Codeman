/**
 * A scheduled run of a CLI with a launcher profile goes through the Run gate
 * (`resolveCliLaunchError()`), and the gate waits (bounded) for a login-shell lookup it leaves
 * pending, before the run builds its session. Ordinary scheduled runs do not enter the gate.
 * Nothing real is spawned: the process-wide lookup gets a held runner.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CronService, type CronDeps } from '../src/cron/cron-service.js';
import {
  createLoginShellLookup,
  invalidateCliExecutableResolvers,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
} from '../src/utils/cli-executable-resolver.js';
import { getCli } from '../src/config/cli-registry/registry.js';
import type { CronJob, CronJobRun } from '../src/types/cron.js';

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

afterEach(() => setProcessLoginShellLookupForTest(undefined));

function makeService() {
  const jobs: Record<string, CronJob> = {};
  const runs: Record<string, CronJobRun> = {};
  const store = {
    getCronJobs: () => jobs,
    getCronJob: (id: string) => jobs[id] ?? null,
    setCronJob: (id: string, j: CronJob) => void (jobs[id] = j),
    removeCronJob: (id: string) => void delete jobs[id],
    getCronJobRuns: () => runs,
    setCronJobRun: (id: string, r: CronJobRun) => void (runs[id] = r),
    removeCronJobRun: (id: string) => void delete runs[id],
    incrementSessionsCreated: vi.fn(),
  };
  // The first step after the gate: called only once the gate has answered.
  const getGlobalNiceConfig = vi.fn(async () => {
    throw new Error('stop here: no session in this test');
  });
  const deps = {
    store,
    broadcast: vi.fn(),
    sessions: new Map(),
    cleanupSession: vi.fn(),
    getGlobalNiceConfig,
  } as unknown as CronDeps;
  return { service: new CronService(deps), getGlobalNiceConfig };
}

describe('a launcher-profile scheduled run waits at the gate', () => {
  it('the run does not go on while the lookup is held, and goes on after it answers', async () => {
    expect(getCli('deepseek')?.discovery.launcherProfile).toBeDefined();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const runner = vi.fn(async (_f: string, args: string[], _o: CliResolverAsyncCommandOptions) => {
      const names = [...args[args.length - 1].matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
      await held;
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
    invalidateCliExecutableResolvers(['dsh']); // its resolvers are due, as after their backoff
    const { service, getGlobalNiceConfig } = makeService();
    const workingDir = mkdtempSync(join(tmpdir(), 'codeman-cron-ds-'));
    let settled = false;
    let running: Promise<CronJobRun | null> | undefined;
    try {
      const job = service.createJob({
        name: 'ds',
        agentType: 'deepseek',
        workingDir,
        promptMode: 'inline_text',
        promptText: 'hello',
        inputMode: 'typed',
        scheduleType: 'interval',
        intervalMinutes: 10,
        enabled: true,
        concurrencyPolicy: 'warn_only',
      });
      running = service.runNow(job.id).then((run) => {
        settled = true;
        return run;
      });
      await vi.waitFor(() => expect(runner).toHaveBeenCalled());
      await new Promise((r) => setImmediate(r));
      expect(settled).toBe(false); // the run is waiting at the gate
      expect(getGlobalNiceConfig).not.toHaveBeenCalled(); // nothing after the gate has run
      release();
      const run = await running;
      expect(run?.status).toBe('failed'); // dsh is not installed: the gate's own message
      expect(run?.errorMessage).toMatch(/dsh|DeepSeek/i);
    } finally {
      release(); // never leave a held runner behind, also when an assertion failed
      await running?.catch(() => {});
      rmSync(workingDir, { recursive: true, force: true });
    }
  });
});
