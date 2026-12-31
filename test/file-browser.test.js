import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { openFreshSftp } from '../src/host/directory-channel.js'
import { createMonitorService } from '../src/host/monitor.js'
import { getLanguage, setLanguage, t } from '../src/client/i18n.js'
import { resolveRemotePath, breadcrumbSegments, compactBreadcrumbs, createFileBrowserController, getFileBrowserController, invalidateFileBrowser, fileBrowserErrorMessage, FILE_SORT_COLUMNS, fileTypeLabel, normalizeFileLocale, compareRemoteEntries, sortRemoteEntries, remoteNameMatches, filterRemoteEntries, nextFileSort, canDownloadSelection, externalEditorOpenBlockReason, externalEditorLinkSelection, externalEditorConflictActions, externalEditorConfirmation, externalEditorMessage, externalEditorStateLabel, externalEditorActionNotice, externalEditorActionKind, externalEditorOpenFailure, externalEditorRetryOutcome, externalEditorSessionActions, showEditorInFiles, editorVisitBaseline, editorTimeHighlights } from '../src/client/file-browser.js'
import { handleRemoteApi } from '../src/host/api-remote.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const entry = (name, type = 'file') => ({ name, type, size: type === 'directory' ? 0 : 10 })

test('FILE-01 paths: absolute, spaces, Unicode and relative traversal share one canonical grammar', () => {
  assert.equal(resolveRemotePath('/', '/home/tester'), '/')
  assert.equal(resolveRemotePath('/srv/共享 目录/../资料', '/home/tester'), '/srv/资料')
  assert.equal(resolveRemotePath('中文 目录/./说明.txt', '/home/tester'), '/home/tester/中文 目录/说明.txt')
  assert.equal(resolveRemotePath('../x', '/home/tester'), '/home/x')
  assert.equal(resolveRemotePath('../../../../x', '/home/tester'), '/x')
  assert.equal(resolveRemotePath('', '/home/tester'), '/home/tester')
  assert.equal(resolveRemotePath('', '/'), '/')
  assert.throws(() => resolveRemotePath('/bad\0name', '/'), error => error.code === 'INVALID_PATH')
})

test('FILE-01 breadcrumbs preserve root/current, offer every ancestor and adapt to narrow widths', () => {
  const segments = breadcrumbSegments('/home/tester/项目 资料/版本 一/文档')
  assert.deepEqual(segments.map(item => item.label), ['/', 'home', 'tester', '项目 资料', '版本 一', '文档'])
  assert.equal(segments.at(-1).path, '/home/tester/项目 资料/版本 一/文档')
  assert.deepEqual(breadcrumbSegments('/'), [{ label: '/', path: '/' }])
  const wide = compactBreadcrumbs(segments, 2000); assert.equal(wide.visible.length, 6); assert.deepEqual(wide.overflow, [])
  const medium = compactBreadcrumbs(segments, 340); assert.equal(medium.visible[0].path, '/'); assert.equal(medium.visible.at(-1).path, segments.at(-1).path); assert.ok(medium.visible.some(item => item.path === '/home/tester/项目 资料/版本 一')); assert.ok(medium.overflow.some(item => item.path === '/home')); assert.equal(new Set([...medium.visible, ...medium.overflow].map(item => item.path)).size, segments.length)
  const narrow = compactBreadcrumbs(segments, 105); assert.equal(narrow.visible.at(-1).path, segments.at(-1).path); assert.ok(narrow.overflow.some(item => item.path === '/home/tester/项目 资料/版本 一'), 'nearest parent remains in the overflow menu'); const union = new Set([...narrow.visible, ...narrow.overflow].map(item => item.path)); for (const item of segments) assert.ok(union.has(item.path), 'every ancestor remains reachable')
  const tiny = compactBreadcrumbs(segments, 20); assert.deepEqual(tiny.visible.map(item => item.path), [segments.at(-1).path]); assert.equal(tiny.overflow.length, segments.length - 1)
  assert.match(fileBrowserErrorMessage({ code: 'SFTP_PERMISSION_DENIED' }).title, /无权限/)
})

test('Quiet Harbor: navigation history ignores stale loads, keeps refresh and truncates abandoned forward paths', async () => {
  const pending = []
  const c = createFileBrowserController({ sessionId:'history', api:() => { const item = deferred(); pending.push(item); return item.promise } })
  const finish = async (work, path) => { pending.pop().resolve({ ok:true, path, entries:[] }); await work }
  await finish(c.ensureLoaded(), '/home')
  const stale = c.navigate('/stale')
  await finish(c.navigate('/work'), '/work')
  await finish(stale, '/stale')
  await finish(c.refresh(), '/work')
  assert.equal(c.getSnapshot().canBack, true)
  await finish(c.back(), '/home')
  assert.equal(c.getSnapshot().canBack, false)
  assert.equal(c.getSnapshot().canForward, true)
  await finish(c.forward(), '/work')
  await finish(c.back(), '/home')
  await finish(c.navigate('/new'), '/new')
  assert.equal(c.getSnapshot().canForward, false)
})

test('FILE-01 controller: initial home, shared tree/table path, loading/error clearing and stale-response isolation', async () => {
  const requests = []; const pending = [];
  const api = (route) => { requests.push(route); const d = deferred(); pending.push(d); return d.promise }
  const controller = createFileBrowserController({ api, sessionId: 'S1' })
  const seen = []; controller.subscribe(s => seen.push(s))
  const first = controller.ensureLoaded()
  assert.equal(requests[0], '/files/list?sessionId=S1&path=')
  assert.equal(controller.getSnapshot().status, 'loading'); assert.equal(controller.getSnapshot().data, null)
  pending[0].resolve({ ok: true, path: '/home/tester', parent: '/home', entries: [entry('项目 资料', 'directory'), entry('笔记.txt')] }); await first
  assert.equal(controller.getSnapshot().status, 'ready'); assert.equal(controller.getSnapshot().path, '/home/tester'); assert.equal(controller.getSnapshot().inputPath, '/home/tester')
  assert.deepEqual(controller.getSnapshot().treeItems.map(item => item.path), ['/', '/home', '/home/tester', '/home/tester/项目 资料'])
  assert.ok(controller.getSnapshot().treeItems.every(item => item.current === (item.path === '/home/tester')))
  controller.clickEntry(controller.getSnapshot().data.entries[0]); controller.clickEntry(controller.getSnapshot().data.entries[1], { toggle: true })
  assert.deepEqual(controller.selectedEntries().map(item => item.name), ['项目 资料', '笔记.txt'])
  controller.clickEntry(controller.getSnapshot().data.entries[0], { toggle: true }); assert.deepEqual(controller.selectedEntries().map(item => item.name), ['笔记.txt'])
  assert.equal(controller.keyboardMove(1, 'ArrowDown', 2), 1); assert.equal(controller.keyboardMove(0, 'End', 2), 1); assert.equal(controller.keyboardMove(1, 'ArrowUp', 2), 0)
  const oldRequest = controller.navigate('/first'); assert.equal(requests[1], '/files/list?sessionId=S1&path=%2Ffirst'); assert.equal(controller.getSnapshot().status, 'loading'); assert.equal(controller.getSnapshot().data, null); assert.deepEqual(controller.getSnapshot().selectedNames, [])
  const nextRequest = controller.navigate('/home/新目录'); assert.equal(requests[2], '/files/list?sessionId=S1&path=%2Fhome%2F%E6%96%B0%E7%9B%AE%E5%BD%95'); assert.equal(controller.getSnapshot().inputPath, '/home/新目录')
  pending[2].resolve({ ok: true, path: '/home/新目录', entries: [] }); await nextRequest; assert.equal(controller.getSnapshot().path, '/home/新目录'); assert.deepEqual(controller.getSnapshot().data.entries, [])
  pending[1].resolve({ ok: true, path: '/first', entries: [entry('STALE.txt')] }); await oldRequest; assert.equal(controller.getSnapshot().path, '/home/新目录'); assert.deepEqual(controller.getSnapshot().data.entries, [])
  const denied = controller.navigate('/root'); pending[3].reject(Object.assign(new Error('无权限'), { code: 'SFTP_PERMISSION_DENIED' })); await denied
  assert.equal(controller.getSnapshot().status, 'error'); assert.equal(controller.getSnapshot().data, null); assert.equal(controller.getSnapshot().error.code, 'SFTP_PERMISSION_DENIED'); assert.equal(controller.getSnapshot().path, '/root')
  const count = requests.length; await controller.navigate('/bad\0'); assert.equal(controller.getSnapshot().status, 'error'); assert.equal(controller.getSnapshot().error.code, 'INVALID_PATH'); assert.equal(controller.getSnapshot().data, null); assert.equal(requests.length, count)
  const last = controller.navigate('/late'); controller.invalidate('SSH 连接已断开'); const invalidated = controller.getSnapshot(); assert.equal(invalidated.status, 'error'); assert.equal(invalidated.disconnected, true); assert.equal(invalidated.data, null); pending.at(-1).resolve({ ok: true, path: '/late', entries: [entry('late')] }); await last; assert.equal(controller.getSnapshot(), invalidated); assert.equal(invalidated.data, null)
  controller.dispose()
})

test('FILE-01 controllers retain independent directories per session and tree expansion only shows listed directories', async () => {
  const listings = { A: async () => ({ ok: true, path: '/srv/A', entries: [entry('a-dir', 'directory'), entry('a.txt')] }), B: async () => ({ ok: true, path: '/srv/B', entries: [entry('b.txt')] }) }
  const a = createFileBrowserController({ api: listings.A, sessionId: 'A' }); const b = createFileBrowserController({ api: listings.B, sessionId: 'B' })
  await a.ensureLoaded(); await b.ensureLoaded(); assert.equal(a.getSnapshot().path, '/srv/A'); assert.equal(b.getSnapshot().path, '/srv/B'); assert.ok(!a.getSnapshot().treeItems.some(item => item.path === '/srv/B'))
  const expanded = a.getSnapshot().treeItems.find(item => item.path === '/srv/A'); assert.equal(expanded.expanded, true); assert.equal(expanded.loading, false); assert.equal(expanded.canExpand, true)
  a.toggleTree('/srv/A'); assert.equal(a.getSnapshot().treeItems.some(item => item.path === '/srv/A/a-dir'), false); a.toggleTree('/srv/A'); assert.ok(a.getSnapshot().treeItems.some(item => item.path === '/srv/A/a-dir'))
  assert.equal(a.getSnapshot().path, '/srv/A'); assert.equal(b.getSnapshot().path, '/srv/B')
  const treeLoads = []; const treeApi = async route => { treeLoads.push(route); return { ok: true, path: '/home', entries: [entry('only-dir', 'directory')] } }
  const c = createFileBrowserController({ api: treeApi, sessionId: 'C' }); await c.ensureLoaded(); assert.equal(treeLoads.length, 1)
  c.toggleTree('/'); assert.equal(c.getSnapshot().treeItems.length, 1); c.toggleTree('/'); await tick(); assert.equal(treeLoads.length, 2); assert.ok(c.getSnapshot().treeItems.some(item => item.path === '/only-dir')); assert.ok(!c.getSnapshot().treeItems.some(item => item.name === 'file-only'))
  a.dispose(); b.dispose(); c.dispose()
})

test('FILE-06 rename keeps regular files and links out of the tree through refresh and tab reuse', async t => {
  for (const original of [entry('old.txt'), { ...entry('old.txt', 'symlink'), targetType: 'directory' }]) {
    const sessionId = 'rename-' + original.type
    let item = original
    const api = async () => ({ ok: true, path: '/work', entries: [item] })
    const controller = getFileBrowserController(api, sessionId)
    t.after(() => controller.dispose())
    await controller.ensureLoaded()
    controller.openSearch(); controller.setSearchText('old'); controller.submitSearch()
    item = { ...original, name: 'new.txt' }
    assert.equal(await controller.afterRename({ dir: '/work', oldName: original.name, newName: item.name }), true)
    const assertListing = () => {
      const snap = controller.getSnapshot()
      assert.equal(snap.filter, '')
      assert.deepEqual(snap.selectedNames, [item.name])
      assert.deepEqual(snap.treeItems.map(node => node.path), ['/', '/work'])
      assert.equal(snap.treeItems.at(-1).canExpand, false)
    }
    assertListing()
    await controller.refresh(); assertListing()
    const reopened = getFileBrowserController(api, sessionId)
    assert.equal(reopened, controller)
    await reopened.ensureLoaded(); assertListing()
  }
})

test('FILE-06 tree rename follows a home ancestor whose parent was never listed', async t => {
  const api = async route => ({ path: new URL(route, 'http://localhost').searchParams.get('path') || '/old/home', entries: [entry('doc.txt')] })
  const controller = createFileBrowserController({ api, sessionId: 'rename-ancestor' })
  t.after(() => controller.dispose())
  await controller.ensureLoaded()
  assert.equal(await controller.afterRename({ dir: '/', oldName: 'old', newName: 'new' }), true)
  const snap = controller.getSnapshot()
  assert.equal(snap.path, '/new/home')
  assert.deepEqual(snap.treeItems.map(node => node.path), ['/', '/new', '/new/home'])
})

test('FILE-01 registry invalidates by session and rejects late results after disconnect', async () => {
  const pending = deferred(); const api = () => pending.promise; const c = getFileBrowserController(api, 'registry-session'); assert.equal(getFileBrowserController(api, 'registry-session'), c)
  const loading = c.ensureLoaded(); invalidateFileBrowser('registry-session', 'SSH 连接已断开，旧目录结果已清除。'); pending.resolve({ ok: true, path: '/old', entries: [entry('old.txt')] }); await loading; assert.equal(c.getSnapshot().data, null); assert.equal(c.getSnapshot().error.code, 'NOT_CONNECTED'); assert.match(c.getSnapshot().error.message, /旧目录结果已清除/)
  const fresh = getFileBrowserController(api, 'registry-session'); assert.notEqual(fresh, c); fresh.dispose()
})

test('FILE-01 double-click keeps sorted rows until a new listing or sort change', async t => {
  let entries = [entry('b'), entry('a', 'directory')]
  const controller = createFileBrowserController({ api: async () => ({ path: '/work', entries }), sessionId: 'fast' })
  t.after(() => controller.dispose())
  await controller.ensureLoaded()
  const rows = controller.getSnapshot().visibleEntries
  controller.clickEntry(rows[0])
  const selected = controller.getSnapshot()
  assert.equal(selected.visibleEntries, rows)
  controller.clickEntry(rows[0])
  assert.equal(controller.getSnapshot(), selected)
  controller.toggleSort('size')
  assert.notEqual(controller.getSnapshot().visibleEntries, rows)
  entries = [entry('new.txt')]
  await controller.refresh()
  assert.deepEqual(controller.getSnapshot().selectedNames, [])
  assert.deepEqual(controller.getSnapshot().visibleEntries, entries)
})

function listingClient() {
  const client = new EventEmitter()
  const channels = []
  client.sftp = cb => {
    const channel = Object.assign(new EventEmitter(), {
      ended: 0, reads: 0,
      realpath: (path, done) => done(null, path),
      readdir(path, done) { done(null, [{ filename: path.slice(1) + ++this.reads }]) },
      end() { this.ended++; this.emit('close') },
    })
    channels.push(channel)
    cb(null, channel)
  }
  return { client, channels, getSessionClient: () => client }
}

test('FILE-01 reuse is exclusive, scoped to the SSH client and never caches remote entries', async t => {
  const a = listingClient(), b = listingClient()
  t.after(() => { a.client.emit('close'); b.client.emit('close') })
  assert.equal((await list(a, '/dir')).data.entries[0].name, 'dir1')
  assert.equal((await list(a, '/dir')).data.entries[0].name, 'dir2')
  assert.equal((await list(b, '/dir')).data.entries[0].name, 'dir1')
  assert.equal(a.channels.length, 1)
  const both = await Promise.all([list(a, '/one'), list(a, '/two')])
  assert.deepEqual(both.map(r => r.data.path), ['/one', '/two'])
  assert.equal(a.channels.length, 2)
  assert.equal(a.channels.filter(c => !c.ended).length, 1)
  a.client.emit('close')
  assert.deepEqual(a.channels.map(c => c.ended), [1, 1])
  assert.equal(b.channels[0].ended, 0)
})

test('FILE-01 idle channel expires, drops on error and yields to independent SFTP writes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = listingClient()
  await list(host, '/dir')
  t.mock.timers.tick(59999)
  assert.equal(host.channels[0].ended, 0)
  t.mock.timers.tick(1)
  assert.equal(host.channels[0].ended, 1)
  await list(host, '/dir')
  host.channels[1].emit('error', new Error('channel lost'))
  assert.equal(host.channels[1].ended, 1)
  await list(host, '/dir')
  openFreshSftp(host.client, (err, channel) => {
    assert.ifError(err)
    assert.equal(host.channels[2].ended, 1)
    assert.equal(channel, host.channels[3])
    channel.end()
  })
  assert.equal(host.client.listenerCount('close'), 0)
})

test('FILE-01 retries an interrupted idle channel once and never retries access denial', async () => {
  const host = listingClient()
  await list(host, '/dir')
  host.channels[0].readdir = (_, cb) => cb(new Error('No response from server'))
  assert.equal((await list(host, '/new')).data.path, '/new')
  assert.equal(host.channels.length, 2)
  host.channels[1].readdir = (_, cb) => cb({ code: 3 })
  await assert.rejects(list(host, '/private'), { code: 'SFTP_PERMISSION_DENIED' })
  assert.deepEqual(host.channels.map(c => c.ended), [1, 1])
})

test('FILE-01 link metadata overlaps within a bounded request budget and stays paired', async t => {
  const host = listingClient()
  t.after(() => host.client.emit('close'))
  await list(host, '/dir')
  const ch = host.channels[0]
  let pending = 0, peak = 0
  ch.readdir = (_, cb) => cb(null, Array.from({ length: 17 }, (_, i) => ({ filename: 'link' + i, attrs: { mode: 0o120777 } })))
  function probe(path, cb, value) {
    peak = Math.max(peak, ++pending)
    setImmediate(() => { pending--; cb(null, value) })
  }
  ch.readlink = (path, cb) => probe(path, cb, 'target:' + path)
  ch.stat = (path, cb) => probe(path, cb, { mode: 0o100600 })
  const { data } = await list(host, '/dir')
  assert.ok(peak > 2 && peak <= 8)
  assert.equal(pending, 0)
  assert.equal(data.entries.length, 17)
  for (const item of data.entries) {
    assert.equal(item.linkTarget, 'target:/dir/' + item.name)
    assert.equal(item.targetType, 'file')
  }
})

test('FILE-01 a rejected monitor channel can reclaim the idle slot only once', async t => {
  const host = listingClient()
  const monitor = createMonitorService({ connections: host })
  t.after(() => { monitor.dispose(); host.client.emit('close') })
  await list(host, '/dir')
  let attempts = 0
  host.client.exec = (_, cb) => {
    attempts++
    cb(Object.assign(new Error('Channel open failure'), { reason: 4 }))
  }
  await monitor.sample('S1')
  assert.equal(attempts, 2)
  assert.equal(host.channels[0].ended, 1)
  await monitor.sample('S1')
  assert.equal(attempts, 3)
})

function fakeRemote() {
  const state = { paths: [], ended: 0 }
  const client = { sftp(callback) { callback(null, {
    realpath(path, cb) { state.paths.push(['realpath', path]); cb(null, state.realpath ? state.realpath(path) : path) },
    readdir(path, cb) { state.paths.push(['readdir', path]); if (state.readdirError) cb(state.readdirError); else cb(null, state.entries || []) },
    readlink(path, cb) { state.paths.push(['readlink', path]); cb(null, '/target/链接目标') },
    stat(path, cb) { state.paths.push(['stat', path]); if (state.statError) cb(state.statError); else cb(null, { mode: state.targetMode ?? 0o040755 }) },
    end() { state.ended += 1 },
  }) } }
  return { state, client }
}
async function list(connections, raw = '') {
  const sent = []; const url = new URL('http://local/files/list'); url.searchParams.set('sessionId', 'S1'); url.searchParams.set('path', raw)
  const handled = await handleRemoteApi({ method: 'GET', route: '/files/list', url, connections, send: (res, status, data) => { sent.push({ status, data }); return true } })
  assert.equal(handled, true); return sent[0]
}

test('FILE-01 API resolves canonical paths, sorts directories first and reads symlink targets', async () => {
  const { state, client } = fakeRemote(); state.realpath = p => p === '链接 目录' ? '/srv/共享 目录' : p === '.' ? '/home/tester' : p;
  state.entries = [{ filename: '.', attrs: { mode: 0o040755 } }, { filename: '..', attrs: { mode: 0o040755 } }, { filename: 'zeta.txt', attrs: { mode: 0o100644, size: 12, mtime: 1700000000 } }, { filename: '链接', attrs: { mode: 0o120777 } }, { filename: '中文 目录', attrs: { mode: 0o040750 } }]
  const connections = { getSessionClient: id => id === 'S1' ? client : null }
  const result = await list(connections, '链接 目录'); assert.equal(result.status, 200); assert.equal(result.data.path, '/srv/共享 目录'); assert.equal(result.data.parent, '/srv')
  const entries = result.data.entries
  // The host sort uses the process default locale; compare directory names with the same locale instead of hard-coding one locale's order.
  assert.deepEqual(entries.map(item => item.name), ['链接', '中文 目录'].sort((a, b) => a.localeCompare(b)).concat('zeta.txt'))
  const link = entries.find(item => item.name === '链接'), zeta = entries.find(item => item.name === 'zeta.txt')
  assert.deepEqual(state.paths, [['realpath', '链接 目录'], ['readdir', '/srv/共享 目录'], ['readlink', '/srv/共享 目录/链接'], ['stat', '/srv/共享 目录/链接']]); assert.equal(link.linkTarget, '/target/链接目标'); assert.equal(link.targetType, 'directory'); assert.equal(link.broken, undefined); assert.equal(zeta.permissions, '644'); assert.equal(zeta.size, 12); assert.equal(state.ended, 1)
  const home = await list(connections); assert.equal(home.data.path, '/home/tester'); assert.deepEqual(state.paths.slice(-4), [['realpath', '.'], ['readdir', '/home/tester'], ['readlink', '/home/tester/链接'], ['stat', '/home/tester/链接']]); assert.equal(state.ended, 2)
})

test('FILE-02 API marks only missing symlink targets as broken; permission or generic errors are not misreported', async () => {
  const cases = [
    [{ code: 2, message: 'No such file' }, true],
    [{ code: 40, message: 'No such file or directory' }, true],
    [{ code: 'ENOENT', message: 'missing' }, true],
    [{ code: 3, message: 'Permission denied' }, false],
    [{ code: 4, message: 'Failure' }, false],
  ]
  for (const [statError, broken] of cases) {
    const { state, client } = fakeRemote(); state.entries = [{ filename: '链接', attrs: { mode: 0o120777 } }]; state.statError = statError
    const response = await list({ getSessionClient: () => client }, '/home/tester')
    const item = response.data.entries[0]
    assert.equal(item.linkTarget, '/target/链接目标'); assert.equal(item.broken === true, broken, statError.code + ' ' + statError.message)
    assert.equal(item.targetType, undefined)
    assert.deepEqual(state.paths.at(-1), ['stat', '/home/tester/链接']); assert.equal(state.ended, 1)
  }
  const { state, client } = fakeRemote(); state.entries = [{ filename: '链接', attrs: { mode: 0o120777 } }]; state.targetMode = 0o100640
  const response = await list({ getSessionClient: () => client }, '/home/tester'); assert.equal(response.data.entries[0].targetType, 'file'); assert.equal(response.data.entries[0].broken, undefined)
})

function sortFixture() {
  return [
    { name: 'zeta.txt', type: 'file', size: 100, permissions: '600', mtime: '2024-01-01T00:00:00.200Z' },
    { name: 'BetaDir', type: 'directory', size: 0, permissions: '755', mtime: '2024-01-01T00:00:00.100Z' },
    { name: 'alphaDir', type: 'directory', size: 0, permissions: '755', mtime: '2024-01-01T00:00:00.200Z' },
    { name: 'Alpha.txt', type: 'file', size: 100, permissions: '600', mtime: '2024-01-01T00:00:00.100Z' },
    { name: 'beta.txt', type: 'file', size: 5, permissions: '644', mtime: null },
    { name: 'source-link', type: 'symlink', size: 12, permissions: '777', mtime: '2024-01-01T00:00:00.300Z' },
    { name: 'broken-z', type: 'symlink', size: 0, permissions: '777', broken: true, mtime: null },
    { name: 'broken-a', type: 'symlink', size: 0, permissions: '777', broken: true, mtime: '2024-01-01T00:00:00.000Z' },
  ]
}
const sortNames = (entries, sort, locale = 'zh') => sortRemoteEntries(entries, sort, locale).map(item => item.name)

test('FILE-02 pure sorting: five columns, direction toggle, folder pinning, ties, missing values and broken-link placement', () => {
  const fixture = sortFixture(); const raw = fixture.map(item => item.name)
  assert.deepEqual(FILE_SORT_COLUMNS, ['name', 'size', 'type', 'mtime', 'permissions'])
  assert.deepEqual(sortNames(fixture), ['alphaDir', 'BetaDir', 'Alpha.txt', 'beta.txt', 'broken-a', 'broken-z', 'source-link', 'zeta.txt'])
  assert.deepEqual(sortNames(fixture, { key: 'name', dir: 'desc' }), ['BetaDir', 'alphaDir', 'zeta.txt', 'source-link', 'broken-z', 'broken-a', 'beta.txt', 'Alpha.txt'])
  assert.deepEqual(sortNames(fixture, { key: 'size', dir: 'asc' }), ['alphaDir', 'BetaDir', 'beta.txt', 'source-link', 'Alpha.txt', 'zeta.txt', 'broken-a', 'broken-z'])
  assert.deepEqual(sortNames(fixture, { key: 'size', dir: 'desc' }), ['alphaDir', 'BetaDir', 'Alpha.txt', 'zeta.txt', 'source-link', 'beta.txt', 'broken-a', 'broken-z'])
  assert.deepEqual(sortNames(fixture, { key: 'type', dir: 'asc' }, 'zh'), ['alphaDir', 'BetaDir', 'source-link', 'broken-a', 'broken-z', 'Alpha.txt', 'beta.txt', 'zeta.txt'])
  assert.deepEqual(sortNames(fixture, { key: 'type', dir: 'desc' }, 'zh'), ['alphaDir', 'BetaDir', 'Alpha.txt', 'beta.txt', 'zeta.txt', 'broken-a', 'broken-z', 'source-link'])
  assert.deepEqual(sortNames(fixture, { key: 'type', dir: 'asc' }, 'en'), ['alphaDir', 'BetaDir', 'broken-a', 'broken-z', 'Alpha.txt', 'beta.txt', 'zeta.txt', 'source-link'])
  assert.deepEqual(sortNames(fixture, { key: 'type', dir: 'desc' }, 'en'), ['alphaDir', 'BetaDir', 'source-link', 'Alpha.txt', 'beta.txt', 'zeta.txt', 'broken-a', 'broken-z'])
  assert.deepEqual(sortNames(fixture, { key: 'mtime', dir: 'asc' }), ['BetaDir', 'alphaDir', 'broken-a', 'Alpha.txt', 'zeta.txt', 'source-link', 'beta.txt', 'broken-z'])
  assert.deepEqual(sortNames(fixture, { key: 'mtime', dir: 'desc' }), ['alphaDir', 'BetaDir', 'source-link', 'zeta.txt', 'Alpha.txt', 'broken-a', 'beta.txt', 'broken-z'])
  assert.deepEqual(sortNames(fixture, { key: 'permissions', dir: 'asc' }), ['alphaDir', 'BetaDir', 'Alpha.txt', 'zeta.txt', 'beta.txt', 'broken-a', 'broken-z', 'source-link'])
  assert.deepEqual(sortNames(fixture, { key: 'permissions', dir: 'desc' }), ['alphaDir', 'BetaDir', 'broken-a', 'broken-z', 'source-link', 'beta.txt', 'Alpha.txt', 'zeta.txt'])
  assert.deepEqual(fixture.map(item => item.name), raw, 'sorting never mutates the API entries')
  const sorted = sortRemoteEntries(fixture, { key: 'size', dir: 'asc' }); assert.equal(sorted[0], fixture[2]); assert.ok(compareRemoteEntries(fixture[0], fixture[3], { key: 'size', dir: 'asc' }) > 0 && compareRemoteEntries(fixture[3], fixture[0], { key: 'size', dir: 'asc' }) < 0, 'equal sizes compare by name ascending')
  const permissions = [
    { name: 'dash', permissions: null }, { name: 'octal-low', permissions: '040' }, { name: 'octal-mid', permissions: '100' }, { name: 'octal-high', permissions: '700' }, { name: 'missing' }, { name: 'mode-only', mode: 0o100400 },
  ]
  assert.deepEqual(sortNames(permissions, { key: 'permissions', dir: 'asc' }), ['octal-low', 'octal-mid', 'mode-only', 'octal-high', 'dash', 'missing'], 'permissions compare as octal rwx bits, not text')
  assert.deepEqual(sortNames(permissions, { key: 'permissions', dir: 'desc' }), ['octal-high', 'mode-only', 'octal-mid', 'octal-low', 'dash', 'missing'])
  const unknownSort = { key: 'bogus', dir: 'weird' }; assert.deepEqual(sortNames(fixture, unknownSort).slice(0, 2), ['alphaDir', 'BetaDir'], 'invalid keys default to name ascending')
})

test('FILE-02 sort toggles and locale-aware type labels', () => {
  const initial = { key: 'name', dir: 'asc' }
  assert.deepEqual(nextFileSort(initial, 'name'), { key: 'name', dir: 'desc' })
  assert.deepEqual(nextFileSort({ key: 'name', dir: 'desc' }, 'name'), { key: 'name', dir: 'asc' })
  assert.deepEqual(nextFileSort(initial, 'size'), { key: 'size', dir: 'asc' }, 'a new column starts ascending')
  assert.deepEqual(nextFileSort({ key: 'size', dir: 'desc' }, 'type'), { key: 'type', dir: 'asc' })
  assert.equal(nextFileSort(initial, 'unknown'), initial)
  assert.deepEqual(initial, { key: 'name', dir: 'asc' })
  assert.equal(normalizeFileLocale('en-US'), 'en'); assert.equal(normalizeFileLocale('EN'), 'en'); assert.equal(normalizeFileLocale('zh-CN'), 'zh'); assert.equal(normalizeFileLocale('fr'), 'zh'); assert.equal(normalizeFileLocale(null), 'zh')
  assert.equal(fileTypeLabel({ type: 'directory' }), '文件夹'); assert.equal(fileTypeLabel({ type: 'file' }), '文件'); assert.equal(fileTypeLabel({ type: 'symlink' }), '链接'); assert.equal(fileTypeLabel({ type: 'symlink', broken: true }), '失效链接')
  const fixture = [{ type: 'directory', broken: true }, { type: 'symlink' }, { type: 'symlink', broken: true }, { type: 'file', broken: true }]
  assert.deepEqual(fixture.map(item => fileTypeLabel(item, 'en-US')), ['Folder', 'Link', 'Broken link', 'Broken link'])
  assert.deepEqual(fixture.map(item => fileTypeLabel(item, 'zh-CN')), ['文件夹', '链接', '失效链接', '失效链接'])
})

test('FILE-02 filtering: current directory only, case-insensitive substring, folders included and spaces kept', () => {
  const entries = [{ name: '季度 报告.docx', type: 'file' }, { name: '季度报告.docx', type: 'file' }, { name: 'Reports', type: 'directory' }, { name: 'report.txt', type: 'file' }, { name: 'Alpha Beta.txt', type: 'file' }]
  assert.equal(remoteNameMatches('季度 报告.docx', ' 报告'), true); assert.equal(remoteNameMatches('季度报告.docx', ' 报告'), false)
  assert.equal(remoteNameMatches('季度报告.docx', '季度 报告'), false)
  assert.equal(remoteNameMatches('Alpha Beta.txt', ' '), true); assert.equal(remoteNameMatches('AlphaBeta.txt', ' '), false)
  assert.equal(remoteNameMatches('report.txt', 'REPORT'), true); assert.equal(remoteNameMatches('report.txt', ''), true)
  assert.deepEqual(filterRemoteEntries(entries, 'REPORT').map(item => item.name), ['Reports', 'report.txt'])
  assert.deepEqual(filterRemoteEntries(entries, ' ').map(item => item.name), ['季度 报告.docx', 'Alpha Beta.txt'])
  assert.deepEqual(filterRemoteEntries(entries, '不存在').map(item => item.name), [])
  assert.deepEqual(entries.map(item => item.name), ['季度 报告.docx', '季度报告.docx', 'Reports', 'report.txt', 'Alpha Beta.txt'], 'filtering never mutates the listing')
})

function fakeTimers() {
  const pending = new Map(); const delays = []; let nextId = 1
  return {
    delays, pending,
    timers: {
      setTimeout(fn, ms) { const id = nextId++; pending.set(id, { fn, ms }); delays.push(ms); return id },
      clearTimeout(id) { pending.delete(id) },
    },
    lastId() { return Array.from(pending.keys()).at(-1) },
    run(id) { const item = pending.get(id); assert.ok(item, 'pending timer ' + id); pending.delete(id); item.fn() },
  }
}

async function filteredController(clock = fakeTimers()) {
  const entries = [
    { name: 'notes.txt', type: 'file', size: 80, permissions: '644', mtime: '2024-01-01T00:00:03.000Z' },
    { name: 'Reports', type: 'directory', size: 0, permissions: '755', mtime: '2024-01-01T00:00:04.000Z' },
    { name: 'Alpha.txt', type: 'file', size: 100, permissions: '600', mtime: '2024-01-01T00:00:01.000Z' },
    { name: 'report.txt', type: 'file', size: 200, permissions: '444', mtime: '2024-01-01T00:00:05.000Z' },
    { name: 'scratch', type: 'directory', size: 0, permissions: '700', mtime: '2024-01-01T00:00:02.000Z' },
    { name: 'beta.txt', type: 'file', size: 50, permissions: '600', mtime: '2024-01-01T00:00:06.000Z' },
  ]
  const api = async route => ({ ok: true, path: '/work', entries: entries.map(item => ({ ...item })) })
  const controller = createFileBrowserController({ api, sessionId: 'filter-test', locale: 'zh', timers: clock.timers })
  await controller.ensureLoaded()
  return { controller, entries, clock }
}

test('FILE-02 toolbar: only offer actions for the active selection, in either language', async () => {
  const entries = [entry('draft.txt'), entry('docs', 'directory'), entry('link', 'symlink'), { ...entry('bad'), broken: true }]
  const controller = createFileBrowserController({ api: async () => ({ ok: true, path: '/srv', entries }), sessionId: 'actions', locale: 'zh' })
  await controller.ensureLoaded()
  assert.equal(canDownloadSelection(controller.selectedEntries()), false)
  controller.clickEntry(entries[0])
  assert.equal(canDownloadSelection(controller.selectedEntries()), true)
  assert.equal(externalEditorOpenBlockReason(controller.selectedEntries()), '')
  controller.clickEntry(entries[1], { toggle: true })
  assert.equal(canDownloadSelection(controller.selectedEntries()), true)
  assert.ok(externalEditorOpenBlockReason(controller.selectedEntries()))
  controller.clickEntry(entries[2], { toggle: true })
  assert.equal(canDownloadSelection(controller.selectedEntries()), false)
  controller.clickEntry(entries[3])
  assert.equal(canDownloadSelection(controller.selectedEntries()), false)
  controller.selectNames([], controller.getSnapshot().activeName)
  assert.deepEqual(controller.selectedEntries(), [])
  assert.equal(controller.getSnapshot().activeName, 'bad')
  const original = getLanguage()
  try {
    for (const [language, clear, count] of [['zh-CN', '清除选择', '已选 2 项'], ['en', 'Clear selection', 'Selected: 2']]) {
      setLanguage(language)
      assert.equal(t('清除选择'), clear)
      assert.equal(t('已选 {0} 项', 2), count)
    }
  } finally { setLanguage(original); controller.dispose() }
})

test('FILE-02 controller: column toggles reorder visible rows, search debounces 250ms, cancels stale input and closes without resurrecting hidden selections', async () => {
  const { controller, entries, clock } = await filteredController(); const snap = () => controller.getSnapshot()
  const visible = () => snap().visibleEntries.map(item => item.name)
  const treeBefore = snap().treeItems.map(item => item.path)
  assert.deepEqual(snap().sort, { key: 'name', dir: 'asc' }); assert.deepEqual(visible(), ['Reports', 'scratch', 'Alpha.txt', 'beta.txt', 'notes.txt', 'report.txt'])
  controller.toggleSort('name'); assert.deepEqual(snap().sort, { key: 'name', dir: 'desc' }); assert.deepEqual(visible(), ['scratch', 'Reports', 'report.txt', 'notes.txt', 'beta.txt', 'Alpha.txt'])
  controller.toggleSort('size'); assert.deepEqual(snap().sort, { key: 'size', dir: 'asc' }); assert.deepEqual(visible(), ['Reports', 'scratch', 'beta.txt', 'notes.txt', 'Alpha.txt', 'report.txt'])
  controller.toggleSort('size'); assert.deepEqual(snap().sort, { key: 'size', dir: 'desc' }); assert.deepEqual(visible(), ['Reports', 'scratch', 'report.txt', 'Alpha.txt', 'notes.txt', 'beta.txt'])
  controller.toggleSort('name'); assert.deepEqual(snap().sort, { key: 'name', dir: 'asc' })
  assert.deepEqual(snap().treeItems.map(item => item.path), treeBefore, 'sorting does not reorder the directory tree')
  const byName = name => entries.find(item => item.name === name)
  controller.clickEntry(byName('report.txt')); controller.clickEntry(byName('notes.txt'), { toggle: true })
  assert.deepEqual(snap().selectedNames, ['report.txt', 'notes.txt']); assert.equal(snap().activeName, 'notes.txt')
  controller.openSearch(); assert.equal(snap().searchOpen, true); controller.setSearchText('REPORT')
  assert.equal(snap().searchText, 'REPORT'); assert.equal(snap().filter, ''); assert.equal(clock.pending.size, 1); assert.deepEqual(clock.delays, [250]); assert.equal(visible().length, 6, 'typing alone does not filter before debounce')
  const firstTimer = clock.lastId(); controller.setSearchText('report.t')
  assert.equal(clock.pending.size, 1); assert.equal(clock.pending.has(firstTimer), false, 'the previous timer was cancelled'); assert.equal(snap().filter, ''); assert.deepEqual(clock.delays, [250, 250])
  clock.run(clock.lastId()); assert.equal(snap().filter, 'report.t'); assert.equal(snap().searchOpen, true); assert.equal(snap().searchText, 'report.t'); assert.deepEqual(visible(), ['report.txt'])
  assert.deepEqual(snap().selectedNames, ['report.txt'], 'the hidden row is removed from selection'); assert.equal(snap().activeName, null, 'hidden active row is cleared'); assert.deepEqual(controller.selectedEntries().map(item => item.name), ['report.txt'])
  const before = snap(); controller.clickEntry(byName('notes.txt'), { toggle: true }); assert.deepEqual(snap().selectedNames, before.selectedNames); assert.equal(snap().activeName, null, 'clicking a hidden entry is ignored')
  controller.setSearchText(''); assert.equal(clock.pending.size, 0); assert.equal(snap().searchOpen, true); assert.equal(snap().filter, ''); assert.equal(visible().length, 6); assert.deepEqual(snap().selectedNames, ['report.txt'], 'clearing the box never resurrects a hidden selection')
  controller.setSearchText('alpha'); assert.equal(clock.pending.size, 1); clock.run(clock.lastId()); assert.deepEqual(visible(), ['Alpha.txt']); assert.deepEqual(snap().selectedNames, []); assert.equal(snap().activeName, null)
  assert.deepEqual(controller.selectedEntries(), [])
  controller.setSearchText('e'); assert.equal(snap().filter, 'alpha', 'an edited query still waits for debounce'); controller.submitSearch(); assert.equal(clock.pending.size, 0, 'Enter commits immediately and cancels the timer'); assert.equal(snap().filter, 'e')
  assert.deepEqual(visible(), ['Reports', 'beta.txt', 'notes.txt', 'report.txt'])
  controller.clickEntry(byName('Reports')); controller.clickEntry(byName('notes.txt'), { range: true })
  assert.deepEqual(snap().selectedNames, ['Reports', 'beta.txt', 'notes.txt'], 'Shift selects the visible slice, not hidden rows between them'); assert.deepEqual(controller.selectedEntries().map(item => item.name), ['Reports', 'beta.txt', 'notes.txt'])
  controller.clickEntry(byName('notes.txt')); assert.deepEqual(snap().selectedNames, ['notes.txt']); assert.equal(snap().activeName, 'notes.txt')
  controller.closeSearch(); assert.equal(snap().searchOpen, false); assert.equal(snap().searchText, ''); assert.equal(snap().filter, ''); assert.deepEqual(snap().selectedNames, ['notes.txt'], 'closing search keeps a selection that was visible in the filtered results'); assert.equal(snap().activeName, 'notes.txt'); assert.equal(visible().length, 6)
  controller.openSearch(); controller.setSearchText('notes'); controller.submitSearch(); assert.deepEqual(visible(), ['notes.txt'])
  controller.setSearchText(''); controller.blurSearch(); assert.equal(snap().searchOpen, false, 'empty search closes on blur')
  controller.openSearch(); controller.setSearchText('beta'); controller.blurSearch(); assert.equal(snap().searchOpen, true, 'a non-empty search stays open on blur'); controller.closeSearch(); assert.equal(clock.pending.size, 0)
  controller.setLocale('en-US'); assert.equal(snap().locale, 'en'); controller.setLocale('zh-CN'); assert.equal(snap().locale, 'zh')
  controller.dispose()
})

test('FILE-02 controller refresh keeps sort, language, open search, committed filter and visible selections while pruning vanished rows', async () => {
  let entries = [
    { name: 'notes.txt', type: 'file', size: 80, permissions: '644', mtime: '2024-01-01T00:00:03.000Z' },
    { name: 'Reports', type: 'directory', size: 0, permissions: '755', mtime: '2024-01-01T00:00:04.000Z' },
    { name: 'Alpha.txt', type: 'file', size: 100, permissions: '600', mtime: '2024-01-01T00:00:01.000Z' },
    { name: 'report.txt', type: 'file', size: 200, permissions: '444', mtime: '2024-01-01T00:00:05.000Z' },
    { name: 'scratch', type: 'directory', size: 0, permissions: '700', mtime: '2024-01-01T00:00:02.000Z' },
    { name: 'beta.txt', type: 'file', size: 50, permissions: '600', mtime: '2024-01-01T00:00:06.000Z' },
  ]
  const api = async route => ({ ok: true, path: '/work', entries: entries.map(item => ({ ...item })) })
  const controller = createFileBrowserController({ api, sessionId: 'refresh-test', locale: 'zh' }); await controller.ensureLoaded()
  controller.toggleSort('size'); controller.toggleSort('size'); controller.setLocale('en-US'); controller.openSearch(); controller.setSearchText('e'); controller.submitSearch()
  assert.deepEqual(controller.getSnapshot().visibleEntries.map(item => item.name), ['Reports', 'report.txt', 'notes.txt', 'beta.txt'])
  controller.selectNames(['beta.txt', 'notes.txt'], 'notes.txt')
  entries = entries.filter(item => item.name !== 'beta.txt')
  const refreshing = controller.refresh(); const loading = controller.getSnapshot()
  assert.equal(loading.status, 'ready'); assert.equal(loading.refreshing, true); assert.deepEqual(loading.sort, { key: 'size', dir: 'desc' }); assert.equal(loading.locale, 'en'); assert.equal(loading.searchOpen, true); assert.equal(loading.searchText, 'e'); assert.equal(loading.filter, 'e'); assert.deepEqual(loading.selectedNames, ['beta.txt', 'notes.txt'], 'selection is retained while the refresh is in flight'); assert.equal(loading.activeName, 'notes.txt')
  await refreshing; const snap = controller.getSnapshot()
  assert.equal(snap.status, 'ready'); assert.deepEqual(snap.sort, { key: 'size', dir: 'desc' }); assert.equal(snap.locale, 'en'); assert.equal(snap.searchOpen, true); assert.equal(snap.searchText, 'e'); assert.equal(snap.filter, 'e')
  assert.deepEqual(snap.visibleEntries.map(item => item.name), ['Reports', 'report.txt', 'notes.txt'], 'the refreshed list stays size-sorted and filtered')
  assert.deepEqual(snap.selectedNames, ['notes.txt']); assert.equal(snap.activeName, 'notes.txt')
  entries = entries.filter(item => item.name !== 'notes.txt'); await controller.refresh()
  assert.equal(controller.getSnapshot().filter, 'e'); assert.deepEqual(controller.getSnapshot().selectedNames, [], 'a row that vanished on refresh cannot be selected'); assert.equal(controller.getSnapshot().activeName, null)
  controller.toggleSort('name'); const navigating = controller.navigate('/work/Reports')
  assert.equal(controller.getSnapshot().filter, '', 'entering a directory clears the search'); assert.equal(controller.getSnapshot().searchOpen, false); assert.equal(controller.getSnapshot().searchText, ''); assert.deepEqual(controller.getSnapshot().selectedNames, [])
  await navigating
  controller.dispose()
})

test('external edit: only fresh verified uploads in this directory highlight the time, never historical receipts', async () => {
  const save = (at, name = 'a') => ({ id: name, remotePath: '/work/' + name, state: 'uploaded',
    lastUpload: { verified: true, at, sha256: 'v' + at }, baseline: { mtime: at, size: 10 } })
  const controller = createFileBrowserController({ sessionId: 'visit', api: async () => ({
    path: '/work', entries: [{ ...entry('a'), mtime: 2000 }] }) })
  await controller.ensureLoaded()
  const first = controller.getSnapshot().visit
  const initial = editorVisitBaseline([save(1)])
  const paths = (sessions, start = initial) => [...editorTimeHighlights(sessions, start, '/work').keys()]
  assert.deepEqual(paths([save(1)]), [])
  assert.deepEqual(paths([save(2)], null), [])
  const latest = [save(2), save(2, 'b')]
  assert.deepEqual(paths(latest), ['/work/a', '/work/b'])
  assert.deepEqual(paths(latest, editorVisitBaseline(latest)), [], 'remount starts with the current receipts')
  const link = { ...save(2), remotePath: '/else/link', resolvedLinkTarget: '/work/a' }
  assert.deepEqual(paths([link]), ['/work/a'])
  assert.deepEqual(paths([{ ...link, resolvedLinkTarget: '/else/a' }]), [])
  assert.deepEqual(paths([{ ...save(2), state: 'editing', reloadedAt: 'now' }]), [])
  for (const change of [{ verified: null }, { verified: false }, { mode: 'recovery' }]) {
    assert.deepEqual(paths([{ ...save(2), lastUpload: { ...save(2).lastUpload, ...change } }]), [])
  }
  await controller.afterEditorSync([save(3)])
  controller.toggleSort('mtime'); controller.setSearchText('a'); controller.submitSearch()
  assert.equal(controller.getSnapshot().visit, first, 'silent metadata refresh keeps the current visit')
  await controller.refresh(); assert.notEqual(controller.getSnapshot().visit, first)
  const refreshed = controller.getSnapshot().visit
  await controller.navigate('/work'); assert.notEqual(controller.getSnapshot().visit, refreshed)
  controller.dispose()
})

test('external edit: success and clean history stay out of Files; pending, conflict and recovery stay visible', () => {
  const uploaded = { state: 'uploaded' }
  for (const session of [uploaded, { ...uploaded, syncState: 'uploaded', lastUpload: { nonAtomic: true } },
    { state: 'ended', cleanup: { removed: true } }, { state: 'ended', managed: true, cleanup: { preserved: true, removed: false } }]) {
    assert.equal(showEditorInFiles(session), false)
  }
  for (const syncState of ['editing', 'saved', 'queued', 'uploading', 'offline', 'conflict', 'error']) {
    assert.equal(showEditorInFiles({ ...uploaded, syncState }), true)
  }
  for (const pending of [{ localMissing: true }, { recoveryPending: true }, { dirty: true }, { pendingSave: true }, { lastUpload: { cleanupPending: true } }]) {
    assert.equal(showEditorInFiles({ ...uploaded, ...pending }), true)
  }
  assert.equal(showEditorInFiles({ state: 'ended', dirty: true, cleanup: { preserved: true } }), true)
  assert.equal(showEditorInFiles({ state: 'ended', cleanup: { removed: false } }), true)
})

test('external edit: verified saves refresh remote mtime and size without clearing the filtered selection or address draft', async () => {
  const listing = (seconds, size) => ({ path: '/work', entries: [
    { ...entry('a.txt'), mtime: new Date(seconds * 1000).toISOString(), size },
    { ...entry('b.txt'), mtime: new Date(2000).toISOString() }, entry('other'),
  ] })
  const requests = []; const reply = deferred()
  const controller = createFileBrowserController({ sessionId: 'edit', api: route => {
    requests.push(route); return requests.length === 1 ? listing(1, 10) : reply.promise
  } })
  await controller.ensureLoaded(); controller.toggleSort('mtime')
  controller.setSearchText('.txt'); controller.submitSearch(); controller.selectNames(['a.txt'], 'a.txt')
  const save = { id: 'e1', remotePath: '/work/a.txt', baseline: { mtime: 3, size: 10 }, lastUpload: { verified: true, at: 'first', sha256: 'x' } }
  await controller.afterEditorSync([{ ...save, lastUpload: { verified: null } }, { ...save, remotePath: '/else/a.txt' }])
  assert.equal(requests.length, 1)
  const refresh = controller.afterEditorSync([save])
  controller.afterEditorSync([save])
  assert.equal(requests[1], '/files/list?sessionId=edit&path=%2Fwork')
  assert.equal(controller.getSnapshot().status, 'ready')
  assert.deepEqual(controller.visibleEntries().map(item => item.name), ['a.txt', 'b.txt'])
  controller.setInput('/draft')
  // Another remote change after the receipt wins over its older metadata.
  reply.resolve(listing(4, 32)); await refresh
  const snap = controller.getSnapshot()
  assert.deepEqual(snap.visibleEntries.map(item => item.name), ['b.txt', 'a.txt'])
  assert.equal(snap.visibleEntries[1].mtime, '1970-01-01T00:00:04.000Z')
  assert.equal(snap.visibleEntries[1].size, 32); assert.equal(snap.inputPath, '/draft')
  assert.deepEqual(snap.selectedNames, ['a.txt']); assert.equal(snap.activeName, 'a.txt')
  await controller.afterEditorSync([save]); assert.equal(requests.length, 2)
  controller.dispose()
})

test('external edit: repeat uploads, reloads and navigation supersede late directory replies', async () => {
  const pending = []
  const controller = createFileBrowserController({ sessionId: 'edit', api: () => {
    const d = deferred(); pending.push(d); return d.promise
  } })
  const listing = size => ({ path: '/', entries: [{ ...entry('a'), size }] })
  const loaded = controller.ensureLoaded(); pending[0].resolve(listing(1)); await loaded
  const save = at => ({ id: 'e', remotePath: '/links/link', resolvedLinkTarget: '/a', lastUpload: { verified: true, at } })
  const first = controller.afterEditorSync([save(1)])
  const second = controller.afterEditorSync([save(2)])
  pending[2].resolve(listing(3)); await second
  pending[1].resolve(listing(2)); await first
  assert.equal(controller.visibleEntries()[0].size, 3)
  const reload = controller.afterEditorSync([{ ...save(2), reloadedAt: 'now' }])
  const navigation = controller.navigate('/other')
  pending[4].resolve({ path: '/other', entries: [] }); await navigation
  pending[3].resolve(listing(4)); await reload
  assert.equal(controller.getSnapshot().path, '/other'); assert.deepEqual(controller.visibleEntries(), [])
  controller.dispose()
})

test('external edit: a failed list retries once without reopening the tree or losing ready data', async () => {
  let calls = 0
  const controller = createFileBrowserController({ sessionId: 'edit', api: async () => {
    calls++
    if (calls === 2 || calls > 3) throw new Error('list failed')
    return { path: '/work', entries: [entry('sub', 'directory'), { ...entry('a'), size: calls }] }
  } })
  await controller.ensureLoaded(); controller.toggleTree('/work')
  const save = at => [{ id: 'e', remotePath: '/work/a', lastUpload: { verified: true, at } }]
  assert.equal(await controller.afterEditorSync(save(1)), true)
  assert.equal(controller.getSnapshot().treeItems.find(item => item.path === '/work').expanded, false)
  assert.equal(controller.visibleEntries().find(item => item.name === 'a').size, 3)
  const before = controller.getSnapshot()
  assert.equal(await controller.afterEditorSync(save(2)), false)
  await controller.afterEditorSync(save(2))
  assert.equal(calls, 5); assert.equal(controller.getSnapshot(), before)
  controller.dispose()
})

test('FILE-02 controller applyMutationResult keeps a matching open query and otherwise clears it before selecting the new row', async () => {
  let entries = [{ name: 'Alpha.txt', type: 'file', size: 10 }, { name: 'notes.txt', type: 'file', size: 20 }, { name: 'report.txt', type: 'file', size: 30 }]
  const requests = []; const api = async route => { requests.push(route); return { ok: true, path: '/work', entries: entries.map(item => ({ ...item })) } }
  const clock = fakeTimers(); const controller = createFileBrowserController({ api, sessionId: 'mutation-test', timers: clock.timers }); await controller.ensureLoaded()
  controller.openSearch(); controller.setSearchText('report'); controller.submitSearch(); assert.equal(controller.getSnapshot().filter, 'report'); assert.deepEqual(controller.getSnapshot().visibleEntries.map(item => item.name), ['report.txt'])
  await controller.navigate('/work'); entries.push({ name: 'BetaNew.txt', type: 'file', size: 40 })
  assert.equal(await controller.applyMutationResult('BetaNew.txt'), true)
  let snap = controller.getSnapshot(); assert.equal(snap.status, 'ready'); assert.equal(snap.searchOpen, false); assert.equal(snap.searchText, ''); assert.equal(snap.filter, ''); assert.deepEqual(snap.selectedNames, ['BetaNew.txt']); assert.equal(snap.activeName, 'BetaNew.txt'); assert.ok(snap.visibleEntries.some(item => item.name === 'BetaNew.txt')); assert.equal(requests.length, 3)
  controller.openSearch(); controller.setSearchText('new'); controller.submitSearch(); assert.equal(controller.getSnapshot().filter, 'new'); assert.deepEqual(controller.getSnapshot().visibleEntries.map(item => item.name), ['BetaNew.txt'])
  controller.setSearchText('new-note'); entries.push({ name: 'new-note.txt', type: 'file', size: 50 }); assert.equal(clock.pending.size, 1)
  assert.equal(await controller.applyMutationResult('new-note.txt'), true)
  snap = controller.getSnapshot(); assert.equal(clock.pending.size, 0, 'pending debounce is cancelled'); assert.equal(snap.searchOpen, true); assert.equal(snap.searchText, 'new-note'); assert.equal(snap.filter, 'new-note', 'the open query is committed before revealing the match'); assert.deepEqual(snap.visibleEntries.map(item => item.name), ['new-note.txt']); assert.deepEqual(snap.selectedNames, ['new-note.txt']); assert.equal(snap.activeName, 'new-note.txt')
  assert.equal(await controller.applyMutationResult('missing.txt'), false, 'a target absent from the refreshed listing is not falsely selected'); assert.deepEqual(controller.getSnapshot().selectedNames, []); assert.equal(controller.getSnapshot().searchOpen, false)
  controller.dispose()
})

test('FILE-02 sort, filter and locale state is isolated between sessions', async () => {
  const a = createFileBrowserController({ api: async () => ({ ok: true, path: '/srv/A', entries: [{ name: 'report-a.txt', type: 'file', size: 30 }, { name: 'notes-a.txt', type: 'file', size: 10 }] }), sessionId: 'A-sort', locale: 'zh' })
  const b = createFileBrowserController({ api: async () => ({ ok: true, path: '/srv/B', entries: [{ name: 'report-b.txt', type: 'file', size: 2 }, { name: 'notes-b.txt', type: 'file', size: 1 }] }), sessionId: 'B-sort', locale: 'zh' })
  await a.ensureLoaded(); await b.ensureLoaded(); a.toggleSort('size'); a.toggleSort('size'); a.openSearch(); a.setSearchText('report'); a.submitSearch(); a.setLocale('en-US')
  assert.deepEqual(a.getSnapshot().sort, { key: 'size', dir: 'desc' }); assert.equal(a.getSnapshot().locale, 'en'); assert.equal(a.getSnapshot().filter, 'report'); assert.deepEqual(a.getSnapshot().visibleEntries.map(item => item.name), ['report-a.txt'])
  assert.deepEqual(b.getSnapshot().sort, { key: 'name', dir: 'asc' }); assert.equal(b.getSnapshot().locale, 'zh'); assert.equal(b.getSnapshot().searchOpen, false); assert.equal(b.getSnapshot().filter, ''); assert.deepEqual(b.getSnapshot().visibleEntries.map(item => item.name), ['notes-b.txt', 'report-b.txt'])
  a.dispose(); b.dispose()
})

test('FILE-01 API returns explicit status/code for permission, missing, non-directory, disconnect and unavailable SFTP without stale entries', async () => {
  const cases = [
    ['realpath', { code: 3, message: 'Permission denied' }, 403, 'SFTP_PERMISSION_DENIED'],
    ['realpath', { code: 2, message: 'No such file' }, 404, 'SFTP_NOT_FOUND'],
    ['readdir', { code: 4, message: 'Failure' }, 400, 'SFTP_NOT_DIRECTORY'],
    ['readdir', { code: 'ENOENT', message: 'missing' }, 404, 'SFTP_NOT_FOUND'],
    ['readdir', { code: 8, message: 'closed' }, 409, 'NOT_CONNECTED'],
    ['realpath', new Error('Not connected'), 409, 'NOT_CONNECTED'],
    ['readdir', new Error('Channel open failure: unknown channel type'), 502, 'SFTP_UNAVAILABLE'],
  ]
  for (const [stage, error, status, code] of cases) {
    const { state, client } = fakeRemote(); if (stage === 'realpath') state.realpath = () => { throw error }; else state.readdirError = error
    await assert.rejects(list({ getSessionClient: () => client }), err => err.status === status && err.code === code, stage + ' ' + error.message); assert.equal(state.ended, 1, 'SFTP channel closed after ' + code)
  }
  await assert.rejects(list({ getSessionClient: () => null }), err => err.status === 409 && err.code === 'NOT_CONNECTED')
  await assert.rejects(list({ getSessionClient: () => ({}) }, '/bad\0path'), err => err.status === 400 && err.code === 'INVALID_PATH')
  const broken = { sftp(cb) { cb(Object.assign(new Error('Channel open failure'), { level: 'client-channel' })) } }; await assert.rejects(list({ getSessionClient: () => broken }), err => err.status === 502 && err.code === 'SFTP_UNAVAILABLE')
  const throws = { sftp() { throw new Error('Not connected') } }; await assert.rejects(list({ getSessionClient: () => throws }), err => err.status === 409 && err.code === 'NOT_CONNECTED')
})

test('LINK-04: only an explicit single non-broken file link can opt into its displayed target', () => {
  const link = { name: 'link', type: 'symlink', linkTarget: '../目标 file', targetType: 'file' }
  assert.match(externalEditorOpenBlockReason([link]), /不跟随链接目标/)
  assert.deepEqual(externalEditorLinkSelection([link], '/srv'), { remotePath: '/srv/link', linkTarget: '../目标 file' })
  for (const selected of [[], [link, link], [{ ...link, broken: true }], [{ ...link, targetType: 'directory' }], [{ ...link, type: 'file' }], [{ ...link, linkTarget: null }], [{ ...link, linkTarget: 3 }]]) {
    assert.equal(externalEditorLinkSelection(selected, '/srv'), null)
  }
})

test('LINK-04: require a fresh review and obey the server’s per-version resolution gates', () => {
  const session = { state: 'conflict', conflict: { token: 't', localSha: 'local', canReload: true, canOverwrite: true } }
  assert.deepEqual(externalEditorSessionActions(session).map(item => item.action), ['review', 'end'])
  assert.deepEqual(externalEditorConflictActions({ ...session, conflict: {} }), [])
  const enabled = changes => externalEditorConflictActions({ ...session, conflict: { ...session.conflict, ...changes } }).filter(item => !item.disabled).map(item => item.action)
  assert.deepEqual(enabled({}), ['saveAs', 'reload', 'overwrite'])
  assert.deepEqual(enabled({ canReload: false }), ['saveAs', 'overwrite'])
  assert.deepEqual(enabled({ canReload: false, canOverwrite: false }), ['saveAs'])
  const missing = { ...session, conflict: { ...session.conflict, remoteMissing: true, canReload: false } }
  assert.match(externalEditorConflictActions(missing).find(item => item.action === 'overwrite').label, /重新创建远端文件/)
  assert.match(externalEditorActionNotice('overwrite', { state: 'uploaded' }, missing), /重新创建远端文件/)
})

test('LINK-04: only a newly issued saveAs backup confirms a copy; review and reveal remain available', () => {
  const previous = { state: 'conflict', backup: { id: 'a', kind: 'saveAs' } }
  const saved = { ...previous, backup: { id: 'b', kind: 'saveAs', name: 'copy.txt' } }
  assert.equal(externalEditorActionKind('saveAs', saved, previous), '')
  assert.match(externalEditorActionNotice('saveAs', saved, previous), /copy.txt.*基线未更改.*冲突/)
  assert.deepEqual(externalEditorSessionActions(saved).map(item => item.action), ['review', 'revealBackup', 'end'])
  for (const rejected of [previous, { state: 'conflict' }, { ...saved, state: 'error' }, { ...saved, backup: { kind: 'local', id: 'c' } }]) {
    assert.equal(externalEditorActionKind('saveAs', rejected, previous), 'error')
    assert.doesNotMatch(externalEditorActionNotice('saveAs', rejected, previous), /已另存/)
  }
})

test('LINK-05: local saves, queued uploads and acknowledgements have separate status and receipt labels', () => {
  const saved = { state: 'uploaded', syncState: 'saved', generation: 2, dirty: true }
  const queued = { ...saved, syncState: 'queued', pendingSave: true }
  const uploading = { ...queued, state: 'uploading', syncState: 'uploading' }
  const uploaded = { state: 'uploaded', syncState: 'uploaded', dirty: false }
  assert.equal(externalEditorStateLabel({ state: 'editing', syncState: 'editing' }), '等待保存')
  assert.equal(externalEditorStateLabel(saved), '本地已保存')
  assert.match(externalEditorMessage(saved), /尚未上传/)
  assert.equal(externalEditorStateLabel(queued), '等待上传')
  assert.match(externalEditorMessage(queued), /等待上传.*核对远端/)
  assert.equal(externalEditorStateLabel({ ...uploading, pendingSave: false }), '上传中')
  assert.match(externalEditorStateLabel(uploading), /上传中.*新版待回传/)
  assert.equal(externalEditorSessionActions(uploading).find(item => item.action === 'end').disabled, true)
  for (const session of [saved, queued, uploading]) {
    assert.equal(externalEditorRetryOutcome(session), 'unsuccessful')
    assert.equal(externalEditorActionKind('retry', session), 'error')
    assert.doesNotMatch(externalEditorActionNotice('retry', session), /已重新回传|已同步/)
  }
  assert.equal(externalEditorStateLabel(uploaded), '已同步')
  const recovered = { ...uploaded, lastUpload: { mode: 'recovery' } }
  assert.match(externalEditorMessage(recovered), /一致.*未重复回传/)
  assert.match(externalEditorActionNotice('retry', recovered), /一致.*未再次回传/)
})

test('LINK-05: offline retries require canRetry; only the same saved connection resumes automatic sync', () => {
  const offline = { state: 'error', syncState: 'offline', error: { code: 'EDITOR_DISCONNECTED' }, autoRetry: true, dirty: true, pendingSave: true, canRetry: false }
  assert.match(externalEditorStateLabel(offline), /离线.*等待重试/)
  assert.match(externalEditorMessage(offline), /本地修改已保存.*尚未确认同步.*同一已保存连接.*自动重试.*核对远端.*最新/)
  const interrupted = { ...offline, recoveryPending: true, error: { code: 'EDITOR_RECOVERY_PENDING', message: '远端恢复尚未确认，不要手动删除隐藏文件。' } }
  assert.match(externalEditorMessage(interrupted), /远端恢复尚未确认.*不要手动删除隐藏文件.*重连/)
  assert.match(externalEditorActionNotice('retry', offline), /尚未确认/)
  assert.equal(externalEditorActionKind('retry', offline), 'error')
  const retry = changes => externalEditorSessionActions({ ...offline, ...changes }).find(item => item.action === 'retry')
  assert.equal(retry({}).disabled, true)
  assert.equal(retry({ canRetry: undefined }).disabled, true)
  assert.equal(retry({ canRetry: true }).disabled, false)
  assert.equal(retry({ canRetry: true, localMissing: true }).disabled, true)
  assert.equal(externalEditorSessionActions(offline).find(item => item.action === 'end').disabled, false)
  assert.match(externalEditorMessage({ ...offline, autoRetry: false }), /不会自动重试.*手动重试/)
})

test('LINK-05: authorization failures require intervention and conflicts keep their review gate', () => {
  for (const [code, reason] of [['EDITOR_PERMISSION_DENIED', /写入权限/], ['EDITOR_AUTH_FAILED', /鉴权凭据/]]) {
    const session = { state: 'error', syncState: 'error', dirty: true, autoRetry: false, error: { code, message: '请求被拒绝。' }, canRetry: true }
    assert.match(externalEditorStateLabel(session), /失败.*需处理/)
    assert.match(externalEditorMessage(session), reason)
    assert.match(externalEditorActionNotice('retry', session), /请求被拒绝.*不会自动重试.*手动重试/)
    assert.equal(externalEditorSessionActions(session).find(item => item.action === 'retry').disabled, false)
    assert.equal(externalEditorSessionActions({ ...session, canRetry: false }).find(item => item.action === 'retry').disabled, true)
  }
  const conflict = { state: 'conflict', syncState: 'conflict', dirty: true }
  assert.equal(externalEditorStateLabel(conflict), '冲突')
  assert.deepEqual(externalEditorSessionActions(conflict).map(item => item.action), ['review', 'end'])
})

test('LINK-05: ending unsynced managed edits preserves both copy and pending information without a cleanup action', () => {
  const ended = { state: 'ended', syncState: 'ended', dirty: true, cleanup: { removed: false, preserved: true } }
  assert.match(externalEditorStateLabel(ended), /已结束.*保留/)
  assert.equal(externalEditorActionKind('end', ended), '')
  for (const message of [externalEditorMessage(ended), externalEditorActionNotice('end', ended), externalEditorActionNotice('cleanup', ended)]) {
    assert.match(message, /本地副本和待上传信息已保留.*停止监看/)
    assert.doesNotMatch(message, /清理失败|已清理|已删除|自动重试/)
  }
  assert.deepEqual(externalEditorSessionActions(ended), [])
  const pending = { ...ended, recoveryPending: true }
  assert.deepEqual(externalEditorSessionActions(pending).map(item => item.label), ['重试清理'])
  assert.match(externalEditorMessage(pending), /保留.*远端.*待重试清理/)
})

test('LINK-06: fallback is opt-in, version-bound and only a non-atomic receipt proves it succeeded', () => {
  const session = { id: 'a', state: 'error', managed: true, local: { sha256: 'stable' }, canFallback: true }
  for (const changes of [{ canFallback: false }, { canFallback: undefined }, { local: null }]) {
    const blocked = { ...session, ...changes }
    assert.ok(!externalEditorSessionActions(blocked).some(item => item.action === 'fallback'))
    assert.equal(externalEditorConfirmation(blocked, 'fallback'), null)
  }
  assert.match(externalEditorMessage(session), /暂停自动回传.*风险.*非原子/)
  const choice = externalEditorConfirmation(session, 'fallback')
  assert.deepEqual(choice.body, { id: 'a', action: 'fallback', confirm: true, expectedSha: 'stable' })
  assert.match(choice.description, /备份.*非原子.*短暂不可用.*手动恢复.*硬链接.*ACL/)
  const success = { state: 'uploaded', syncState: 'uploaded', lastUpload: { nonAtomic: true } }
  assert.match(externalEditorStateLabel(success), /已同步.*非原子/)
  assert.equal(externalEditorActionKind('fallback', success), '')
  assert.match(externalEditorActionNotice('fallback', success), /已按确认完成非原子回传/)
  for (const result of [session, { state: 'uploaded' }, { ...success, syncState: 'queued' }]) {
    assert.equal(externalEditorActionKind('fallback', result), 'error')
    assert.match(externalEditorActionNotice('fallback', result), /未确认/)
  }
})

test('LINK-06: restore exports only the selected previous version and requires a fresh backup receipt', () => {
  const session = { id: 'a', state: 'uploaded', managed: true, previousVersion: { id: 'version', sha256: 'before', size: 0, generation: 3 }, backup: { id: 'old' } }
  assert.equal(externalEditorConfirmation({ ...session, previousVersion: null }, 'restoreBackup'), null)
  const choice = externalEditorConfirmation(session, 'restoreBackup')
  assert.deepEqual(choice.body, { id: 'a', action: 'restoreBackup', backupId: 'version' })
  assert.equal(choice.version.sha256, 'before')
  assert.match(choice.description, /另存为独立文件.*不会改动受管副本或远端/)
  assert.equal(externalEditorActionKind('restoreBackup', session, session), 'error')
  assert.match(externalEditorActionNotice('restoreBackup', session, session), /未确认/)
  const exported = { ...session, backup: { id: 'new', kind: 'remote', name: 'previous.txt', sha256: 'before' } }
  assert.equal(externalEditorActionKind('restoreBackup', { ...exported, backup: { ...exported.backup, sha256: 'changed' } }, session), 'error')
  assert.equal(externalEditorActionKind('restoreBackup', exported, session), '')
  assert.match(externalEditorActionNotice('restoreBackup', exported, session), /previous.txt.*未改动远端.*定位备份/)
  assert.ok(externalEditorSessionActions(exported).some(item => item.action === 'revealBackup'))
})

test('LINK-07: ending monitoring retains a managed copy; only explicit, hash-bound clear can remove it', () => {
  const session = { id: 'a', managed: true, state: 'uploaded', local: { sha256: 'saved' }, canClear: true, dirty: false }
  const ended = { ...session, state: 'ended', cleanup: { removed: false, preserved: true } }
  assert.match(externalEditorMessage(ended), /已停止监视.*未关闭.*受管本地副本已保留/)
  assert.match(externalEditorMessage({ ...ended, localMissing: true }), /本地副本缺失.*远端文件未删除/)
  assert.deepEqual(externalEditorSessionActions(ended).map(item => item.action), ['clear'])
  for (const changes of [{ canClear: false }, { managed: false }, { local: null }]) assert.equal(externalEditorConfirmation({ ...ended, ...changes }, 'clear'), null)
  const choice = externalEditorConfirmation(ended, 'clear')
  assert.deepEqual(choice.body, { id: 'a', action: 'clear', confirm: true, expectedSha: 'saved' })
  assert.match(choice.description, /可清理备份.*不会改动远端/)
  const dirty = { ...ended, dirty: true }
  assert.match(externalEditorStateLabel(dirty), /未同步修改已保留/)
  assert.match(externalEditorMessage(dirty), /未同步修改已保留.*重新打开/)
  assert.equal(externalEditorConfirmation(dirty, 'clear').body, null)
  const discard = externalEditorConfirmation(dirty, 'clear', true)
  assert.match(discard.description, /尚未同步.*永久丢弃.*不会改动远端/)
  assert.deepEqual(discard.body, { ...choice.body, discard: true })
  const failed = { ...dirty, cleanup: { removed: false, error: { message: '仍被占用' } } }
  assert.equal(externalEditorActionKind('clear', failed), 'error')
  assert.match(externalEditorActionNotice('clear', failed), /未确认清除.*仍被占用/)
  assert.match(externalEditorActionNotice('clear', { ...failed, cleanup: { removed: false, residual: '.pending-1' } }), /残留文件：.pending-1.*宿主电脑.*远端文件未改动/)
  assert.ok(!externalEditorSessionActions(failed).some(item => item.action === 'cleanup'))
  const cleared = { ...ended, canClear: false, cleanup: { removed: true } }
  assert.equal(externalEditorActionKind('clear', cleared), '')
  assert.match(externalEditorActionNotice('clear', cleared), /已清除.*远端文件未改动/)
  assert.deepEqual(externalEditorSessionActions(cleared), [])
})

test('LINK-03: editor feedback distinguishes missing copies, queued versions and shared sessions', () => {
  const missing = { state: 'uploaded', localMissing: true };
  assert.equal(externalEditorStateLabel(missing), '本地缺失');
  assert.match(externalEditorMessage(missing), /不会删除远端文件.*原位置/);
  assert.match(externalEditorMessage({ state: 'editing', debounceMs: 750 }), /750 毫秒/);
  const queued = { state: 'uploading', pendingSave: true };
  assert.match(externalEditorStateLabel(queued), /新版待回传/);
  assert.equal(externalEditorSessionActions(queued).find(item => item.action === 'end').disabled, true);
  assert.equal(externalEditorConflictActions({ ...missing, state: 'conflict', conflict: { token: 't', localSha: 'old', canOverwrite: true } }).find(item => item.action === 'overwrite').disabled, true);
  assert.match(externalEditorMessage({ state: 'ended', cleanup: { shared: true } }), /其他标签仍在使用/);
});

test('EXT-01 action notices report success only for server-confirmed terminal states', () => {
  const uploaded = { state: 'uploaded' };
  const successOverwrite = externalEditorActionNotice('overwrite', uploaded);
  assert.match(successOverwrite, /已按确认用本地副本覆盖远端原路径，并更新基线/);
  assert.equal(externalEditorActionKind('overwrite', uploaded), '');
  for (const state of ['error', 'conflict', 'editing', 'uploading', 'ended']) {
    const session = state === 'error' ? { state, error: { message: '回传失败（EDITOR_PERMISSION_DENIED）：写入被拒绝' } }
      : state === 'conflict' ? { state, conflict: { message: '远端在打开后已变化，未回传；本地副本保留。' } }
      : state === 'ended' ? { state, cleanup: { removed: false, error: { message: 'permission denied' } } } : { state };
    const notice = externalEditorActionNotice('overwrite', session);
    assert.ok(!notice.includes('已按确认用本地副本覆盖'), 'non-uploaded overwrite never claims success: ' + state);
    assert.match(notice, /未覆盖远端|覆盖失败|尚未确认成功|已结束编辑/, 'overwrite explains ' + state);
    assert.equal(externalEditorActionKind('overwrite', session), 'error');
    if (state !== 'editing') {
      assert.ok(!externalEditorActionNotice('reload', session).includes('已用远端当前内容重写'), 'non-editing reload never claims success: ' + state);
      assert.equal(externalEditorActionKind('reload', session), 'error');
    }
  }
  assert.match(externalEditorActionNotice('overwrite', { state: 'error', error: { message: '回传失败（EDITOR_PERMISSION_DENIED）：写入被拒绝' } }), /覆盖失败：.*回传失败（EDITOR_PERMISSION_DENIED）：写入被拒绝/);
  assert.match(externalEditorActionNotice('overwrite', { state: 'conflict', conflict: { message: '远端在打开后已变化，未回传；本地副本保留。' } }), /未覆盖远端：会话处于冲突状态。远端在打开后已变化/);
  assert.match(externalEditorActionNotice('overwrite', { state: 'conflict', conflict: { code: 'EDITOR_VERIFY_MISMATCH' } }), /覆盖结果尚未确认/);
  const editing = { state: 'editing' };
  assert.match(externalEditorActionNotice('reload', editing), /已用远端当前内容重写本地副本并更新基线.*外部编辑器中重新加载/);
  assert.equal(externalEditorActionKind('reload', editing), '');
  assert.match(externalEditorActionNotice('reload', uploaded), /重新载入尚未确认成功（当前状态：已回传）/);
  assert.match(externalEditorActionNotice('reload', { state: 'conflict' }), /重新载入未完成，会话仍处于冲突状态/);
})

test('EXT-01 retry, end and cleanup notices distinguish confirmed upload/cleanup from failures', () => {
  assert.match(externalEditorActionNotice('retry', { state: 'uploaded' }), /已重新回传并更新基线/);
  assert.equal(externalEditorActionKind('retry', { state: 'uploaded' }), '');
  const failed = { state: 'error', error: { message: 'SFTP 写入被拒绝（EACCES）' } };
  assert.match(externalEditorActionNotice('retry', failed), /重试仍未成功：SFTP 写入被拒绝（EACCES）/);
  assert.equal(externalEditorActionKind('retry', failed), 'error');
  assert.match(externalEditorActionNotice('retry', { state: 'conflict', conflict: { message: '远端再次变化' } }), /已转为冲突状态，未覆盖远端/);
  assert.equal(externalEditorActionKind('retry', { state: 'conflict' }), 'error');
  for (const state of ['editing', 'uploading']) {
    assert.ok(!externalEditorActionNotice('retry', { state }).includes('已重新回传并更新基线'), 'retry never reports success for ' + state);
    assert.equal(externalEditorActionKind('retry', { state }), 'error');
  }
  // Ended without recoveryPending has no retry action; a confirmed ended receipt from recovery cleanup stays ended.
  assert.ok(!externalEditorActionNotice('retry', { state: 'ended' }).includes('已重新回传并更新基线'));
  assert.equal(externalEditorActionKind('retry', { state: 'ended' }), '');
  assert.equal(externalEditorSessionActions({ state: 'ended' }).some(item => item.action === 'retry'), false);
  const removed = { state: 'ended', cleanup: { removed: true } };
  assert.equal(externalEditorActionNotice('cleanup', removed), '已清理临时副本。');
  assert.equal(externalEditorActionKind('cleanup', removed), '');
  assert.match(externalEditorActionNotice('end', removed), /已结束编辑并清理临时副本/);
  assert.equal(externalEditorActionKind('end', removed), '');
  const retained = { state: 'ended', cleanup: { removed: false, error: { message: 'EPERM：目录被占用' } } };
  assert.equal(externalEditorStateLabel(retained), '已结束（清理失败）');
  assert.match(externalEditorMessage(retained), /已结束编辑，但清理临时副本失败：EPERM：目录被占用/);
  assert.match(externalEditorActionNotice('cleanup', retained), /清理临时副本失败：EPERM：目录被占用（临时目录仍保留，可再次清理）/);
  assert.ok(!externalEditorActionNotice('cleanup', retained).includes('已清理临时副本'));
  assert.equal(externalEditorActionKind('cleanup', retained), 'error');
  assert.equal(externalEditorActionKind('end', retained), 'error');
  assert.match(externalEditorActionNotice('cleanup', { state: 'ended' }), /清理结果未确认（当前状态：已结束）/);
  assert.equal(externalEditorActionKind('cleanup', { state: 'ended' }), 'error');
  assert.match(externalEditorActionNotice('cleanup', { state: 'uploaded' }), /清理结果未确认（当前状态：已回传）/);
  assert.match(externalEditorActionNotice('end', { state: 'error', error: { message: '仍失败' } }), /结束编辑尚未确认成功（当前状态：失败）/);
  assert.equal(externalEditorActionKind('end', { state: 'error' }), 'error');
  assert.equal(externalEditorActionKind('cleanup', { state: 'error' }), 'error');
})

test('EXT-01 open failure toast never claims a temporary copy was not created', () => {
  const notice = externalEditorOpenFailure('启动编辑器失败（EACCES）：路径被拒绝');
  assert.equal(notice, '打开失败：启动编辑器失败（EACCES）：路径被拒绝');
  assert.ok(!notice.includes('未创建临时副本') && !notice.includes('远端内容未改变'));
  assert.equal(externalEditorOpenFailure(''), '打开失败：未知错误');
})

test('EXT-01 recoveryPending retry is cleanup-only and never reports a re-upload for uploaded or ended sessions', () => {
  const uploadedPending = { state: 'uploaded', recoveryPending: true, lastUpload: { mode: 'save' } };
  const uploadedClean = { ...uploadedPending, recoveryPending: false };
  assert.equal(externalEditorRetryOutcome(uploadedClean, uploadedPending), 'cleanup');
  assert.equal(externalEditorRetryOutcome(uploadedPending), 'pending-cleanup');
  const uploadedToast = externalEditorActionNotice('retry', uploadedClean, uploadedPending);
  assert.match(uploadedToast, /已清理上次回传留下的临时备份/);
  assert.match(uploadedToast, /未再次回传本地内容/);
  assert.ok(!uploadedToast.includes('已重新回传') && !uploadedToast.includes('并更新基线'));
  assert.equal(externalEditorActionKind('retry', uploadedClean), '');
  assert.equal(externalEditorActionKind('retry', uploadedPending), 'error');
  assert.match(externalEditorActionNotice('retry', uploadedPending, uploadedPending), /仍待重试.*不会再次回传本地内容/);

  const endedPending = { state: 'ended', recoveryPending: true, cleanup: { removed: false, error: { message: 'EPERM' } }, lastUpload: { mode: 'save' } };
  const endedClean = { ...endedPending, recoveryPending: false };
  assert.equal(externalEditorRetryOutcome(endedClean, endedPending), 'cleanup-ended');
  const endedToast = externalEditorActionNotice('retry', endedClean, endedPending);
  assert.match(endedToast, /清理.*远端临时备份并完成恢复事务/);
  assert.match(endedToast, /编辑保持已结束，未重启监视，也未再次回传本地内容/);
  assert.ok(!endedToast.includes('已重新回传'));
  assert.equal(externalEditorActionKind('retry', endedClean), '');
  assert.equal(externalEditorActionKind('retry', endedPending), 'error');
  assert.match(externalEditorActionNotice('retry', endedPending, endedPending), /编辑保持已结束.*不会再次回传本地内容或重启监视/);
  assert.equal(externalEditorRetryOutcome({ state: 'uploaded', lastUpload: { mode: 'recovery' } }), 'recovery');
  assert.match(externalEditorActionNotice('retry', { state: 'uploaded', lastUpload: { mode: 'recovery' } }), /已确认上次已提交的回传内容.*未再次回传本地内容/);
  assert.match(externalEditorActionNotice('retry', { state: 'uploaded' }), /已重新回传并更新基线/);

  assert.equal(externalEditorStateLabel(uploadedPending), '已回传（待清理）');
  assert.match(externalEditorMessage(uploadedPending), /临时备份清理待重试；不会再次回传本地内容/);
  assert.equal(externalEditorStateLabel(endedPending), '已结束（清理失败·远端待清理）');
  assert.match(externalEditorMessage(endedPending), /远端临时备份\/恢复事务仍待重试清理，不会重新启动监视或再次回传本地内容/);

  const uploadedActions = externalEditorSessionActions(uploadedPending);
  assert.equal(uploadedActions.find(item => item.action === 'retry').label, '重试清理');
  assert.match(uploadedActions.find(item => item.action === 'retry').title, /不会再次回传本地内容/);
  assert.equal(uploadedActions.some(item => item.action === 'cleanup'), false);
  assert.equal(externalEditorSessionActions(uploadedClean).some(item => item.action === 'retry'), false);
  const endedActions = externalEditorSessionActions(endedPending);
  assert.equal(endedActions.find(item => item.action === 'retry').label, '重试清理');
  assert.match(endedActions.find(item => item.action === 'retry').title, /编辑保持已结束，不会重启监视/);
  assert.ok(endedActions.some(item => item.action === 'cleanup'));
  assert.equal(endedActions.some(item => item.action === 'end'), false);
  const blocked = externalEditorSessionActions({ ...uploadedPending, disconnected: true, retryBlockedReason: '请先重新连接原标签' });
  assert.equal(blocked.find(item => item.action === 'retry').disabled, true);
  assert.match(blocked.find(item => item.action === 'retry').title, /请先重新连接原标签/);
  assert.equal(externalEditorSessionActions({ state: 'error', retryBlockedReason: '稍后再试' }).find(item => item.action === 'retry').label, '重试回传');
})
