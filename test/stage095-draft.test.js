import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandDraftLayout, createCommandDraftStore, commandDraftStore, draftLines, draftLayout } from '../src/client/command-draft.js';
import { enCommandDraft } from '../src/client/en-command-draft.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const empty = { revision: 0, text: '', appendReturn: true, removeSent: false };
function server(initial = {}) {
  let saved = { ...empty, ...initial };
  const calls = [];
  const api = async (path, options) => {
    calls.push({ path, ...options });
    if (options?.method === 'POST') {
      if (options.body.baseRevision !== saved.revision) throw Error('conflict');
      saved = { revision: saved.revision + 1, text: options.body.text, appendReturn: options.body.appendReturn, removeSent: options.body.removeSent };
    }
    return { ok: true, draft: { ...saved } };
  };
  return { api, calls, saved: () => saved, external: patch => { saved = { ...saved, ...patch, revision: saved.revision + 1 }; } };
}
function fixture(t, initial) {
  const remote = server(initial);
  const store = createCommandDraftStore(remote.api);
  t.after(() => store.dispose());
  return { ...remote, store };
}

test('CMD-05: complete intersecting lines, next-line boundary, terminal empty rows and empty drafts', () => {
  const text = 'one\ntwo\nthree\n\n';
  assert.deepEqual(draftLines(text), { start: 0, end: 15, command: 'one\ntwo\nthree', selected: false });
  assert.deepEqual(draftLines(text, 1, 5), { start: 0, end: 8, command: 'one\ntwo', selected: true });
  assert.deepEqual(draftLines(text, 1, 4), { start: 0, end: 4, command: 'one', selected: true });
  assert.equal(draftLines(text, 4, 5).command, 'two');
  assert.equal(draftLines(text, 14, 15).command, '');
  assert.equal(draftLines('\nabc', 0, 1).command, '');
  assert.equal(draftLines(' \t\n\n').command, '');
  assert.equal(draftLines('echo\u001btest').command, 'echo\u001btest');
});

test('CMD-05: no writes before initial load, append once without replacing, undo clear and options', async t => {
  const f = fixture(t, { revision: 4, text: 'existing' });
  assert.equal(f.store.edit({ text: 'unsafe replacement' }), false);
  assert.equal(await f.store.flush(), false); assert.equal(f.calls.length, 0);
  await f.store.load();
  assert.equal(f.store.append({ nonce: 'n', text: 'new\r\nline' }), true);
  assert.equal(f.store.append({ nonce: 'n', text: 'new\r\nline' }), false);
  assert.equal(f.store.read().text, 'existing\nnew\nline');
  f.store.edit({ text: '' }); assert.equal(f.store.undo(), true);
  assert.equal(f.store.read().text, 'existing\nnew\nline');
  f.store.redo(); assert.equal(f.store.read().text, ''); f.store.undo();
  f.store.edit({ appendReturn: false, removeSent: true }); await f.store.flush();
  assert.equal(f.saved().appendReturn, false); assert.equal(f.saved().removeSent, true);
  assert.equal(f.calls[1].body.baseRevision, 4); assert.equal(f.store.read().dirty, false);
});

test('CMD-05: one second debounce and last committed draft recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t); await f.store.load();
  f.store.edit({ text: 'first' }); t.mock.timers.tick(999); await tick(); assert.equal(f.calls.length, 1);
  f.store.edit({ text: 'second' }); t.mock.timers.tick(999); await tick(); assert.equal(f.calls.length, 1);
  t.mock.timers.tick(1); await tick(); assert.equal(f.calls.length, 2);
  assert.equal(f.saved().text, 'second');
  const recovered = createCommandDraftStore(f.api); t.after(() => recovered.dispose());
  await recovered.load(); assert.equal(recovered.read().text, 'second');
});

test('CMD-05: malformed/read-failed storage never allows overwriting the old record', async t => {
  let writes = 0;
  const api = async (_, options) => { if (options) writes++; throw Error('offline'); };
  const store = createCommandDraftStore(api); t.after(() => store.dispose());
  assert.equal(await store.load(), false);
  assert.equal(store.edit({ text: 'new' }), false); assert.equal(await store.flush({ retry: true }), false);
  assert.equal(store.read().error, 'offline'); assert.equal(writes, 0);
  const invalid = createCommandDraftStore(async () => ({ ok: true, draft: { ...empty, revision: -1 } }));
  t.after(() => invalid.dispose()); assert.equal(await invalid.load(), false); assert.equal(invalid.read().loaded, false);
});

test('CMD-05: failed writes preserve draft and do not silently retry on further edits', async t => {
  const remote = server({ text: 'old', revision: 2 }); let fail = true, posts = 0;
  const api = async (path, options) => { if (options) { posts++; if (fail) throw Error('disk full'); } return remote.api(path, options); };
  const store = createCommandDraftStore(api); t.after(() => store.dispose()); await store.load();
  store.edit({ text: 'new' }); assert.equal(await store.flush(), false);
  assert.equal(store.read().text, 'new'); assert.equal(remote.saved().text, 'old');
  store.edit({ text: 'newer' }); assert.equal(await store.flush(), false); assert.equal(posts, 1);
  fail = false; assert.equal(await store.retry(), true); assert.equal(remote.saved().text, 'newer');
});

test('CMD-05: save response cannot replace text typed while a previous revision is in flight', async t => {
  const remote = server(); let release;
  const api = async (path, options) => { if (options) await new Promise(resolve => { release = resolve; }); return remote.api(path, options); };
  const store = createCommandDraftStore(api); t.after(() => store.dispose()); await store.load();
  store.edit({ text: 'first' }); const first = store.flush();
  store.edit({ text: 'later' }); release(); await first;
  assert.equal(store.read().text, 'later'); assert.equal(store.read().dirty, true); assert.equal(store.read().revision, 1);
  const next = store.flush(); release(); await next;
  assert.equal(remote.saved().text, 'later'); assert.equal(remote.calls[2].body.baseRevision, 1);
});

test('CMD-05: cross-window CAS conflict preserves both drafts until explicit append merge', async t => {
  const f = fixture(t, { revision: 2, text: 'base' }); await f.store.load();
  f.store.edit({ text: 'local' }); f.external({ text: 'remote' });
  assert.equal(await f.store.flush(), false); assert.equal(await f.store.retry(), false);
  assert.equal(f.store.read().text, 'local'); assert.equal(f.store.read().remote.text, 'remote');
  const posts = f.calls.filter(call => call.method).length;
  await f.store.flush({ retry: true }); assert.equal(f.calls.filter(call => call.method).length, posts);
  assert.equal(f.store.merge(), true); await f.store.flush();
  assert.equal(f.saved().text, 'remote\nlocal');
});

test('CMD-05: committed response lost during transport is recognized on retry without duplicate write', async t => {
  const remote = server(); let posts = 0;
  const api = async (path, options) => { const response = await remote.api(path, options); if (options) { posts++; throw Error('lost response'); } return response; };
  const store = createCommandDraftStore(api); t.after(() => store.dispose()); await store.load();
  store.edit({ text: 'committed' }); await store.flush(); await store.retry();
  assert.equal(posts, 1); assert.equal(store.read().dirty, false); assert.equal(store.read().revision, 1);
});

test('CMD-05: shared stable API store, unmount flush and pagehide keepalive; no text in localStorage', async t => {
  const remote = server(); const listeners = {}, writes = [];
  const win = { localStorage: { setItem: (...args) => writes.push(args) }, addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: type => { delete listeners[type]; } };
  const store = createCommandDraftStore(remote.api, { win }); t.after(() => store.dispose());
  const detach = store.attach(); await tick(); store.edit({ text: 'private draft text' });
  listeners.pagehide(); await tick(); assert.equal(remote.calls[1].keepalive, true);
  assert.deepEqual(writes, [['shelldock.commandDraft.revision.v1', '1']]);
  store.edit({ text: 'last edit' }); detach(); await tick(); assert.equal(remote.saved().text, 'last edit');
  assert.equal(commandDraftStore(remote.api), commandDraftStore(remote.api)); commandDraftStore(remote.api).dispose();
});

test('CMD-05: size bounds and persisted presentation values', () => {
  assert.deepEqual(draftLayout(1000), { open: false, narrow: false, width: 460, ratio: 0.4 });
  assert.equal(draftLayout(669, { open: true }).narrow, true);
  assert.equal(draftLayout(670).narrow, false);
  assert.equal(draftLayout(700, { width: 5000 }).width, 472);
  assert.equal(draftLayout(900, { width: 5, ratio: 100 }).width, 280);
  assert.equal(draftLayout(900, { ratio: 100 }).ratio, 0.8);
});

// Deterministic hook harness: callbacks and asynchronous races without a browser.
function mount(api, initial = {}) {
  const hooks = [], effects = [], cleanups = []; let cursor = 0, tree;
  const editor = { selectionStart: 0, selectionEnd: 0, value: '', focus() {}, setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; } };
  const root = { getBoundingClientRect: () => ({ width: 1000, height: 600 }), ownerDocument: { defaultView: {} } };
  const R = {
    useRef(value) { return hooks[cursor++] ??= { current: value }; },
    useState(value) {
      const ref = this.useRef(undefined); if (!ref.initialized) { ref.current = typeof value === 'function' ? value() : value; ref.initialized = true; }
      return [ref.current, next => { ref.current = typeof next === 'function' ? next(ref.current) : next; }];
    },
    useSyncExternalStore(_, read) { return read(); },
    useMemo(fn, deps) { const ref = this.useRef(null); if (!ref.current || deps.some((d, i) => d !== ref.current.deps[i])) ref.current = { deps, value: fn() }; return ref.current.value; },
    useEffect(fn, deps) { const ref = this.useRef(null); if (!ref.current || deps.some((d, i) => d !== ref.current[i])) effects.push(fn); ref.current = deps; },
  };
  R.useLayoutEffect = R.useEffect;
  function h(type, attrs, ...children) {
    if (attrs?.ref && type === 'textarea') { attrs.ref.current = editor; editor.value = attrs.value; }
    else if (attrs?.ref) attrs.ref.current = root;
    return { type, ...attrs, children: children.flat().filter(v => v !== null && v !== undefined && typeof v !== 'boolean') };
  }
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : [node];
  const props = { h, R, api, renderLibrary: button => button, canSend: true, onSend: async () => true, ...initial };
  const ui = {
    store: commandDraftStore(api), editor, props,
    draw() { cursor = 0; tree = CommandDraftLayout(props); for (const effect of effects.splice(0)) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); } return ui; },
    find: predicate => nodes(tree).find(predicate),
    text: () => nodes(tree).filter(node => typeof node === 'string').join(' '),
    button: label => ui.find(node => node.type === 'button' && node.children.includes(label)),
    open() { ui.find(node => node['data-command-editor-toggle']).onClick(); return ui.draw(); },
    select(start, end) { editor.setSelectionRange(start, end); ui.find(node => node.type === 'textarea').onSelect({ currentTarget: editor }); return ui.draw(); },
    key(key, more = {}) { ui.find(node => node.type === 'section').onKeyDown({ key, target: editor, preventDefault() {}, stopPropagation() {}, ...more }); return ui.draw(); },
    dispose() { for (const cleanup of cleanups) cleanup(); ui.store.dispose(); },
  };
  return ui.draw();
}

test('CMD-05: selection send/save inherit options, canceled send retains text, success removes exact lines and undo restores', async t => {
  const remote = server({ text: 'one\ntwo\nthree\n', appendReturn: false, removeSent: true });
  const sent = [], saved = []; let success = false;
  const ui = mount(remote.api, { onSend: async value => { sent.push(value); return success; }, onSaveCommand: value => saved.push(value) }); t.after(() => ui.dispose());
  await tick(); ui.draw().open().select(1, 4);
  ui.button('存为命令').onClick(); assert.deepEqual(saved, [{ command: 'one', appendReturn: false }]);
  await ui.button('发送选中').onClick(); assert.equal(ui.store.read().text, 'one\ntwo\nthree\n');
  success = true; await ui.draw().button('发送选中').onClick();
  assert.deepEqual(sent, [{ command: 'one', appendReturn: false }, { command: 'one', appendReturn: false }]);
  assert.equal(ui.store.read().text, 'two\nthree\n');
  ui.key('z', { ctrlKey: true }); assert.equal(ui.store.read().text, 'one\ntwo\nthree\n');
});

test('CMD-05: sends never delete edits made while confirmation is pending and prevent reentry', async t => {
  const remote = server({ text: 'first', removeSent: true }); let release, count = 0;
  const ui = mount(remote.api, { onSend: () => { count++; return new Promise(resolve => { release = resolve; }); } }); t.after(() => ui.dispose());
  await tick(); ui.draw().open(); const send = ui.button('发送').onClick; const pending = send(); await send();
  ui.store.edit({ text: 'edited while confirming' }); release(true); await pending;
  assert.equal(count, 1); assert.equal(ui.store.read().text, 'edited while confirming');
});

test('CMD-05: empty/offline/too-long sends disabled; full text remains and selected smaller ranges can send', async t => {
  const remote = server({ text: 'x'.repeat(20000) + '\nok' }); let sends = 0;
  const ui = mount(remote.api, { onSend: async () => { sends++; return true; } }); t.after(() => ui.dispose());
  await tick(); ui.draw().open(); assert.equal(ui.button('发送').disabled, true);
  await ui.button('发送').onClick(); assert.equal(sends, 0); assert.equal(ui.store.read().text.length, 20003);
  ui.select(20001, 20003);
  assert.equal(ui.button('发送选中').disabled, false); await ui.button('发送选中').onClick(); assert.equal(sends, 1);
  ui.props.canSend = false; ui.draw(); assert.equal(ui.button('发送选中').disabled, true); ui.key('Enter', { ctrlKey: true }); assert.equal(sends, 1);
  ui.props.canSend = true; ui.store.edit({ text: ' \n' }); ui.draw(); assert.equal(ui.find(node => node['data-draft-send']).disabled, true);
});

test('CMD-05: pending append opens failed reader and retries without losing or duplicating requests', async t => {
  const remote = server({ text: 'existing' }); let fail = true, consumed = 0;
  const api = async (...args) => { if (fail) throw Error('read unavailable'); return remote.api(...args); };
  const ui = mount(api, { request: { nonce: 'selection', text: 'appended' }, onConsumed: () => consumed++ }); t.after(() => ui.dispose());
  await tick(); ui.draw(); assert.ok(ui.find(node => node.type === 'section'));
  assert.match(ui.text(), /read unavailable/); assert.equal(consumed, 0); assert.equal(ui.find(node => node.type === 'textarea').readOnly, true);
  fail = false; await ui.store.retry(); ui.draw().draw();
  assert.equal(ui.store.read().text, 'existing\nappended'); assert.equal(consumed, 1);
  ui.draw(); assert.equal(consumed, 1);
});

test('CMD-05: Enter is literal, Tab inserts indent, IME does not send, Escape releases focus and clear is undoable', async t => {
  const remote = server({ text: 'echo hi' }); let sent = 0, escaped = 0;
  const ui = mount(remote.api, { onSend: async () => { sent++; return true; }, onEscape: () => escaped++ }); t.after(() => ui.dispose());
  await tick(); ui.draw().open().select(0, 0); ui.key('Tab'); assert.equal(ui.store.read().text, '\techo hi');
  ui.key('Enter'); ui.key('Enter', { ctrlKey: true, isComposing: true }); assert.equal(sent, 0);
  ui.key('Escape'); assert.equal(escaped, 1);
  ui.button('清空').onClick(); ui.draw(); assert.equal(ui.store.read().text, '');
  ui.key('z', { metaKey: true }); assert.equal(ui.store.read().text, '\techo hi');
});

test('CMD-05: virtual gutter remains bounded for long text and splitter keyboard/reset works', async t => {
  const remote = server({ text: '\n'.repeat(100000) + 'last' });
  const ui = mount(remote.api); t.after(() => ui.dispose()); await tick(); ui.draw().open();
  assert.equal(ui.find(node => node.type === 'textarea').value.length, 100004);
  const gutter = ui.find(node => node.className === 'xd-draft-gutter'); assert.ok(gutter.children[0].children.length < 30);
  let splitter = ui.find(node => node.role === 'separator'); assert.equal(splitter['aria-valuenow'], 460);
  splitter.onKeyDown({ key: 'ArrowLeft', preventDefault() {} }); ui.draw();
  splitter = ui.find(node => node.role === 'separator'); assert.equal(splitter['aria-valuenow'], 480);
  splitter.onDoubleClick(); ui.draw(); assert.equal(ui.find(node => node.role === 'separator')['aria-valuenow'], 460);
});

test('CMD-05: cold SSR renders library toggle without effects and English strings cover new notices', () => {
  const api = async () => ({ ok: true, draft: empty });
  const html = renderToStaticMarkup(React.createElement(CommandDraftLayout, { h: React.createElement, R: React, api, renderLibrary: button => button }));
  assert.match(html, /data-command-editor-toggle/); assert.match(html, /aria-pressed="false"/);
  for (const label of ['命令编辑器', '共享命令草稿', '发送后删除已发送行', '重新读取并重试', '本机自动暂存，不同步。请勿输入密码、令牌或私钥。']) assert.ok(enCommandDraft[label]);
  commandDraftStore(api).dispose();
});
