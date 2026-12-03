/**
 * Expired sign-in: what a reload would lose, on the REAL page.
 *
 * The real index.html in jsdom, with the real constants.js, mobile-handlers.js,
 * voice-input.js, keyboard-accessory.js, input-cjk.js, app.js and panels-ui.js
 * loaded as script elements in the page's own order (after DOMContentLoaded, so
 * the app's own init never runs; the app object is the real prototype with the
 * state these checks read). The cases are the ones a synthetic DOM hid: the file
 * editor and the voice composer with the focus moved off their textarea, and the
 * fields every page has (the CJK field's phantom, the case picker's text).
 *
 * jsdom has no layout, so `getClientRects()` is replaced by a stand-in that
 * reads what hides an element on this page: the `hidden` attribute, an inline
 * `display: none`, the `hidden` class, a `.modal` that is not `.active` (and has
 * no inline display), and the file viewer without `.visible`. Network, confirm
 * and the reload itself are stubbed; nothing leaves the process.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const read = (f: string) => readFileSync(resolve(import.meta.dirname, `../src/web/public/${f}`), 'utf8');
const SCRIPTS = [
  'constants.js',
  'mobile-handlers.js',
  'voice-input.js',
  'keyboard-accessory.js',
  'input-cjk.js',
  'app.js',
  'panels-ui.js',
];
const PHANTOM = '​';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

async function bootRealPage() {
  const html = read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  const virtualConsole = new VirtualConsole(); // the real stylesheet is not parsed: no CSS noise
  const dom = new JSDOM(html, {
    url: 'https://codeman.test/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const w = dom.window as Any;
  if (w.document.readyState === 'loading') {
    await new Promise((r) => w.document.addEventListener('DOMContentLoaded', r));
  }
  const hides = (el: Any) =>
    el.hidden ||
    el.style?.display === 'none' ||
    el.classList?.contains('hidden') ||
    (el.classList?.contains('modal') && !el.classList.contains('active') && !el.style.display) ||
    (el.id === 'filePreviewOverlay' && !el.classList.contains('visible'));
  const rendered = (el: Any) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) if (hides(e)) return false;
    return el.isConnected;
  };
  w.Element.prototype.getClientRects = function () {
    return rendered(this) ? [{}] : [];
  };
  delete w.Element.prototype.checkVisibility; // the stand-in above is the layout
  // jsdom has no isContentEditable either; browsers derive it from the attribute.
  if (!('isContentEditable' in w.HTMLElement.prototype)) {
    Object.defineProperty(w.HTMLElement.prototype, 'isContentEditable', {
      get() {
        for (let e = this; e && e.nodeType === 1; e = e.parentElement) {
          const v = e.getAttribute('contenteditable');
          if (v === '' || v === 'true') return true;
          if (v === 'false') return false;
        }
        return false;
      },
    });
  }
  const net = vi.fn();
  w.fetch = (...args: unknown[]) => net(...args);
  w.confirm = vi.fn(() => false);
  for (const f of SCRIPTS) {
    const s = w.document.createElement('script');
    s.textContent = `${read(f)}\n;window.__loaded = ${JSON.stringify(f)};`;
    w.document.body.appendChild(s);
    expect(w.__loaded, `${f} evaluated`).toBe(f);
  }
  const grab = w.document.createElement('script');
  grab.textContent =
    'window.__CodemanApp = CodemanApp; window.__VoiceInput = VoiceInput; window.__CjkInput = CjkInput;';
  w.document.body.appendChild(grab);
  const app = Object.create(w.__CodemanApp.prototype) as Any;
  Object.assign(app, {
    _elemCache: {},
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
    connectSSE: vi.fn(),
    _connectWs: vi.fn(),
    _tilesOwnTerminal: () => false,
    activeSessionId: 's1',
    _wsState: 'connected',
    showToast: vi.fn(),
    _reloadForSignIn: vi.fn(),
  });
  w.app = app;
  // app.js declares `let app` at the top level, and the page's init assigns it;
  // the scripts read that binding, not window.app (voice-input.js _targetSession()).
  const bind = w.document.createElement('script');
  bind.textContent = 'app = window.app;';
  w.document.body.appendChild(bind);
  w.__codemanUser = { username: 'alice', role: 'user', multiUser: true, viaTrustedProxy: true };
  // What every page has: the CJK field with its phantom, and the toolbar's case
  // picker showing the selected case (session-ui.js updateCasePickerInput()).
  w.__CjkInput.init({ send: vi.fn() });
  w.document.getElementById('quickStartCaseSearch').value = 'testcase';
  const answer401 = () => net.mockResolvedValueOnce({ type: 'basic', status: 401, ok: false, json: async () => ({}) });
  /** The person comes back to the tab, and the probe says the sign-in has expired. */
  const returnAndExpire = async () => {
    answer401();
    return app._probeSignIn('visible');
  };
  return { w, app, net, VoiceInput: w.__VoiceInput, CjkInput: w.__CjkInput, returnAndExpire };
}

describe('sign-in expiry on the real page: what a reload would lose', () => {
  it('a fresh page holds nothing: the CJK phantom and the case picker are not work, so the button reloads without asking', async () => {
    const { w, app, returnAndExpire } = await bootRealPage();
    expect(w.document.getElementById('cjkInput').value).toBe(PHANTOM);
    expect(w.document.getElementById('quickStartCaseSearch').value).toBe('testcase');
    // Every text field the real markup has: none visible with text counts.
    const fields = [...w.document.querySelectorAll('textarea, input, [contenteditable]')];
    expect(fields.length).toBeGreaterThan(50);
    expect(fields.filter((el: Any) => app._isVisibleWorkField(el))).toEqual([]);
    expect(app._hasUnsentText()).toBe(false);
    expect(await returnAndExpire()).toBe('expired');
    expect(app._reloadForSignIn).not.toHaveBeenCalled(); // the banner, even with nothing to lose
    app.signInAgain();
    expect(w.confirm).not.toHaveBeenCalled();
    expect(app._reloadForSignIn).toHaveBeenCalledTimes(1);
  });

  it('the file editor with unsaved changes, focus on a toolbar button: the button asks', async () => {
    const { w, app, net, returnAndExpire } = await bootRealPage();
    w.document.getElementById('filePreviewOverlay').classList.add('visible');
    app.filePreviewEditTarget = { sessionId: 's1', filePath: '/w/notes.md' };
    net.mockResolvedValueOnce({
      status: 200,
      ok: true,
      json: async () => ({
        success: true,
        data: { content: 'line one\n', hash: 'h1', eol: 'lf', totalLines: 1, size: 9 },
      }),
    });
    await app.enterFilePreviewEdit();
    const editor = w.document.querySelector('#filePreviewBody textarea.file-preview-editor');
    expect(editor).not.toBeNull();
    editor.value = 'line one, changed\n';
    editor.dispatchEvent(new w.Event('input'));
    expect(app.filePreviewEdit.dirty).toBe(true);
    w.document.getElementById('filePreviewExpandBtn').focus();
    expect(w.document.activeElement.id).toBe('filePreviewExpandBtn');
    expect(app.hasUnsavedFileEdits()).toBe(true);
    expect(app._hasUnsentText()).toBe(true);
    expect(await returnAndExpire()).toBe('expired');
    expect(app._reloadForSignIn).not.toHaveBeenCalled();
    app.signInAgain();
    expect(w.confirm).toHaveBeenCalledWith('Unsent or unsaved text is lost when the page reloads. Sign in again now?');
    expect(app._reloadForSignIn).not.toHaveBeenCalled();
  });

  it('the file editor with nothing changed is not work', async () => {
    const { w, app, net } = await bootRealPage();
    w.document.getElementById('filePreviewOverlay').classList.add('visible');
    app.filePreviewEditTarget = { sessionId: 's1', filePath: '/w/notes.md' };
    net.mockResolvedValueOnce({
      status: 200,
      ok: true,
      json: async () => ({ success: true, data: { content: 'same\n', hash: 'h', eol: 'lf', totalLines: 1, size: 5 } }),
    });
    await app.enterFilePreviewEdit();
    w.document.getElementById('filePreviewExpandBtn').focus();
    expect(app.hasUnsavedFileEdits()).toBe(false);
    // The editor's textarea is visible and holds the file, but the editor answers
    // for it: the net leaves it alone, so an unchanged file does not ask.
    expect(app._hasUnsentText()).toBe(false);
  });

  it('the voice composer with a transcript, focus on its Send button: the button asks', async () => {
    const { w, app, VoiceInput, returnAndExpire } = await bootRealPage();
    VoiceInput._showComposeOverlay('dictated but not sent');
    w.document.querySelector('.voice-compose-overlay .paste-send').focus();
    expect(w.document.activeElement.className).toBe('paste-send');
    expect(VoiceInput.hasUnsentText()).toBe(true);
    expect(app._hasUnsentText()).toBe(true);
    expect(await returnAndExpire()).toBe('expired');
    expect(app._reloadForSignIn).not.toHaveBeenCalled();
    app.signInAgain();
    expect(w.confirm).toHaveBeenCalledTimes(1);
    expect(app._reloadForSignIn).not.toHaveBeenCalled();
    // Cancelled: nothing left.
    w.document.querySelector('.voice-compose-overlay .paste-cancel').click();
    expect(VoiceInput.hasUnsentText()).toBe(false);
    expect(app._hasUnsentText()).toBe(false);
  });

  it('the net: any visible text field with text counts wherever the focus is; a hidden one does not', async () => {
    const { w, app } = await bootRealPage();
    const filter = w.document.getElementById('sessionSidebarFilter');
    filter.value = 'deploy';
    w.document.body.focus();
    expect(filter.getClientRects().length).toBeGreaterThan(0); // the sidebar filter is on screen
    expect(app._hasUnsentText()).toBe(true);
    // A field inside a closed dialog: not rendered, not counted.
    const respawn = w.document.getElementById('modalRespawnPrompt');
    filter.value = '';
    expect(respawn.value).not.toBe(''); // the markup ships text in it
    expect(app._hasUnsentText()).toBe(false);
    // The dialog opens: now it counts.
    respawn.closest('.modal').classList.add('active');
    expect(app._hasUnsentText()).toBe(true);
  });

  it('a visible field the app writes for itself is excluded only by kind: combobox, read-only, disabled, xterm helper', async () => {
    const { w, app } = await bootRealPage();
    const make = (tag: string, attrs: Record<string, string>, value: string) => {
      const el = w.document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      el.value = value;
      w.document.body.appendChild(el);
      return el;
    };
    expect(app._isVisibleWorkField(make('input', { type: 'text', role: 'combobox' }, 'a case'))).toBe(false);
    expect(app._isVisibleWorkField(make('input', { type: 'text', readonly: '' }, 'shown only'))).toBe(false);
    expect(app._isVisibleWorkField(make('input', { type: 'text', disabled: '' }, 'off'))).toBe(false);
    expect(app._isVisibleWorkField(make('textarea', { class: 'xterm-helper-textarea' }, 'ls'))).toBe(false);
    expect(app._isVisibleWorkField(make('input', { type: 'number' }, '14'))).toBe(false);
    expect(app._isVisibleWorkField(make('input', { type: 'text' }, 'typed'))).toBe(true);
    const editable = w.document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.textContent = ' a note ';
    w.document.body.appendChild(editable);
    expect(editable.isContentEditable).toBe(true);
    expect(app._isVisibleWorkField(editable)).toBe(true);
    editable.textContent = '   ';
    expect(app._isVisibleWorkField(editable)).toBe(false);
  });
});
