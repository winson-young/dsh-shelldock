import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { openShellDockStore, DEFAULT_LAYOUT, SCHEMA_VERSION } from '../src/host/storage.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function setup(t, handlerOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-api-'))
  const store = openShellDockStore({ dataDir: dir })
  const handler = createApiHandler({ store, logger: { warn() {} }, ...handlerOptions })
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    handler.dispose()
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, store, handler, server, base: `http://127.0.0.1:${server.address().port}${SHELLDOCK_API_PREFIX}` }
}
function post(base, route, value, headers = { 'Content-Type': 'application/json' }) {
  return fetch(base + route, { method: 'POST', headers, body: typeof value === 'string' ? value : JSON.stringify(value) })
}
async function json(response) { return { status: response.status, headers: response.headers, data: await response.json() } }

test('TERM-08 local themes: return colors only, tolerate missing/deleted, incomplete and oversized files', async t => {
  const { base, dir } = await setup(t)
  const read = async () => (await json(await fetch(base + '/terminal-themes'))).data.themes
  assert.deepEqual(await read(), [])
  const folder = path.join(dir, 'themes')
  fs.mkdirSync(folder)
  const filename = path.join(folder, '海岸.ghostty')
  const content = ['foreground = #AABBCC', 'background=1e2233', 'cursor-color = #55aa88',
    'config-file = ignore-me', ...Array.from({ length: 16 }, (_, i) => `palette = ${i} = #abcd${i.toString(16).padStart(2, '0')}`)].join('\r\n')
  fs.writeFileSync(filename, content)
  fs.writeFileSync(path.join(folder, 'broken'), content.replace('#abcd00', 'bad'))
  fs.writeFileSync(path.join(folder, 'too-large'), content + ' '.repeat(65536))
  fs.writeFileSync(path.join(folder, '.hidden'), content)
  const themes = await read()
  assert.equal(themes.length, 1)
  assert.deepEqual(themes[0], { id: 'user:海岸.ghostty', name: '海岸', foreground: '#aabbcc', background: '#1e2233', cursor: '#55aa88',
    palette: Array.from({ length: 16 }, (_, i) => '#abcd0' + i.toString(16)) })
  fs.unlinkSync(filename)
  assert.deepEqual(await read(), [])
})

test('API health and bootstrap expose the stored defaults with no-store headers', async t => {
  const { base } = await setup(t)
  const health = await json(await fetch(base + '/health'))
  assert.equal(health.status, 200)
  assert.deepEqual(health.data, { ok: true, service: 'shelldock', schemaVersion: SCHEMA_VERSION, ready: true })
  assert.equal(health.headers.get('cache-control'), 'no-store')
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff')
  assert.match(health.headers.get('content-type'), /^application\/json/)
  const boot = await json(await fetch(base + '/bootstrap'))
  assert.equal(boot.status, 200)
  assert.equal(boot.data.ok, true)
  assert.equal(boot.data.settings.revision, 0)
  assert.equal(Object.keys(boot.data.settings.values).length, 45)
  assert.equal(boot.data.settings.values['editor.program'], '')
  assert.equal(boot.data.settings.values['editor.arguments'], '{file}')
  assert.equal(boot.data.settings.values['editor.debounceMs'], 500)
  assert.equal(boot.data.settings.values['general.addressBarStyle'], 'breadcrumb')
  assert.equal(boot.data.settings.values['general.followCwd'], true)
  assert.deepEqual(boot.data.layout.value, DEFAULT_LAYOUT)
  assert.deepEqual(boot.data.archives, [])
  assert.deepEqual(boot.data.backups, [])
  assert.equal((await json(await fetch(base + '/unknown'))).status, 404)
  assert.equal((await json(await fetch(base + '/archive'))).data.error.code, 'MISSING_ID')
  assert.equal((await json(await post(base, '/health', {}))).data.error.code, 'NOT_FOUND')
  assert.equal((await json(await fetch(base + '/health', { method: 'PUT' }))).data.error.code, 'METHOD_NOT_ALLOWED')
})

test('settings API validates HTTP input and preserves CAS against a second tab', async t => {
  const { base } = await setup(t)
  const saved = await json(await post(base, '/settings', { values: { 'terminal.copyOnSelect': true }, baseRevision: 0 }))
  assert.equal(saved.status, 200)
  assert.equal(saved.data.settings.revision, 1)
  assert.equal(saved.data.settings.values['terminal.copyOnSelect'], true)
  const conflict = await json(await post(base, '/settings', { values: { 'general.reduceMotion': true }, baseRevision: 0 }))
  assert.equal(conflict.status, 409)
  assert.equal(conflict.data.error.code, 'REVISION_CONFLICT')
  const boot = (await json(await fetch(base + '/bootstrap'))).data
  assert.equal(boot.settings.revision, 1)
  assert.equal(boot.settings.values['general.reduceMotion'], false)
  assert.equal(boot.settings.values['terminal.copyOnSelect'], true)
  for (const body of [{ values: { 'general.reduceMotion': true } }, { values: { 'general.reduceMotion': true }, baseRevision: -1 }, { values: {}, baseRevision: 1.5 }]) {
    const invalid = await json(await post(base, '/settings', body))
    assert.equal(invalid.status, 400)
    assert.equal(invalid.data.error.code, 'INVALID_REVISION')
  }
  for (const values of [{}, { 'not.a.setting': true }, { 'terminal.copyOnSelect': 'yes' }]) {
    const invalid = await json(await post(base, '/settings', { values, baseRevision: 1 }))
    assert.equal(invalid.status, 400)
  }
  assert.equal((await json(await post(base, '/settings', '[1,2]'))).data.error.code, 'INVALID_JSON')
  assert.equal((await json(await post(base, '/settings', '{broken'))).data.error.code, 'INVALID_JSON')
  assert.equal((await json(await post(base, '/settings', {}, { 'Content-Type': 'text/plain' }))).data.error.code, 'UNSUPPORTED_MEDIA_TYPE')
  const oversized = await json(await post(base, '/settings', JSON.stringify({ padding: 'x'.repeat(270 * 1024) })))
  assert.equal(oversized.status, 413)
  assert.equal(oversized.data.error.code, 'PAYLOAD_TOO_LARGE')
  assert.equal((await json(await fetch(base + '/bootstrap'))).data.settings.revision, 1)
})

test('layout API commits valid geometry and rejects stale or out-of-range changes', async t => {
  const { base } = await setup(t)
  const layout = { ...DEFAULT_LAYOUT, leftWidth: 333, dockWidth: 513, leftHidden: true, activeTool: 'transfers' }
  const saved = await json(await post(base, '/layout', { layout, baseRevision: 0 }))
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.data.layout.value, layout)
  assert.equal(saved.data.layout.revision, 1)
  const stale = await json(await post(base, '/layout', { layout: { ...layout, leftWidth: 350 }, baseRevision: 0 }))
  assert.equal(stale.status, 409)
  assert.equal(stale.data.error.code, 'REVISION_CONFLICT')
  assert.equal((await json(await post(base, '/layout', { layout: null, baseRevision: 1 }))).status, 400)
  assert.equal((await json(await post(base, '/layout', { layout: { ...layout, terminalHeight: 42 }, baseRevision: 1 }))).status, 400)
  assert.equal((await json(await post(base, '/layout', { layout }))).data.error.code, 'INVALID_REVISION')
  const envelope = await json(await post(base, '/layout', { layout: { value: layout, revision: 1 }, baseRevision: 1 }))
  assert.equal(envelope.status, 400)
  assert.equal(envelope.data.error.code, 'INVALID_LAYOUT')
  assert.equal((await json(await post(base, '/layout', { layout: { ...layout, unexpected: true }, baseRevision: 1 }))).status, 400)
  const boot = (await json(await fetch(base + '/bootstrap'))).data
  assert.deepEqual(boot.layout.value, layout)
  assert.equal(boot.layout.revision, 1)
})

test('archive API roundtrips chunked binary data, validates versions and preserves pending revisions', async t => {
  const { base } = await setup(t)
  const first = Buffer.alloc(150000); for (let i = 0; i < first.length; i++) first[i] = (i * 31 + 7) % 256
  const second = Buffer.from('second revision — 多字节正文', 'utf8')
  const put = (id, bytes, state, kind = 'draft') => post(base, '/archive', { id, kind, title: '接口测试', state, dataBase64: bytes.toString('base64') })
  const created = await json(await put('session-payload', first, 'synced'))
  assert.equal(created.status, 201)
  assert.deepEqual(created.data.archive, { ...created.data.archive, id: 'session-payload', version: 1, sha256: sha(first), size: first.length, state: 'synced' })
  assert.equal((await json(await put('session-payload', second, 'synced'))).data.archive.version, 2)
  const latest = (await json(await fetch(base + '/archive?id=session-payload'))).data
  assert.equal(latest.version, 2)
  assert.equal(latest.sha256, sha(second))
  assert.equal(Buffer.from(latest.dataBase64, 'base64').equals(second), true)
  const v1 = (await json(await fetch(base + '/archive?id=session-payload&version=1'))).data
  assert.equal(v1.version, 1)
  assert.equal(Buffer.from(v1.dataBase64, 'base64').equals(first), true)
  for (const version of ['0', '-1', '1.5', '1e1', '01', 'x']) {
    assert.equal((await json(await fetch(base + '/archive?id=session-payload&version=' + version))).data.error.code, 'INVALID_VERSION')
  }
  assert.equal((await json(await fetch(base + '/archive?id=missing'))).status, 404)
  assert.equal((await json(await put('session-payload', Buffer.from('x'), 'synced', 'other'))).status, 409)
  assert.equal((await json(await post(base, '/archive', { id: 'bad', kind: 'draft', dataBase64: 'not base64!!' }))).data.error.code, 'INVALID_BASE64')
  assert.equal((await json(await post(base, '/archive', { id: '', kind: 'draft', dataBase64: '' }))).status, 400)
  const v3 = await json(await put('session-payload', Buffer.from('still pending'), 'pending'))
  assert.equal(v3.data.archive.version, 3)
  assert.equal((await json(await post(base, '/archive/prune', { id: 42 }))).data.error.code, 'INVALID_ARCHIVE')
  const pruned = await json(await post(base, '/archive/prune', { id: 'session-payload' }))
  assert.equal(pruned.status, 200)
  assert.equal(pruned.data.ok, true)
  assert.equal(pruned.data.result.removedRevisions, 1)
  assert.ok(pruned.data.compact)
  assert.equal(pruned.data.maintenanceError, undefined)
  const listed = (await json(await fetch(base + '/bootstrap'))).data.archives.map(row => row.version)
  assert.deepEqual(listed, [2, 3])
  assert.equal((await json(await fetch(base + '/archive?id=session-payload&version=1'))).status, 404)
  assert.equal((await json(await fetch(base + '/archive?id=session-payload&version=3'))).data.state, 'pending')
})

test('archive size limit and maintenance failure are reported without claiming a rollback', async t => {
  const { base, store } = await setup(t, { maxArchiveBytes: 64 })
  const atLimit = await json(await post(base, '/archive', { id: 'at-limit', kind: 'draft', dataBase64: Buffer.alloc(64, 7).toString('base64') }))
  assert.equal(atLimit.status, 201)
  const tooLarge = await json(await post(base, '/archive', { id: 'too-large', kind: 'draft', dataBase64: Buffer.alloc(65, 7).toString('base64') }))
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.data.error.code, 'ARCHIVE_TOO_LARGE')
  await post(base, '/archive', { id: 'maintenance', kind: 'draft', state: 'synced', dataBase64: '' })
  await post(base, '/archive', { id: 'maintenance', kind: 'draft', state: 'synced', dataBase64: 'eA==' })
  store.compact = () => { throw new Error('simulated checkpoint failure') }
  const partial = await json(await post(base, '/archive/prune', { id: 'maintenance' }))
  assert.equal(partial.status, 200)
  assert.equal(partial.data.ok, true)
  assert.equal(partial.data.result.removedRevisions, 1)
  assert.equal(partial.data.compact, null)
  assert.equal(partial.data.maintenanceError.code, 'COMPACT_FAILED')
  assert.deepEqual((await json(await fetch(base + '/bootstrap'))).data.archives.map(row => row.version), [1, 2])
})
test('catalog event stream pushes external writes without exposing records, ignores rejected writes and closes on dispose', async t => {
  const { base, handler } = await setup(t)
  const req = http.get(base + '/events'); const response = await new Promise((resolve, reject) => { req.once('response', resolve); req.once('error', reject) }); response.setEncoding('utf8'); let buffer = ''; response.on('data', chunk => { buffer += chunk })
  const waitFor = async (pattern, label) => { const deadline = Date.now() + 1500; while (!pattern.test(buffer)) { if (Date.now() > deadline) throw new Error('event stream did not deliver ' + label + ': ' + buffer); await new Promise(resolve => setTimeout(resolve, 10)) } }
  assert.equal(response.statusCode, 200); assert.match(response.headers['content-type'], /^text\/event-stream/); assert.match(response.headers['cache-control'], /no-store/); assert.equal(response.headers['x-content-type-options'], 'nosniff')
  await waitFor(/retry: 1500/, 'subscription acknowledgement')
  const rejected = await post(base, '/folders/save', { name:'', parentId:null }); assert.equal(rejected.status, 400)
  const wrongMethod = await json(await post(base, '/events', {})); assert.equal(wrongMethod.status, 405); assert.equal(wrongMethod.data.error.code, 'METHOD_NOT_ALLOWED')
  await new Promise(resolve => setTimeout(resolve, 30)); assert.doesNotMatch(buffer, /event: catalog/)
  const saved = await json(await post(base, '/folders/save', { name:'外部入口写入', parentId:null })); assert.equal(saved.status, 200)
  await waitFor(/event: catalog\ndata: \{"seq":1,"at":"[0-9TZ:.\-]+"\}\n\n/, 'first catalog notification')
  const changed = await json(await post(base, '/folders/save', { id:saved.data.folder.id, baseRevision:saved.data.folder.revision, name:'另一入口改名', parentId:null })); assert.equal(changed.status, 200)
  await waitFor(/event: catalog\ndata: \{"seq":2,"at":/, 'second catalog notification')
  assert.doesNotMatch(buffer, /外部入口写入|另一入口改名|parentId|credential/)
  const ended = new Promise(resolve => response.once('end', resolve)); handler.dispose(); await ended
})
