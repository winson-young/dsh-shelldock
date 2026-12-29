import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { createConnectionService } from '../src/host/connections.js'
import { openShellDockStore } from '../src/host/storage.js'
import { createHistoryService } from '../src/host/history.js'
import { isSafeHistoryCommand } from '../src/shared/history.js'

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-history-'))
  const store = openShellDockStore({ dataDir })
  const catalog = createConnectionService({ store })
  const hosts = {}, clients = {}
  const connections = {
    getSessionHostId: id => hosts[id]?.id, getSessionClient: id => clients[id],
    getSessions: () => Object.entries(hosts).map(([sessionId, host]) => ({ ...host, sessionId })),
  }
  const warnings = []
  const handler = createApiHandler({ store, connections, editor: {}, logger: { warn: line => warnings.push(line) } })
  t.after(async () => {
    await handler.dispose(); await catalog.dispose(); store.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  for (const name of ['a', 'b']) {
    hosts[name] = await catalog.saveHost({ name, address: '127.0.0.1', port: 22, username: 'local', authType: 'password', credential: { mode: 'none' } })
    clients[name] = {}
  }
  hosts.second = hosts.a; clients.second = {}
  const request = async (action, body = {}, status = 200, method = 'POST') => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ sessionId: 'a', ...body }))]), {
      url: `${SHELLDOCK_API_PREFIX}/history/${action}`, method, headers: { 'content-type': 'application/json' },
    })
    let response
    await handler(req, { writeHead(code, headers) { response = { code, headers } }, end(json) { response.body = JSON.parse(json) } })
    assert.equal(response.code, status, JSON.stringify(response.body.error))
    assert.equal(response.headers['Cache-Control'], 'no-store')
    return response.body
  }
  return { store, catalog, hosts, clients, connections, warnings, request }
}

test('session-scoped recency, stars, persisted opt-out, clear and host deletion', async t => {
  const { request, catalog, hosts, store, connections } = await fixture(t)
  await request('record', { command: 'pwd' })
  await request('favorite', { command: 'pwd', favorite: true })
  await request('record', { command: 'echo 中文' })
  await request('record', { sessionId: 'second', command: 'pwd' })
  await request('record', { sessionId: 'b', command: 'ls' })
  const state = await request('config', { recording: false })
  assert.deepEqual(state.local, ['echo 中文', 'pwd'])
  assert.deepEqual(state.favorites, ['pwd'])
  assert.deepEqual(await request('record', { sessionId: 'second', command: 'date' }), { ok: true, recorded: false, recording: false })
  const reopened = openShellDockStore({ dataDir: store.dir })
  try { assert.equal((await createHistoryService(reopened, connections)('list', { sessionId: 'a' })).recording, false) }
  finally { reopened.close() }
  const cleared = await request('clear')
  assert.deepEqual(cleared.local, []); assert.deepEqual(cleared.favorites, []); assert.equal(cleared.recording, false)
  assert.deepEqual((await request('list', { sessionId: 'b' })).local, ['ls'])
  await request('config', { recording: true })
  await request('record', { command: 'id' })
  await catalog.deleteHost({ id: hosts.a.id, baseRevision: hosts.a.revision })
  await request('list', {}, 409)
  assert.deepEqual(store.db.prepare('SELECT command FROM command_history').all().map(row => row.command), ['ls'])
  assert.equal(store.db.prepare('SELECT count(*) n FROM history_config').get().n, 0)
})

test('history rejects untrusted targets, unsafe commands and malformed fields without echoing or logging them', async t => {
  const { request, warnings, store } = await fixture(t)
  for (const command of [null, 0, ' ', ' hidden', 'a\tb', 'a\nb', 'a\rb', 'a\x1bb', 'a\x7fb', 'a\u009bb', 'a\u2028b', 'a\u202eb', 'a\ufffdb', 'x'.repeat(4097),
    'curl -u a:sample', 'export API_KEY=sample', 'mysql -psample', 'curl https://u:sample@example.org', 'db_password=sample', 'AUTH_TOKEN=sample', 'echo Bearer sample']) {
    assert.equal(isSafeHistoryCommand(command), false)
    assert.ok(!JSON.stringify(await request('record', { command }, 400)).includes('sample'))
  }
  await request('record', { command: 'ls', sensitive: true }, 400)
  await request('list', { hostId: 'b' }, 400)
  await request('list', { sessionId: 'stale' }, 409)
  await request('list', {}, 404, 'GET')
  await request('config', { recording: 'false' }, 400)
  await request('config', {}, 400)
  await request('favorite', { command: 'ls', favorite: true }, 404)
  assert.equal(store.db.prepare('SELECT count(*) n FROM command_history').get().n, 0)
  store.db.exec(`INSERT INTO command_history(host_id,command,favorite) SELECT id,'bad'||char(0)||'hidden',1 FROM hosts;
    INSERT INTO command_history(host_id,command,favorite) SELECT id,'bad'||char(27),1 FROM hosts`)
  const state = await request('list')
  assert.deepEqual(state.local, []); assert.deepEqual(state.favorites, [])
  assert.deepEqual(warnings, [])
})

test('eviction respects both count and UTF-8 byte limits while retaining favorites', async t => {
  const { request, store, hosts } = await fixture(t)
  await request('record', { command: 'keep' })
  await request('favorite', { command: 'keep', favorite: true })
  const insert = store.db.prepare('INSERT INTO command_history(host_id,command) VALUES(?,?)')
  store._tx(() => {
    for (let i = 0; i < 500; i++) insert.run(hosts.a.id, `echo ${i}`)
    for (let i = 0; i < 200; i++) insert.run(hosts.b.id, `echo ${i} ${'字'.repeat(4000)}`)
  })
  await request('record', { command: 'latest' })
  const { local } = await request('list')
  assert.equal(local.length, 500)
  assert.deepEqual(local.slice(0, 2), ['keep', 'echo 2'])
  assert.equal(local.at(-1), 'latest')
  await request('record', { sessionId: 'b', command: 'latest' })
  const size = store.db.prepare('SELECT sum(length(CAST(command AS BLOB))) bytes FROM command_history WHERE host_id=?').get(hosts.b.id).bytes
  assert.ok(size > 2000000 && size <= 2 * 1024 * 1024)
})

function ssh(files) {
  const calls = []
  const client = { calls, sftp(callback) {
    calls.push('sftp')
    callback(null, {
      lstat(file, cb) {
        const value = files[file]
        if (value === undefined || value instanceof Error) return cb(value ?? Object.assign(new Error('missing'), { code: 2 }))
        cb(null, { size: Buffer.byteLength(value), mode: 0o100600 })
      },
      open(file, mode, cb) { calls.push([file, mode]); cb(null, Buffer.from(files[file])) },
      read(handle, bytes, offset, n, start, cb) { cb(null, handle.copy(bytes, offset, start, start + Math.min(n, 8192))) },
      close(handle, cb) { cb() }, end() { calls.push('end') },
    })
  } }
  return client
}

test('remote history requires opt-in, caches once per SSH connection and never persists remote entries', async t => {
  const { request, store, clients, warnings } = await fixture(t)
  clients.a = ssh({
    '.bash_history': 'x'.repeat(150000) + 'truncated\n#1730000000\nls\npwd\nbad\x1b[0m\nexport TOKEN=sample\n',
    '.zsh_history': ': 1730000001:0;echo 中文\n: 1730000002:1;ls\n: 1730000003:1;abc\\\ncontinued\n: broken metadata\n',
  })
  await request('record', { command: 'local' })
  assert.equal((await request('list')).remoteEnabled, false)
  assert.deepEqual(clients.a.calls, [])
  const enabled = await request('config', { remoteEnabled: true })
  assert.deepEqual(enabled.remote, ['pwd', 'echo 中文', 'ls'])
  await request('favorite', { command: 'ls', favorite: true }, 404)
  assert.deepEqual((await request('clear')).remote, enabled.remote)
  assert.deepEqual((await request('config', { remoteEnabled: false })).remote, [])
  await request('config', { remoteEnabled: true })
  assert.deepEqual(clients.a.calls, ['sftp', ['.bash_history', 'r'], ['.zsh_history', 'r'], 'end'])
  assert.equal((await request('list', { sessionId: 'b' })).remoteEnabled, false)
  clients.second = ssh({ '.bash_history': 'different\n', '.zsh_history': new Error('sample-private-error') })
  await request('record', { sessionId: 'second', command: 'still local' })
  assert.deepEqual(clients.second.calls, [])
  const next = await request('list', { sessionId: 'second' })
  assert.deepEqual(next.remote, ['different']); assert.equal(next.remoteError, true)
  assert.deepEqual(next.local, ['still local'])
  assert.ok(!JSON.stringify(next).includes('sample-private-error'))
  assert.deepEqual(store.db.prepare('SELECT command FROM command_history').all().map(row => row.command), ['still local'])
  assert.deepEqual(warnings, [])
})

test('concurrent reads share one attempt and a revoked consent never returns a pending response', async t => {
  const { connections, clients, store } = await fixture(t)
  const history = createHistoryService(store, connections)
  let opened = 0, release
  clients.a = { sftp(cb) { opened++; release = cb } }
  const enabled = history('config', { sessionId: 'a', remoteEnabled: true })
  const concurrent = history('list', { sessionId: 'a' })
  await history('config', { sessionId: 'second', remoteEnabled: false })
  const late = ssh({ '.bash_history': 'private\n' })
  late.sftp(release)
  assert.equal(opened, 1)
  for (const result of await Promise.all([enabled, concurrent])) {
    assert.equal(result.remoteEnabled, false)
    assert.deepEqual(result.remote, [])
  }
  assert.deepEqual(late.calls, ['sftp', 'end'])
})

test('an unavailable SFTP channel is cached without server details, and changing account revokes opt-in', async t => {
  const { clients, request, warnings, hosts, store } = await fixture(t)
  let attempts = 0
  clients.a = { sftp(cb) { attempts++; cb(new Error('private server message')) } }
  await request('record', { command: 'pwd' })
  await request('config', { remoteEnabled: true })
  const state = await request('list')
  assert.deepEqual(state.local, ['pwd'])
  assert.equal(state.remoteError, true); assert.equal(attempts, 1)
  assert.ok(!JSON.stringify(state).includes('private server message'))
  assert.deepEqual(warnings, [])
  store.db.prepare('UPDATE hosts SET username=? WHERE id=?').run('other', hosts.a.id)
  await request('list', {}, 409)
  hosts.a = { ...hosts.a, username: 'other' }
  clients.a = ssh({})
  assert.equal((await request('list')).remoteEnabled, false)
  assert.deepEqual(clients.a.calls, [])
})
