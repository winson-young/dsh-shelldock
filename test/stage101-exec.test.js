import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import { executeMonitor } from '../src/host/monitor-exec.js'
import { withDirectorySftp, releaseIdleDirectory } from '../src/host/directory-channel.js'

const turn = () => new Promise(resolve => setImmediate(resolve))
function channel(split = false) {
  const stream = new EventEmitter()
  if (split) stream.stdout = new EventEmitter()
  stream.stderr = new EventEmitter()
  stream.closed = 0
  stream.destroyed = false
  stream.close = () => { stream.closed++ }
  stream.destroy = () => { stream.destroyed = true }
  return stream
}
function start(options = {}, split = false) {
  const stream = channel(split)
  const client = new EventEmitter()
  client.exec = (_command, callback) => { callback(null, stream); return client }
  const task = executeMonitor(client, 'sample', { timeoutMs: 500, ...options })
  return { client, stream, stdout: stream.stdout || stream, task }
}
function clean(stream) {
  for (const emitter of new Set([stream, stream.stdout, stream.stderr].filter(Boolean))) {
    assert.deepEqual(emitter.eventNames(), [])
  }
  assert.equal(stream.closed, 1)
  assert.equal(stream.destroyed, true)
}

test('10.1 exec: unsupported connections reject with the stable code', async () => {
  for (const client of [null, {}, { exec: true }]) {
    await assert.rejects(executeMonitor(client, 'sample'), { code: 'MONITOR_UNSUPPORTED', status: 501 })
  }
})

test('10.1 exec: split and single streams preserve multibyte chunks, ignore stderr, clean listeners', async () => {
  for (const split of [false, true]) {
    const controller = new AbortController()
    const { client, stream, stdout, task } = start({ signal: controller.signal }, split)
    const bytes = Buffer.from('a中文🙂z')
    for (const byte of bytes) stdout.emit('data', Buffer.from([byte]))
    stream.stderr.emit('data', 'private stderr')
    stream.emit('exit', 0)
    stream.emit('close', 0)
    assert.deepEqual(await task, { stdout: 'a中文🙂z', truncated: false, code: 0 })
    clean(stream)
    assert.deepEqual(client.eventNames(), [])
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  }
})

test('10.1 exec: stdout end/close does not hide the later channel exit code', async () => {
  const { stream, stdout, task } = start({}, true)
  stdout.emit('data', 'partial')
  stdout.emit('end')
  stdout.emit('close')
  stream.emit('exit', 17)
  stream.emit('close')
  await assert.rejects(task, { code: 'MONITOR_EXEC_FAILED', exitCode: 17, status: 502 })
  clean(stream)
})

test('10.1 exec: nonzero close and signal exits reject; legacy fake close stays compatible', async () => {
  for (const args of [[2], [null, 'TERM']]) {
    const { stream, task } = start()
    stream.emit('close', ...args)
    await assert.rejects(task, { code: 'MONITOR_EXEC_FAILED' })
    clean(stream)
  }
  const { stream, task } = start()
  stream.emit('close')
  assert.deepEqual(await task, { stdout: '', truncated: false })
  clean(stream)
})

test('10.1 exec: output over limit closes immediately with a valid bounded UTF-8 prefix', async () => {
  for (const output of [Buffer.from('a中文🙂z'), 'a中文🙂z']) {
    const { stdout, stream, task } = start({ maxOutputBytes: 6 })
    stdout.emit('data', output)
    assert.deepEqual(await task, { stdout: 'a中', truncated: true })
    clean(stream)
  }
})

test('10.1 exec: exact byte limit is not truncated and invalid UTF-8 replacement stays bounded', async () => {
  const exact = start({ maxOutputBytes: 3 })
  exact.stdout.emit('data', Buffer.from('中'))
  exact.stream.emit('close', 0)
  assert.deepEqual(await exact.task, { stdout: '中', truncated: false, code: 0 })
  const invalid = start({ maxOutputBytes: 2 })
  invalid.stdout.emit('data', Buffer.from([255, 255]))
  invalid.stream.emit('close')
  const result = await invalid.task
  assert.ok(Buffer.byteLength(result.stdout) <= 2)
  assert.equal(result.truncated, true)
})

test('10.1 exec: never-callback deadline leaves the client and the next sample usable', async () => {
  const client = new EventEmitter()
  const callbacks = []
  let clientClosed = 0
  const existing = () => {}
  client.on('close', existing)
  client.close = () => { clientClosed++ }
  client.destroy = () => { clientClosed++ }
  client.exec = (_command, callback) => { callbacks.push(callback); return client }
  await assert.rejects(executeMonitor(client, 'sample', { timeoutMs: 15 }), { code: 'MONITOR_TIMEOUT', status: 504 })
  const next = executeMonitor(client, 'sample', { timeoutMs: 500 })
  const late = channel()
  callbacks[0](null, late)
  clean(late)
  const fresh = channel()
  callbacks[1](null, fresh)
  fresh.emit('data', 'next')
  fresh.emit('close', 0)
  assert.equal((await next).stdout, 'next')
  assert.equal(clientClosed, 0)
  assert.deepEqual(client.listeners('close'), [existing])
  clean(fresh)
})

test('10.1 exec: a hanging stream times out and removes channel/signal listeners', async () => {
  const controller = new AbortController()
  const { stream, task } = start({ timeoutMs: 15, signal: controller.signal }, true)
  await assert.rejects(task, { code: 'MONITOR_TIMEOUT' })
  clean(stream)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('10.1 exec: abort before open or during stream retains the identical reason', async () => {
  for (const reason of [new Error('cancel sampling'), 'cancelled', null]) {
    const before = new AbortController()
    before.abort(reason)
    let calls = 0
    const early = executeMonitor({ exec() { calls++ } }, 'sample', { signal: before.signal })
    await assert.rejects(early, error => error === reason)
    assert.equal(calls, 0)
    const active = new AbortController()
    const { stream, task } = start({ signal: active.signal })
    active.abort(reason)
    await assert.rejects(task, error => error === reason)
    clean(stream)
    assert.equal(getEventListeners(active.signal, 'abort').length, 0)
  }
})

test('10.1 exec: late channel after abort closes and no pending open is retried', async () => {
  const controller = new AbortController()
  let callback
  let calls = 0
  const client = { exec(_command, cb) { calls++; callback = cb } }
  const task = executeMonitor(client, 'sample', { signal: controller.signal })
  const reason = new Error('stopped')
  controller.abort(reason)
  await assert.rejects(task, error => error === reason)
  const late = channel()
  callback(null, late)
  clean(late)
  callback({ reason: 4 })
  assert.equal(calls, 1)
})

test('10.1 exec: stream errors are sanitized and preexisting listeners are preserved', async () => {
  for (const target of ['stream', 'stdout', 'stderr']) {
    const { stream, stdout, task } = start({}, true)
    const existing = () => {}
    stream.on('close', existing)
    const emitter = { stream, stdout, stderr: stream.stderr }[target]
    emitter.emit('error', new Error('private stderr content'))
    await assert.rejects(task, error => {
      assert.equal(error.code, 'MONITOR_EXEC_FAILED')
      assert.equal(error.message.includes('private'), false)
      return true
    })
    assert.deepEqual(stream.listeners('close'), [existing])
    stream.off('close', existing)
    clean(stream)
  }
})

test('10.1 exec: injected result shapes share bounds and exit handling', async () => {
  for (const value of ['a中文z', Buffer.from('a中文z'), { stdout: 'a中文z', stderr: 'secret' }]) {
    const result = await executeMonitor({}, 'sample', { maxOutputBytes: 5, execFactory: () => value })
    assert.deepEqual(result, { stdout: 'a中', truncated: true })
  }
  assert.deepEqual(await executeMonitor({}, 'sample', { execFactory: () => ({ stdout: 'ok', code: 0 }) }), { stdout: 'ok', truncated: false, code: 0 })
  await assert.rejects(executeMonitor({}, 'sample', { execFactory: () => ({ stdout: 'bad', code: 7, stderr: 'secret' }) }), { code: 'MONITOR_EXEC_FAILED', exitCode: 7 })
})

test('10.1 exec: unresolved factory has a deadline and receives an aborted signal', async () => {
  let injectedSignal
  const task = executeMonitor({}, 'sample', { timeoutMs: 15, execFactory: (_client, _command, { signal }) => { injectedSignal = signal; return new Promise(() => {}) } })
  await assert.rejects(task, { code: 'MONITOR_TIMEOUT' })
  assert.equal(injectedSignal.aborted, true)
  assert.equal(injectedSignal.reason.code, 'MONITOR_TIMEOUT')
})

test('10.1 exec: factory cancellation keeps reason identity and ignores late rejection', async () => {
  const controller = new AbortController()
  const reason = new Error('original reason')
  let rejectFactory
  let injectedSignal
  const task = executeMonitor({}, 'sample', { signal: controller.signal, execFactory: (_client, _command, { signal }) => { injectedSignal = signal; return new Promise((_resolve, reject) => { rejectFactory = reject }) } })
  await turn()
  controller.abort(reason)
  await assert.rejects(task, error => error === reason)
  assert.equal(injectedSignal.reason, reason)
  rejectFactory(new Error('late secret'))
  await turn()
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('10.1 exec: factory late channels close, while delivered channels use common collection', async () => {
  let resolveFactory
  const task = executeMonitor({}, 'sample', { timeoutMs: 15, execFactory: () => new Promise(resolve => { resolveFactory = resolve }) })
  await assert.rejects(task, { code: 'MONITOR_TIMEOUT' })
  const late = channel()
  resolveFactory(late)
  await turn()
  clean(late)
  const stream = channel()
  const next = executeMonitor({}, 'sample', { execFactory: () => stream })
  await turn()
  stream.emit('data', 'ok')
  stream.emit('close')
  assert.equal((await next).stdout, 'ok')
  clean(stream)
})

test('10.1 exec: synchronous open/factory failures and malformed streams fail safely', async () => {
  await assert.rejects(executeMonitor({ exec() { throw new Error('secret') } }, 'sample'), { code: 'MONITOR_EXEC_FAILED' })
  await assert.rejects(executeMonitor({}, 'sample', { execFactory() { throw new Error('secret') } }), { code: 'MONITOR_EXEC_FAILED' })
  await assert.rejects(executeMonitor({ exec(_command, cb) { cb(null, null) } }, 'sample'), { code: 'MONITOR_EXEC_FAILED' })
})

test('10.1 exec: numeric OPEN_FAILURE frees only idle directory and retries once', async () => {
  const client = new EventEmitter()
  const idle = new EventEmitter()
  idle.readable = true
  let idleClosed = 0
  idle.end = () => { idleClosed++ }
  client.sftp = callback => callback(null, idle)
  await withDirectorySftp(client, async () => null)
  let calls = 0
  const stream = channel()
  client.exec = (_command, callback) => {
    calls++
    if (calls === 1) callback({ reason: 4 })
    else { callback(null, stream); stream.emit('data', 'ok'); stream.emit('close', 0) }
  }
  try {
    assert.equal((await executeMonitor(client, 'sample')).stdout, 'ok')
    assert.equal(calls, 2)
    assert.equal(idleClosed, 1)
    assert.deepEqual(client.eventNames(), [])
    clean(stream)
  } finally { releaseIdleDirectory(client) }
})

test('10.1 exec: ordinary opens never evict an idle directory and nonnumeric errors never retry', async () => {
  for (const fail of [false, true]) {
    const client = new EventEmitter()
    const idle = new EventEmitter()
    idle.readable = true
    let idleClosed = 0
    idle.end = () => { idleClosed++ }
    client.sftp = callback => callback(null, idle)
    await withDirectorySftp(client, async () => null)
    let calls = 0
    client.exec = (_command, callback) => {
      calls++
      if (fail) callback(new Error('failed'))
      else { const stream = channel(); callback(null, stream); stream.emit('close') }
    }
    try {
      const task = executeMonitor(client, 'sample')
      if (fail) await assert.rejects(task, { code: 'MONITOR_EXEC_FAILED' })
      else await task
      assert.equal(calls, 1)
      assert.equal(idleClosed, 0)
    } finally { releaseIdleDirectory(client) }
  }
})
