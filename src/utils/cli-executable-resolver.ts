/**
 * @fileoverview Shared CLI executable resolution for the per-CLI resolvers.
 *
 * One lookup chain behind all seven *-cli-resolver modules (claude, opencode,
 * codex, gemini, antigravity, pi, grok): the server process PATH first, then the
 * CLI's common install directories in order, then — last, because it is the
 * only step that spawns anything — an interactive login shell, which is what
 * finds nvm/Homebrew/user-npm installs when Codeman runs as a systemd/launchd
 * service with a minimal PATH (launchd hands a job `/usr/bin:/bin:/usr/sbin:/sbin`).
 *
 * Caching is asymmetric, same shape as `resolveClaudeCliVersion` in
 * claude-cli-resolver.ts: a successful resolution is cached for the process
 * lifetime, a MISS is negative-cached and retried only after a doubling backoff
 * (`cliResolveRetryDelayMs`). The callers are request-facing (the page render,
 * the per-CLI status endpoints in system-routes.ts, the availability gates in
 * session-routes.ts, and tmux-manager's spawn path).
 *
 * ⚠️ The login-shell step never runs on the caller's stack. An interactive login
 * shell can take seconds to start (and its start-up files can do anything, network
 * calls included), and the page render asks every CLI: one synchronous shell per
 * missing CLI blocked the whole server for (missing CLIs) × (shell start-up) on a
 * page load. In production the step reads a shared `LoginShellLookup` instead: the
 * path the last shell reported for the binary (a hint, re-checked at each read), or,
 * when there is none or this resolver refuses it, a miss NOW and a request for a
 * shell. Everything requested in one turn of the event loop shares ONE asynchronous
 * shell. A run that reports a new path bumps the binary's invalidation generation, so
 * every resolver of it (each per-CLI module's and the registry's in cli-resolver.ts)
 * re-runs its chain on its next call. The lookup has no policy of its own: the backoff,
 * the failure counter, the install stamp and the success cached for life are this
 * resolver's alone. A resolver requests at most one shell per backoff window, where it
 * ran at most one in the synchronous step; the window now starts when the resolver asks,
 * not when the shell returns. A newly reported path that a resolver's validation refuses
 * costs one more run, once, and starts that resolver's backoff again from its first step.
 * The server finishes the first lookup before it restores a session or serves a request
 * (`startCliAvailabilityLookup()`, cli-installed-probes.ts; one retry if that run failed as a
 * whole), so after a start-up lookup that succeeded a CLI only the login shell knows is found
 * by any resolver at its first ask. A run that fails as a whole changes no hint. An
 * invalidation (an install, an edited entry) keeps the hint and requests a refresh run, so a
 * known agent does not turn unknown while its file is still there; the refresh keeps,
 * replaces or drops the hint (see `LoginShellLookup.refresh`). After that only these callers
 * wait, each wait bounded by `EXEC_TIMEOUT_MS`, all before a session exists: the Run gate
 * (`resolveCliLaunchError()`, through `askAndSettleCliLookup()`) wherever it is called, which is
 * the two session-creation routes for a mode it pre-flights (an external CLI, a remote attach of
 * one included) and the scheduler for a CLI with a launcher profile; next to it, the creation
 * routes' own wait for the modes the gate does not pre-flight, skipped for a remote attach of
 * such a mode; the availability map in its waiting form (the Settings list, MCP sync, the
 * local-model facts and install re-check); and the routes that invalidate, at their end, with
 * one retry of a failed refresh (`settleCliLoginShellLookupsWithOneRetry()`). Every other caller
 * asks and takes the answer, as before.
 * The stated limit: an agent installed by hand while the server runs, into a place only the
 * login shell knows, is found by a lookup that the first ask after the resolver's backoff
 * starts; any first use other than those waits misses that once, and a later
 * use, after that lookup has completed, finds it. And while the lookup that follows an
 * install or an edit inside Codeman runs, a use that does not wait gets the previous answer,
 * or "not found" when the previous file is gone; if that lookup fails as a whole, also at its
 * one retry, the previous answer stays in use. A host built with an injected synchronous
 * `runCommand` (the tests) keeps the old step.
 *
 * One thing ends a backoff early: `install.sh` touches `CLI_INSTALLED_MARKER` in
 * the data dir when it has installed a CLI, because Run reads this same answer, so
 * "Run fails, add the agent, Run again" would otherwise fail twice. The check is
 * one `stat` of that file, inside the backoff branch, so a resolved CLI never pays
 * for it. It is deliberately not a re-walk of PATH during the backoff: that would
 * put a synchronous stat of every PATH entry on the request path, where one dead
 * network mount freezes the server (#516), and execute candidates that were
 * already refused. A CLI installed some other way waits out the backoff as before.
 *
 * Test hermeticity: under vitest (`process.env.VITEST`) the production host
 * short-circuits — IO primitives that were not injected become inert stubs, so
 * a suite can never scan the machine's PATH or spawn login shells (the same
 * rule as `IS_TEST_MODE` in tmux-manager and the VITEST gate in
 * `getClaudeCliVersion`). Tests opt back in through the injection hooks
 * (`runCommand`/`isExecutableFile` fakes do no real IO by construction) or, for
 * fixtures that need the real filesystem predicate against their own temp
 * files, via `allowRealIoUnderVitest`.
 *
 * @module utils/cli-executable-resolver
 */

import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { EXEC_TIMEOUT_MS } from '../config/exec-timeout.js';
import { dataPath } from '../config/instance.js';
import { loginShellArgs, resolveLocalShell } from './shell-resolver.js';

const SAFE_BINARY_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const LOGIN_SHELL_BEGIN_MARKER = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const LOGIN_SHELL_END_MARKER = '__CODEMAN_CLI_RESOLVE_END__';
/** Maximum rendered length of each bounded diagnostic field, excluding its label. */
const DIAGNOSTIC_FIELD_MAX_LENGTH = 1024;

/**
 * The file `install.sh` touches in the data dir once it has installed a CLI (`mark_cli_installed`).
 * Its mtime is all that is read; test/install-sh-invariants.test.ts pins the name on both sides.
 */
export const CLI_INSTALLED_MARKER = 'cli-installed';

/** First retry window after a full-chain resolution miss. */
const RESOLVE_RETRY_BASE_MS = 60_000;
/**
 * Ceiling for the doubling backoff. Deliberately shorter than the 15min cap on
 * the claude version probe: that one is cosmetic, while this gates the Run
 * flow, and "installing a CLI while the server is running is picked up without
 * a restart" should stay true within minutes.
 */
const RESOLVE_RETRY_MAX_MS = 5 * 60_000;

/**
 * How long to wait before re-running the resolution chain after `failures`
 * consecutive misses: 1min, 2min, 4min… capped at 5min. Mirrors
 * `claudeVersionRetryDelayMs` in claude-cli-resolver.ts. Exported for tests.
 */
export function cliResolveRetryDelayMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(RESOLVE_RETRY_BASE_MS * 2 ** (failures - 1), RESOLVE_RETRY_MAX_MS);
}

export type CliResolutionSource = 'process-path' | 'common-directory' | 'login-shell';

export interface CliResolutionDiagnostics {
  binary: string;
  processPath: string;
  shellPath: string;
  shellArgs: string[];
  searchDirs: string[];
}

export interface CliResolverHost {
  processPath: string;
  shellPath: string;
  shellArgs: string[];
  findOnProcessPath(binary: string): string | null;
  /** The old synchronous login-shell step, used only when `loginShellLookup` is absent. */
  findInLoginShell(binary: string): string | null;
  exists(path: string): boolean;
  /** A number that changes when the installer has installed a CLI; 0 when it never did. */
  installStamp?(): number;
  /** The asynchronous, shared login-shell step (see the @fileoverview). */
  loginShellLookup?: LoginShellLookup;
}

export interface CandidateValidation<T> {
  accepted: boolean;
  metadata?: T;
}

export interface CliResolution<T = undefined> {
  binaryPath: string;
  directory: string;
  source: CliResolutionSource;
  metadata?: T;
}

export interface CliExecutableResolver<T = undefined> {
  resolve(): CliResolution<T> | null;
  diagnostics(): CliResolutionDiagnostics;
}

export interface CliResolverCommandOptions {
  encoding: 'utf8';
  timeout: number;
  stdio: ['ignore', 'pipe', 'ignore'];
  killSignal: 'SIGKILL';
}

export type CliResolverCommandRunner = (file: string, args: string[], options: CliResolverCommandOptions) => string;

export interface CliResolverAsyncCommandOptions {
  timeout: number;
  killSignal: 'SIGKILL';
  /** Aborted on server stop: the child is killed. */
  signal: AbortSignal;
}

/** Resolves with the child's stdout on exit code 0; rejects on anything else (timeout, signal, non-zero). */
export type CliResolverAsyncCommandRunner = (
  file: string,
  args: string[],
  options: CliResolverAsyncCommandOptions
) => Promise<string>;

export interface ProductionCliResolverHostOptions {
  processPath?: string;
  shellPath?: string;
  shellArgs?: string[];
  runCommand?: CliResolverCommandRunner;
  /**
   * Gives the host its OWN asynchronous login-shell lookup with this runner (tests). Without it
   * a production host shares the process-wide lookup, and a host with an injected synchronous
   * `runCommand`, or any host under vitest, keeps the old synchronous step.
   */
  runCommandAsync?: CliResolverAsyncCommandRunner;
  /** Share this lookup (tests that need two resolvers of one binary on one lookup). */
  loginShellLookup?: LoginShellLookup;
  isExecutableFile?: (path: string) => boolean;
  /** Where the installer's marker is. Defaults to `CLI_INSTALLED_MARKER` in the data dir. */
  installMarkerPath?: string;
  /**
   * Test-only escape hatch: keep the REAL IO primitives even under vitest.
   * For tests that exercise `isExecutableRegularFile` against their own temp
   * fixtures. Such a test must still inject `runCommand` if it can reach the
   * login-shell step, or it would spawn a real interactive shell.
   */
  allowRealIoUnderVitest?: boolean;
}

/** An executable regular file. Exported for `codeman doctor`, which must judge a candidate the same way. */
export function isExecutableRegularFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseLoginShellResult(output: string, binary: string): string | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const begin = lines.indexOf(LOGIN_SHELL_BEGIN_MARKER);
  if (begin === -1) return null;
  const end = lines.indexOf(LOGIN_SHELL_END_MARKER, begin + 1);
  if (end === -1) return null;

  for (const candidate of lines.slice(begin + 1, end)) {
    if (isAbsolute(candidate) && basename(candidate) === binary) return candidate;
  }
  return null;
}

function loginShellCommand(binary: string): string {
  return [
    `printf '%s\\n' '${LOGIN_SHELL_BEGIN_MARKER}'`,
    `command -v -- ${binary}`,
    `printf '%s\\n' '${LOGIN_SHELL_END_MARKER}'`,
  ].join('; ');
}

/** Cap on what one lookup shell's stdout may hold; the TAIL is kept, since the markers come last. */
const LOGIN_SHELL_OUTPUT_MAX = 256 * 1024;
/** After the shell exits, how long to wait for the rest of what it wrote before taking what was read. */
const LOGIN_SHELL_DRAIN_MS = 100;

/**
 * The production runner: `spawn`, no stdin, stderr dropped, the tail of stdout kept.
 *
 * ⚠️ It settles on the SHELL's exit, never on the stdout pipe's `'close'`: the pipe ends only when
 * every process that inherited it is gone, so a start-up file that leaves a background process
 * (or a foreground command that outlives a killed shell) would hold the run open for as long as
 * that process lives, a daemon for good. On `'exit'` it waits `LOGIN_SHELL_DRAIN_MS` at most for
 * the pipe to end, then destroys it. Its own timer kills the shell at `options.timeout`, and an
 * abort (server stop) kills it at once; both reject without waiting for anything. Grandchildren
 * are not killed, as the synchronous step never killed them either.
 */
export function spawnCollectStdout(
  file: string,
  args: string[],
  options: CliResolverAsyncCommandOptions
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new Error('login shell lookup aborted'));
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
      reject(err);
      return;
    }
    let out = '';
    let settled = false;
    let drainTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      try {
        child.kill(options.killSignal);
      } catch {
        /* already gone */
      }
    };
    const onAbort = () => {
      kill();
      finish(new Error('login shell lookup aborted'));
    };
    const timer = setTimeout(() => {
      kill();
      finish(new Error(`login shell timed out after ${options.timeout}ms`));
    }, options.timeout);
    function finish(error: Error | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      options.signal.removeEventListener('abort', onAbort);
      child.stdout?.destroy();
      if (error) reject(error);
      else resolve(out);
    }
    options.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
      if (out.length > LOGIN_SHELL_OUTPUT_MAX) out = out.slice(-LOGIN_SHELL_OUTPUT_MAX);
    });
    child.stdout?.on('error', () => {
      /* destroyed after the shell exited: nothing more to read */
    });
    child.on('error', (err) => finish(err));
    child.on('exit', (code, signal) => {
      if (settled) return; // after the timeout or an abort: nothing left to drain
      const done = () => finish(code === 0 ? null : new Error(`login shell exited with ${code ?? signal}`));
      if (!child.stdout || child.stdout.readableEnded) {
        done();
        return;
      }
      child.stdout.once('end', done);
      drainTimer = setTimeout(done, LOGIN_SHELL_DRAIN_MS);
    });
  });
}

/**
 * The login-shell step, shared per binary and asynchronous (see the @fileoverview).
 *
 * It has NO policy of its own: no failure counter, no clock, no backoff, no install stamp. Every
 * resolver keeps all of that, as before. The lookup only runs shells and remembers, per binary,
 * the last path a shell reported (a HINT) and whether the binary is pending or in a run.
 *
 * - `hint(binary)` returns that path only if it is still an executable file, checked at this read
 *   (a hint for a file that is gone is dropped). It schedules nothing.
 * - `request(binary)` puts the binary into the next run, also when a run that holds it is in
 *   flight: the asker may know something that run started too early to see (an install, the
 *   installer's stamp, an invalidation).
 * - Everything requested before the event loop turns goes into ONE shell run. A run's result,
 *   per binary: generation changed meanwhile, discarded; a path different from the hint, stored
 *   and the generation bumped (every resolver re-runs its chain); the same path as the hint,
 *   nothing; nothing found, the hint dropped (with a bump when an invalidation came since the
 *   hint was stored, see `refresh`). A run that fails as a whole (timeout, non-zero exit, spawn
 *   error) changes no hint: unknown is not absent. A run never takes anything out of pending:
 *   what it reports was seen before a request made during it, so that request gets the next
 *   run.
 * - `settle()` waits while a run is in flight or anything is pending; with names, while one of
 *   them is. It requests nothing.
 */
export interface LoginShellLookup {
  hint(binary: string): string | null;
  request(binary: string): void;
  settle(binaries?: readonly string[]): Promise<void>;
  /**
   * An install or an edited entry: request a refresh run for each of these binaries that has a
   * hint, and keep the hint until a completed run that started after this answers. That run
   * keeps it (the same path), replaces it with a bump (another path), or drops it with a bump
   * (nothing reported), so a resolver that cached the kept hint meanwhile lets go of it. A run
   * that fails as a whole changes no hint, and the refresh stays owed. A binary without a hint
   * gets nothing: its resolvers request when their chain misses.
   */
  refresh(binaries: readonly string[]): void;
  /**
   * The binaries whose last run failed as a whole (timeout, crash). A run that fails marks each
   * of its binaries; a completed run clears the mark of each of its binaries and of no other.
   */
  failedBinaries(): readonly string[];
  /** Kill a running lookup shell and start nothing new (server stop). */
  stop(): void;
}

export interface LoginShellLookupOptions {
  shellPath: string;
  shellArgs: string[];
  runCommand: CliResolverAsyncCommandRunner;
  isExecutableFile: (path: string) => boolean;
}

function batchLoginShellCommand(binaries: readonly string[]): string {
  return binaries
    .map((binary) =>
      [
        `printf '%s\\n' '${LOGIN_SHELL_BEGIN_MARKER} ${binary}'`,
        `command -v -- ${binary}`,
        `printf '%s\\n' '${LOGIN_SHELL_END_MARKER}'`,
      ].join('; ')
    )
    .join('; ');
}

/**
 * Each binary's block, by name. A block counts only with its end marker (as the single-binary
 * parse required): a block the output cap beheaded, or one a shell never finished, is a miss.
 * Inside it, the first absolute line whose basename is the binary's name.
 */
export function parseBatchLoginShellResult(output: string, binaries: readonly string[]): Map<string, string | null> {
  const wanted = new Set(binaries);
  const found = new Map<string, string | null>(binaries.map((binary) => [binary, null]));
  let current: string | null = null;
  let candidate: string | null = null;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith(`${LOGIN_SHELL_BEGIN_MARKER} `)) {
      const name = line.slice(LOGIN_SHELL_BEGIN_MARKER.length + 1);
      current = wanted.has(name) ? name : null;
      candidate = null;
    } else if (line === LOGIN_SHELL_END_MARKER) {
      if (current && candidate && found.get(current) === null) found.set(current, candidate);
      current = null;
      candidate = null;
    } else if (current && !candidate && isAbsolute(line) && basename(line) === current) {
      candidate = line;
    }
  }
  return found;
}

export function createLoginShellLookup(options: LoginShellLookupOptions): LoginShellLookup {
  const hints = new Map<string, string>();
  /** Binaries invalidated since their hint was stored: the next completed run settles them. */
  const refreshOwed = new Set<string>();
  const pending = new Set<string>();
  const inRun = new Set<string>();
  let running: Promise<void> | null = null;
  let kickQueued = false;
  let abort: AbortController | null = null;
  let stopped = false;
  const failedLast = new Set<string>();

  const run = (): Promise<void> | null => {
    if (running || pending.size === 0 || stopped) return running;
    const binaries = [...pending];
    pending.clear();
    for (const binary of binaries) inRun.add(binary);
    const generations = new Map(binaries.map((binary) => [binary, binaryGenerations.get(binary) ?? 0]));
    const controller = new AbortController();
    abort = controller;
    running = (async () => {
      let found: Map<string, string | null> | null = null;
      try {
        const output = await options.runCommand(
          options.shellPath,
          [...options.shellArgs, '-c', batchLoginShellCommand(binaries)],
          { timeout: EXEC_TIMEOUT_MS, killSignal: 'SIGKILL', signal: controller.signal }
        );
        found = parseBatchLoginShellResult(output, binaries);
      } catch {
        found = null; // the whole run failed: nothing found
      }
      for (const binary of binaries) {
        if (found) failedLast.delete(binary);
        else failedLast.add(binary);
      }
      // A run that failed as a whole says nothing about any binary: unknown is not absent. No
      // hint changes, and an owed refresh stays owed.
      if (!found) return;
      for (const binary of binaries) {
        // Invalidated while the run was in flight: what it found belongs to the old state.
        if ((binaryGenerations.get(binary) ?? 0) !== generations.get(binary)) continue;
        const candidate = found.get(binary) ?? null;
        const path = candidate && options.isExecutableFile(candidate) ? candidate : null;
        const owed = refreshOwed.delete(binary);
        if (!path) {
          // Reported nothing. After an invalidation, a resolver may have cached the kept hint
          // since: the bump makes it let go. Without one, a resolver that found the binary keeps
          // it for the process lifetime, as before, so no bump.
          hints.delete(binary);
          if (owed) bumpBinaryGeneration(binary);
        } else if (path !== hints.get(binary)) {
          hints.set(binary, path);
          bumpBinaryGeneration(binary);
        }
      }
    })()
      .catch(() => {
        /* nothing above throws past its own catch; never an unhandled rejection */
      })
      .finally(() => {
        for (const binary of binaries) inRun.delete(binary);
        if (abort === controller) abort = null;
        running = null;
        if (pending.size > 0) kick();
      });
    return running;
  };
  // Batch everything asked for before the event loop turns, including callers that ask again
  // after awaiting something already settled (microtasks): a microtask would start the run
  // between them.
  const kick = () => {
    if (kickQueued || stopped) return;
    kickQueued = true;
    setImmediate(() => {
      kickQueued = false;
      void run();
    });
  };

  return {
    hint(binary) {
      const path = hints.get(binary);
      if (!path) return null;
      if (options.isExecutableFile(path)) return path;
      hints.delete(binary); // the file is gone: the next request looks again
      return null;
    },
    request(binary) {
      if (stopped || !SAFE_BINARY_NAME.test(binary)) return;
      pending.add(binary);
      kick();
    },
    async settle(binaries) {
      const waiting = () =>
        binaries
          ? binaries.some((binary) => pending.has(binary) || inRun.has(binary))
          : running !== null || pending.size > 0;
      while (waiting()) {
        const step = running ?? run();
        // Nothing running and nothing to start: never spin on resolved promises.
        if (!step) break;
        await step;
      }
    },
    refresh(binaries) {
      for (const binary of binaries) {
        if (!hints.has(binary)) continue;
        refreshOwed.add(binary);
        this.request(binary);
      }
    },
    failedBinaries() {
      return [...failedLast];
    },
    stop() {
      stopped = true;
      pending.clear();
      abort?.abort();
    },
  };
}

function readInstallStamp(markerPath?: string): number {
  try {
    return statSync(markerPath ?? dataPath(CLI_INSTALLED_MARKER)).mtimeMs;
  } catch {
    return 0;
  }
}

/** The process-wide lookup every production host shares; null under vitest (nothing real may spawn). */
let sharedLoginShellLookup: LoginShellLookup | null = null;
/** Set by `stopCliLoginShellLookups()`: a lookup created afterwards starts nothing. */
let lookupsStopped = false;
/** Test seams: a lookup that stands in for the process-wide one, or a factory that builds it on first use. */
let processLookupForTest: LoginShellLookup | undefined;
let processLookupFactoryForTest: (() => LoginShellLookup) | undefined;

/** Tests only: make `lookup` the process-wide login-shell lookup (`undefined` restores the default). */
export function setProcessLoginShellLookupForTest(lookup: LoginShellLookup | undefined): void {
  processLookupForTest = lookup;
  processLookupFactoryForTest = undefined;
  sharedLoginShellLookup = null;
  lookupsStopped = false;
}

/** Tests only: build the process-wide lookup with `factory` at its first use, as production does. */
export function setProcessLoginShellLookupFactoryForTest(factory: () => LoginShellLookup): void {
  processLookupForTest = undefined;
  processLookupFactoryForTest = factory;
  sharedLoginShellLookup = null;
  lookupsStopped = false;
}

function processLoginShellLookup(): LoginShellLookup | null {
  if (processLookupForTest) return processLookupForTest;
  if (process.env.VITEST && !processLookupFactoryForTest) return null;
  if (!sharedLoginShellLookup) {
    sharedLoginShellLookup = processLookupFactoryForTest ? processLookupFactoryForTest() : createProcessLookup();
    if (lookupsStopped) sharedLoginShellLookup.stop(); // the server stopped before its first ask
  }
  return sharedLoginShellLookup;
}

function createProcessLookup(): LoginShellLookup {
  const shellPath = resolveLocalShell();
  return createLoginShellLookup({
    shellPath,
    shellArgs: loginShellArgs(shellPath).trim().split(/\s+/).filter(Boolean),
    runCommand: spawnCollectStdout,
    isExecutableFile: isExecutableRegularFile,
  });
}

/**
 * Wait, at most `withinMs`, for the shared login-shell lookups of `binaries` (or of everything
 * scheduled, when omitted) to finish. For the few callers a momentary miss would mislead (see
 * the @fileoverview). Never rejects; returns at once under vitest.
 */
export async function settleCliLoginShellLookups(
  binaries?: readonly string[],
  withinMs: number = EXEC_TIMEOUT_MS
): Promise<void> {
  const lookup = processLoginShellLookup();
  if (!lookup) return;
  await settleLoginShellLookupWithin(lookup, binaries, withinMs);
}

/** `lookup.settle(binaries)`, but at most `withinMs`; never rejects. */
export async function settleLoginShellLookupWithin(
  lookup: LoginShellLookup,
  binaries: readonly string[] | undefined,
  withinMs: number
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    lookup.settle(binaries).catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, withinMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * The waiting form, for Run and the waiting availability map (see the @fileoverview):
 * ask through the SAME resolver the action reads afterwards (`ask`, true when
 * found; per-CLI modules and the registry are separate instances with separate clocks), and when
 * that left a login-shell lookup of `binaries` pending or running, wait for it (bounded). The
 * caller then asks again. A resolver still inside its backoff requests nothing, so nothing waits
 * unless a lookup of those binaries is already pending or running.
 */
export async function askAndSettleCliLookup(
  binaries: readonly string[],
  ask: () => boolean,
  withinMs: number = EXEC_TIMEOUT_MS
): Promise<void> {
  if (ask()) return;
  await settleCliLoginShellLookups(binaries, withinMs);
}

/** Server stop: kill a lookup shell that is still running. */
export function stopCliLoginShellLookups(): void {
  lookupsStopped = true; // also for a lookup not created yet
  (processLookupForTest ?? sharedLoginShellLookup)?.stop();
}

export function createProductionCliResolverHost(options: ProductionCliResolverHostOptions = {}): CliResolverHost {
  const shellPath = options.shellPath ?? resolveLocalShell();
  const shellArgs = options.shellArgs ?? loginShellArgs(shellPath).trim().split(/\s+/).filter(Boolean);
  const processPath = options.processPath ?? process.env.PATH ?? '';
  // Hermeticity gate (see @fileoverview): under vitest, any IO primitive the
  // caller did not inject is replaced by an inert stub. The suites must never
  // depend on — or execute — whatever happens to be installed on the machine
  // running them, and route tests hitting the per-CLI status endpoints would
  // otherwise scan the real PATH and spawn real login shells on CI.
  const inert = Boolean(process.env.VITEST) && options.allowRealIoUnderVitest !== true;
  const isExecutableFile = options.isExecutableFile ?? (inert ? () => false : isExecutableRegularFile);
  const runCommand: CliResolverCommandRunner =
    options.runCommand ?? (inert ? () => '' : (file, args, commandOptions) => execFileSync(file, args, commandOptions));
  // The asynchronous login-shell step (see the @fileoverview). Only a host with an injected
  // synchronous `runCommand`, or an inert one, keeps the synchronous step.
  const ownLookup =
    options.loginShellLookup ??
    (options.runCommandAsync
      ? createLoginShellLookup({
          shellPath,
          shellArgs,
          runCommand: options.runCommandAsync,
          isExecutableFile,
        })
      : undefined);
  const run = (file: string, args: string[]): string => {
    try {
      return runCommand(file, args, {
        encoding: 'utf8',
        timeout: EXEC_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        // SIGKILL is load-bearing: execFileSync's `timeout` only SENDS the kill
        // signal and then keeps waiting for the child to exit. Interactive bash
        // ignores SIGTERM (the default), so a login shell stuck in a blocking
        // .bash_profile would survive the timeout and block the server forever.
        killSignal: 'SIGKILL',
      });
    } catch {
      return '';
    }
  };

  return {
    processPath,
    shellPath,
    shellArgs: [...shellArgs],
    findOnProcessPath: (binary) => {
      if (!SAFE_BINARY_NAME.test(binary)) return null;
      for (const directory of processPath.split(delimiter).filter(Boolean)) {
        const candidate = join(directory, binary);
        if (isAbsolute(candidate) && isExecutableFile(candidate)) return candidate;
      }
      return null;
    },
    findInLoginShell: (binary) => {
      if (!SAFE_BINARY_NAME.test(binary)) return null;
      const candidate = parseLoginShellResult(run(shellPath, [...shellArgs, '-c', loginShellCommand(binary)]), binary);
      return candidate && isExecutableFile(candidate) ? candidate : null;
    },
    exists: isExecutableFile,
    installStamp: () => (inert ? 0 : readInstallStamp(options.installMarkerPath)),
    // Read at each use, not when the host is built: the per-CLI resolvers build theirs at import.
    // Under vitest the process-wide lookup is absent (the inert synchronous step stays) unless a
    // test installs one with `setProcessLoginShellLookupForTest`.
    get loginShellLookup() {
      if (ownLookup) return ownLookup;
      return options.runCommand ? undefined : (processLoginShellLookup() ?? undefined);
    },
  };
}

/**
 * Per-binary invalidation generation, bumped by `invalidateCliExecutableResolvers()`.
 *
 * Every resolver instance (each per-CLI module's private one AND the generic registry
 * resolver in cli-resolver.ts) is built by the factory below and caches in its own
 * closure, so there is no instance to reach from outside. Keying on the BINARY name is
 * what lets one call reach all of them: the CLI-management install/update routes know
 * which binaries just changed, and every resolver knows its own.
 */
const binaryGenerations = new Map<string, number>();

/**
 * Forget every cached result — success and negative-cache backoff alike — for these
 * binaries, so the next `resolve()` re-runs the chain immediately. For an action that
 * just changed what is on disk (an install) or what a CLI's binary IS (editing a custom
 * entry): without it a CLI installed from Settings kept reading as missing for up to the
 * 5-minute backoff, and an edited entry kept launching its old binary until a restart.
 */
export function invalidateCliExecutableResolvers(binaries: readonly string[]): void {
  for (const binary of binaries) bumpBinaryGeneration(binary);
  // The hint stays (it was right a moment ago, and an agent found at start-up must not turn
  // unknown); a refresh run replaces or drops it. Routes that invalidate wait for that run.
  (processLookupForTest ?? sharedLoginShellLookup)?.refresh(binaries);
}

/**
 * Wait (bounded) for the lookups of `binaries` (of everything pending, when omitted), then request
 * once more those of them whose last run failed as a whole (every such binary, when omitted), and
 * wait again. Per binary, so a completed run for other binaries in between does not hide a
 * failure. For the start-up and the routes that invalidate; each wait is bounded on its own, and
 * after two failures the previous answer stays in use. The lookup itself has no retry policy.
 */
export async function settleCliLoginShellLookupsWithOneRetry(binaries?: readonly string[]): Promise<void> {
  await settleCliLoginShellLookups(binaries);
  const failed = failedCliLoginShellLookups();
  const again = binaries ? failed.filter((binary) => binaries.includes(binary)) : failed;
  if (again.length === 0) return;
  requestCliLoginShellLookups(again);
  await settleCliLoginShellLookups(again);
}

/**
 * The binaries whose last run in the process-wide lookup failed as a whole. For the one retry
 * above; the lookup itself has no retry policy.
 */
export function failedCliLoginShellLookups(): readonly string[] {
  return processLoginShellLookup()?.failedBinaries() ?? [];
}

/** Request a run for these binaries (the start-up's retry). Returns at once; settle to wait. */
export function requestCliLoginShellLookups(binaries: readonly string[]): void {
  const lookup = processLoginShellLookup();
  for (const binary of binaries) lookup?.request(binary);
}

/** Every resolver of `binary` re-runs its chain on its next call. */
function bumpBinaryGeneration(binary: string): void {
  binaryGenerations.set(binary, (binaryGenerations.get(binary) ?? 0) + 1);
}

export function createCliExecutableResolver<T = undefined>(
  options: {
    binary: string;
    /**
     * Where to look after the process PATH. A THUNK is accepted alongside an array so a
     * caller sourcing its dirs from the CLI registry can defer the lookup: passing
     * `searchDirs: FOO_SEARCH_DIRS()` evaluates at module import, which froze the dirs
     * before a user `clis.json` or a `reloadCliRegistry()` could be seen. Resolved on each
     * probe and each `diagnostics()` call — a handful of string ops, and only when a probe
     * actually runs.
     */
    searchDirs: string[] | (() => string[]);
    validateCandidate?: (path: string) => CandidateValidation<T>;
    /** Clock injection for tests driving the failure backoff. Defaults to `Date.now`. */
    now?: () => number;
  },
  host: CliResolverHost = createProductionCliResolverHost()
): CliExecutableResolver<T> {
  const resolveSearchDirs = (): string[] =>
    typeof options.searchDirs === 'function' ? options.searchDirs() : options.searchDirs;
  if (!SAFE_BINARY_NAME.test(options.binary)) {
    throw new Error(`Unsafe CLI binary name: ${options.binary}`);
  }

  const now = options.now ?? Date.now;
  /** Successful resolution, cached for the process lifetime. */
  let cached: CliResolution<T> | null = null;
  /** Consecutive full-chain misses (drives the retry backoff). */
  let failures = 0;
  /** Timestamp of the most recent miss. */
  let lastFailureAt = 0;
  /** The invalidation generation the cached state above belongs to. */
  let generation = binaryGenerations.get(options.binary) ?? 0;
  /** The installer's stamp at the last run of the chain: only a CHANGE is news. */
  let installStampSeen = 0;
  /** `checked`: the path already passed the executable-file check (the login-shell lookup's). */
  const accept = (path: string | null, source: CliResolutionSource, checked = false): CliResolution<T> | null => {
    if (!path || !isAbsolute(path) || (!checked && !host.exists(path))) return null;
    const validation = options.validateCandidate?.(path) ?? ({ accepted: true } as CandidateValidation<T>);
    if (!validation.accepted) return null;
    return {
      binaryPath: path,
      directory: dirname(path),
      source,
      metadata: validation.metadata,
    };
  };

  return {
    resolve() {
      const current = binaryGenerations.get(options.binary) ?? 0;
      if (current !== generation) {
        generation = current;
        cached = null;
        failures = 0;
        lastFailureAt = 0;
      }
      if (cached) return cached;
      // Negative cache: a miss is remembered and the chain is not re-run until the
      // backoff elapses, so a missing CLI costs neither a walk of PATH nor a login-shell
      // request on every status poll and Run click. A changed installer stamp is the one
      // early way out (see the @fileoverview), and buys one run of the chain.
      const installStamp = host.installStamp?.() ?? 0;
      const installedSince = installStamp !== installStampSeen;
      if (failures > 0 && !installedSince && now() - lastFailureAt < cliResolveRetryDelayMs(failures)) return null;
      installStampSeen = installStamp;

      cached = accept(host.findOnProcessPath(options.binary), 'process-path');
      if (!cached) {
        for (const dir of resolveSearchDirs()) {
          cached = accept(join(dir, options.binary), 'common-directory');
          if (cached) break;
        }
      }
      if (!cached) {
        // Never a shell on this stack when the host has the shared lookup (see the @fileoverview).
        const lookup = host.loginShellLookup;
        if (lookup) {
          // `hint()` checked the file at this read, hence `checked`. No hint, or one this resolver's
          // validation refuses: ask for a shell, as each due chain ran one before. The miss is then
          // counted below, as always; a run that finds a new path bumps the generation.
          cached = accept(lookup.hint(options.binary), 'login-shell', true);
          if (!cached) lookup.request(options.binary);
        } else {
          cached = accept(host.findInLoginShell(options.binary), 'login-shell');
        }
      }

      if (cached) {
        failures = 0;
        lastFailureAt = 0;
        return cached;
      }
      failures += 1;
      lastFailureAt = now();
      return null;
    },
    diagnostics: () => ({
      binary: options.binary,
      processPath: host.processPath,
      shellPath: host.shellPath,
      shellArgs: [...host.shellArgs],
      searchDirs: [...resolveSearchDirs()],
    }),
  };
}

function sanitizeDiagnosticField(value: string, emptyMarker: string): string {
  const flattened = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    const isControl = codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
    return isControl || codePoint === 0x2028 || codePoint === 0x2029 ? ' ' : character;
  })
    .join('')
    .replace(/ +/g, ' ')
    .trim();
  if (!flattened) return emptyMarker;
  if (flattened.length <= DIAGNOSTIC_FIELD_MAX_LENGTH) return flattened;
  return `${flattened.slice(0, DIAGNOSTIC_FIELD_MAX_LENGTH - 1)}…`;
}

export function formatCliNotFoundMessage(base: string, diagnostics: CliResolutionDiagnostics): string {
  const processPath = sanitizeDiagnosticField(diagnostics.processPath, '(empty)');
  const shell = sanitizeDiagnosticField(
    [diagnostics.shellPath, ...diagnostics.shellArgs].filter(Boolean).join(' '),
    '(none)'
  );
  const dirs = sanitizeDiagnosticField(diagnostics.searchDirs.join(', '), '(none)');
  return `${base}\nServer PATH: ${processPath}\nLogin shell: ${shell}\nChecked directories: ${dirs}`;
}
