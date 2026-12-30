import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createFileBrowserController, fileTypeLabel, isDirectoryLike, sortRemoteEntries } from '../src/client/file-browser-model.js';
import { directorySession } from '../src/client/directory-cache.js';
import { readDirectory } from '../src/host/directory-list.js';

const file = name => ({ type: 'file', name });
const folder = name => ({ type: 'directory', name });
const tree = pane => pane.getSnapshot().treeItems.map(row => row.path);
const names = pane => pane.visibleEntries().map(row => row.name);

function setup(t, files) {
  const calls = [];
  const api = async (route, options) => {
    const path = new URL(route, 'http://local').searchParams.get('path');
    calls.push(path);
    const list = files[path];
    if (typeof list === 'function') return list(options);
    return { path, entries: list || [] };
  };
  const open = async path => {
    const pane = createFileBrowserController({ api, sessionId: 'test', locale: 'en' });
    t.after(() => pane.dispose());
    assert.equal(await pane.navigate(path), true);
    return pane;
  };
  return { calls, open, cache: directorySession(api, 'test') };
}

test('09.3 FILE-05: probe links in bounded parallelism, retain link identity and use only the target file size', async () => {
  let concurrent = 0, peak = 0;
  const probes = new Set(), preview = [];
  const links = ['folder', 'small', 'empty', 'missing', 'loop', 'denied', 'readlink-failed'];
  function defer(callback) {
    peak = Math.max(peak, ++concurrent);
    setImmediate(() => { concurrent--; callback(); });
  }
  const sftp = {
    realpath(path, cb) { cb(null, path); },
    readdir(path, cb) {
      cb(null, [{ filename: 'aaa', attrs: { mode: 0o100600, size: 2 } },
        ...links.map(filename => ({ filename, attrs: { mode: 0o120751, size: 99 } }))]);
    },
    readlink(path, cb) {
      defer(() => path.endsWith('failed') ? cb({ code: 3 }) : cb(null, '../raw/../target'));
    },
    stat(path, cb) {
      assert.ok(!probes.has(path)); probes.add(path);
      defer(() => {
        if (path === '/dir/missing') return cb({ code: 2 });
        if (path === '/dir/loop') return cb({ code: 'ELOOP' });
        if (path === '/dir/denied') return cb({ code: 3, message: 'Permission denied' });
        cb(null, { mode: path === '/dir/folder' ? 0o040755 : 0o100600, size: path.endsWith('empty') ? 0 : 17 });
      });
    },
  };
  const { entries } = await readDirectory(sftp, '/dir', batch => preview.push(...batch.entries), new AbortController().signal);
  assert.equal(peak, 8); assert.equal(probes.size, links.length);
  assert.ok(preview.slice(1).every(row => row.pending && row.size === null));
  const rows = Object.fromEntries(entries.map(row => [row.name, row]));
  assert.equal(entries[0], rows.folder); assert.ok(isDirectoryLike(rows.folder));
  assert.equal(fileTypeLabel(rows.folder, 'en'), 'Folder');
  assert.equal(fileTypeLabel(rows.small, 'en'), 'Link');
  assert.ok(links.every(name => rows[name].type === 'symlink' && rows[name].permissions === '751'));
  assert.equal(rows.small.linkTarget, '../raw/../target');
  assert.equal(rows.small.size, 17); assert.equal(rows.empty.size, 0);
  assert.equal(rows['readlink-failed'].size, 17);
  for (const name of ['folder', 'missing', 'loop', 'denied']) assert.equal(rows[name].size, null);
  assert.ok(rows.missing.broken && rows.loop.broken); assert.equal(rows.denied.broken, undefined);
  for (const key of ['name', 'type', 'mtime', 'permissions', 'size']) for (const dir of ['asc', 'desc']) {
    assert.equal(sortRemoteEntries(entries, { key, dir }, 'en')[0], rows.folder);
  }
});

test('09.3 hidden rows and tree branches are pane-local, unselectable and independent of search and shared pages', async t => {
  const entries = [folder('.secret'), folder('public'), file('visible'), file('.visible')];
  const { calls, open, cache } = setup(t, { '/a': entries, '/a/.secret': [folder('child')] });
  const a = await open('/a'), b = await open('/a');
  a.toggleTree('/a/.secret'); await tick();
  assert.ok(tree(a).includes('/a/.secret/child'));
  assert.equal(a.getSnapshot().showHidden, true);
  a.selectNames(['.secret', '.visible', 'visible'], '.visible');
  a.setShowHidden(false);
  assert.deepEqual(tree(a), ['/', '/a', '/a/public']);
  assert.deepEqual(names(a), ['public', 'visible']);
  assert.deepEqual(a.selectedEntries(), [file('visible')]);
  assert.equal(a.getSnapshot().activeName, null); assert.equal(a.getSnapshot().activeIndex, -1);
  a.clickEntry(entries[0]); a.toggleTree('/a/.secret/child');
  assert.deepEqual(a.getSnapshot().selectedNames, ['visible']);
  assert.equal(calls.length, 3); assert.equal(cache.peek('/a').entries.length, 4);
  a.selectNames(['.secret', '.visible'], '.visible'); assert.deepEqual(a.selectedEntries(), []);
  a.setSearchText('VIS'); a.submitSearch(); assert.deepEqual(names(a), ['visible']);
  const snapshot = a.getSnapshot();
  a.clickEntry(entries[2]); a.setInput('draft'); a.setShowHidden(false);
  assert.equal(snapshot.visibleEntries, a.getSnapshot().visibleEntries);
  assert.equal(snapshot.treeItems, a.getSnapshot().treeItems);
  assert.ok(names(b).includes('.visible')); assert.ok(tree(b).includes('/a/.secret'));
  await a.refresh();
  assert.deepEqual(names(a), ['visible']); a.setShowHidden(true);
  assert.ok(tree(a).includes('/a/.secret/child')); assert.deepEqual(a.selectedEntries(), [file('visible')]);
});

test('09.3 explicit reverse lookup reveals dot names only after a confirmed hit', async t => {
  const { open } = setup(t, { '/dir': [file('.actual')] });
  const pane = await open('/dir'); pane.setShowHidden(false);
  assert.equal(await pane.navigateSafe('/dir', { revealName: '.missing' }), false);
  assert.equal(pane.getSnapshot().showHidden, false);
  assert.equal(await pane.navigateSafe('/dir', { revealName: '.actual' }), true);
  assert.deepEqual(pane.selectedEntries(), [file('.actual')]);
  pane.setShowHidden(false);
  assert.equal(await pane.navigate('/dir', { revealName: '.actual' }), true);
  assert.deepEqual(pane.selectedEntries(), [file('.actual')]);
});

test('09.3 rename: only committed items redirect other panes and history, failed names stay put', async t => {
  const files = { '/src': ['a', 'b', 'c'].map(folder) };
  const { calls, open } = setup(t, files);
  const a = await open('/src'), b = await open('/src/a/sub'), c = await open('/src/b'), d = await open('/src/c');
  files['/src'] = ['x', 'b', 'y'].map(folder);
  calls.length = 0;
  await a.afterFileOperation({ kind: 'rename', dir: '/src', names: ['a', 'b', 'c'] }, { items: [
    { oldName: 'a', newName: 'x', status: 'renamed' },
    { oldName: 'b', newName: 'z', status: 'failed' },
    { oldName: 'c', newName: 'y', status: 'renamed' },
  ] });
  assert.deepEqual(a.getSnapshot().selectedNames, ['x', 'y']);
  assert.deepEqual(b.getSnapshot().recentPaths, ['/src/x/sub']);
  assert.equal(c.getSnapshot().path, '/src/b'); assert.equal(d.getSnapshot().path, '/src/y');
  assert.deepEqual(calls.sort(), ['/src', '/src/b', '/src/x/sub', '/src/y']);
  assert.ok(!tree(b).includes('/src/a')); assert.ok(tree(b).includes('/src/x/sub'));
});

test('09.3 move: refresh two tree parents plus both tables, cancel stale probes and invalidate both destination paths', async t => {
  const files = { '/': [folder('src'), folder('dst')], '/src': [folder('moved'), folder('partial')], '/dst': [folder('old')] };
  const { calls, open, cache } = setup(t, files);
  const a = await open('/'), b = await open('/src/moved/sub'), c = await open('/src/partial');
  a.toggleTree('/src'); a.toggleTree('/dst'); await tick();
  for (const path of ['/dst/moved/sub', '/alias/moved', '/src/moved2']) cache.store({ path, entries: [] });
  let stale; const gate = Promise.withResolvers();
  files['/src/moved'] = ({ signal }) => { stale = signal; return gate.promise; };
  a.toggleTree('/src/moved');
  files['/src'] = [folder('partial')]; files['/dst'] = [folder('old'), folder('moved')];
  calls.length = 0;
  await a.afterFileOperation({ kind: 'move', dir: '/src', names: ['moved', 'partial'], destination: '/alias' }, {
    destination: '/dst', items: [{ name: 'moved', status: 'moved' }, { name: 'partial', status: 'partial' }],
  });
  assert.ok(stale.aborted); gate.resolve({ path: '/src/moved', entries: [folder('ghost')] }); await tick();
  assert.deepEqual(calls.sort(), ['/dst', '/dst/moved', '/dst/moved/sub', '/src', '/src/partial']);
  assert.equal(b.getSnapshot().path, '/dst/moved/sub'); assert.equal(c.getSnapshot().path, '/src/partial');
  assert.ok(tree(a).includes('/dst/moved')); assert.ok(!tree(a).some(path => path.startsWith('/src/moved')));
  assert.equal(cache.peek('/alias/moved'), null); assert.equal(cache.peek('/src/moved/sub'), null);
  assert.ok(cache.peek('/src/moved2'));
});

test('09.3 chmod and unknown receipts refresh affected panes once without inventing a successful rename', async t => {
  const files = { '/src': [file('same')], '/dst': [] };
  const { calls, open } = setup(t, files);
  const a = await open('/src'), b = await open('/src'), c = await open('/dst');
  a.selectNames(['same'], 'same'); files['/src'] = [{ ...file('same'), permissions: '600' }];
  calls.length = 0;
  await a.afterFileOperation({ kind: 'chmod', dir: '/src', names: ['same'] }, { mode: 0o600 });
  assert.deepEqual(a.selectedEntries(), files['/src']); assert.deepEqual(b.visibleEntries(), files['/src']);
  await a.afterFileOperation({ kind: 'rename', dir: '/src', names: ['same'] }, null);
  assert.deepEqual(a.getSnapshot().selectedNames, ['same']);
  await a.afterFileOperation({ kind: 'move', dir: '/src', names: ['same'], destination: '/dst' }, null);
  assert.deepEqual(calls, ['/src', '/src', '/src', '/dst']); assert.equal(c.getSnapshot().path, '/dst');
});

test('09.3 component-level visibility applies to streamed snapshots and never restores a hidden selection', async t => {
  const gate = Promise.withResolvers();
  const { open } = setup(t, { '/stream': ({ onBatch }) => {
    onBatch({ path: '/stream', entries: [file('.early'), file('early')] });
    return gate.promise;
  } });
  const pane = await open('/');
  pane.setShowHidden(false);
  const pending = pane.navigate('/stream');
  assert.deepEqual(names(pane), ['early']);
  pane.setShowHidden(true);
  pane.selectNames(['.early', 'early'], '.early');
  pane.setShowHidden(false);
  gate.resolve({ path: '/stream', entries: [file('.early'), file('early'), folder('.late')] });
  await pending;
  assert.deepEqual(names(pane), ['early']);
  pane.setShowHidden(true);
  assert.deepEqual(pane.selectedEntries(), [file('early')]);
});

test('09.3 expanded branch refresh is bounded and does not reopen a collapsed node', async t => {
  const paths = Array.from({ length: 9 }, (_, i) => `dir${i}`);
  const files = { '/src': paths.map(folder) };
  const { open } = setup(t, files);
  const pane = await open('/src');
  for (const name of paths) pane.toggleTree(`/src/${name}`);
  await tick();
  let reads = 0, peak = 0;
  for (const name of paths) files[`/src/${name}`] = async () => {
    peak = Math.max(peak, ++reads);
    await tick(); reads--;
    return { path: `/src/${name}`, entries: [folder('new')] };
  };
  const pending = pane.afterFileOperation({ kind: 'move', dir: '/src', names: paths, destination: '/dst' }, null);
  pane.toggleTree('/src/dir0');
  await pending;
  assert.equal(peak, 4); assert.ok(tree(pane).includes('/src/dir8/new'));
  assert.ok(!tree(pane).includes('/src/dir0/new'));
});

test('09.3 single-item rename still follows a directory ancestor, deleting a link leaves its target cached', async t => {
  const files = { '/new/home': [file('keep')] };
  const { open, calls, cache } = setup(t, files);
  const pane = await open('/old/home');
  await pane.afterRename({ dir: '/', oldName: 'old', newName: 'new' });
  assert.deepEqual(tree(pane), ['/', '/new', '/new/home']);
  assert.equal(pane.getSnapshot().path, '/new/home');
  calls.length = 0;
  await pane.afterDelete({ targets: ['/tmp/link'], result: { deleted: ['/tmp/link'] } });
  assert.deepEqual(calls, []);
  assert.deepEqual(cache.peek('/new/home').entries, [file('keep')]);
});
