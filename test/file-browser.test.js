import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveRemotePath, breadcrumbSegments, compactBreadcrumbs, createFileBrowserController, getFileBrowserController, invalidateFileBrowser, fileBrowserErrorMessage } from '../src/client/file-browser.js'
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

test('FILE-01 registry invalidates by session and rejects late results after disconnect', async () => {
  const pending = deferred(); const api = () => pending.promise; const c = getFileBrowserController(api, 'registry-session'); assert.equal(getFileBrowserController(api, 'registry-session'), c)
  const loading = c.ensureLoaded(); invalidateFileBrowser('registry-session', 'SSH 连接已断开，旧目录结果已清除。'); pending.resolve({ ok: true, path: '/old', entries: [entry('old.txt')] }); await loading; assert.equal(c.getSnapshot().data, null); assert.equal(c.getSnapshot().error.code, 'NOT_CONNECTED'); assert.match(c.getSnapshot().error.message, /旧目录结果已清除/)
  const fresh = getFileBrowserController(api, 'registry-session'); assert.notEqual(fresh, c); fresh.dispose()
})

function fakeRemote() {
  const state = { paths: [], ended: 0 }
  const client = { sftp(callback) { callback(null, {
    realpath(path, cb) { state.paths.push(['realpath', path]); cb(null, state.realpath ? state.realpath(path) : path) },
    readdir(path, cb) { state.paths.push(['readdir', path]); if (state.readdirError) cb(state.readdirError); else cb(null, state.entries || []) },
    readlink(path, cb) { state.paths.push(['readlink', path]); cb(null, '/target/链接目标') },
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
  const result = await list(connections, '链接 目录'); assert.equal(result.status, 200); assert.equal(result.data.path, '/srv/共享 目录'); assert.equal(result.data.parent, '/srv'); assert.deepEqual(result.data.entries.map(item => item.name), ['中文 目录', '链接', 'zeta.txt'])
  assert.deepEqual(state.paths, [['realpath', '链接 目录'], ['readdir', '/srv/共享 目录'], ['readlink', '/srv/共享 目录/链接']]); assert.equal(result.data.entries[1].linkTarget, '/target/链接目标'); assert.equal(result.data.entries[2].permissions, '644'); assert.equal(result.data.entries[2].size, 12); assert.equal(state.ended, 1)
  const home = await list(connections); assert.equal(home.data.path, '/home/tester'); assert.deepEqual(state.paths.slice(-3), [['realpath', '.'], ['readdir', '/home/tester'], ['readlink', '/home/tester/链接']]); assert.equal(state.ended, 2)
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
