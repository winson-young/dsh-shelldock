import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import ssh2 from 'ssh2'
import { openShellDockStore, DB_FILE, verifyBackupFile } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
const { Server, utils } = ssh2
class MemoryCredentials {
  constructor() { this.records = new Map(); this.failWrite = false }
  async readRecord(key) { return this.records.has(key) ? structuredClone(this.records.get(key)) : undefined }
  async describeRecord(key) { const record = this.records.get(key); return { configured: !!record, ...(record ? { kind: record.kind } : {}), writable: true } }
  async modifyRecord(key, update) { if (this.failWrite) throw new Error('service offline'); const next = await update(this.records.has(key) ? structuredClone(this.records.get(key)) : undefined); if (next !== undefined) this.records.set(key, structuredClone(next)) }
  async deleteRecord(key) { if (this.failWrite) throw new Error('service offline'); this.records.delete(key) }
}
function fixture(t, credentials = new MemoryCredentials()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-catalog-')); const store = openShellDockStore({ dataDir: dir }); let clock = new Date('2026-12-24T05:00:00.000Z')
  const service = createConnectionService({ store, getCredentials: () => credentials, clock: () => clock, readyTimeout: 3000 })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { dir, store, service, credentials, setClock: value => { clock = value } }
}
const hostDraft = (overrides = {}) => ({ name: 'Prod', address: '127.0.0.1', port: 2222, username: 'alice', note: 'primary', folderId: null, authType: 'password', credential: { mode: 'none' }, ...overrides })

test('schema v1 migrates additively, preserves settings/archives and accepts legacy backup files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-v1-')); let store = openShellDockStore({ dataDir: dir }); t.after(() => { try { store.close() } catch {} fs.rmSync(dir, { recursive: true, force: true }) })
  const saved = store.saveSettings({ 'general.reduceMotion': true }, 0); const archive = store.storeArchive({ id: 'legacy', kind: 'note', data: Buffer.from('keep me') })
  store.close(); const db = new DatabaseSync(path.join(dir, DB_FILE)); db.exec('DROP TABLE known_hosts; DROP TABLE hosts; DROP TABLE folders; PRAGMA user_version = 1; UPDATE meta SET value=\'1\' WHERE key=\'schema_version\';'); db.close()
  const legacyCopy = path.join(dir, 'legacy-v1.sqlite'); fs.copyFileSync(path.join(dir, DB_FILE), legacyCopy); assert.equal(verifyBackupFile(legacyCopy).schemaVersion, 1); assert.equal(verifyBackupFile(legacyCopy).ok, true)
  store = openShellDockStore({ dataDir: dir }); assert.equal(store.meta('schema_version'), '3'); assert.equal(store.settingsSnapshot().values['general.reduceMotion'], true); assert.equal(store.settingsSnapshot().revision, saved.revision); assert.equal(store.readArchive('legacy').data.toString(), 'keep me'); assert.equal(store.readArchive('legacy').version, archive.version)
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name); for (const name of ['folders', 'hosts', 'known_hosts']) assert.ok(tables.includes(name)); assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM hosts').get().n, 0)
})

test('catalogue validates names, prevents folder cycles and promotes direct children on delete', async t => {
  const { service } = fixture(t)
  await assert.rejects(service.saveFolder({ name: '  ' }), { code: 'INVALID_FOLDER' }); const parent = await service.saveFolder({ name: '生产' }); const child = await service.saveFolder({ name: 'Web', parentId: parent.id }); const grand = await service.saveFolder({ name: 'DB', parentId: child.id })
  await assert.rejects(service.saveFolder({ name: 'web', parentId: parent.id }), { code: 'NAME_CONFLICT', status: 409 }); await assert.rejects(service.saveFolder({ name: '生产', parentId: null }), { code: 'NAME_CONFLICT' }); await assert.rejects(service.saveFolder({ id: parent.id, baseRevision: parent.revision, name: '生产', parentId: grand.id }), { code: 'FOLDER_CYCLE', status: 409 })
  const a = await service.saveHost(hostDraft({ name: 'Web-1', folderId: child.id })); const b = await service.saveHost(hostDraft({ name: 'Web-2', folderId: child.id })); await assert.rejects(service.saveHost(hostDraft({ name: 'web-1', folderId: child.id })), { code: 'NAME_CONFLICT' }); await assert.rejects(service.saveHost(hostDraft({ name: 'Bad', port: 0 })), { code: 'INVALID_PORT' }); await assert.rejects(service.saveHost(hostDraft({ name: 'Bad', address: 'host name' })), { code: 'INVALID_HOST' })
  const removed = await service.deleteFolder({ id: child.id, baseRevision: child.revision }); assert.equal(removed.promotedFolders, 1); assert.equal(removed.promotedHosts, 2); let catalog = await service.bootstrap(true); assert.equal(catalog.folders.find(f => f.id === grand.id).parentId, parent.id); assert.equal(catalog.hosts.find(h => h.id === a.id).folderId, parent.id); assert.equal(catalog.hosts.find(h => h.id === b.id).folderId, parent.id); assert.ok(catalog.folders.find(f => f.id === child.id).deletedAt)
  const ordered = catalog.hosts.filter(h => h.folderId === parent.id).sort((x, y) => x.sortOrder - y.sortOrder); assert.deepEqual(ordered.map(h => h.id), [a.id, b.id]); assert.equal((await service.bootstrap()).hosts.filter(h => h.folderId === parent.id).length, 2);
  const moved = await service.moveNode({ kind: 'host', id: b.id, folderId: null, index: 0, baseRevision: catalog.hosts.find(h => h.id === b.id).revision }); assert.equal(moved.folderId, null); await assert.rejects(service.moveNode({ kind: 'folder', id: parent.id, folderId: grand.id, baseRevision: parent.revision }), { code: 'FOLDER_CYCLE' }); await assert.rejects(service.saveFolder({ id: grand.id, name: 'DB', baseRevision: 999, parentId: null }), { code: 'REVISION_CONFLICT', status: 409 });
  const empty = await service.saveFolder({ name: '空目录' }); const deleted = await service.deleteFolder({ id: empty.id, baseRevision: empty.revision }); assert.equal(deleted.promotedFolders, 0); assert.equal(deleted.promotedHosts, 0)
})

test('password and private-key credentials stay in DSH vault; replacement, clearing and failures never fall back to plaintext', async t => {
  const { service, store, credentials, dir } = fixture(t); const secret = 'P@ssw0rd-unique-9f2'; const host = await service.saveHost(hostDraft({ credential: { mode: 'set', value: secret } })); const key = 'shelldock/host-' + host.id; assert.equal(credentials.records.get(key).payload.secret, secret); assert.equal(host.credential.configured, true); assert.ok(!JSON.stringify(host).includes(secret));
  let catalog = await service.bootstrap(); assert.equal(catalog.hosts[0].credentialConfigured, undefined); assert.equal(catalog.hosts[0].configured, true); assert.ok(!JSON.stringify(catalog).includes(secret)); assert.ok(!JSON.stringify(store.listArchives()).includes(secret)); const dbText = fs.readFileSync(path.join(dir, DB_FILE)).toString('latin1'); assert.ok(!dbText.includes(secret));
  const kept = await service.saveHost({ ...hostDraft({ id: host.id, note: 'updated', baseRevision: host.revision }), credential: { mode: 'keep' } }); assert.equal(credentials.records.get(key).payload.secret, secret); assert.equal(kept.note, 'updated'); assert.equal(kept.revision, host.revision + 1)
  const backup = store.backup(); assert.ok(!store.readBackup(backup.id).data.toString('latin1').includes(secret)); assert.ok(!fs.readFileSync(backup.file).toString('latin1').includes(secret));
  await service.saveHost(hostDraft({ name: 'Taken' })); await assert.rejects(service.saveHost(hostDraft({ id: host.id, name: 'taken', baseRevision: kept.revision, credential: { mode: 'set', value: 'must-be-restored' } })), { code: 'NAME_CONFLICT' });
  assert.equal(credentials.records.get(key).payload.secret, secret); const replaced = await service.saveHost(hostDraft({ id: host.id, note: 'updated', baseRevision: kept.revision, credential: { mode: 'set', value: 'replacement-secret' } })); assert.equal(credentials.records.get(key).payload.secret, 'replacement-secret')
  credentials.failWrite = true; await assert.rejects(service.saveHost({ ...hostDraft({ id: host.id, baseRevision: replaced.revision, note: 'must not persist' }), credential: { mode: 'set', value: 'new' } }), { code: 'CREDENTIAL_STORE_FAILED', status: 503 }); const afterFailure = (await service.bootstrap()).hosts[0]; assert.equal(afterFailure.note, 'updated'); assert.equal(afterFailure.revision, replaced.revision); credentials.failWrite = false
  store.failNext('host-save'); await assert.rejects(service.saveHost({ ...hostDraft({ id: host.id, baseRevision: replaced.revision, note: 'db will fail', credential: { mode: 'set', value: 'rolled-back-secret' } }), credential: { mode: 'set', value: 'rolled-back-secret' } }), { code: 'INJECTED_FAILURE' }); assert.equal(credentials.records.get(key).payload.secret, 'replacement-secret'); assert.equal((await service.bootstrap()).hosts[0].note, 'updated');
  const switched = await service.saveHost(hostDraft({ id: host.id, baseRevision: replaced.revision, authType: 'privateKey', privateKeyPath: 'C:/keys/id_test', credential: { mode: 'keep' } })); assert.equal(credentials.records.has(key), false); assert.equal(switched.authType, 'privateKey'); await assert.rejects(service.saveHost(hostDraft({ id: host.id, baseRevision: switched.revision, authType: 'privateKey', privateKeyPath: '', credential: { mode: 'keep' } })), { code: 'INVALID_HOST' });
  const fresh = await service.saveHost(hostDraft({ name: 'Cleared', credential: { mode: 'set', value: 'to-clear' } })); const freshKey = 'shelldock/host-' + fresh.id; const cleared = await service.saveHost(hostDraft({ id: fresh.id, name: 'Cleared', baseRevision: fresh.revision, credential: { mode: 'clear' } })); assert.equal(credentials.records.has(freshKey), false); assert.equal(cleared.credential.configured, false); assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM hosts WHERE deleted_at IS NULL').get().n, 3)
})

test('unavailable credential service blocks secret saves without touching SQLite or storing plaintext', async t => {
  const creds = new MemoryCredentials(); const { service, store } = fixture(t, creds); creds.failWrite = true; await assert.rejects(service.saveHost(hostDraft({ credential: { mode: 'set', value: 'never-plain' } })), { code: 'CREDENTIAL_STORE_FAILED', status: 503 }); assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM hosts').get().n, 0); assert.equal(creds.records.size, 0); const offline = createConnectionService({ store, getCredentials: () => undefined }); const status = await offline.bootstrap(); assert.deepEqual(status.credentials, { available: false }); await assert.rejects(offline.saveHost(hostDraft({ credential: { mode: 'set', value: 'never-plain' } })), { code: 'CREDENTIAL_SERVICE_UNAVAILABLE', status: 503 }); assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM hosts').get().n, 0)
})

test('deleted hosts cannot be revived; saveAsNew copies the saved credential and stale revisions conflict', async t => {
  const { service, store, credentials } = fixture(t); const host = await service.saveHost(hostDraft({ credential: { mode: 'set', value: 'persisted-secret' } })); await assert.rejects(service.saveHost(hostDraft({ name: 'prod', credential: { mode: 'set', value: 'should-not-stay' } })), { code: 'NAME_CONFLICT' }); assert.equal(credentials.records.size, 1); const edited = await service.saveHost(hostDraft({ id: host.id, baseRevision: host.revision, note: 'v2', credential: { mode: 'keep' } })); await assert.rejects(service.saveHost(hostDraft({ id: host.id, baseRevision: host.revision, note: 'stale', credential: { mode: 'keep' } })), { code: 'REVISION_CONFLICT', status: 409 }); assert.equal((await service.bootstrap()).hosts[0].note, 'v2');
  await service.deleteHost({ id: host.id, baseRevision: edited.revision }); await assert.rejects(service.saveHost(hostDraft({ id: host.id, baseRevision: edited.revision, name: 'Resurrect', credential: { mode: 'keep' } })), error => error.code === 'HOST_DELETED' && error.details.canSaveAsNew === true); assert.ok(!(await service.bootstrap()).hosts.some(h => h.id === host.id));
  const copy = await service.saveHost(hostDraft({ id: host.id, name: 'Recreated', saveAsNew: true, note: edited.note, credential: { mode: 'keep' } })); assert.notEqual(copy.id, host.id); assert.equal(copy.savedAsNew, true); assert.equal(copy.revision, 1); assert.equal(credentials.records.get('shelldock/host-' + copy.id).payload.secret, 'persisted-secret'); const old = store.db.prepare('SELECT deleted_at, revision FROM hosts WHERE id=?').get(host.id); assert.ok(old.deleted_at); assert.equal(old.revision, edited.revision + 1); assert.ok((await service.bootstrap()).hosts.some(h => h.id === copy.id)); assert.ok((await service.bootstrap(true)).hosts.some(h => h.id === host.id && h.deletedAt))
})
test('copying an active host keeps source credentials intact and does not reuse a credential of the wrong auth kind', async t => {
  const { service, credentials, store } = fixture(t);
  const source = await service.saveHost(hostDraft({ name: 'Active source', credential: { mode: 'set', value: 'source-secret-only' } }))
  const copy = await service.saveHost(hostDraft({ id: source.id, name: 'Active copy', note: 'copy note', saveAsNew: true, credential: { mode: 'keep' } }))
  assert.notEqual(copy.id, source.id); assert.equal(copy.savedAsNew, true); assert.equal(copy.revision, 1); assert.equal(copy.note, 'copy note')
  assert.equal(credentials.records.get('shelldock/host-' + source.id).payload.secret, 'source-secret-only')
  assert.equal(credentials.records.get('shelldock/host-' + copy.id).payload.secret, 'source-secret-only')
  const changed = await service.saveHost(hostDraft({ id: source.id, baseRevision: source.revision, name: 'Active source', authType: 'privateKey', privateKeyPath: 'C:/keys/test', credential: { mode: 'keep' } }))
  assert.equal(credentials.records.has('shelldock/host-' + source.id), false); assert.equal(credentials.records.get('shelldock/host-' + copy.id).payload.authType, 'password')
  const keyCopy = await service.saveHost(hostDraft({ id: source.id, baseRevision: changed.revision, name: 'Key copy', saveAsNew: true, authType: 'privateKey', privateKeyPath: 'C:/keys/test', credential: { mode: 'keep' } }))
  assert.notEqual(keyCopy.id, copy.id); assert.equal(credentials.records.has('shelldock/host-' + keyCopy.id), false)
  const another = await service.saveHost(hostDraft({ name: 'Independent source', credential: { mode: 'set', value: 'independent-secret' } }))
  const disposable = await service.saveHost(hostDraft({ id: another.id, name: 'Disposable copy', saveAsNew: true, credential: { mode: 'keep' } }))
  await service.deleteHost({ id: disposable.id, baseRevision: disposable.revision })
  // Stage02 only soft-deletes hosts; vault cleanup after permanent deletion belongs to CON-12 in M2.
  assert.equal(credentials.records.has('shelldock/host-' + disposable.id), true)
  assert.equal(credentials.records.get('shelldock/host-' + another.id).payload.secret, 'independent-secret')
  assert.ok(store.db.prepare('SELECT COUNT(*) AS n FROM hosts').get().n >= 4)
})
