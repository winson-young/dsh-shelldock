import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'

class MemoryCredentials {
  constructor() { this.records = new Map() }
  async readRecord(key) { return this.records.has(key) ? structuredClone(this.records.get(key)) : undefined }
  async modifyRecord(key, update) { const next = await update(this.records.has(key) ? structuredClone(this.records.get(key)) : undefined); if (next !== undefined) this.records.set(key, structuredClone(next)) }
  async deleteRecord(key) { this.records.delete(key) }
}

const draft = (overrides = {}) => ({ name: 'Key host', address: '127.0.0.1', port: 22, username: 'alice', note: '', folderId: null, authType: 'privateKey', privateKeyPath: 'C:/keys/id_test', credential: { mode: 'keep' }, ...overrides })

test('remembered passphrase uses host revision CAS and compensates failed commits without overwriting newer credentials', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-passphrase-')); const store = openShellDockStore({ dataDir: dir }); const credentials = new MemoryCredentials(); const service = createConnectionService({ store, getCredentials: () => credentials })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const host = await service.saveHost(draft({ credential: { mode: 'none' } })); const key = 'shelldock/host-' + host.id;
  await assert.rejects(service.storePassphrase({ id: host.id, passphrase: 'first-key-pass' }), { code: 'REVISION_REQUIRED', status: 400 });
  await assert.rejects(service.storePassphrase({ id: host.id, baseRevision: host.revision + 3, passphrase: 'stale-key-pass' }), { code: 'REVISION_CONFLICT', status: 409 }); assert.equal(credentials.records.size, 0);
  const first = await service.storePassphrase({ id: host.id, baseRevision: host.revision, passphrase: 'first-key-pass' }); assert.deepEqual(first, { configured: true, authType: 'privateKeyPassphrase', revision: host.revision + 1 }); assert.equal(credentials.records.get(key).payload.secret, 'first-key-pass');
  // A second successful login using an older screen must not replace the passphrase that already won.
  await assert.rejects(service.storePassphrase({ id: host.id, baseRevision: host.revision, passphrase: 'stale-key-pass' }), { code: 'REVISION_CONFLICT', status: 409 }); assert.equal(credentials.records.get(key).payload.secret, 'first-key-pass'); assert.equal((await service.bootstrap()).hosts[0].revision, first.revision);
  const newer = await service.saveHost(draft({ id: host.id, baseRevision: first.revision, name: 'Renamed key host', credential: { mode: 'set', value: 'newer-key-pass' } })); assert.equal(newer.revision, first.revision + 1); assert.equal(credentials.records.get(key).payload.secret, 'newer-key-pass');
  await assert.rejects(service.storePassphrase({ id: host.id, baseRevision: first.revision, passphrase: 'late-old-screen-pass' }), { code: 'REVISION_CONFLICT', status: 409 }); assert.equal(credentials.records.get(key).payload.secret, 'newer-key-pass');
  store.failNext('host-passphrase-saved'); await assert.rejects(service.storePassphrase({ id: host.id, baseRevision: newer.revision, passphrase: 'uncommitted-passphrase' })); assert.equal(credentials.records.get(key).payload.secret, 'newer-key-pass'); assert.equal((await service.bootstrap()).hosts[0].revision, newer.revision); assert.equal((await service.bootstrap()).hosts[0].name, 'Renamed key host');
  const committed = await service.storePassphrase({ id: host.id, baseRevision: newer.revision, passphrase: 'final-key-pass' }); assert.equal(committed.revision, newer.revision + 1); assert.equal(credentials.records.get(key).payload.secret, 'final-key-pass'); const rawStore = store; assert.ok(!JSON.stringify(await service.bootstrap()).includes('final-key-pass')); assert.ok(!fs.readFileSync(path.join(dir, rawStore.dbFile || 'shelldock.db'), 'latin1').includes('final-key-pass'));
})
