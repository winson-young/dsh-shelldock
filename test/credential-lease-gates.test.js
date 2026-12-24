import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'

const draft = (overrides = {}) => ({ name: 'Gate host', address: '127.0.0.1', port: 2222, username: 'alice', note: '', folderId: null, authType: 'password', credential: { mode: 'none' }, ...overrides })
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

test('move rejects a same-name folder or host in the target parent without changing either subtree', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-move-gate-')); const store = openShellDockStore({ dataDir: dir }); const service = createConnectionService({ store })
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const left = await service.saveFolder({ name: 'Left' }); const right = await service.saveFolder({ name: 'Right' })
  const movingFolder = await service.saveFolder({ name: 'Match', parentId: left.id }); await service.saveFolder({ name: 'mAtCh', parentId: right.id })
  const movingHost = await service.saveHost(draft({ name: 'Duplicate', folderId: left.id })); await service.saveHost(draft({ name: 'duplicate', folderId: right.id }))
  const before = await service.bootstrap()
  await assert.rejects(service.moveNode({ kind: 'folder', id: movingFolder.id, folderId: right.id, baseRevision: movingFolder.revision }), error => error.code === 'NAME_CONFLICT' && error.status === 409)
  assert.deepEqual(await service.bootstrap(), before)
  await assert.rejects(service.moveNode({ kind: 'host', id: movingHost.id, folderId: right.id, baseRevision: movingHost.revision }), error => error.code === 'NAME_CONFLICT' && error.status === 409)
  assert.deepEqual(await service.bootstrap(), before)
  // Same-parent reordering remains allowed when no same-name sibling exists there.
  const reordered = await service.moveNode({ kind: 'host', id: movingHost.id, folderId: left.id, baseRevision: movingHost.revision, index: 0 })
  assert.equal(reordered.folderId, left.id); assert.equal(reordered.revision, movingHost.revision + 1)
})

test('deleteFolder refuses promotion collisions for folders and hosts atomically and permits delete after renaming', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-promote-gate-')); const store = openShellDockStore({ dataDir: dir }); const service = createConnectionService({ store })
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const parent = await service.saveFolder({ name: 'Parent' }); const doomedFolder = await service.saveFolder({ name: 'Doomed Folders', parentId: parent.id }); await service.saveFolder({ name: 'Same', parentId: parent.id }); const nestedFolder = await service.saveFolder({ name: 'same', parentId: doomedFolder.id })
  const doomedHosts = await service.saveFolder({ name: 'Doomed Hosts', parentId: parent.id }); await service.saveHost(draft({ name: 'Dup', folderId: parent.id })); const nestedHost = await service.saveHost(draft({ name: 'dup', folderId: doomedHosts.id }))
  const before = await service.bootstrap()
  await assert.rejects(service.deleteFolder({ id: doomedFolder.id, baseRevision: doomedFolder.revision }), error => error.code === 'NAME_CONFLICT' && error.status === 409 && error.details.conflicts.length === 1 && error.details.conflicts[0].id === nestedFolder.id && error.details.conflicts[0].kind === 'folder')
  assert.deepEqual(await service.bootstrap(), before)
  await assert.rejects(service.deleteFolder({ id: doomedHosts.id, baseRevision: doomedHosts.revision }), error => error.code === 'NAME_CONFLICT' && error.status === 409 && error.details.conflicts.length === 1 && error.details.conflicts[0].id === nestedHost.id && error.details.conflicts[0].kind === 'host')
  assert.deepEqual(await service.bootstrap(), before)
  await service.saveFolder({ id: doomedFolder.id, name: 'Renamed Folders', parentId: parent.id, baseRevision: doomedFolder.revision })
  await assert.rejects(service.deleteFolder({ id: doomedFolder.id, baseRevision: doomedFolder.revision + 1 }), { code: 'NAME_CONFLICT', status: 409 }, 'renaming the parent alone leaves the promoted child collision in place')
  const freed = await service.saveFolder({ id: nestedFolder.id, name: 'Freed Folder', parentId: doomedFolder.id, baseRevision: nestedFolder.revision })
  const removedFolders = await service.deleteFolder({ id: doomedFolder.id, baseRevision: doomedFolder.revision + 1 }); assert.equal(removedFolders.promotedFolders, 1); assert.equal(removedFolders.promotedHosts, 0)
  const final = await service.bootstrap(); assert.equal(final.folders.find(f => f.id === freed.id).parentId, parent.id); assert.equal(final.hosts.find(h => h.id === nestedHost.id).folderId, doomedHosts.id)
})

class RacingCredentials {
  constructor() { this.records = new Map(); this.started = null; this.delayFor = null }
  async readRecord(key) { return this.records.has(key) ? structuredClone(this.records.get(key)) : undefined }
  async modifyRecord(key, update) {
    const next = await update(this.records.has(key) ? structuredClone(this.records.get(key)) : undefined)
    const secret = next?.payload?.secret
    if (secret === this.delayFor) { this.started?.(); await delay(240) }
    if (next !== undefined) this.records.set(key, structuredClone(next))
  }
  async deleteRecord(key) { this.records.delete(key) }
}
function twoInstances(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-lease-gate-')); const first = openShellDockStore({ dataDir: dir }); const second = openShellDockStore({ dataDir: dir }); const credentials = new RacingCredentials()
  const a = createConnectionService({ store: first, getCredentials: () => credentials }); const b = createConnectionService({ store: second, getCredentials: () => credentials })
  t.after(async () => { await a.dispose(); await b.dispose(); first.close(); second.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { first, second, credentials, a, b }
}

test('independent service instances serialize a stale save compensation before a newer winning credential', async t => {
  const { first, credentials, a, b } = twoInstances(t)
  const host = await a.saveHost(draft({ credential: { mode: 'set', value: 'old-secret' } })); const key = 'shelldock/host-' + host.id
  let markStarted; const started = new Promise(resolve => { markStarted = resolve }); credentials.started = markStarted; credentials.delayFor = 'stale-first'
  const stale = a.saveHost(draft({ id: host.id, baseRevision: host.revision + 4, credential: { mode: 'set', value: 'stale-first' } }))
  await started
  const winner = b.saveHost(draft({ id: host.id, baseRevision: host.revision, credential: { mode: 'set', value: 'winner-second' } }))
  await assert.rejects(stale, { code: 'REVISION_CONFLICT', status: 409 })
  const saved = await winner
  assert.equal(saved.revision, host.revision + 1); assert.equal(credentials.records.get(key).payload.secret, 'winner-second')
  assert.equal((await b.bootstrap()).hosts.find(row => row.id === host.id).revision, host.revision + 1)
  assert.equal(first.db.prepare('SELECT count(*) AS n FROM meta WHERE key LIKE ?').get('credential-lease:%').n, 0, 'released leases must not remain')
})

test('remembered passphrase and host save from separate instances cannot roll back each other during failed CAS compensation', async t => {
  const { credentials, a, b } = twoInstances(t)
  const host = await a.saveHost(draft({ authType: 'privateKey', privateKeyPath: 'C:/keys/race-id', credential: { mode: 'set', value: 'old-passphrase' } })); const key = 'shelldock/host-' + host.id
  let markStarted; const started = new Promise(resolve => { markStarted = resolve }); credentials.started = markStarted; credentials.delayFor = 'winning-passphrase'
  const passphrase = a.storePassphrase({ id: host.id, baseRevision: host.revision, passphrase: 'winning-passphrase' })
  await started
  const stale = b.saveHost(draft({ id: host.id, name: 'Losing rename', authType: 'privateKey', privateKeyPath: 'C:/keys/race-id', baseRevision: host.revision, credential: { mode: 'set', value: 'losing-password' } }))
  const won = await passphrase; assert.equal(won.revision, host.revision + 1)
  await assert.rejects(stale, { code: 'REVISION_CONFLICT', status: 409 })
  assert.equal(credentials.records.get(key).payload.secret, 'winning-passphrase'); const final = (await b.bootstrap()).hosts.find(row => row.id === host.id); assert.equal(final.revision, won.revision); assert.equal(final.name, host.name)
})
