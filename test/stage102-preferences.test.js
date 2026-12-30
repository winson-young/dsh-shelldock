import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { openShellDockStore, SCHEMA_VERSION } from '../src/host/storage.js'
import { createMonitorPreferencesService } from '../src/host/monitor-preferences.js'
import { MONITOR_SECTIONS } from '../src/shared/monitor-sections.js'

const defaults = () => ({ revision: 0, visible: Object.fromEntries(MONITOR_SECTIONS.map(section => [section, true])) })
const patch = (section = 'cpu', visible = false) => ({ section, visible })
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-monitor-preferences-'))
  const store = openShellDockStore({ dataDir, busyTimeoutMs: 10, maxRetries: 0 })
  const warnings = []
  const handler = createApiHandler({ store, connections: {}, editor: {}, logger: { warn: message => warnings.push(message) } })
  const service = createMonitorPreferencesService(store)
  t.after(async () => { await handler.dispose(); store.close(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  async function request(body, expected = 200, method = body === undefined ? 'GET' : 'POST', raw, type = 'application/json') {
    const req = Object.assign(Readable.from([Buffer.from(raw ?? JSON.stringify(body ?? {}))]), {
      url: SHELLDOCK_API_PREFIX + '/monitor/preferences', method, headers: { 'content-type': type },
    })
    let response
    await handler(req, { writeHead(status, headers) { response = { status, headers } }, end(json) { response.body = JSON.parse(json) } })
    assert.equal(response.status, expected, JSON.stringify(response.body))
    assert.equal(response.headers['Cache-Control'], 'no-store')
    assert.equal(response.headers['X-Content-Type-Options'], 'nosniff')
    return response.body
  }
  return { store, service, request, warnings, dataDir }
}

test('10.2 monitor preferences default to every shared section without changing schema or settings', async t => {
  const { store, service, request } = fixture(t)
  assert.deepEqual(MONITOR_SECTIONS, ['load', 'cpu', 'memory', 'swap', 'processes', 'network', 'latency', 'disk'])
  assert.equal(Object.isFrozen(MONITOR_SECTIONS), true)
  const schema = store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all()
  const settings = store.settingsSnapshot(), layout = store.layoutSnapshot()
  const meta = store.db.prepare('SELECT * FROM meta ORDER BY key').all()
  assert.deepEqual(await request(), { ok: true, preferences: defaults() })
  assert.deepEqual(store.db.prepare('SELECT * FROM meta ORDER BY key').all(), meta)
  const stale = service.read(); stale.visible.cpu = false
  assert.deepEqual(service.read(), defaults())
  for (const section of MONITOR_SECTIONS) {
    const saved = (await request(patch(section))).preferences
    assert.equal(saved.visible[section], false)
  }
  assert.deepEqual(service.read(), { revision: 8, visible: Object.fromEntries(MONITOR_SECTIONS.map(section => [section, false])) })
  assert.deepEqual(store.db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all(), schema)
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  assert.deepEqual(store.settingsSnapshot(), settings)
  assert.deepEqual(store.layoutSnapshot(), layout)
  assert.deepEqual(store.db.prepare("SELECT * FROM meta WHERE key<>'monitor_preferences' ORDER BY key").all(), meta)
  assert.equal(store.db.prepare('SELECT count(*) n FROM audit_log').get().n, 0)
})

test('10.2 independent windows merge single-field changes and persist after reopening', async t => {
  const { store, service, request, dataDir } = fixture(t)
  const otherStore = openShellDockStore({ dataDir })
  try {
    const other = createMonitorPreferencesService(otherStore)
    assert.deepEqual(other.read(), defaults())
    assert.equal((await request(patch('cpu'))).preferences.revision, 1)
    const saved = other.save(patch('memory'))
    assert.equal(saved.revision, 2)
    assert.equal(saved.visible.cpu, false); assert.equal(saved.visible.memory, false)
    assert.deepEqual(service.read(), saved)
    const next = service.save(patch('cpu', true))
    assert.equal(next.revision, 3); assert.equal(next.visible.memory, false)
    assert.deepEqual(other.read(), next)
    assert.equal(other.save(patch('cpu', true)).revision, 4)
  } finally { otherStore.close() }
  const saved = service.read(); store.close()
  const reopened = openShellDockStore({ dataDir })
  try { assert.deepEqual(createMonitorPreferencesService(reopened).read(), saved) } finally { reopened.close() }
})

test('10.2 invalid patches never alter preferences or reflect arbitrary input', async t => {
  const { service, request, store, warnings } = fixture(t)
  const initial = service.save(patch('disk'))
  const invalid = [{}, { section: 'cpu' }, { visible: false }, patch('', false), patch('CPU'), patch('__proto__'), patch('constructor'),
    patch('private-test-value'), patch(['cpu']), patch(null), patch('cpu', 'false'), patch('cpu', 0), patch('cpu', null),
    { ...patch(), hostId: 'x' }, { ...patch(), revision: 0 }, { ...patch(), baseRevision: 0 }, { visible: { cpu: false } } ]
  for (const body of invalid) {
    const result = await request(body, 400)
    assert.equal(result.error.code, 'INVALID_MONITOR_PREFERENCES')
    assert.ok(!JSON.stringify(result).includes('private-test-value'))
    assert.deepEqual(service.read(), initial)
  }
  for (const body of [null, [], false, 'cpu']) assert.throws(() => service.save(body), { code: 'INVALID_MONITOR_PREFERENCES', status: 400 })
  assert.equal(store.db.prepare("SELECT count(*) n FROM meta WHERE key='monitor_preferences'").get().n, 1)
  assert.deepEqual(warnings, [])
})

test('10.2 malformed persisted preferences safely default and a valid field patch repairs them', async t => {
  const { request, store, service, warnings } = fixture(t)
  const valid = defaults()
  const broken = ['{private-broken', JSON.stringify(null), JSON.stringify([]), JSON.stringify({ revision: -1, visible: valid.visible }),
    JSON.stringify({ revision: 1.5, visible: valid.visible }), JSON.stringify({ revision: Number.MAX_SAFE_INTEGER + 1, visible: valid.visible }),
    JSON.stringify({ revision: 1, visible: { ...valid.visible, cpu: 'false' } }), JSON.stringify({ revision: 1, visible: { cpu: false } }),
    JSON.stringify({ ...valid, extra: true }), JSON.stringify({ revision: 1, visible: { ...valid.visible, extra: false } }),
    Buffer.from([0xff, 0xfe]), Buffer.concat([Buffer.from(JSON.stringify(valid)), Buffer.from([0]), Buffer.from('private-tail')]), ' '.repeat(4097)]
  for (const raw of broken) {
    store.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('monitor_preferences', raw)
    assert.deepEqual(await request(), { ok: true, preferences: defaults() })
    const stored = store.db.prepare("SELECT CAST(value AS BLOB) bytes FROM meta WHERE key='monitor_preferences'").get().bytes
    assert.deepEqual(Buffer.from(stored), Buffer.from(raw))
    const repaired = (await request(patch('network'))).preferences
    assert.deepEqual(repaired, { revision: 1, visible: { ...valid.visible, network: false } })
    assert.deepEqual(service.read(), repaired)
  }
  assert.deepEqual(warnings, [])
})

test('10.2 commit failures and unexpected trigger mutations roll back without false acknowledgement', async t => {
  const { store, service, request, warnings } = fixture(t)
  const initial = service.save(patch('disk'))
  const exec = store.db.exec.bind(store.db)
  let failed = false
  store.db.exec = sql => { if (sql === 'COMMIT' && !failed) { failed = true; throw new Error('private-synthetic-commit') } return exec(sql) }
  try { assert.equal((await request(patch(), 500)).error.code, 'MONITOR_PREFERENCES_FAILED') } finally { store.db.exec = exec }
  assert.deepEqual(service.read(), initial)
  store.db.exec("CREATE TRIGGER monitor_test_mutate AFTER UPDATE ON meta WHEN NEW.key='monitor_preferences' BEGIN UPDATE meta SET value='{}' WHERE key=NEW.key; END")
  try { assert.equal((await request(patch(), 500)).error.code, 'MONITOR_PREFERENCES_FAILED') } finally { store.db.exec('DROP TRIGGER monitor_test_mutate') }
  assert.deepEqual(service.read(), initial)
  assert.ok(warnings.length >= 2)
  assert.ok(warnings.every(message => !message.includes('private-synthetic')))
  assert.equal((await request(patch())).preferences.revision, 2)
})

test('10.2 SQLite busy and closed stores fail explicitly without changing defaults', async t => {
  const { request, service, store, dataDir } = fixture(t)
  const otherStore = openShellDockStore({ dataDir })
  try {
    otherStore.db.exec('BEGIN IMMEDIATE')
    try { assert.equal((await request(patch(), 503)).error.code, 'STORE_BUSY') } finally { otherStore.db.exec('ROLLBACK') }
    assert.deepEqual(service.read(), defaults())
  } finally { otherStore.close() }
  store.close()
  assert.equal((await request(undefined, 503)).error.code, 'STORE_CLOSED')
  assert.equal((await request(patch(), 503)).error.code, 'STORE_CLOSED')
})

test('10.2 preferences reuse method, JSON content type and body-size restrictions', async t => {
  const { request, service } = fixture(t)
  for (const method of ['PATCH', 'PUT', 'DELETE', 'OPTIONS']) assert.equal((await request(patch(), 405, method)).error.code, 'METHOD_NOT_ALLOWED')
  for (const raw of ['[1,2]', 'null', '{broken']) assert.equal((await request({}, 400, 'POST', raw)).error.code, 'INVALID_JSON')
  assert.equal((await request(patch(), 415, 'POST', undefined, 'text/plain')).error.code, 'UNSUPPORTED_MEDIA_TYPE')
  assert.equal((await request({}, 413, 'POST', ' '.repeat(256 * 1024 + 1))).error.code, 'PAYLOAD_TOO_LARGE')
  assert.deepEqual(service.read(), defaults())
})
