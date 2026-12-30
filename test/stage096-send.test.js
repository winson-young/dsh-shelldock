import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import iconv from 'iconv-lite'
import ssh2 from 'ssh2'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { createCommandSender } from '../src/host/command-send.js'
import { createConnectionService } from '../src/host/connections.js'
import { openShellDockStore } from '../src/host/storage.js'
import { createTerminalService } from '../src/host/terminal.js'

const request = (targets, options) => ({ requestId: randomUUID(), command: 'echo 一', appendReturn: true, recordHistory: false, targets, ...options })

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-send-'))
  const store = openShellDockStore({ dataDir })
  const catalog = createConnectionService({ store })
  const clients = new Map(), hosts = new Map(), streams = new Map(), logs = [], writes = []
  const logger = { debug: text => logs.push(text), warn: text => logs.push(text) }
  const connections = {
    getSessionHostId: id => hosts.get(id)?.id, getSessionClient: id => clients.get(id),
    getSessions: () => [...hosts].map(([sessionId, host]) => ({ ...host, sessionId })),
    isExecEnabled: id => clients.get(id)?.enabled,
  }
  const terminal = createTerminalService({ connections, logger })
  const handler = createApiHandler({ store, terminal, connections, logger, editor: {} })
  t.after(async () => {
    await handler.dispose(); terminal.dispose(); await catalog.dispose(); store.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
    for (const client of clients.values()) if ('execs' in client) assert.equal(client.execs, 0)
  })
  for (const name of ['a', 'b']) {
    hosts.set(name, await catalog.saveHost({ name, address: '127.0.0.1', port: 22, username: name, authType: 'password', credential: { mode: 'none' } }))
  }
  hosts.set('second', hosts.get('a')); hosts.set('quick', { id: null, temporary: true })
  const fakeClient = () => Object.assign(new EventEmitter(), {
    execs: 0, enabled: true, exec() { this.execs++ }, shell(options, callback) { this.open = callback },
  })
  function pane(sessionId, encoding = 'utf-8', wait = false) {
    if (!clients.has(sessionId)) clients.set(sessionId, fakeClient())
    const { terminalId } = terminal.create(sessionId, { encoding })
    const stream = Object.assign(new EventEmitter(), { write(bytes) { writes.push({ terminalId, bytes }); return false }, end() {} })
    streams.set(terminalId, stream)
    if (!wait) clients.get(sessionId).open(null, stream)
    return { sessionId, terminalId }
  }
  async function post(route, body, status = 200) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST', url: SHELLDOCK_API_PREFIX + route, headers: { 'content-type': 'application/json' },
    })
    let result, code
    await handler(req, { writeHead(s) { code = s }, end(json) { result = JSON.parse(json) } })
    assert.equal(code, status, JSON.stringify(result.error))
    assert.equal(result.ok, status === 200)
    if (!result.ok) assert.equal(typeof result.error.message, 'string')
    return result
  }
  const send = (body, status) => post('/commands/send', body, status)
  const history = (sessionId, action = 'list', options = {}) => post('/history/' + action, { sessionId, ...options })
  return { pane, clients, terminal, connections, streams, logs, writes, send, history, store }
}

test('send: ordered SSH PTY inputs use the pane encoding and an explicit final return', async t => {
  const { pane, send, writes, terminal } = await fixture(t)
  const a = pane('a'), b = pane('b', 'gb18030'), second = pane('second')
  const submitted = []
  terminal.subscribe(a.terminalId, event => submitted.push(event), { replay: false, submitted: true })
  const targets = [b, a, second]
  const command = '你好\r\n二\r三\n四\u2028五\u2029六\n\n'
  const payload = '你好\r二\r三\r四\r五\r六'
  assert.deepEqual(await send(request(targets, { command, appendReturn: false })), { ok: true, results: targets.map(p => ({ ...p, ok: true })) })
  assert.deepEqual(writes, targets.map(({ terminalId }, i) => ({ terminalId, bytes: i ? Buffer.from(payload) : iconv.encode(payload, 'gb18030') })))
  assert.deepEqual(submitted, [{ type: 'submitted', terminalId: a.terminalId }])
  await send(request([a], { command }))
  assert.deepEqual(writes.at(-1).bytes, Buffer.from(payload + '\r'))
  await send(request([a], { command: '😊'.repeat(8192) }))
  assert.equal(writes.at(-1).bytes.length, 32769)
})

test('send: malformed fields, controls, duplicate PTYs and excessive target counts write nothing', async t => {
  const { pane, send, writes, clients } = await fixture(t)
  const a = pane('a')
  for (const command of [null, '', '  ', '\t', '😊'.repeat(8192) + 'x', 'a\x1b[201~', 'a\0', 'a\x7f', 'a\u009b', 'a\u202e', 'a\u2067', 'a\b', '\ud800']) {
    assert.equal((await send(request([a], { command }), 400)).error.code, 'INVALID_COMMAND')
  }
  for (const targets of [[], null, [null], [a, a], [{ sessionId: 'a' }], [{ ...a, hostId: 'b' }],
    Array.from({ length: 65 }, (_, i) => ({ sessionId: 's' + i, terminalId: 't' + i }))]) {
    assert.equal((await send(request(targets), 400)).error.code, 'INVALID_COMMAND_TARGETS')
  }
  for (const fields of [{ recordHistory: 1 }, { appendReturn: null }, { requestId: 'x' }, { execEnabled: true }]) {
    assert.equal((await send(request([a], fields), 400)).error.code, 'INVALID_COMMAND_SEND')
  }
  assert.deepEqual(writes, []); assert.equal(clients.get('a').execs, 0)
})

test('send: both session and PTY must be unique, even for two ready splits', async t => {
  const { pane, send, writes } = await fixture(t)
  const first = pane('a'), split = pane('a'), other = pane('b')
  for (const targets of [[other, first, split], [other, { ...first, terminalId: other.terminalId }]]) {
    assert.equal((await send(request(targets), 400)).error.code, 'INVALID_COMMAND_TARGETS')
  }
  assert.deepEqual(writes, [])
})

test('send: reject the entire batch before writing or queuing on any invalid target', async t => {
  const { pane, send, clients, terminal, streams, writes } = await fixture(t)
  const a = pane('a'), b = pane('b'), pending = pane('b', 'utf-8', true)
  const reject = (target, status = 409) => send(request([a, target]), status)
  await reject(pending)
  clients.get('b').open(null, streams.get(pending.terminalId))
  pane('second')
  await reject({ ...b, sessionId: 'second' })
  await reject({ ...b, sessionId: 'gone' })
  await reject({ ...b, terminalId: 'missing' })
  const client = clients.get('b')
  client.enabled = 1
  assert.equal((await reject(b, 403)).error.code, 'EXEC_DISABLED')
  client.enabled = true; client._sock = { destroyed: true }
  await reject(b)
  delete client._sock; clients.set('b', clients.get('a'))
  await reject(b)
  clients.set('b', client)
  const stream = streams.get(b.terminalId)
  stream.writable = false; await reject(b)
  stream.writable = true; stream.outgoing = { state: 'closing' }; await reject(b)
  stream.outgoing.state = 'open'; stream.emit('exit', 0); await reject(b)
  terminal.close(b.terminalId); await reject(b)
  assert.deepEqual(writes, []); assert.equal(client.execs, 0)
})

test('send: write failures are isolated, private, never replayed or recorded as successful', async t => {
  const { pane, send, streams, logs, writes, history } = await fixture(t)
  const a = pane('a'), b = pane('b'), c = pane('quick'), d = pane('second')
  streams.get(b.terminalId).write = bytes => { throw new Error(bytes.toString()) }
  streams.get(c.terminalId).write = function (bytes) { this.emit('error', new Error(bytes.toString())) }
  const body = request([a, b, c, d], { command: 'unique-failure-content', recordHistory: true })
  const result = await send(body)
  assert.deepEqual(result.results.map(row => row.ok), [true, false, false, true])
  assert.equal(typeof result.results[1].error, 'string')
  assert.doesNotMatch(JSON.stringify({ result, logs }), /unique-failure-content/)
  assert.equal((await send({ ...body, requestId: body.requestId.toUpperCase(), targets: [a] }, 409)).error.code, 'COMMAND_REPLAY')
  assert.deepEqual(writes.map(w => w.terminalId), [a.terminalId, d.terminalId])
  assert.deepEqual((await history('a')).local, [body.command]); assert.deepEqual((await history('b')).local, [])
})

test('send: request IDs expire but capacity pressure cannot evict an unexpired entry', () => {
  let time = 0, writes = 0
  const sender = createCommandSender({ now: () => time, connections: { getSessionClient: () => ({}), isExecEnabled: () => true },
    terminal: { commandReady: () => true, input() { writes++; return true } } })
  const first = request([{ sessionId: 'a', terminalId: 't' }])
  sender(first)
  for (let i = 1; i < 4096; i++) sender({ ...first, requestId: randomUUID() })
  assert.throws(() => sender({ ...first, requestId: randomUUID() }), { code: 'COMMAND_SEND_BUSY' })
  assert.throws(() => sender(first), { code: 'COMMAND_REPLAY' })
  time += 300001; sender(first)
  assert.equal(writes, 4097)
})

test('send: history respects host consent, sensitivity of the whole draft and unsubmitted tails', async t => {
  const { pane, send, history, store, logs } = await fixture(t)
  const targets = [pane('a'), pane('second'), pane('b'), pane('quick')]
  await history('b', 'config', { recording: false })
  const sendDraft = (command, recordHistory = true) => send(request(targets, { command, recordHistory, appendReturn: false }))
  const result = await sendDraft('echo one\r\n\npwd\u2028echo one\nnot-sent')
  assert.deepEqual(result.results, targets.map(p => ({ ...p, ok: true })))
  await sendDraft('no-return')
  await sendDraft('unchecked\nend', false)
  await sendDraft('should-not-stay\nexport API_KEY=private-example')
  await sendDraft('-----BEGIN PRIVATE KEY-----\nbody-fragment\n-----END PRIVATE KEY-----')
  await sendDraft(' hidden\nvisible\nmore')
  assert.deepEqual((await history('a')).local, ['pwd', 'echo one'])
  assert.deepEqual((await history('b')).local, [])
  assert.equal(store.db.prepare('SELECT count(*) n FROM command_history').get().n, 2)
  const audit = store.db.prepare('SELECT * FROM audit_log').all()
  assert.doesNotMatch(JSON.stringify({ logs, audit }), /echo one|not-sent|unchecked|private-example|body-fragment/)
})

test('send: a long paste uses one history transaction per host and keeps stars and recency', async t => {
  const { pane, send, history, store } = await fixture(t)
  const targets = [pane('a'), pane('second')]
  await history('a', 'record', { command: 'pwd' })
  await history('a', 'favorite', { command: 'pwd', favorite: true })
  let transactions = 0
  const original = store._tx.bind(store)
  store._tx = (fn, label) => { if (label === 'history-record') transactions++; return original(fn, label) }
  const command = ['pwd', ...Array.from({ length: 2000 }, (_, i) => 'c' + i)].join('\n')
  await send(request(targets, { command, recordHistory: true }))
  assert.equal(transactions, 1)
  const { local, favorites } = await history('a')
  assert.equal(local.length, 500); assert.deepEqual(favorites, ['pwd'])
  assert.deepEqual(local.slice(0, 2), ['pwd', 'c1501']); assert.equal(local.at(-1), 'c1999')
})

test('send: history failure never turns a PTY write into a retryable failure', async t => {
  const { pane, send, history, store, writes } = await fixture(t)
  const a = pane('a'), b = pane('b')
  const body = request([a, b], { recordHistory: true })
  store.failNext('history-record')
  assert.deepEqual(await send(body), { ok: true, results: [{ ...a, ok: true, historyFailed: true }, { ...b, ok: true }] })
  await send(body, 409)
  assert.equal(writes.length, 2)
  assert.deepEqual((await history('a')).local, []); assert.deepEqual((await history('b')).local, [body.command])
})

test('send: an SSH loopback receives exactly the bytes of each live PTY, without exec', { timeout: 10000 }, async t => {
  const { clients, terminal, send } = await fixture(t)
  const received = []
  const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, socket => {
    socket.on('error', () => {})
    socket.on('authentication', ctx => ctx.accept())
    socket.on('ready', () => socket.on('session', accept => {
      const session = accept()
      session.on('pty', yes => yes?.())
      session.on('exec', () => assert.fail('unexpected exec'))
      session.on('shell', yes => {
        const stream = yes(), chunks = []
        stream.on('error', () => {})
        received.push(new Promise(resolve => stream.on('data', chunk => {
          chunks.push(chunk)
          if (chunk.includes(13)) resolve(Buffer.concat(chunks))
        })))
      })
    }))
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const targets = []
  for (const [sessionId, encoding] of [['a', 'gb18030'], ['b', 'utf-8']]) {
    const client = new ssh2.Client()
    t.after(() => client.end())
    client.connect({ host: '127.0.0.1', port: server.address().port, username: 'loopback', readyTimeout: 5000 })
    await once(client, 'ready')
    client.enabled = true; clients.set(sessionId, client)
    const { terminalId } = terminal.create(sessionId, { encoding })
    await new Promise(resolve => terminal.subscribe(terminalId, frame => { if (frame.type === 'ready') resolve() }, { ready: true }))
    targets.push({ terminalId, sessionId })
  }
  const body = request(targets)
  const responses = await Promise.all([send(body), send(body, 409)])
  assert.deepEqual(responses[0].results.map(r => r.ok), [true, true])
  assert.equal(responses[1].error.code, 'COMMAND_REPLAY')
  assert.deepEqual(await Promise.all(received), [iconv.encode('echo 一\r', 'gb18030'), Buffer.from('echo 一\r')])
})

test('send: if a synchronous write closes a later PTY, skip just that target and continue', async t => {
  const { pane, streams, terminal, send, writes } = await fixture(t)
  const targets = Array.from({ length: 64 }, (_, i) => pane('s' + i))
  const first = streams.get(targets[0].terminalId)
  const write = first.write
  first.write = bytes => { terminal.close(targets[1].terminalId); return write(bytes) }
  const result = await send(request(targets))
  assert.equal(result.results.length, 64)
  assert.deepEqual(result.results.filter(r => !r.ok).map(r => r.terminalId), [targets[1].terminalId])
  assert.equal(writes.length, 63)
})
