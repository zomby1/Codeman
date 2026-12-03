/**
 * Expired sign-in behind an authenticating proxy.
 *
 * When the proxy's session ends, the open page keeps a live-update stream the
 * proxy no longer re-checks, while every new request gets a 401 (or a redirect
 * to the sign-in that a fetch cannot follow). Without this the page reported a
 * lost server and retried forever, although one reload signs in again.
 *
 * Two layers:
 * - the pure decisions in constants.js (`CodemanSignInExpiry`): how a GET
 *   /api/me probe is classified and which fetch outcomes start a probe. There
 *   is no automatic reload: only the person's "Sign in again" reloads;
 * - the wiring: app.js (`_probeSignIn` and its callers), the fetch wrapper in
 *   admin-ui.js, and the terminal tiles' reconnect timer, each in a plain node
 *   VM context with the smallest stubs they need (no jsdom).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const read = (f: string) => readFileSync(resolve(import.meta.dirname, `../src/web/public/${f}`), 'utf8');

type Classification = 'expired' | 'signed-in' | 'unreachable' | 'unknown';
type Policy = {
  classify(input: { threw?: boolean; type?: string; status?: number; viaTrustedProxy?: boolean }): Classification;
  shouldProbeAfterFetch(input: {
    sameOriginApi?: boolean;
    signInExpired?: boolean;
    threw?: boolean;
    aborted?: boolean;
    status?: number;
    type?: string;
    viaTrustedProxy?: boolean;
  }): boolean;
  PROBE_MIN_INTERVAL_MS: number;
  PROBE_TIMEOUT_MS: number;
  RECHECK_INTERVAL_MS: number;
};

function loadPolicy(): Policy {
  const context = vm.createContext({ window: {}, globalThis: {} });
  vm.runInContext(read('constants.js'), context, { filename: 'constants.js' });
  return (context.window as { CodemanSignInExpiry: Policy }).CodemanSignInExpiry;
}

const policy = loadPolicy();

describe('classifySignInProbe', () => {
  it.each([
    // [input, expected, why]
    [{ type: 'opaqueredirect', status: 0, viaTrustedProxy: true }, 'expired', 'a proxy that still redirects'],
    [{ type: 'opaqueredirect', status: 0, viaTrustedProxy: false }, 'expired', 'Codeman never redirects /api/me'],
    [{ type: 'basic', status: 401, viaTrustedProxy: true }, 'expired', 'the proxy answers background requests 401'],
    [{ type: 'basic', status: 401, viaTrustedProxy: false }, 'unknown', 'no proxy: the browser handles Basic'],
    [{ type: 'basic', status: 200, viaTrustedProxy: true }, 'signed-in', ''],
    [{ type: 'basic', status: 200, viaTrustedProxy: false }, 'signed-in', ''],
    [{ type: 'basic', status: 403, viaTrustedProxy: true }, 'unknown', 'refused, not signed out'],
    [{ type: 'basic', status: 502, viaTrustedProxy: true }, 'unknown', 'server trouble'],
    [{ threw: true, viaTrustedProxy: true }, 'unreachable', 'a real connection problem'],
    [{ threw: true, type: 'opaqueredirect' }, 'unreachable', 'a throw outranks everything'],
  ] as const)('%o → %s (%s)', (input, expected, _why) => {
    expect(policy.classify(input)).toBe(expected);
  });
});

describe('shouldProbeAfterFetch', () => {
  it.each([
    [{ sameOriginApi: true, threw: true }, true, 'network error: the redirect the browser refused, or a dead server'],
    [{ sameOriginApi: true, threw: true, aborted: true }, false, 'the page cancelled it itself'],
    [{ sameOriginApi: true, status: 0, type: 'opaqueredirect' }, true, ''],
    [{ sameOriginApi: true, status: 401, viaTrustedProxy: true }, true, ''],
    [{ sameOriginApi: true, status: 401, viaTrustedProxy: false }, false, 'non-proxy pages: unchanged'],
    [{ sameOriginApi: true, status: 403, viaTrustedProxy: true }, false, 'the password-change 403 is not ours'],
    [{ sameOriginApi: true, status: 200, viaTrustedProxy: true }, false, ''],
    [{ sameOriginApi: true, status: 200, signInExpired: true }, true, 'signed in again in another window?'],
    [{ sameOriginApi: true, status: 204, signInExpired: true }, true, ''],
    [{ sameOriginApi: true, status: 500, signInExpired: true }, false, ''],
    [
      { sameOriginApi: true, status: 401, viaTrustedProxy: true, signInExpired: true },
      false,
      'already shown: a refusal says nothing new',
    ],
    [{ sameOriginApi: true, status: 0, type: 'opaqueredirect', signInExpired: true }, false, ''],
    [{ sameOriginApi: true, threw: true, signInExpired: true }, false, ''],
    [{ sameOriginApi: false, status: 200, signInExpired: true }, false, ''],
    [{ sameOriginApi: false, threw: true }, false, 'another origin, or not an API call'],
    [{ sameOriginApi: false, status: 401, viaTrustedProxy: true }, false, ''],
  ] as const)('%o → %s (%s)', (input, expected, _why) => {
    expect(policy.shouldProbeAfterFetch(input)).toBe(expected);
  });
});

describe('CodemanSignInExpiry', () => {
  it('a three-second probe throttle, a one-minute recheck, and no reload decision of its own', () => {
    expect(policy.PROBE_MIN_INTERVAL_MS).toBe(3000);
    expect(policy.RECHECK_INTERVAL_MS).toBe(60000);
    expect(Object.keys(policy).sort()).toEqual(
      ['PROBE_MIN_INTERVAL_MS', 'PROBE_TIMEOUT_MS', 'RECHECK_INTERVAL_MS', 'classify', 'shouldProbeAfterFetch'].sort()
    );
  });
});

// ── app.js wiring ─────────────────────────────────────────────────────────────

type Res = { type: string; status: number; ok?: boolean; json?: () => Promise<unknown> };
const fetchSpy = vi.fn<(...args: unknown[]) => Promise<Res>>();
const reloadSpy = vi.fn();
const session = new Map<string, string>();
const doc = { visibilityState: 'visible' as 'visible' | 'hidden' };
/** The fake document's focused element (_hasUnsentText asks it). */
type FakeNode = Record<string, unknown>;
const dom = { activeElement: null as FakeNode | null };
const windowStub: Record<string, unknown> = {
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  CodemanBase: { base: '' },
  innerWidth: 1400,
  innerHeight: 900,
};
let perfClock = 1_000_000;
const cjkStub = { hasUnsentText: vi.fn(() => false) };
let storageThrows = false;
const local = new Map<string, string>();
const keyboardBar = { hasUnsentComposerText: vi.fn(() => false) };

const appContext = vm.createContext({
  console: { ...console, log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  performance: { now: () => perfClock },
  AbortController,
  setInterval: vi.fn(),
  clearInterval: vi.fn(),
  setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
  requestAnimationFrame: vi.fn(),
  HTMLCanvasElement: class HTMLCanvasElement {},
  WebSocket: { OPEN: 1 },
  VoiceInput: { cleanup: vi.fn() },
  URL,
  fetch: (...args: unknown[]) => fetchSpy(...args),
  navigator: { onLine: true },
  location: {
    protocol: 'https:',
    host: 'codeman.test',
    origin: 'https://codeman.test',
    href: 'https://codeman.test/',
    pathname: '/',
    search: '',
    hash: '',
    reload: reloadSpy,
  },
  history: { replaceState: vi.fn(), state: null },
  document: {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    documentElement: { dataset: {} },
    get visibilityState() {
      return doc.visibilityState;
    },
    getElementById: () => null,
    body: { classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() } },
    get activeElement() {
      return dom.activeElement;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, classList: { add: vi.fn() } }),
  },
  localStorage: {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (storageThrows) throw new Error('QuotaExceededError');
      local.set(k, String(v));
    },
    removeItem: (k: string) => local.delete(k),
  },
  sessionStorage: {
    getItem: (k: string) => session.get(k) ?? null,
    setItem: (k: string, v: string) => session.set(k, String(v)),
    removeItem: (k: string) => session.delete(k),
  },
  window: windowStub,
  KeyboardAccessoryBar: keyboardBar,
  CjkInput: cjkStub,
  MobileDetection: { isTouchDevice: () => false, isHandheldDevice: () => false, getDeviceType: () => 'desktop' },
});
vm.runInContext(`${read('constants.js')}\n${read('app.js')}\nglobalThis.__CodemanApp = CodemanApp;`, appContext);
const CodemanApp = (appContext as unknown as { __CodemanApp: { prototype: object } }).__CodemanApp;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type App = Record<string, any>;

function makeApp({ viaTrustedProxy = true } = {}): App {
  windowStub.__codemanUser = { username: 'alice', role: 'user', multiUser: true, viaTrustedProxy };
  const app = Object.create(CodemanApp.prototype) as App;
  app._signInExpired = false;
  app._signInProbeInFlight = false;
  app._lastSignInProbeAt = null;
  app._signInProbeToken = null;
  app._viaTrustedProxyFromProbe = false;
  app._reliablePersistLossy = false;
  app._pendingDeliveries = new Map();
  app._seqCounters = new Map();
  app._reliableMaxBytes = 256 * 1024;
  app._localEchoOverlay = null;
  app._connectionStatus = 'connected';
  app._lastOfflineUiKey = '';
  app._updateConnectionLossUi = vi.fn();
  app._clearTimer = vi.fn((name: string) => {
    app[name] = null;
  });
  app.connectSSE = vi.fn();
  app._connectWs = vi.fn();
  app._tilesOwnTerminal = () => false;
  app.activeSessionId = 's1';
  app._wsState = 'disconnected';
  return app;
}

const answer = (status: number, type = 'basic', body: unknown = { data: { username: 'alice' } }) =>
  fetchSpy.mockResolvedValueOnce({ type, status, ok: status >= 200 && status < 300, json: async () => body } as Res);

beforeEach(() => {
  fetchSpy.mockReset();
  reloadSpy.mockReset();
  session.clear();
  doc.visibilityState = 'visible';
  dom.activeElement = null;
  cjkStub.hasUnsentText.mockReset().mockReturnValue(false);
  storageThrows = false;
  local.clear();
  perfClock += 1_000_000; // every test starts far from the previous one's probes
  keyboardBar.hasUnsentComposerText.mockReset().mockReturnValue(false);
  vi.restoreAllMocks();
});

describe('_probeSignIn', () => {
  it('asks GET /api/me without following a redirect and without the HTTP cache', async () => {
    const app = makeApp();
    answer(200);
    expect(await app._probeSignIn('test')).toBe('signed-in');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe('/api/me');
    expect(init.redirect).toBe('manual');
    expect(init.cache).toBe('no-store');
    // No credentials of its own: the page's cookie goes along like on any request.
    expect(init.credentials).toBeUndefined();
    expect(Object.keys(init.headers as object)).toEqual(['Accept']);
  });

  it('sends one probe at a time, at most one per interval, unless forced', async () => {
    const app = makeApp();
    let release!: (r: Res) => void;
    fetchSpy.mockReturnValueOnce(new Promise<Res>((r) => (release = r)));
    const first = app._probeSignIn('a');
    expect(await app._probeSignIn('b', { force: true })).toBeUndefined(); // in flight: even forced waits
    release({ type: 'basic', status: 200 });
    await first;
    expect(await app._probeSignIn('c')).toBeUndefined(); // inside the interval
    answer(200);
    expect(await app._probeSignIn('d', { force: true })).toBe('signed-in');
    // The interval has passed (the context has its own Date, so move the last probe back).
    app._lastSignInProbeAt -= policy.PROBE_MIN_INTERVAL_MS;
    answer(200);
    expect(await app._probeSignIn('e')).toBe('signed-in');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('on a visible page: shows the banner, stops the SSE and terminal-socket retries, does not reload', async () => {
    const app = makeApp();
    app.sseReconnectTimeout = 1;
    app._wsReconnectTimer = 2;
    app._nextSseRetryAt = 123;
    answer(401);
    expect(await app._probeSignIn('fetch')).toBe('expired');
    expect(app._signInExpired).toBe(true);
    expect(app._clearTimer).toHaveBeenCalledWith('sseReconnectTimeout');
    expect(app._clearTimer).toHaveBeenCalledWith('_wsReconnectTimer');
    expect(app._nextSseRetryAt).toBeNull();
    expect(app._updateConnectionLossUi).toHaveBeenCalled();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('a 401 on a page that did not load through the proxy changes nothing', async () => {
    const app = makeApp({ viaTrustedProxy: false });
    answer(401);
    expect(await app._probeSignIn('fetch')).toBe('unknown');
    expect(app._signInExpired).toBe(false);
  });

  it('an opaque redirect counts on any page', async () => {
    const app = makeApp({ viaTrustedProxy: false });
    answer(0, 'opaqueredirect');
    expect(await app._probeSignIn('sse')).toBe('expired');
    expect(app._signInExpired).toBe(true);
  });

  it('a thrown fetch is a connection problem and leaves the state alone', async () => {
    const app = makeApp();
    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await app._probeSignIn('sse')).toBe('unreachable');
    expect(app._signInExpired).toBe(false);
    expect(app._signInProbeInFlight).toBe(false);
  });

  it('on a hidden page: the banner too, never a reload, and no loop guard kept', async () => {
    const app = makeApp();
    doc.visibilityState = 'hidden';
    answer(401);
    expect(await app._probeSignIn('sse')).toBe('expired');
    expect(app._signInExpired).toBe(true);
    expect(app._updateConnectionLossUi).toHaveBeenCalled();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(session.size).toBe(0);
  });

  it('a later 200 clears the state and re-arms a dropped stream and the terminal socket, without a second probe', async () => {
    const app = makeApp();
    app._connectionStatus = 'reconnecting';
    answer(401);
    await app._probeSignIn('fetch');
    app._lastSignInProbeAt = null;
    answer(200);
    await app._probeSignIn('visible');
    expect(app._signInExpired).toBe(false);
    expect(app.connectSSE).toHaveBeenCalledTimes(1);
    expect(app._connectWs).toHaveBeenCalledWith('s1');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('a later 200 leaves a stream that never dropped alone', async () => {
    // The common case: the stream stayed open and a fetch noticed the expiry.
    // Reopening it would rebuild the whole page state for nothing.
    const app = makeApp();
    app.eventSource = { close: vi.fn() };
    answer(401);
    await app._probeSignIn('fetch');
    app._lastSignInProbeAt = null;
    answer(200);
    await app._probeSignIn('visible');
    expect(app._signInExpired).toBe(false);
    expect(app.connectSSE).not.toHaveBeenCalled();
    expect(app.eventSource.close).not.toHaveBeenCalled();
    expect(app._connectWs).toHaveBeenCalledWith('s1'); // the socket was down: re-armed
    expect(app._updateConnectionLossUi).toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // The focused field: what a reload would throw away even where the net cannot
  // see (this fake document lists no fields, so only the focused one is asked).
  const textField = (tagName: string, extra: FakeNode = {}): FakeNode => ({
    tagName,
    classList: { contains: () => false },
    ...extra,
  });
  const focusCases: Array<[string, boolean, FakeNode | null]> = [
    ['text input with text', true, textField('INPUT', { type: 'text', value: 'x' })],
    ['search input with text', true, textField('INPUT', { type: 'search', value: 'x' })],
    ['empty text input', false, textField('INPUT', { type: 'text', value: '' })],
    ['checkbox', false, textField('INPUT', { type: 'checkbox', value: 'on' })],
    ['textarea with text', true, textField('TEXTAREA', { value: 'notes' })],
    [
      "terminal's own helper textarea",
      false,
      textField('TEXTAREA', { value: 'ls', classList: { contains: (c: string) => c === 'xterm-helper-textarea' } }),
    ],
    ['contenteditable with text', true, textField('DIV', { isContentEditable: true, textContent: ' note ' })],
    ['button', false, textField('BUTTON')],
    ['nothing', false, null],
  ];
  it.each(focusCases)('focused: %s → unsent text %s, and the button asks only then', (_what, unsent, el) => {
    const app = makeApp();
    dom.activeElement = el;
    expect(app._hasUnsentText()).toBe(unsent);
    app._signInExpired = true;
    const confirm = vi.fn(() => false);
    windowStub.confirm = confirm;
    try {
      app.signInAgain();
      expect(confirm).toHaveBeenCalledTimes(unsent ? 1 : 0);
      expect(reloadSpy).toHaveBeenCalledTimes(unsent ? 0 : 1);
    } finally {
      delete windowStub.confirm;
    }
  });
});

describe('the triggers', () => {
  it('"Retry now" probes past the throttle; "Sign in again" (the same button) reloads', async () => {
    const app = makeApp();
    app._lastSignInProbeAt = perfClock; // a probe just ran
    answer(200);
    app.retryConnection();
    clearTimeout(app._offlineRetryTimer);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    app._signInExpired = true;
    app.retryConnection();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('"Sign in again" asks first when a reload would lose composer text, and stays put on "no"', () => {
    const app = makeApp();
    app._signInExpired = true;
    const confirm = vi.fn(() => false);
    windowStub.confirm = confirm;
    try {
      keyboardBar.hasUnsentComposerText.mockReturnValue(true);
      app.signInAgain();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(reloadSpy).not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      app.signInAgain();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      keyboardBar.hasUnsentComposerText.mockReturnValue(false);
      confirm.mockClear();
      app.signInAgain();
      expect(confirm).not.toHaveBeenCalled();
      expect(reloadSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete windowStub.confirm;
    }
  });

  it('a failed SSE attempt probes; while expired it schedules no retry', () => {
    const app = makeApp();
    app._probeSignIn = vi.fn();
    app.setConnectionStatus = vi.fn();
    app.reconnectAttempts = 0;
    app.maxReconnectAttempts = 10;
    const es1 = { close: vi.fn() };
    app.eventSource = es1;
    app._handleSseConnectionFailure(es1);
    expect(app._probeSignIn).toHaveBeenCalledWith('sse');
    clearTimeout(app.sseReconnectTimeout);
    expect(app._nextSseRetryAt).not.toBeNull();

    app._probeSignIn.mockClear();
    app._signInExpired = true;
    const es2 = { close: vi.fn() };
    app.eventSource = es2;
    app.sseReconnectTimeout = null;
    app._handleSseConnectionFailure(es2);
    expect(es2.close).toHaveBeenCalled();
    expect(app.sseReconnectTimeout).toBeNull();
    expect(app._nextSseRetryAt).toBeNull();
    expect(app._probeSignIn).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/sessions', { status: 401, type: 'basic' }, null, true],
    ['https://codeman.test/api/x', { status: 401, type: 'basic' }, null, true],
    ['/api/sessions', null, new TypeError('Failed to fetch'), true],
    ['/api/sessions', null, Object.assign(new Error('aborted'), { name: 'AbortError' }), false],
    ['/api/sessions', { status: 200, type: 'basic' }, null, false],
    ['/vendor/xterm.min.js', null, new TypeError('Failed to fetch'), false],
    ['https://elsewhere.test/api/x', null, new TypeError('Failed to fetch'), false],
  ])('a fetch of %s (%o, %o) probes: %s', (url, res, err, probes) => {
    const app = makeApp();
    app._probeSignIn = vi.fn();
    app._noteApiFetchOutcome(url, res, err);
    expect(app._probeSignIn).toHaveBeenCalledTimes(probes ? 1 : 0);
  });

  it('while expired, a request that succeeds probes (signed in again elsewhere?), once per interval', async () => {
    const app = makeApp();
    app._signInExpired = true;
    app.eventSource = { close: vi.fn() };
    answer(200);
    app._noteApiFetchOutcome('/api/sessions', { status: 200, type: 'basic' }, null);
    await vi.waitFor(() => expect(app._signInExpired).toBe(false));
    app._noteApiFetchOutcome('/api/sessions', { status: 200, type: 'basic' }, null); // not expired any more
    app._signInExpired = true;
    app._noteApiFetchOutcome('/api/sessions', { status: 200, type: 'basic' }, null); // inside the interval
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('the observer judges the effective (mounted) URL: an unprefixed path is not the API', () => {
    const app = makeApp();
    app._probeSignIn = vi.fn();
    (windowStub.CodemanBase as { base: string }).base = '/codeman';
    // app.js reads the global CodemanBase constant from constants.js; mirror the base there.
    vm.runInContext("CodemanBase.base = '/codeman'", appContext);
    try {
      app._noteApiFetchOutcome('/codeman/api/sessions', { status: 401, type: 'basic' }, null);
      app._noteApiFetchOutcome('/api/sessions', { status: 401, type: 'basic' }, null);
      expect(app._probeSignIn).toHaveBeenCalledTimes(1);
    } finally {
      vm.runInContext("CodemanBase.base = ''", appContext);
      (windowStub.CodemanBase as { base: string }).base = '';
    }
  });

  it("ignores the probe's own fetch, so the probe cannot start itself", () => {
    const app = makeApp();
    app._probeSignIn = vi.fn();
    app._signInProbeInFlight = true;
    app._noteApiFetchOutcome('/api/me', { status: 401, type: 'basic' }, null);
    expect(app._probeSignIn).not.toHaveBeenCalled();
  });

  it('returning to a proxy page probes even with the stream connected; other pages only while it is down', () => {
    const app = makeApp();
    app._probeSignIn = vi.fn();
    app._onPageVisibleForSignIn();
    expect(app._probeSignIn).toHaveBeenCalledWith('visible');

    const plain = makeApp({ viaTrustedProxy: false });
    plain._probeSignIn = vi.fn();
    plain._onPageVisibleForSignIn();
    expect(plain._probeSignIn).not.toHaveBeenCalled();
    plain._connectionStatus = 'reconnecting';
    plain._onPageVisibleForSignIn();
    expect(plain._probeSignIn).toHaveBeenCalledTimes(1);
  });

  it('returning to a proxy page whose sign-in expired in the background shows the banner at once, without a reload', async () => {
    const app = makeApp();
    answer(401);
    app._onPageVisibleForSignIn();
    await vi.waitFor(() => expect(app._signInExpired).toBe(true));
    expect(app._updateConnectionLossUi).toHaveBeenCalled();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('the terminal socket probes when it drops, and does not reconnect while the sign-in has expired', () => {
    const src = read('app.js');
    // Both reconnect timers in ws.onclose stand down while expired.
    const onclose = src.slice(src.indexOf('ws.onclose = (event) => {'), src.indexOf('ws.onerror = () => {'));
    const timers = onclose.split('this._wsReconnectTimer = setTimeout(() => {').slice(1);
    expect(timers).toHaveLength(2);
    for (const t of timers) {
      expect(t.slice(0, t.indexOf('_connectWs'))).toContain('if (this._signInExpired) return;');
    }
    // A close that may come back (not 4004/4009) asks once whether the sign-in still holds.
    expect(onclose).toContain(
      "if (plan.action !== 'give-up' && this._viaTrustedProxy()) this._probeSignIn('terminal socket');"
    );
  });
});

// ── admin-ui.js fetch wrapper ─────────────────────────────────────────────────

function loadAdminUi(origFetch: (...args: unknown[]) => Promise<unknown>) {
  const note = vi.fn();
  const win: Record<string, unknown> = { fetch: origFetch, app: { _noteApiFetchOutcome: note } };
  const context = vm.createContext({
    window: win,
    document: { readyState: 'complete', addEventListener: vi.fn(), dispatchEvent: vi.fn(), getElementById: () => null },
    CustomEvent: class {
      constructor(
        public type: string,
        public init?: unknown
      ) {}
    },
    console,
  });
  vm.runInContext(read('admin-ui.js'), context);
  return { win, note };
}

describe('admin-ui.js fetch wrapper', () => {
  it('reports every outcome, response or error, and still returns or throws it unchanged', async () => {
    const res = { status: 401, type: 'basic', clone: () => res, json: async () => ({}) };
    const boom = new TypeError('Failed to fetch');
    const orig = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, json: async () => ({ data: { username: 'a' } }) }) // boot's /api/me
      .mockResolvedValueOnce(res)
      .mockRejectedValueOnce(boom);
    const { win, note } = loadAdminUi(orig);
    await vi.waitFor(() => expect(note).toHaveBeenCalledTimes(1)); // boot's own /api/me
    const wrapped = win.fetch as (...args: unknown[]) => Promise<unknown>;
    expect(await wrapped('/api/sessions')).toBe(res);
    expect(note).toHaveBeenLastCalledWith('/api/sessions', res, null);
    await expect(wrapped({ url: 'https://codeman.test/api/x' })).rejects.toBe(boom);
    expect(note).toHaveBeenLastCalledWith('https://codeman.test/api/x', null, boom);
  });

  it('a throwing check never breaks the request', async () => {
    const res = { status: 200, json: async () => ({}) };
    const { win } = loadAdminUi(vi.fn().mockResolvedValue(res));
    (win.app as { _noteApiFetchOutcome: () => void })._noteApiFetchOutcome = () => {
      throw new Error('bug');
    };
    expect(await (win.fetch as (u: string) => Promise<unknown>)('/api/x')).toBe(res);
  });
});

// ── terminal-tile.js reconnect timer ──────────────────────────────────────────

describe('terminal tiles', () => {
  it('a tile does not reconnect while the sign-in has expired, and does once it clears', () => {
    const timers: Array<() => void> = [];
    const win: Record<string, unknown> = { app: { _signInExpired: true } };
    const context = vm.createContext({
      window: win,
      console,
      setTimeout: (fn: () => void) => timers.push(fn),
      clearTimeout: vi.fn(),
    });
    vm.runInContext(`class CodemanApp {}\n${read('terminal-tile.js')}`, context);
    const TerminalTile = win.TerminalTile as { prototype: object };
    const tile = Object.create(TerminalTile.prototype) as App;
    tile._destroyed = false;
    tile._socketUrl = 'wss://codeman.test/ws/sessions/s1/terminal';
    tile._reconnectTimer = null;
    tile._reconnectAttempts = 0;
    tile._openSocket = vi.fn();

    tile._scheduleReconnect(1006);
    timers.shift()!();
    expect(tile._openSocket).not.toHaveBeenCalled();
    expect(tile._reconnectTimer).toBeNull(); // reconnectNow() can re-arm it

    (win.app as { _signInExpired: boolean })._signInExpired = false;
    tile._scheduleReconnect(1006);
    timers.shift()!();
    expect(tile._openSocket).toHaveBeenCalledTimes(1);
  });
});

// ── Edge cases: unsent text, probe liveness, proxy mode learned late, the composed page ──

describe('unsent text a reload would lose', () => {
  it.each([
    ['a line typed with local echo, not yet sent', (app: App) => (app._localEchoOverlay = { pendingText: 'ls -la' })],
    ["a CJK draft (the field's own check)", () => cjkStub.hasUnsentText.mockReturnValue(true)],
  ])('%s: unsent text, and the button asks first', async (_what, arrange) => {
    const app = makeApp();
    arrange(app);
    answer(401);
    await app._probeSignIn('sse');
    expect(app._signInExpired).toBe(true);
    expect(app._hasUnsentText()).toBe(true);
    const confirm = vi.fn(() => false);
    windowStub.confirm = confirm;
    try {
      app.signInAgain();
      expect(confirm).toHaveBeenCalledWith('Unsent or unsaved text is lost when the page reloads. Sign in again now?');
      expect(reloadSpy).not.toHaveBeenCalled();
    } finally {
      delete windowStub.confirm;
    }
  });

  const queued = (app: App, data: string) =>
    app._pendingDeliveries.set('s1', [{ seq: 1, data, useMux: false, ts: 0, tries: 0, sentAt: 0 }]);

  const expire = async (app: App) => {
    answer(401);
    await app._probeSignIn('sse');
    expect(app._signInExpired).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();
  };
  /** The person presses "Sign in again" and answers "no" if asked. */
  const press = (app: App) => {
    const confirm = vi.fn(() => false);
    windowStub.confirm = confirm;
    try {
      app.signInAgain();
    } finally {
      delete windowStub.confirm;
    }
    return confirm;
  };

  it('queued terminal input that is saved for the reload is not unsent: the button reloads without asking', async () => {
    const app = makeApp();
    queued(app, 'echo hi\r');
    await expire(app);
    // Saved when the expiry was noticed, so the reloaded page redelivers it.
    expect(JSON.parse(local.get('codeman:pendingInput')!).pending.s1[0].data).toBe('echo hi\r');
    expect(app._hasUnsentText()).toBe(false);
    const confirm = press(app);
    expect(confirm).not.toHaveBeenCalled();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('queued terminal input that storage refuses is unsent: the banner says so, and the button asks', async () => {
    const app = makeApp();
    queued(app, 'echo hi\r');
    storageThrows = true;
    await expire(app);
    // Known when the expiry was noticed, so the banner's second line says it.
    expect(app._reliablePersistLossy).toBe(true);
    expect(app._hasUnsentText()).toBe(true);
    const confirm = press(app);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('queued terminal input over the saved backlog limit is unsent: the button asks', async () => {
    const app = makeApp();
    app._reliableMaxBytes = 4;
    queued(app, 'longer than four');
    await expire(app);
    // Only the sequence counters were saved: the payload would not survive the reload.
    expect(JSON.parse(local.get('codeman:pendingInput')!).pending).toBeUndefined();
    expect(app._hasUnsentText()).toBe(true);
    const confirm = press(app);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it('a refused save with nothing queued loses nothing: the button reloads without asking', async () => {
    const app = makeApp();
    storageThrows = true;
    await expire(app);
    expect(app._hasUnsentText()).toBe(false);
    const confirm = press(app);
    expect(confirm).not.toHaveBeenCalled();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });
});

describe('probe liveness', () => {
  it('a probe that never answers is abandoned at the deadline; the next probe works, and the late answer is ignored', async () => {
    vi.useFakeTimers();
    try {
      const app = makeApp();
      let late!: (r: Res) => void;
      fetchSpy.mockReturnValueOnce(new Promise<Res>((r) => (late = r)));
      const first = app._probeSignIn('sse');
      const init = fetchSpy.mock.calls[0][1] as { signal?: { aborted: boolean } };
      expect(init.signal?.aborted).toBe(false);
      expect(await app._probeSignIn('retry', { force: true })).toBeUndefined(); // still in flight
      vi.advanceTimersByTime(policy.PROBE_TIMEOUT_MS);
      expect(init.signal?.aborted).toBe(true);
      expect(app._signInProbeInFlight).toBe(false);
      // The network is back: a new probe goes out and answers.
      answer(200);
      expect(await app._probeSignIn('retry', { force: true })).toBe('signed-in');
      // The abandoned request answers 401 after all: ignored, never an expiry.
      late({ type: 'basic', status: 401 });
      expect(await first).toBe('unreachable');
      expect(app._signInExpired).toBe(false);
      expect(app._signInProbeInFlight).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a ten-second deadline', () => {
    expect(policy.PROBE_TIMEOUT_MS).toBe(10_000);
  });

  it('a wall clock set back does not suppress probes (the throttle is monotonic)', async () => {
    const app = makeApp();
    answer(200);
    expect(await app._probeSignIn('a')).toBe('signed-in');
    const realNow = vm.runInContext('Date.now', appContext);
    vm.runInContext('Date.now = () => 1000', appContext); // an hour (decades) back
    try {
      perfClock += policy.PROBE_MIN_INTERVAL_MS;
      answer(200);
      expect(await app._probeSignIn('b')).toBe('signed-in');
    } finally {
      (appContext as Record<string, unknown>).__realNow = realNow;
      vm.runInContext('Date.now = __realNow', appContext);
    }
  });
});

describe('proxy mode learned from a probe', () => {
  it("a probe's 200 that reports viaTrustedProxy makes a later 401 an expiry", async () => {
    const app = makeApp({ viaTrustedProxy: false });
    answer(200, 'basic', { data: { username: 'alice', viaTrustedProxy: true } });
    expect(await app._probeSignIn('retry', { force: true })).toBe('signed-in');
    expect(app._viaTrustedProxy()).toBe(true);
    expect(windowStub.__codemanUser).toEqual(expect.objectContaining({ viaTrustedProxy: false })); // not replaced
    answer(401);
    expect(await app._probeSignIn('fetch', { force: true })).toBe('expired');
  });

  it.each([
    ['viaTrustedProxy: false', { data: { username: 'alice', viaTrustedProxy: false } }],
    ['no flag', { data: { username: 'alice' } }],
    ['no JSON body', undefined],
  ])("a 200 with %s teaches nothing, and a 401 stays 'unknown'", async (_what, body) => {
    const app = makeApp({ viaTrustedProxy: false });
    if (body === undefined) fetchSpy.mockResolvedValueOnce({ type: 'basic', status: 200 });
    else answer(200, 'basic', body);
    await app._probeSignIn('retry', { force: true });
    answer(401);
    expect(await app._probeSignIn('fetch', { force: true })).toBe('unknown');
    expect(app._signInExpired).toBe(false);
  });
});

// ── the real scripts composed: constants.js + app.js + admin-ui.js + input-cjk.js ──
//
// One context whose global IS the window, as in a browser: `fetch` in app.js is
// `window.fetch`, so the base-path wrapper (constants.js) and the observer
// (admin-ui.js) wrap each other in their real order.

const PHANTOM = '\u200b';

function makeComposedPage({ base = '', boot }: { base?: string; boot: () => Promise<Res> }) {
  const net = vi.fn<(...args: unknown[]) => Promise<Res>>();
  net.mockImplementationOnce(boot);
  const textarea = {
    value: '',
    placeholder: '',
    style: {} as Record<string, string>,
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(a: number, b: number) {
      this.selectionStart = a;
      this.selectionEnd = b;
    },
    setAttribute: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    blur: vi.fn(),
    focus: vi.fn(),
  };
  const reload = vi.fn();
  const g: Record<string, unknown> = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    innerWidth: 1400,
    innerHeight: 900,
    console: { ...console, log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    performance: { now: () => perfClock },
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class HTMLCanvasElement {},
    WebSocket: { OPEN: 1 },
    VoiceInput: { cleanup: vi.fn() },
    URL,
    AbortController,
    CustomEvent: class {
      constructor(
        public type: string,
        public detail?: unknown
      ) {}
    },
    __CODEMAN_BASE__: base,
    fetch: (...args: unknown[]) => net(...args),
    navigator: { onLine: true, userAgent: 'test' },
    location: {
      protocol: 'https:',
      host: 'codeman.test',
      origin: 'https://codeman.test',
      href: `https://codeman.test${base}/`,
      pathname: `${base}/`,
      search: '',
      hash: '',
      reload,
    },
    history: { replaceState: vi.fn(), state: null },
    document: {
      readyState: 'complete',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      documentElement: { dataset: {} },
      activeElement: null,
      getElementById: (id: string) => (id === 'cjkInput' ? textarea : null),
      body: { classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn(), contains: () => false } },
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, classList: { add: vi.fn() } }),
    },
    localStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    MobileDetection: { isTouchDevice: () => false, isHandheldDevice: () => false, getDeviceType: () => 'desktop' },
    KeyboardHandler: { updateLayoutForKeyboard: vi.fn() },
    KeyboardAccessoryBar: { hasUnsentComposerText: () => false, isCtrlArmed: () => false, clearCtrl: vi.fn() },
  };
  g.window = g;
  const ctx = vm.createContext(g);
  vm.runInContext(`${read('constants.js')}\n${read('app.js')}\nglobalThis.__CodemanApp = CodemanApp;`, ctx);
  vm.runInContext(read('input-cjk.js'), ctx, { filename: 'input-cjk.js' });
  const Proto = (g.__CodemanApp as { prototype: object }).prototype;
  const app = Object.create(Proto) as App;
  Object.assign(app, {
    _signInExpired: false,
    _signInProbeInFlight: false,
    _signInProbeToken: null,
    _lastSignInProbeAt: null,
    _viaTrustedProxyFromProbe: false,
    _reliablePersistLossy: false,
    _pendingDeliveries: new Map(),
    _seqCounters: new Map(),
    _reliableMaxBytes: 256 * 1024,
    _localEchoOverlay: null,
    _connectionStatus: 'connected',
    _lastOfflineUiKey: '',
    eventSource: { close: vi.fn() },
    _updateConnectionLossUi: vi.fn(),
    connectSSE: vi.fn(),
    _connectWs: vi.fn(),
    _tilesOwnTerminal: () => false,
    activeSessionId: 's1',
    _wsState: 'connected',
  });
  g.app = app;
  // The real admin boot: installs the observer and asks GET /api/me once.
  vm.runInContext(read('admin-ui.js'), ctx, { filename: 'admin-ui.js' });
  const CjkInput = vm.runInContext('CjkInput', ctx) as {
    init(o: { send: (t: string) => void }): unknown;
    setHoldUntilEnter(on: boolean): void;
    stashDraft(id: string): void;
    clear(o?: { discard?: boolean }): void;
    restoreDraft(id: string): void;
    hasUnsentText(): boolean;
  };
  CjkInput.init({ send: vi.fn() });
  const pageFetch = g.fetch as (input: unknown, init?: unknown) => Promise<Res>;
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return { g, app, net, textarea, reload, CjkInput, pageFetch, settle };
}

const res = (status: number, body: unknown = { data: { username: 'alice', viaTrustedProxy: true } }) =>
  Promise.resolve({ type: 'basic', status, ok: status >= 200 && status < 300, json: async () => body } as Res);

describe('composed page', () => {
  it('under a base path, a failed API call through both wrappers starts the probe on the mounted /api/me', async () => {
    const page = makeComposedPage({ base: '/codeman', boot: () => res(200) });
    await page.settle();
    expect(page.net.mock.calls[0][0]).toBe('/codeman/api/me'); // the boot, prefixed by the inner wrapper
    page.net.mockImplementationOnce(() => res(401)); // the page's own request
    page.net.mockImplementationOnce(() => res(401)); // the probe
    await page.pageFetch('/api/sessions');
    await page.settle();
    expect(page.net.mock.calls.map((c) => c[0])).toEqual([
      '/codeman/api/me',
      '/codeman/api/sessions',
      '/codeman/api/me',
    ]);
    expect(page.app._signInExpired).toBe(true);
  });

  it('under a base path, a non-API request and another origin still start nothing', async () => {
    const page = makeComposedPage({ base: '/codeman', boot: () => res(200) });
    await page.settle();
    page.net.mockImplementation(() => res(401));
    await page.pageFetch('/vendor/xterm.min.js');
    await page.pageFetch('https://elsewhere.test/api/x');
    await page.settle();
    expect(page.net).toHaveBeenCalledTimes(3); // boot + the two requests, no probe
    expect(page.app._signInExpired).toBe(false);
  });

  it('a failed boot, then a probe answering 200, then a 401: an expiry (the flag came from the probe)', async () => {
    const page = makeComposedPage({ boot: () => Promise.reject(new TypeError('Failed to fetch')) });
    await page.settle();
    expect((page.g.__codemanUser as { viaTrustedProxy?: boolean }).viaTrustedProxy).toBeUndefined();
    page.net.mockImplementationOnce(() => res(200)); // the person presses Retry: the probe
    await page.app._probeSignIn('retry', { force: true });
    page.net.mockImplementationOnce(() => res(401)); // a later request
    page.net.mockImplementationOnce(() => res(401)); // its probe
    perfClock += 10_000;
    await page.pageFetch('/api/sessions');
    await page.settle();
    expect(page.app._signInExpired).toBe(true);
  });

  it("the real CJK field's phantom is not unsent text: the button reloads without asking", async () => {
    const page = makeComposedPage({ boot: () => res(200) });
    await page.settle();
    expect(page.textarea.value).toBe(PHANTOM); // CjkInput.init() put it there
    expect(page.CjkInput.hasUnsentText()).toBe(false);
    expect(page.app._hasUnsentText()).toBe(false);
    page.net.mockImplementationOnce(() => res(401));
    await page.app._probeSignIn('sse');
    expect(page.app._signInExpired).toBe(true);
    expect(page.reload).not.toHaveBeenCalled(); // the banner: the person chooses the moment
    const confirm = vi.fn(() => false);
    page.g.confirm = confirm;
    page.app.signInAgain();
    expect(confirm).not.toHaveBeenCalled();
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('real text in the CJK field, or a Send-on-Enter draft stashed for another session, is unsent text', async () => {
    const page = makeComposedPage({ boot: () => res(200) });
    await page.settle();
    page.CjkInput.setHoldUntilEnter(true);
    page.CjkInput.restoreDraft('s1');
    page.textarea.value = PHANTOM + 'half an answer';
    expect(page.app._hasUnsentText()).toBe(true);
    // Switch away: the draft is stashed and the field is back to the phantom alone.
    page.CjkInput.stashDraft('s1');
    page.CjkInput.clear();
    expect(page.textarea.value).toBe(PHANTOM);
    expect(page.app._hasUnsentText()).toBe(true);
    // Thrown away with the clear-line key: nothing left to lose.
    page.CjkInput.restoreDraft('s1');
    page.CjkInput.clear({ discard: true });
    expect(page.app._hasUnsentText()).toBe(false);
  });
});

describe('CodemanBase.fetchUrl', () => {
  it.each(['/codeman', ''])('names exactly the URL the base-path wrapper requests (base %o)', async (base) => {
    const sent: string[] = [];
    const g: Record<string, unknown> = {
      __CODEMAN_BASE__: base,
      URL,
      Request,
      location: { origin: 'https://codeman.test', href: 'https://codeman.test/' },
      fetch: (input: unknown) => {
        sent.push(input instanceof Request ? input.url : String(input));
        return Promise.resolve({});
      },
    };
    g.window = g;
    const ctx = vm.createContext(g);
    vm.runInContext(read('constants.js'), ctx, { filename: 'constants.js' });
    const CB = g.CodemanBase as { fetchUrl(input: unknown): string };
    const inputs = [
      '/api/sessions',
      '/codeman/api/sessions', // already prefixed
      'api/relative',
      'https://elsewhere.test/api/x',
      new Request('https://codeman.test/api/me?x=1'),
      new Request('https://elsewhere.test/api/me'),
      new URL('https://codeman.test/api/url-object'),
    ];
    for (const input of inputs) {
      await (g.fetch as (i: unknown) => Promise<unknown>)(input);
      expect(CB.fetchUrl(input), String(input)).toBe(sent.at(-1));
    }
  });
});

describe('an abandoned probe teaches nothing; the save marker recovers', () => {
  const lateCase = async (late: 'headers' | 'body') => {
    vi.useFakeTimers();
    try {
      const app = makeApp({ viaTrustedProxy: false });
      // Probe A: either its headers or its body arrive only after the deadline.
      let releaseHeaders!: (r: Res) => void;
      let releaseBody!: (b: unknown) => void;
      const body = new Promise((r) => (releaseBody = r));
      if (late === 'headers') fetchSpy.mockReturnValueOnce(new Promise<Res>((r) => (releaseHeaders = r)));
      else fetchSpy.mockResolvedValueOnce({ type: 'basic', status: 200, ok: true, json: () => body });
      const a = app._probeSignIn('a');
      await Promise.resolve();
      vi.advanceTimersByTime(policy.PROBE_TIMEOUT_MS);
      expect(app._signInProbeInFlight).toBe(false);
      // Probe B goes out and stays in flight.
      let releaseB!: (r: Res) => void;
      fetchSpy.mockReturnValueOnce(new Promise<Res>((r) => (releaseB = r)));
      const b = app._probeSignIn('b', { force: true });
      const tokenB = app._signInProbeToken;
      expect(tokenB).not.toBeNull();
      // A's answer lands now, saying the page goes through the proxy.
      const proxyBody = { data: { username: 'alice', viaTrustedProxy: true } };
      if (late === 'headers') releaseHeaders({ type: 'basic', status: 200, ok: true, json: async () => proxyBody });
      else releaseBody(proxyBody);
      expect(await a).toBe('unreachable');
      expect(app._viaTrustedProxyFromProbe).toBe(false); // not learned from an abandoned probe
      expect(app._signInProbeToken).toBe(tokenB); // B still owns the slot
      expect(app._signInProbeInFlight).toBe(true);
      // B answers 401: without the flag that is not an expiry.
      releaseB({ type: 'basic', status: 401, ok: false });
      expect(await b).toBe('unknown');
      expect(app._signInExpired).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  };
  it('late 200 headers of an abandoned probe, with a newer probe in flight', () => lateCase('headers'));
  it('a late 200 body of an abandoned probe, with a newer probe in flight', () => lateCase('body'));

  it('the same body arriving in time does teach the flag', async () => {
    const app = makeApp({ viaTrustedProxy: false });
    answer(200, 'basic', { data: { username: 'alice', viaTrustedProxy: true } });
    await app._probeSignIn('a');
    expect(app._viaTrustedProxyFromProbe).toBe(true);
  });

  const record = (data: string, seq = 1) => ({ seq, data, useMux: false, ts: 0, tries: 0, sentAt: 0 });

  it('a failed save marks the queue as lost to a reload; the next successful save clears the mark', () => {
    const app = makeApp();
    app._pendingDeliveries.set('s1', [record('echo hi\r')]);
    storageThrows = true;
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(true);
    storageThrows = false;
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(false);
    storageThrows = true;
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(true);
  });

  it('a queue that drains to empty clears the mark, even while storage still refuses', () => {
    const app = makeApp();
    app._pendingDeliveries.set('s1', [record('echo hi\r')]);
    storageThrows = true;
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(true);
    app._pendingDeliveries.set('s1', []); // delivered and acknowledged
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(false);
    expect(app._hasUnsentText()).toBe(false);
  });

  it('an over-limit queue that shrinks back under the limit clears the mark', () => {
    const app = makeApp();
    app._reliableMaxBytes = 8;
    app._pendingDeliveries.set('s1', [record('0123456789')]);
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(true);
    app._pendingDeliveries.set('s1', [record('0123', 2)]);
    app._persistReliableNow();
    expect(app._reliablePersistLossy).toBe(false);
    expect(JSON.parse(local.get('codeman:pendingInput')!).pending.s1[0].data).toBe('0123');
  });
});

// ── While expired: no probe on a failure, the polls pause, one slow recheck ──

describe('while expired, the page stands down', () => {
  const ctxInterval = (appContext as unknown as { setInterval: ReturnType<typeof vi.fn> }).setInterval;
  const ctxClearInterval = (appContext as unknown as { clearInterval: ReturnType<typeof vi.fn> }).clearInterval;

  it.each([
    ['a proxy 401', { status: 401, type: 'basic' }, null, false],
    ['an opaque redirect', { status: 0, type: 'opaqueredirect' }, null, false],
    ['a network error', null, new TypeError('Failed to fetch'), false],
    ['a 2xx', { status: 200, type: 'basic' }, null, true],
  ])('a request answered with %s probes: %s', (_what, res, err, probes) => {
    const app = makeApp();
    app._signInExpired = true;
    app._probeSignIn = vi.fn();
    app._noteApiFetchOutcome('/api/system/stats', res, err);
    expect(app._probeSignIn).toHaveBeenCalledTimes(probes ? 1 : 0);
  });

  it('one slow recheck while expired, on a visible page only, gone once a probe answers 200', async () => {
    ctxInterval.mockReset().mockReturnValue(4242);
    ctxClearInterval.mockReset();
    const app = makeApp();
    app._signInRecheckTimer = null;
    app._onSignInExpired('fetch');
    app._onSignInExpired('fetch'); // a second detection adds no second timer
    const calls = ctxInterval.mock.calls.filter(([, ms]) => ms === 60000);
    expect(calls).toHaveLength(1);
    expect(app._signInRecheckTimer).toBe(4242);
    const tick = calls[0][0] as () => void;

    doc.visibilityState = 'hidden';
    tick();
    expect(fetchSpy).not.toHaveBeenCalled();

    doc.visibilityState = 'visible';
    app.eventSource = { close: vi.fn() };
    answer(200); // signed in again in another tab
    tick();
    await vi.waitFor(() => expect(app._signInExpired).toBe(false));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/api\/me$/);
    expect(ctxClearInterval).toHaveBeenCalledWith(4242);
    expect(app._signInRecheckTimer).toBeNull();
  });

  it('the crash-diag beacon pauses while expired and resumes after', () => {
    const beacon = vi.fn(() => true);
    (appContext as unknown as { navigator: Record<string, unknown> }).navigator.sendBeacon = beacon;
    const app = makeApp();
    (appContext as unknown as { __beaconApp: App }).__beaconApp = app;
    vm.runInContext('app = globalThis.__beaconApp;', appContext);
    try {
      app._signInExpired = true;
      vm.runInContext('_crashDiagBeacon()', appContext);
      expect(beacon).not.toHaveBeenCalled();
      app._signInExpired = false;
      vm.runInContext('_crashDiagBeacon()', appContext);
      expect(beacon).toHaveBeenCalledTimes(1);
      expect(String(beacon.mock.calls[0][0])).toMatch(/\/api\/crash-diag$/);
    } finally {
      vm.runInContext('app = undefined;', appContext);
    }
  });

  /** One mixin file on a bare CodemanApp, its methods called on a plain object. */
  function loadMixin(file: string, extra: Record<string, unknown> = {}) {
    const timers: Array<() => void> = [];
    const context = vm.createContext({
      window: {},
      document: {
        hidden: false,
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        getElementById: () => ({ style: { display: '' } }),
      },
      console,
      setInterval: vi.fn((fn: () => void) => {
        timers.push(fn);
        return timers.length;
      }),
      clearInterval: vi.fn(),
      ...extra,
    });
    vm.runInContext(`class CodemanApp {}\n${read(file)}\nglobalThis.__P = CodemanApp.prototype;`, context);
    const proto = (context as unknown as { __P: Record<string, (...a: unknown[]) => unknown> }).__P;
    return { proto, timers };
  }

  it('system stats: no request while expired, one after', async () => {
    const statsFetch = vi.fn(async () => ({ json: async () => ({ data: {} }) }));
    const { proto } = loadMixin('panels-ui.js', { fetch: statsFetch });
    const self = { _signInExpired: true, updateSystemStatsDisplay: vi.fn(), loadAppSettingsFromStorage: () => ({}) };
    await proto.fetchSystemStats.call(self);
    expect(statsFetch).not.toHaveBeenCalled();
    self._signInExpired = false;
    await proto.fetchSystemStats.call(self);
    expect(statsFetch).toHaveBeenCalledTimes(1);
  });

  it('foreign sessions: the poll skips while expired', () => {
    const { proto } = loadMixin('foreign-sessions.js');
    const self = { _signInExpired: true, loadForeignSessions: vi.fn() };
    proto._foreignPollTick.call(self);
    expect(self.loadForeignSessions).not.toHaveBeenCalled();
    self._signInExpired = false;
    proto._foreignPollTick.call(self);
    expect(self.loadForeignSessions).toHaveBeenCalledTimes(1);
  });

  it('git status: the tick skips while expired', () => {
    const { proto } = loadMixin('git-status-ui.js');
    const self = {
      _signInExpired: true,
      activeSessionId: 's1',
      _gitStatusSessionId: 's1',
      _gitStatusFetchedAt: 0,
      refreshGitStatus: vi.fn(),
    };
    proto._gitStatusTick.call(self);
    expect(self.refreshGitStatus).not.toHaveBeenCalled();
    self._signInExpired = false;
    proto._gitStatusTick.call(self);
    expect(self.refreshGitStatus).toHaveBeenCalledTimes(1);
  });

  it('host wake: the timer skips while expired; a tab activation still asks', () => {
    const { proto } = loadMixin('host-wake-ui.js');
    const remote = { host: 'mac.test', label: 'Mac', wakeMac: 'aa:bb:cc:dd:ee:ff' };
    const self: Record<string, unknown> = {
      _signInExpired: true,
      activeSessionId: 's1',
      sessions: new Map([['s1', { remote }]]),
      _hostWake: null,
      _hostWakeState: () => ({}),
      _renderHostWakeBanner: vi.fn(),
      _pollHostReachability: vi.fn(),
    };
    proto._hostWakeTick.call(self, { periodic: true });
    expect(self._pollHostReachability).not.toHaveBeenCalled();
    proto._hostWakeTick.call(self, { periodic: false }); // the person switched to the tab
    expect(self._pollHostReachability).toHaveBeenCalledTimes(1);
    self._signInExpired = false;
    proto._hostWakeTick.call(self, { periodic: true });
    expect(self._pollHostReachability).toHaveBeenCalledTimes(2);
  });

  it('case picker: the refresh timer skips while expired; opening the picker still reads once', () => {
    const { proto, timers } = loadMixin('session-ui.js');
    const self = { _signInExpired: true, _casePickerRefreshTimer: null, refreshCasePickerCases: vi.fn() };
    proto._startCasePickerRefresh.call(self);
    expect(self.refreshCasePickerCases).toHaveBeenCalledTimes(1); // the opening read
    timers[0]();
    expect(self.refreshCasePickerCases).toHaveBeenCalledTimes(1);
    self._signInExpired = false;
    timers[0]();
    expect(self.refreshCasePickerCases).toHaveBeenCalledTimes(2);
  });

  it('run summary: the auto-refresh skips while expired', () => {
    const { proto, timers } = loadMixin('respawn-ui.js');
    const self = {
      _signInExpired: true,
      runSummaryAutoRefreshTimer: null,
      runSummarySessionId: 's1',
      loadRunSummary: vi.fn(),
    };
    proto.startRunSummaryAutoRefresh.call(self);
    timers[0]();
    expect(self.loadRunSummary).not.toHaveBeenCalled();
    self._signInExpired = false;
    timers[0]();
    expect(self.loadRunSummary).toHaveBeenCalledWith('s1');
  });
});

// ── Recovery with the stream still open: the real methods together ──────────
//
// app.js, terminal-tile.js, api-client.js and chat-view.js in one context;
// the expiry and the recovery both come from real probes (_probeSignIn).

describe('recovery while the stream stayed open (composed)', () => {
  type FakeSocket = { url: string; readyState: number; close: () => void; send: () => void };
  const sockets: FakeSocket[] = [];
  class FakeWebSocket {
    static OPEN = 1;
    url: string;
    readyState = 0;
    constructor(url: string) {
      this.url = url;
      sockets.push(this as unknown as FakeSocket);
    }
    close() {}
    send() {}
  }
  const ctx = appContext as unknown as Record<string, unknown>;
  let savedWebSocket: unknown;

  beforeAll(() => {
    for (const file of ['terminal-tile.js', 'api-client.js', 'chat-view.js']) {
      vm.runInContext(read(file), appContext, { filename: file });
    }
  });
  beforeEach(() => {
    sockets.length = 0;
    savedWebSocket = ctx.WebSocket;
    ctx.WebSocket = FakeWebSocket;
  });
  afterEach(() => {
    ctx.WebSocket = savedWebSocket;
    delete windowStub.app;
    vi.useRealTimers();
  });

  /** A page whose stream and main terminal socket stay healthy throughout. */
  function healthyPage() {
    const app = makeApp();
    app.eventSource = { close: vi.fn() };
    app._connectionStatus = 'connected';
    app._wsState = 'connected';
    app._updateConnectionIndicator = vi.fn();
    app._postDraining = new Set();
    windowStub.app = app;
    return app;
  }
  const expire = async (app: App) => {
    answer(401);
    expect(await app._probeSignIn('fetch')).toBe('expired');
  };
  const recover = async (app: App) => {
    app._lastSignInProbeAt = null;
    answer(200);
    expect(await app._probeSignIn('recheck')).toBe('signed-in');
  };
  const urls = () => fetchSpy.mock.calls.map(([u]) => String(u));

  it('the split view’s second terminal, dropped while expired, reconnects on recovery; the healthy main socket and stream are left alone', async () => {
    const app = healthyPage();
    const TerminalTile = windowStub.TerminalTile as { prototype: object };
    const pane = Object.create(TerminalTile.prototype) as App;
    Object.assign(pane, {
      sessionId: 's2',
      _destroyed: false,
      _stoppedCode: null,
      _socketUrl: 'wss://codeman.test/ws/sessions/s2/terminal',
      _reconnectTimer: null,
      _reconnectAttempts: 0,
      ws: null,
      _loadRunning: false,
      _writeDisconnectedMarker: vi.fn(),
      _unregisterInputSocket: vi.fn(),
    });
    app._splitPane = pane;

    await expire(app);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    pane._onSocketClosed({ code: 1006 }); // its socket drops while expired
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(0); // its retry stood down
    expect(pane._reconnectTimer).toBeNull(); // and left no timer behind
    vi.useRealTimers();

    await recover(app);
    expect(sockets.map((s) => s.url)).toEqual(['wss://codeman.test/ws/sessions/s2/terminal']);
    expect(app._connectWs).not.toHaveBeenCalled(); // the main socket was healthy
    expect(app.connectSSE).not.toHaveBeenCalled();
    expect(app.eventSource.close).not.toHaveBeenCalled();
  });

  it('a split pane whose socket is open is not reopened on recovery', async () => {
    const app = healthyPage();
    const pane = { reconnectNow: vi.fn() };
    app._splitPane = pane;
    await expire(app);
    await recover(app);
    expect(pane.reconnectNow).toHaveBeenCalledTimes(1);
    const TerminalTile = windowStub.TerminalTile as { prototype: Record<string, (...a: unknown[]) => unknown> };
    const open = Object.assign(Object.create(TerminalTile.prototype), {
      _destroyed: false,
      _stoppedCode: null,
      _socketUrl: 'wss://codeman.test/ws/sessions/s2/terminal',
      ws: { readyState: 1 },
      _openSocket: vi.fn(),
    });
    TerminalTile.prototype.reconnectNow.call(open);
    expect(open._openSocket).not.toHaveBeenCalled();
  });

  function chatPage() {
    const app = healthyPage();
    app._chatView = { sessionId: 's1', root: { hidden: false }, loading: false, reloadTimer: null };
    app._chatViewRender = vi.fn();
    app._chatViewRenderStatus = vi.fn();
    return app;
  }

  it('the chat view sends nothing on transcript events while expired, and reads once on recovery with no further event', async () => {
    const app = chatPage();
    await expire(app);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 0; i < 5; i++) {
      app._onChatViewTranscriptUpdate({ sessionId: 's1' }); // the open stream keeps delivering
      vi.advanceTimersByTime(800);
    }
    app.onChatViewTurnEvent('s1', true, false); // the turn ends while expired
    vi.advanceTimersByTime(800);
    vi.useRealTimers();
    expect(urls().filter((u) => u.includes('last-response'))).toHaveLength(0);

    const before = fetchSpy.mock.calls.length;
    answer(200); // the recheck's /api/me
    answer(200, 'basic', { success: true, data: { messages: [{ role: 'assistant', text: 'done' }] } });
    app._lastSignInProbeAt = null;
    await app._probeSignIn('recheck');
    await vi.waitFor(() => expect(app._chatViewRender).toHaveBeenCalledTimes(1));
    const after = urls().slice(before);
    expect(after[0]).toMatch(/\/api\/me$/);
    expect(after.filter((u) => u.includes('last-response?context=full'))).toHaveLength(1);
    expect(app.connectSSE).not.toHaveBeenCalled();
    expect(app.eventSource.close).not.toHaveBeenCalled();
  });

  it('a read refused in flight across the expiry is read again after recovery', async () => {
    const app = chatPage();
    let release!: (r: Res) => void;
    fetchSpy.mockReturnValueOnce(new Promise<Res>((r) => (release = r)));
    app._chatViewFetch(); // started while signed in, still pending
    await expire(app);
    answer(200); // the recheck's /api/me
    answer(200, 'basic', { success: true, data: { messages: [{ role: 'assistant', text: 'done' }] } });
    app._lastSignInProbeAt = null;
    await app._probeSignIn('recheck'); // recovery's read waits behind the pending one
    release({ type: 'basic', status: 401, ok: false }); // the old read comes back refused
    await vi.waitFor(() => expect(app._chatViewRender).toHaveBeenCalledTimes(1));
    expect(urls().filter((u) => u.includes('last-response'))).toHaveLength(2);
  });

  it('recovery cancels a chat debounce still pending: one read, not two', async () => {
    const app = chatPage();
    await expire(app);
    app._onChatViewTranscriptUpdate({ sessionId: 's1' }); // its 250 ms debounce is pending
    answer(200);
    answer(200, 'basic', { success: true, data: { messages: [] } });
    await recover(app);
    await vi.waitFor(() => expect(app._chatViewRender).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 400)); // past the debounce
    expect(urls().filter((u) => u.includes('last-response'))).toHaveLength(1);
  });

  it('recovery reads nothing for a chat view that is not showing', async () => {
    const app = chatPage();
    app._chatView.root.hidden = true;
    await expire(app);
    const before = fetchSpy.mock.calls.length;
    await recover(app);
    expect(
      urls()
        .slice(before)
        .filter((u) => u.includes('last-response'))
    ).toHaveLength(0);
  });

  const record = (data: string, seq: number) => ({ seq, data, sentAt: 0, tries: 0 });

  it('queued input waits while expired (kept, saved, not posted) and goes out in order after recovery', async () => {
    const app = healthyPage();
    app._wsState = 'disconnected'; // no usable socket: the POST fallback would carry it
    app._pendingDeliveries.set('s1', [record('ls', 1), record('\r', 2)]);
    await expire(app);
    const saved = JSON.parse(local.get('codeman:pendingInput')!);
    expect(saved.pending.s1.map((r: { seq: number }) => r.seq)).toEqual([1, 2]);
    const before = fetchSpy.mock.calls.length;
    for (let i = 0; i < 5; i++) app._redeliverSweep();
    await Promise.resolve();
    expect(fetchSpy.mock.calls.length).toBe(before); // no refused POST every 2 s
    expect(app._pendingDeliveries.get('s1')).toHaveLength(2);

    await recover(app);
    answer(200);
    answer(200);
    app._redeliverSweep(); // the sweep's next tick
    await vi.waitFor(() => expect(app._pendingDeliveries.has('s1')).toBe(false));
    const posts = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/api/sessions/s1/input'));
    expect(posts.map(([, init]) => JSON.parse((init as { body: string }).body).seq)).toEqual([1, 2]);
  });

  it('an expiry in the middle of a drain stops it after the frame in flight; the rest follows after recovery', async () => {
    const app = healthyPage();
    app._wsState = 'disconnected';
    app._pendingDeliveries.set('s1', [record('ls', 1), record('\r', 2)]);
    let release!: (r: Res) => void;
    fetchSpy.mockReturnValueOnce(new Promise<Res>((r) => (release = r)));
    app._drainSession('s1'); // frame 1 is in flight
    app._onSignInExpired('fetch'); // a probe elsewhere finds the expiry meanwhile
    release({ type: 'basic', status: 200, ok: true });
    await vi.waitFor(() => expect(app._postDraining.has('s1')).toBe(false));
    expect(app._pendingDeliveries.get('s1')!.map((r: { seq: number }) => r.seq)).toEqual([2]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await recover(app);
    answer(200);
    app._redeliverSweep();
    await vi.waitFor(() => expect(app._pendingDeliveries.has('s1')).toBe(false));
    const posts = fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/api/sessions/s1/input'));
    expect(posts.map(([, init]) => JSON.parse((init as { body: string }).body).seq)).toEqual([1, 2]);
  });
});
