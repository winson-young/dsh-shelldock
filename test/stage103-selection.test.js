import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { readHostOptions, validateHostOptions } from '../src/host/host-options.js'
import { MAX_SELECTED_INTERFACES, validInterfaceName } from '../src/shared/monitor-interfaces.js'

const draft = { name:'Alpha', address:'example.org', port:22, username:'alice', authType:'password' }
const select = (host, interfaces) => ({ id:host.id, baseRevision:host.revision, interfaces })
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-monitor-selection-'))
  const store = openShellDockStore({ dataDir })
  const records = new Map()
  const service = createConnectionService({ store, getCredentials: () => ({
    readRecord: key => records.get(key),
    modifyRecord: async (key, fn) => records.set(key, await fn(records.get(key))),
    deleteRecord: key => records.delete(key),
  }) })
  t.after(async () => { await service.dispose(); store.close(); fs.rmSync(dataDir, { recursive:true, force:true }) })
  return { store, service, dataDir, records }
}

test('10.3 names use a 15-byte budget; a manual selection is bounded, ordered and unique', () => {
  for (const name of ['eth0.2', 'wg-0', 'veth123abc', 'lo', 'br_0', 'a'.repeat(15), '网'.repeat(5)]) assert.equal(validInterfaceName(name), true)
  for (const name of ['', '.', '..', 'a'.repeat(16), '网'.repeat(5) + 'a', 'a b', 'wg:0', 'eth/0', 'a\0', 'b\n', 'c\x1b', 'd\u202e', 'e\u2067', 'a\ud800', '\u3164', null, ['eth0']]) {
    assert.equal(validInterfaceName(name), false)
  }
  assert.equal(MAX_SELECTED_INTERFACES, 32)
  const names = Array.from({ length:MAX_SELECTED_INTERFACES }, (_, i) => `eth${i}`)
  const valid = validateHostOptions({ monitorInterfaces:names })
  assert.deepEqual(valid.monitorInterfaces, names)
  assert.notEqual(valid.monitorInterfaces, names)
  for (const monitorInterfaces of [null, 'eth0', {}, [0], Array(1), ['eth0', 'eth0'], [...names, 'lo'], ['a\n']]) {
    assert.throws(() => validateHostOptions({ monitorInterfaces }), { code:'INVALID_MONITOR_INTERFACES' })
    assert.equal(readHostOptions({ monitorInterfaces, exec:{ enabled:false } }).monitorInterfaces, undefined)
  }
})

test('10.3 choices follow the host record through edits, restart and explicit reset, not the address', async t => {
  const { service, store, dataDir } = fixture(t)
  const alpha = await service.saveHost(draft)
  const beta = await service.saveHost({ ...draft, name:'Beta', options:{ monitorInterfaces:['lo'] } })
  assert.equal(alpha.options.monitorInterfaces, undefined)
  const names = ['wg0', 'eth0.1', 'veth-not-here']
  const selected = await service.saveMonitorInterfaces(select(alpha, names))
  const edited = await service.saveHost({ ...draft, id:alpha.id, baseRevision:selected.revision, address:'elsewhere.example.org', options:{ terminal:{ term:'vt100' } } })
  assert.deepEqual(edited.options.monitorInterfaces, names)
  store.close()
  const reopened = openShellDockStore({ dataDir })
  const other = createConnectionService({ store:reopened })
  try {
    const { hosts } = await other.bootstrap()
    assert.deepEqual(hosts.find(h => h.id === alpha.id).options.monitorInterfaces, names)
    assert.deepEqual(hosts.find(h => h.id === beta.id).options.monitorInterfaces, ['lo'])
    const reset = await other.saveMonitorInterfaces(select(edited, []))
    assert.deepEqual(reset.options.monitorInterfaces, [])
    assert.equal(reset.options.terminal.term, 'vt100')
  } finally { await other.dispose(); reopened.close() }
})

test('10.3 patch preserves legacy options and never grants missing exec or replaces malformed JSON', async t => {
  const { service, store } = fixture(t)
  const host = await service.saveHost(draft)
  const put = store.db.prepare('UPDATE hosts SET options_json=? WHERE id=?')
  const legacy = { terminal:{ term:'vt100' } }
  put.run(JSON.stringify(legacy), host.id)
  const saved = await service.saveMonitorInterfaces(select(host, ['lo']))
  assert.equal(saved.options.exec.enabled, false)
  assert.deepEqual(saved.options.monitorInterfaces, ['lo'])
  const get = () => store.db.prepare('SELECT options_json,revision FROM hosts WHERE id=?').get(host.id)
  assert.deepEqual(JSON.parse(get().options_json), { ...legacy, monitorInterfaces:['lo'] })
  for (const invalid of ['{', 'null', '[]', 'false']) {
    put.run(invalid, host.id)
    const before = get()
    await assert.rejects(service.saveMonitorInterfaces(select(saved, [])), { code:'INVALID_HOST_OPTIONS', status:422 })
    assert.deepEqual(get(), before)
  }
})

test('10.3 concurrent saves reject the stale revision, and a queued deletion prevents a later patch', async t => {
  const { service } = fixture(t)
  const host = await service.saveHost(draft)
  const [first, stale] = await Promise.allSettled([
    service.saveMonitorInterfaces(select(host, ['wg0'])), service.saveMonitorInterfaces(select(host, ['lo'])),
  ])
  assert.equal(first.status, 'fulfilled')
  assert.equal(stale.status, 'rejected')
  assert.equal(stale.reason.code, 'REVISION_CONFLICT')
  const saved = first.value
  assert.equal(saved.revision, host.revision + 1)
  const deletion = service.deleteHost({ id:host.id, baseRevision:saved.revision })
  await assert.rejects(service.saveMonitorInterfaces(select(saved, [])), { code:'HOST_DELETED', status:409 })
  const deleted = await deletion
  const restored = await service.restoreHost({ id:host.id, baseRevision:deleted.revision })
  assert.deepEqual(restored.options.monitorInterfaces, ['wg0'])
})

test('10.3 POST changes only interfaces, returns a public catalog host, and notifies only after successful writes', async t => {
  const { service, store, records } = fixture(t)
  const options = { exec:{ enabled:false }, terminal:{ term:'vt100' }, proxy:{ mode:'http', host:'proxy.example.org', port:8080 }, loginCommandId:'welcome' }
  const host = await service.saveHost({ ...draft, options, credential:{ mode:'set', value:'test-secret' } })
  const credentials = structuredClone(records)
  const handler = createApiHandler({ store, connections:service, editor:{} })
  const frames = []
  const events = Object.assign(new EventEmitter(), { url:SHELLDOCK_API_PREFIX + '/events', method:'GET' })
  const stream = Object.assign(new EventEmitter(), { writeHead() {}, write(frame) { frames.push(frame) }, end() {} })
  t.after(async () => { events.emit('close'); await handler.dispose() })
  await handler(events, stream)
  async function post(body, expected, code) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url:SHELLDOCK_API_PREFIX + '/hosts/monitor-interfaces', method:'POST', headers:{ 'content-type':'application/json' },
    })
    let result
    await handler(req, { writeHead(status) { result = { status } }, end(json) { result.body = JSON.parse(json) } })
    assert.equal(result.status, expected, JSON.stringify(result.body))
    if (code) assert.equal(result.body.error.code, code)
    return result.body
  }
  const patch = select(host, ['wg0', 'eth0'])
  const result = await post(patch, 200)
  const current = (await service.bootstrap()).hosts[0]
  assert.deepEqual(result, { ok:true, host:current })
  assert.equal(current.configured, true)
  assert.deepEqual(current.options, { ...host.options, monitorInterfaces:patch.interfaces })
  assert.equal(JSON.stringify(result).includes('test-secret'), false)
  await post(patch, 409, 'REVISION_CONFLICT')
  const next = select(current, [])
  for (const body of [{ ...next, interfaces:undefined }, { ...next, interfaces:['lo', 'lo'] }, { ...next, credential:{ mode:'clear' } }, { ...next, interfaces:['eth0\u202e'] }]) {
    await post(body, 400, 'INVALID_MONITOR_INTERFACES')
  }
  await post({ ...next, id:draft.address }, 400, 'INVALID_HOST')
  await post({ ...next, id:'00000000-0000-4000-8000-000000000000' }, 404, 'HOST_NOT_FOUND')
  await post({ ...next, baseRevision:undefined }, 400, 'REVISION_REQUIRED')
  assert.deepEqual((await service.bootstrap()).hosts[0], current)
  assert.deepEqual(records, credentials)
  assert.equal(frames.filter(frame => frame.startsWith('event: catalog\n')).length, 1)
})
