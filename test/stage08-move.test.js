import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'

const key = row => ({ kind: Object.hasOwn(row, 'parentId') ? 'folder' : 'host', id: row.id })
const ref = row => ({ ...key(row), baseRevision: row.revision })
const request = (items, target, position = 'inside') => ({ items: items.map(ref), target: target && ref(target), position })

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-move-'))
  const store = openShellDockStore({ dataDir: dir })
  const service = createConnectionService({ store, ...options })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const folder = (name, parent) => service.saveFolder({ name, parentId: parent?.id })
  const host = (name, parent) => service.saveHost({ name, folderId: parent?.id, address: 'example.test', port: 22, username: 'u', authType: 'password', credential: { mode: 'none' } })
  return { service, store, folder, host }
}

test('08.3 · move-many appends in separate partitions and carries only the highest selected ancestors', async t => {
  const { service, folder, host } = fixture(t)
  const dest = await folder('dest'), a = await folder('A'), b = await folder('B')
  const nested = await folder('nested', a), deep = await folder('deep', nested), leaf = await host('leaf', deep)
  const x = await host('X'), y = await host('Y')
  await folder('old', dest); await host('old', dest)
  const result = await service.moveNodes(request([leaf, y, deep, b, x, a], dest))
  assert.deepEqual(result, { moved: [y, b, x, a].map(key), skipped: [leaf, deep].map(key) })
  const { hosts, folders } = await service.bootstrap()
  assert.deepEqual(folders.filter(f => f.parentId === dest.id).map(f => f.name), ['old', 'B', 'A'])
  assert.deepEqual(hosts.filter(h => h.folderId === dest.id).map(h => h.name), ['old', 'Y', 'X'])
  assert.equal(folders.length, 6); assert.equal(hosts.length, 4)
  assert.deepEqual(folders.find(f => f.id === deep.id), deep)
  assert.equal(hosts.find(h => h.id === leaf.id).folderId, deep.id)
  assert.equal(hosts.find(h => h.id === leaf.id).revision, leaf.revision)
  const moved = hosts.find(h => h.id === x.id)
  assert.equal(moved.revision, x.revision + 1)
  await service.moveNodes(request([moved], null))
  assert.equal((await service.bootstrap()).hosts.find(h => h.id === x.id).folderId, null)
})

test('08.3 · before and after resolve the anchor after removal, including same-parent and cross-parent moves', async t => {
  const { service, folder, host } = fixture(t)
  const a = await host('a'), b = await host('b'), c = await host('c'), d = await host('d')
  await service.moveNodes(request([d, a], c, 'before'))
  assert.deepEqual((await service.bootstrap()).hosts.map(h => h.name), ['b', 'd', 'a', 'c'])
  await service.moveNodes(request([b], c, 'after'))
  assert.deepEqual((await service.bootstrap()).hosts.map(h => h.name), ['d', 'a', 'c', 'b'])
  const f = await folder('f'), g = await folder('g'), h = await folder('h', g), child = await host('child', f)
  const result = await service.moveNodes(request([child, f], h, 'after'))
  assert.deepEqual(result, { moved: [key(f)], skipped: [key(child)] })
  assert.deepEqual((await service.bootstrap()).folders.filter(r => r.parentId === g.id).map(r => r.name), ['h', 'f'])
})

test('08.3 · invalid requests, stale descendants, cycles, deleted rows and collisions leave the entire tree unchanged', async t => {
  const { service, folder, host } = fixture(t)
  const a = await folder('a'), b = await folder('b'), sub = await folder('sub', a), child = await host('child', sub)
  const first = await host('same'), second = await host('SAME', a), removed = await host('removed')
  await service.deleteHost(ref(removed))
  const before = await service.bootstrap(true)
  const valid = request([a, child], b)
  for (const [body, code = 'INVALID_MOVE'] of [
    [null], [{ ...valid, extra: true }], [{ ...valid, items: [] }], [{ ...valid, target: undefined }],
    [{ ...valid, items: [{ ...ref(a), password: 'no' }] }], [{ ...valid, target: { ...ref(b), index: 1 } }],
    [request([a, a], b)], [request([a], b, 'side')], [request([a], null, 'after')], [request([a], first)],
    [request([b], b, 'before')], [request([a, first], b, 'after')], [request([a], sub, 'before'), 'FOLDER_CYCLE'],
    [request([a], a), 'FOLDER_CYCLE'], [request([a], sub), 'FOLDER_CYCLE'],
    [request([a, { ...child, revision: 42 }], b), 'REVISION_CONFLICT'], [request([a], { ...b, revision: 42 }), 'REVISION_CONFLICT'],
    [request([a, { ...child, revision: null }], b), 'REVISION_REQUIRED'], [request([a, removed], b), 'HOST_NOT_FOUND'],
    [request([first], removed, 'after'), 'HOST_NOT_FOUND'], [request([first], a), 'NAME_CONFLICT'],
    [request([sub, first, second], b), 'NAME_CONFLICT'],
  ]) {
    await assert.rejects(service.moveNodes(body), { code })
    assert.deepEqual(await service.bootstrap(true), before)
  }
})

test('08.3 · SQLite failure in the host partition rolls back the preceding folder update', async t => {
  const { service, store, folder, host } = fixture(t)
  const f = await folder('f'), g = await folder('g'), h = await host('h')
  const before = await service.bootstrap()
  store.db.exec("CREATE TEMP TRIGGER reject_move BEFORE UPDATE OF folder_id ON hosts BEGIN SELECT RAISE(ABORT, 'blocked move'); END")
  await assert.rejects(service.moveNodes(request([f, h], g)), /blocked move/)
  assert.deepEqual(await service.bootstrap(), before)
})

test('08.3 · POST move-many returns only references, rejects replay and preserves the single-item route', async t => {
  const { service, store, folder, host } = fixture(t)
  const a = await folder('a'), b = await folder('b'), child = await host('child', a)
  const api = createApiHandler({ store, connections: service, editor: { dispose() {} } })
  t.after(() => api.dispose())
  async function post(route, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    Object.assign(req, { method: 'POST', url: SHELLDOCK_API_PREFIX + route, headers: { 'content-type': 'application/json' } })
    const res = { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
    await api(req, res)
    return res
  }
  const route = '/catalog/move-many', body = request([a, child], b)
  assert.equal((await post(route, { ...body, index: 0 })).status, 400)
  const moved = await post(route, body)
  assert.equal(moved.status, 200)
  assert.deepEqual(moved.body, { ok: true, moved: [key(a)], skipped: [key(child)] })
  assert.equal((await post(route, body)).status, 409)
  const single = await post('/catalog/move', { ...ref(child), folderId: null })
  assert.equal(single.body.node.folderId, null)
  const stale = await post('/hosts/connect', { id: child.id, baseRevision: child.revision })
  assert.equal(stale.status, 409); assert.equal(stale.body.error.code, 'REVISION_CONFLICT')
})

test('08.3 · a target changed during credential lookup never reaches SSH', async t => {
  const secret = Promise.withResolvers()
  let starts = 0
  const { service, host } = fixture(t, {
    vault: { available: () => false, read: () => secret.promise },
    sshClientFactory() { starts++; throw new Error('unexpected SSH start') },
  })
  const h = await host('original')
  const pending = service.connect({ id: h.id, baseRevision: h.revision })
  await service.moveNodes(request([h], null))
  secret.resolve({ payload: { authType: 'password', secret: 'test' } })
  await assert.rejects(pending, { code: 'REVISION_CONFLICT' })
  assert.equal(starts, 0)
})

test('08.3 · saved connections check optional revisions before authentication and before publishing a session', async t => {
  const clients = []
  const { service, host } = fixture(t, {
    sshClientFactory() {
      const client = new EventEmitter()
      client.connect = () => clients.push(client)
      client.end = () => { client.closed = true }
      return client
    },
    keepaliveFactory: () => null,
  })
  const h = await host('original')
  const connect = revision => service.connect({ id: h.id, password: 'test', baseRevision: revision })
  await assert.rejects(connect('1'), { code: 'REVISION_REQUIRED' })
  await assert.rejects(connect(0), { code: 'REVISION_CONFLICT' })
  assert.equal(clients.length, 0)
  const pending = connect(h.revision)
  await Promise.resolve()
  assert.equal(clients.length, 1)
  await service.moveNode({ ...ref(h), folderId: null })
  clients[0].emit('ready')
  await assert.rejects(pending, { code: 'REVISION_CONFLICT' })
  assert.equal(clients[0].closed, true)
  assert.deepEqual(service.getSessions(), [])
  assert.equal((await service.bootstrap()).hosts[0].lastConnectAt, null)
  const legacy = service.connect({ id: h.id, password: 'test' })
  await Promise.resolve()
  clients[1].emit('ready')
  assert.equal((await legacy).hostId, h.id)
})
