import test from 'node:test'
import assert from 'node:assert/strict'
import { createRemoteEntry, renameRemoteEntry, snapshotDeleteTask, createDeleteScheduler, SFTP_DELETE_CONCURRENCY, handleRemoteApi } from '../src/host/api-remote.js'
import { createFileBrowserController } from '../src/client/file-browser.js'

const sftpFailure = (code, message = 'synthetic SFTP failure') => Object.assign(new Error(message), { code })
const flush = async (rounds = 6) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)) }
const terminal = new Set(['completed', 'failed', 'cancelled'])

class MemorySftp {
  constructor() { this.nodes = new Map([['/', { kind: 'dir' }]]); this.calls = []; this.handles = new Map(); this.nextHandle = 1; this.failures = new Map(); this.unlinkHook = null }
  add(path, kind = 'file') { this.nodes.set(path, { kind }) ; return this }
  addDir(path) { this.add(path, 'dir') ; return this }
  fail(method, path, code) { this.failures.set(method + ' ' + path, code) ; return this }
  call(method, path, args, cb) {
    this.calls.push([method, path, ...args])
    const failCode = this.failures.get(method + ' ' + path)
    if (failCode !== undefined) { cb(sftpFailure(failCode)) ; return }
    const node = path === null ? null : this.nodes.get(path)
    const fail = (code = 2) => cb(sftpFailure(code))
    if (method === 'lstat') { if (!node) return fail(); return cb(null, { mode: node.kind === 'dir' ? 0o040755 : node.kind === 'symlink' ? 0o120777 : 0o100644, size: 0 }) }
    if (method === 'mkdir') { if (node) return fail(4); this.nodes.set(path, { kind: 'dir' }); return cb(null) }
    if (method === 'open') { const flags = args[0]; if (node && flags.includes('x')) return fail(4); this.nodes.set(path, { kind: 'file' }); const handle = 'h' + this.nextHandle++; this.handles.set(handle, path); return cb(null, handle) }
    if (method === 'close') { if (!this.handles.has(path)) return fail(4); this.handles.delete(path); return cb(null) }
    if (method === 'rename') { const to = args[0]; if (!node) return fail(2); if (this.nodes.has(to)) return fail(4); const moves = [...this.nodes.keys()].filter(key => key === path || key.startsWith(path + '/')) ; for (const key of moves) { const value = this.nodes.get(key); this.nodes.delete(key); this.nodes.set(to + key.slice(path.length), value) } return cb(null) }
    if (method === 'readdir') { if (!node) return fail(2); if (node.kind !== 'dir') return fail(4); const prefix = path === '/' ? '/' : path + '/'; const children = new Set(); for (const key of this.nodes.keys()) if (key.startsWith(prefix) && key !== path) { const rest = key.slice(prefix.length); if (rest) children.add(rest.split('/')[0]) } return cb(null, [...children].map(filename => ({ filename }))) }
    if (method === 'unlink') { if (!node) return fail(2); if (node.kind === 'dir') return fail(4); this.nodes.delete(path); return cb(null) }
    if (method === 'rmdir') { if (!node) return fail(2); if (node.kind !== 'dir') return fail(4); const prefix = path === '/' ? '/' : path + '/'; if ([...this.nodes.keys()].some(key => key.startsWith(prefix) && key !== path)) return fail(4); this.nodes.delete(path); return cb(null) }
    throw new Error('unexpected SFTP method: ' + method)
  }
  channel(overrides = {}) {
    const channel = { end: () => { this.calls.push(['end']) } }
    for (const method of ['lstat', 'mkdir', 'open', 'close', 'rename', 'readdir', 'unlink', 'rmdir']) channel[method] = (...args) => { const cb = args.pop(); const path = args.shift(); if (overrides[method]) return overrides[method](path, args, cb, () => { cb = cb }) ; this.call(method, path, args, cb) }
    return channel
  }
  client(overrides = {}) { return { sftp: cb => cb(null, this.channel(overrides)) } }
}

function sftpClient(handler) {
  const state = { calls: [], opened: 0, ended: 0 }
  const client = { sftp(cb) { state.opened += 1; const sftp = { end() { state.ended += 1 } }; for (const [method, fn] of Object.entries(handler)) sftp[method] = (...args) => { const done = args.pop(); state.calls.push([method, ...args]); fn(...args, done) }; cb(null, sftp) } }
  return { state, client }
}

function connectionsFor(client, sessionId = 'S1') { return { getSessionClient: id => id === sessionId ? client : null } }
async function apiCall(method, route, { body, query = {}, connections } = {}) {
  const url = new URL('http://local' + route); for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const sent = []
  const handled = await handleRemoteApi({ method, route, url, req: {}, res: {}, connections, readJson: async () => body, send: (res, status, data) => { sent.push({ status, data }); return true } })
  assert.equal(handled, true, route + ' should be handled')
  return sent[0]
}
async function waitTask(connections, taskId, sessionId = 'S1') {
  for (let i = 0; i < 100; i++) { const res = await apiCall('GET', '/files/delete-status', { query: { sessionId, taskId }, connections }); if (terminal.has(res.data.task.status)) return res.data.task; await new Promise(resolve => setImmediate(resolve)) }
  throw new Error('delete task did not settle: ' + taskId)
}

test('04.3 FILE-06 create: file uses exclusive open, directory uses mkdir, duplicate never overwrites and SFTP errors map to honest codes', async () => {
  const files = new MemorySftp(); const result = await createRemoteEntry(files.client(), { dir: '/work', name: '新 文件.txt', kind: 'file' }); assert.equal(result, '/work/新 文件.txt')
  assert.deepEqual(files.calls.filter(call => call[0] === 'open'), [['open', '/work/新 文件.txt', 'wx', { mode: 0o644 }]]); assert.equal(files.nodes.get('/work/新 文件.txt').kind, 'file')
  const dirs = new MemorySftp(); assert.equal(await createRemoteEntry(dirs.client(), { dir: '/', name: '中文目录', kind: 'directory' }), '/中文目录'); assert.equal(dirs.nodes.get('/中文目录').kind, 'dir'); assert.deepEqual(dirs.calls.filter(call => call[0] === 'mkdir'), [['mkdir', '/中文目录', { mode: 0o755 }]])
  const existing = new MemorySftp().add('/work/同名.txt'); existing.calls = []; await assert.rejects(createRemoteEntry(existing.client(), { dir: '/work', name: '同名.txt', kind: 'file' }), error => error.status === 409 && error.code === 'FILE_EXISTS' && /未覆盖任何内容/.test(error.message)); assert.equal(existing.calls.filter(call => ['open', 'mkdir'].includes(call[0])).length, 0); assert.ok(existing.nodes.has('/work/同名.txt'))
  const raced = new MemorySftp(); const racedClient = raced.client({ open: (path, args, cb) => { raced.nodes.set(path, { kind: 'file' }); cb(sftpFailure(4)) } }); await assert.rejects(createRemoteEntry(racedClient, { dir: '/work', name: 'race.txt', kind: 'file' }), error => error.status === 409 && error.code === 'FILE_EXISTS'); assert.ok(raced.nodes.has('/work/race.txt'), 'a concurrently created path is recognized and never overwritten')
  const denied = new MemorySftp().fail('mkdir', '/protected/new', 3); await assert.rejects(createRemoteEntry(denied.client(), { dir: '/protected', name: 'new', kind: 'directory' }), error => error.status === 403 && error.code === 'SFTP_PERMISSION_DENIED' && /无权限/.test(error.message)); assert.ok(denied.calls.some(call => call[0] === 'end'), 'channel is closed on mapped failure')
  const offline = sftpClient({}); offline.client.sftp = cb => cb(sftpFailure(8, 'Connection closed')); await assert.rejects(createRemoteEntry(offline.client, { dir: '/work', name: 'x.txt', kind: 'file' }), error => error.status === 409 && error.code === 'NOT_CONNECTED')
})

test('04.3 FILE-06 rename: same-name is a no-op; missing source, existing destination and races never overwrite', async () => {
  const same = new MemorySftp(); assert.deepEqual(await renameRemoteEntry(same.client(), { dir: '/work', oldName: 'a', newName: 'a' }), { unchanged: true, from: '/work/a', to: '/work/a' }); assert.equal(same.calls.length, 0)
  const fs = new MemorySftp().add('/work/旧名.txt'); assert.deepEqual(await renameRemoteEntry(fs.client(), { dir: '/work', oldName: '旧名.txt', newName: '新名.txt' }), { unchanged: false, from: '/work/旧名.txt', to: '/work/新名.txt' }); assert.equal(fs.nodes.has('/work/旧名.txt'), false); assert.equal(fs.nodes.get('/work/新名.txt').kind, 'file')
  const missing = new MemorySftp(); await assert.rejects(renameRemoteEntry(missing.client(), { dir: '/work', oldName: '不存在', newName: 'b' }), error => error.status === 404 && error.code === 'SFTP_NOT_FOUND'); assert.equal(missing.calls.filter(call => call[0] === 'rename').length, 0)
  const duplicate = new MemorySftp().add('/work/a').add('/work/b'); await assert.rejects(renameRemoteEntry(duplicate.client(), { dir: '/work', oldName: 'a', newName: 'b' }), error => error.status === 409 && error.code === 'FILE_EXISTS' && /未覆盖任何内容/.test(error.message)); assert.ok(duplicate.nodes.has('/work/a') && duplicate.nodes.has('/work/b')); assert.equal(duplicate.calls.filter(call => call[0] === 'rename').length, 0)
  const race = new MemorySftp().add('/work/a'); const renameOverride = (path, args, cb) => { race.nodes.set(args[0], { kind: 'file' }); cb(sftpFailure(4)) }; await assert.rejects(renameRemoteEntry(race.client({ rename: renameOverride }), { dir: '/work', oldName: 'a', newName: 'b' }), error => error.status === 409 && error.code === 'FILE_EXISTS'); assert.ok(race.nodes.has('/work/a'), 'failed rename preserved source')
})

test('04.3 FILE-06 API validates names/paths/kinds and returns stable create/rename payloads', async () => {
  const fs = new MemorySftp(); const connections = connectionsFor(fs.client())
  const created = await apiCall('POST', '/files/create', { connections, body: { sessionId: 'S1', dir: '/work', name: '报告.txt', kind: 'file' } }); assert.deepEqual(created, { status: 200, data: { ok: true, dir: '/work', name: '报告.txt', kind: 'file', path: '/work/报告.txt' } })
  const renamed = await apiCall('POST', '/files/rename', { connections, body: { sessionId: 'S1', dir: '/work', oldName: '报告.txt', newName: '总结.txt' } }); assert.deepEqual(renamed.data, { ok: true, unchanged: false, dir: '/work', oldName: '报告.txt', newName: '总结.txt', from: '/work/报告.txt', to: '/work/总结.txt' })
  const badNames = ['', '   ', '.', '..', 'a/b', 'a\\b', 'bad\nname', 'bad\u0000name', 'x'.repeat(256), '你'.repeat(86), 12]
  for (const name of badNames) await assert.rejects(apiCall('POST', '/files/create', { connections, body: { sessionId: 'S1', dir: '/work', name, kind: 'file' } }), error => error.status === 400 && error.code === 'INVALID_NAME', 'reject name ' + JSON.stringify(name))
  for (const dir of ['work', '/..', '/work/../../x', '/bad\u0000dir', '/' + 'a'.repeat(4096)]) await assert.rejects(apiCall('POST', '/files/create', { connections, body: { sessionId: 'S1', dir, name: 'x', kind: 'file' } }), error => error.status === 400 && error.code === 'INVALID_PATH', 'reject dir ' + dir)
  await assert.rejects(apiCall('POST', '/files/create', { connections, body: { sessionId: 'S1', dir: '/work', name: 'x', kind: 'link' } }), error => error.status === 400 && error.code === 'INVALID_KIND')
  await assert.rejects(apiCall('POST', '/files/create', { connections: connectionsFor(null), body: { sessionId: 'S1', dir: '/work', name: 'x', kind: 'file' } }), error => error.status === 409 && error.code === 'NOT_CONNECTED')
  await assert.rejects(apiCall('POST', '/files/rename', { connections, body: { sessionId: 'S1', dir: '/work', oldName: 'missing', newName: 'x' } }), error => error.status === 404 && error.code === 'SFTP_NOT_FOUND')
  await assert.rejects(apiCall('POST', '/files/create', { connections, body: { sessionId: 'S1', dir: '/work/./q/..', name: '总结.txt', kind: 'file' } }), error => error.status === 409 && error.code === 'FILE_EXISTS')
})

test('04.3 FILE-08 scheduler bounds 16 in-flight operations, queues FIFO and rejects only not-yet-sent work on cancel', async () => {
  const pending = [] ; const task = { stats: { active: 0, maxActive: 0, operations: 0 } }
  const scheduler = createDeleteScheduler(task, SFTP_DELETE_CONCURRENCY); assert.equal(SFTP_DELETE_CONCURRENCY, 16)
  scheduler.setSftp({ unlink(path, cb) { pending.push({ path, cb }) } })
  const jobs = Array.from({ length: 24 }, (_, i) => scheduler.run('unlink', ['/f' + i]))
  assert.equal(pending.length, 16); assert.deepEqual([task.stats.active, task.stats.maxActive, task.stats.operations], [16, 16, 16]); assert.deepEqual(pending.slice(0, 3).map(item => item.path), ['/f0', '/f1', '/f2'])
  pending.shift().cb(null); await jobs[0]; await flush()
  assert.equal(pending.length, 16); assert.equal(pending.at(-1).path, '/f16'); assert.deepEqual([task.stats.active, task.stats.maxActive, task.stats.operations], [16, 16, 17])
  scheduler.cancel(); const queued = await Promise.allSettled(jobs.slice(17)); assert.ok(queued.every(item => item.status === 'rejected')); assert.equal(pending.length, 16, 'cancel adds no SFTP operation')
  for (const item of pending) item.cb(null); const sent = await Promise.allSettled(jobs.slice(1, 17)); assert.ok(sent.every(item => item.status === 'fulfilled'), 'in-flight operations finish normally'); assert.equal(task.stats.active, 0); assert.equal(task.stats.operations, 17)
  scheduler.close(); await assert.rejects(scheduler.run('unlink', ['/late'])); assert.equal(pending.length, 16)
})

test('04.3 FILE-08 API recursively deletes ordinary trees, unlinks symlinks without following them and publishes progress snapshots', async () => {
  const fs = new MemorySftp().addDir('/work').addDir('/work/tree').add('/work/tree/leaf.txt').addDir('/work/tree/nested').add('/work/tree/nested/deep.txt').addDir('/work/tree/nested/empty').add('/work/tree/link-out', 'symlink').addDir('/work/tree-link-target').add('/work/tree-link-target/keep.txt').add('/work/solo.txt')
  const connections = connectionsFor(fs.client()); const posted = await apiCall('POST', '/files/delete', { connections, body: { sessionId: 'S1', dir: '/normalized/../work', names: ['tree', 'solo.txt', 'tree'] } })
  assert.equal(posted.data.ok, true); assert.deepEqual(posted.data.task.names, ['tree', 'solo.txt']); assert.equal(posted.data.task.dir, '/work')
  const result = await waitTask(connections, posted.data.task.id); assert.equal(result.status, 'completed'); assert.equal(result.failedCount, 0); assert.deepEqual(result.remaining, [])
  const expected = ['/work/tree/leaf.txt', '/work/tree/nested/deep.txt', '/work/tree/nested/empty', '/work/tree/nested', '/work/tree/link-out', '/work/tree', '/work/solo.txt']; assert.equal(result.deletedCount, expected.length); assert.deepEqual([...result.deleted].sort(), [...expected].sort()); assert.ok(result.stats.maxActive <= 16 && result.stats.active === 0 && result.stats.operations > 0)
  for (const path of ['/work/tree', '/work/solo.txt']) assert.equal(fs.nodes.has(path), false)
  assert.ok(fs.nodes.has('/work/tree-link-target/keep.txt'), 'symlink target survived'); assert.equal(fs.calls.some(call => call[0] === 'unlink' && call[1] === '/work/tree-link-target/keep.txt'), false)
  const normalized = await apiCall('POST', '/files/delete', { connections, body: { sessionId: 'S1', dir: '/work', names: ['missing.txt'] } }); const partial = await waitTask(connections, normalized.data.task.id); assert.equal(partial.status, 'failed'); assert.deepEqual(partial.remaining, ['/work/missing.txt']); assert.equal(partial.failed[0].code, 'SFTP_NOT_FOUND')
})

test('04.3 FILE-08 partial failures remain visible, retained directories are not reported deleted and task ownership is enforced', async () => {
  const fs = new MemorySftp().addDir('/work').add('/work/good.txt').add('/work/locked.txt').addDir('/work/dir').add('/work/dir/good-child.txt').add('/work/dir/locked-child.txt').fail('unlink', '/work/locked.txt', 3).fail('unlink', '/work/dir/locked-child.txt', 3)
  const connections = connectionsFor(fs.client()); const posted = await apiCall('POST', '/files/delete', { connections, body: { sessionId: 'S1', dir: '/work', names: ['good.txt', 'locked.txt', 'dir'] } }); const id = posted.data.task.id; const result = await waitTask(connections, id)
  assert.equal(result.status, 'failed'); assert.equal(result.cancelRequested, false); assert.deepEqual(result.deleted.sort(), ['/work/dir/good-child.txt', '/work/good.txt']); assert.deepEqual(result.remaining, ['/work/locked.txt', '/work/dir']); assert.equal(result.failedCount, 3)
  const paths = result.failed.map(item => item.path).sort(); assert.deepEqual(paths, ['/work/dir', '/work/dir/locked-child.txt', '/work/locked.txt']); const failedByPath = new Map(result.failed.map(item => [item.path, item])); assert.equal(failedByPath.get('/work/locked.txt').code, 'SFTP_PERMISSION_DENIED'); assert.equal(failedByPath.get('/work/dir/locked-child.txt').code, 'SFTP_PERMISSION_DENIED'); assert.equal(failedByPath.get('/work/dir').code, 'SFTP_FILE_OPERATION_FAILED'); assert.match(failedByPath.get('/work/dir').message, /未删除/); assert.equal(result.remaining.includes('/work/dir/good-child.txt'), false, 'only top-level targets are listed as remaining'); assert.ok(fs.nodes.has('/work/locked.txt') && fs.nodes.has('/work/dir/locked-child.txt') && fs.nodes.has('/work/dir'), 'failed items and non-empty parent persist')
  await assert.rejects(apiCall('GET', '/files/delete-status', { connections, query: { sessionId: 'other', taskId: id } }), error => error.status === 404 && error.code === 'DELETE_TASK_NOT_FOUND')
  await assert.rejects(apiCall('POST', '/files/delete-cancel', { connections, body: { sessionId: 'other', taskId: id } }), error => error.status === 404 && error.code === 'DELETE_TASK_NOT_FOUND')
  const repeated = await apiCall('POST', '/files/delete-cancel', { connections, body: { sessionId: 'S1', taskId: id } }); assert.equal(repeated.data.task.status, 'failed', 'terminal task is unchanged by late cancel')
  await assert.rejects(apiCall('POST', '/files/delete', { connections, body: { sessionId: 'S1', dir: '/work', names: [] } }), error => error.status === 400 && error.code === 'INVALID_NAMES')
  await assert.rejects(apiCall('POST', '/files/delete', { connections, body: { sessionId: 'S1', dir: '/work', names: ['../escape'] } }), error => error.status === 400 && error.code === 'INVALID_NAME')
})

test('04.3 FILE-08 cancel leaves already-sent SFTP work to finish, stops later requests and reports cancelled without rollback', async () => {
  const fs = new MemorySftp().addDir('/work').add('/work/slow.txt'); let release; let startedResolve; const started = new Promise(resolve => { startedResolve = resolve })
  fs.unlinkHook = (path, proceed) => { startedResolve(path); release = proceed }
  const clientOverrides = { unlink: (path, args, cb, proceed) => { const hook = fs.unlinkHook; if (hook) { fs.unlinkHook = null; const finish = () => fs.call('unlink', path, args, cb); return hook(path, finish) } return fs.call('unlink', path, args, cb) } }
  const client = fs.client(clientOverrides); const connections = connectionsFor(client); const posted = await apiCall('POST', '/files/delete', { connections, body: { sessionId: 'S1', dir: '/work', names: ['slow.txt'] } }); const id = posted.data.task.id
  assert.equal(await started, '/work/slow.txt'); const before = await apiCall('GET', '/files/delete-status', { connections, query: { sessionId: 'S1', taskId: id } }); assert.equal(before.data.task.status, 'running'); assert.equal(before.data.task.deletedCount, 0)
  const cancel = await apiCall('POST', '/files/delete-cancel', { connections, body: { sessionId: 'S1', taskId: id } }); assert.equal(cancel.data.task.cancelRequested, true); assert.equal(cancel.data.task.status, 'running'); assert.ok(fs.nodes.has('/work/slow.txt'), 'in-flight unlink is not pretended complete or rolled back before its callback')
  release(); const result = await waitTask(connections, id); assert.equal(result.status, 'cancelled'); assert.equal(result.cancelRequested, true); assert.deepEqual(result.deleted, ['/work/slow.txt']); assert.deepEqual(result.remaining, []); assert.equal(result.failedCount, 0); assert.equal(result.deletedCount, 1); assert.equal(fs.nodes.has('/work/slow.txt'), false); assert.equal(fs.calls.filter(call => call[0] === 'unlink').length, 1)
})

async function controllerWith(fs, startPath = '/work') {
  const requests = [] ; const api = async route => { requests.push(route); const url = new URL('http://local' + route) ; const path = url.searchParams.get('path') || startPath ; const prefix = path === '/' ? '/' : path + '/' ; const names = new Set() ; for (const key of fs.nodes.keys()) if (key.startsWith(prefix) && key !== path) { const rest = key.slice(prefix.length); if (rest) names.add(rest.split('/')[0]) } ; const entries = [...names].map(name => ({ name, type: fs.nodes.get(prefix + name).kind === 'dir' ? 'directory' : 'file', size: 1 })) ; return { ok: true, path, entries } }
  const controller = createFileBrowserController({ api, sessionId: 'controller-04-3' }); await controller.ensureLoaded(); return { controller, requests }
}

test('04.3 controller afterCreate refreshes only the loaded tree parent without replacing the current directory', async () => {
  const fs = new MemorySftp().addDir('/work').addDir('/work/A').add('/work/A/existing.txt').add('/work/current.txt'); const { controller, requests } = await controllerWith(fs)
  controller.toggleTree('/work/A'); await flush(); assert.ok(controller.getSnapshot().treeItems.some(item => item.path === '/work/A')); assert.equal(controller.getSnapshot().path, '/work'); assert.equal(controller.getSnapshot().treeItems.some(item => item.path === '/work/A/existing.txt'), false, 'tree lists directories only')
  fs.add('/work/A/new-dir', 'dir'); const count = requests.length; assert.equal(await controller.afterCreate({ dir: '/work/A', name: 'new-dir' }), true); assert.equal(requests.length, count + 1); assert.ok(requests.at(-1).includes('/files/list') && requests.at(-1).endsWith('path=%2Fwork%2FA')); const snap = controller.getSnapshot(); assert.equal(snap.path, '/work'); assert.deepEqual(snap.visibleEntries.map(item => item.name), ['A', 'current.txt']); assert.ok(snap.treeItems.some(item => item.path === '/work/A/new-dir')); controller.dispose()
})

test('04.3 controller afterRename rewrites loaded/expanded paths and follows a renamed current descendant', async () => {
  const fs = new MemorySftp().addDir('/work').addDir('/work/A').addDir('/work/A/deep').add('/work/A/deep/doc.txt').add('/work/A/top.txt'); const { controller } = await controllerWith(fs)
  controller.toggleTree('/work/A'); await flush(); controller.toggleTree('/work/A/deep'); await flush(); await controller.navigate('/work/A/deep'); controller.selectNames(['doc.txt'], 'doc.txt'); controller.openSearch(); controller.setSearchText('doc'); controller.submitSearch(); assert.ok(controller.getSnapshot().treeItems.some(item => item.path === '/work/A/deep')); assert.equal(controller.getSnapshot().treeItems.some(item => item.path === '/work/B'), false)
  fs.nodes.delete('/work/A'); fs.nodes.set('/work/B', { kind: 'dir' }); for (const [key, value] of [...fs.nodes]) if (key.startsWith('/work/A/')) { fs.nodes.delete(key); fs.nodes.set('/work/B/' + key.slice('/work/A/'.length), value) }
  assert.equal(await controller.afterRename({ dir: '/work', oldName: 'A', newName: 'B' }), true); const snap = controller.getSnapshot(); assert.equal(snap.status, 'ready'); assert.equal(snap.path, '/work/B/deep'); assert.equal(snap.filter, 'doc'); assert.deepEqual(snap.selectedNames, ['doc.txt']); assert.equal(snap.activeName, 'doc.txt'); assert.ok(snap.treeItems.some(item => item.path === '/work/B')); assert.ok(snap.treeItems.some(item => item.path === '/work/B/deep')); assert.equal(snap.treeItems.some(item => item.path === '/work/A/deep/doc.txt'), false); assert.equal(snap.treeItems.some(item => item.path.startsWith('/work/A')), false); controller.dispose()
})

test('04.3 controller afterDelete exits a deleted subtree and prunes deleted tree nodes while partial failures remain listed', async () => {
  const fs = new MemorySftp().addDir('/work').addDir('/work/tree').addDir('/work/tree/deep').add('/work/tree/deep/file.txt').add('/work/keep.txt'); const { controller } = await controllerWith(fs)
  controller.toggleTree('/work/tree'); await flush(); await controller.navigate('/work/tree/deep'); controller.selectNames(['file.txt'], 'file.txt'); for (const path of ['/work/tree/deep/file.txt', '/work/tree/deep', '/work/tree']) fs.nodes.delete(path); assert.equal(await controller.afterDelete({ result: { deleted: ['/work/tree/deep/file.txt', '/work/tree/deep', '/work/tree'] } }), true); let snap = controller.getSnapshot(); assert.equal(snap.status, 'ready'); assert.equal(snap.path, '/work'); assert.deepEqual(snap.visibleEntries.map(item => item.name), ['keep.txt']); assert.equal(snap.treeItems.some(item => item.path.startsWith('/work/tree')), false)
  fs.addDir('/work/tree'); await controller.refresh(); controller.selectNames(['tree'], 'tree'); assert.equal(await controller.afterDelete({ result: { deleted: [], failed: [{ path: '/work/tree/deep/file.txt' }] } }), true); snap = controller.getSnapshot(); assert.equal(snap.path, '/work'); assert.deepEqual(snap.visibleEntries.map(item => item.name), ['tree', 'keep.txt']); assert.deepEqual(snap.selectedNames, ['tree']); controller.dispose()
})
