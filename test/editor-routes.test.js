import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { openShellDockStore } from '../src/host/storage.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { handleRemoteApi } from '../src/host/api-remote.js'
import { createExternalEditorService } from '../src/host/external-editor.js'

/** Minimal remote SFTP fixture: lstat/readFile plus the kernel's open/write/rename/unlink calls. */
class RouteSftp {
  constructor() { this.nodes = new Map([['/', { kind: 'directory' }]]); this.handles = new Map(); this.next = 1; this.calls = []; this.user = { uid: 1000, gid: 1000 } }
  ensureParents(target) { const parts = target.split('/').filter(Boolean); let at = ''; for (let i = 0; i < parts.length - 1; i += 1) { at += '/' + parts[i]; if (!this.nodes.has(at)) this.nodes.set(at, { kind: 'directory' }) } }
  dir(target) { this.ensureParents(target); this.nodes.set(target, { kind: 'directory' }); return this }
  put(target, value, meta = {}) { this.ensureParents(target); this.nodes.set(target, { kind: 'file', bytes: Buffer.from(value), mode: meta.mode ?? 0o100644, uid: meta.uid ?? this.user.uid, gid: meta.gid ?? this.user.gid }); return this }
  link(target) { this.nodes.set(target, { kind: 'symlink' }); return this }
  value(target) { return this.nodes.get(target)?.bytes }
  attrs(node) { return { mode: node.mode ?? (node.kind === 'directory' ? 0o040755 : node.kind === 'symlink' ? 0o120777 : 0o100644), size: node.bytes?.length || 0, ...(node.uid !== undefined ? { uid: node.uid } : {}), ...(node.gid !== undefined ? { gid: node.gid } : {}) } }
  channel() {
    const channel = new EventEmitter(); const self = this
    const call = (method, args, cb) => {
      self.calls.push([method, ...args]); const target = args[0]; const node = typeof target === 'string' ? self.nodes.get(target) : null
      const missing = () => Object.assign(new Error('No such file: ' + method + ' ' + String(target)), { code: 2 })
      queueMicrotask(() => {
        if (method === 'lstat') return node ? cb(null, self.attrs(node)) : cb(missing())
        if (method === 'readFile') { if (!node || node.kind !== 'file') return cb(missing()); return cb(null, Buffer.from(node.bytes)) }
        if (method === 'open') {
          if (!String(args[1]).includes('w') && !String(args[1]).includes('x')) { if (!node) return cb(missing()); if (node.kind !== 'file') return cb(Object.assign(new Error('Not a regular file: ' + target), { code: 4 })); const handle = 'r' + self.next++; self.handles.set(handle, { path: target, mode: 'r' }); return cb(null, handle) }
          self.ensureParents(target); self.nodes.set(target, { kind: 'file', bytes: Buffer.alloc(0), mode: 0o100000 | (args[2]?.mode ?? 0o600), uid: self.user.uid, gid: self.user.gid }); const handle = 'w' + self.next++; self.handles.set(handle, { path: target, mode: 'w' }); return cb(null, handle)
        }
        if (method === 'write') {
          const [handle, buffer, offset, length, position] = args; const entry = self.handles.get(handle); if (!entry) return cb(Object.assign(new Error('Bad handle'), { code: 4 }))
          const item = self.nodes.get(entry.path); const end = position + length; if (item.bytes.length < end) { const grown = Buffer.alloc(end); item.bytes.copy(grown); item.bytes = grown }
          buffer.copy(item.bytes, position, offset, offset + length); return cb(null, length)
        }
        if (method === 'fstat') { const entry = self.handles.get(args[0]); const item = entry && self.nodes.get(entry.path); return item ? cb(null, self.attrs(item)) : cb(missing()) }
        if (method === 'read') {
          const [handle, buffer, , length, position] = args; const entry = self.handles.get(handle); const item = entry && self.nodes.get(entry.path)
          if (!item || item.kind !== 'file') return cb(missing())
          const take = Math.max(0, Math.min(length, item.bytes.length - position)); if (take) item.bytes.copy(buffer, 0, position, position + take); return cb(null, take)
        }
        if (method === 'close') { self.handles.delete(args[0]); return cb(null) }
        if (method === 'rename' || method === 'ext_openssh_rename') { if (!node) return cb(missing()); if (method === 'rename' && self.nodes.has(args[1])) return cb(Object.assign(new Error('Target exists'), { code: 4 })); self.nodes.set(args[1], node); self.nodes.delete(target); return cb(null) }
        if (method === 'unlink') { if (!node) return cb(missing()); self.nodes.delete(target); return cb(null) }
        if (method === 'setstat') {
          if (!node) return cb(missing())
          const update = args[1] || {}
          if (update.mode !== undefined) node.mode = (node.mode & ~0o7777) | (update.mode & 0o7777)
          if (update.uid !== undefined) node.uid = update.uid
          if (update.gid !== undefined) node.gid = update.gid
          return cb(null)
        }
        cb(new Error('Unexpected SFTP method ' + method))
      })
    }
    for (const method of ['lstat', 'readFile', 'open', 'fstat', 'read', 'write', 'close', 'rename', 'ext_openssh_rename', 'unlink', 'setstat']) channel[method] = (...args) => { const cb = args.pop(); call(method, args, cb) }
    channel.end = () => channel.emit('close'); channel.destroy = () => channel.emit('close')
    return channel
  }
}

function createConnections(sftp) {
  const sessions = new Map()
  const hostIds = new Map()
  const client = () => ({ destroyed: false, sftp: callback => queueMicrotask(() => callback(null, sftp.channel())) })
  return {
    setHostId(sessionId, hostId) { hostIds.set(sessionId, hostId); return this },
    getSessionHostId(sessionId) { return hostIds.get(sessionId) || null },
    connect(sessionId, transferKey = null) { sessions.set(sessionId, { transferKey, client: client() }); return this },
    disconnect(sessionId) { sessions.delete(sessionId); return this },
    getSessionClient(sessionId) { return sessions.get(sessionId)?.client || null },
    getTransferOwner(sessionId) { return sessions.get(sessionId)?.transferKey || null },
    getTransferConnection(ownerKey) { if (!ownerKey) return null; const match = [...sessions.entries()].filter(([, value]) => value.transferKey === ownerKey).at(-1); return match ? { sessionId: match[0], client: match[1].client } : null },
    dispose() {},
  }
}

async function setup(t, { sftp = new RouteSftp().dir('/remote').put('/remote/note.txt', 'route original\n'), managed = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-editor-routes-'))
  const store = openShellDockStore({ dataDir: dir })
  const connections = createConnections(sftp).connect('S1', 'tab-1')
  const editorTemp = path.join(dir, 'editor-private-temp')
  fs.mkdirSync(editorTemp)
  const editor = createExternalEditorService({
    connections, getSettings: () => store.settingsSnapshot().values, tempDir: editorTemp,
    exposeLocalPaths: true, secureDirectory: async () => ({ secured: true }), logger: { warn() {} },
  })
  const handler = managed
    ? createApiHandler({ store, connections, workspaceRoot: path.join(dir, 'managed-workspace'), logger: { warn() {} } })
    : createApiHandler({ store, connections, editor, logger: { warn() {} } })
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    handler.dispose()
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    store.close()
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })
  })
  return { store, sftp, connections, dir, base: 'http://127.0.0.1:' + server.address().port + SHELLDOCK_API_PREFIX }
}

async function call(base, method, route, body) {
  const headers = body === undefined ? {} : { 'Content-Type': 'application/json' }
  const response = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: response.status, data, text }
}

const until = async (check, label, limit = 4000) => { const deadline = Date.now() + limit; let last; while (Date.now() < deadline) { try { last = await check(); if (last) return last } catch { /* retry */ } await new Promise(resolve => setTimeout(resolve, 12)) } throw new Error('Timed out: ' + label + '; last=' + (last && last.stack ? last.stack : last)) }

test('04.7 AC6 routes: editor settings save and reject invalid values, and the next open reads them', async t => {
  const sftp = new RouteSftp().dir('/remote').put('/remote/note.txt', 'route original\n')
  const { base, store, sftp: fixture } = await setup(t, { sftp })
  assert.equal(store.settingsSnapshot().values['editor.program'], '')
  assert.equal(store.settingsSnapshot().values['editor.arguments'], '{file}')

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-route-helper-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }))
  const helper = path.join(root, 'noop-editor.cjs')
  await fsp.writeFile(helper, 'process.exit(0)\n')

  const saved = await call(base, 'POST', '/settings', { baseRevision: store.settingsSnapshot().revision, values: { 'editor.program': process.execPath, 'editor.arguments': helper + ' {file}' } })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.settings.values['editor.program'], process.execPath)
  assert.equal(saved.data.settings.values['editor.arguments'], helper + ' {file}')

  const tooLong = await call(base, 'POST', '/settings', { baseRevision: saved.data.settings.revision, values: { 'editor.program': 'x'.repeat(1025) } })
  assert.equal(tooLong.status, 400)
  assert.equal(tooLong.data.error.code, 'INVALID_VALUE')
  const withNul = await call(base, 'POST', '/settings', { baseRevision: saved.data.settings.revision, values: { 'editor.arguments': 'a\u0000b' } })
  assert.equal(withNul.status, 400)
  assert.equal(withNul.data.error.code, 'INVALID_VALUE')
  assert.equal(store.settingsSnapshot().values['editor.program'], process.execPath, 'a rejected value leaves the saved setting untouched')

  const opened = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(opened.status, 200)
  assert.equal(opened.data.ok, true)
  assert.equal(opened.data.reused, false)
  assert.equal(opened.data.session.editor.command, process.execPath, 'the saved editor.program is what the next open actually launches')
  assert.equal(opened.data.session.editor.arguments, 2, 'helper + {file} expands to the helper path plus the copy path')
  assert.equal(opened.data.session.state, 'editing')
  assert.equal(fixture.value('/remote/note.txt').toString('utf8'), 'route original\n')
  const ended = await call(base, 'POST', '/editor/action', { id: opened.data.session.id, action: 'end' })
  assert.equal(ended.status, 200)
  assert.equal(ended.data.session.state, 'ended')
  assert.equal(ended.data.session.cleanup.removed, true)
  assert.equal(fs.existsSync(opened.data.session.directory), false)
})

test('04.7 routes: open/list/action validate payloads with named codes and scope sessions to their connection owner', async t => {
  const sftp = new RouteSftp().dir('/remote').put('/remote/note.txt', 'v1\n').put('/remote/other.txt', 'other\n').link('/remote/link.txt')
  const { base, connections, store, sftp: fixture } = await setup(t, { sftp })
  connections.connect('S9', 'tab-9')
  const noop = path.join(os.tmpdir(), 'shelldock-editor-routes-noop.cjs')
  await fsp.writeFile(noop, 'process.exit(0)\n')
  t.after(() => fsp.rm(noop, { force: true }))
  const saved = await call(base, 'POST', '/settings', { baseRevision: store.settingsSnapshot().revision, values: { 'editor.program': process.execPath, 'editor.arguments': noop + ' {file}' } })
  assert.equal(saved.status, 200)

  assert.equal((await call(base, 'POST', '/editor/open', { path: '/remote/note.txt' })).data.error.code, 'INVALID_SESSION')
  assert.equal((await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: 'notes.txt' })).data.error.code, 'INVALID_PATH')
  assert.equal((await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/' })).data.error.code, 'INVALID_PATH')
  const folder = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote' })
  assert.equal(folder.status, 400)
  assert.equal(folder.data.error.code, 'EDITOR_TARGET_DIRECTORY')
  const link = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/link.txt' })
  assert.equal(link.status, 400)
  assert.equal(link.data.error.code, 'EDITOR_TARGET_SYMLINK')
  const offline = await call(base, 'POST', '/editor/open', { sessionId: 'S-unknown', path: '/remote/note.txt' })
  assert.equal(offline.status, 409)
  assert.equal(offline.data.error.code, 'NOT_CONNECTED')
  assert.equal((await call(base, 'GET', '/editor/list')).data.error.code, 'INVALID_SESSION')

  const opened = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(opened.status, 200)
  const reused = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(reused.data.reused, true)
  assert.equal(reused.data.session.id, opened.data.session.id)
  const other = await call(base, 'POST', '/editor/open', { sessionId: 'S9', path: '/remote/other.txt' })
  assert.equal(other.status, 200)

  const ownList = await call(base, 'GET', '/editor/list?sessionId=S1')
  assert.equal(ownList.status, 200)
  assert.deepEqual(ownList.data.sessions.map(item => item.id), [opened.data.session.id], 'list is filtered to the requesting connection owner')
  const otherList = await call(base, 'GET', '/editor/list?sessionId=S9')
  assert.deepEqual(otherList.data.sessions.map(item => item.id), [other.data.session.id])

  assert.equal((await call(base, 'POST', '/editor/action', { action: 'end' })).data.error.code, 'INVALID_EDITOR_SESSION_ID')
  assert.equal((await call(base, 'POST', '/editor/action', { id: opened.data.session.id, action: 'explode' })).data.error.code, 'INVALID_EDITOR_ACTION')
  const unknown = await call(base, 'POST', '/editor/action', { id: 'editor-missing', action: 'end' })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.data.error.code, 'EDITOR_SESSION_NOT_FOUND')
  const premature = await call(base, 'POST', '/editor/action', { id: opened.data.session.id, action: 'cleanup' })
  assert.equal(premature.status, 409)
  assert.equal(premature.data.error.code, 'EDITOR_NOT_ENDED')
  assert.equal(fs.existsSync(opened.data.session.directory), true, 'a rejected cleanup leaves the copy alone')

  // Conflict decision confirmation is enforced at the route, not only in the page.
  connections.disconnect('S1')
  fixture.put('/remote/note.txt', 'changed elsewhere\n')
  const ended = await call(base, 'POST', '/editor/action', { id: opened.data.session.id, action: 'end' })
  assert.equal(ended.status, 200)
  assert.equal(ended.data.session.cleanup.removed, true)
  const cleanupAgain = await call(base, 'POST', '/editor/action', { id: opened.data.session.id, action: 'cleanup' })
  assert.equal(cleanupAgain.status, 200)
  assert.equal(cleanupAgain.data.session.cleanup.removed, true, 'cleanup is idempotent for an already removed copy')
})

test('04.7 routes: conflict and failure decisions stay explicit over HTTP and unavailable editor routes answer 503/405', async t => {
  const sftp = new RouteSftp().dir('/remote').put('/remote/note.txt', 'v1\n')
  const { base, store, sftp: fixture } = await setup(t, { sftp })
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-route-conflict-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }))
  const helper = path.join(root, 'noop-editor.cjs')
  await fsp.writeFile(helper, 'process.exit(0)\n')
  await call(base, 'POST', '/settings', { baseRevision: store.settingsSnapshot().revision, values: { 'editor.program': process.execPath, 'editor.arguments': helper + ' {file}' } })
  const opened = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(opened.status, 200)
  const { id, localPath } = opened.data.session

  // Save locally while the remote changes: the automatic write-back must land in conflict.
  fixture.put('/remote/note.txt', 'someone else\n')
  await fsp.writeFile(localPath, 'local edit\n')
  const conflicted = await until(async () => {
    const listed = await call(base, 'GET', '/editor/list?sessionId=S1')
    const item = listed.data.sessions.find(entry => entry.id === id)
    return item && item.state === 'conflict' ? item : null
  }, 'conflict state is visible over the list route')
  assert.equal(conflicted.conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.equal(fixture.value('/remote/note.txt').toString('utf8'), 'someone else\n')

  const unconfirmed = await call(base, 'POST', '/editor/action', { id, action: 'overwrite' })
  assert.equal(unconfirmed.status, 409)
  assert.equal(unconfirmed.data.error.code, 'EDITOR_CONFIRMATION_REQUIRED')
  assert.equal(fixture.value('/remote/note.txt').toString('utf8'), 'someone else\n', 'the unconfirmed route call writes nothing')
  const unconfirmedReload = await call(base, 'POST', '/editor/action', { id, action: 'reload' })
  assert.equal(unconfirmedReload.status, 409)
  assert.equal(unconfirmedReload.data.error.code, 'EDITOR_CONFIRMATION_REQUIRED')

  const unbound = await call(base, 'POST', '/editor/action', { id, action: 'overwrite', confirm: true })
  assert.equal(unbound.status, 409)
  assert.equal(unbound.data.error.code, 'EDITOR_CONFLICT_STALE')
  const review = await call(base, 'POST', '/editor/action', { id, action: 'review' })
  assert.equal(review.status, 200)
  const { conflict } = review.data.session
  assert.ok(conflict.diff.lines.some(item => item.side === 'remote' && item.text.includes('someone else')))
  const listed = await call(base, 'GET', '/editor/list?sessionId=S1')
  assert.equal(JSON.stringify(listed.data).includes('someone else'), false)
  assert.equal(listed.data.sessions[0].conflict.token, undefined)
  const result = await call(base, 'POST', '/editor/action', { id, action: 'saveAs', confirm: true, conflictToken: conflict.token })
  assert.equal(result.status, 200)
  assert.equal(result.data.session.state, 'conflict')
  assert.equal(await fsp.readFile(result.data.session.backup.path, 'utf8'), 'local edit\n')
  const second = await call(base, 'POST', '/editor/action', { id, action: 'review' })
  const reloaded = await call(base, 'POST', '/editor/action', { id, action: 'reload', confirm: true, conflictToken: second.data.session.conflict.token })
  assert.equal(reloaded.status, 200)
  assert.equal(reloaded.data.session.state, 'editing')
  assert.equal(await fsp.readFile(localPath, 'utf8'), 'someone else\n')
  assert.equal(reloaded.data.session.baseline.sha256, conflicted.conflict.remoteSha256)

  // A failed write-back is exposed as an error session and can be retried over HTTP.
  fixture.nodes.get('/remote/note.txt').kind = 'directory'
  await fsp.writeFile(localPath, '再保存一次\n')
  const failed = await until(async () => {
    const listed = await call(base, 'GET', '/editor/list?sessionId=S1')
    const item = listed.data.sessions.find(entry => entry.id === id)
    return item && item.state === 'error' ? item : null
  }, 'a failure is visible over the list route')
  assert.ok(failed.error.code && failed.error.code.startsWith('EDITOR_'), 'named failure code: ' + (failed.error && failed.error.code))
  fixture.nodes.get('/remote/note.txt').kind = 'file'
  const retried = await call(base, 'POST', '/editor/action', { id, action: 'retry' })
  assert.equal(retried.status, 200)
  assert.ok(['uploaded', 'conflict', 'error'].includes(retried.data.session.state), 'retry answers with the post-check state')
  const ended = await call(base, 'POST', '/editor/action', { id, action: 'end' })
  assert.equal(ended.status, 200)
  assert.equal(ended.data.session.cleanup.removed, true)

  // PUT stays restricted to raw transfer staging, and a missing service answers EDITOR_UNAVAILABLE.
  const put = await call(base, 'PUT', '/editor/open', { sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(put.status, 405)
  const captured = []
  const send = (res, status, body) => { captured.push({ status, body }); return true }
  await assert.rejects(handleRemoteApi({ req: {}, res: {}, route: '/editor/list', url: new URL('http://local/editor/list?sessionId=S1'), method: 'GET', send, readJson: async () => ({}), logger: null, connections: null, editor: null }), error => error.status === 503 && error.code === 'EDITOR_UNAVAILABLE')
  await assert.rejects(handleRemoteApi({ req: {}, res: {}, route: '/editor/open', url: new URL('http://local/editor/open'), method: 'POST', send, readJson: async () => ({ sessionId: 'S1', path: '/remote/note.txt' }), logger: null, connections: null, editor: null }), error => error.status === 503 && error.code === 'EDITOR_UNAVAILABLE')
  assert.equal(captured.length, 0, 'unavailable editor routes never send a success body')
})

test('LINK-02 production API: /editor uses durable private workspace by default, persists verified baseline updates, and releases only an explicitly cleared copy', async t => {
  const hostId = 'cccccccc-3333-4333-8333-333333333333'
  const original = Buffer.from('route managed baseline\n')
  const edited = Buffer.from('route managed local save\n'.repeat(8))
  const sftp = new RouteSftp().dir('/remote').put('/remote/note.txt', original)
  const fixture = await setup(t, { sftp, managed: true })
  const { base, store, connections, dir } = fixture
  connections.setHostId('S1', hostId)
  const helper = path.join(dir, 'managed-noop-editor.cjs')
  await fsp.writeFile(helper, 'process.exit(0)\n')
  const saved = await call(base, 'POST', '/settings', { baseRevision: store.settingsSnapshot().revision, values: { 'editor.program': process.execPath, 'editor.arguments': helper + ' {file}' } })
  assert.equal(saved.status, 200)
  const opened = await call(base, 'POST', '/editor/open', { sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(opened.status, 200, opened.text)
  assert.equal(opened.data.session.state, 'editing')
  assert.equal(opened.data.session.localPath, undefined, 'the browser does not receive the host-local path by default')
  assert.equal(opened.data.session.directory, undefined)
  const rows = () => store.db.prepare('SELECT * FROM workspace_mappings').all().map(row => ({ ...row }))
  let mappings = rows()
  assert.equal(mappings.length, 1, 'the production handler created a durable mapping without tests injecting a service')
  const mapping = mappings[0]
  assert.equal(mapping.connection_id, hostId, 'the stable saved connection identity, not its display name, scopes the directory')
  assert.equal(mapping.canonical_path, '/remote/note.txt'); assert.equal(mapping.copy_state, 'copy_present')
  assert.equal(mapping.baseline_sha256, createHash('sha256').update(original).digest('hex'))
  const managedRoot = path.join(dir, 'managed-workspace')
  const markerName = fs.readdirSync(managedRoot).find(name => name.startsWith('.') && name !== '.' && name !== '..' && name !== 'connections')
  assert.ok(markerName, 'an app-owned marker exists alongside connection directories')
  assert.ok(mapping.local_rel_path.startsWith('connections/' + hostId + '/'))
  const localPath = path.join(managedRoot, ...mapping.local_rel_path.split('/'))
  assert.deepEqual(await fsp.readFile(localPath), original)
  assert.equal(JSON.stringify(mappings).includes('route managed baseline'), false, 'the database row retains metadata only')
  await fsp.writeFile(localPath, edited)
  const uploaded = await until(async () => { const response = await call(base, 'GET', '/editor/list?sessionId=S1'); return response.data.sessions[0]?.state === 'uploaded' ? response.data.sessions[0] : null }, 'production API reports verified upload')
  assert.equal(uploaded.baseline.sha256, createHash('sha256').update(edited).digest('hex'))
  assert.ok(sftp.value('/remote/note.txt').equals(edited))
  mappings = rows(); assert.equal(mappings[0].copy_state, 'copy_present')
  assert.equal(mappings[0].baseline_sha256, uploaded.baseline.sha256, 'durable mapping baseline follows the real verified write-back')
  assert.equal(mappings[0].baseline_size, edited.length)
  const ended = await call(base, 'POST', '/editor/action', { id: opened.data.session.id, action: 'end' })
  assert.equal(ended.status, 200); assert.equal(ended.data.session.state, 'ended'); assert.equal(ended.data.session.cleanup.preserved, true)
  assert.equal(fs.existsSync(localPath), true)
  const restore = await call(base, 'POST', '/editor/action', { id: uploaded.id, action: 'restoreBackup', backupId: uploaded.previousVersion.id })
  assert.equal(restore.data.session.backup.sha256, mapping.baseline_sha256)
  const clear = { id: uploaded.id, action: 'clear', expectedSha: uploaded.local.sha256 }
  assert.equal((await call(base, 'POST', '/editor/action', clear)).status, 409)
  const cleared = await call(base, 'POST', '/editor/action', { ...clear, confirm: true })
  assert.equal(cleared.data.session.cleanup.removed, true)
  assert.equal(fs.existsSync(localPath), false)
  mappings = rows(); assert.equal(mappings[0].copy_state, 'copy_removed'); assert.equal(mappings[0].id, mapping.id)
  assert.equal(mappings[0].baseline_sha256, uploaded.baseline.sha256, 'ending keeps the committed baseline and stable mapping identity')
})
