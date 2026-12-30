import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createConnectionService } from '../src/host/connections.js'
import { openShellDockStore } from '../src/host/storage.js'
import { credentialKey } from '../src/host/credentials.js'

const ref = host => ({ id: host.id, baseRevision: host.revision })
const request = (...hosts) => ({ ...ref(hosts[0]), sources: hosts.map(ref), copyCredentials: true })
const secret = value => ({ mode: 'set', value })
const jump = host => ({ jump: { hostId: host.id } })

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-clone-'))
  const store = openShellDockStore({ dataDir: dir })
  const records = new Map(), logins = []
  const vault = {
    async readRecord(key) { return structuredClone(records.get(key)) },
    async modifyRecord(key, update) { records.set(key, await update(records.get(key))) },
    async deleteRecord(key) { records.delete(key) },
  }
  const service = createConnectionService({ store, getCredentials: () => vault, clock: () => new Date('2026-12-30T08:00:00Z'),
    sshClientFactory: () => {
      const client = new EventEmitter()
      client.connect = config => { logins.push([config.host, config.password]); client.emit('ready') }
      client.forwardOut = (...args) => args.at(-1)(null, { destroy() {} })
      return client
    },
  })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const host = (name, extra = {}) => service.saveHost({ name, address: 'prod.test', port: 2222, username: 'tester',
    note: '示例', authType: 'password', credential: secret('fixture-' + name), ...extra })
  const catalog = async () => (await service.bootstrap()).hosts
  const count = () => store.db.prepare('SELECT count(*) AS n FROM hosts').get().n
  return { store, service, host, records, vault, catalog, count, logins }
}

test('08.4 · configuration-only clone remaps a multi-hop route in the original folders without vault access', async t => {
  const { store, service, host, catalog, records } = fixture(t)
  const folder = await service.saveFolder({ name: '生产' })
  const outer = await host('outer', { authType: 'privateKey', privateKeyPath: '/test/id_example', folderId: folder.id })
  const middle = await host('middle', { options: jump(outer) })
  const target = await host('target', { folderId: folder.id, options: { ...jump(middle), exec: { enabled: false },
    terminal: { term: 'vt100', keepaliveSeconds: 42, encoding: 'gbk' }, proxy: { mode: 'socks5', host: 'proxy.test', port: 1080 } } })
  store.db.prepare('UPDATE hosts SET last_connect_at=?').run('2026-12-30T09:10:00Z')
  const offline = createConnectionService({ store })
  const { host: clone, copies } = await offline.cloneHost(ref(target))
  await offline.dispose()
  assert.deepEqual(copies.map(c => c.sourceId), [target.id, middle.id, outer.id])
  assert.deepEqual(copies.map(c => c.configured), [false, false, false])
  assert.equal(clone.credential.configured, false)
  assert.equal(records.size, 3)
  const hosts = await catalog()
  const created = copies.map(c => hosts.find(h => h.id === c.id))
  assert.equal(clone.id, created[0].id)
  for (const [i, src] of [target, middle, outer].entries()) {
    const copy = created[i]
    for (const key of ['folderId', 'port', 'address', 'username', 'note', 'privateKeyPath', 'authType']) assert.equal(copy[key], src[key])
    assert.deepEqual(copy.options, { ...src.options, jump: { hostId: copies[i + 1]?.id ?? null } })
    assert.notEqual(copy.id, src.id)
    assert.equal(copy.name, src.name + ' 副本')
    assert.equal(copy.lastConnectAt, null)
    assert.equal(copy.revision, 1)
    assert.ok(copy.sortOrder > src.sortOrder)
  }
  assert.equal(new Set(created.map(c => c.createdAt)).size, 3)
})

test('08.4 · explicit copies use independent vault keys and the copied jump, even after editing the source', async t => {
  const { service, host, records, catalog, logins } = fixture(t)
  const via = await host('jump', { address: 'jump.test' })
  const target = await host('target', { options: jump(via) })
  const result = await service.cloneHost(request(target, via))
  const [copy, copyJump] = result.copies
  assert.equal(result.host.options.jump.hostId, copyJump.id)
  assert.deepEqual(result.copies.map(c => c.configured), [true, true])
  assert.ok(!JSON.stringify(result).includes('fixture-'))
  assert.equal(records.size, 4)
  await host('jump', { ...ref(via), address: 'other.test', credential: secret('updated') })
  await host('copy', { ...ref(result.host), address: 'copy.test', credential: secret('new-copy'), options: result.host.options })
  await service.connect({ id: target.id })
  await service.connect({ id: copy.id })
  assert.deepEqual(logins, [['other.test', 'updated'], ['prod.test', 'fixture-target'], ['jump.test', 'fixture-jump'], ['copy.test', 'new-copy']])
  assert.equal((await catalog()).find(h => h.id === target.id).options.jump.hostId, via.id)
})

test('08.4 · missing record is explicit, private key path is shared but passphrase is independent', async t => {
  const { service, host, records } = fixture(t)
  const via = await host('jump', { credential: { mode: 'none' } })
  const target = await host('key', { authType: 'privateKey', privateKeyPath: '/test/key', options: jump(via) })
  const result = await service.cloneHost(request(target, via))
  assert.deepEqual(result.copies.map(c => c.configured), [true, false])
  assert.equal(result.host.privateKeyPath, '/test/key')
  assert.equal(result.host.credential.authType, 'privateKeyPassphrase')
  assert.deepEqual(records.get(credentialKey(result.host.id)), records.get(credentialKey(target.id)))
  assert.equal(records.size, 2)
})

test('08.4 · concurrent clones have unique names, timestamps and IDs without splitting surrogate pairs', async t => {
  const { service, host } = fixture(t)
  const src = await host('x'.repeat(116) + '😀😀')
  const clones = await Promise.all([1, 2, 3].map(() => service.cloneHost(ref(src))))
  const rows = [src, ...clones.map(c => c.host)]
  for (const key of ['id', 'name', 'createdAt']) assert.equal(new Set(rows.map(r => r[key])).size, 4)
  assert.equal(rows[1].name, 'x'.repeat(116) + ' 副本')
  assert.ok(rows.slice(1).every(c => c.name.length <= 120 && c.name.isWellFormed() && c.createdAt > src.createdAt))
  assert.ok(rows[2].name.endsWith(' 副本 2'))
})

test('08.4 · deleted, missing or stale sources, changed preview and cycles are rejected before reading secrets', async t => {
  const { service, host, store, vault, count } = fixture(t)
  const via = await host('hop'), target = await host('target', { options: jump(via) })
  const req = request(target, via)
  let reads = 0
  vault.readRecord = async () => { reads++ }
  await assert.rejects(service.cloneHost({ ...req, copyCredentials: 'yes' }), { code: 'INVALID_CLONE' })
  await assert.rejects(service.cloneHost({ ...req, address: 'new.test' }), { code: 'INVALID_CLONE' })
  await assert.rejects(service.cloneHost({ ...req, baseRevision: 0 }), { code: 'REVISION_CONFLICT' })
  await assert.rejects(service.cloneHost({ ...req, sources: [ref(target)] }), { code: 'REVISION_CONFLICT' })
  store.db.prepare('UPDATE hosts SET revision=revision+1 WHERE id=?').run(via.id)
  await assert.rejects(service.cloneHost(req), { code: 'REVISION_CONFLICT' })
  store.db.prepare('UPDATE hosts SET options_json=? WHERE id=?').run(JSON.stringify(jump(target)), via.id)
  await assert.rejects(service.cloneHost(ref(target)), { code: 'JUMP_CYCLE' })
  store.db.prepare('UPDATE hosts SET deleted_at=created_at WHERE id=?').run(via.id)
  await assert.rejects(service.cloneHost(req), { code: 'JUMP_HOST_UNAVAILABLE' })
  await assert.rejects(service.cloneHost(request(via)), { code: 'HOST_NOT_FOUND' })
  assert.equal(reads, 0)
  assert.equal(count(), 2)
})

test('08.4 · read errors, post-write failures and SQL failures compensate every staged credential', async t => {
  const { service, store, host, records, vault, count } = fixture(t)
  const via = await host('hop'), target = await host('target', { options: jump(via) })
  const req = request(target, via)
  const originals = structuredClone(records), read = vault.readRecord, write = vault.modifyRecord
  for (const [mode, code] of [['read', 'CREDENTIAL_SERVICE_UNAVAILABLE'], ['write', 'CREDENTIAL_STORE_FAILED'], ['sql', 'INJECTED_FAILURE'], ['race', 'REVISION_CONFLICT']]) {
    let n = 0
    vault.readRecord = async key => {
      if (mode === 'read' && key === credentialKey(via.id)) throw new Error('offline')
      return read(key)
    }
    vault.modifyRecord = async (key, update) => {
      await write(key, update)
      if (++n === 2) {
        if (mode === 'write') throw new Error('lost acknowledgement')
        if (mode === 'race') store.db.prepare('UPDATE hosts SET revision=revision+1 WHERE id=?').run(via.id)
      }
    }
    if (mode === 'sql') store.failNext('host-clone')
    await assert.rejects(service.cloneHost(req), { code })
    assert.deepEqual(records, originals)
    assert.equal(count(), 2)
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'credential-lease:%'").get().n, 0)
  }
})

test('08.4 a credential provider that ignores writes cannot publish a configured copy', async t => {
  const { service, host, vault, count } = fixture(t)
  const src = await host('source')
  vault.modifyRecord = async () => {}
  await assert.rejects(service.cloneHost(request(src)), { code:'CREDENTIAL_STORE_FAILED' })
  assert.equal(count(), 1)
})

test('08.4 deleting a jump during auth cancels the route before any SSH login', async t => {
  const { service, host, vault, logins } = fixture(t)
  const via = await host('via'), target = await host('target', { options:jump(via) })
  const read = vault.readRecord
  vault.readRecord = async key => {
    const record = await read(key)
    if (key === credentialKey(via.id)) {
      const { dependents } = await service.previewDelete(ref(via))
      await service.deleteHost({ ...ref(via), dependents })
    }
    return record
  }
  await assert.rejects(service.connect({ id:target.id }), { code:'JUMP_HOST_UNAVAILABLE' })
  assert.deepEqual(logins, [])
})

test('08.4 · wrong credential kinds stop cloning, and failed compensation is never reported as success', async t => {
  const { service, store, host, records, vault, count } = fixture(t)
  const src = await host('example')
  const record = records.get(credentialKey(src.id))
  record.payload.authType = 'privateKeyPassphrase'
  await assert.rejects(service.cloneHost(request(src)), { code: 'CREDENTIAL_RECORD_INVALID' })
  assert.equal(records.size, 1)
  record.payload.authType = 'password'
  store.failNext('host-clone')
  vault.deleteRecord = async () => { throw new Error('offline') }
  await assert.rejects(service.cloneHost(request(src)), { code: 'CREDENTIAL_COMPENSATION_FAILED', details: { compensationFailed: true } })
  assert.equal(count(), 1)
  assert.deepEqual(records.get(credentialKey(src.id)), record)
})
