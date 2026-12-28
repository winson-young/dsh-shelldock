import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import ssh2 from 'ssh2'
import { createKeepalive } from '../src/host/keepalive.js'
import { createConnectionService } from '../src/host/connections.js'
import { openShellDockStore } from '../src/host/storage.js'

function fakeClient() {
  const client = new EventEmitter()
  client._callbacks = []
  client.sent = 0
  client._protocol = { ping() { client.sent++ } }
  client.connect = () => client.emit('ready')
  // Intentionally no close event: timeout must not wait for the transport.
  client.destroy = () => { client.destroyed = true }
  return client
}

test('SES-06: first probe at 30s, three 15s deadlines; shorter intervals also cap each deadline', t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  for (const intervalMs of [30000, 5000]) {
    const client = fakeClient()
    const timeouts = []
    const heartbeat = createKeepalive({ client, intervalMs, onTimeout:event => timeouts.push(event) })
    assert.equal(heartbeat.start(), true)
    assert.equal(heartbeat.start(), false)
    t.mock.timers.tick(intervalMs - 1)
    assert.equal(client.sent, 0)
    t.mock.timers.tick(1)
    for (let round = 1; round <= 3; ++round) {
      t.mock.timers.tick(Math.min(15000, intervalMs) - 1)
      assert.equal(client.sent, round)
      assert.equal(heartbeat.state().failures, round - 1)
      assert.deepEqual(timeouts, [])
      t.mock.timers.tick(1)
    }
    assert.deepEqual(timeouts, [{ failures:3 }])
    assert.equal(heartbeat.state().active, false)
    client._callbacks.shift()(false)
    t.mock.timers.tick(60000)
    assert.equal(client.sent, 3)
    assert.equal(timeouts.length, 1)
  }
})

test('SES-06: preserve ssh2 global request FIFO and reset misses for either reply, not a close error', t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  const client = fakeClient()
  const responses = []
  client._callbacks.push(value => responses.push(value))
  const heartbeat = createKeepalive({ client, intervalMs:1000 })
  heartbeat.start()
  t.mock.timers.tick(1000)
  t.mock.timers.tick(1000)
  client._callbacks.push(value => responses.push(value))
  client._callbacks.shift()(false)
  assert.equal(heartbeat.state().failures, 1)
  client._callbacks.shift()(true)
  assert.equal(heartbeat.state().failures, 0)
  client._callbacks.shift()(false)
  client._callbacks.shift()(true)
  assert.deepEqual(responses, [false, true])
  t.mock.timers.tick(1000)
  client._callbacks.shift()(false)
  assert.equal(heartbeat.state().waiting, false)
  t.mock.timers.tick(1000)
  client._callbacks.shift()(new Error('No response from server'))
  assert.equal(heartbeat.state().waiting, true)
  heartbeat.stop()
  t.mock.timers.tick(10000)
  assert.equal(client.sent, 4)
})

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-keepalive-'))
  const store = openShellDockStore({ dataDir:dir })
  const vault = { available:() => true, describe:async () => ({ configured:true }), read:async () => ({ payload:{ authType:'password', secret:'local-test' } }) }
  const service = createConnectionService({ store, vault, ...overrides })
  t.after(async () => {
    await service.dispose()
    store.close()
    fs.rmSync(dir, { recursive:true, force:true })
  })
  return service
}

function host(name, port, keepaliveSeconds, jump = null) {
  return { name, address:'127.0.0.1', port, username:name, authType:'password', credential:{ mode:'none' },
    options:{ terminal:{ keepaliveSeconds }, exec:{ enabled:false }, jump:{ hostId:jump?.id ?? null } } }
}

test('LINK-05: only a successful target session notifies listeners, with live lookups during the callback', async t => {
  const clients = []
  const service = fixture(t, { sshClientFactory:() => {
    const client = fakeClient()
    client.forwardOut = (address, port, dest, destPort, done) => done(null, {})
    if (clients.length === 1) client.connect = () => client.emit('error', Object.assign(new Error('denied'), { level:'client-authentication' }))
    clients.push(client)
    return client
  } })
  const jump = await service.saveHost(host('jump', 22, 0))
  const target = await service.saveHost(host('target', 2222, 0, jump))
  const events = []
  service.onSessionEvent(event => events.push({
    event, hostId:service.getSessionHostId(event.sessionId), client:service.getSessionClient(event.sessionId)
  }))
  await assert.rejects(service.connect({ id:target.id }), { code:'SSH_AUTH_FAILED' })
  assert.deepEqual(events, [])
  const session = await service.connect({ id:target.id })
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].event, { type:'session', status:'connected', sessionId:session.sessionId, hostId:target.id, at:session.connectedAt })
  assert.equal(events[0].hostId, target.id)
  assert.equal(events[0].client, clients.at(-1))
})

test('SES-06: timeout removes a live session immediately, even without close; stale callbacks cannot affect reconnect', async t => {
  const service = fixture(t, { sshClientFactory:fakeClient })
  const target = await service.saveHost(host('direct', 22, 1))
  t.mock.timers.enable({ apis:['setTimeout'] })
  const events = []
  service.onSessionEvent(event => events.push(event))
  const first = await service.connect({ id:target.id })
  const client = service.getSessionClient(first.sessionId)
  for (let i = 0; i < 3; ++i) t.mock.timers.tick(1000)
  assert.equal(service.getSessions().length, 1)
  t.mock.timers.tick(1000)
  assert.equal(client.destroyed, true)
  assert.deepEqual(service.getSessions(), [])
  assert.equal(events[1].reason, 'keepalive-timeout')
  assert.equal(events[1].sessionId, first.sessionId)
  const next = await service.connect({ id:target.id })
  client._callbacks.shift()(true)
  client.emit('close')
  assert.deepEqual(events.map(event => event.status), ['connected', 'disconnected', 'connected'])
  assert.equal(events[2].sessionId, next.sessionId)
  const replacement = service.getSessionClient(next.sessionId)
  await service.disconnect(next)
  t.mock.timers.tick(10000)
  assert.equal(replacement.sent, 0)
})

for (const cause of ['timeout', 'cancel', 'dispose']) {
  test(`SES-06: ${cause} during jump forwarding aborts the unfinished connection and releases the chain`, async t => {
    const client = fakeClient()
    const forwarding = Promise.withResolvers()
    client.forwardOut = () => forwarding.resolve()
    const service = fixture(t, { sshClientFactory:() => client })
    const jump = await service.saveHost(host('jump', 22, 1))
    const target = await service.saveHost(host('target', 2222, 5, jump))
    t.mock.timers.enable({ apis:['setTimeout'] })
    const pending = service.connect({ id:target.id })
    await forwarding.promise
    if (cause === 'cancel') await service.cancel({ hostId:target.id })
    else if (cause === 'dispose') await service.dispose()
    else for (let i = 0; i < 4; ++i) t.mock.timers.tick(1000)
    await assert.rejects(pending, { code:cause === 'timeout' ? 'SSH_TIMEOUT' : 'CONNECT_CANCELLED' })
    assert.equal(client.destroyed, true)
    assert.deepEqual(service.getSessions(), [])
    t.mock.timers.tick(10000)
    assert.equal(client.sent, cause === 'timeout' ? 3 : 0)
  })
}

test('SES-06: loopback ssh2 captures per-hop keepalive, disabled host stays quiet, three dropped replies disconnect the chain', { timeout:20000 }, async t => {
  const requests = { jump:[], target:[], disabled:[] }
  const peers = new Set()
  const channelRequests = []
  const key = ssh2.utils.generateKeyPairSync('ed25519').private
  const server = new ssh2.Server({ hostKeys:[key] }, peer => {
    peers.add(peer)
    peer.on('close', () => peers.delete(peer))
    peer.on('error', () => {}) // First connection ends at the TOFU prompt.
    let role
    peer.on('authentication', ctx => {
      if (ctx.method !== 'password' || ctx.password !== 'local-test' || !Object.hasOwn(requests, ctx.username)) return ctx.reject(['password'])
      role = ctx.username
      ctx.accept()
    })
    peer.on('session', (_, reject) => { channelRequests.push(role); reject() })
    peer.on('tcpip', (accept, reject, info) => {
      if (role !== 'jump' || info.destIP !== '127.0.0.1' || info.destPort !== server.address().port) return reject()
      const channel = accept()
      const socket = net.connect(server.address().port, '127.0.0.1')
      socket.on('error', () => channel.destroy())
      channel.on('error', () => socket.destroy())
      channel.on('close', () => socket.destroy())
      channel.pipe(socket).pipe(channel)
    })
    // ssh2 does not expose keepalive on its public request event. Observe the
    // decoded wire request and suppress only the jump replies after two cycles.
    peer._protocol._handlers.GLOBAL_REQUEST = (protocol, name, wantReply) => {
      requests[role].push({ name, wantReply })
      if (role === 'jump' && requests.jump.length > 2) return
      if (requests[role].length % 2) protocol.requestFailure()
      else protocol.requestSuccess()
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => {
    for (const peer of peers) peer._sock.destroy()
    server.close(resolve)
  }))
  const { port } = server.address()
  const service = fixture(t)
  const disabled = await service.saveHost(host('disabled', port, 0))
  const jump = await service.saveHost(host('jump', port, 1))
  const target = await service.saveHost(host('target', port, 1, jump))
  await assert.rejects(service.connect({ id:disabled.id }), error => {
    assert.equal(error.code, 'HOST_KEY_UNKNOWN')
    service.trustHostKey({ challengeId:error.details.challengeId })
    return true
  })
  const quiet = await service.connect({ id:disabled.id })
  const opened = await service.connect({ id:target.id })
  const lost = await new Promise(resolve => service.onSessionEvent(resolve))
  assert.equal(lost.sessionId, opened.sessionId)
  assert.equal(lost.reason, 'keepalive-timeout')
  assert.equal(lost.status, 'disconnected')
  assert.deepEqual(service.getSessions(), [quiet])
  assert.equal(requests.jump.length, 5)
  assert.ok(requests.target.length >= 3)
  for (const request of [...requests.jump, ...requests.target]) assert.deepEqual(request, { name:'keepalive@openssh.com', wantReply:true })
  assert.deepEqual(requests.disabled, [])
  assert.deepEqual(channelRequests, [])
})
