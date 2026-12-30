import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { credentialKey } from '../src/host/credentials.js'
import { createHistoryService } from '../src/host/history.js'

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-recycle-'))
  const store = openShellDockStore({ dataDir })
  const records = new Map()
  const vault = {
    async readRecord(key) { return structuredClone(records.get(key)) },
    async modifyRecord(key, update) { records.set(key, await update(records.get(key))) },
    async deleteRecord(key) { records.delete(key) },
  }
  const service = createConnectionService({ store, getCredentials: () => vault })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const save = (name, extra = {}) => service.saveHost({ name, address: 'local.test', username: 'test', authType: 'password', ...extra })
  const secret = host => records.get(credentialKey(host.id))?.payload.secret
  return { store, vault, service, save, secret }
}
const ref = host => ({ id: host.id, baseRevision: host.revision })
const jump = host => ({ options: { jump: { hostId: host.id } } })
const withSecret = { credential: { mode: 'set', value: 'sample-only' } }
const purge = host => ({ ...ref(host), confirmed: true })

test('08.4 moves a host to trash, removes history, and restores the same identity and credential', async t => {
  const { store, service, save, secret } = fixture(t)
  const folder = await service.saveFolder({ name: 'Ops' })
  const host = await save('Box', { folderId: folder.id, ...withSecret })
  const client = {}
  const history = createHistoryService(store, { getSessionClient: () => client, getSessionHostId: () => host.id })
  await history('record', { sessionId: 'a', command: 'pwd' })
  const deleted = await service.deleteHost(ref(host))
  assert.equal((await service.bootstrap()).hosts.length, 0)
  assert.equal((await service.bootstrap(true)).hosts[0].deletedAt, deleted.deletedAt)
  assert.equal(secret(host), 'sample-only')
  await assert.rejects(service.connect({ id: host.id }), { code: 'HOST_NOT_FOUND' })
  await assert.rejects(save('Blocked', jump(host)), { code: 'JUMP_HOST_UNAVAILABLE' })
  await assert.rejects(service.restoreHost(ref(host)), { code: 'REVISION_CONFLICT' })
  const restored = await service.restoreHost(ref(deleted))
  assert.equal(restored.id, host.id)
  assert.equal(restored.folderId, folder.id)
  assert.equal(restored.createdAt, host.createdAt)
  assert.equal(restored.revision, host.revision + 2)
  assert.equal(restored.deletedAt, null)
  assert.equal((await service.bootstrap()).hosts[0].credential.configured, true)
  assert.deepEqual((await history('list', { sessionId: 'a' })).local, [])
})

test('08.4 restores to root when the old folder is gone and refuses a normalized name collision', async t => {
  const { service, save } = fixture(t)
  const folder = await service.saveFolder({ name: 'Old' })
  const deleted = await service.deleteHost(ref(await save('Café', { folderId: folder.id })))
  await service.deleteFolder(ref(folder))
  const other = await save('CAFE\u0301')
  await assert.rejects(service.restoreHost(ref(deleted)), { code: 'NAME_CONFLICT' })
  await assert.rejects(service.restoreHost({ ...ref(deleted), name: '  ' }), { code: 'INVALID_HOST' })
  const restored = await service.restoreHost({ ...ref(deleted), name: '  Renamed  ' })
  assert.equal(restored.folderId, null)
  assert.equal(restored.name, 'Renamed')
  assert.equal(restored.sortOrder, other.sortOrder + 1)
  await assert.rejects(service.restoreHost(ref(restored)), { code: 'HOST_NOT_DELETED' })
})

test('08.4 jump warnings include transitive active dependents, reject stale previews and leave routes intact', async t => {
  const { service, save } = fixture(t)
  const root = await save('Root')
  const via = await save('Via', jump(root))
  const old = await service.previewDelete(ref(root))
  const leaf = await save('Leaf', jump(via))
  await service.deleteHost(ref(await save('Deleted', jump(root))))
  const before = await service.bootstrap(true)
  const { dependents } = await service.previewDelete(ref(root))
  assert.deepEqual(dependents, [via, leaf].map(({ id, name, revision }) => ({ id, name, revision })))
  for (const stale of [undefined, old.dependents, [dependents[0], dependents[0]]]) {
    await assert.rejects(service.deleteHost({ ...ref(root), dependents: stale }), { code: 'JUMP_DEPENDENCIES_CHANGED' })
  }
  assert.deepEqual(await service.bootstrap(true), before)
  const deleted = await service.deleteHost({ ...ref(root), dependents })
  await assert.rejects(service.connect({ id: leaf.id }), { code: 'JUMP_HOST_UNAVAILABLE' })
  await assert.rejects(service.purgeHost(purge(deleted)), { code: 'JUMP_DEPENDENCIES_CHANGED' })
  const check = await service.previewDelete(ref(deleted))
  await service.purgeHost({ ...purge(deleted), dependents: check.dependents })
  const hosts = (await service.bootstrap()).hosts
  assert.equal(hosts.find(h => h.id === via.id).options.jump.hostId, root.id)
  assert.equal(hosts.find(h => h.id === leaf.id).options.jump.hostId, via.id)
  await assert.rejects(service.connect({ id: via.id }), { code: 'JUMP_HOST_UNAVAILABLE' })
})

test('08.4 only deleted references do not require jump confirmation', async t => {
  const { service, save } = fixture(t)
  const root = await save('Root')
  await service.deleteHost(ref(await save('Via', jump(root))))
  assert.deepEqual((await service.previewDelete(ref(root))).dependents, [])
  await service.purgeHost(purge(await service.deleteHost(ref(root))))
  assert.equal((await service.bootstrap(true)).hosts.length, 1)
})

test('08.4 purge requires an explicit confirmation and current revision, removes only the private key reference', async t => {
  const { store, service, save, secret } = fixture(t)
  const privateKeyPath = path.join(store.dir, 'key-reference')
  fs.writeFileSync(privateKeyPath, 'test file')
  const host = await save('Key', { authType: 'privateKey', privateKeyPath, ...withSecret })
  await assert.rejects(service.purgeHost(purge(host)), { code: 'HOST_NOT_DELETED' })
  const deleted = await service.deleteHost(ref(host))
  for (const confirmed of [false, 'true', undefined]) {
    await assert.rejects(service.purgeHost({ ...ref(deleted), confirmed }), { code: 'PURGE_CONFIRMATION_REQUIRED' })
  }
  await assert.rejects(service.purgeHost(purge(host)), { code: 'REVISION_CONFLICT' })
  assert.equal(secret(host), 'sample-only')
  assert.deepEqual(await service.purgeHost(purge(deleted)), { id: host.id, purged: true })
  assert.equal(secret(host), undefined)
  assert.equal((await service.bootstrap(true)).hosts.length, 0)
  assert.equal(fs.readFileSync(privateKeyPath, 'utf8'), 'test file')
  await assert.rejects(service.restoreHost(ref(deleted)), { code: 'HOST_NOT_FOUND' })
})

test('08.4 offline or lying vault cannot cause a false purge acknowledgement', async t => {
  const { service, vault, save, secret } = fixture(t)
  const deleted = await service.deleteHost(ref(await save('Box', withSecret)))
  vault.deleteRecord = async () => {}
  await assert.rejects(service.purgeHost(purge(deleted)), { code: 'CREDENTIAL_STORE_FAILED' })
  vault.readRecord = async () => { throw Error('offline') }
  await assert.rejects(service.purgeHost(purge(deleted)), { code: 'CREDENTIAL_SERVICE_UNAVAILABLE' })
  assert.equal((await service.bootstrap(true)).hosts[0].deletedAt, deleted.deletedAt)
  assert.equal(secret(deleted), 'sample-only')
})

test('08.4 lost vault acknowledgement and failed SQL purge both restore the saved credential and release the lease', async t => {
  const { service, store, vault, save, secret } = fixture(t)
  const deleted = await service.deleteHost(ref(await save('Box', withSecret)))
  const remove = vault.deleteRecord
  vault.deleteRecord = async key => { await remove(key); throw Error('lost reply') }
  await assert.rejects(service.purgeHost(purge(deleted)), { code: 'CREDENTIAL_STORE_FAILED' })
  assert.equal(secret(deleted), 'sample-only')
  vault.deleteRecord = remove
  store.failNext('host-purge')
  await assert.rejects(service.purgeHost(purge(deleted)), { code: 'INJECTED_FAILURE' })
  assert.equal(secret(deleted), 'sample-only')
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'credential-lease:%'").get().n, 0)
  await service.restoreHost(ref(deleted))
})

test('08.4 a restored reference during a purge invalidates confirmation and compensates the vault', async t => {
  const { service, store, vault, save, secret } = fixture(t)
  const root = await save('Jump', withSecret)
  const other = await service.deleteHost(ref(await save('Other', jump(root))))
  const deleted = await service.deleteHost(ref(root))
  const peer = createConnectionService({ store, getCredentials: () => vault })
  const remove = vault.deleteRecord
  vault.deleteRecord = async key => { await remove(key); await peer.restoreHost(ref(other)) }
  try { await assert.rejects(service.purgeHost(purge(deleted)), { code: 'JUMP_DEPENDENCIES_CHANGED' }) }
  finally { await peer.dispose() }
  assert.equal(secret(deleted), 'sample-only')
  assert.equal((await service.previewDelete(ref(deleted))).dependents[0].id, other.id)
})

test('08.4 legacy save-as-new never copies credentials by omission', async t => {
  const { save, secret } = fixture(t)
  const original = await save('original', withSecret)
  const copy = await save('copy', { id:original.id, saveAsNew:true })
  assert.equal(secret(copy), undefined)
  assert.equal(secret(original), 'sample-only')
})

test('08.4 a jump removed during credential write aborts save and rolls back the pending secret', async t => {
  const { service, store, vault, save } = fixture(t)
  const gateway = await save('gateway')
  const peer = createConnectionService({ store, getCredentials: () => vault })
  let staged
  const modify = vault.modifyRecord
  vault.modifyRecord = async (key, update) => { staged = key; await modify(key, update); await peer.deleteHost(ref(gateway)) }
  try { await assert.rejects(save('new', { ...withSecret, ...jump(gateway) }), { code:'JUMP_HOST_UNAVAILABLE' }) }
  finally { await peer.dispose() }
  assert.ok(staged)
  assert.equal(await vault.readRecord(staged), undefined)
  assert.equal((await service.bootstrap()).hosts.length, 0)
})

test('08.4 silent compensation failure reports the unresolved credential and leaves the host in trash', async t => {
  const { service, store, vault, save } = fixture(t)
  const deleted = await service.deleteHost(ref(await save('Box', withSecret)))
  vault.modifyRecord = async () => {}
  store.failNext('host-purge')
  await assert.rejects(service.purgeHost(purge(deleted)), { code: 'CREDENTIAL_COMPENSATION_FAILED' })
  assert.equal((await service.previewDelete(ref(deleted))).deletedAt, deleted.deletedAt)
})
