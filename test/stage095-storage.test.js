import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { openShellDockStore, SCHEMA_VERSION } from '../src/host/storage.js'
import { createCommandLibraryService, COMMAND_DRAFT_MAX_BYTES, COMMAND_LIBRARY_BODY_BYTES, COMMAND_DRAFT_BODY_BYTES } from '../src/host/command-library.js'

const command = (patch = {}) => ({ id: 'cmd-1', name: '', command: 'pwd', groupId: null, favorite: false, appendReturn: true, template: false, ...patch })
const lib = (commands = [command()], groups = [], baseRevision = 0) => ({ baseRevision, commands, groups })
const draft = (text = '', baseRevision = 0) => ({ baseRevision, text, appendReturn: true, removeSent: false })
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-commands-'))
  const store = openShellDockStore({ dataDir, busyTimeoutMs: 10, maxRetries: 0 })
  const warnings = []
  const handler = createApiHandler({ store, connections: {}, editor: {}, logger: { warn: value => warnings.push(value) } })
  const service = createCommandLibraryService(store)
  t.after(async () => { await handler.dispose(); store.close(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const request = async (route, body, expected = 200, method = body === undefined ? 'GET' : 'POST', raw) => {
    const req = Object.assign(Readable.from([Buffer.from(raw ?? JSON.stringify(body ?? {}))]), {
      url: SHELLDOCK_API_PREFIX + '/commands/' + route, method, headers: { 'content-type': 'application/json' },
    })
    let response
    await handler(req, { writeHead(status, headers) { response = { status, headers } }, end(json) { response.body = JSON.parse(json) } })
    assert.equal(response.status, expected, JSON.stringify(response.body.error))
    assert.equal(response.headers['Cache-Control'], 'no-store')
    assert.equal(response.headers['X-Content-Type-Options'], 'nosniff')
    return response.body
  }
  return { store, service, request, warnings, dataDir }
}

test('09.5 additive schema starts uninitialized, keeps library and draft independent, and survives reopening', async t => {
  const { store, request, dataDir } = fixture(t)
  assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='command_documents'").get().n, 0)
  assert.deepEqual(await request('library'), { ok: true, library: { revision: 0, commands: [], groups: [] } })
  assert.deepEqual(await request('draft'), { ok: true, draft: { revision: 0, text: '', appendReturn: true, removeSent: false } })
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  const first = (await request('library', lib())).library
  assert.equal(first.revision, 1)
  assert.equal((await request('draft')).draft.revision, 0)
  const savedDraft = (await request('draft', { ...draft('echo 中文'), appendReturn: false, removeSent: true })).draft
  const reopened = openShellDockStore({ dataDir })
  try {
    const second = createCommandLibraryService(reopened)
    assert.deepEqual(second.readLibrary(), first)
    assert.deepEqual(second.readDraft(), savedDraft)
  } finally { reopened.close() }
  assert.equal(store.db.prepare('SELECT count(*) n FROM audit_log').get().n, 0)
})

test('09.5 ordered groups and commands round-trip flags, empty names, templates and LF normalization', async t => {
  const { request } = fixture(t)
  const groups = [{ id: 'g-b', name: '组二' }, { id: 'g-a', name: '组一' }]
  const commands = [command({ id: 'second', groupId: 'g-a', favorite: true, appendReturn: false, builtin: true }),
    command({ id: 'first', name: '多行', command: 'cd {{目录}}\r\nls\rdate', template: true, groupId: 'g-b' })]
  const saved = (await request('library', lib(commands, groups))).library
  assert.deepEqual(saved.groups, groups)
  assert.deepEqual(saved.commands, [commands[0], { ...commands[1], command: 'cd {{目录}}\nls\ndate' }])
  const next = (await request('library', lib([saved.commands[1], { ...saved.commands[0], groupId: null }], [groups[0]], saved.revision))).library
  assert.deepEqual(next.commands.map(c => c.id), ['first', 'second'])
  const cleared = (await request('library', lib([], [], next.revision))).library
  assert.deepEqual(cleared, { revision: 3, commands: [], groups: [] })
})

test('09.5 two windows cannot overwrite first migration or a newer draft, and conflict includes current snapshot', async t => {
  const { request, dataDir } = fixture(t)
  const otherStore = openShellDockStore({ dataDir })
  try {
    const other = createCommandLibraryService(otherStore)
    assert.equal(other.readLibrary().revision, 0)
    const current = (await request('library', lib([command({ command: 'ls' })]))).library
    assert.throws(() => other.saveLibrary(lib()), error => error.code === 'REVISION_CONFLICT' && error.status === 409 && JSON.stringify(error.details.library) === JSON.stringify(current))
    const conflict = await request('library', lib(), 409)
    assert.equal(conflict.error.code, 'REVISION_CONFLICT')
    assert.deepEqual(conflict.error.details.library, current)
    const state = (await request('draft', draft('draft one'))).draft
    assert.equal(other.readDraft().revision, 1)
    const draftConflict = await request('draft', draft('old draft'), 409)
    assert.deepEqual(draftConflict.error.details.draft, state)
    assert.deepEqual(other.readLibrary(), current)
  } finally { otherStore.close() }
})

test('09.5 strict fields, identifiers, counts and group references reject atomically', async t => {
  const { request } = fixture(t)
  const invalidCommands = [command({ id: '' }), command({ id: 'x'.repeat(81) }), command({ id: '../x' }),
    command({ command:'   ' }),
    command({ name: 'x'.repeat(121) }), command({ command: 'x'.repeat(16385) }), command({ groupId: 'missing' }),
    command({ favorite: 1 }), command({ appendReturn: 'true' }), command({ template: undefined }), command({ builtin: null }), command({ extra: true })]
  for (const item of invalidCommands) assert.equal((await request('library', lib([item]), 400)).error.code, 'INVALID_COMMAND_DATA')
  for (const body of [lib([command(), command()]), lib([], [{ id: 'g', name: '' }]), lib([], [{ id: 'g', name: '   ' }]),
    lib([], [{ id:'all', name:'group' }]), lib([], [{ id:'ungrouped', name:'group' }]),
    lib([], [{ id: 'g', name: 'x'.repeat(61) }]), lib([], [{ id: 'g', name: 'a' }, { id: 'g', name: 'b' }]),
    lib(Array.from({ length: 501 }, (_, i) => command({ id: 'c' + i }))),
    lib([], Array.from({ length: 101 }, (_, i) => ({ id: 'g' + i, name: 'g' }))),
    { ...lib(), baseRevision: -1 }, { ...lib(), baseRevision: 0.5 }, { ...lib(), baseRevision: '0' }, { ...lib(), unknown: true }]) {
    await request('library', body, 400)
  }
  for (const body of [{ ...draft(), removeSent: undefined }, { ...draft(), appendReturn: 1 }, { ...draft(), extra: true }, { ...draft(), text: null }]) await request('draft', body, 400)
  assert.deepEqual((await request('library')).library, { revision: 0, commands: [], groups: [] })
  assert.equal((await request('draft')).draft.revision, 0)
})

test('09.5 500 commands, 100 groups, long commands and exact UTF-8 draft limit persist without truncation', async t => {
  const { request } = fixture(t)
  const groups = Array.from({ length: 100 }, (_, i) => ({ id: 'g' + i, name: '组' + i }))
  const commands = Array.from({ length: 500 }, (_, i) => command({ id: 'c' + i, groupId: 'g' + (i % 100), command: i === 0 ? 'x'.repeat(16384) : 'pwd' }))
  assert.deepEqual((await request('library', lib(commands, groups))).library.commands, commands)
  const text = '字'.repeat(Math.floor(COMMAND_DRAFT_MAX_BYTES / 3)) + 'x'
  assert.equal(Buffer.byteLength(text), COMMAND_DRAFT_MAX_BYTES)
  const saved = (await request('draft', draft(text))).draft
  assert.equal(saved.text, text)
  assert.equal((await request('draft', draft(text + 'x', 1), 413)).error.code, 'COMMAND_DRAFT_TOO_LARGE')
  assert.equal((await request('draft')).draft.text, text)
  const escaped = JSON.stringify(draft('\t'.repeat(20000), 1))
  assert.equal((await request('draft', {}, 200, 'POST', escaped)).draft.text.length, 20000)
})

test('09.5 transport and serialized library limits reject whole changes, including giant unbroken draft lines', async t => {
  const { service, request } = fixture(t)
  const oversized = lib(Array.from({ length: 300 }, (_, i) => command({ id: 'c' + i, command: 'x'.repeat(16384) })))
  assert.throws(() => service.saveLibrary(oversized), { code: 'COMMAND_LIBRARY_TOO_LARGE', status: 413 })
  assert.equal((await request('library', oversized, 413)).error.code, 'PAYLOAD_TOO_LARGE')
  assert.equal((await request('draft', {}, 413, 'POST', ' '.repeat(COMMAND_DRAFT_BODY_BYTES + 1))).error.code, 'PAYLOAD_TOO_LARGE')
  assert.equal((await request('library')).library.revision, 0)
  const text = 'mysql '.repeat(160000)
  assert.equal((await request('draft', draft(text))).draft.text, text)
  assert.equal(COMMAND_LIBRARY_BODY_BYTES, 4 * 1024 * 1024)
})

test('09.5 credentials in commands, names, groups and drafts are rejected without logging or reflecting values', async t => {
  const { request, store, warnings } = fixture(t)
  const samples = ['password=x', 'token=x', 'export API_KEY=sample-private-value', 'curl --password abc', 'curl -u person:abc',
    'mysql -pabc', 'redis-cli -a abc', 'sshpass -p abc ssh local', 'sudo -S', 'Authorization: Bearer abc',
    'Authorization: Basic YTpi', 'curl https://person:abc@example.org', 'ghp_' + 'A'.repeat(25),
    'sk-' + 'a'.repeat(10), '{{ghp_' + 'A'.repeat(25) + '}}', '$ghp_' + 'A'.repeat(25),
    '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', '密码=abc']
  for (const text of samples) {
    const result = await request('draft', draft(text), 400)
    assert.equal(result.error.code, 'COMMAND_SECRET_DETECTED')
    assert.ok(!JSON.stringify(result).includes(text))
    await request('library', lib([command({ command: text })]), 400)
  }
  await request('library', lib([command({ name: 'password=x' })]), 400)
  await request('library', lib([], [{ id: 'group', name: 'token=x' }]), 400)
  await request('library', lib([command({ id: 'ghp_' + 'A'.repeat(25) })]), 400)
  assert.deepEqual(warnings, [])
  assert.equal((await request('library')).library.revision, 0)
  assert.equal((await request('draft')).draft.revision, 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM audit_log').get().n, 0)
})

test('09.5 parameter and environment references work, normal Unicode and shell scripts remain usable', async t => {
  const { request } = fixture(t)
  const text = [
    'export API_KEY={{令牌}}',
    'curl -H "Authorization: Bearer {{访问令牌}}" https://example.org',
    'command --password "${PASSWORD}"',
    'token=$TOKEN',
    'for entry in *.log; do\n\tprintf "%s\n" "$entry"\ndone',
    'echo \ud83d\ude00 中文',
  ].join('\n')
  assert.equal((await request('draft', draft(text))).draft.text, text)
  assert.equal((await request('library', lib([command({ command: text, template: true })]))).library.commands[0].command, text)
})

test('09.5 control characters and malformed Unicode never persist; LF and tabs remain supported in bodies', async t => {
  const { request } = fixture(t)
  for (const character of ['\u0000', '\u0001', '\u001b', '\u007f', '\u009b', '\u2028', '\u202e', '\u2066', '\ufffd', '\ud800']) {
    await request('draft', draft('before' + character + 'after'), 400)
    await request('library', lib([command({ name: 'before' + character + 'after' })]), 400)
  }
  await request('library', lib([command({ name: 'line\nname' })]), 400)
  await request('library', lib([], [{ id: 'g', name: 'line\tname' }]), 400)
  assert.equal((await request('draft', draft('a\r\nb\rc\n\td'))).draft.text, 'a\nb\nc\n\td')
})

test('09.5 damaged or secret-bearing snapshots fail closed on read and save, even after reopening', async t => {
  const { request, store, dataDir, warnings } = fixture(t)
  await request('draft')
  const update = store.db.prepare("UPDATE command_documents SET revision=1,value_json=? WHERE kind='draft'")
  const invalidBytes = [Buffer.from('{broken-secret'), Buffer.from(JSON.stringify({ text: 'token=x', appendReturn: true, removeSent: false })),
    Buffer.from(JSON.stringify({ text: 'a\r\nb', appendReturn: true, removeSent: false })),
    Buffer.from(JSON.stringify({ text: '', appendReturn: 0, removeSent: false })), Buffer.from([0xff, 0xfe]),
    Buffer.concat([Buffer.from(JSON.stringify({ text: '', appendReturn: true, removeSent: false })), Buffer.from([0]), Buffer.from('private-tail')]) ]
  for (const bytes of invalidBytes) {
    update.run(bytes)
    assert.equal((await request('draft', undefined, 422)).error.code, 'COMMAND_DATA_CORRUPT')
    assert.equal((await request('draft', draft('replacement', 1), 422)).error.code, 'COMMAND_DATA_CORRUPT')
    assert.deepEqual(Buffer.from(store.db.prepare("SELECT value_json FROM command_documents WHERE kind='draft'").get().value_json), bytes)
  }
  store.db.prepare("UPDATE command_documents SET revision=0,value_json=? WHERE kind='draft'").run(JSON.stringify({ text: 'unexpected', appendReturn: true, removeSent: false }))
  await request('draft', undefined, 422)
  store.db.exec("DELETE FROM command_documents WHERE kind='draft'")
  const reopened = openShellDockStore({ dataDir })
  try { assert.throws(() => createCommandLibraryService(reopened).readDraft(), { code: 'COMMAND_DATA_CORRUPT' }) } finally { reopened.close() }
  await request('draft', draft(), 422)
  assert.deepEqual(warnings, [])
})

test('09.5 failed commit and trigger corruption roll back atomically, with no private text in errors or logs', async t => {
  const { request, store, warnings } = fixture(t)
  await request('library')
  const exec = store.db.exec.bind(store.db)
  let failed = false
  store.db.exec = sql => { if (sql === 'COMMIT' && !failed) { failed = true; throw new Error('private-synthetic-commit-value') } return exec(sql) }
  try { assert.equal((await request('library', lib(), 500)).error.code, 'COMMAND_STORE_FAILED') } finally { store.db.exec = exec }
  assert.equal((await request('library')).library.revision, 0)
  store.db.exec("CREATE TRIGGER command_test_fail BEFORE UPDATE ON command_documents BEGIN SELECT RAISE(ABORT,'private-trigger-value'); END")
  assert.equal((await request('library', lib(), 500)).error.code, 'COMMAND_STORE_FAILED')
  store.db.exec('DROP TRIGGER command_test_fail')
  store.db.exec("CREATE TRIGGER command_test_mutate AFTER UPDATE ON command_documents BEGIN UPDATE command_documents SET value_json='{}' WHERE kind=NEW.kind; END")
  assert.equal((await request('library', lib(), 422)).error.code, 'COMMAND_DATA_CORRUPT')
  store.db.exec('DROP TRIGGER command_test_mutate')
  assert.equal((await request('library')).library.revision, 0)
  assert.ok(warnings.length >= 2)
  assert.ok(warnings.every(value => !value.includes('private-synthetic') && !value.includes('private-trigger')))
  assert.equal((await request('library', lib())).library.revision, 1)
})

test('09.5 command routes keep method and JSON validation and surface closed store safely', async t => {
  const { request, store } = fixture(t)
  await request('library', {}, 405, 'DELETE')
  await request('draft', {}, 405, 'PUT')
  assert.equal((await request('library', {}, 400, 'POST', '[1,2]')).error.code, 'INVALID_JSON')
  assert.equal((await request('draft', {}, 400, 'POST', '{not-json')).error.code, 'INVALID_JSON')
  await request('library')
  store.close()
  assert.equal((await request('library', undefined, 503)).error.code, 'STORE_CLOSED')
})
