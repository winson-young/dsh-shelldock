import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import ssh2 from 'ssh2'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService, connectionInternals } from '../src/host/connections.js'
import { createTerminalService } from '../src/host/terminal.js'

async function fixture(t, { privateKey = false, legacy = false, encrypted = true } = {}) {
  const hostKey = crypto.generateKeyPairSync('rsa', { modulusLength:2048 }).privateKey.export({ type:'pkcs1', format:'pem' })
  const passphrase = 'generated-loopback-passphrase'
  const userKey = privateKey ? ssh2.utils.generateKeyPairSync('ed25519', encrypted ? { passphrase, cipher:'aes256-ctr', rounds:16 } : {}).private : null
  const userParsed = userKey ? ssh2.utils.parseKey(userKey, passphrase) : null
  const authMethods = [], configs = []
  const key = connectionInternals.parseKeyBlob(ssh2.utils.parseKey(hostKey).getPublicSSH())
  const clients = new Set()
  const server = new ssh2.Server({ hostKeys:[hostKey] }, client => {
    clients.add(client)
    client.setNoDelay(true)
    client.on('error', () => {})
    client.on('close', () => clients.delete(client))
    client.on('authentication', ctx => {
      authMethods.push(ctx.method)
      if (ctx.method === 'password' && ctx.username === 'bench' && ctx.password === 'loopback-only') ctx.accept()
      else if (ctx.method === 'publickey' && ctx.username === 'bench' && userParsed && ctx.key.data.equals(userParsed.getPublicSSH()) && (!ctx.signature || userParsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo))) ctx.accept()
      else ctx.reject(userKey ? ['publickey'] : ['password'])
    })
    client.on('ready', () => client.on('session', accept => {
      const session = accept()
      session.on('pty', acceptPty => acceptPty())
      session.on('shell', acceptShell => {
        const stream = acceptShell()
        stream.on('data', data => stream.write(data))
      })
    }))
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-connect-perf-'))
  const store = openShellDockStore({ dataDir:dir })
  const keyFile = path.join(dir, 'generated-key')
  if (userKey) fs.writeFileSync(keyFile, userKey, { mode:0o600 })
  const port = server.address().port
  store.db.prepare('INSERT INTO known_hosts(address,port,algorithm,fingerprint,first_seen_at) VALUES(?,?,?,?,?)').run('127.0.0.1', port, key.algorithm, key.fingerprint, new Date().toISOString())
  const service = createConnectionService({ store, readyTimeout:3000, sshClientFactory:() => {
    const client = new ssh2.Client()
    const connect = client.connect.bind(client)
    client.connect = config => {
      configs.push(config)
      return connect(legacy && userKey ? { ...config, authHandler:undefined, privateKey:Buffer.from(userKey), passphrase } : config)
    }
    return client
  } })
  const terminals = createTerminalService({ connections:service })
  t.after(async () => {
    terminals.dispose()
    await service.dispose()
    for (const client of clients) { client.end(); client.destroy?.() }
    await new Promise(resolve => server.close(resolve))
    store.close()
    fs.rmSync(dir, { recursive:true, force:true })
  })
  const host = userKey ? await service.saveHost({ name:'Generated loopback key', address:'127.0.0.1', port, username:'bench', authType:'privateKey', privateKeyPath:keyFile, credential:{ mode:'none' } }) : null
  const request = () => host ? { id:host.id, passphrase, attemptId:crypto.randomUUID() } : { quickTarget:`bench@127.0.0.1:${port}`, password:'loopback-only', attemptId:crypto.randomUUID() }
  return { service, terminals, request, keyFile, configs, authMethods, store }
}

async function connectAndShell({ service, terminals, request }) {
  const started = performance.now()
  const session = await service.connect(request())
  const connectedMs = performance.now() - started
  const term = terminals.create(session.sessionId)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('shell did not become ready')), 3000)
    terminals.subscribe(term.terminalId, frame => {
      if (frame.type === 'ready') { clearTimeout(timer); resolve() }
      if (frame.type === 'closed') { clearTimeout(timer); reject(new Error('shell closed before ready')) }
    }, { ready:true })
  })
  const shellMs = performance.now() - started
  await service.disconnect({ sessionId:session.sessionId })
  assert.equal(service.getSessionClient(session.sessionId), null)
  return { connectedMs, shellMs }
}

test('SSH connection and first shell use isolated transports and cleanly disconnect', async t => {
  const setup = await fixture(t)
  const timings = await Promise.all([connectAndShell(setup), connectAndShell(setup)])
  assert.equal(timings.length, 2)
  assert.deepEqual(setup.service.getSessions(), [])
})

test('encrypted private keys reuse only the current attempt parse and preserve authentication order', async t => {
  const setup = await fixture(t, { privateKey:true })
  await connectAndShell(setup)
  await connectAndShell(setup)
  assert.deepEqual(setup.authMethods, ['none', 'publickey', 'publickey', 'none', 'publickey', 'publickey'])
  for (const config of setup.configs) {
    assert.equal(config.privateKey, undefined)
    assert.equal(config.passphrase, undefined)
    assert.equal(config.authHandler[0], 'none')
    assert.equal(config.authHandler[1].key.isPrivateKey(), true)
  }
  assert.notEqual(setup.configs[0].authHandler[1].key, setup.configs[1].authHandler[1].key)
  const attempts = setup.configs.length
  await assert.rejects(setup.service.connect({ ...setup.request(), passphrase:'wrong' }), error => ['PASSPHRASE_INVALID', 'INVALID_PRIVATE_KEY'].includes(error.code))
  assert.equal(setup.configs.length, attempts)
  fs.writeFileSync(setup.keyFile, ssh2.utils.generateKeyPairSync('ed25519').private, { mode:0o600 })
  await assert.rejects(setup.service.connect(setup.request()), { code:'SSH_AUTH_FAILED' })
  assert.deepEqual(setup.service.getSessions(), [])
  fs.unlinkSync(setup.keyFile)
  await assert.rejects(setup.service.connect(setup.request()), { code:'PRIVATE_KEY_NOT_FOUND' })
})

test('private key optimization retains host verification and cancellation boundaries', async t => {
  const setup = await fixture(t, { privateKey:true, encrypted:false })
  await Promise.all([connectAndShell(setup), connectAndShell(setup)])
  const cancelled = setup.request()
  await setup.service.cancel({ attemptId:cancelled.attemptId })
  const before = setup.configs.length
  await assert.rejects(setup.service.connect(cancelled), { code:'CONNECT_CANCELLED' })
  assert.equal(setup.configs.length, before)
  const pendingRequest = setup.request()
  const pending = setup.service.connect(pendingRequest)
  await setup.service.cancel({ attemptId:pendingRequest.attemptId })
  await assert.rejects(pending, { code:'CONNECT_CANCELLED' })
  const authCount = setup.authMethods.length
  setup.store.db.prepare('DELETE FROM known_hosts').run()
  await assert.rejects(setup.service.connect(setup.request()), { code:'HOST_KEY_UNKNOWN' })
  assert.equal(setup.authMethods.length, authCount)
  assert.deepEqual(setup.service.getSessions(), [])
  await setup.service.dispose()
  await assert.rejects(setup.service.connect(setup.request()), { code:'SERVICE_DISPOSED' })
})

test('optional real loopback connect-to-shell benchmark', { skip:process.env.SHELLDOCK_CONNECT_BENCH !== '1' }, async t => {
  const count = 8
  for (const [auth, options] of [['password', {}], ['unencrypted-ed25519', { privateKey:true, encrypted:false }], ['encrypted-ed25519-aes256-ctr-bcrypt16', { privateKey:true }]]) {
    const setups = { legacy:await fixture(t, { ...options, legacy:true }), current:await fixture(t, options) }
    const output = { legacy:{ samples:[] }, current:{ samples:[] } }
    for (const setup of Object.values(setups)) await connectAndShell(setup)
    for (let index = 0; index < count; index++) {
      for (const name of index % 2 ? ['current', 'legacy'] : ['legacy', 'current']) output[name].samples.push(await connectAndShell(setups[name]))
    }
    for (const row of Object.values(output)) {
      const median = field => { const values = row.samples.map(sample => sample[field]).sort((a, b) => a - b); return (values[count / 2 - 1] + values[count / 2]) / 2 }
      row.medianConnectMs = median('connectedMs')
      row.medianShellMs = median('shellMs')
    }
    t.diagnostic(JSON.stringify({ node:process.version, platform:process.platform, samples:count, serverNoDelay:true, auth, hostKey:'rsa2048', transport:'127.0.0.1 TCP; no injected latency', order:'alternating AB/BA; one warmup per mode', ...output, connectSpeedup:output.legacy.medianConnectMs / output.current.medianConnectMs, shellSpeedup:output.legacy.medianShellMs / output.current.medianShellMs }))
  }
})
