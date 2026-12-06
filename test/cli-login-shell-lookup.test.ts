/**
 * The login-shell step never runs on the caller's stack (cli-executable-resolver.ts).
 *
 * A page load asked every CLI, and each one the login shell had to look for spawned its own
 * interactive login shell SYNCHRONOUSLY: (missing CLIs) × (shell start-up) of blocked event loop.
 * Now the step reads a shared lookup that only runs shells and keeps a hint per binary; every
 * resolver keeps its whole policy (backoff, counter, install stamp, success for life).
 *
 * These tests drive the real resolver and the real lookup through an injected asynchronous runner,
 * an injected clock and an injected file predicate. Nothing real is ever spawned.
 */
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXEC_TIMEOUT_MS } from '../src/config/exec-timeout.js';
import {
  cliResolveRetryDelayMs,
  createCliExecutableResolver,
  createLoginShellLookup,
  createProductionCliResolverHost,
  invalidateCliExecutableResolvers,
  parseBatchLoginShellResult,
  setProcessLoginShellLookupFactoryForTest,
  setProcessLoginShellLookupForTest,
  settleCliLoginShellLookups,
  stopCliLoginShellLookups,
  settleLoginShellLookupWithin,
  type CandidateValidation,
  type CliResolverAsyncCommandOptions,
  type CliResolverHost,
  type LoginShellLookup,
  settleCliLoginShellLookupsWithOneRetry,
} from '../src/utils/cli-executable-resolver.js';

// spawn/execFileSync are spies that refuse to run anything: the hermeticity test proves nothing is
// started, and even a broken build of the code under test cannot reach a real login shell from here.
const { spawnSpy, execFileSyncSpy } = vi.hoisted(() => ({
  spawnSpy: vi.fn(() => {
    throw new Error('spawn must not run in this test file');
  }),
  execFileSyncSpy: vi.fn(() => {
    throw new Error('execFileSync must not run in this test file');
  }),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnSpy, execFileSync: execFileSyncSpy };
});

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';

const namesIn = (script: string) => [...script.matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);

/** What a real shell prints for this script, given where each binary is now. */
function shellOutput(script: string, where: Record<string, string>): string {
  return namesIn(script)
    .map((name) => [`${BEGIN} ${name}`, ...(where[name] ? [where[name]] : []), END].join('\n'))
    .join('\n');
}

/**
 * A world: where each binary is (mutable, as installs happen), which files exist, and an async
 * runner that answers from it after `delayMs`.
 */
function world(delayMs = 0) {
  const where: Record<string, string> = {};
  const files = new Set<string>();
  const calls: string[][] = [];
  const answered = { count: 0 }; // runs whose shell has answered
  const runner = vi.fn(async (_file: string, args: string[], options: CliResolverAsyncCommandOptions) => {
    const script = args[args.length - 1];
    calls.push(namesIn(script));
    // The shell answers `command -v` when it runs, not when it exits: an install during a run is
    // not in that run's answer.
    const answer = shellOutput(script, where);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      options.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      });
    });
    answered.count += 1;
    return answer;
  });
  const lookup = createLoginShellLookup({
    shellPath: '/bin/bash',
    shellArgs: ['-i', '-l'],
    runCommand: runner,
    isExecutableFile: (path) => files.has(path),
  });
  /** Put a binary where the shell finds it. */
  const install = (binary: string, path: string) => {
    where[binary] = path;
    files.add(path);
  };
  const uninstall = (binary: string) => {
    if (where[binary]) files.delete(where[binary]);
    delete where[binary];
  };
  return { where, files, calls, answered, runner, lookup, install, uninstall };
}

/** A resolver host that finds nothing on the PATH or in its dirs and reads `lookup` for the last step. */
function hostWith(
  lookup: LoginShellLookup,
  files: Set<string> = new Set(),
  installStamp?: () => number
): CliResolverHost {
  return {
    processPath: '/usr/bin',
    shellPath: '/bin/bash',
    shellArgs: ['-i', '-l'],
    findOnProcessPath: () => null,
    findInLoginShell: () => {
      throw new Error('the synchronous login-shell step must not run');
    },
    exists: (path) => files.has(path),
    installStamp,
    loginShellLookup: lookup,
  };
}

/** One turn of the event loop: a run starts on `setImmediate`. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * "Did not wait", by order of events instead of by the clock: the promise has settled by the
 * time a run could first start (a run starts on `setImmediate`), so it waited for no run.
 */
async function returnsBeforeARunCouldStart(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await nextTurn();
  const early = done;
  await promise;
  return early;
}

afterEach(() => {
  setProcessLoginShellLookupForTest(undefined);
  vi.useRealTimers();
});

describe('the login-shell step is asynchronous and batched', () => {
  it('N missing CLIs and a slow shell: resolve() returns at once, the event loop keeps running, ONE shell run', async () => {
    const binaries = ['agy', 'pi', 'grok', 'dsh', 'omp', 'copilot'];
    const w = world(300);
    const resolvers = binaries.map((binary) =>
      createCliExecutableResolver({ binary, searchDirs: [] }, hostWith(w.lookup))
    );

    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 5);
    try {
      const answers = resolvers.map((r) => r.resolve());
      expect(answers).toEqual(binaries.map(() => null)); // a miss for now, at once
      expect(w.runner).not.toHaveBeenCalled(); // nothing ran on the caller's stack
      await w.lookup.settle();
      expect(ticks).toBeGreaterThanOrEqual(20); // ~60 ticks in ~300 ms; a third of that for a slow machine, 0 if blocked
    } finally {
      clearInterval(ticker);
    }
    expect(w.runner).toHaveBeenCalledTimes(1);
    expect([...w.calls[0]].sort()).toEqual([...binaries].sort());
    expect(w.runner.mock.calls[0][2]).toMatchObject({ timeout: EXEC_TIMEOUT_MS, killSignal: 'SIGKILL' });
    expect(w.runner.mock.calls[0][1].slice(0, 3)).toEqual(['-i', '-l', '-c']);
  });

  it('a path a run reports reaches every resolver of that binary (per-CLI and registry alike)', async () => {
    const w = world();
    w.install('pi', '/shell/bin/pi');
    const perCli = createCliExecutableResolver({ binary: 'pi', searchDirs: [] }, hostWith(w.lookup));
    const registry = createCliExecutableResolver({ binary: 'pi', searchDirs: ['/opt/pi/bin'] }, hostWith(w.lookup));
    expect(perCli.resolve()).toBeNull();
    expect(registry.resolve()).toBeNull(); // the same turn: the same run
    await w.lookup.settle(['pi']);
    expect(w.runner).toHaveBeenCalledTimes(1);
    // Both counted a miss and sit in their backoff; the new hint bumped the generation.
    expect(perCli.resolve()).toMatchObject({ binaryPath: '/shell/bin/pi', source: 'login-shell' });
    expect(registry.resolve()).toMatchObject({ binaryPath: '/shell/bin/pi', source: 'login-shell' });
    expect(w.runner).toHaveBeenCalledTimes(1);
  });

  it('questions asked across microtasks in one turn of the event loop share one run', async () => {
    const w = world();
    w.lookup.request('pi');
    await Promise.resolve(); // a caller that awaits something already settled, then asks on
    await Promise.resolve();
    w.lookup.request('grok');
    await w.lookup.settle();
    expect(w.runner).toHaveBeenCalledTimes(1);
    expect([...w.calls[0]].sort()).toEqual(['grok', 'pi']);
  });

  it('a request while a run holding the binary is in flight goes into the next run', async () => {
    const w = world(30);
    w.lookup.request('grok');
    await nextTurn(); // run 1 in flight
    w.lookup.request('grok'); // the asker may know something run 1 started too early to see
    await w.lookup.settle(['grok']);
    expect(w.calls).toEqual([['grok'], ['grok']]);
  });

  it('a hint is re-checked at each read, and the same path again bumps nothing', async () => {
    const w = world();
    w.install('agy', '/shell/bin/agy');
    w.lookup.request('agy');
    await w.lookup.settle();
    expect(w.lookup.hint('agy')).toBe('/shell/bin/agy');
    const generationProbe = createCliExecutableResolver({ binary: 'agy', searchDirs: [] }, hostWith(w.lookup));
    expect(generationProbe.resolve()).toMatchObject({ binaryPath: '/shell/bin/agy' });
    w.lookup.request('agy'); // same path again: no bump, the cached resolver keeps its answer
    await w.lookup.settle();
    expect(generationProbe.resolve()).toMatchObject({ binaryPath: '/shell/bin/agy' });
    w.files.delete('/shell/bin/agy'); // the file goes away
    expect(w.lookup.hint('agy')).toBeNull();
  });
});

describe('a hint follows the last shell', () => {
  it('a shell that no longer reports a path drops the hint, even while the file still exists', async () => {
    const w = world();
    w.install('omp', '/shell/bin/omp');
    w.lookup.request('omp');
    await w.lookup.settle();
    expect(w.lookup.hint('omp')).toBe('/shell/bin/omp');
    delete w.where.omp; // off the login shell's PATH, the file left behind
    w.lookup.request('omp');
    await w.lookup.settle();
    expect(w.lookup.hint('omp')).toBeNull();
  });
});

describe('a run answers what was asked during it', () => {
  it('a run that fails as a whole changes no hint: unknown is not absent', async () => {
    let fail = false;
    const lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: vi.fn(async (_f: string, args: string[]) => {
        if (fail) throw new Error('login shell timed out after 5000ms');
        return shellOutput(args[args.length - 1], { omp: '/shell/bin/omp' });
      }) as never,
      isExecutableFile: (path) => path === '/shell/bin/omp',
    });
    lookup.request('omp');
    await lookup.settle();
    expect(lookup.hint('omp')).toBe('/shell/bin/omp');
    fail = true;
    lookup.request('omp');
    await lookup.settle();
    expect(lookup.hint('omp')).toBe('/shell/bin/omp');
    expect(lookup.failedBinaries()).toEqual(['omp']);
  });
});

describe('composed: the resolver keeps its policy, the lookup only runs shells', () => {
  it('a candidate the resolver refuses does not block the shell: the real agent at another path is found at the next retry', async () => {
    let clock = 1_000_000;
    const w = world();
    w.install('pi', '/rejected/pi'); // a squatter the identity probe refuses
    const validate = (path: string): CandidateValidation<undefined> => ({ accepted: path !== '/rejected/pi' });
    const pi = createCliExecutableResolver(
      { binary: 'pi', searchDirs: [], validateCandidate: validate, now: () => clock },
      hostWith(w.lookup)
    );
    expect(pi.resolve()).toBeNull();
    await w.lookup.settle();
    expect(pi.resolve()).toBeNull(); // the hint is the squatter: refused
    await w.lookup.settle();
    w.install('pi', '/installed/pi'); // the real agent, by hand, outside PATH and the dirs
    clock += cliResolveRetryDelayMs(1) + cliResolveRetryDelayMs(2);
    expect(pi.resolve()).toBeNull(); // due: the squatter again refused, a shell requested
    await w.lookup.settle();
    expect(pi.resolve()).toMatchObject({ binaryPath: '/installed/pi', source: 'login-shell' });
  });

  it('a squatter every ask refuses costs one extra run once, then nothing until the backoff ends', async () => {
    let clock = 1_000_000;
    const w = world();
    w.install('grok', '/squat/grok');
    const grok = createCliExecutableResolver(
      { binary: 'grok', searchDirs: [], now: () => clock, validateCandidate: () => ({ accepted: false }) },
      hostWith(w.lookup)
    );
    for (let i = 0; i < 5; i++) {
      expect(grok.resolve()).toBeNull();
      await w.lookup.settle();
    }
    // Run 1 reports the path (new: a bump), the resolver refuses it and asks again; run 2 reports
    // the same path: no bump, so the resolver stays inside its backoff and asks nothing more.
    expect(w.runner).toHaveBeenCalledTimes(2);
    clock += cliResolveRetryDelayMs(1);
    expect(grok.resolve()).toBeNull(); // due: one more run
    await w.lookup.settle();
    expect(w.runner).toHaveBeenCalledTimes(3);
  });

  it('a found path whose file is removed: a new resolver instance misses and one new run starts', async () => {
    const w = world();
    w.install('agy', '/shell/bin/agy');
    w.lookup.request('agy');
    await w.lookup.settle();
    const before = w.runner.mock.calls.length;
    w.uninstall('agy');
    const fresh = createCliExecutableResolver({ binary: 'agy', searchDirs: [] }, hostWith(w.lookup));
    expect(fresh.resolve()).toBeNull(); // not the deleted path
    await w.lookup.settle();
    expect(w.runner.mock.calls.length).toBe(before + 1);
  });

  it("an install right after a run is found at the resolver's next due call, never a window later", async () => {
    let clock = 1_000_000;
    const w = world();
    const omp = createCliExecutableResolver({ binary: 'omp', searchDirs: [], now: () => clock }, hostWith(w.lookup));
    for (let i = 0; i < 4; i++) {
      expect(omp.resolve()).toBeNull();
      await w.lookup.settle();
      clock += cliResolveRetryDelayMs(i + 1);
    }
    clock -= 1; // one millisecond before the resolver's deadline
    w.install('omp', '/shell/bin/omp'); // installed just after the last run
    expect(omp.resolve()).toBeNull(); // still inside the resolver's own backoff: no shell
    await w.lookup.settle();
    const runsBefore = w.runner.mock.calls.length;
    clock += 1; // the deadline
    expect(omp.resolve()).toBeNull(); // due: one shell requested
    await w.lookup.settle();
    expect(w.runner.mock.calls.length).toBe(runsBefore + 1);
    expect(omp.resolve()).toMatchObject({ binaryPath: '/shell/bin/omp' }); // found now, not 5 min later
  });

  it('an install-stamp change during a run: a second run happens and the agent is found', async () => {
    let clock = 1_000_000;
    let stamp = 1;
    const w = world(20);
    const host = hostWith(w.lookup, new Set(), () => stamp);
    const agy = createCliExecutableResolver({ binary: 'agy', searchDirs: [], now: () => clock }, host);
    expect(agy.resolve()).toBeNull(); // run 1 requested
    await nextTurn(); // run 1 in flight, it will find nothing
    w.install('agy', '/shell/bin/agy');
    stamp = 2; // the installer touched its marker
    expect(agy.resolve()).toBeNull(); // the stamp ends the backoff: request, into the next run
    await settleLoginShellLookupWithin(w.lookup, ['agy'], EXEC_TIMEOUT_MS); // waits for both runs
    expect(w.runner).toHaveBeenCalledTimes(2);
    expect(agy.resolve()).toMatchObject({ binaryPath: '/shell/bin/agy' });
  });

  it('a run reporting an old refused path does not answer a request made after an install during it', async () => {
    let clock = 1_000_000;
    let stamp = 1;
    const w = world(20);
    w.install('pi', '/rejected/pi'); // run 1 will report this squatter
    const pi = createCliExecutableResolver(
      {
        binary: 'pi',
        searchDirs: [],
        now: () => clock,
        validateCandidate: (path) => ({ accepted: path !== '/rejected/pi' }),
      },
      hostWith(w.lookup, new Set(), () => stamp)
    );
    expect(pi.resolve()).toBeNull(); // run 1 requested
    await nextTurn(); // run 1 in flight; its shell already answered /rejected/pi
    w.install('pi', '/installed/pi'); // the real agent goes in
    stamp = 2; // and the installer touches its marker
    expect(pi.resolve()).toBeNull(); // the stamp ends the backoff: a request for the next run
    await settleLoginShellLookupWithin(w.lookup, ['pi'], EXEC_TIMEOUT_MS); // the named waiter
    expect(w.runner).toHaveBeenCalledTimes(2); // run 1's old answer did not stand for run 2
    expect(pi.resolve()).toMatchObject({ binaryPath: '/installed/pi' }); // the action's ask
  });

  it('an invalidation during a run: the run is discarded, and a request after it is answered', async () => {
    const w = world(20);
    w.install('agy', '/shell/bin/agy');
    w.lookup.request('agy');
    await nextTurn(); // the run holding agy is in flight
    invalidateCliExecutableResolvers(['agy']); // an install, an edited entry
    await w.lookup.settle();
    expect(w.lookup.hint('agy')).toBeNull(); // the old run's answer was discarded
    w.lookup.request('agy');
    await w.lookup.settle(['agy']);
    expect(w.lookup.hint('agy')).toBe('/shell/bin/agy');
  });
});

describe('per resolver: at most one shell per backoff window, counted from the ask', () => {
  it('one request per due chain that ends in a miss, none inside the backoff, the window counted from the ask', async () => {
    let clock = 1_000_000;
    const lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: vi.fn(async (_f: string, args: string[]) => {
        clock += 1_000; // the shell takes a second
        return shellOutput(args[args.length - 1], {});
      }) as never,
      isExecutableFile: () => false,
    });
    const requests = vi.spyOn(lookup, 'request');
    const start = clock;
    const omp = createCliExecutableResolver({ binary: 'omp', searchDirs: [], now: () => clock }, hostWith(lookup));
    expect(omp.resolve()).toBeNull(); // at 0: due, one request
    await lookup.settle();
    clock = start + 30_000;
    expect(omp.resolve()).toBeNull(); // inside the 1-minute window: none
    clock = start + cliResolveRetryDelayMs(1); // 60 s after the ASK (59 s after the shell returned)
    expect(omp.resolve()).toBeNull(); // due: a second request
    await lookup.settle();
    expect(requests).toHaveBeenCalledTimes(2);
  });
});

describe('lookup failure modes: nothing found, the slot released, nothing unhandled', () => {
  const failing = (make: () => Promise<string>) =>
    createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: vi.fn(() => make()) as never,
      isExecutableFile: () => true,
    });

  it.each([
    ['a timeout (the runner rejects)', () => Promise.reject(Object.assign(new Error('timed out'), { killed: true }))],
    ['a non-zero exit', () => Promise.reject(new Error('login shell exited with 1'))],
    ['output without the markers', () => Promise.resolve('Welcome!\n/shell/bin/pi\n')],
  ])('%s', async (_what, make) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const lookup = failing(make);
      lookup.request('pi');
      lookup.request('grok');
      await lookup.settle();
      expect(lookup.hint('pi')).toBeNull();
      expect(lookup.hint('grok')).toBeNull();
      lookup.request('pi'); // the slot was released: a new run starts
      await lookup.settle();
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('parses each binary from its own complete block; odd lines and unterminated blocks are a miss', () => {
    const output = [
      'motd from a start-up file',
      `${BEGIN} pi`,
      '/shell/bin/pi',
      END,
      `${BEGIN} grok`,
      "alias grok='grok --fast'", // an alias, not a path
      END,
      `${BEGIN} omp`,
      'omp', // relative
      END,
      `${BEGIN} dsh`,
      '/shell/bin/not-dsh', // another name
      END,
      `${BEGIN} copilot`, // never closed (a shell cut off, or a block the cap beheaded)
      '/shell/bin/copilot',
    ].join('\n');
    expect(
      Object.fromEntries(parseBatchLoginShellResult(output, ['pi', 'grok', 'omp', 'dsh', 'copilot', 'agy']))
    ).toEqual({
      pi: '/shell/bin/pi',
      grok: null,
      omp: null,
      dsh: null,
      copilot: null,
      agy: null,
    });
  });

  it('a reported path that is not an executable file gives no hint', async () => {
    const w = world();
    w.where.pi = '/elsewhere/pi'; // reported, but not a file
    w.lookup.request('pi');
    await w.lookup.settle();
    expect(w.lookup.hint('pi')).toBeNull();
  });

  it('stop() kills a running lookup and drops what is pending: no new shell after it', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const w = world(10_000);
      w.lookup.request('pi');
      await nextTurn(); // run 1 (pi) in flight
      w.lookup.request('grok'); // pending for run 2
      w.lookup.stop();
      expect(w.runner.mock.calls[0][2].signal.aborted).toBe(true);
      await w.lookup.settle();
      await new Promise((r) => setTimeout(r, 30));
      expect(w.runner).toHaveBeenCalledTimes(1);
      w.lookup.request('omp');
      await nextTurn();
      expect(w.runner).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('an invalidation keeps a known agent known', () => {
  it('the kept hint answers a non-waiting ask; one refresh run; the same path bumps nothing', async () => {
    const w = world();
    setProcessLoginShellLookupForTest(w.lookup);
    w.install('claude', '/shell/bin/claude');
    const claude = createCliExecutableResolver({ binary: 'claude', searchDirs: [] }, hostWith(w.lookup));
    expect(claude.resolve()).toBeNull();
    await w.lookup.settle();
    expect(claude.resolve()).toMatchObject({ binaryPath: '/shell/bin/claude' }); // found at start-up
    invalidateCliExecutableResolvers(['claude']); // an edit of a custom entry that also names claude
    expect(claude.resolve()).toMatchObject({ binaryPath: '/shell/bin/claude' }); // still known, at once
    await w.lookup.settle(['claude']);
    expect(w.runner).toHaveBeenCalledTimes(2); // one refresh run
    const other = createCliExecutableResolver({ binary: 'claude', searchDirs: [] }, hostWith(w.lookup));
    expect(other.resolve()).toMatchObject({ binaryPath: '/shell/bin/claude' });
    expect(w.runner).toHaveBeenCalledTimes(2);
  });

  it('an install that moves the binary: the refresh replaces the path, and the resolvers follow', async () => {
    const w = world();
    setProcessLoginShellLookupForTest(w.lookup);
    w.install('pi', '/old/bin/pi');
    const pi = createCliExecutableResolver({ binary: 'pi', searchDirs: [] }, hostWith(w.lookup));
    pi.resolve();
    await w.lookup.settle();
    expect(pi.resolve()).toMatchObject({ binaryPath: '/old/bin/pi' });
    w.install('pi', '/new/bin/pi'); // the installer put it elsewhere; the old file is still there
    invalidateCliExecutableResolvers(['pi']);
    await w.lookup.settle(['pi']); // what the install route awaits before it responds
    expect(pi.resolve()).toMatchObject({ binaryPath: '/new/bin/pi' });
  });

  it('an invalidation for a binary with no hint requests nothing', async () => {
    const w = world();
    setProcessLoginShellLookupForTest(w.lookup);
    invalidateCliExecutableResolvers(['omp']);
    await nextTurn();
    await w.lookup.settle();
    expect(w.runner).not.toHaveBeenCalled();
  });
});

describe('the refresh after an invalidation: each outcome', () => {
  it('reports nothing: the hint is dropped with a bump, so a resolver that cached the kept hint lets go', async () => {
    const w = world();
    setProcessLoginShellLookupForTest(w.lookup);
    w.install('omp', '/shell/bin/omp');
    w.lookup.request('omp');
    await w.lookup.settle();
    invalidateCliExecutableResolvers(['omp']); // an edited entry; the refresh is owed
    const omp = createCliExecutableResolver({ binary: 'omp', searchDirs: [] }, hostWith(w.lookup));
    expect(omp.resolve()).toMatchObject({ binaryPath: '/shell/bin/omp' }); // took the kept hint, cached
    delete w.where.omp; // the shell no longer reports it; the file is still there
    await w.lookup.settle(['omp']);
    expect(w.lookup.hint('omp')).toBeNull();
    expect(omp.resolve()).toBeNull(); // let go of the kept hint
    await w.lookup.settle();
    expect(omp.resolve()).toBeNull(); // and stays unknown
  });

  it('fails as a whole: the kept hint stays and answers a first ask; the refresh is still owed', async () => {
    let fail = false;
    const where: Record<string, string> = { omp: '/shell/bin/omp' };
    const runner = vi.fn(async (_f: string, args: string[]) => {
      if (fail) throw new Error('login shell timed out after 5000ms');
      return shellOutput(args[args.length - 1], where);
    });
    const lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner as never,
      isExecutableFile: (path) => path === '/shell/bin/omp',
    });
    setProcessLoginShellLookupForTest(lookup);
    lookup.request('omp');
    await lookup.settle();
    fail = true;
    invalidateCliExecutableResolvers(['omp']);
    await lookup.settle(['omp']); // the refresh fails as a whole
    expect(lookup.failedBinaries()).toEqual(['omp']);
    const omp = createCliExecutableResolver({ binary: 'omp', searchDirs: [] }, hostWith(lookup));
    expect(omp.resolve()).toMatchObject({ binaryPath: '/shell/bin/omp' }); // found at its first ask
    // Still owed: the next completed run that reports nothing drops it with a bump.
    fail = false;
    delete where.omp;
    lookup.request('omp');
    await lookup.settle(['omp']);
    expect(omp.resolve()).toBeNull();
  });

  it('a waiting caller retries a failed refresh once; after two failures the previous answer stays', async () => {
    let failures = 0;
    const runner = vi.fn(async (_f: string, args: string[]) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('login shell timed out after 5000ms');
      }
      return shellOutput(args[args.length - 1], { omp: '/shell/bin/omp' });
    });
    const lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner as never,
      isExecutableFile: (path) => path === '/shell/bin/omp',
    });
    setProcessLoginShellLookupForTest(lookup);
    lookup.request('omp');
    await lookup.settle();
    failures = 1;
    invalidateCliExecutableResolvers(['omp']);
    await settleCliLoginShellLookupsWithOneRetry(['omp']);
    expect(runner).toHaveBeenCalledTimes(3); // the failed refresh, then its one retry
    expect(lookup.failedBinaries()).toEqual([]);
    failures = 3;
    invalidateCliExecutableResolvers(['omp']);
    await settleCliLoginShellLookupsWithOneRetry(['omp']);
    expect(runner).toHaveBeenCalledTimes(5); // two failures, no third run
    expect(lookup.hint('omp')).toBe('/shell/bin/omp'); // the previous answer stays
  });

  it('the limit, second sentence: the old file gone, the new one present: a non-waiting ask during the refresh misses, one after it finds', async () => {
    const w = world(30);
    setProcessLoginShellLookupForTest(w.lookup);
    w.install('pi', '/old/bin/pi');
    w.lookup.request('pi');
    await w.lookup.settle();
    w.uninstall('pi'); // the installer removed the old file...
    w.install('pi', '/new/bin/pi'); // ...and put the new one elsewhere
    invalidateCliExecutableResolvers(['pi']);
    const during = createCliExecutableResolver({ binary: 'pi', searchDirs: [] }, hostWith(w.lookup));
    expect(during.resolve()).toBeNull(); // the previous file is gone: "not found"
    await w.lookup.settle(['pi']);
    const after = createCliExecutableResolver({ binary: 'pi', searchDirs: [] }, hostWith(w.lookup));
    expect(after.resolve()).toMatchObject({ binaryPath: '/new/bin/pi' });
    expect(during.resolve()).toMatchObject({ binaryPath: '/new/bin/pi' }); // the bump reset its backoff
  });

  it('no bump without an invalidation: a hint a later run no longer confirms is dropped, and a resolver keeps what it found', async () => {
    const w = world();
    setProcessLoginShellLookupForTest(w.lookup);
    w.install('omp', '/shell/bin/omp');
    const omp = createCliExecutableResolver({ binary: 'omp', searchDirs: [] }, hostWith(w.lookup));
    omp.resolve();
    await w.lookup.settle();
    expect(omp.resolve()).toMatchObject({ binaryPath: '/shell/bin/omp' });
    delete w.where.omp; // off the shell's PATH, the file left behind
    w.lookup.request('omp');
    await w.lookup.settle();
    expect(w.lookup.hint('omp')).toBeNull();
    expect(omp.resolve()).toMatchObject({ binaryPath: '/shell/bin/omp' }); // kept for the process lifetime
  });
});

describe('a stop before the shared lookup exists', () => {
  it('a lookup created after a stop starts nothing', async () => {
    const w = world();
    setProcessLoginShellLookupFactoryForTest(() => w.lookup);
    stopCliLoginShellLookups(); // server stop before anything asked
    const agy = createCliExecutableResolver({ binary: 'agy', searchDirs: [] }, createProductionCliResolverHost());
    expect(agy.resolve()).toBeNull(); // the first ask creates the lookup, already stopped
    await nextTurn();
    await w.lookup.settle();
    expect(w.runner).not.toHaveBeenCalled();
  });
});

describe('the stated limit', () => {
  it('an agent installed by hand while the server runs: the first non-waiting ask after the backoff misses and requests, the next finds it', async () => {
    let clock = 1_000_000;
    const w = world();
    const agy = createCliExecutableResolver({ binary: 'agy', searchDirs: [], now: () => clock }, hostWith(w.lookup));
    expect(agy.resolve()).toBeNull(); // not installed: the start-up's ask
    await w.lookup.settle();
    w.install('agy', '/shell/bin/agy'); // installed by hand, only the login shell knows the place
    clock += cliResolveRetryDelayMs(1); // the backoff ends
    expect(agy.resolve()).toBeNull(); // the first ask after it (a page load, say): a miss, and a request
    expect(w.runner).toHaveBeenCalledTimes(1); // the request has not run yet
    await w.lookup.settle(); // the background lookup
    expect(w.runner).toHaveBeenCalledTimes(2);
    expect(agy.resolve()).toMatchObject({ binaryPath: '/shell/bin/agy' }); // the next ask finds it
  });
});

describe('the awaiting callers stay bounded', () => {
  it('waits for the run, and no longer than its bound when the shell hangs', async () => {
    vi.useFakeTimers();
    const hanging = vi.fn(() => new Promise<string>(() => {}));
    const lookup = createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: hanging as never,
      isExecutableFile: () => true,
    });
    lookup.request('pi');
    let done = false;
    const waiting = settleLoginShellLookupWithin(lookup, ['pi'], EXEC_TIMEOUT_MS).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(EXEC_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toBe(true);
  });

  it('the Run gate waits for a lookup that is due, then answers; inside the backoff it does not wait', async () => {
    const w = world(100);
    setProcessLoginShellLookupForTest(w.lookup);
    const { resolveCliLaunchError } = await import('../src/utils/cli-launcher.js');
    const error = await resolveCliLaunchError('omp');
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]).toContain('omp');
    expect(w.answered.count).toBe(1); // it waited for the run
    expect(error).toMatch(/not found/i); // nothing found: the ordinary message, after the lookup
    expect(await returnsBeforeARunCouldStart(resolveCliLaunchError('omp'))).toBe(true);
    expect(w.calls).toHaveLength(1);
  });
});

describe('vitest never spawns a real shell', () => {
  it('a production host without injection keeps the inert step, and settling does nothing', async () => {
    const resolver = createCliExecutableResolver(
      { binary: 'omp', searchDirs: ['/nowhere'] },
      createProductionCliResolverHost()
    );
    expect(resolver.resolve()).toBeNull();
    await settleCliLoginShellLookups(['omp'], 50);
    await nextTurn();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(execFileSyncSpy).not.toHaveBeenCalled();
  });
});

describe('settleCliForMode (the Run gate awaits it)', () => {
  it('waits for a due lookup; returns at once for a CLI with no binary and inside the backoff', async () => {
    const w = world(100);
    setProcessLoginShellLookupForTest(w.lookup);
    const { settleCliForMode } = await import('../src/utils/cli-resolver.js');

    expect(await returnsBeforeARunCouldStart(settleCliForMode('shell'))).toBe(true); // no binary to find
    expect(w.calls).toHaveLength(0);

    await settleCliForMode('copilot');
    expect(w.calls).toEqual([['copilot']]);
    expect(w.answered.count).toBe(1); // it waited for the run

    // The resolver is inside its backoff: no request, nothing to wait for.
    expect(await returnsBeforeARunCouldStart(settleCliForMode('copilot'))).toBe(true);
    expect(w.calls).toHaveLength(1);
  });

  it("for Claude it also asks Claude's own resolver (the version probe and the direct spawn read it)", async () => {
    const w = world(100);
    setProcessLoginShellLookupForTest(w.lookup);
    const { settleCliForMode, resolveCliBinDir } = await import('../src/utils/cli-resolver.js');
    expect(resolveCliBinDir('claude')).toBeNull(); // the registry's resolver: a miss, now in backoff
    await w.lookup.settle();
    const runs = w.calls.length;
    await settleCliForMode('claude'); // the registry's is in backoff; Claude's own is due
    expect(w.calls.length).toBe(runs + 1);
    expect(w.answered.count).toBe(runs + 1); // it waited for that run
  });

  it("the Run gate's launcher profile waits through its own resolver", () => {
    const read = (f: string) => readFileSync(resolvePath(import.meta.dirname, '..', f), 'utf8');
    expect(read('src/utils/cli-launcher.ts')).toMatch(/await profile\.settle\(\);/);
  });
});
