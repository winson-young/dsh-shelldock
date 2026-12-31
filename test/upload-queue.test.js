import test from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTransferService } from '../src/host/transfers.js';
import { FilesTool, getFileBrowserController } from '../src/client/file-browser.js';
import { ToolsPane } from '../src/client/tools.js';
import { transferQueue } from '../src/client/transfer-queue.js';

const renderQueue = api => renderToStaticMarkup(React.createElement(ToolsPane, {
  api, R: React, h: React.createElement, tool: { id: 'transfers' },
}));

test('a committed staged upload and a download appear together in the real queue', async t => {
  const service = createTransferService({ connections: { getSessionClient: () => null } });
  t.after(() => service.dispose());
  const api = async () => ({ transfers: service.list() });
  const queue = transferQueue(api);
  const download = service.enqueueDownload({ sessionId: 'B', remotePath: '/src/from-server' });
  const stage = service.createUploadStage({ sessionId: 'A', remoteDir: '/dst', manifest: [{ kind: 'file', path: 'to-server', size: 3 }] });
  const upload = queue.beginUpload('A', '/dst');
  upload.update({ state: 'writing', name: 'to-server', size: 3 });
  await service.writeStageFile(stage.id, 'to-server', [Buffer.from('abc')]);
  await queue.load();
  assert.match(renderQueue(api), /data-transfer-status="writing" data-transfer-direction="upload"/);
  const [accepted] = service.commitUploadStage(stage.id);
  upload.accept(accepted);
  await queue.load();
  const html = renderQueue(api);
  assert.match(html, /data-transfer-direction="upload" data-transfer-session="A"/);
  assert.match(html, /data-transfer-direction="download" data-transfer-session="B"/);
  assert.deepEqual(queue.getSnapshot().items.map(row => row.id), [accepted.id, download.id]);
  assert.match(html, /to-server/); assert.match(html, /from-server/);
});

test('a late list cannot drop a committed upload or roll an observed result back to queued', async () => {
  let resolve;
  const api = () => new Promise(done => { resolve = done; });
  const queue = transferQueue(api);
  const row = { direction: 'upload', sessionId: 'A', id: 'task-1', state: 'queued' };
  const upload = queue.beginUpload('A', '/dst');
  const stale = queue.load();
  upload.accept(row); upload.release();
  resolve({ transfers: [] }); await stale;
  assert.deepEqual(queue.getSnapshot().items, [row]);
  const next = queue.beginUpload('A', '/dst');
  const fresh = queue.load();
  const done = { ...row, id: 'task-2', state: 'done' };
  resolve({ transfers: [row, done] }); await fresh;
  next.accept({ ...done, state: 'queued' });
  assert.deepEqual(queue.getSnapshot().items, [done, row]);
  assert.deepEqual(transferQueue(async () => ({})).getSnapshot().items, []);
});

// Drive the actual file input and run mount-only effect cleanups as Files is left.
async function openFiles(t, api, sessionId) {
  const controller = getFileBrowserController(api, sessionId);
  t.after(() => controller.dispose());
  await controller.navigate('/dst');
  const cleanups = []; let change;
  const R = { ...React, useEffect(run, deps) {
    if (deps?.length === 0) { const cleanup = run(); if (cleanup) cleanups.push(cleanup); }
  } };
  const h = (type, props, ...children) => {
    if (props?.className === 'xd-file-input') change = props.onChange;
    return React.createElement(type, props, ...children);
  };
  renderToStaticMarkup(h(FilesTool, { api, sessionId, h, R, notify() {} }));
  return {
    upload: () => change({ target: { files: [new File(['xyz'], 'local.txt')] } }),
    leave: () => cleanups.forEach(cleanup => cleanup()),
  };
}

for (const conflict of [false, true]) {
  test('leaving Files during ' + (conflict ? 'preflight keeps the conflict decision explicit' : 'collection does not cancel the upload'), async t => {
    const preview = Promise.withResolvers(), started = Promise.withResolvers(), staged = Promise.withResolvers(), writing = Promise.withResolvers();
    const committed = { id: 'accepted', direction: 'upload', sessionId: 'A', name: 'local.txt', state: 'done' };
    const commits = [];
    const api = async (route, options) => {
      if (route.startsWith('/files/list')) return { path: '/dst', entries: [] };
      if (route === '/transfers/conflicts') { started.resolve(); return preview.promise; }
      if (route === '/transfers/upload-stage') return { stage: { id: 'stage' } };
      if (route.startsWith('/transfers/upload-stage/file?')) { writing.resolve(); return staged.promise; }
      if (route === '/transfers/upload-stage/commit') { commits.push(options.body); return { transfer: committed }; }
      throw new Error('Unexpected route ' + route);
    };
    const files = await openFiles(t, api, 'A');
    const task = files.upload();
    if (conflict) await started.promise;
    files.leave();
    const queue = transferQueue(api);
    assert.equal(queue.getSnapshot().items[0].state, conflict ? 'checking' : 'reading');
    preview.resolve(conflict ? { hasConflicts: true, conflicts: [{ path: 'local.txt', action: 'replace' }] } : { conflicts: [] });
    let decision;
    if (conflict) {
      await task;
      assert.match(renderQueue(api), /xd-transfer-review/);
      assert.equal(commits.length, 0);
      decision = queue.getSnapshot().items[0].review.onChoose('skip');
    }
    await writing.promise;
    assert.match(renderQueue(api), /data-transfer-status="writing"/);
    assert.match(renderQueue(api), /local.txt/);
    staged.resolve({}); await (decision || task);
    assert.deepEqual(commits, [conflict ? { stageId: 'stage', conflictPolicy: 'skip' } : { stageId: 'stage' }]);
    assert.deepEqual(queue.getSnapshot().items, [committed]);
  });
}

test('cancelling a preparing upload after leaving Files aborts only its private stage', async t => {
  const writing = Promise.withResolvers(), requests = [];
  const api = async (route, options) => {
    if (route.startsWith('/files/list')) return { path: '/dst', entries: [] };
    requests.push(route.split('?')[0]);
    if (route === '/transfers/conflicts') return { conflicts: [] };
    if (route === '/transfers/upload-stage') return { stage: { id: 'private' } };
    if (route.startsWith('/transfers/upload-stage/file?')) {
      writing.resolve();
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
    }
    if (route === '/transfers/upload-stage/abort') return { aborted: true };
    throw new Error('Unexpected route ' + route);
  };
  const files = await openFiles(t, api, 'C');
  const task = files.upload();
  await writing.promise; files.leave();
  const queue = transferQueue(api);
  assert.match(renderQueue(api), /xd-transfer-cancel/);
  queue.getSnapshot().items[0].cancel();
  assert.equal(queue.getSnapshot().items[0].state, 'cancelling');
  await task;
  assert.deepEqual(requests, ['/transfers/conflicts', '/transfers/upload-stage', '/transfers/upload-stage/file', '/transfers/upload-stage/abort']);
  const [receipt] = queue.getSnapshot().items;
  assert.equal(receipt.state, 'cancelled');
  assert.equal(receipt.cancel, undefined);
  assert.match(renderQueue(api), /xd-transfer-dismiss/);
  assert.doesNotMatch(renderQueue(api), /xd-transfer-retry/);
  queue.dismiss(receipt.id);
  assert.deepEqual(queue.getSnapshot().items, []);
});

for (const scenario of ['preflight failure', 'disconnected', 'conflict cancelled', 'staging failed', 'unknown commit']) {
  test('local upload receipt survives a queue reload: ' + scenario, async t => {
    const calls = [];
    const api = async route => {
      if (route.startsWith('/files/list')) return { path: '/dst', entries: [] };
      if (route === '/transfers/list') return { transfers: [] };
      calls.push(route);
      if (route === '/transfers/conflicts') {
        if (scenario === 'preflight failure') throw new Error('preflight refused');
        if (scenario === 'disconnected') getFileBrowserController(api, 'X').invalidate();
        if (scenario === 'conflict cancelled') return { hasConflicts: true, conflicts: [{ path: 'local.txt', action: 'replace' }] };
        return { conflicts: [] };
      }
      if (route === '/transfers/upload-stage') return { stage: { id: 'private' } };
      if (route.startsWith('/transfers/upload-stage/file?')) {
        if (scenario === 'staging failed') throw new Error('write refused');
        return {};
      }
      if (route === '/transfers/upload-stage/abort' && scenario === 'staging failed') return { aborted: true };
      throw new Error('connection lost');
    };
    const files = await openFiles(t, api, 'X');
    const task = files.upload(); files.leave(); await task;
    const queue = transferQueue(api);
    if (scenario === 'conflict cancelled') queue.getSnapshot().items[0].review.onCancel();
    await queue.load();
    const [receipt] = queue.getSnapshot().items;
    assert.equal(receipt.name, 'local.txt');
    assert.equal(receipt.sessionId, 'X');
    assert.equal(receipt.review, undefined);
    assert.ok(receipt.error);
    if (scenario === 'unknown commit') assert.equal(receipt.state, 'uncertain');
    else if (scenario === 'staging failed') {
      assert.equal(receipt.state, 'failed'); assert.match(receipt.error, /write refused/);
      assert.equal(calls.at(-1), '/transfers/upload-stage/abort');
    } else {
      assert.deepEqual(calls, ['/transfers/conflicts']);
      assert.equal(receipt.state, scenario === 'preflight failure' ? 'failed' : 'cancelled');
    }
    const html = renderQueue(api);
    assert.match(html, /xd-transfer-dismiss/);
    assert.doesNotMatch(html, /xd-transfer-(retry|review|cancel)\b/);
  });
}

test('a waiting local upload only offers its local cancel, never a request with a preparation ID', async () => {
  const requests = [], buttons = [];
  const api = async route => { requests.push(route); return { transfers: [] }; };
  const queue = transferQueue(api), upload = queue.beginUpload('S', '/dst');
  upload.update({ state: 'queued', name: 'waiting.txt', cancel: () => upload.finish('cancelled', 'cancelled locally') });
  const h = (type, props, ...children) => {
    if (type === 'button' && props?.className?.includes('xd-transfer-cancel')) buttons.push(props.onClick);
    return React.createElement(type, props, ...children);
  };
  renderToStaticMarkup(h(ToolsPane, { api, R: React, h, tool: { id: 'transfers' } }));
  assert.equal(buttons.length, 1);
  await buttons[0]();
  assert.deepEqual(requests, []);
  assert.equal(queue.getSnapshot().items[0].state, 'cancelled');
});

test('local history is bounded and never evicts active or host-owned rows', async () => {
  const host = { id: 'host-id', state: 'failed', sessionId: 'S', direction: 'upload' };
  const api = async () => ({ transfers: [host] });
  const queue = transferQueue(api);
  await queue.load();
  queue.beginUpload('S', '/in-progress');
  for (let i = 0; i < 25; i++) {
    const upload = queue.beginUpload('S', '/dst');
    upload.update({ name: String(i), cancel() {}, review: { onChoose() {} }, files: [new File(['content'], 'file')] });
    upload.finish('cancelled', 'not submitted');
    upload.release();
  }
  queue.dismiss(host.id);
  const rows = queue.getSnapshot().items, receipts = rows.filter(row => row.localReceipt);
  assert.equal(receipts.length, 20);
  assert.equal(receipts[0].name, '24'); assert.equal(receipts.at(-1).name, '5');
  assert.ok(receipts.every(row => !row.cancel && !row.review && !row.files));
  assert.ok(rows.includes(host)); assert.ok(rows.some(row => row.preparing));
  assert.equal(renderQueue(api).match(/xd-transfer-retry/g)?.length, 1);
});
