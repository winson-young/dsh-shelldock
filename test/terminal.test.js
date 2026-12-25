import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import ssh2 from 'ssh2'
import { createTerminalService, MAX_TERMINAL_BUFFER_BYTES } from '../src/host/terminal.js'

const { Server, Client, utils } = ssh2
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, { timeout = 5000, label = '条件' } = {}) {
  const started = Date.now()
  for (;;) {
    let value
    try { value = predicate() } catch { value = undefined }
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`等待${label}超时（${timeout}ms）`)
    await delay(10)
  }
}

const hasError = (status, code) => error => {
  assert.equal(error.status, status)
  assert.equal(error.code, code)
  assert.equal(typeof error.message, 'string')
  assert.match(error.message, /[\u4e00-\u9fff]/)
  return true
}

async function startSshHarness() {
  const channels = []
  const sockets = []
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, socket => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.on('authentication', ctx => ctx.accept())
    socket.on('ready', () => {
      socket.on('session', accept => {
        const session = accept()
        const record = { pty: null, windows: [], received: [], stream: null }
        channels.push(record)
        session.on('pty', (yes, no, info) => { record.pty = info; yes?.() })
        session.on('window-change', (yes, no, info) => { record.windows.push(info); yes?.() })
        session.on('shell', yes => {
          const stream = yes()
          record.stream = stream
          stream.on('error', () => {})
          stream.on('data', chunk => {
            record.received.push(Buffer.from(chunk))
            try { stream.write(chunk) } catch {}
          })
        })
      })
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
  const port = server.address().port
  const clients = []
  async function connect() {
    const client = new Client()
    clients.push(client)
    client.on('error', () => {})
    await new Promise((resolve, reject) => {
      client.once('ready', resolve)
      client.once('error', reject)
      client.connect({ host: '127.0.0.1', port, username: 'tester', password: 'secret', readyTimeout: 5000 })
    })
    return client
  }
  return {
    port, channels, clients, connect,
    async close() {
      for (const client of clients) { try { client.end() } catch {} }
      for (const socket of sockets) { try { socket.end() } catch {} }
      await Promise.race([new Promise(resolve => server.close(() => resolve())), delay(1000)])
    },
  }
}

test('真实 SSH：多个独立终端、PTY 参数、回放、中文回显、resize 与退出后保留缓冲', async t => {
  const harness = await startSshHarness()
  const sessions = new Map()
  const service = createTerminalService({ connections: { getSessionClient: id => sessions.get(id) || null } })
  t.after(async () => { service.dispose(); await harness.close() })
  const client = await harness.connect()
  sessions.set('session-a', client)

  const first = service.create('session-a', { cols: 100, rows: 30 })
  const second = service.create('session-a', { cols: 60, rows: 20, term: 'vt100', backspace: 'ascii' })

  assert.deepEqual(Object.keys(first).sort(), ['cols', 'createdAt', 'encoding', 'rows', 'seq', 'sessionId', 'state', 'terminalId'])
  assert.equal(first.sessionId, 'session-a')
  assert.equal(first.cols, 100)
  assert.equal(first.rows, 30)
  assert.equal(first.state, 'open')
  assert.equal(first.encoding, 'utf-8')
  assert.equal(first.seq, 0)
  assert.ok(!Number.isNaN(Date.parse(first.createdAt)))
  assert.match(first.terminalId, UUID_V4)
  assert.match(second.terminalId, UUID_V4)
  assert.notEqual(first.terminalId, second.terminalId)
  assert.equal(second.cols, 60)
  assert.equal(second.rows, 20)
  assert.equal(second.encoding, 'utf-8')
  for (const key of ['stream', 'client', 'chunks', 'listeners', 'queue']) assert.equal(key in first, false)

  assert.deepEqual(service.list('session-a').map(item => item.terminalId).sort(), [first.terminalId, second.terminalId].sort())
  assert.deepEqual(service.list('session-b'), [])
  assert.equal(service.list().length, 2)

  await waitFor(() => harness.channels.length === 2 && harness.channels.every(ch => ch.stream && ch.pty), { label: 'SSH shell 通道' })
  const firstChannel = harness.channels.find(ch => ch.pty.cols === 100)
  const secondChannel = harness.channels.find(ch => ch.pty.cols === 60)
  assert.ok(firstChannel && secondChannel)
  assert.equal(firstChannel.pty.term, 'xterm-256color')
  assert.equal(firstChannel.pty.rows, 30)
  assert.equal(firstChannel.pty.width, 800)
  assert.equal(firstChannel.pty.height, 510)
  assert.equal(secondChannel.pty.term, 'vt100')
  assert.equal(secondChannel.pty.width, 480)
  assert.equal(secondChannel.pty.height, 340)
  // ssh2 服务端的 pty 解析不保留终端模式（modes 会解析为空对象），backspace 的 PTY 参数由 fake client 用例验证。

  const framesA = []
  const unsubscribeA = service.subscribe(first.terminalId, frame => framesA.push(frame))
  assert.equal(framesA.length, 1)
  assert.deepEqual(framesA[0], { type: 'output', terminalId: first.terminalId, seq: 0, data: '', replay: true })
  assert.equal(typeof unsubscribeA, 'function')
  const framesB = []
  service.subscribe(second.terminalId, frame => framesB.push(frame), { replay: false })
  assert.equal(framesB.length, 0)

  assert.equal(service.input(first.terminalId, '你好，终端\r'), true)
  await waitFor(() => service.snapshot(first.terminalId).buffer === '你好，终端\r', { label: '中文回显' })
  assert.deepEqual(Buffer.concat(firstChannel.received), Buffer.from('你好，终端\r', 'utf8'))
  const liveA = framesA.filter(frame => frame.type === 'output' && frame.replay === false)
  assert.ok(liveA.length >= 1)
  assert.equal(liveA.map(frame => frame.data).join(''), '你好，终端\r')
  liveA.forEach(frame => { assert.equal(frame.terminalId, first.terminalId); assert.equal(frame.type, 'output') })
  const snapshotA = service.snapshot(first.terminalId)
  assert.equal(snapshotA.seq, liveA.at(-1).seq)
  assert.equal(framesA.at(-1).seq, snapshotA.seq)
  assert.equal(service.snapshot(second.terminalId).buffer, '')
  assert.equal(service.snapshot(second.terminalId).seq, 0)
  assert.equal(framesB.length, 0)

  assert.equal(service.input(second.terminalId, 'ls -la\n'), true)
  await waitFor(() => service.snapshot(second.terminalId).buffer === 'ls -la\n', { label: '第二终端回显' })
  assert.equal(service.snapshot(first.terminalId).buffer, '你好，终端\r')
  assert.equal(harness.channels.length, 2)
  assert.equal(secondChannel.windows.length, 0)

  const resized = service.resize(first.terminalId, 132, 43)
  assert.deepEqual(resized, { ...first, cols: 132, rows: 43, seq: snapshotA.seq })
  assert.equal(service.snapshot(first.terminalId).cols, 132)
  assert.equal(service.snapshot(first.terminalId).rows, 43)
  await waitFor(() => firstChannel.windows.length >= 1, { label: 'window-change' })
  assert.deepEqual(firstChannel.windows.at(-1), { cols: 132, rows: 43, width: 0, height: 0 })
  assert.equal(secondChannel.windows.length, 0)

  for (const [cols, rows] of [[1, 24], [80, 501], [80.5, 24], ['80', 24], [NaN, 24]]) {
    assert.throws(() => service.resize(first.terminalId, cols, rows), hasError(400, 'INVALID_TERMINAL_OPTIONS'))
  }
  assert.throws(() => service.resize('missing-terminal', 80, 24), hasError(404, 'TERMINAL_NOT_FOUND'))
  assert.equal(service.snapshot(first.terminalId).cols, 132)
  assert.equal(service.snapshot(first.terminalId).rows, 43)

  firstChannel.stream.exit(0)
  firstChannel.stream.end()
  await waitFor(() => framesA.some(frame => frame.type === 'closed'), { label: '终端关闭帧' })
  const exitFrame = framesA.find(frame => frame.type === 'exit')
  assert.deepEqual(exitFrame, { type: 'exit', terminalId: first.terminalId, code: 0, signal: null })
  const closedFrame = framesA.find(frame => frame.type === 'closed')
  assert.deepEqual(closedFrame, { type: 'closed', terminalId: first.terminalId, reason: 'closed' })
  assert.ok(framesA.indexOf(exitFrame) < framesA.indexOf(closedFrame))
  assert.equal(framesA.filter(frame => frame.type === 'closed').length, 1)
  const closedSnap = service.snapshot(first.terminalId)
  assert.deepEqual(closedSnap, { terminalId: first.terminalId, sessionId: 'session-a', cols: 132, rows: 43, state: 'closed', buffer: '你好，终端\r', seq: snapshotA.seq })
  const listedFirst = service.list('session-a').find(item => item.terminalId === first.terminalId)
  assert.equal(listedFirst.state, 'closed')
  assert.equal(listedFirst.cols, 132)
  assert.equal(listedFirst.rows, 43)
  assert.equal(service.list('session-a').find(item => item.terminalId === second.terminalId).state, 'open')
  assert.throws(() => service.input(first.terminalId, 'x'), hasError(409, 'TERMINAL_CLOSED'))
  assert.throws(() => service.resize(first.terminalId, 80, 24), hasError(409, 'TERMINAL_CLOSED'))

  const beforeClose = framesA.length
  unsubscribeA()
  assert.equal(service.close(first.terminalId).state, 'closed')
  assert.equal(framesA.length, beforeClose)
  assert.equal(service.snapshot(first.terminalId).buffer, '你好，终端\r')
  assert.equal(service.close(first.terminalId).state, 'closed')
  assert.equal(framesA.length, beforeClose)

  const lateFrames = []
  const lateOff = service.subscribe(first.terminalId, frame => lateFrames.push(frame))
  assert.equal(lateFrames.length, 2)
  assert.deepEqual(lateFrames[0], { type: 'output', terminalId: first.terminalId, seq: snapshotA.seq, data: '你好，终端\r', replay: true })
  assert.deepEqual(lateFrames[1], { type: 'closed', terminalId: first.terminalId, reason: 'closed' })
  lateOff()
  lateOff()
})

test('真实 SSH：closeSession 隔离会话，连接断开后缓冲保留并标记 connection-lost', async t => {
  const harness = await startSshHarness()
  const sessions = new Map()
  const service = createTerminalService({ connections: { getSessionClient: id => sessions.get(id) || null } })
  t.after(async () => { service.dispose(); await harness.close() })
  const clientOne = await harness.connect()
  const clientTwo = await harness.connect()
  sessions.set('session-one', clientOne)
  sessions.set('session-two', clientTwo)

  const oneA = service.create('session-one')
  const oneB = service.create('session-one', { cols: 40, rows: 12 })
  const twoA = service.create('session-two', { cols: 90, rows: 25 })
  await waitFor(() => harness.channels.length === 3 && harness.channels.every(ch => ch.stream && ch.pty), { label: '三个 shell 通道' })
  const channelOf = cols => harness.channels.find(ch => ch.pty.cols === cols)
  assert.ok(channelOf(80) && channelOf(40) && channelOf(90))

  const framesOneA = []
  const framesOneB = []
  const framesTwoA = []
  service.subscribe(oneA.terminalId, frame => framesOneA.push(frame))
  service.subscribe(oneB.terminalId, frame => framesOneB.push(frame))
  service.subscribe(twoA.terminalId, frame => framesTwoA.push(frame))
  assert.equal(service.input(oneA.terminalId, 'echo one\r'), true)
  assert.equal(service.input(twoA.terminalId, 'echo two\r'), true)
  await waitFor(() => service.snapshot(oneA.terminalId).buffer === 'echo one\r' && service.snapshot(twoA.terminalId).buffer === 'echo two\r', { label: '两个会话回显' })

  service.closeSession('session-one')
  assert.equal(service.snapshot(oneA.terminalId).state, 'closed')
  assert.equal(service.snapshot(oneB.terminalId).state, 'closed')
  assert.equal(service.snapshot(oneA.terminalId).buffer, 'echo one\r')
  assert.deepEqual(framesOneA.at(-1), { type: 'closed', terminalId: oneA.terminalId, reason: 'session-closed' })
  assert.deepEqual(framesOneB.at(-1), { type: 'closed', terminalId: oneB.terminalId, reason: 'session-closed' })
  assert.equal(service.snapshot(twoA.terminalId).state, 'open')
  assert.equal(framesTwoA.some(frame => frame.type === 'closed'), false)
  assert.throws(() => service.input(oneA.terminalId, 'x'), hasError(409, 'TERMINAL_CLOSED'))
  assert.equal(service.input(twoA.terminalId, 'echo still\r'), true)
  await waitFor(() => service.snapshot(twoA.terminalId).buffer === 'echo two\recho still\r', { label: '第二会话继续回显' })
  const countsBefore = [framesOneA.length, framesOneB.length]
  service.closeSession('session-one')
  service.closeSession('session-unknown')
  assert.deepEqual([framesOneA.length, framesOneB.length], countsBefore)

  clientTwo.end()
  await waitFor(() => service.snapshot(twoA.terminalId).state === 'closed', { label: '连接断开后终端关闭' })
  const lost = service.snapshot(twoA.terminalId)
  assert.equal(lost.buffer, 'echo two\recho still\r')
  assert.equal(lost.cols, 90)
  assert.equal(lost.rows, 25)
  assert.deepEqual(framesTwoA.at(-1), { type: 'closed', terminalId: twoA.terminalId, reason: 'connection-lost' })
  const lostFrames = []
  service.subscribe(twoA.terminalId, frame => lostFrames.push(frame))
  assert.equal(lostFrames.length, 2)
  assert.deepEqual(lostFrames[0], { type: 'output', terminalId: twoA.terminalId, seq: lost.seq, data: 'echo two\recho still\r', replay: true })
  assert.deepEqual(lostFrames[1], { type: 'closed', terminalId: twoA.terminalId, reason: 'connection-lost' })
  sessions.delete('session-two')
  assert.throws(() => service.create('session-two'), hasError(409, 'NOT_CONNECTED'))
  assert.throws(() => service.create('never-connected'), hasError(409, 'NOT_CONNECTED'))
  assert.equal(service.list('session-one').length, 2)
  assert.equal(service.list('session-two').length, 1)
  assert.equal(service.list('session-one').every(item => item.state === 'closed'), true)
})

class FakeStream extends EventEmitter {
  constructor() {
    super()
    this.writes = []
    this.windowCalls = []
    this.ended = false
    this.destroyed = false
  }
  write(chunk) {
    if (this.ended || this.destroyed) throw new Error('write after end')
    this.writes.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk)))
    return true
  }
  setWindow(rows, cols, height, width) {
    if (this.destroyed) throw new Error('channel closed')
    this.windowCalls.push([rows, cols, height, width])
  }
  end() { this.ended = true }
  destroy() { this.destroyed = true }
}

class FakeClient extends EventEmitter {
  constructor({ defer = false } = {}) {
    super()
    this._sock = { destroyed: false, readyState: 'open' }
    this.defer = defer
    this.ptyRequests = []
    this.streams = []
    this.pending = []
  }
  shell(pty, cb) {
    this.ptyRequests.push(pty)
    const stream = new FakeStream()
    this.streams.push(stream)
    if (this.defer) this.pending.push(() => cb(null, stream))
    else cb(null, stream)
  }
  openPending() {
    for (const open of this.pending.splice(0)) open()
  }
  disconnect() {
    this._sock.destroyed = true
    this.emit('close')
  }
}

class ExplodingClient extends EventEmitter {
  constructor() {
    super()
    this._sock = { destroyed: false, readyState: 'open' }
  }
  shell() { throw new Error('socket closed') }
}

function createHarness(logger = null) {
  const sessions = new Map()
  const connections = { getSessionClient: sessionId => sessions.get(sessionId) || null }
  const service = logger ? createTerminalService({ connections, logger }) : createTerminalService({ connections })
  return { sessions, service, attach(sessionId, client) { sessions.set(sessionId, client); return client } }
}

test('fake：create 参数校验、无连接错误与公开对象形状', () => {
  const h = createHarness()
  try {
    assert.throws(() => h.service.create('missing'), hasError(409, 'NOT_CONNECTED'))
    assert.throws(() => h.service.create(undefined), hasError(409, 'NOT_CONNECTED'))
    assert.throws(() => h.service.create(123), hasError(409, 'NOT_CONNECTED'))
    const client = h.attach('s1', new FakeClient())
    const defaults = h.service.create('s1')
    assert.deepEqual({ ...defaults, terminalId: undefined, createdAt: undefined }, { terminalId: undefined, createdAt: undefined, sessionId: 's1', cols: 80, rows: 24, state: 'open', encoding: 'utf-8', seq: 0 })
    assert.match(defaults.terminalId, UUID_V4)
    assert.ok(!Number.isNaN(Date.parse(defaults.createdAt)))
    assert.deepEqual(client.ptyRequests[0], { term: 'xterm-256color', cols: 80, rows: 24, width: 640, height: 408 })
    assert.equal('modes' in client.ptyRequests[0], false)
    const gb = h.service.create('s1', { encoding: 'gb18030', cols: 132, rows: 43, term: 'screen', backspace: 'ascii' })
    assert.equal(gb.encoding, 'gb18030')
    assert.equal(gb.cols, 132)
    assert.equal(gb.rows, 43)
    assert.equal(client.ptyRequests[1].term, 'screen')
    assert.equal(client.ptyRequests[1].width, 132 * 8)
    assert.equal(client.ptyRequests[1].height, 43 * 17)
    assert.deepEqual(client.ptyRequests[1].modes, { VERASE: 0x08 })
    assert.notEqual(defaults.terminalId, gb.terminalId)
    for (const bad of [{ cols: 1 }, { cols: 501 }, { rows: 1 }, { rows: 501 }, { cols: 80.5 }, { cols: '80' }, { rows: NaN }, { cols: Infinity }, { encoding: 'latin1' }, { encoding: 'UTF-8' }, { term: '' }, { term: 'a'.repeat(65) }, { term: 'bad\nterm' }, { term: 42 }, 'xterm', []]) {
      assert.throws(() => h.service.create('s1', bad), hasError(400, 'INVALID_TERMINAL_OPTIONS'), JSON.stringify(bad))
    }
    assert.equal(client.ptyRequests.length, 2)
    assert.equal(h.service.create('s1', { cols: 2, rows: 500 }).cols, 2)
    assert.equal(h.service.create('s1', { cols: 500, rows: 2 }).rows, 2)
    assert.equal(client.ptyRequests.length, 4)

    assert.throws(() => h.service.snapshot('nope'), hasError(404, 'TERMINAL_NOT_FOUND'))
    assert.throws(() => h.service.input('nope', 'x'), hasError(404, 'TERMINAL_NOT_FOUND'))
    assert.throws(() => h.service.resize('nope', 80, 24), hasError(404, 'TERMINAL_NOT_FOUND'))
    assert.throws(() => h.service.close('nope'), hasError(404, 'TERMINAL_NOT_FOUND'))
    assert.throws(() => h.service.subscribe('nope', () => {}), hasError(404, 'TERMINAL_NOT_FOUND'))

    // list 只含该会话的终端；不传 sessionId 返回全部；均为 public 形状
    assert.equal(h.service.list('s1').length, 4)
    assert.equal(h.service.list().length, 4)
    assert.deepEqual(h.service.list('other'), [])
    for (const item of h.service.list()) {
      assert.deepEqual(Object.keys(item).sort(), ['cols', 'createdAt', 'encoding', 'rows', 'seq', 'sessionId', 'state', 'terminalId'])
      assert.equal(item.state, 'open')
    }
  } finally { h.service.dispose() }
})

test('fake：utf-8 与 gb18030 跨块解码、解码失败回退、关闭时 flush 与输入编码', () => {
  const h = createHarness()
  try {
    const client = h.attach('utf', new FakeClient())
    const utf = h.service.create('utf')
    const utfStream = client.streams[0]
    const frames = []
    h.service.subscribe(utf.terminalId, frame => frames.push(frame))
    const terminalBytes = Buffer.from('终端', 'utf8')
    assert.equal(terminalBytes.length, 6)
    utfStream.emit('data', terminalBytes.subarray(0, 2))
    assert.equal(h.service.snapshot(utf.terminalId).buffer, '')
    assert.equal(h.service.snapshot(utf.terminalId).seq, 0)
    utfStream.emit('data', terminalBytes.subarray(2, 4))
    assert.equal(h.service.snapshot(utf.terminalId).buffer, '终')
    assert.equal(h.service.snapshot(utf.terminalId).seq, 1)
    utfStream.emit('data', terminalBytes.subarray(4))
    assert.equal(h.service.snapshot(utf.terminalId).buffer, '终端')
    assert.equal(h.service.snapshot(utf.terminalId).seq, 2)
    const liveFrames = frames.filter(frame => frame.type === 'output' && frame.replay === false)
    assert.deepEqual(liveFrames.map(frame => [frame.seq, frame.data]), [[1, '终'], [2, '端']])
    assert.ok(liveFrames.every(frame => frame.replay === false && frame.terminalId === utf.terminalId && frame.type === 'output'))
    utfStream.emit('data', 'ANSI\x1b[31mred\x1b[0m')
    assert.ok(h.service.snapshot(utf.terminalId).buffer.endsWith('ANSI\x1b[31mred\x1b[0m'))
    assert.equal(h.service.snapshot(utf.terminalId).seq, 3)

    const escape = 'a\x08\x1b[A中\r\n\x7f'
    assert.equal(h.service.input(utf.terminalId, escape), true)
    assert.deepEqual(utfStream.writes.at(-1), Buffer.from(escape, 'utf8'))
    const writesBefore = utfStream.writes.length
    assert.equal(h.service.input(utf.terminalId, ''), true)
    assert.equal(utfStream.writes.length, writesBefore)
    assert.throws(() => h.service.input(utf.terminalId, 42), hasError(400, 'INVALID_TERMINAL_INPUT'))
    assert.throws(() => h.service.input(utf.terminalId, Buffer.from('x')), hasError(400, 'INVALID_TERMINAL_INPUT'))
    assert.equal(utfStream.writes.length, writesBefore)

    // 通道关闭时 flush 未完成的多字节序列（替换字符），不崩溃并保留已输出内容
    utfStream.emit('data', Buffer.from([0xe4, 0xb8]))
    const beforeFlush = h.service.snapshot(utf.terminalId)
    assert.equal(beforeFlush.seq, 3)
    utfStream.emit('close')
    const afterFlush = h.service.snapshot(utf.terminalId)
    assert.equal(afterFlush.state, 'closed')
    assert.equal(afterFlush.seq, beforeFlush.seq + 1)
    assert.ok(afterFlush.buffer.startsWith(beforeFlush.buffer))
    assert.ok(afterFlush.buffer.length > beforeFlush.buffer.length)
    assert.ok(afterFlush.buffer.endsWith('\uFFFD'))
    assert.equal(frames.at(-2).type, 'output')
    assert.equal(frames.at(-2).replay, false)
    assert.equal(frames.at(-2).data, '\uFFFD')
    assert.deepEqual(frames.at(-1), { type: 'closed', terminalId: utf.terminalId, reason: 'closed' })
    assert.throws(() => h.service.input(utf.terminalId, 'x'), hasError(409, 'TERMINAL_CLOSED'))

    // gb18030 跨块解码
    const gbClient = h.attach('gb', new FakeClient())
    const gb = h.service.create('gb', { encoding: 'gb18030' })
    const gbStream = gbClient.streams[0]
    const gbFrames = []
    h.service.subscribe(gb.terminalId, frame => gbFrames.push(frame))
    gbStream.emit('data', Buffer.from([0xd6]))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 0)
    gbStream.emit('data', Buffer.from([0xd0, 0xce]))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 1)
    gbStream.emit('data', Buffer.from([0xc4]))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中文')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 2)
    gbStream.emit('data', Buffer.from('ok\r\n', 'ascii'))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中文ok\r\n')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 3)
    assert.deepEqual(gbFrames.filter(frame => frame.type === 'output' && frame.replay === false && frame.data).map(frame => frame.data), ['中', '文', 'ok\r\n'])

    // gb18030 输入：ASCII/控制序列按字节原样发送，非 ASCII 码点以 '?' 代替（无 iconv 依赖）
    assert.equal(h.service.input(gb.terminalId, 'ls -la\r\x1b[A中文!'), true)
    assert.deepEqual(gbStream.writes.at(-1), Buffer.from('ls -la\r\x1b[A??!', 'latin1'))

    // 非 Buffer 且无法转换的输出块：忽略而不崩溃，解码器继续可用
    gbStream.emit('data', {})
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中文ok\r\n')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 3)
    gbStream.emit('data', Buffer.from([0xd6]))
    assert.equal(h.service.snapshot(gb.terminalId).seq, 3)
    gbStream.emit('data', Buffer.from([0xd0, 0xce]))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中文ok\r\n中')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 4)
    // [0xc4] 与上一块遗留的 0xce 组成 '文'（[0xce,0xc4]），再单独发一个前导字节在关闭时 flush 成替换字符
    gbStream.emit('data', Buffer.from([0xc4]))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中文ok\r\n中文')
    assert.equal(h.service.snapshot(gb.terminalId).seq, 5)
    gbStream.emit('data', Buffer.from([0xd6]))
    assert.equal(h.service.snapshot(gb.terminalId).buffer, '中文ok\r\n中文')
    gbStream.emit('close')
    const gbClosed = h.service.snapshot(gb.terminalId)
    assert.equal(gbClosed.state, 'closed')
    assert.equal(gbClosed.seq, 6)
    assert.equal(gbClosed.buffer, '中文ok\r\n中文\uFFFD')
  } finally { h.service.dispose() }
})

test('fake：1 MiB 环形缓冲保留尾部、seq 递增、订阅回放与异常隔离', () => {
  const h = createHarness()
  try {
    const client = h.attach('s', new FakeClient())
    const term = h.service.create('s')
    const stream = client.streams[0]

    const big = 'a'.repeat(MAX_TERMINAL_BUFFER_BYTES + 50000)
    stream.emit('data', Buffer.from(big, 'utf8'))
    let snap = h.service.snapshot(term.terminalId)
    assert.equal(Buffer.byteLength(snap.buffer, 'utf8'), MAX_TERMINAL_BUFFER_BYTES)
    assert.equal(snap.buffer.length, MAX_TERMINAL_BUFFER_BYTES)
    assert.ok(snap.buffer.startsWith('aaaa'))
    assert.equal(snap.seq, 1)

    stream.emit('data', Buffer.from('TAIL', 'utf8'))
    snap = h.service.snapshot(term.terminalId)
    assert.ok(snap.buffer.endsWith('TAIL'))
    const bytesAfterTail = Buffer.byteLength(snap.buffer, 'utf8')
    assert.ok(bytesAfterTail <= MAX_TERMINAL_BUFFER_BYTES)
    assert.ok(bytesAfterTail > MAX_TERMINAL_BUFFER_BYTES - 10)
    assert.equal(snap.seq, 2)

    stream.emit('data', Buffer.from('中'.repeat(600000), 'utf8'))
    snap = h.service.snapshot(term.terminalId)
    const multiBytes = Buffer.byteLength(snap.buffer, 'utf8')
    assert.ok(multiBytes <= MAX_TERMINAL_BUFFER_BYTES)
    assert.ok(multiBytes >= MAX_TERMINAL_BUFFER_BYTES - 3)
    // 最近 1 MiB 的尾部是上一块的最后一个字节 'L' 加上完整的 '中' 字符
    assert.equal(multiBytes, MAX_TERMINAL_BUFFER_BYTES)
    assert.equal(snap.buffer, `L${'中'.repeat((MAX_TERMINAL_BUFFER_BYTES - 1) / 3)}`)
    assert.ok(!snap.buffer.includes('\uFFFD'))
    assert.equal(snap.seq, 3)

    const tailExpected = Array.from({ length: 300 }, (_, i) => `[${String(i).padStart(3, '0')}]`).join('')
    for (let i = 0; i < 300; i += 1) stream.emit('data', Buffer.from(`[${String(i).padStart(3, '0')}]`, 'utf8'))
    snap = h.service.snapshot(term.terminalId)
    assert.equal(snap.seq, 303)
    const afterManyBytes = Buffer.byteLength(snap.buffer, 'utf8')
    assert.ok(afterManyBytes <= MAX_TERMINAL_BUFFER_BYTES)
    assert.ok(afterManyBytes > MAX_TERMINAL_BUFFER_BYTES - 16)
    assert.ok(snap.buffer.endsWith(tailExpected))
    assert.ok(snap.buffer.startsWith('中'))
    const prefixChars = snap.buffer.length - tailExpected.length
    assert.equal(snap.buffer.slice(0, prefixChars), '中'.repeat(prefixChars))
    assert.equal(h.service.list('s')[0].seq, 303)

    const replayFrames = []
    const unsubscribe = h.service.subscribe(term.terminalId, frame => replayFrames.push(frame))
    assert.equal(replayFrames.length, 1)
    assert.deepEqual(replayFrames[0], { type: 'output', terminalId: term.terminalId, seq: snap.seq, data: snap.buffer, replay: true })

    const healthy = []
    const offBad = h.service.subscribe(term.terminalId, () => { throw new Error('listener boom') })
    const offGood = h.service.subscribe(term.terminalId, frame => { if (frame.replay === false) healthy.push(frame) })
    stream.emit('data', Buffer.from('live-1', 'utf8'))
    stream.emit('data', Buffer.from('live-2', 'utf8'))
    assert.deepEqual(healthy.map(frame => frame.data), ['live-1', 'live-2'])
    assert.equal(healthy[0].seq, 304)
    assert.equal(healthy[1].seq, 305)
    assert.ok(replayFrames.some(frame => frame.replay === false && frame.data === 'live-1'))
    assert.equal(h.service.snapshot(term.terminalId).seq, 305)
    assert.ok(h.service.snapshot(term.terminalId).buffer.endsWith('live-1live-2'))
    offGood()
    stream.emit('data', Buffer.from('live-3', 'utf8'))
    assert.equal(healthy.length, 2)
    assert.ok(h.service.snapshot(term.terminalId).buffer.endsWith('live-1live-2live-3'))
    assert.equal(h.service.snapshot(term.terminalId).seq, 306)
    offBad()
    unsubscribe()

    const throwing = []
    const offThrowing = h.service.subscribe(term.terminalId, frame => { throwing.push(frame.type); throw new Error('replay boom') })
    assert.deepEqual(throwing, ['output'])
    offThrowing()
    assert.throws(() => h.service.subscribe(term.terminalId, 'not-a-function'), hasError(400, 'INVALID_TERMINAL_LISTENER'))
    assert.throws(() => h.service.subscribe(term.terminalId), hasError(400, 'INVALID_TERMINAL_LISTENER'))

    // 600 个小块：合并后仍按序完整保留
    for (let i = 0; i < 600; i += 1) stream.emit('data', Buffer.from('x', 'utf8'))
    snap = h.service.snapshot(term.terminalId)
    assert.equal(snap.seq, 906)
    const finalTail = `live-1live-2live-3${'x'.repeat(600)}`
    assert.ok(Buffer.byteLength(snap.buffer, 'utf8') <= MAX_TERMINAL_BUFFER_BYTES)
    assert.ok(Buffer.byteLength(snap.buffer, 'utf8') > MAX_TERMINAL_BUFFER_BYTES - 16)
    assert.ok(snap.buffer.endsWith(finalTail))
    assert.ok(snap.buffer.startsWith('中'))
    assert.ok(!snap.buffer.includes('\uFFFD'))
    assert.equal(h.service.list('s')[0].seq, 906)
    assert.equal(h.service.snapshot(term.terminalId).buffer, snap.buffer)
  } finally { h.service.dispose() }
})

test('fake：close 幂等、closeSession 隔离、连接断开/出错与其它监听器保留', () => {
  const h = createHarness()
  try {
    const clientA = h.attach('sa', new FakeClient())
    const clientB = h.attach('sb', new FakeClient())
    const a1 = h.service.create('sa', { cols: 40, rows: 10 })
    const a2 = h.service.create('sa', { cols: 41, rows: 10 })
    const a3 = h.service.create('sa', { cols: 42, rows: 10 })
    const b1 = h.service.create('sb', { cols: 50, rows: 10 })
    const [a1Stream, a2Stream, a3Stream] = clientA.streams
    const [b1Stream] = clientB.streams

    let preClose = 0
    let preError = 0
    for (const c of [clientA, clientB]) {
      c.on('close', () => { preClose += 1 })
      c.on('error', () => { preError += 1 })
    }

    const frames = new Map()
    const sub = term => { const list = []; h.service.subscribe(term.terminalId, frame => list.push(frame)); frames.set(term.terminalId, list); return list }
    const fa1 = sub(a1)
    sub(a2)
    sub(a3)
    const fb1 = sub(b1)

    a1Stream.emit('data', Buffer.from('keep-a1', 'utf8'))
    a2Stream.emit('data', Buffer.from('keep-a2', 'utf8'))
    a3Stream.emit('data', Buffer.from('keep-a3', 'utf8'))
    b1Stream.emit('data', Buffer.from('keep-b1', 'utf8'))
    assert.equal(h.service.snapshot(a1.terminalId).buffer, 'keep-a1')

    const closedPublic = h.service.close(a1.terminalId, 'session-closed')
    assert.equal(closedPublic.state, 'closed')
    assert.equal(closedPublic.terminalId, a1.terminalId)
    assert.ok(a1Stream.ended && a1Stream.destroyed)
    assert.deepEqual(fa1.at(-1), { type: 'closed', terminalId: a1.terminalId, reason: 'session-closed' })
    assert.equal(fa1.filter(frame => frame.type === 'closed').length, 1)
    assert.equal(h.service.snapshot(a1.terminalId).buffer, 'keep-a1')

    const seqAfterClose = h.service.snapshot(a1.terminalId).seq
    a1Stream.emit('data', Buffer.from('late', 'utf8'))
    assert.equal(h.service.snapshot(a1.terminalId).buffer, 'keep-a1')
    assert.equal(h.service.snapshot(a1.terminalId).seq, seqAfterClose)
    assert.equal(fa1.length, 3)
    assert.equal(h.service.close(a1.terminalId).state, 'closed')
    assert.equal(h.service.close(a1.terminalId, 'disposed').state, 'closed')
    assert.equal(fa1.filter(frame => frame.type === 'closed').length, 1)
    assert.equal(h.service.snapshot(a1.terminalId).buffer, 'keep-a1')
    assert.throws(() => h.service.input(a1.terminalId, 'x'), hasError(409, 'TERMINAL_CLOSED'))
    assert.throws(() => h.service.resize(a1.terminalId, 80, 24), hasError(409, 'TERMINAL_CLOSED'))

    const late = []
    const offLate = h.service.subscribe(a1.terminalId, frame => late.push(frame))
    assert.equal(late.length, 2)
    assert.equal(late[0].replay, true)
    assert.equal(late[0].data, 'keep-a1')
    assert.equal(late[0].seq, seqAfterClose)
    assert.deepEqual(late[1], { type: 'closed', terminalId: a1.terminalId, reason: 'session-closed' })
    offLate(); offLate()
    const lateNoReplay = []
    const offLate2 = h.service.subscribe(a1.terminalId, frame => lateNoReplay.push(frame), { replay: false })
    assert.deepEqual(lateNoReplay, [{ type: 'closed', terminalId: a1.terminalId, reason: 'session-closed' }])
    offLate2()

    clientA.disconnect()
    assert.equal(preClose, 1)
    assert.equal(preError, 0)
    assert.equal(h.service.snapshot(a2.terminalId).state, 'closed')
    assert.equal(h.service.snapshot(a3.terminalId).state, 'closed')
    assert.equal(h.service.snapshot(a2.terminalId).buffer, 'keep-a2')
    assert.equal(h.service.snapshot(a3.terminalId).buffer, 'keep-a3')
    assert.deepEqual(frames.get(a2.terminalId).at(-1), { type: 'closed', terminalId: a2.terminalId, reason: 'connection-lost' })
    assert.deepEqual(frames.get(a3.terminalId).at(-1), { type: 'closed', terminalId: a3.terminalId, reason: 'connection-lost' })
    assert.equal(frames.get(a2.terminalId).filter(frame => frame.type === 'closed').length, 1)
    assert.ok(a2Stream.ended && a2Stream.destroyed && a3Stream.ended && a3Stream.destroyed)
    assert.equal(h.service.snapshot(b1.terminalId).state, 'open')
    assert.equal(fb1.some(frame => frame.type === 'closed'), false)
    assert.equal(h.service.input(b1.terminalId, 'hello\r'), true)
    assert.deepEqual(b1Stream.writes.at(-1), Buffer.from('hello\r', 'utf8'))
    b1Stream.emit('data', Buffer.from('pong', 'utf8'))
    assert.equal(h.service.snapshot(b1.terminalId).buffer, 'keep-b1pong')

    // 断开客户的原有监听器不受影响，我们的监听器已移除
    assert.equal(clientA.listeners('close').length, 1)
    assert.equal(clientA.listeners('error').length, 1)
    assert.equal(h.sessions.get('sa'), clientA)
    assert.throws(() => h.service.create('sa'), hasError(409, 'NOT_CONNECTED'))

    // error 事件同样触发 connection-lost
    clientB.emit('error', new Error('socket boom'))
    assert.equal(preError, 1)
    assert.equal(preClose, 1)
    assert.equal(h.service.snapshot(b1.terminalId).state, 'closed')
    assert.equal(h.service.snapshot(b1.terminalId).buffer, 'keep-b1pong')
    assert.deepEqual(fb1.at(-1), { type: 'closed', terminalId: b1.terminalId, reason: 'connection-lost' })
    // 只保留测试自己注册的监听器（error 1 个、close 1 个），终端服务的监听器已移除
    assert.equal(clientB.listeners('error').length, 1)
    assert.equal(clientB.listeners('close').length, 1)
    h.service.closeSession('never-existed')
    h.service.closeSession('sb')
    assert.equal(fb1.filter(frame => frame.type === 'closed').length, 1)

    h.attach('timeout', new FakeClient())
    const timed = h.service.create('timeout')
    const notices = []
    h.service.subscribe(timed.terminalId, frame => notices.push(frame))
    h.service.closeSession('timeout', 'keepalive-timeout')
    assert.equal(notices.at(-1).reason, 'keepalive-timeout')

    // closeSession 关闭该会话所有终端且使用默认 reason
    const clientC = h.attach('sc', new FakeClient())
    const c1 = h.service.create('sc')
    const c2 = h.service.create('sc')
    const fc = []
    h.service.subscribe(c1.terminalId, frame => fc.push(frame))
    h.service.subscribe(c2.terminalId, frame => fc.push(frame))
    h.service.closeSession('sc')
    assert.deepEqual(fc.filter(frame => frame.type === 'closed').map(frame => frame.reason), ['session-closed', 'session-closed'])
    assert.equal(clientC.streams.every(s => s.ended && s.destroyed), true)
    assert.equal(h.service.list('sc').every(item => item.state === 'closed'), true)
    assert.equal(h.service.list('sc').every(item => h.service.snapshot(item.terminalId).buffer === ''), true)
    assert.deepEqual(clientC.listeners('close'), [])
    assert.deepEqual(clientC.listeners('error'), [])

    // shell 同步抛错：create 抛 NOT_CONNECTED 且不残留条目/监听器
    const exploding = h.attach('sd', new ExplodingClient())
    assert.throws(() => h.service.create('sd'), hasError(409, 'NOT_CONNECTED'))
    assert.deepEqual(h.service.list('sd'), [])
    assert.equal(exploding.listeners('close').length, 0)
    assert.equal(exploding.listeners('error').length, 0)
  } finally { h.service.dispose() }
})

test('fake：通道异步打开前 input 排队、resize 同步窗口、打开前关闭', () => {
  const h = createHarness()
  try {
    const client = h.attach('s', new FakeClient({ defer: true }))
    const term = h.service.create('s', { cols: 80, rows: 24 })
    assert.equal(client.streams.length, 1)
    assert.equal(client.pending.length, 1)
    assert.deepEqual(client.ptyRequests[0], { term: 'xterm-256color', cols: 80, rows: 24, width: 640, height: 408 })
    assert.equal(h.service.input(term.terminalId, 'early\r'), true)
    assert.equal(h.service.input(term.terminalId, '排队'), true)
    assert.equal(client.streams[0].writes.length, 0)
    const resized = h.service.resize(term.terminalId, 100, 50)
    assert.equal(resized.cols, 100)
    assert.equal(resized.rows, 50)
    assert.equal(client.streams[0].windowCalls.length, 0)
    assert.equal(h.service.snapshot(term.terminalId).cols, 100)
    assert.equal(h.service.snapshot(term.terminalId).rows, 50)
    client.openPending()
    const stream = client.streams[0]
    assert.deepEqual(stream.windowCalls, [[50, 100, 0, 0]])
    assert.deepEqual(stream.writes, [Buffer.from('early\r', 'utf8'), Buffer.from('排队', 'utf8')])
    h.service.input(term.terminalId, 'after')
    assert.equal(stream.writes.length, 3)
    assert.deepEqual(stream.writes[2], Buffer.from('after', 'utf8'))
    assert.throws(() => h.service.resize(term.terminalId, 1, 50), hasError(400, 'INVALID_TERMINAL_OPTIONS'))
    assert.equal(h.service.snapshot(term.terminalId).cols, 100)
    h.service.resize(term.terminalId, 120, 40)
    assert.deepEqual(stream.windowCalls.at(-1), [40, 120, 0, 0])

    // 未 resize 的终端 attach 时不额外发送 window-change
    const client2 = h.attach('s2', new FakeClient({ defer: true }))
    h.service.create('s2', { cols: 70, rows: 20 })
    assert.equal(client2.pending.length, 1)
    client2.openPending()
    assert.deepEqual(client2.streams[0].windowCalls, [])

    // 通道打开前 close：通道就绪后立即释放且不写入排队数据
    const client3 = h.attach('s3', new FakeClient({ defer: true }))
    const term3 = h.service.create('s3')
    const frames3 = []
    h.service.subscribe(term3.terminalId, frame => frames3.push(frame))
    h.service.input(term3.terminalId, 'never-sent')
    h.service.close(term3.terminalId)
    assert.equal(frames3.at(-1).type, 'closed')
    client3.openPending()
    const stream3 = client3.streams[0]
    assert.deepEqual(stream3.writes, [])
    assert.ok(stream3.ended && stream3.destroyed)
    assert.equal(frames3.filter(frame => frame.type === 'closed').length, 1)
    assert.equal(h.service.snapshot(term3.terminalId).buffer, '')
    assert.throws(() => h.service.input(term3.terminalId, 'x'), hasError(409, 'TERMINAL_CLOSED'))
  } finally { h.service.dispose() }
})

test('fake：dispose 清理资源且 debug 日志不包含终端内容', () => {
  const logs = []
  const logger = { debug: message => logs.push(String(message)) }
  const h = createHarness(logger)
  try {
    const client = h.attach('s', new FakeClient())
    const open = h.service.create('s')
    const other = h.attach('other', new FakeClient())
    const otherTerm = h.service.create('other')
    const outStream = client.streams[0]
    outStream.emit('data', Buffer.from('SECRET-终端内容\r\n', 'utf8'))
    assert.equal(h.service.input(open.terminalId, 'SECRET-INPUT'), true)
    outStream.emit('data', Buffer.from('SECRET-OUTPUT', 'utf8'))

    const frames = []
    h.service.subscribe(open.terminalId, () => { throw new Error('listener boom') })
    h.service.subscribe(open.terminalId, frame => frames.push(frame))
    const otherFrames = []
    h.service.subscribe(otherTerm.terminalId, frame => otherFrames.push(frame))
    assert.equal(h.service.snapshot(open.terminalId).buffer, 'SECRET-终端内容\r\nSECRET-OUTPUT')

    h.service.dispose()
    assert.deepEqual(frames.map(frame => frame.type), ['output', 'closed'])
    assert.deepEqual(frames.at(-1), { type: 'closed', terminalId: open.terminalId, reason: 'disposed' })
    assert.deepEqual(otherFrames.at(-1), { type: 'closed', terminalId: otherTerm.terminalId, reason: 'disposed' })
    assert.ok(outStream.ended && outStream.destroyed)
    assert.ok(other.streams[0].ended && other.streams[0].destroyed)
    assert.equal(client.listeners('close').length, 0)
    assert.equal(client.listeners('error').length, 0)
    assert.equal(other.listeners('close').length, 0)
    assert.equal(other.listeners('error').length, 0)
    assert.deepEqual(h.service.list(), [])
    assert.throws(() => h.service.snapshot(open.terminalId), hasError(404, 'TERMINAL_NOT_FOUND'))
    assert.throws(() => h.service.create('s'), hasError(503, 'TERMINAL_SERVICE_DISPOSED'))
    const frameCount = frames.length
    assert.doesNotThrow(() => h.service.dispose())
    assert.equal(frames.length, frameCount)
    assert.equal(h.service.list().length, 0)
    assert.ok(logs.length >= 1)
    assert.equal(logs.some(line => /SECRET/i.test(line)), false)
    assert.equal(logs.some(line => line.includes('订阅回调')), true)
  } finally { h.service.dispose() }
})
