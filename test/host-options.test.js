import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { openShellDockStore, DB_FILE, SCHEMA_VERSION, verifyBackupFile } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { DEFAULT_HOST_OPTIONS, readHostOptions, validateHostOptions, resolveTerminalOptions } from '../src/host/host-options.js'

function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-host-options-')); const store = openShellDockStore({ dataDir:dir }); t.after(() => { try { store.close() } catch {} fs.rmSync(dir, { recursive:true, force:true }) }); return { dir, store, ...extra }
}
const draft = (overrides = {}) => ({ name:'Override Host', address:'127.0.0.1', port:2222, username:'alice', authType:'password', credential:{ mode:'none' }, ...overrides })

test('terminal overrides reject unknown and invalid fields, and tolerate a corrupt optional record on read', () => {
  assert.deepEqual(validateHostOptions(undefined), DEFAULT_HOST_OPTIONS)
  assert.throws(() => validateHostOptions({ terminal:{ terminalType:'vt100' } }), { code:'INVALID_TERMINAL_OVERRIDE', field:'terminalType' })
  assert.throws(() => validateHostOptions({ terminal:{ encoding:'latin1' } }), { code:'INVALID_TERMINAL_OVERRIDE', field:'encoding' })
  for (const valid of ['inherit', 0, 15, 3600]) assert.equal(validateHostOptions({ terminal:{ keepaliveSeconds:valid } }).terminal.keepaliveSeconds, valid)
  for (const invalid of [-1, 3601, 1.5, '30', null, true]) assert.throws(() => validateHostOptions({ terminal:{ keepaliveSeconds:invalid } }), { code:'INVALID_TERMINAL_OVERRIDE', field:'keepaliveSeconds' })
  assert.equal(readHostOptions(JSON.stringify({ terminal:{ keepaliveSeconds:7200 } })).terminal.keepaliveSeconds, 'inherit')
  assert.equal(resolveTerminalOptions({ terminal:{ keepaliveSeconds:15 } }, { 'terminal.keepaliveSeconds':30 }).keepaliveSeconds, 15)
  assert.equal(resolveTerminalOptions({}, { 'terminal.keepaliveSeconds':3600 }).keepaliveSeconds, 3600)
  assert.throws(() => validateHostOptions({ proxy:{ enabled:true } }), { code:'INVALID_PROXY_CONFIG', field:'proxyMode' })
  assert.throws(() => validateHostOptions('bad'), { code:'INVALID_TERMINAL_OVERRIDE' })
  assert.deepEqual(readHostOptions('{not json'), { ...DEFAULT_HOST_OPTIONS, exec:{ enabled:false } })
  assert.deepEqual(readHostOptions(JSON.stringify({ terminal:{ encoding:'gb18030', keepaliveSeconds:0, term:'bogus' } })).terminal, { encoding:'gb18030', term:'inherit', backspace:'inherit', keepaliveSeconds:0 })
  assert.deepEqual(resolveTerminalOptions({}, { 'terminal.encoding':'bad', 'terminal.keepaliveSeconds':-1 }), { encoding:'utf-8', term:'xterm-256color', backspace:'del', keepaliveSeconds:30 })
})

test('schema v2 upgrades additively, keeps host rows and backups, and v3 stores validated overrides without secrets', async t => {
  const { dir, store } = fixture(t); assert.equal(SCHEMA_VERSION, 3)
  const created = await createConnectionService({ store }).saveHost(draft({ options:{ terminal:{ encoding:'gb18030', term:'screen-256color', backspace:'ascii', keepaliveSeconds:0 } } }))
  assert.equal(created.options.terminal.encoding, 'gb18030'); assert.equal(Object.hasOwn(created.options, 'password'), false)
  store.close(); const raw = new DatabaseSync(path.join(dir, DB_FILE)); raw.exec('ALTER TABLE hosts DROP COLUMN options_json; PRAGMA user_version = 2;'); raw.prepare("UPDATE meta SET value='2' WHERE key='schema_version'").run(); raw.close()
  const v2 = path.join(dir, 'before-v3.sqlite'); fs.copyFileSync(path.join(dir, DB_FILE), v2); assert.equal(verifyBackupFile(v2).schemaVersion, 2); assert.equal(verifyBackupFile(v2).ok, true)
  const reopened = openShellDockStore({ dataDir:dir }); assert.equal(reopened.meta('schema_version'), '3'); const catalog = await createConnectionService({ store:reopened }).bootstrap(); assert.equal(catalog.hosts.length, 1); assert.equal(catalog.hosts[0].name, created.name); assert.deepEqual(catalog.hosts[0].options, DEFAULT_HOST_OPTIONS); reopened.close()
})

test('new connections freeze resolved terminal settings and keepalive while edits only affect reconnect or copies', async t => {
  const { store } = fixture(t); const clients = []; let captured = []; const keepalives = []
  const service = createConnectionService({ store, keepaliveFactory: args => { const status = { args, start(){ status.started = true }, stop(){ status.stopped = true } }; keepalives.push(status); return status }, sshClientFactory:() => { const c = new EventEmitter(); c.connect = config => { captured.push(config); queueMicrotask(() => c.emit('ready')) }; c.end = () => {}; c.destroy = () => {}; clients.push(c); return c } })
  const before = store.saveSettings({ 'terminal.encoding':'gb18030', 'terminal.keepaliveSeconds':60 }, 0).revision
  const host = await service.saveHost(draft({ options:{ terminal:{ encoding:'inherit', term:'xterm-256color', backspace:'ascii', keepaliveSeconds:'inherit' } } }))
  assert.equal(host.options.terminal.encoding, 'inherit'); const first = await service.connect({ id:host.id, password:'never-persist-this-secret' })
  assert.deepEqual(first.terminal, { encoding:'gb18030', term:'xterm-256color', backspace:'ascii', keepaliveSeconds:60 }); assert.equal(captured[0].keepaliveInterval, undefined); assert.equal(captured[0].keepaliveCountMax, undefined); assert.equal(captured[0].port, 2222); assert.equal(keepalives[0].args.client, clients[0]); assert.equal(keepalives[0].args.intervalMs, 60000); assert.equal(keepalives[0].started, true)
  const edited = await service.saveHost(draft({ id:host.id, baseRevision:host.revision, port:2200, options:{ terminal:{ encoding:'utf-8', term:'vt100', backspace:'del', keepaliveSeconds:0 } } }))
  assert.equal(service.getSessions()[0].terminal.encoding, 'gb18030'); assert.equal(service.getSessions()[0].port, 2222); assert.equal(JSON.stringify(store.settingsSnapshot().values).includes('never-persist-this-secret'), false)
  const copy = await service.saveHost(draft({ id:host.id, saveAsNew:true, name:'Copied Host', baseRevision:host.revision, options:edited.options })); assert.equal(copy.savedAsNew, true); assert.equal(copy.id === host.id, false); assert.deepEqual(copy.options, edited.options)
  await service.disconnect({ sessionId:first.sessionId }); await service.connect({ id:edited.id, password:'never-persist-this-secret' }); assert.equal(captured.length, 2); assert.equal(captured[1].port, 2200); assert.equal(captured[1].keepaliveInterval, undefined); assert.equal('keepaliveCountMax' in captured[1], false); assert.equal(keepalives.length, 2); assert.equal(keepalives[1].args.intervalMs, 0); assert.equal(keepalives[0].stopped, true)
  store.saveSettings({ 'terminal.encoding':'utf-8', 'terminal.keepaliveSeconds':30 }, before); assert.equal(service.getSessions()[0].terminal.keepaliveSeconds, 0)
  await assert.rejects(service.saveHost(draft({ id:host.id, baseRevision:edited.revision, options:{ terminal:{ encoding:'bogus' } } })), { code:'INVALID_TERMINAL_OVERRIDE' }); assert.equal(JSON.parse(store.db.prepare('SELECT options_json FROM hosts WHERE id=?').get(host.id).options_json).terminal.encoding, 'utf-8')
  await service.dispose()
})

test('proxy settings validate host and port, tolerate corrupt legacy values, and preserve no secrets', () => {
  assert.deepEqual(DEFAULT_HOST_OPTIONS.proxy, { mode:'direct' })
  assert.deepEqual(validateHostOptions({}).proxy, { mode:'direct' })
  assert.deepEqual(validateHostOptions({ proxy:{ mode:'socks5', host:' 127.0.0.1 ', port:1080 } }).proxy, { mode:'socks5', host:'127.0.0.1', port:1080 })
  const malformed = readHostOptions({ proxy:{ mode:'socks5', host:' 127.0.0.1 ', port:1080 } })
  assert.deepEqual(malformed.proxy, { mode:'direct' })
  assert.equal(malformed.exec.enabled, false)
  assert.deepEqual(validateHostOptions({ proxy:{ mode:'http', host:'proxy.example.test', port:8080 } }).proxy, { mode:'http', host:'proxy.example.test', port:8080 })
  assert.deepEqual(validateHostOptions({ proxy:{ mode:'direct', host:'ignored', port:99999 } }).proxy, { mode:'direct' })
  for (const proxy of [null, [], 'socks5', { mode:'socks4', host:'localhost', port:1080 }, { mode:'socks5', host:'http://localhost', port:1080 }, { mode:'socks5', host:'bad host', port:1080 }, { mode:'http', host:'user@host', port:8080 }, { mode:'socks5', host:'', port:1080 }, { mode:'socks5', host:'x'.repeat(256), port:1080 }, { mode:'socks5', host:'localhost', port:0 }, { mode:'http', host:'localhost', port:65536 }, { mode:'http', host:'localhost', port:'8080' }, { mode:'socks5', host:'localhost', port:1.5 } ]) assert.throws(() => validateHostOptions({ proxy }), { code:'INVALID_PROXY_CONFIG' })
  for (const key of ['password','secret','enabled']) assert.throws(() => validateHostOptions({ proxy:{ mode:'socks5', host:'localhost', port:1080, [key]:'do-not-store' } }), { code:'INVALID_PROXY_CONFIG' })
  assert.deepEqual(readHostOptions(JSON.stringify({ terminal:{ encoding:'gb18030' }, proxy:{ mode:'socks5', host:'bad host', port:1080 } })), { terminal:{ encoding:'gb18030', term:'inherit', backspace:'inherit', keepaliveSeconds:'inherit' }, jump:{ hostId:null }, proxy:{ mode:'direct' }, exec:{ enabled:false } })
  assert.throws(() => validateHostOptions({ proxy:{ mode:'direct' }, tunnel:{} }), { code:'INVALID_TERMINAL_OVERRIDE', field:'options' })
})

test('exec defaults on only for valid unconfigured hosts; corrupt records fail closed', () => {
  assert.deepEqual(DEFAULT_HOST_OPTIONS.exec, { enabled:true })
  for (const options of [undefined, {}, { terminal:{ term:'vt100' } }]) {
    assert.equal(validateHostOptions(options).exec.enabled, true)
    assert.equal(readHostOptions(JSON.stringify(options)).exec.enabled, true)
  }
  for (const enabled of [true, false]) {
    assert.equal(validateHostOptions({ exec:{ enabled } }).exec.enabled, enabled)
    assert.equal(readHostOptions(JSON.stringify({ exec:{ enabled } })).exec.enabled, enabled)
  }
  for (const raw of ['', '{bad', 'null', '[]', '0', 'false', '"bad"', { terminal:{ constructor:1 } }]) assert.equal(readHostOptions(raw).exec.enabled, false)
  for (const exec of [null, [], true, {}, { enabled:1 }, { enabled:'yes' }, { enabled:true, interval:5 }]) {
    assert.equal(readHostOptions(JSON.stringify({ exec })).exec.enabled, false)
    assert.throws(() => validateHostOptions({ exec }), { code:'INVALID_EXEC_OPTIONS', field:'execEnabled' })
  }
})

test('edits and copies from older clients without an exec field retain a saved opt-out', async t => {
  const { store } = fixture(t)
  const service = createConnectionService({ store })
  t.after(() => service.dispose())
  const host = await service.saveHost(draft({ options:{ exec:{ enabled:false } } }))
  const edited = await service.saveHost(draft({ id:host.id, baseRevision:host.revision }))
  assert.equal(edited.options.exec.enabled, false)
  const updated = await service.saveHost(draft({ id:host.id, baseRevision:edited.revision, options:{ terminal:{ term:'vt100' } } }))
  assert.equal(updated.options.exec.enabled, false)
  const copy = await service.saveHost(draft({ id:host.id, baseRevision:updated.revision, saveAsNew:true, name:'Copy' }))
  assert.equal(copy.options.exec.enabled, false)
  assert.deepEqual((await service.bootstrap()).hosts.map(h => h.options.exec.enabled), [false, false])
})
