import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getFileBrowserController, FilesTool } from '../src/client/file-browser.js';
import { canAct, currentListing, directoryIntent, FILE_HEIGHT, revealTop, rowWindow, useDirectoryDisplay, useDirectoryIntent, useRowWindow } from '../src/client/directory-view.js';

test('windows preserve total height and absolute indices; keyboard target can be far outside viewport', () => {
  const count = 100000;
  for (const top of [0, 5042, 3800000]) {
    for (const pinned of [-1, 0, 130, count - 1]) {
      const rows = rowWindow(count, top, 380, FILE_HEIGHT, pinned);
      const nodes = rows.render(index => ({ index, height: FILE_HEIGHT }), (index, height) => ({ index, height, gap: true }));
      assert.ok(nodes.length <= 31);
      let offset = 0;
      for (const node of nodes) {
        assert.equal(node.index * FILE_HEIGHT, offset);
        offset += node.height;
      }
      assert.equal(offset, count * FILE_HEIGHT);
      for (const index of [pinned, rows.first, rows.first + 9]) {
        if (index >= 0) assert.ok(nodes.some(node => !node.gap && node.index === index));
      }
    }
  }
  assert.equal(revealTop(0, 380, FILE_HEIGHT, count - 1), (count - 10) * FILE_HEIGHT);
  assert.equal(revealTop(3800, 380, FILE_HEIGHT, 0), 0);
  assert.equal(revealTop(3800, 380, FILE_HEIGHT, 102), 3800);
  assert.equal(rowWindow(20, 0, 100, FILE_HEIGHT).virtual, false);
});

const ready = () => ({ status: 'ready', path: '/tmp', visit: 1, data: { path: '/tmp', entries: [] } });

test('commands require the original complete listing, not another visit, preview, replacement or stale event', () => {
  const origin = ready();
  assert.ok(canAct(origin, { ...origin, activeName: 'X' }));
  for (const change of [{ visit: 2 }, { path: '/elsewhere' }, { data: {} }, { disconnected: true }, { status: 'loading' }]) {
    assert.equal(currentListing(origin, { ...origin, ...change }), false);
  }
  for (const preview of [{ ...origin, refreshing: true }, { ...origin, partial: true }]) {
    assert.ok(currentListing(origin, preview));
    assert.equal(canAct(origin, preview), false);
    assert.equal(canAct(preview, origin), false);
  }
});

test('intent waits for dwell, cancels on exit, ignores stale or recycled rows, and honors settings', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listing = ready(), requests = [];
  let active = listing;
  const controller = { getSnapshot: () => active, prefetch: path => requests.push(path) };
  const intent = directoryIntent(controller);
  const a = { currentTarget: { isConnected: true } }, b = { currentTarget: { isConnected: true } };
  intent.schedule(a, '/tmp/a');
  t.mock.timers.tick(179);
  intent.cancel(a);
  intent.schedule(b, '/tmp/b');
  intent.cancel(a);
  t.mock.timers.tick(179);
  assert.deepEqual(requests, []);
  t.mock.timers.tick(1);
  intent.schedule(a, '/tmp/a');
  a.currentTarget.isConnected = false;
  t.mock.timers.tick(200);
  intent.schedule(b, '/tmp/c');
  active = ready();
  t.mock.timers.tick(200);
  directoryIntent(controller, false).schedule(b, '/tmp/d');
  t.mock.timers.tick(200);
  assert.deepEqual(requests, ['/tmp/b']);
});

test('real file panel renders a bounded window, including a selected End row; cache preview disables writes', async () => {
  const sessionId = 'window-test';
  const entries = Array.from({ length: 10000 }, (_, i) => ({ name: 'entry-' + i, type: 'file', size: i }));
  let respond;
  const api = () => new Promise(resolve => { respond = resolve; });
  const controller = getFileBrowserController(api, sessionId, 'primary');
  const render = () => renderToStaticMarkup(React.createElement(FilesTool, { R: React, h: React.createElement, sessionId, api, notify() {} }));
  try {
    const load = controller.navigate('/tmp');
    respond({ ok: true, path: '/tmp', entries });
    await load;
    const index = controller.keyboardMove(0, 'End', entries.length);
    const name = controller.getSnapshot().visibleEntries[index].name;
    controller.selectNames([name], name);
    const html = render();
    assert.ok(html.match(/data-file-index=/g).length < 40);
    assert.match(html, /aria-rowcount="10001"/);
    assert.match(html, /<tr[^>]*tabindex="0"[^>]*data-file-index="9999"[^>]*aria-selected="true"/i);
    const refresh = controller.navigate('/tmp');
    const preview = render();
    assert.match(preview, /data-file-index="0"/);
    for (const action of ['upload', 'create', 'more']) {
      assert.match(preview, new RegExp('<button[^>]*xd-files-' + action + '"[^>]*disabled'));
    }
    respond({ ok: true, path: '/tmp', entries: [] });
    await refresh;
    assert.doesNotMatch(render(), /data-file-index=/);
  } finally { controller.dispose(); }
});

test('fast navigation keeps the previous listing frozen and delays progress until 150ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const last = { current: null };
  let delayed = false, pending, cleanup;
  const R = {
    useRef: () => last, useState: () => [delayed, value => { delayed = value; }],
    useLayoutEffect: commit => commit(),
    useEffect(run, [loading]) {
      if (loading === pending) return;
      cleanup?.();
      pending = loading;
      cleanup = run();
    },
  };
  const listing = ready(), loading = { status: 'loading' };
  useDirectoryDisplay(R, listing);
  assert.equal(useDirectoryDisplay(R, loading).listing, listing);
  t.mock.timers.tick(149);
  assert.equal(useDirectoryDisplay(R, loading).showProgress, false);
  useDirectoryDisplay(R, listing);
  t.mock.timers.tick(10);
  assert.equal(delayed, false);
  useDirectoryDisplay(R, loading);
  t.mock.timers.tick(150);
  assert.equal(useDirectoryDisplay(R, loading).listing, null);
  assert.equal(useDirectoryDisplay(R, loading).showProgress, true);
  assert.equal(useDirectoryDisplay(R, { ...listing, status: 'error' }).listing, null);
});

test('a remembered scroll offset survives a short first batch without leaking into a different path or pane', () => {
  const owner = {}, element = { scrollTop: 0, clientHeight: 382, querySelector: () => ({ offsetHeight: 40 }) };
  const R = { useRef: current => ({ current }), useState: init => [init(), () => {}], useLayoutEffect: run => run() };
  const mount = (pane, path, partial = false) => useRowWindow(R, { current: element }, partial ? 10 : 10000, FILE_HEIGHT, { owner: pane, path, partial });
  const rows = mount(owner, '/a');
  rows.reveal(9999);
  assert.equal(element.scrollTop, (10000 - 9) * FILE_HEIGHT);
  rows.onScroll({ currentTarget: element });
  mount(owner, '/b');
  assert.equal(element.scrollTop, 0);
  mount({}, '/a');
  assert.equal(element.scrollTop, 0);
  mount(owner, '/a', true);
  mount(owner, '/a');
  assert.equal(element.scrollTop, (10000 - 9) * FILE_HEIGHT);
});

test('pane activation revalidates even when prefetch is off; unmount cancels and older controllers are accepted', () => {
  const calls = [], cleanups = [];
  const R = { useMemo: init => init(), useLayoutEffect: init => cleanups.push(init()), useEffect: init => init() };
  const controller = { setPrefetchEnabled: enabled => calls.push(enabled), revalidate: () => calls.push('check') };
  useDirectoryIntent(R, controller, true);
  cleanups.pop()();
  useDirectoryIntent(R, controller, false);
  assert.deepEqual(calls, [true, 'check', false, false, 'check']);
  useDirectoryIntent(R, {}, true);
});
