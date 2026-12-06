/**
 * What the launches rely on from the start: every entry is asked through the registry's resolver
 * too, installed stock agents included. An installed agent is validated by the registry at the
 * start (in production a synchronous `--version`), so its first ask afterwards answers from the
 * cache. A stock entry whose registry check refuses the candidate its per-CLI module accepted gets
 * the login shell's candidate into the start-up run, so a launch that does not wait finds it at
 * the registry's first ask instead of meeting a pending lookup. A missing stock agent is asked
 * through both families, and an entry outside the stock map through the registry, all in one run.
 *
 * Every resolver is built on one test host (PATH `/fake/bin`, only the files in `files` exist,
 * no real IO), and each records how often it was asked and how often it validated a candidate.
 * The registry's resolver is the one with a `validateCandidate`: the gemini, opencode, codex and
 * jcode per-CLI modules (jcode has none) pass none. The production probe is inert under vitest;
 * the count is of the validation calls, not of executions, and a path in `refuse` is refused by
 * the registry's validation, as a `clis.json` identity override would.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createLoginShellLookup,
  setProcessLoginShellLookupForTest,
  type CliResolverAsyncCommandOptions,
  type CliResolverHost,
} from '../src/utils/cli-executable-resolver.js';

interface ResolverRecord {
  binary: string;
  registry: boolean;
  asks: number;
  validations: number;
}

const state = vi.hoisted(() => ({
  files: new Set<string>(),
  refuse: new Set<string>(),
  resolvers: [] as ResolverRecord[],
}));

vi.mock('../src/utils/cli-executable-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/cli-executable-resolver.js')>();
  const create = (
    options: Parameters<typeof actual.createCliExecutableResolver>[0],
    host?: CliResolverHost
  ): ReturnType<typeof actual.createCliExecutableResolver> => {
    const record: ResolverRecord = {
      binary: options.binary,
      registry: Boolean(options.validateCandidate),
      asks: 0,
      validations: 0,
    };
    state.resolvers.push(record);
    const validate = options.validateCandidate;
    const resolver = actual.createCliExecutableResolver(
      {
        ...options,
        validateCandidate: validate
          ? (path) => {
              record.validations += 1;
              return state.refuse.has(path) ? { accepted: false } : validate(path);
            }
          : undefined,
      },
      host ??
        actual.createProductionCliResolverHost({
          processPath: '/fake/bin',
          shellPath: '/bin/bash',
          shellArgs: ['-i', '-l'],
          isExecutableFile: (path) => state.files.has(path),
        })
    );
    return {
      ...resolver,
      resolve: () => {
        record.asks += 1;
        return resolver.resolve();
      },
    };
  };
  return { ...actual, createCliExecutableResolver: create as typeof actual.createCliExecutableResolver };
});

const BEGIN = '__CODEMAN_CLI_RESOLVE_BEGIN__';
const END = '__CODEMAN_CLI_RESOLVE_END__';
const namesIn = (script: string) => [...script.matchAll(new RegExp(`${BEGIN} ([a-z0-9._-]+)`, 'gi'))].map((m) => m[1]);
const SHELL_FINDS: Record<string, string> = { opencode: '/shell/bin/opencode' };

const resolversOf = (binary: string, registry: boolean) =>
  state.resolvers.filter((r) => r.binary === binary && r.registry === registry);
const asks = (binary: string, registry: boolean) => resolversOf(binary, registry).reduce((n, r) => n + r.asks, 0);
const validations = (binary: string) => resolversOf(binary, true).reduce((n, r) => n + r.validations, 0);

const scripts: string[] = [];
const runner = async (_f: string, args: string[], _o: CliResolverAsyncCommandOptions): Promise<string> => {
  const script = args[args.length - 1];
  scripts.push(script);
  return namesIn(script)
    .map((n) => [`${BEGIN} ${n}`, ...(SHELL_FINDS[n] ? [SHELL_FINDS[n]] : []), END].join('\n'))
    .join('\n');
};

beforeAll(async () => {
  state.files.add('/fake/bin/gemini'); // gemini is installed on the PATH
  // opencode is on the PATH too, but the registry refuses that candidate; the shell knows another.
  state.files.add('/fake/bin/opencode');
  state.files.add('/shell/bin/opencode');
  state.refuse.add('/fake/bin/opencode');
  setProcessLoginShellLookupForTest(
    createLoginShellLookup({
      shellPath: '/bin/bash',
      shellArgs: ['-i', '-l'],
      runCommand: runner,
      isExecutableFile: (path) => state.files.has(path),
    })
  );
  const { startCliAvailabilityLookup } = await import('../src/utils/cli-installed-probes.js');
  await startCliAvailabilityLookup();
});

afterAll(() => setProcessLoginShellLookupForTest(undefined));

describe('the start asks the registry for every entry, installed ones included', () => {
  it('an installed stock agent is validated by the registry at the start; its first ask afterwards is cached', async () => {
    expect(scripts).toHaveLength(1);
    expect(asks('gemini', false)).toBeGreaterThan(0);
    expect(asks('gemini', true)).toBeGreaterThan(0);
    expect(validations('gemini')).toBe(1);
    expect(namesIn(scripts[0])).not.toContain('gemini'); // found: no lookup for it

    const { resolveCliBinDir } = await import('../src/utils/cli-resolver.js');
    expect(resolveCliBinDir('gemini')).toBe('/fake/bin');
    expect(validations('gemini')).toBe(1); // no second validation
    expect(scripts).toHaveLength(1); // no lookup requested
  });

  it('a missing stock agent through both families and an entry outside the map, in the one run', () => {
    expect(asks('codex', false)).toBeGreaterThan(0);
    expect(asks('codex', true)).toBeGreaterThan(0);
    expect(namesIn(scripts[0]).filter((n) => n === 'codex')).toHaveLength(1);
    expect(asks('jcode', true)).toBeGreaterThan(0);
    expect(namesIn(scripts[0])).toContain('jcode');
    expect(scripts).toHaveLength(1);
  });

  it("the registry's check refuses the module's candidate: its first non-waiting ask gets the shell's", async () => {
    expect(namesIn(scripts[0])).toContain('opencode'); // only the registry's ask put it there
    const { resolveCliBinDir } = await import('../src/utils/cli-resolver.js');
    expect(resolveCliBinDir('opencode')).toBe('/shell/bin'); // not a pending lookup, not the refused PATH one
    expect(scripts).toHaveLength(1);
  });
});
