import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import ssh2 from 'ssh2'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { listLocalFiles } from '../src/host/local-files.js'
import { programTarget } from '../src/client/program-picker.js'
import { createApiHandler } from '../src/host/api.js'
const { utils } = ssh2
class MemoryCredentials {
  constructor() { this.records = new Map(); this.failRead = null }
  async readRecord(key) { if (this.failRead) throw new Error(this.failRead); return this.records.has(key) ? structuredClone(this.records.get(key)) : undefined }
  async describeRecord(key) { const record = this.records.get(key); return { configured: !!record, ...(record ? { kind: record.kind } : {}), writable: true } }
  async modifyRecord(key, update) { const next = await update(this.records.has(key) ? structuredClone(this.records.get(key)) : undefined); if (next !== undefined) this.records.set(key, structuredClone(next)) }
  async deleteRecord(key) { this.records.delete(key) }
}
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-fixes-')); const store = openShellDockStore({ dataDir: dir }); const credentials = new MemoryCredentials(); let connections = 0
  const service = createConnectionService({ store, getCredentials: () => credentials, readyTimeout: 3000, ...options, sshClientFactory: options.sshClientFactory || (() => { connections++; throw new Error('An unexpected real handshake was attempted') }) })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { dir, store, service, credentials, get connections() { return connections } }
}
const hostDraft = (overrides = {}) => ({ name: 'Prod', address: '127.0.0.1', port: 2222, username: 'alice', note: '', folderId: null, authType: 'password', credential: { mode: 'none' }, ...overrides })
const ordered = (service, kind, parentId = null) => service.bootstrap().then(async data => {
  const rows = kind === 'host' ? data.hosts : data.folders
  return rows.filter(row => (kind === 'host' ? row.folderId : row.parentId) === parentId).sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt)).map(row => row.name)
})

test('folder deletion keeps existing siblings and appends promoted folders and hosts in separate order spaces', async t => {
  const { service } = fixture(t)
  for (const kind of ['folder', 'host']) {
    const parent = await service.saveFolder({ name: 'Parent-' + kind }); const child = await service.saveFolder({ name: 'Child-' + kind, parentId: parent.id })
    const add = async name => kind === 'folder' ? service.saveFolder({ name, parentId: parent.id }) : service.saveHost(hostDraft({ name, folderId: parent.id }))
    await add('existing-1'); await add('existing-2')
    const promoted = []
    for (const suffix of ['child-a', 'child-b']) promoted.push(kind === 'folder' ? await service.saveFolder({ name: suffix, parentId: child.id }) : await service.saveHost(hostDraft({ name: suffix, folderId: child.id })))
    const fresh = await service.deleteFolder({ id: child.id, baseRevision: child.revision })
    assert.equal(fresh.parentId, parent.id)
    assert.deepEqual(await ordered(service, kind, parent.id), ['existing-1', 'existing-2', ...promoted.map(row => row.name)])
    const rows = kind === 'folder' ? (await service.bootstrap()).folders : (await service.bootstrap()).hosts
    const siblings = rows.filter(row => (kind === 'folder' ? row.parentId : row.folderId) === parent.id)
    assert.equal(new Set(siblings.map(row => row.sortOrder)).size, siblings.length, 'orders must not collide with pre-existing siblings')
    assert.deepEqual(siblings.filter(row => promoted.some(p => p.id === row.id)).sort((a, b) => a.sortOrder - b.sortOrder).map(row => row.name), promoted.map(row => row.name))
  }
})
test('early cancel tombstone rejects a late connect before resolving credentials or creating an SSH client', async t => {
  const { service, credentials } = fixture(t)
  const host = await service.saveHost(hostDraft({ credential: { mode: 'set', value: 'never-use-this-on-cancel' } }))
  const attemptId = crypto.randomUUID(); assert.deepEqual(await service.cancel({ attemptId }), { cancelled: false, disconnected: false })
  await assert.rejects(service.connect({ id: host.id, attemptId }), { code: 'CONNECT_CANCELLED', status: 409 })
  assert.equal(service.getSessions().length, 0); assert.equal(credentials.records.get('shelldock/host-' + host.id).payload.secret, 'never-use-this-on-cancel')
  assert.equal((await service.bootstrap()).hosts.find(row => row.id === host.id).lastConnectAt, null)
})
test('a saved encrypted-key passphrase read outage reports credential unavailability instead of asking for a passphrase', async t => {
  const { service, credentials, dir } = fixture(t)
  const keyPath = path.join(dir, 'encrypted-ed25519')
  fs.writeFileSync(keyPath, utils.generateKeyPairSync('ed25519', { passphrase: 'correct-pass', cipher: 'aes256-cbc' }).private, { mode: 0o600 })
  const host = await service.saveHost(hostDraft({ authType: 'privateKey', privateKeyPath: keyPath, credential: { mode: 'set', value: 'correct-pass' } }))
  credentials.failRead = 'simulated vault outage'
  await assert.rejects(service.connect({ id: host.id }), { code: 'CREDENTIAL_SERVICE_UNAVAILABLE', status: 503 })
  assert.equal(service.getSessions().length, 0)
})
test('local file browser lists metadata only, navigates from an existing file to its parent, and maps errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-files-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'folder10')); fs.mkdirSync(path.join(dir, 'folder2')); fs.writeFileSync(path.join(dir, 'key10'), 'PRIVATE-MATERIAL'); fs.writeFileSync(path.join(dir, 'key2'), 'MORE-PRIVATE-MATERIAL')
  const listing = listLocalFiles(dir); assert.equal(listing.directory, fs.realpathSync(dir)); assert.deepEqual(listing.entries.map(x => x.name), ['folder2', 'folder10', 'key2', 'key10']); assert.equal(listing.entries[0].size, null); assert.equal(listing.entries[2].size, 21); assert.equal(listing.entries[3].size, 16); assert.equal(listing.requestedKind, 'directory'); assert.equal(listing.selectedFile, null)
  const joined = JSON.stringify(listing); assert.equal(joined.includes('PRIVATE-MATERIAL'), false); assert.equal(listing.truncated, false)
  const fromFile = listLocalFiles(path.join(dir, 'key2')); assert.equal(fromFile.directory, listing.directory); assert.equal(fromFile.parent, listing.parent); assert.equal(fromFile.requestedKind, 'file'); assert.equal(fromFile.selectedFile, fs.realpathSync(path.join(dir, 'key2')))
  assert.throws(() => listLocalFiles(path.join(dir, 'absent')), { code: 'DIRECTORY_NOT_FOUND', status: 404 })
})
test('local file browsing is exposed through the authenticated API route handler with safe error mapping', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-files-http-')); const dataDir = path.join(dir, 'data'); fs.mkdirSync(dataDir); fs.writeFileSync(path.join(dir, 'id_key'), 'DO-NOT-LEAK-CONTENT'); const store = openShellDockStore({ dataDir }); const service = createConnectionService({ store, getCredentials: () => new MemoryCredentials() })
  const handler = createApiHandler({ store, connections: service }); const server = http.createServer(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${server.address().port}/shelldock/api`; const response = await fetch(base + '/local-files?directory=' + encodeURIComponent(dir)); const data = await response.json()
  assert.equal(response.status, 200); assert.equal(data.ok, true); assert.equal(data.entries.find(x => x.name === 'id_key').kind, 'file'); assert.equal(JSON.stringify(data).includes('DO-NOT-LEAK-CONTENT'), false); assert.equal(JSON.stringify(data).includes('id_key'), true)
  const missing = await fetch(base + '/local-files?directory=' + encodeURIComponent(path.join(dir, 'absent'))); assert.equal(missing.status, 404); assert.equal((await missing.json()).error.code, 'DIRECTORY_NOT_FOUND')
  const programPath = path.join(dir, 'Tool.EXE'); fs.writeFileSync(programPath, 'NOT-A-PE', { mode: 0o755 })
  const locations = await fetch(base + '/local-program-locations')
  assert.equal(locations.status, 200)
  const { drives, places } = await locations.json()
  assert.ok(places.some(place => place.path === '~'))
  if (process.platform === 'win32') assert.ok(drives.includes(path.parse(dir).root.toUpperCase()))
  else assert.deepEqual(drives, [])
  if (process.platform === 'win32' && ['C:\\', 'D:\\'].every(root => drives.includes(root))) {
    for (const target of ['C:', 'd:', 'C:']) {
      const root = programTarget(target, true)
      const response = await fetch(base + '/local-programs?directory=' + encodeURIComponent(root))
      assert.equal(response.status, 200)
      const listing = await response.json()
      assert.equal(listing.directory.toUpperCase(), root)
      assert.equal(listing.parent, null)
      assert.equal(listing.selectedFile, null)
    }
    t.diagnostic('Windows editor picker HTTP: C: → D: → C: passed')
  }
  const programs = await fetch(base + '/local-programs?directory=' + encodeURIComponent(dir)); const programData = await programs.json()
  assert.equal(programs.status, 200); assert.equal(programData.ok, true); assert.ok(programData.entries.some(x => x.name === 'Tool.EXE' && x.kind === 'file')); assert.equal(programData.entries.some(x => x.name === 'id_key'), false); assert.equal(JSON.stringify(programData).includes('NOT-A-PE'), false); assert.equal(JSON.stringify(programData).includes('DO-NOT-LEAK-CONTENT'), false)
  const picked = await fetch(base + '/local-programs?directory=' + encodeURIComponent(programPath)); const pickedData = await picked.json(); assert.equal(picked.status, 200); assert.equal(pickedData.selectedFile, fs.realpathSync(programPath)); assert.equal(pickedData.requestedKind, 'file')
  const refused = await fetch(base + '/local-programs?directory=' + encodeURIComponent(path.join(dir, 'id_key'))); assert.equal(refused.status, 422); assert.equal((await refused.json()).error.code, 'PROGRAM_NOT_SUPPORTED')
  const programsMissing = await fetch(base + '/local-programs?directory=' + encodeURIComponent(path.join(dir, 'absent.exe'))); assert.equal(programsMissing.status, 404); assert.equal((await programsMissing.json()).error.code, 'DIRECTORY_NOT_FOUND')
})
test('successful connections at one frozen clock keep a strictly increasing recent order and clear-recent resets it', async t => {
  const hostKey = utils.parseKey(utils.generateKeyPairSync('ed25519').public).getPublicSSH(); const frozen = new Date('2026-12-24T07:00:00.000Z'); let connects = 0;
  const fakeClient = () => { const client = new EventEmitter(); client.connect = config => { connects++; queueMicrotask(() => config.hostVerifier(hostKey) ? client.emit('ready') : client.emit('error', Object.assign(new Error('unknown key'), { level:'handshake' }))) }; client.end = () => queueMicrotask(() => client.emit('close')); client.destroy = () => {}; return client };
  const { service } = fixture(t, { clock:() => frozen, sshClientFactory:fakeClient });
  const a = await service.saveHost(hostDraft({ name:'A', credential:{ mode:'set', value:'a-pass' } })); const b = await service.saveHost(hostDraft({ name:'B', credential:{ mode:'set', value:'b-pass' } }));
  await assert.rejects(service.connect({ id:a.id }), { code:'HOST_KEY_UNKNOWN' }); const challenge = [...service.getSessions()]; assert.equal(challenge.length,0);
  // Retrieve the pending challenge id through a failed result to explicitly trust this fingerprint.
  let pending = null; try { await service.connect({ id:a.id }) } catch (error) { pending = error.details.challengeId }; assert.ok(pending); await service.trustHostKey({ challengeId:pending });
  const first = await service.connect({ id:a.id }); const second = await service.connect({ id:b.id }); const third = await service.connect({ id:a.id });
  assert.ok(connects >= 4); assert.deepEqual([first.connectedAt,second.connectedAt,third.connectedAt], ['2026-12-24T07:00:00.000Z','2026-12-24T07:00:00.001Z','2026-12-24T07:00:00.002Z']);
  assert.equal(first.sessionId === second.sessionId || second.sessionId === third.sessionId,false); assert.equal(first.port,2222); assert.equal(first.terminal.encoding,'utf-8');
  const ranked = (await service.bootstrap()).hosts.filter(h => !h.deletedAt && h.lastConnectAt).sort((x,y) => y.lastConnectAt.localeCompare(x.lastConnectAt)).map(h => h.name); assert.deepEqual(ranked,['A','B']);
  assert.deepEqual(await service.clearRecent(), { cleared:2 }); assert.ok((await service.bootstrap()).hosts.every(h => h.lastConnectAt === null));
});
