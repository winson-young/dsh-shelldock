import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilesTool, getFileBrowserController } from '../src/client/file-browser.js';
import { transferQueue } from '../src/client/transfer-queue.js';

// Pause exactly the next matching request, without timers or polling.
function gate() {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  return { entered: entered.promise, resume: resume.resolve, wait(options) { entered.resolve(options); return resume.promise; } };
}

async function setup(t) {
  const sessionId = 'drop', previews = [], stages = [], writes = [], commits = [], notices = [];
  const pause = {};
  async function api(route, options) {
    const { body } = options;
    if (route.startsWith('/files/list?')) {
      const path = new URL(route, 'http://local').searchParams.get('path');
      if (pause.list) { const next = pause.list; delete pause.list; await next.wait(options); }
      return { path, entries: [{ name: 'child', type: 'directory' }] };
    }
    if (route === '/transfers/conflicts') {
      previews.push(body);
      if (pause.preview) { const next = pause.preview; delete pause.preview; return next.wait(options); }
      return { conflicts: [] };
    }
    if (route === '/transfers/upload-stage') {
      stages.push(body);
      return { stage: { id: String(stages.length) } };
    }
    if (route.startsWith('/transfers/upload-stage/file?')) {
      const params = new URL(route, 'http://local').searchParams;
      writes.push([params.get('stageId'), params.get('path'), await options.rawBody.text()]);
      return {};
    }
    if (route === '/transfers/upload-stage/commit') {
      commits.push(body);
      const stage = stages[Number(body.stageId) - 1];
      return { transfer: { id: 'done-' + body.stageId, direction: 'upload', sessionId: stage.sessionId,
        remotePath: stage.remoteDir, name: stage.manifest[0].path, state: 'done' } };
    }
    throw new Error('Unexpected route ' + route);
  }
  const controller = getFileBrowserController(api, sessionId);
  t.after(() => controller.dispose());
  assert.ok(await controller.navigate('/dst'));
  const queue = transferQueue(api);
  const items = () => queue.getSnapshot().items;

  // Each render has new React refs. The upload inbox must still belong to the controller.
  function render(source = 'drop') {
    let root, picker;
    const h = (type, props, ...children) => {
      if (props?.className === 'xd-tool xd-files') root = props;
      if (props?.className === 'xd-file-input') picker = props;
      return React.createElement(type, props, ...children);
    };
    const notify = (message, kind) => notices.push({ message, kind });
    renderToStaticMarkup(h(FilesTool, { api, sessionId, h, R: React, notify }));
    if (source === 'picker') return name => picker.onChange({ target: { files: [new File(['bytes:' + name], name)] } });
    return (name, { reject = false, overlay } = {}) => {
      let file = new File(['bytes:' + name], name);
      const dataTransfer = { types: ['Files'], files: [file], items: [{ kind: 'file', getAsFile: () => file }] };
      const target = { closest: selectors => overlay && selectors.split(',').some(s => s.trim() === overlay) ? target : null };
      const event = () => ({ target, dataTransfer, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } });
      const over = event(), drop = event();
      root.onDragOver(over);
      assert.equal(dataTransfer.dropEffect, reject ? 'none' : 'copy');
      const count = notices.length;
      const done = root.onDrop(drop);
      // Chromium protects DataTransfer as soon as the synchronous handler returns.
      file = null; dataTransfer.items.length = dataTransfer.files.length = 0;
      assert.ok(over.prevented && over.stopped && drop.prevented && drop.stopped);
      if (reject) {
        assert.ok(notices.slice(count).some(note => note.kind === 'error' && note.message));
      } else assert.equal(typeof done?.then, 'function');
      return done;
    };
  }
  return { controller, render, pause, items, previews, stages, writes, commits };
}

test('drop during post-upload refresh is queued against the confirmed directory', async t => {
  const f = await setup(t);
  const listing = f.pause.list = gate();
  const first = f.render()('first');
  await listing.entered;
  assert.equal(f.controller.getSnapshot().refreshing, true);
  assert.equal(f.commits.length, 1);
  const second = f.render()('second');
  assert.equal(f.items().filter(row => row.preparing && row.state === 'queued').length, 1);
  listing.resume();
  await Promise.all([first, second]);
  assert.deepEqual(f.stages.map(s => [s.remoteDir, s.manifest[0].path]), [['/dst', 'first'], ['/dst', 'second']]);
  assert.equal(f.commits.length, 2);
});

test('a drop rendered during refresh is valid after the same visit receives fresh data', async t => {
  const f = await setup(t);
  const listing = f.pause.list = gate();
  const refresh = f.controller.refresh();
  await listing.entered;
  const before = f.controller.getSnapshot(), drop = f.render();
  listing.resume();
  assert.ok(await refresh);
  assert.equal(f.controller.getSnapshot().visit, before.visit);
  assert.notEqual(f.controller.getSnapshot().data, before.data);
  await drop('after');
  assert.deepEqual(f.stages.map(s => s.remoteDir), ['/dst']);
  assert.equal(f.commits.length, 1);
});

test('a picker upload accepted before navigation also keeps the original target', async t => {
  const f = await setup(t);
  const preview = f.pause.preview = gate();
  const done = f.render('picker')('picked');
  await preview.entered;
  assert.ok(await f.controller.navigate('/other'));
  preview.resume({ conflicts: [] });
  await done;
  assert.deepEqual(f.stages.map(s => [s.remoteDir, s.manifest[0].path]), [['/dst', 'picked']]);
  assert.equal(f.commits.length, 1);
  assert.equal(f.controller.getSnapshot().path, '/other');
});

test('drop survives a listing replacement during preflight', async t => {
  const f = await setup(t);
  const preview = f.pause.preview = gate();
  const done = f.render()('one');
  await preview.entered;
  const before = f.controller.getSnapshot();
  assert.ok(await f.controller.refresh());
  assert.notEqual(f.controller.getSnapshot().data, before.data);
  preview.resume({ conflicts: [] });
  await done;
  assert.equal(f.commits.length, 1);
  assert.equal(f.stages[0].remoteDir, '/dst');
});

test('three drops capture expiring files synchronously and keep the original session and path after navigation', async t => {
  const f = await setup(t);
  const preview = f.pause.preview = gate();
  const drop = f.render();
  const first = drop('a');
  await preview.entered;
  const second = drop('b'), third = f.render()('c');
  assert.ok(await f.controller.navigate('/other'));
  assert.equal(f.previews.length, 1);
  assert.equal(f.stages.length, 0);
  preview.resume({ conflicts: [] });
  await Promise.all([first, second, third]);
  for (const calls of [f.previews, f.stages]) {
    assert.deepEqual(calls.map(s => [s.sessionId, s.remoteDir, s.manifest[0].path]),
      ['a', 'b', 'c'].map(name => ['drop', '/dst', name]));
  }
  assert.deepEqual(f.writes, [['1', 'a', 'bytes:a'], ['2', 'b', 'bytes:b'], ['3', 'c', 'bytes:c']]);
  assert.deepEqual(f.commits.map(c => c.stageId), ['1', '2', '3']);
  assert.equal(f.controller.getSnapshot().path, '/other');
});

test('the seventeenth drop is rejected visibly without losing any accepted batch', async t => {
  const f = await setup(t);
  const drop = f.render();
  const names = Array.from({ length: 16 }, (_, i) => 'batch-' + i);
  const pending = names.map(name => drop(name));
  drop('overflow', { reject: true });
  assert.equal(f.items().length, 16);
  await Promise.all(pending);
  assert.deepEqual(f.previews.map(s => s.manifest[0].path), names);
  assert.equal(f.commits.length, 16);
});

test('cancelling a waiting drop creates a local receipt and never stages it', async t => {
  const f = await setup(t);
  const preview = f.pause.preview = gate();
  const drop = f.render(), first = drop('first');
  await preview.entered;
  const second = drop('cancelled');
  const queued = f.items().find(row => row.preparing && row.state === 'queued');
  queued.cancel();
  await second;
  const receipt = f.items().find(row => row.id === queued.id);
  assert.ok(receipt.localReceipt && receipt.state === 'cancelled' && !receipt.cancel);
  preview.resume({ conflicts: [] });
  await first;
  assert.deepEqual(f.previews.map(s => s.manifest[0].path), ['first']);
  assert.equal(f.commits.length, 1);
});

test('pending conflict keeps the next drop waiting through refresh until explicit confirmation', async t => {
  const f = await setup(t);
  const preview = f.pause.preview = gate();
  const drop = f.render(), first = drop('first'), second = drop('second');
  preview.resume({ hasConflicts: true, conflicts: [{ path: 'first', action: 'replace' }] });
  await first;
  const review = f.items().find(row => row.state === 'review').review;
  assert.ok(await f.controller.refresh());
  assert.equal(f.previews.length, 1);
  assert.equal(f.stages.length, 0);
  await review.onChoose('overwrite');
  await second;
  assert.deepEqual(f.commits, [{ stageId: '1', conflictPolicy: 'overwrite' }, { stageId: '2' }]);
  assert.deepEqual(f.stages.map(s => s.manifest[0].path), ['first', 'second']);
});

test('cancelling a conflict advances FIFO and stale decisions cannot change the next named batch', async t => {
  const f = await setup(t), preview = f.pause.preview = gate();
  const drop = f.render(), first = drop('conflict'), second = drop('waiting');
  preview.resume({ hasConflicts: true, conflicts: [{ path: 'conflict', action: 'replace' }] });
  await first;
  assert.equal(f.items().find(row => row.state === 'queued').name, 'waiting');
  const review = f.items().find(row => row.state === 'review').review;
  const next = f.pause.preview = gate();
  review.onCancel();
  await next.entered;
  await review.onChoose('overwrite');
  review.onCancel();
  assert.equal(f.items().find(row => row.preparing).state, 'checking');
  assert.equal(f.items().find(row => row.preparing).name, 'waiting');
  next.resume({ conflicts: [] });
  await second;
  assert.deepEqual(f.stages.map(row => row.manifest[0].path), ['waiting']);
  assert.equal(f.items().find(row => row.localReceipt).state, 'cancelled');
});

for (const action of ['invalidate', 'dispose']) {
  test('controller ' + action + ' cancels active preflight and waiting drops without writing', async t => {
    const f = await setup(t);
    const preview = f.pause.preview = gate();
    const drop = f.render(), first = drop('first'), second = drop('second');
    await preview.entered;
    f.controller[action]();
    preview.resume({ conflicts: [] });
    await Promise.all([first, second]);
    assert.equal(f.previews.length, 1);
    assert.equal(f.stages.length, 0);
    assert.deepEqual(f.items().map(row => row.state), ['cancelled', 'cancelled']);
  });
}

for (const cached of [true, false]) {
  test('reject and notify on ' + (cached ? 'a cached navigation preview' : 'the first partial listing'), async t => {
    const f = await setup(t);
    if (cached) assert.ok(await f.controller.navigate('/other'));
    const listing = f.pause.list = gate();
    const path = cached ? '/dst' : '/new';
    const visit = f.controller.navigate(path);
    const options = await listing.entered;
    if (!cached) options.onBatch({ path, entries: [{ name: 'early', type: 'file' }] });
    const snapshot = f.controller.getSnapshot();
    assert.ok(snapshot.status === 'ready' && snapshot.refreshing);
    assert.equal(snapshot.partial, !cached);
    f.render()('blocked', { reject: true });
    listing.resume();
    await visit;
    assert.deepEqual(f.items(), []);
    assert.deepEqual(f.previews, []);
  });
}

test('a drop bubbling from a menu or modal never falls through to the root directory', async t => {
  const f = await setup(t);
  const drop = f.render();
  for (const overlay of ['.xd-context-menu', '.xd-places-panel', '.sd-overlay2', '[role="dialog"]', '[role="alertdialog"]']) {
    drop('blocked', { reject: true, overlay });
  }
  assert.deepEqual(f.items(), []);
  assert.deepEqual(f.previews, []);
});

test('a failed upload notification cannot release the next batch after its own finally advanced the inbox', async t => {
  const sessionId = 'notification-race', preview = gate(), commits = [];
  let checks = 0;
  const api = async (route, options) => {
    if (route.startsWith('/files/list')) return { path: '/dst', entries: [] };
    if (route === '/transfers/conflicts') { checks++; return preview.wait(options); }
    if (route === '/transfers/upload-stage') return { stage: { id: 'good-stage' } };
    if (route.startsWith('/transfers/upload-stage/file?')) return {};
    if (route === '/transfers/upload-stage/commit') {
      commits.push(options.body);
      return { transfer: { id: 'good-transfer', direction: 'upload', sessionId, name: 'good.txt', remotePath: '/dst', state: 'done' } };
    }
    throw new Error('Unexpected route ' + route);
  };
  const controller = getFileBrowserController(api, sessionId);
  t.after(() => controller.dispose());
  await controller.navigate('/dst');
  let change;
  const h = (type, props, ...children) => {
    if (props?.className === 'xd-file-input') change = props.onChange;
    return React.createElement(type, props, ...children);
  };
  renderToStaticMarkup(h(FilesTool, { api, sessionId, h, R: React,
    notify(_message, kind) { if (kind === 'error') throw new Error('notification renderer failed'); },
  }));
  const first = change({ target: { files: [{ name: 'bad', size: NaN }] } });
  const second = change({ target: { files: [new File(['bytes'], 'good.txt')] } });
  const queue = transferQueue(api), inbox = queue.uploadInbox(controller);
  await first;
  await preview.entered;
  try {
    assert.equal(checks, 1);
    assert.equal(inbox.busy, true, 'the old failure callback must not release the next batch');
    const active = queue.getSnapshot().items.find(row => row.preparing);
    assert.ok(active, 'the next batch must retain its preparation receipt');
    assert.equal(active.name, 'good.txt');
    assert.equal(active.state, 'checking');
    assert.equal(queue.getSnapshot().items.filter(row => row.state === 'failed').length, 1);
    assert.equal(commits.length, 0);
  } finally {
    preview.resume({ conflicts: [] });
    await second;
  }
  assert.deepEqual(commits, [{ stageId: 'good-stage' }]);
  assert.equal(inbox.busy, false);
  assert.deepEqual(queue.getSnapshot().items.map(row => row.state).sort(), ['done', 'failed']);
});
