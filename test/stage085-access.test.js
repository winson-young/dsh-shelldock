import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { createTerminalService } from '../src/host/terminal.js'
import { validateHostOptions, readHostOptions } from '../src/host/host-options.js'

const ref = ({id, revision}) => ({ id, baseRevision:revision })
const draft = (name, options = {}) => ({ name, address:'localhost', username:'test', authType:'agent', options })
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-access-'))
  const store = openShellDockStore({ dataDir })
  const records = new Map(), attempts = [], probes = []
  const vault = {
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, fn) { records.set(key, await fn(records.get(key))) },
    async deleteRecord(key) { records.delete(key) },
  }
  const service = createConnectionService({ store, getCredentials:() => vault,
    readFile:() => assert.fail('unexpected private key read'),
    agentService:{
      async probe(address) { probes.push(address); return { keys:[] } },
      async auth(address) { return { agent:{ address }, agentForward:false } },
    },
    sshClientFactory() {
      const client = new EventEmitter()
      client.forwardOut = (...args) => args.at(-1)(null, { destroy() {} })
      client.connect = config => {
        attempts.push(config)
        if (config.agent?.address === '/rejected') client.emit('error', Object.assign(new Error('not accepted'), {level:'client-authentication'}))
        else client.emit('ready')
      }
      return client
    },
  })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dataDir, { recursive:true, force:true }) })
  return { service, store, records, attempts, probes }
}

test('08.5 host authentication keeps the agent separate from passwords, files and forwarding', async t => {
  const {service, records, attempts, probes} = fixture(t)
  const initial = await service.saveHost({ ...draft('Host'), authType:'password', credential:{mode:'set', value:'fixture'} })
  assert.equal(records.size, 1)
  const host = await service.saveHost({ ...ref(initial), ...draft('Host', {agent:{address:' /first '}}) })
  assert.equal(host.authType, 'agent')
  assert.equal(host.privateKeyPath, null)
  assert.equal(records.size, 0)
  await assert.rejects(service.storePassphrase({...ref(host), passphrase:'no'}), {code:'INVALID_AUTH_TYPE'})
  await assert.rejects(service.connect({id:host.id,password:'no'}), {code:'INVALID_CREDENTIAL'})
  await assert.rejects(service.saveHost({...draft('Bad'), credential:{mode:'set',value:'no'}}), {code:'INVALID_CREDENTIAL'})
  await assert.rejects(service.saveHost(draft('Bad', {agent:{address:'tcp://localhost:22'}})), {code:'AGENT_ADDRESS_INVALID'})
  await assert.rejects(service.probeAgent({ address:'', password:'no' }), {code:'INVALID_AGENT_OPTIONS'})
  const first = await service.connect({id:host.id})
  const changed = await service.saveHost({ ...ref(host), ...draft('Host', {agent:{address:'/next'}}) })
  const copy = await service.cloneHost({...ref(changed), copyCredentials:true})
  await service.connect({id:copy.host.id})
  assert.deepEqual(probes, [])
  assert.equal(copy.host.authType,'agent')
  assert.equal(records.size, 0)
  assert.equal(service.getSessions()[0].sessionId, first.sessionId)
  assert.deepEqual(attempts.map(c => c.agent.address), ['/first','/next'])
  assert.ok(attempts.every(c => c.agentForward === false && !c.privateKey && !c.password && !c.passphrase))
  await service.probeAgent({address:'/next'})
  assert.deepEqual(probes, ['/next'])
})

test('08.5 Agent jump and target use their own providers; rejected jumps are never password retries', async t => {
  const {service, attempts} = fixture(t)
  const hop = await service.saveHost(draft('Jump', {agent:{address:'/jump'}}))
  const target = await service.saveHost(draft('Target', {jump:{hostId:hop.id}}))
  await service.connect({id:target.id})
  assert.deepEqual(attempts.map(c => c.agent.address), ['/jump',''])
  await service.saveHost({ ...ref(hop), ...draft('Jump', {agent:{address:'/rejected'}}) })
  await assert.rejects(service.connect({id:target.id}), e => e.code === 'AGENT_AUTH_FAILED' && e.details.hopId === hop.id && e.details.retryable === false)
  assert.equal(attempts.length, 3)
})

test('08.5 only a command ID and real overrides persist; resetting and cloning do not start unintended commands', async t => {
  const {service, store} = fixture(t)
  const host = await service.saveHost(draft('Host', { loginCommandId:'builtin-user', terminal:{ encoding:'gbk', term:'vt100', backspace:'ascii' } }))
  const existing = await service.connect({id:host.id})
  assert.equal(existing.loginCommandId,'builtin-user')
  const copy = await service.cloneHost(ref(host))
  assert.equal(copy.host.options.loginCommandId, undefined)
  const renamed = await service.saveHost({ ...ref(host), ...draft('Renamed', host.options) })
  const reset = await service.saveHost({ ...ref(renamed), ...draft('Reset', { loginCommandId:null, terminal:{ encoding:'inherit', term:'inherit', backspace:'inherit' } }) })
  const options = JSON.parse(store.db.prepare('SELECT options_json FROM hosts WHERE id=?').get(reset.id).options_json)
  assert.deepEqual(options.terminal, {})
  assert.equal(options.loginCommandId, undefined)
  const next = await service.connect({id:reset.id})
  assert.equal(next.loginCommandId, undefined)
  assert.equal(next.terminal.encoding, 'utf-8')
  assert.equal(service.getSessions()[0].terminal.encoding, 'gbk')
  assert.equal(service.getSessions()[0].loginCommandId, 'builtin-user')
  for (const invalid of ['cd /srv', 'a'.repeat(81), {}, ['x']]) assert.throws(() => validateHostOptions({loginCommandId:invalid}), {code:'INVALID_LOGIN_COMMAND'})
  assert.equal(readHostOptions({ loginCommandId:'x', terminal:{term:'bad'}, exec:{enabled:true} }).loginCommandId, undefined)
  store.db.prepare("UPDATE hosts SET options_json='{}' WHERE id=?").run(host.id)
  await assert.rejects(service.connect({id:host.id}), {code:'INVALID_AGENT_OPTIONS'})
})

test('08.5 shell readiness is distinct from empty output replay, replays to late SSE subscribers and excludes failed channels', t => {
  const client = new EventEmitter(), opens = []
  client.shell = (_, done) => opens.push(done)
  const service = createTerminalService({ connections:{getSessionClient:() => client} })
  t.after(() => service.dispose())
  const watch = terminalId => {
    const events = []
    service.subscribe(terminalId, frame => events.push(frame.type), {ready:true})
    return events
  }
  const {terminalId} = service.create('one')
  const early = watch(terminalId)
  assert.deepEqual(early, ['output'])
  opens.shift()(null, new EventEmitter())
  assert.deepEqual(early, ['output','ready'])
  assert.deepEqual(watch(terminalId), ['output','ready'])
  const failed = watch(service.create('one').terminalId)
  opens.shift()(new Error('failed'))
  assert.deepEqual(failed, ['output','closed'])
})
