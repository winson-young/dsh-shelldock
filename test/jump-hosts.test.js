import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import ssh2 from 'ssh2'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { createKeepalive } from '../src/host/keepalive.js'
const { utils } = ssh2
class MemoryCredentials {
  constructor() { this.records = new Map() }
  async readRecord(key) { return this.records.has(key) ? structuredClone(this.records.get(key)) : undefined }
  async describeRecord(key) { const record = this.records.get(key); return { configured: !!record, ...(record ? { kind: record.kind } : {}), writable: true } }
  async modifyRecord(key, update) { const next = await update(this.records.has(key) ? structuredClone(this.records.get(key)) : undefined); if (next !== undefined) this.records.set(key, structuredClone(next)) }
  async deleteRecord(key) { this.records.delete(key) }
}
// ssh2 1.17 can very rarely produce an OpenSSH public line that its own parser rejects; retry only the test key generation.
const keyPair = () => { for (let attempt = 0; attempt < 32; attempt++) { const pair = utils.generateKeyPairSync('ed25519'); const parsed = utils.parseKey(pair.public); if (parsed && !(parsed instanceof Error) && !Array.isArray(parsed) && typeof parsed.getPublicSSH === 'function') return { public: parsed.getPublicSSH(), private: pair.private }; } throw new Error('Unable to generate a parseable ssh2 fixture key'); }
class FakeNetwork {
  constructor() { this.keys = { outer:keyPair().public, inner:keyPair().public, target:keyPair().public, replacement:keyPair().public }; this.byAddress = { outer:'outer.bastion.test', inner:'inner.bastion.test', target:'target.internal.test' }; this.nameByAddress = Object.fromEntries(Object.entries(this.byAddress).map(([name,address]) => [address,name])); this.created = []; this.connectCalls = []; this.authLog = []; this.forwards = [] }
  rotate(name) { this.keys[name] = this.keys.replacement }
  factory = () => {
    const network = this; const client = new EventEmitter(); const name = client._name = null
    client.forwardOut = (sourceAddress, sourcePort, destinationHost, destinationPort, callback) => { const caller = network.nameByAddress[client.config.host]; const record = { caller, destinationHost, destinationPort, sourceAddress, sourcePort }; network.forwards.push(record); const stream = { destroyed:false, destroy() { this.destroyed = true } }; record.stream = stream; queueMicrotask(() => client.closed ? callback(new Error('forward closed')) : callback(null, stream)) }
    client.connect = config => { const name = network.nameByAddress[config.host]; client.config = config; client.name = name; network.connectCalls.push({ name, address:config.host, hasSock:!!config.sock, keepaliveInterval:config.keepaliveInterval }); queueMicrotask(() => { if (client.closed) return; let ok = false; try { ok = config.hostVerifier(network.keys[name]) } catch {} if (!ok) { const error = new Error('Host denied'); error.level = 'handshake'; client.emit('error', error); return } const expected = { outer:'outer-secret', inner:'inner-secret', target:'target-secret' }[name]; network.authLog.push({ name, password:config.password, hasSock:!!config.sock }); if (config.password !== expected) { const error = new Error('All configured authentication methods failed'); error.level = 'client-authentication'; client.emit('error', error); return } client.emit('ready') }) }
    const shutdown = () => { if (client.closed) return; client.closed = true; queueMicrotask(() => client.emit('close')) }
    client.end = () => { client.endCalls = (client.endCalls || 0) + 1; shutdown() }; client.destroy = () => { client.destroyCalls = (client.destroyCalls || 0) + 1; shutdown() }
    network.created.push(client); return client
  }
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-jump-')); const store = openShellDockStore({ dataDir:dir }); const credentials = new MemoryCredentials(); const network = new FakeNetwork(); let tick = Date.parse('2026-12-24T08:00:00.000Z'); const clock = () => new Date(tick++)
  const keepaliveFactory = args => { args.client.intervalMs = args.intervalMs; return createKeepalive(args) }
  const service = createConnectionService({ store, getCredentials:() => credentials, clock, sshClientFactory:network.factory, readyTimeout:1000, keepaliveFactory })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive:true, force:true }) }); return { store, credentials, network, service }
}
const draft = (name, address, overrides = {}) => ({ name, address, port:22, username:'ops', note:'', folderId:null, authType:'password', credential:{ mode:'none' }, ...overrides })
test('jump references reject missing targets, self-reference and indirect cycles without consuming credentials or incrementing revisions', async t => {
  const { service, credentials } = fixture(t); const outer = await service.saveHost(draft('Outer', 'outer.bastion.test'))
  const inner = await service.saveHost(draft('Inner', 'inner.bastion.test', { options:{ jump:{ hostId:outer.id } } })); assert.equal(inner.options.jump.hostId, outer.id)
  const leaf = await service.saveHost(draft('Leaf', 'target.internal.test', { options:{ jump:{ hostId:inner.id } } })); assert.equal(leaf.options.jump.hostId, inner.id)
  const rev = outer.revision; await assert.rejects(service.saveHost(draft('Outer', 'outer.bastion.test', { id:outer.id, baseRevision:rev, options:{ jump:{ hostId:leaf.id } } })), error => error.code === 'JUMP_CYCLE' && error.status === 409 && error.details.field === 'jumpHostId')
  assert.equal((await service.bootstrap()).hosts.find(host => host.id === outer.id).revision, rev)
  await assert.rejects(service.saveHost(draft('Outer', 'outer.bastion.test', { id:outer.id, baseRevision:rev, options:{ jump:{ hostId:outer.id } } })), { code:'JUMP_CYCLE' })
  await assert.rejects(service.saveHost(draft('Leaf', 'target.internal.test', { id:leaf.id, baseRevision:leaf.revision, options:{ jump:{ hostId:'00000000-0000-4000-8000-000000000000' } } })), { code:'JUMP_HOST_UNAVAILABLE', status:422 })
  await assert.rejects(service.saveHost(draft('Leaf', 'target.internal.test', { id:leaf.id, baseRevision:leaf.revision, options:{ jump:{ hostId:leaf.id } } })), { code:'JUMP_CYCLE' })
  const copy = await service.saveHost(draft('Leaf copy', 'target.internal.test', { id:leaf.id, saveAsNew:true, options:{ jump:{ hostId:inner.id } } })); assert.equal(copy.options.jump.hostId, inner.id)
  const ref = { id:inner.id, baseRevision:inner.revision }
  const { dependents } = await service.previewDelete(ref)
  const removed = await service.deleteHost({ ...ref, dependents }); assert.equal(removed.id, inner.id)
  await assert.rejects(service.saveHost(draft('Leaf', 'target.internal.test', { id:leaf.id, baseRevision:leaf.revision, options:{ jump:{ hostId:inner.id } } })), { code:'JUMP_HOST_UNAVAILABLE', status:422 })
  await assert.rejects(service.saveHost(draft('Leaf', 'target.internal.test', { id:leaf.id, baseRevision:leaf.revision, options:{ jump:{ hostId:'not-a-host-id' } } })), { code:'INVALID_TERMINAL_OVERRIDE', details:{ field:'jumpHostId' } })
  assert.equal(credentials.records.size, 0); assert.equal((await service.bootstrap()).hosts.find(host => host.id === leaf.id).revision, leaf.revision)
})
test('three-host jump chain authenticates each saved identity, verifies each own fingerprint, forwards in order and releases every client', async t => {
  const { service, credentials, network } = fixture(t)
  const outer = await service.saveHost(draft('Outer Jump', network.byAddress.outer, { credential:{ mode:'set', value:'outer-secret' } }))
  const inner = await service.saveHost(draft('Inner Jump', network.byAddress.inner, { credential:{ mode:'set', value:'inner-secret' }, options:{ terminal:{ keepaliveSeconds:0 }, jump:{ hostId:outer.id } } }))
  const target = await service.saveHost(draft('Protected Target', network.byAddress.target, { options:{ terminal:{ keepaliveSeconds:60 }, jump:{ hostId:inner.id } } }))
  const unknownOuter = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error)
  assert.equal(unknownOuter.code, 'HOST_KEY_UNKNOWN'); assert.equal(unknownOuter.details.hopName, 'Outer Jump'); assert.match(unknownOuter.message, /跳板“Outer Jump”/); assert.deepEqual(network.authLog, []); assert.equal(network.connectCalls.length, 1); assert.equal(network.connectCalls[0].name, 'outer')
  const trustedOuter = await service.trustHostKey({ challengeId:unknownOuter.details.challengeId }); assert.equal(trustedOuter.address, network.byAddress.outer)
  const unknownInner = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error)
  assert.equal(unknownInner.code, 'HOST_KEY_UNKNOWN'); assert.equal(unknownInner.details.hopName, 'Inner Jump'); assert.deepEqual(network.authLog.map(entry => entry.name), ['outer']); assert.deepEqual(network.connectCalls.slice(-2).map(call => call.name), ['outer','inner']); assert.equal(network.connectCalls.at(-1).hasSock, true)
  const trustedInner = await service.trustHostKey({ challengeId:unknownInner.details.challengeId }); assert.equal(trustedInner.address, network.byAddress.inner)
  const unknownTarget = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error)
  assert.equal(unknownTarget.code, 'HOST_KEY_UNKNOWN'); assert.equal(unknownTarget.details.hopName, undefined); assert.deepEqual(network.authLog.slice(-2).map(entry => entry.name), ['outer','inner']); assert.deepEqual(network.connectCalls.slice(-3).map(call => call.name), ['outer','inner','target'])
  await service.trustHostKey({ challengeId:unknownTarget.details.challengeId })
  const opened = await service.connect({ id:target.id, password:'target-secret' }); const successful = network.connectCalls.slice(-3)
  assert.deepEqual(successful, [{ name:'outer', address:network.byAddress.outer, hasSock:false, keepaliveInterval:undefined }, { name:'inner', address:network.byAddress.inner, hasSock:true, keepaliveInterval:undefined }, { name:'target', address:network.byAddress.target, hasSock:true, keepaliveInterval:undefined }])
  assert.deepEqual(network.created.slice(-3).map(client => client.intervalMs), [30000, 0, 60000])
  assert.deepEqual(network.authLog.slice(-3), [{ name:'outer', password:'outer-secret', hasSock:false }, { name:'inner', password:'inner-secret', hasSock:true }, { name:'target', password:'target-secret', hasSock:true }]); assert.deepEqual(network.forwards.slice(-2).map(link => [link.caller, link.destinationHost, link.destinationPort]), [['outer',network.byAddress.inner,22],['inner',network.byAddress.target,22]])
  assert.equal(opened.title, 'Protected Target'); assert.deepEqual(opened.jumps.map(hop => hop.name), ['Outer Jump','Inner Jump']); assert.equal(opened.terminal.keepaliveSeconds, 60); assert.equal(JSON.stringify(opened).includes('outer-secret'), false)
  assert.equal(service.listKnownHosts().length, 3); assert.deepEqual((await service.getSessions()).map(s => s.sessionId), [opened.sessionId]); assert.equal((await service.bootstrap()).hosts.find(host => host.id === target.id).lastConnectAt, opened.connectedAt)
  const activeClients = network.created.slice(-3); assert.equal(activeClients.every(client => !client.closed), true)
  assert.deepEqual(await service.disconnect({ sessionId:opened.sessionId }), { disconnected:true }); await new Promise(resolve => setImmediate(resolve)); assert.equal(activeClients.every(client => client.closed), true); assert.equal(service.getSessions().length, 0)
  network.rotate('inner'); const before = network.connectCalls.length; const authBefore = network.authLog.length; const changed = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error)
  assert.equal(changed.code, 'HOST_KEY_CHANGED'); assert.equal(changed.details.hopName, 'Inner Jump'); assert.equal(changed.details.oldKey.fingerprint.startsWith('SHA256:'), true); assert.equal(changed.details.newKey.fingerprint === changed.details.oldKey.fingerprint, false); assert.deepEqual(network.connectCalls.slice(before).map(call => call.name), ['outer','inner']); assert.deepEqual(network.authLog.slice(authBefore).map(entry => entry.name), ['outer']); assert.equal(service.getSessions().length, 0)
  assert.equal(credentials.records.get('shelldock/host-' + outer.id).payload.secret, 'outer-secret'); assert.equal(credentials.records.get('shelldock/host-' + inner.id).payload.secret, 'inner-secret'); assert.equal(credentials.records.size, 2)
})
test('missing jump credentials stop before creating the next hop, and disposing an active multi-hop session releases the entire chain', async t => {
  const { service, credentials, network } = fixture(t); const outer = await service.saveHost(draft('Outer Jump', network.byAddress.outer, { credential:{ mode:'set', value:'outer-secret' } })); const inner = await service.saveHost(draft('Inner Jump', network.byAddress.inner, { credential:{ mode:'set', value:'inner-secret' }, options:{ jump:{ hostId:outer.id } } })); const target = await service.saveHost(draft('Protected Target', network.byAddress.target, { options:{ jump:{ hostId:inner.id } } }))
  const outerChallenge = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error); assert.equal(outerChallenge.code, 'HOST_KEY_UNKNOWN'); await service.trustHostKey({ challengeId:outerChallenge.details.challengeId }); const innerChallenge = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error); assert.equal(innerChallenge.code, 'HOST_KEY_UNKNOWN'); await service.trustHostKey({ challengeId:innerChallenge.details.challengeId }); const targetChallenge = await service.connect({ id:target.id, password:'target-secret' }).catch(error => error); assert.equal(targetChallenge.code, 'HOST_KEY_UNKNOWN'); assert.equal(targetChallenge.details.hopName, undefined); await service.trustHostKey({ challengeId:targetChallenge.details.challengeId })
  const before = network.connectCalls.length; credentials.records.delete('shelldock/host-' + inner.id)
  await assert.rejects(service.connect({ id:target.id, password:'target-secret' }), error => error.code === 'PASSWORD_REQUIRED' && error.status === 422 && error.details.hopId === inner.id && /跳板“Inner Jump”/.test(error.message)); assert.deepEqual(network.connectCalls.slice(before).map(call => call.name), ['outer']); await new Promise(resolve => setImmediate(resolve)); assert.equal(network.created.at(-1).closed, true); assert.equal(service.getSessions().length, 0)
  credentials.records.set('shelldock/host-' + inner.id, { kind:'grant', payload:{ owner:'shelldock', authType:'password', secret:'inner-secret' } })
  const opened = await service.connect({ id:target.id, password:'target-secret' }); assert.equal(service.getSessions().length, 1); const chain = network.created.slice(-3); await service.dispose(); await new Promise(resolve => setImmediate(resolve)); assert.equal(chain.every(client => client.closed), true); assert.equal(service.getSessions().length, 0); await assert.rejects(service.connect({ id:target.id, password:'target-secret' }), { code:'SERVICE_DISPOSED', status:503 }); assert.ok(opened.sessionId)
})
