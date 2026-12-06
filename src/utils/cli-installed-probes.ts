/**
 * @fileoverview One answer to "is this CLI installed here?", shared by the page render
 * (`renderIndexHtml` in server.ts, which injects `window.__codemanCliAvailable` and
 * `window.__codemanCliCatalog`) and `GET /api/clis` (the Settings list's badge).
 *
 * The two used to keep their own copies of the per-CLI probe map, so they could drift apart
 * and the badge could disagree with the Run menu.
 *
 * Every probe is a memoized resolver, and none runs a login shell on the caller's stack (see
 * cli-executable-resolver.ts). Dynamic imports keep the ten resolvers out of any module that
 * never asks.
 *
 * Server start awaits `startCliAvailabilityLookup()` before it restores sessions or listens: it
 * asks every CLI through both resolver families and finishes the one login-shell lookup that
 * schedules (bounded by `EXEC_TIMEOUT_MS`, retried once if it failed as a whole), so after a
 * start-up lookup that succeeded a CLI only the login shell knows is found by any resolver at its
 * first ask. Then two forms, by what the caller does with the answer:
 * - `probeStockCliAvailability()` acts on it (the Settings list, MCP preview and Apply, the
 *   local-model facts and install re-check): it asks, waits (bounded) when that left a
 *   login-shell lookup pending, and asks again, so it sees a CLI installed since.
 * - `probeStockCliAvailabilityForDisplay()` only shows it (the page render): it asks once; a CLI
 *   found by the lookup that ask started shows on a later page load, after that lookup has
 *   completed.
 */

import { listClis } from '../config/cli-registry/registry.js';
import type { CliEntry } from '../config/cli-registry/types.js';
import { settleCliLoginShellLookups, settleCliLoginShellLookupsWithOneRetry } from './cli-executable-resolver.js';
import { isCliAvailable as isRegistryCliAvailable } from './cli-resolver.js';

let startupLookup: Promise<void> | null = null;

/**
 * Server start: ask every CLI through the per-CLI modules (the stock map) AND the registry's
 * resolver for every entry, stock ones included, in one synchronous block, so every binary that
 * needs the login shell is in one run; then finish that run (bounded). A run that failed as a
 * whole (a timeout, a crash; not one that found nothing) is retried once for the same binaries,
 * bounded the same way: every resolver counted its miss when it asked, so without the retry one
 * failed run would leave both families in their first backoff. Never rejects.
 *
 * An installed agent is asked through the registry too, although that runs its validation before
 * the server listens (a synchronous `--version`, for `dsh` also `--help`, each bounded by
 * `EXEC_TIMEOUT_MS`; it used to run at the agent's first use). The registry's entry can differ
 * from what the per-CLI module checks: a `clis.json` override of the binaries, the search
 * directories, the identity or the version match, or a validation only one family has. Then only
 * the registry's own ask finds the candidate it accepts, and without that ask at the start a
 * launch that does not wait meets a pending lookup, which `Session.startInteractive()` takes for a
 * mux failure. Asking the registry only for the agents the per-CLI module did not find was
 * measured and tried, and withdrawn for this reason. So the start takes longer by the lookup's
 * login-shell start, when a binary needs the shell, and by the installed agents' usual synchronous
 * checks (`--version`, for `dsh` also `--help`, each call bounded by `EXEC_TIMEOUT_MS`; some agents
 * are checked by both resolver families), which used to run at each agent's first use.
 */
export function startCliAvailabilityLookup(): Promise<void> {
  startupLookup ??= (async () => {
    await askStockCliAvailability(() => {
      for (const entry of listClis()) if (entry.kind !== 'shell') isRegistryCliAvailable(entry.id as string);
    });
    await settleCliLoginShellLookupsWithOneRetry();
  })().catch(() => {});
  return startupLookup;
}

/**
 * The stock CLIs whose own resolver answers availability. It keeps the resolver's specific
 * semantics (pi/grok/deepseek identity probes). DeepSeek reports RUNNABLE here, not merely
 * installed: `dsh` is a profile launcher, and a dsh with no pane-capable profile would
 * offer a Run button that spawns a pane which dies on arrival.
 */
export async function probeStockCliAvailability(): Promise<Record<string, boolean>> {
  await askStockCliAvailability(); // the registry's other entries included
  await settleCliLoginShellLookups();
  return askStockCliAvailability();
}

/** The non-waiting form, for a caller that only shows the answer (see the @fileoverview). */
export function probeStockCliAvailabilityForDisplay(): Promise<Record<string, boolean>> {
  return askStockCliAvailability();
}

async function askStockCliAvailability(alsoAsk?: () => void): Promise<Record<string, boolean>> {
  const [
    { isClaudeAvailable },
    { isOpenCodeAvailable },
    { isCodexAvailable },
    { isGeminiAvailable },
    { isAntigravityAvailable },
    { isPiAvailable },
    { isGrokAvailable },
    { isDeepSeekRunnable },
    { isOmpAvailable },
    { isCopilotAvailable },
  ] = await Promise.all([
    import('./claude-cli-resolver.js'),
    import('./opencode-cli-resolver.js'),
    import('./codex-cli-resolver.js'),
    import('./gemini-cli-resolver.js'),
    import('./antigravity-cli-resolver.js'),
    import('./pi-cli-resolver.js'),
    import('./grok-cli-resolver.js'),
    import('./deepseek-cli-resolver.js'),
    import('./omp-cli-resolver.js'),
    import('./copilot-cli-resolver.js'),
  ]);
  const stock: Record<string, boolean> = {
    claude: isClaudeAvailable(),
    opencode: isOpenCodeAvailable(),
    codex: isCodexAvailable(),
    gemini: isGeminiAvailable(),
    antigravity: isAntigravityAvailable(),
    pi: isPiAvailable(),
    grok: isGrokAvailable(),
    deepseek: isDeepSeekRunnable(),
    omp: isOmpAvailable(),
    copilot: isCopilotAvailable(),
  };
  // The registry's other entries (jcode, custom ones) in the SAME synchronous block: every caller
  // asks them next (`isCliEntryInstalled`), possibly after awaits that cross a turn of the event
  // loop, and a binary first asked for there would get a login shell of its own. Asked here, it
  // joins this one; the caller's own question then reads the same answer.
  for (const entry of listClis()) {
    const id = entry.id as string;
    if (entry.kind !== 'shell' && !Object.prototype.hasOwnProperty.call(stock, id)) isRegistryCliAvailable(id);
  }
  alsoAsk?.();
  return stock;
}

/**
 * Is `entry` installed? A shell entry has no binary to probe, since it is the server's own
 * login shell. A stock entry with a dedicated resolver uses `stockAvailability`. Anything
 * else, custom entries included, uses the registry's GENERIC resolver. That is the one a
 * session spawn uses, and it understands the entry's declared binaries and search dirs.
 */
export function isCliEntryInstalled(entry: CliEntry, stockAvailability: Record<string, boolean>): boolean {
  if (entry.kind === 'shell') return true;
  const id = entry.id as string;
  return Object.prototype.hasOwnProperty.call(stockAvailability, id)
    ? stockAvailability[id]
    : isRegistryCliAvailable(id);
}
