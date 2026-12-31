import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import ssh2 from 'ssh2'
import { createAgentService, validateAgentAddress } from '../src/host/ssh-agent.js'

const { AgentProtocol, Client, Server, utils } = ssh2
const slash = String.fromCharCode(92)
const pipe = name => slash + slash + '.' + slash + 'pipe' + slash + name
const key = comment => {
  // ssh2 1.17 occasionally emits an ed25519 key that parseKey() rejects as malformed; retry instead of flaking the suite.
  for (let attempt = 0; attempt < 32; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519')
    const privateKey = utils.parseKey(pair.private)
    if (typeof privateKey?.getPublicSSH !== 'function') continue
    const publicKey = utils.parseKey(privateKey.getPublicSSH())
    publicKey.comment = comment
    return { pair, privateKey, publicKey }
  }
  throw new Error('unable to generate a parsable ed25519 key pair')
}
async function fixture(t, entries = [key('test-public')], mode = 'normal') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shelldock-agent-'))
  const address = process.platform === 'win32' ? pipe('shelldock-agent-' + crypto.randomUUID()) : path.join(dir, 'agent.sock')
  const sockets = new Set(), events = { identities:0, signatures:0 }
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    const protocol = new AgentProtocol(false)
    protocol.on('error', () => socket.destroy())
    socket.pipe(protocol).pipe(socket)
    protocol.on('identities', req => { events.identities++; if (mode !== 'hang') protocol.getIdentitiesReply(req, entries.map(k => k.publicKey)) })
    protocol.on('sign', (req, publicKey, data, flags) => {
      events.signatures++
      if (mode === 'sign-hang') return
      if (mode === 'refuse') return protocol.failureReply(req)
      const entry = entries.find(k => k.publicKey.getPublicSSH().equals(publicKey.getPublicSSH()))
      if (!entry) return protocol.failureReply(req)
      protocol.signReply(req, entry.privateKey.sign(data, flags.hash))
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(address, resolve) })
  t.after(async () => { for (const s of sockets) s.destroy(); await new Promise(r => server.close(r)); await fs.rm(dir, { recursive:true, force:true }) })
  return { address, sockets, events, entries }
}
const identities = agent => new Promise((resolve, reject) => agent.getIdentities((e, k) => e ? reject(e) : resolve(k)))
const sign = (agent, pub, data) => new Promise((resolve, reject) => agent.sign(pub, data, {}, (e, sig) => e ? reject(e) : resolve(sig)))

test('08.5 Agent accepts only local absolute sockets or local named pipes', () => {
  for (const address of ['', '/tmp/agent.sock', '/run/user/1000/agent', pipe('openssh-ssh-agent')]) assert.equal(validateAgentAddress(address), address)
  assert.equal(validateAgentAddress(' /tmp/agent.sock '), '/tmp/agent.sock')
  for (const address of ['pageant', 'relative.sock', 'tcp://127.0.0.1:99', '//server/pipe/agent', slash + slash + 'server' + slash + 'pipe' + slash + 'agent', '/tmp/../etc/passwd', '/tmp/agent' + String.fromCharCode(10), '/tmp/$(cmd)', null, {}, 'x'.repeat(2049)]) {
    assert.throws(() => validateAgentAddress(address), { code:'AGENT_ADDRESS_INVALID' })
  }
})

test('08.5 probe exposes only public metadata and auth reuses ordered identities without forwarding', async t => {
  const a = key('key-one'), b = key('key-two' + String.fromCharCode(10) + 'safe')
  const f = await fixture(t, [a, b])
  const service = createAgentService({ env:{} })
  const result = await service.probe(f.address)
  assert.deepEqual(result.keys.map(k => Object.keys(k)), [['type','fingerprint','comment'], ['type','fingerprint','comment']])
  assert.equal(result.keys[1].comment, 'key-twosafe')
  assert.equal(result.keys[0].fingerprint, 'SHA256:' + crypto.createHash('sha256').update(a.publicKey.getPublicSSH()).digest('base64').replace(/=+$/, ''))
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  assert.equal(f.events.signatures, 0)
  const config = await service.auth(f.address)
  assert.equal(config.agentForward, false)
  const first = await identities(config.agent), second = await identities(config.agent)
  assert.equal(f.events.identities, 2) // one probe, one auth; ssh2 asks its cached instance afterwards
  assert.notEqual(first, second)
  assert.deepEqual(first.map(k => k.getPublicSSH()), [a.publicKey.getPublicSSH(),b.publicKey.getPublicSSH()])
  const message = Buffer.from('synthetic-auth-payload')
  const sig = await sign(config.agent, first[1], message)
  assert.equal(b.publicKey.verify(message, sig), true)
  assert.equal(f.events.signatures, 1)
})

test('08.5 default selection uses SSH_AUTH_SOCK or the Windows system pipe without key-file fallback', async t => {
  const f = await fixture(t)
  const fromEnv = createAgentService({ env:{SSH_AUTH_SOCK:f.address} })
  assert.equal((await fromEnv.probe()).keys.length, 1)
  let selected
  const windows = createAgentService({ platform:'win32', env:{}, connect:({path}) => { selected = path; return net.createConnection(f.address) } })
  await windows.auth()
  assert.equal(selected, pipe('openssh-ssh-agent'))
  await assert.rejects(createAgentService({platform:'linux',env:{}}).probe(),{code:'AGENT_NOT_RUNNING'})
  await assert.rejects(createAgentService({platform:'linux',env:{SSH_AUTH_SOCK:'pageant'}}).probe(),{code:'AGENT_ADDRESS_INVALID'})
})

test('08.5 invalid address, stopped agent, no keys and permission failures have distinct actionable errors', async t => {
  const f = await fixture(t, [])
  await assert.rejects(createAgentService({env:{}}).probe(f.address), {code:'AGENT_NO_KEYS',status:422})
  const missing = process.platform === 'win32' ? pipe('shelldock-missing-' + crypto.randomUUID()) : '/tmp/shelldock-missing-' + crypto.randomUUID()
  await assert.rejects(createAgentService({env:{}}).auth(missing),{code:'AGENT_ADDRESS_NOT_FOUND',status:503})
  await assert.rejects(createAgentService({env:{SSH_AUTH_SOCK:missing}}).auth(),{code:'AGENT_NOT_RUNNING'})
  let connected = false
  const file = createAgentService({platform:'linux',env:{},stat:async () => ({isSocket:() => false}), connect:() => { connected = true }})
  await assert.rejects(file.auth('/tmp/plain-file'),{code:'AGENT_ADDRESS_INVALID'})
  assert.equal(connected,false)
  const denied = createAgentService({platform:'linux',env:{},stat:async () => { throw Object.assign(new Error('secret local path'),{code:'EACCES'}) }})
  await assert.rejects(denied.probe('/tmp/blocked'), e => e.code === 'AGENT_UNAVAILABLE' && !e.message.includes('secret local path'))
})

test('08.5 stalled enumeration and signing time out and close their agent sockets', async t => {
  const enumeration = await fixture(t, [key('timeout')], 'hang')
  await assert.rejects(createAgentService({env:{},timeoutMs:50}).probe(enumeration.address),{code:'AGENT_TIMEOUT',status:504})
  const signing = await fixture(t, [key('sign-timeout')], 'sign-hang')
  const {agent} = await createAgentService({env:{},timeoutMs:50}).auth(signing.address)
  await assert.rejects(sign(agent, (await identities(agent))[0], Buffer.from('payload')),{code:'AGENT_TIMEOUT'})
  assert.equal(agent.signError.code,'AGENT_TIMEOUT')
  await new Promise(r => setTimeout(r,30))
  assert.equal(enumeration.sockets.size,0)
  assert.equal(signing.sockets.size,0)
})

test('08.5 refused signature is reported through signError without leaking payloads', async t => {
  const f = await fixture(t, [key('refused')], 'refuse')
  const {agent} = await createAgentService({env:{}}).auth(f.address)
  await assert.rejects(sign(agent,(await identities(agent))[0],Buffer.from('private-test-payload')),{code:'AGENT_SIGN_FAILED'})
  assert.equal(agent.signError.code,'AGENT_SIGN_FAILED')
  assert.ok(!agent.signError.message.includes('private-test-payload'))
})

test('08.5 real SSH public-key handshake tries agent keys in order and signs only the accepted key', async t => {
  const first = key('first'), accepted = key('accepted'), host = key('host')
  const f = await fixture(t,[first,accepted])
  const attempts = [], clients = new Set()
  const server = new Server({hostKeys:[host.pair.private]}, client => {
    clients.add(client); client.on('error',()=>{}); client.on('close',()=>clients.delete(client))
    client.on('authentication', ctx => {
      if (ctx.method !== 'publickey') return ctx.reject(['publickey'])
      if (!ctx.signature) attempts.push(ctx.key.data.toString('base64'))
      if (!ctx.key.data.equals(accepted.publicKey.getPublicSSH())) return ctx.reject(['publickey'])
      if (ctx.signature && !accepted.publicKey.verify(ctx.blob,ctx.signature,ctx.hashAlgo)) return ctx.reject(['publickey'])
      ctx.accept()
    })
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const client = new Client()
  t.after(async()=>{ client.destroy(); for(const c of clients)c.end(); await new Promise(r=>server.close(r)) })
  const auth = await createAgentService({env:{}}).auth(f.address)
  await new Promise((resolve,reject)=>{
    client.once('ready',resolve).once('error',reject)
    client.connect({host:'127.0.0.1',port:server.address().port,username:'fixture',readyTimeout:3000,hostVerifier:raw=>raw.equals(host.publicKey.getPublicSSH()),...auth})
  })
  assert.deepEqual(attempts,[first.publicKey.getPublicSSH().toString('base64'),accepted.publicKey.getPublicSSH().toString('base64')])
  assert.equal(f.events.identities,1)
  assert.equal(f.events.signatures,1)
})

test('08.5 changing the default address affects new auth instances only', async t => {
  const first = await fixture(t, [key('old-default')]), next = await fixture(t, [key('new-default')])
  const env = { SSH_AUTH_SOCK:first.address }
  const service = createAgentService({ env })
  const old = await service.auth()
  env.SSH_AUTH_SOCK = next.address
  const newer = await service.auth()
  const data = Buffer.from('address-snapshot')
  const oldSignature = await sign(old.agent, (await identities(old.agent))[0], data)
  const newSignature = await sign(newer.agent, (await identities(newer.agent))[0], data)
  assert.equal(first.entries[0].publicKey.verify(data, oldSignature), true)
  assert.equal(next.entries[0].publicKey.verify(data, newSignature), true)
  assert.equal(first.events.signatures, 1)
  assert.equal(next.events.signatures, 1)
})
