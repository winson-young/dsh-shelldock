import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FileOperations, renameRows } from '../src/client/file-operations.js';
import { getLanguage, setLanguage } from '../src/client/i18n.js';
import english from '../src/client/en-operations.js';

const props = { sessionId: 's', environmentKey: 'prod', environment: '生产', sessionName: '<orders>' };
const rename = { kind: 'rename', dir: '/db', names: ['a.csv', 'b.csv'] };
const move = { kind: 'move', dir: '/db', names: ['dir', 'x'], destination: '/link' };
const chmod = { kind: 'chmod', dir: '/db', names: ['config'] };
const tick = () => new Promise(resolve => setImmediate(resolve));

// Drive component callbacks with deterministic hook slots; no browser, SFTP or timers.
function mount(job, respond, finish = () => {}, prod = true) {
  const hooks = [], calls = [], finished = [], effects = [];
  let cursor, tree, keys, closed = 0;
  const doc = { addEventListener(_, fn) { keys = fn; }, removeEventListener() { keys = null; } };
  const root = { ownerDocument: doc, contains: () => true };
  const R = {
    useRef(value) { return hooks[cursor++] ??= { current: value }; },
    useState(initial) {
      const ref = this.useRef(initial);
      return [ref.current, next => { ref.current = typeof next === 'function' ? next(ref.current) : next; }];
    },
    useEffect(fn, deps) {
      const slot = this.useRef(null);
      if (!slot.current || deps.some((d, i) => d !== slot.current[i])) effects.push(fn);
      slot.current = deps;
    },
  };
  function h(type, attrs, ...children) {
    if (attrs?.role === 'dialog') attrs.ref.current = root;
    return { type, ...attrs, children: children.flat().filter(c => c != null && typeof c !== 'boolean') };
  }
  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : [node];
  const api = async (path, { method, body, signal }) => { calls.push({ path, method, body }); return respond(body, calls.length, signal); };
  const ui = {
    calls, finished, get closed() { return closed; },
    draw() {
      cursor = 0;
      tree = FileOperations({ ...props, h, R, api, job, environmentKey: prod ? 'prod' : 'test',
        onFinish: async (origin, result) => { finished.push([origin, result]); await finish(); }, onClose: () => { closed++; } });
      for (const effect of effects.splice(0)) effect();
      return ui;
    },
    text: () => nodes(tree).filter(n => typeof n !== 'object').join(' '),
    find: name => nodes(tree).find(n => n.className?.split(' ').includes(name) || n['aria-label'] === name),
    input: (label, value) => ui.find(label).onChange({ target: { value } }),
    acknowledge: () => ui.find('xd-production-check').children[0].onChange({ target: { checked: true } }),
    escape: () => keys({ key: 'Escape', preventDefault() {}, stopPropagation() {} }),
  };
  return ui.draw();
}

test('09.3: literal replacement, dotfiles, numbering and manual overrides with collision detection', () => {
  const rules = { prefix: 'p-', suffix: '-z', find: 'a', replace: '$&', numbered: true };
  const rows = renameRows(['aa.csv', '.env', 'c.txt'], rules, new Map([['c.txt', 'manual']]));
  assert.deepEqual(rows.map(row => row.newName), ['p-$&$&-z-1.csv', 'p-.env-z-2', 'manual']);
  const invalid = renameRows(['a', 'b', 'c'], rules, new Map([['a', 'dup'], ['b', 'dup'], ['c', '../escape']]));
  assert.ok(invalid.every(row => row.error));
});

test('09.3: renaming checks changed items only; edits invalidate both preview and production consent', async () => {
  const ui = mount(rename, body => ({ ok: true, revision: 'r', items: body.changes.map(change => ({ ...change,
    status: body.revision ? 'renamed' : change.newName === 'taken' ? 'blocked' : 'ready' })) }));
  assert.equal(ui.find('xd-op-preview').disabled, true);
  ui.input('「a.csv」的新名称', 'taken'); await ui.draw().find('xd-op-preview').onClick();
  assert.equal(ui.draw().find('xd-op-apply'), undefined);
  assert.match(ui.text(), /请修正/);
  ui.input('「a.csv」的新名称', 'new.csv'); await ui.draw().find('xd-op-preview').onClick();
  assert.deepEqual(ui.calls[1], { path: '/files/rename-many', method: 'POST', body: { sessionId: 's', dir: '/db', changes: [{ oldName: 'a.csv', newName: 'new.csv' }] } });
  ui.draw().acknowledge(); const stale = ui.draw().find('xd-op-apply');
  ui.input('前缀', 'v2-'); await stale.onClick();
  assert.equal(ui.calls.length, 2);
  await ui.draw().find('xd-op-preview').onClick();
  assert.equal(ui.draw().find('xd-op-apply').disabled, true);
  ui.acknowledge(); await ui.draw().find('xd-op-apply').onClick();
  assert.deepEqual(ui.calls[3].body, { ...ui.calls[2].body, revision: 'r' });
  assert.equal(ui.finished.length, 1); assert.match(ui.draw().text(), /已改名/);
});

test('FILE-07: stat before edit, special bits shown but only nine bits submitted, failed writes re-read actual mode', async () => {
  const ui = mount(chmod, (body, n) => {
    if (n === 2) throw Error('offline');
    return { ok: true, mode: n === 1 ? 0o4644 : n === 3 ? 0o4600 : 0o4700, revision: 'r' + n, type: 'file' };
  });
  await tick(); assert.deepEqual(ui.calls[0], { path: '/files/chmod', method: 'POST', body: { dir: '/db', name: 'config', sessionId: 's' } });
  assert.equal(ui.draw().find('xd-op-apply').disabled, true);
  ui.find('所有者 · 执行').onChange(); assert.match(ui.draw().text(), /4644 → 新权限：4744/);
  await ui.find('xd-op-apply').onClick(); assert.equal(ui.calls.length, 1);
  ui.acknowledge(); await ui.draw().find('xd-op-apply').onClick();
  assert.deepEqual(ui.calls[1].body, { ...ui.calls[0].body, mode: 0o744, revision: 'r1' });
  assert.deepEqual(ui.calls[2], ui.calls[0]); assert.deepEqual(ui.finished, [[chmod, null]]);
  assert.match(ui.draw().text(), /offline/); assert.match(ui.text(), /4600/); assert.doesNotMatch(ui.text(), /已保存/);
  ui.find('所有者 · 执行').onChange(); assert.equal(ui.draw().find('xd-op-apply').disabled, true);
  ui.acknowledge(); await ui.draw().find('xd-op-apply').onClick();
  assert.equal(ui.calls[3].body.revision, 'r3'); assert.match(ui.draw().text(), /已保存权限：4700/);
});

const movePreview = { ok: true, revision: 'v', destination: '/real', items: [
  { name: 'dir', type: 'directory', targetType: 'directory', status: 'merge' },
  { name: 'x', type: 'file', targetType: 'symlink', status: 'blocked', reason: 'type mismatch' },
 ] };

test('FILE-11: Esc or Cancel during preview never moves even a non-conflicting item', async () => {
  for (const escape of [false, true]) {
    let previewSignal;
    const ui = mount(move, (_, index, signal) => { previewSignal = signal; return movePreview; });
    if (escape) ui.escape(); else ui.find('xd-op-cancel').onClick();
    assert.equal(previewSignal.aborted, true);
    await tick(); assert.equal(ui.closed, 1); assert.equal(ui.finished.length, 0);
    assert.deepEqual(ui.calls.map(c => c.body.policy), ['preview']);
  }
});

test('FILE-11: real path is visible; both policies require consent and stay locked through refresh', async () => {
  for (const policy of ['skip', 'overwrite']) {
    let refresh; const refreshing = new Promise(resolve => { refresh = resolve; });
    const result = { ...movePreview, items: [
      { name: 'dir', status: 'partial', moved: 3, failed: 1, reason: '/db/dir/unreadable' },
      { name: 'x', status: 'failed', reason: 'type mismatch' },
    ] };
    const ui = mount(move, body => body.policy === 'preview' ? movePreview : result, () => refreshing);
    await tick(); assert.match(ui.draw().text(), /将合并/); assert.ok(ui.text().includes('/real'));
    for (const button of ['xd-op-apply', 'xd-op-overwrite']) {
      assert.equal(ui.find(button).disabled, true); await ui.find(button).onClick();
    }
    assert.equal(ui.calls.length, 1); ui.acknowledge();
    const action = ui.draw().find(policy === 'skip' ? 'xd-op-apply' : 'xd-op-overwrite');
    const done = action.onClick(); await action.onClick(); await tick();
    ui.draw().escape(); assert.equal(ui.closed, 0); assert.equal(ui.calls.length, 2);
    assert.deepEqual(ui.calls[1], { path: '/files/move', method: 'POST', body: { sessionId: 's', dir: '/db', names: move.names, destination: '/link', policy, revision: 'v' } });
    assert.deepEqual(ui.finished, [[move, result]]); assert.equal(ui.find('xd-op-cancel').disabled, true);
    refresh(); await done; assert.ok(ui.draw().text().includes('/db/dir/unreadable'));
    assert.match(ui.text(), /已移动 3 · 跳过 0 · 失败 1/); assert.match(ui.text(), /type mismatch/);
    assert.equal(ui.find('xd-op-apply'), undefined); ui.escape(); assert.equal(ui.closed, 1);
  }
});

test('09.3: oversized selection, symlink mode and incomplete previews fail closed', async () => {
  const limit = mount({ ...move, names: Array.from({ length: 129 }, (_, i) => String(i)) }, () => assert.fail());
  assert.match(limit.text(), /128/); assert.equal(limit.calls.length, 0);
  const link = mount(chmod, () => ({ ok: true, type: 'symlink', mode: 0o777, revision: 'r' }));
  const incomplete = mount(move, () => ({ ...movePreview, items: [] }));
  await tick(); assert.match(link.draw().text(), /符号链接/); assert.match(incomplete.draw().text(), /预览不完整/);
  for (const ui of [limit, link, incomplete]) assert.equal(ui.find('xd-op-apply'), undefined);
});

test('09.3: changing the destination clears the preview; unrelated response names cannot authorize a write', async () => {
  const ui = mount({ ...move, destination: undefined }, (_, n) => n === 1 ? movePreview : { ...movePreview, items: movePreview.items.slice().reverse() }, undefined, false);
  assert.equal(ui.calls.length, 0); ui.input('xd-op-destination', 'relative');
  assert.equal(ui.draw().find('xd-op-preview').disabled, true);
  ui.input('xd-op-destination', '/link'); await ui.draw().find('xd-op-preview').onClick();
  const old = ui.draw().find('xd-op-apply'); assert.equal(old.disabled, false);
  ui.input('xd-op-destination', '/new'); await old.onClick();
  assert.equal(ui.calls.length, 1); await ui.draw().find('xd-op-preview').onClick();
  assert.match(ui.draw().text(), /预览不完整/); assert.equal(ui.find('xd-op-apply'), undefined);
});

test('09.3: English options rerender in place while remote names and connection labels remain literal', async () => {
  const previous = getLanguage();
  try {
    setLanguage('en');
    const ui = mount(move, () => movePreview); await tick(); const text = ui.draw().text();
    assert.match(text, /Move items/); assert.match(text, /Will merge/); assert.match(text, /Remote target: /);
    assert.match(text, /<orders>/); assert.doesNotMatch(text, /[一-鿿]/);
    setLanguage('zh-CN'); assert.match(ui.draw().text(), /将合并/); assert.equal(ui.calls.length, 1);
  } finally { setLanguage(previous); }
});

test('09.3: static rendering does not send requests, exposes the production identity and escapes remote text', () => {
  const previous = getLanguage();
  try {
    setLanguage('zh-CN');
    const html = renderToStaticMarkup(React.createElement(FileOperations, { ...props, R: React, h: React.createElement,
      job: { ...rename, names: ['<script>{1}$&'] }, api: () => assert.fail() }));
    assert.match(html, /role="dialog"/); assert.match(html, /&lt;orders&gt;/); assert.ok(html.includes('&lt;script&gt;{1}$&amp;'));
    assert.equal(english['批量改名'], 'Batch rename');
  } finally { setLanguage(previous); }
});
