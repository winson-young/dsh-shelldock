import test from 'node:test';
import assert from 'node:assert/strict';
import { quotePath, beginPathDrag, acceptsPathDrag, takePathDrop, insertDraftText } from '../src/client/terminal-path.js';
import { paneDraft, insertPaneDraft, applyCommandInsert, CommandBar } from '../src/client/command-bar.js';
import { createCwdProbe, TerminalPanel } from '../src/client/terminal-view.js';
import { createEmulator } from '../src/client/terminal-core.js';
import { useTerminalMouse } from '../src/client/terminal-mouse.js';

function dragEvent() {
  const values = new Map();
  return { prevented: 0, stopped: 0, preventDefault() { this.prevented++; }, stopPropagation() { this.stopped++; },
    dataTransfer: { clearData: () => values.clear(), setData: (type, value) => values.set(type, value),
      getData: type => values.get(type) || '', get types() { return [...values.keys()]; } } };
}

test('09.2 paths use literal POSIX quoting and reject every control character', () => {
  assert.equal(quotePath('/a b/$HOME;$(false)'), "'/a b/$HOME;$(false)'");
  assert.equal(quotePath("/a'b"), "'/a'\"'\"'b'");
  for (let n = 0; n < 160; n++) if (n < 32 || n >= 127) assert.throws(() => quotePath('/a' + String.fromCharCode(n)), TypeError);
  for (const value of ['', null, '/a\u202e', '/a\u200b', '/a\u2028', '/a\u2067', 'x'.repeat(4097)]) assert.throws(() => quotePath(value), TypeError);
});

test('09.2 only the registered same-window, same-session and same-pane drag is accepted once', () => {
  const event = dragEvent();
  assert.equal(beginPathDrag(event, 's', 'p', ['/a b', "/a'b"]), true);
  assert.equal(event.dataTransfer.types.length, 1);
  assert.equal(event.dataTransfer.getData('text/plain'), '');
  assert.equal(acceptsPathDrag(event, 's', 'p'), true);
  assert.equal(takePathDrop(event, 'other', 'p'), null);
  assert.equal(takePathDrop(event, 's', 'other'), null);
  const forged = dragEvent(); forged.dataTransfer.setData(event.dataTransfer.types[0], 'forged');
  assert.equal(takePathDrop(forged, 's', 'p'), null);
  assert.equal(takePathDrop(event, 's', 'p'), [quotePath('/a b'), quotePath("/a'b")].join(' '));
  assert.equal(takePathDrop(event, 's', 'p'), null);
  const external = dragEvent(); external.dataTransfer.setData('text/plain', 'echo do-not-run\n');
  assert.equal(takePathDrop(external, 's', 'p'), null); assert.equal(external.prevented, 1); assert.equal(external.stopped, 1);
  assert.equal(beginPathDrag(event, 's', 'p', ['/a\n']), false);
  assert.equal(acceptsPathDrag(event, 's', 'p'), false);
});

test('09.2 cancelled drags and separate module/window registries cannot replay paths', async () => {
  const event = dragEvent(); let end; event.currentTarget = { addEventListener: (name, callback) => { assert.equal(name, 'dragend'); end = callback; } };
  beginPathDrag(event, 's', 'p', ['/one']);
  const otherWindow = await import('../src/client/terminal-path.js?separate-window');
  assert.equal(otherWindow.takePathDrop(event, 's', 'p'), null);
  end(); assert.equal(takePathDrop(event, 's', 'p'), null);
});

test('09.2 insertion preserves text and selected content, adds only necessary spaces', () => {
  assert.deepEqual(insertDraftText('cat tail', "'/a b'", 4, 8), { text: "cat '/a b' tail", start: 11, end: 15 });
  assert.deepEqual(insertDraftText('cat', "'/a'"), { text: "cat '/a'", start: 8, end: 8 });
  assert.deepEqual(insertDraftText('', "'/a'"), { text: "'/a'", start: 4, end: 4 });
  assert.equal(insertDraftText('cat  tail', "'/a'", 4).text, "cat '/a' tail");
});

test('09.2 pane draft insertion preserves flags and saved selections without sending', () => {
  const cache = {}, other = {}, store = paneDraft(cache);
  store.edit({ text: 'cat tail', sensitive: true, expanded: true });
  const next = insertPaneDraft(cache, "'/a'", { value: 'cat tail', selectionStart: 4, selectionEnd: 8 });
  assert.equal(next.text, "cat '/a' tail"); assert.equal(store.read().sensitive, true); assert.equal(store.read().expanded, true);
  assert.equal(paneDraft(other).read().text, '');
  assert.equal(applyCommandInsert(cache, { text: "'/b'", nonce: 1, append: true }), true);
  assert.equal(store.read().text, "cat '/a' '/b' tail");
  assert.equal(store.read().text.slice(cache.composerCaret.start, cache.composerCaret.end), 'tail');
  assert.equal(applyCommandInsert(cache, { text: 'duplicate', nonce: 1, append: true }), false);
  assert.equal(applyCommandInsert(cache, { text: 'replacement', nonce: 2 }), true); assert.equal(store.read().text, 'replacement');
});

function probeHarness() {
  let clock = 0, serial = 0, allowed = true; const timers = new Map(), requests = [], notices = [];
  const channel = {}, cache = { channel, cwd: '' };
  const probe = createCwdProbe({ cache, channel, sessionId: 's', terminalId: 't', enabled: () => allowed,
    now: () => clock, setTimer: (fn, delay) => { const id = ++serial; timers.set(id, { fn, at: clock + delay }); return id; },
    clearTimer: id => timers.delete(id), onCwd: cwd => notices.push(cwd),
    api: (url, req) => { const deferred = Promise.withResolvers(); requests.push({ url, ...req, ...deferred }); return deferred.promise; } });
  const advance = async ms => {
    const target = clock + ms;
    while (true) {
      const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!entry || entry[1].at > target) break;
      clock = entry[1].at; timers.delete(entry[0]); entry[1].fn(); await Promise.resolve(); await Promise.resolve();
    }
    clock = target; await Promise.resolve(); await Promise.resolve();
  };
  const resolve = async (index, cwd) => { requests[index].resolve({ ok: true, cwd }); await Promise.resolve(); await Promise.resolve(); };
  return { probe, channel, cache, requests, notices, advance, resolve, timers, disable: () => { allowed = false; } };
}

test('09.2 cwd requests are debounced, throttled and never repeat the same directory notification', async () => {
  const h = probeHarness(); h.probe.trigger(); await h.advance(0);
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0].url, '/terminal/cwd');
  assert.deepEqual(h.requests[0].body, { sessionId: 's', terminalId: 't' });
  h.probe.trigger('output'); await h.advance(100); assert.equal(h.requests.length, 1);
  await h.resolve(0, '/home'); assert.deepEqual(h.notices, ['/home']);
  h.probe.trigger('submit'); await h.advance(1899); assert.equal(h.requests.length, 1); await h.advance(1); assert.equal(h.requests.length, 2);
  await h.resolve(1, '/home'); assert.deepEqual(h.notices, ['/home']);
  await h.advance(2000); h.probe.trigger('output'); await h.advance(300); h.probe.trigger('output');
  await h.advance(449); assert.equal(h.requests.length, 2); await h.advance(1); assert.equal(h.requests.length, 3);
  await h.resolve(2, '/next'); assert.deepEqual(h.notices, ['/home', '/next']); h.probe.stop();
});

test('09.2 disabled, closed, replaced and OSC7 channels discard requests and late replies', async () => {
  for (const mode of ['disabled', 'closed', 'replaced', 'osc']) {
    const h = probeHarness(); h.probe.trigger(); await h.advance(0);
    if (mode === 'disabled') { h.disable(); h.probe.cancel(); }
    if (mode === 'closed') h.probe.stop();
    if (mode === 'replaced') h.cache.channel = {};
    if (mode === 'osc') { h.channel.oscCwd = true; h.cache.cwd = '/osc'; h.probe.cancel(); }
    await h.resolve(0, '/late'); assert.deepEqual(h.notices, [], mode);
    h.probe.trigger('output'); await h.advance(10000); assert.equal(h.requests.length, 1, mode);
  }
  const h = probeHarness(); h.disable(); h.probe.trigger(); await h.advance(5000); assert.equal(h.requests.length, 0);
});

test('09.2 request timeout releases the slot and rejects unsafe or failed cwd values', async () => {
  const h = probeHarness(); h.probe.trigger(); await h.advance(3000);
  assert.equal(h.requests[0].signal.aborted, true); h.probe.trigger(); await h.advance(0); assert.equal(h.requests.length, 2);
  await h.resolve(0, '/stale'); assert.deepEqual(h.notices, []); await h.resolve(1, 'relative');
  for (const cwd of ['', '/bad\n', '/bad\u202e']) { await h.advance(2000); h.probe.trigger(); await h.advance(0); await h.resolve(h.requests.length - 1, cwd); }
  assert.deepEqual(h.notices, []); h.probe.stop(); assert.equal(h.timers.size, 0);
});

test('09.2 selection menu only adds locate for a selection, leaving smart right-click and app mouse mode intact', () => {
  let state, selection = '/tmp/path', copies = 0; const located = [];
  const em = { mouseMode: 0 }, channel = { emulator: em }, writer = { current: () => {} };
  const args = { h: (type, props) => props, R: { useState: () => [state, next => { state = next; }], useRef: value => ({ current: value }), useLayoutEffect() {} },
    cache: { channel, screen: em }, settings: { 'terminal.rightClickAction': 'menu' }, screenRef: { current: null }, gridRef: { current: null }, probeRef: { current: null },
    writer, active: true, hasScreen: true, selectedText: () => selection, copySelection: () => copies++, onLocatePath: text => located.push(text) };
  const event = { preventDefault() {} };
  useTerminalMouse(args).screenProps.onContextMenu(event);
  const item = useTerminalMouse(args).menu.items.find(row => row[0] === '在文件中定位'); assert.ok(item); item[1](); assert.deepEqual(located, ['/tmp/path']);
  selection = ''; useTerminalMouse(args).screenProps.onContextMenu(event); assert.equal(useTerminalMouse(args).menu.items.some(row => row[0] === '在文件中定位'), false);
  selection = '/another'; state = null; args.settings['terminal.rightClickAction'] = 'smart'; useTerminalMouse(args).screenProps.onContextMenu(event); assert.equal(copies, 1); assert.equal(state, null);
  args.settings['terminal.rightClickAction'] = 'menu'; em.mouseMode = 1000; useTerminalMouse(args).screenProps.onContextMenu(event); assert.equal(state, null);
});

test('09.2 missing Web Crypto does not break module loading or accept a drag', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    const isolated = await import('../src/client/terminal-path.js?no-web-crypto');
    assert.equal(isolated.quotePath('/a'), "'/a'"); assert.equal(isolated.beginPathDrag(dragEvent(), 's', 'p', ['/a']), false);
  } finally { Object.defineProperty(globalThis, 'crypto', descriptor); }
});

test('09.2 terminal and command bar drops only edit their own drafts; foreign drops never call PTY APIs', () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children });
  const R = { Fragment: 'fragment', useRef: current => ({ current }), useState: value => [value === 'idle' ? 'open' : typeof value === 'function' ? value() : value, () => {}],
    useMemo: fn => fn(), useCallback: fn => fn, useEffect() {}, useLayoutEffect() {}, useSyncExternalStore: (_, read) => read() };
  const channel = { emulator: createEmulator() }, cache = { channel, screen: channel.emulator };
  paneDraft(cache).edit({ text: 'cat' });
  const root = TerminalPanel({ h, R, api: assert.fail, screenCache: cache, activeSession: { sessionId: 's', status: 'connected', hostId: 'h' }, paneId: 'p', settings: {} });
  const event = dragEvent(); beginPathDrag(event, 's', 'p', ['/a b']); root.props.onDrop(event);
  assert.equal(paneDraft(cache).read().text, "cat '/a b'");
  const foreign = dragEvent(); foreign.dataTransfer.setData('text/plain', 'echo unexpected\n'); root.props.onDrop(foreign);
  assert.equal(paneDraft(cache).read().text, "cat '/a b'"); assert.equal(foreign.prevented, 1);
  const visit = node => node && typeof node === 'object' ? [node, ...node.children.flat(Infinity).flatMap(visit)] : [];
  const capture = visit(root).find(node => node.props.className === 'xd-term-capture');
  const input = { value: 'echo unexpected\n' }; capture.props.onChange({ nativeEvent: { inputType: 'insertFromDrop' }, currentTarget: input }); assert.equal(input.value, '');
  const other = {}, commandRef = { current: null };
  const bar = CommandBar({ h, R, api: assert.fail, cache: other, commandRef, commandId: 'c', sessionId: 's', paneId: 'other', active: true, sendInput: assert.fail });
  const form = visit(bar).find(node => node.type === 'form');
  const same = dragEvent(); beginPathDrag(same, 's', 'other', ['/next']); form.props.onDrop(same);
  assert.equal(paneDraft(other).read().text, "'/next'"); assert.equal(paneDraft(cache).read().text, "cat '/a b'");
  const wrong = dragEvent(); beginPathDrag(wrong, 's', 'p', ['/wrong']); form.props.onDrop(wrong); assert.equal(paneDraft(other).read().text, "'/next'");
});
