import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import ssh2 from 'ssh2'
import { openShellDockStore, DB_FILE } from '../src/host/storage.js'
import { createConnectionService, connectionInternals } from '../src/host/connections.js'
import { createApiHandler } from '../src/host/api.js'

const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private
const keyBlob = ssh2.utils.parseKey(hostKey).getPublicSSH()
const changedBlob = ssh2.utils.parseKey(ssh2.utils.generateKeyPairSync('ed25519').private).getPublicSSH()
const password = 'temporary-secret-never-persist-081'
const quick = (overrides = {}) => ({ quickTarget:'alice@example.test:22', password, attemptId:crypto.randomUUID(), transferKey:'quick-tab', ...overrides })

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-stage08-'))
  const store = openShellDockStore({ dataDir:dir })
  const state = { clients:[], auth:[], key:keyBlob, hold:false, vaultCalls:0 }
  const factory = () => {
    const client = new EventEmitter()
    client.end = client.destroy = () => { if (!client.closed) { client.closed = true; queueMicrotask(() => client.emit('close')) } }
    client.connect = config => {
      state.clients.push(client)
      client.verify = config.hostVerifier
      client.finish = () => {
        if (client.closed) return
        if (!config.hostVerifier(state.key)) return client.emit('error', new Error('verification refused'))
        state.auth.push({ username:config.username, password:config.password })
        if (config.password !== password) return client.emit('error', Object.assign(new Error('authentication refused'), { level:'client-authentication' }))
        client.emit('ready')
      }
      if (!state.hold) queueMicrotask(client.finish)
    }
    return client
  }
  const service = createConnectionService({ store, getCredentials:() => { state.vaultCalls++; throw new Error('vault must not load') }, sshClientFactory:factory, keepaliveFactory:() => ({ start() {}, stop() {} }), readyTimeout:3000, ...options })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dir, { recursive:true, force:true }) })
  return { store, service, state, dir }
}
async function challenge(service, request = quick()) {
  let details
  await assert.rejects(service.connect(request), error => { details = error.details; return error.code === 'HOST_KEY_UNKNOWN' && error.status === 409 && details.temporary === true })
  return details.challengeId
}
function known(store, blob = keyBlob, address = 'example.test', port = 22) {
  const key = connectionInternals.parseKeyBlob(blob)
  store.db.prepare('INSERT INTO known_hosts(address,port,algorithm,fingerprint,first_seen_at) VALUES(?,?,?,?,?)').run(address, port, key.algorithm, key.fingerprint, new Date().toISOString())
}

test('quick connect rejects mixed, malformed and unsupported input before network or vault access', async t => {
  const { service, store, state } = fixture(t)
  for (const request of [quick({ id:crypto.randomUUID() }), quick({ id:null }), quick({ authType:'privateKey' }), quick({ passphrase:'ignored' }), quick({ options:{ proxy:{ mode:'http' } } }), quick({ transferKey:'invalid:key' })]) {
    await assert.rejects(service.connect(request), { code:'INVALID_QUICK_CONNECT' })
  }
  for (const target of ['alice:embedded-secret@example.test', 'ssh://alice@example.test', 'alice@example.test;whoami', 'alice@host:0', 'alice@host:65536', 'alice@host name', '', null, {}]) {
    await assert.rejects(service.connect(quick({ quickTarget:target })), error => error.code === 'INVALID_QUICK_TARGET' && !error.message.includes('embedded-secret'))
  }
  for (const value of ['', null, 123]) await assert.rejects(service.connect(quick({ password:value })), { code:'PASSWORD_REQUIRED' })
  await assert.rejects(service.connect(quick({ password:'x'.repeat(8193) })), { code:'INVALID_CREDENTIAL' })
  await assert.rejects(service.connect(quick({ attemptId:'bad' })), { code:'INVALID_ATTEMPT' })
  assert.equal(state.clients.length, 0)
  assert.equal(state.vaultCalls, 0)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM hosts').get().n, 0)
})

test('unknown quick target requires single-use consent without changing catalogue, secrets or known hosts', async t => {
  const { service, store, state, dir } = fixture(t)
  const events = []; service.onSessionEvent(event => events.push(event))
  const challengeId = await challenge(service)
  assert.equal(state.auth.length, 0)
  assert.deepEqual(service.listKnownHosts(), [])
  assert.throws(() => service.trustHostKey({ challengeId }), { code:'HOST_KEY_CHALLENGE_INVALID' })
  const session = await service.connect(quick({ challengeId }))
  assert.equal(session.temporary, true)
  assert.equal(session.hostId, null)
  assert.equal(session.title, 'alice@example.test:22')
  assert.equal(session.execEnabled, false)
  assert.deepEqual(session.proxy, { mode:'direct' })
  assert.deepEqual(session.jumps, [])
  assert.equal(service.isExecEnabled(session.sessionId), false)
  assert.equal(service.getSessionHostId(session.sessionId), null)
  assert.ok(service.getSessionClient(session.sessionId))
  assert.equal(state.auth.length, 1)
  assert.equal(state.vaultCalls, 0)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM hosts').get().n, 0)
  assert.deepEqual(service.listKnownHosts(), [])
  assert.ok(!JSON.stringify(service.getSessions()).includes(password))
  assert.ok(!JSON.stringify(events).includes(password))
  assert.ok(!fs.readFileSync(path.join(dir, DB_FILE)).includes(Buffer.from(password)))
  assert.equal(events[0].temporary, true)
  await assert.rejects(service.connect(quick({ challengeId })), { code:'HOST_KEY_CHALLENGE_EXPIRED' })
  await service.disconnect({ sessionId:session.sessionId })
  assert.deepEqual(service.getSessions(), [])
  await challenge(service)
  assert.equal(state.auth.length, 1)
})

test('temporary consent is bound to username, address, port and tab and cannot be promoted to a saved host', async t => {
  const { service, state } = fixture(t)
  for (const changes of [{ quickTarget:'bob@example.test:22' }, { quickTarget:'alice@other.test:22' }, { quickTarget:'alice@example.test:23' }, { transferKey:'other-tab' }]) {
    const challengeId = await challenge(service)
    const count = state.clients.length
    await assert.rejects(service.connect(quick({ challengeId, ...changes })), { code:'HOST_KEY_CHALLENGE_INVALID' })
    assert.equal(state.clients.length, count)
    await assert.rejects(service.connect(quick({ challengeId })), { code:'HOST_KEY_CHALLENGE_EXPIRED' })
  }
  const challengeId = await challenge(service)
  await assert.rejects(service.connect({ id:crypto.randomUUID(), password, challengeId }), { code:'HOST_KEY_CHALLENGE_INVALID' })
  assert.equal(state.auth.length, 0)
})

test('expired temporary consent is rejected both before connection and if it expires during handshake', async t => {
  const { service, state } = fixture(t)
  let stamp = Date.now(); t.mock.method(Date, 'now', () => stamp)
  const challengeId = await challenge(service)
  stamp += 10 * 60 * 1000
  await assert.rejects(service.connect(quick({ challengeId })), { code:'HOST_KEY_CHALLENGE_EXPIRED' })
  const next = await challenge(service)
  state.hold = true
  const pending = service.connect(quick({ challengeId:next }))
  stamp += 10 * 60 * 1000
  state.clients.at(-1).finish()
  await assert.rejects(pending, { code:'HOST_KEY_CHALLENGE_EXPIRED' })
  assert.equal(state.auth.length, 0)
})

test('accepted temporary trust stays pinned within its live transport after challenge expiry', async t => {
  const { service, state } = fixture(t)
  let stamp = Date.now(); t.mock.method(Date, 'now', () => stamp)
  const challengeId = await challenge(service)
  await service.connect(quick({ challengeId }))
  stamp += 10 * 60 * 1000
  assert.equal(state.clients.at(-1).verify(keyBlob), true)
  assert.equal(state.clients.at(-1).verify(changedBlob), false)
  await assert.rejects(service.connect(quick({ challengeId })), { code:'HOST_KEY_CHALLENGE_EXPIRED' })
})

test('temporary consent refuses a different presented key before credentials are sent', async t => {
  const { service, state } = fixture(t)
  const challengeId = await challenge(service)
  state.key = changedBlob
  await assert.rejects(service.connect(quick({ challengeId })), error => error.code === 'HOST_KEY_CHANGED' && error.details.oldKey.fingerprint !== error.details.newKey.fingerprint)
  assert.equal(state.auth.length, 0)
  assert.deepEqual(service.listKnownHosts(), [])
})

test('existing known-host records protect temporary connections and are never changed', async t => {
  const { service, state, store } = fixture(t)
  known(store)
  const before = service.listKnownHosts()
  const session = await service.connect(quick())
  assert.equal(session.temporary, true)
  state.key = changedBlob
  await assert.rejects(service.connect(quick()), { code:'HOST_KEY_CHANGED' })
  assert.equal(state.auth.length, 1)
  assert.deepEqual(service.listKnownHosts(), before)
  assert.equal(state.vaultCalls, 0)
})

test('temporary connections honor known-host DNS and IPv6 equivalent spellings and reject conflicting duplicates', async t => {
  const { service, store, state } = fixture(t)
  known(store, keyBlob, 'EXAMPLE.TEST.')
  known(store, keyBlob, '[2001:0DB8:0000:0000:0000:0000:0000:0001]')
  assert.equal((await service.connect(quick())).temporary, true)
  assert.equal((await service.connect(quick({ quickTarget:'alice@[2001:db8::1]:22' }))).temporary, true)
  known(store, changedBlob, 'example.test')
  await assert.rejects(service.connect(quick()), { code:'HOST_KEY_CHANGED' })
  state.key = changedBlob
  await assert.rejects(service.connect(quick({ quickTarget:'alice@[2001:db8::1]:22' })), { code:'HOST_KEY_CHANGED' })
  assert.equal(state.auth.length, 2)
  assert.equal(service.listKnownHosts().length, 3)
})

test('known targets still reject invalid or expired consent without starting a handshake', async t => {
  const { service, store, state } = fixture(t)
  known(store)
  await assert.rejects(service.connect(quick({ challengeId:'bad' })), { code:'HOST_KEY_CHALLENGE_INVALID' })
  await assert.rejects(service.connect(quick({ challengeId:crypto.randomUUID() })), { code:'HOST_KEY_CHALLENGE_EXPIRED' })
  assert.equal(state.clients.length, 0)
  assert.equal(state.auth.length, 0)
})

test('a known-host record added after temporary consent cannot be bypassed', async t => {
  const { service, state, store } = fixture(t)
  const challengeId = await challenge(service)
  known(store, changedBlob)
  await assert.rejects(service.connect(quick({ challengeId })), { code:'HOST_KEY_CHANGED' })
  assert.equal(state.auth.length, 0)
  assert.equal(service.listKnownHosts()[0].fingerprint, connectionInternals.parseKeyBlob(changedBlob).fingerprint)
})

test('failed password authentication consumes temporary consent and leaves no session or persistence', async t => {
  const { service, state, store } = fixture(t)
  const challengeId = await challenge(service)
  await assert.rejects(service.connect(quick({ challengeId, password:'wrong' })), { code:'SSH_AUTH_FAILED' })
  await assert.rejects(service.connect(quick({ challengeId })), { code:'HOST_KEY_CHALLENGE_EXPIRED' })
  assert.deepEqual(service.getSessions(), [])
  assert.deepEqual(service.listKnownHosts(), [])
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM hosts').get().n, 0)
  assert.equal(state.vaultCalls, 0)
})

test('temporary transfer owners reconnect only to the same target and never adopt saved-host owners', async t => {
  const { service, store } = fixture(t)
  known(store)
  const first = await service.connect(quick())
  const owner = service.getTransferOwner(first.sessionId)
  await service.disconnect({ sessionId:first.sessionId })
  const different = await service.connect(quick({ quickTarget:'bob@example.test:22' }))
  assert.notEqual(service.getTransferOwner(different.sessionId), owner)
  assert.equal(service.getTransferConnection(owner), null)
  const same = await service.connect(quick())
  assert.equal(service.getTransferOwner(same.sessionId), owner)
  assert.equal(service.getTransferConnection(owner).sessionId, same.sessionId)
  const saved = await service.saveHost({ name:'saved', address:'example.test', port:22, username:'alice', authType:'password', credential:{ mode:'none' } })
  const ordinary = await service.connect({ id:saved.id, password, transferKey:'quick-tab' })
  assert.equal(service.getTransferOwner(ordinary.sessionId), 'quick-tab')
  assert.notEqual(service.getTransferOwner(ordinary.sessionId), owner)
  assert.equal(service.getTransferConnection(owner).sessionId, same.sessionId)
  assert.ok(store.db.prepare('SELECT last_connect_at FROM hosts WHERE id=?').get(saved.id).last_connect_at)
})

test('saved-host trust and saved password resolution retain their existing behavior', async t => {
  let reads = 0
  const vault = { available:() => true, read:async () => { reads++; return { payload:{ authType:'password', secret:password } } } }
  const { service, state, store } = fixture(t, { vault })
  const saved = await service.saveHost({ name:'ordinary', address:'example.test', port:22, username:'alice', authType:'password', credential:{ mode:'none' } })
  let challengeId
  await assert.rejects(service.connect({ id:saved.id }), error => { challengeId = error.details?.challengeId; return error.code === 'HOST_KEY_UNKNOWN' && !error.details.temporary })
  assert.equal(reads, 1)
  assert.equal(state.auth.length, 0)
  service.trustHostKey({ challengeId })
  const session = await service.connect({ id:saved.id })
  assert.equal(reads, 2)
  assert.equal(session.hostId, saved.id)
  assert.equal(session.temporary, undefined)
  assert.equal(session.execEnabled, true)
  assert.equal(service.listKnownHosts().length, 1)
  assert.ok(store.db.prepare('SELECT last_connect_at FROM hosts WHERE id=?').get(saved.id).last_connect_at)
})

test('POST hosts/connect accepts temporary requests and returns redacted errors and session data', async t => {
  const { service, store } = fixture(t)
  const api = createApiHandler({ store, connections:service, editor:{ dispose() {} } })
  t.after(() => api.dispose())
  const post = async body => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]); req.method = 'POST'; req.url = '/shelldock/api/hosts/connect'; req.headers = { 'content-type':'application/json' }
    const response = { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
    await api(req, response)
    return response
  }
  const first = await post(quick())
  assert.equal(first.status, 409)
  assert.equal(first.body.error.code, 'HOST_KEY_UNKNOWN')
  const opened = await post(quick({ challengeId:first.body.error.details.challengeId }))
  assert.equal(opened.status, 200)
  assert.equal(opened.body.session.hostId, null)
  assert.equal(opened.body.session.temporary, true)
  assert.ok(!JSON.stringify(opened.body).includes(password))
  const invalid = await post(quick({ id:crypto.randomUUID() }))
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error.code, 'INVALID_QUICK_CONNECT')
  assert.ok(!JSON.stringify(invalid.body).includes(password))
})

test('cancel-before-dispatch, cancel-in-flight and service disposal apply to temporary sessions', async t => {
  const { service, store, state } = fixture(t)
  known(store)
  const attemptId = crypto.randomUUID()
  await service.cancel({ attemptId })
  await assert.rejects(service.connect(quick({ attemptId })), { code:'CONNECT_CANCELLED' })
  assert.equal(state.clients.length, 0)
  state.hold = true
  const inFlight = crypto.randomUUID()
  const pending = service.connect(quick({ attemptId:inFlight }))
  await service.cancel({ attemptId:inFlight })
  await assert.rejects(pending, { code:'CONNECT_CANCELLED' })
  assert.equal(state.auth.length, 0)
  state.hold = false
  const live = await service.connect(quick())
  assert.ok(service.getSessionClient(live.sessionId))
  await service.dispose()
  assert.deepEqual(service.getSessions(), [])
  await assert.rejects(service.connect(quick()), { code:'SERVICE_DISPOSED' })
})

test('real SSH loopback sends no authentication before consent and keeps temporary login ephemeral', async t => {
  const clients = new Set(); const auth = []
  const server = new ssh2.Server({ hostKeys:[hostKey] }, client => {
    clients.add(client); client.on('error', () => {}); client.on('close', () => clients.delete(client))
    client.on('authentication', ctx => {
      auth.push(ctx.method)
      if (ctx.method === 'password' && ctx.username === 'alice' && ctx.password === password) ctx.accept()
      else ctx.reject(['password'])
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => { for (const client of clients) { client.end?.(); client.destroy?.() } server.close(resolve) }))
  const { service, store, state } = fixture(t, { sshClientFactory:() => new ssh2.Client() })
  const request = quick({ quickTarget:`alice@127.0.0.1:${server.address().port}` })
  const challengeId = await challenge(service, request)
  assert.deepEqual(auth, [])
  const session = await service.connect({ ...request, attemptId:crypto.randomUUID(), challengeId })
  assert.ok(auth.includes('password'))
  assert.equal(session.hostId, null)
  assert.equal(session.temporary, true)
  assert.equal(session.execEnabled, false)
  assert.equal(state.vaultCalls, 0)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM hosts').get().n, 0)
  assert.deepEqual(service.listKnownHosts(), [])
  await service.disconnect({ sessionId:session.sessionId })
  const previousAuth = auth.length
  await challenge(service, request)
  assert.equal(auth.length, previousAuth)
})
