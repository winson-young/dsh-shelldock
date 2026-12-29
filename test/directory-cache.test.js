import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileBrowserController, getFileBrowserController, invalidateFileBrowser } from '../src/client/file-browser-model.js';
import { directorySession, LISTING_TTL } from '../src/client/directory-cache.js';

const file = name => ({ name, type: 'file' });
const folder = name => ({ name, type: 'directory' });
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t) {
  const calls = [];
  function api(route, options) {
    const path = new URL(route, 'http://local').searchParams.get('path');
    return new Promise((resolve, reject) => calls.push({ ...options, path, reject,
      finish: (...entries) => resolve({ path: path || '/home', entries }),
      batch: (...entries) => options.onBatch({ path: path || '/home', entries }),
    }));
  }
  const open = (id = 'ssh', options) => {
    const pane = createFileBrowserController({ api, sessionId: id, ...options });
    t.after(() => pane.dispose());
    return pane;
  };
  async function load(pane, path, ...entries) {
    const work = pane.navigate(path); calls.at(-1).finish(...entries);
    assert.ok(await work);
  }
  return { api, calls, open, load };
}

test('one listing per SSH session/path across panes and tree; selection, filter and cancellation stay local', async t => {
  const { open, calls, load } = setup(t);
  const a = open(), b = open(), foreign = open('ssh:2');
  await load(a, '/root', folder('child'));
  a.toggleTree('/root/child');
  const left = a.navigate('/root/child'), right = b.navigate('/root/./child');
  const other = foreign.navigate('/root/child');
  assert.equal(calls.length, 3);
  calls[1].batch(file('early'));
  assert.equal(a.getSnapshot().partial, true);
  assert.equal(b.getSnapshot().refreshing, true);
  assert.equal(foreign.getSnapshot().status, 'loading');
  const tree = b.getSnapshot().treeItems;
  b.selectNames(['early'], 'early'); b.setInput('/draft');
  assert.equal(b.getSnapshot().activeIndex, 0);
  assert.equal(b.getSnapshot().treeItems, tree);
  assert.deepEqual(a.getSnapshot().selectedNames, []);
  a.dispose();
  assert.equal(calls[1].signal.aborted, false);
  calls[1].finish(file('early'), folder('sub')); calls[2].finish(file('private'));
  assert.deepEqual(await Promise.all([left, right, other]), [false, true, true]);
  assert.equal(b.getSnapshot().activeIndex, 1);
  assert.equal(b.getSnapshot().inputPath, '/draft');
  assert.equal(b.getSnapshot().partial, false);
  assert.equal(b.getSnapshot().refreshing, false);
  assert.deepEqual(foreign.visibleEntries(), [file('private')]);
});

test('cache paints immediately, rechecks every navigation, and expires; forced refresh retains the mounted list but bypasses cache', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10 });
  const { calls, open, load } = setup(t);
  const a = open(), b = open();
  await load(a, '/one', file('old'));
  const hit = b.navigate('/one');
  assert.equal(b.getSnapshot().refreshing, true);
  assert.equal(b.getSnapshot().partial, false);
  assert.deepEqual(b.visibleEntries(), [file('old')]);
  calls[1].batch(file('do not replace a complete preview'));
  assert.deepEqual(b.visibleEntries(), [file('old')]);
  calls[1].finish(file('new')); await hit;
  assert.deepEqual(b.visibleEntries(), [file('new')]);
  assert.equal(await b.revalidate(), false);
  t.mock.timers.tick(LISTING_TTL);
  const update = b.revalidate();
  assert.equal(b.getSnapshot().refreshing, true);
  calls[2].finish(file('latest')); assert.equal(await update, true);
  const manual = b.refresh();
  assert.equal(b.getSnapshot().refreshing, true);
  calls[3].batch(file('partial'));
  assert.deepEqual(b.visibleEntries(), [file('latest')]);
  calls[3].finish(file('manual')); await manual;
  t.mock.timers.tick(60_000);
  const expired = a.navigate('/one');
  assert.equal(a.getSnapshot().status, 'loading');
  calls[4].finish(); await expired;
});

test('late batches and replies cannot overwrite a newer visit; errors discard previews and do not enter history', async t => {
  const { calls, open, load } = setup(t);
  const a = open();
  const late = a.navigate('/work'); calls[0].batch(file('early'));
  await load(a, '/other');
  assert.ok(calls[0].signal.aborted);
  await load(a, '/work', file('new'));
  calls[0].batch(file('late')); calls[0].finish(file('late'));
  assert.equal(await late, false);
  const again = a.navigate('/work');
  assert.deepEqual(a.visibleEntries(), [file('new')]);
  calls[3].reject(Object.assign(new Error('denied'), { code: 'SFTP_PERMISSION_DENIED' }));
  assert.equal(await again, false);
  assert.equal(a.getSnapshot().status, 'error');
  assert.equal(a.getSnapshot().data, null);
  const retry = a.navigate('/work');
  assert.equal(a.getSnapshot().status, 'loading');
  calls[4].batch(file('temporary')); calls[4].reject(new Error('truncated')); await retry;
  assert.equal(a.getSnapshot().data, null);
  const bad = a.navigate('/unfinished'); calls[5].finish({ name: 'link', pending: true });
  assert.equal(await bad, false);
  const back = a.back(); assert.equal(calls[6].path, '/work'); calls[6].finish(); await back;
});

test('bounded LRU evicts by recency and aggregate entry count; oversized directories still load but never cache', async () => {
  const cache = directorySession(async path => ({ path, entries: [] }), 'ssh');
  for (let n = 0; n < 24; n++) cache.store({ path: '/' + n, entries: [] });
  assert.ok(cache.peek('/0'));
  cache.store({ path: '/big', entries: new Array(30_000) });
  assert.equal(cache.peek('/1'), null); assert.ok(cache.peek('/0'));
  cache.store({ path: '/next', entries: new Array(25_000) });
  assert.equal(cache.peek('/big'), null); assert.ok(cache.peek('/next'));
  cache.store({ path: '/huge', entries: new Array(50_001) });
  assert.equal(cache.peek('/huge'), null); assert.ok(cache.peek('/next'));
});

test('mutations invalidate table, pending tree and cached descendants across splits without poisoning siblings', async t => {
  const { calls, open, load } = setup(t);
  const a = open(), b = open();
  await load(a, '/work', folder('tree'), folder('tree2'));
  await load(b, '/work/tree2', file('keep'));
  await load(b, '/work/tree/deep', file('old'));
  a.toggleTree('/work/tree');
  const stale = calls.at(-1);
  const rename = a.afterRename({ dir: '/work', oldName: 'tree', newName: 'renamed' });
  assert.equal(stale.signal.aborted, true);
  assert.deepEqual(calls.slice(-2).map(c => c.path), ['/work', '/work/renamed/deep']);
  stale.finish(folder('bad'));
  calls.at(-2).finish(folder('renamed'), folder('tree2')); calls.at(-1).finish(file('new'));
  await rename; await tick();
  assert.ok(!a.getSnapshot().treeItems.some(item => item.path.includes('bad')));
  assert.deepEqual(a.getSnapshot().selectedNames, ['renamed']);
  assert.equal(b.getSnapshot().path, '/work/renamed/deep');
  const remove = a.afterDelete({ targets: ['/work/renamed'], result: { deleted: ['/work/renamed'] } });
  assert.equal(calls.length, 7); // both splits now want /work
  calls.at(-1).finish(folder('tree2')); await remove; await tick();
  assert.equal(b.getSnapshot().path, '/work');
  assert.deepEqual(b.visibleEntries(), [folder('tree2')]);
  for (const path of ['/work/renamed/deep', '/work/tree/deep']) {
    const gone = a.navigate(path); assert.equal(a.getSnapshot().status, 'loading');
    calls.at(-1).reject(new Error('missing')); await gone;
  }
  const sibling = a.navigate('/work/tree2');
  assert.deepEqual(a.visibleEntries(), [file('keep')]); calls.at(-1).finish(); await sibling;
});

test('upload and editor notifications refresh both panes once and reject older in-flight data', async t => {
  const { open, calls, load } = setup(t);
  const a = open(), b = open();
  await load(a, '/work'); await load(b, '/work');
  const older = b.refresh();
  const upload = a.afterUpload({ dir: '/work', roots: ['one', 'two'] });
  assert.ok(calls[2].signal.aborted);
  calls[2].finish(file('stale')); calls[3].finish(file('one'), file('two'));
  await Promise.all([older, upload]);
  assert.deepEqual(a.getSnapshot().selectedNames, ['one', 'two']);
  assert.deepEqual(b.getSnapshot().selectedNames, []);
  assert.deepEqual(b.visibleEntries(), [file('one'), file('two')]);
  const save = [{ id: 'e', remotePath: '/work/one', lastUpload: { verified: true, at: 1 } }];
  const update = a.afterEditorSync(save); await b.afterEditorSync(save);
  assert.ok(a.getSnapshot().refreshing); assert.ok(b.getSnapshot().refreshing);
  assert.equal(calls.length, 5); calls[4].finish({ ...file('one'), size: 4 }); await update;
  assert.equal(b.visibleEntries()[0].size, 4);
});

test('prefetch shares a rate-limited speculative lane; real work promotes it or cancels it; disabled and failed requests stay silent', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const { open, calls, load } = setup(t);
  const a = open(), b = open();
  a.setPrefetchEnabled(true);
  await load(a, '/home/project'); await load(b, '/other');
  t.mock.timers.tick(800); assert.equal(calls[2].path, '/home');
  assert.equal(await b.prefetch('/other/child'), false);
  const up = a.up(); a.setPrefetchEnabled(false);
  assert.equal(calls[2].signal.aborted, false); assert.equal(calls.length, 3);
  calls[2].finish(); await up;
  assert.equal(await b.prefetch('/busy'), false);
  t.mock.timers.tick(500);
  assert.equal(await a.prefetch('/disabled'), false);
  const pre = b.prefetch('/cold');
  await load(a, '/active'); assert.equal(calls[3].signal.aborted, true);
  calls[3].finish(file('late')); assert.equal(await pre, false);
  t.mock.timers.tick(500);
  const before = b.getSnapshot(); const failed = b.prefetch('/fail');
  calls[5].reject(new Error('denied')); assert.equal(await failed, false);
  assert.equal(b.getSnapshot(), before);
  t.mock.timers.tick(500);
  const warm = b.prefetch('/warm'); calls[6].finish(file('from cache')); await warm;
  const nav = a.navigate('/warm'); assert.deepEqual(a.visibleEntries(), [file('from cache')]);
  calls[7].finish(); await nav;
});

test('disconnect cancels shared reads and drops cache for reconnect, without touching a similarly named session', async t => {
  const { api, calls, load } = setup(t);
  const a = getFileBrowserController(api, 's', 'left'), b = getFileBrowserController(api, 's', 'right');
  const other = getFileBrowserController(api, 's:2', 'left'); t.after(() => other.dispose());
  await load(a, '/work', file('old'));
  const late = b.navigate('/work'); invalidateFileBrowser('s');
  assert.ok(calls[1].signal.aborted); assert.ok(a.getSnapshot().disconnected);
  assert.equal(other.getSnapshot().disconnected, false);
  const fresh = getFileBrowserController(api, 's', 'left'); t.after(() => fresh.dispose());
  const nav = fresh.navigate('/work'); assert.equal(fresh.getSnapshot().status, 'loading');
  calls[1].finish(file('stale')); calls[2].finish(file('fresh')); await Promise.all([late, nav]);
  assert.deepEqual(fresh.visibleEntries(), [file('fresh')]); assert.equal(b.getSnapshot().data, null);
});

test('duplicate same-pane navigation attaches before releasing; manual refresh supersedes speculative reads and clears rejected tree branches', async t => {
  const { open, calls, load } = setup(t);
  const a = open(), b = open();
  const first = a.navigate('/folder'), second = a.navigate('/folder');
  assert.equal(calls.length, 1); assert.equal(calls[0].signal.aborted, false);
  calls[0].batch(folder('sub')); assert.equal(a.getSnapshot().partial, true);
  calls[0].finish(folder('sub'));
  assert.deepEqual(await Promise.all([first, second]), [false, true]);
  await load(b, '/other');
  const denied = a.refresh(); calls[2].reject(Object.assign(new Error('denied'), { code: 'SFTP_PERMISSION_DENIED' }));
  assert.equal(await denied, false);
  assert.equal(a.getSnapshot().treeItems.some(item => item.path === '/folder/sub'), false);
  const speculative = b.prefetch('/folder');
  const manual = a.refresh();
  assert.equal(calls.length, 5); assert.equal(calls[3].signal.aborted, true);
  calls[3].finish(file('obsolete')); calls[4].finish(file('current'));
  assert.deepEqual(await Promise.all([speculative, manual]), [false, true]);
  assert.deepEqual(a.visibleEntries(), [file('current')]);
});
