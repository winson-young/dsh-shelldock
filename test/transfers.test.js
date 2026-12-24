import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTransferService } from '../src/host/transfers.js'

const delay = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

async function until(check, label = 'condition') {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (check()) return
    await delay(2)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function walkFiles(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

function makeClock(start = Date.parse('2026-01-01T00:00:00.000Z')) {
  let current = start
  return () => new Date(current += 1000)
}

// --- Controllable fake ssh2 client / SFTP channel -------------------------

class FakeSftp extends EventEmitter {
  constructor(client) {
    super()
    this.client = client
    this.ended = false
    this.endCalled = false
    this.destroyed = false
    this.destroyCalled = false
  }
  stat(remotePath, cb) {
    this.client.statCalls.push(remotePath)
    const options = this.client.options
    const payload = this.client.remoteFiles.get(remotePath)
    const respond = () => {
      if (options.statError) { cb(options.statError); return }
      const size = options.statSize !== undefined ? options.statSize : (payload ? payload.length : undefined)
      if (size !== undefined && size !== null) cb(null, { size, mode: 0o100644 })
      else cb(Object.assign(new Error(`No such file: ${remotePath}`), { code: 'ENOENT' }))
    }
    if (options.syncSftp) respond()
    else setImmediate(respond)
  }
  fastPut(localPath, remotePath, options, cb) {
    const op = this.client.registerXfer(this, { type: 'put', localPath, remotePath, options }, cb)
    if (this.client.options.fastPutThrows) throw new Error('fastPut threw')
    if (this.client.options.syncComplete) op.complete()
  }
  fastGet(remotePath, localPath, options, cb) {
    const op = this.client.registerXfer(this, { type: 'get', localPath, remotePath, options }, cb)
    if (this.client.options.fastGetThrows) throw new Error('fastGet threw')
    if (this.client.options.syncComplete) op.complete()
  }
  end() {
    this.endCalled = true
    this.ended = true
    this.destroyed = true
    queueMicrotask(() => { try { this.emit('close') } catch { /* ignore */ } })
  }
  destroy() {
    this.destroyCalled = true
    this.destroyed = true
    queueMicrotask(() => { try { this.emit('close') } catch { /* ignore */ } })
  }
}

class FakeClient extends EventEmitter {
  constructor(options = {}) {
    super()
    this.options = options
    this.remoteFiles = new Map()
    this.sftpCalls = 0
    this.sftps = []
    this.starts = []
    this.statCalls = []
  }
  sftp(cb) {
    this.sftpCalls += 1
    if (this.options.sftpThrows) throw new Error('sftp open threw')
    const sftp = new FakeSftp(this)
    this.sftps.push(sftp)
    const respond = () => {
      if (this.options.sftpError) cb(this.options.sftpError)
      else cb(null, sftp)
    }
    if (this.options.syncSftp) respond()
    else setImmediate(respond)
  }
  registerXfer(sftp, fields, cb) {
    const client = this
    const op = { ...fields, sftp, done: false, cb }
    op.progress = (total, fsize = total) => { op.options.step(total, fsize, fsize) }
    op.fail = (err) => { op.done = true; cb(err) }
    op.complete = () => {
      if (op.type === 'put') {
        client.remoteFiles.set(op.remotePath, Buffer.from(fs.readFileSync(op.localPath)))
      } else {
        const payload = client.remoteFiles.get(op.remotePath)
        if (!payload) {
          op.fail(Object.assign(new Error(`No such file: ${op.remotePath}`), { code: 'ENOENT' }))
          return
        }
        fs.mkdirSync(path.dirname(op.localPath), { recursive: true })
        fs.writeFileSync(op.localPath, payload)
      }
      op.done = true
      cb()
    }
    this.starts.push(op)
    return op
  }
}

class FakeConnections {
  constructor() { this.clients = new Map(); this.calls = [] }
  add(sessionId, options = {}) { const client = new FakeClient(options); this.clients.set(sessionId, client); return client }
  remove(sessionId) { this.clients.delete(sessionId) }
  getSessionClient(sessionId) { this.calls.push(sessionId); return this.clients.get(sessionId) ?? null }
}

function createEnv(t, options = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-transfers-test-'))
  const connections = new FakeConnections()
  const tempRoot = path.join(base, 'transfers')
  const service = createTransferService({ connections, logger: options.logger ?? null, tempDir: tempRoot, clock: makeClock() })
  t.after(async () => {
    await service.dispose()
    await fsp.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  return { base, tempRoot, connections, service }
}

async function waitXfer(client, index = 0) {
  await until(() => client.starts.length > index, `transfer #${index}`)
  return client.starts[index]
}

const expectError = (fn, status, code) => assert.throws(fn, err => {
  assert.ok(err instanceof Error, 'expected an Error')
  assert.equal(err.status, status)
  assert.equal(err.code, code)
  return true
}, `expected ${status} ${code}`)

// --- Tests ----------------------------------------------------------------

test('upload: stages data privately, reports progress, completes and removes the temp file', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  const client = connections.add('s1')
  const events = []
  const unsubscribe = service.subscribe(tf => events.push(tf))
  const data = Buffer.from('hello shelldock')
  const first = service.enqueueUpload({ sessionId: 's1', name: 'report.txt', data })
  assert.equal(first.direction, 'upload')
  assert.equal(first.sessionId, 's1')
  assert.equal(first.remotePath, 'report.txt')
  assert.equal(first.size, data.length)
  assert.equal(first.transferred, 0)
  assert.equal(first.state, 'running')
  assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(new Date(first.createdAt).toISOString(), first.createdAt)
  assert.ok(first.startedAt)
  assert.equal(first.finishedAt, undefined)
  assert.equal(first.error, undefined)
  assert.deepEqual(connections.calls, ['s1'])
  assert.equal(events[0].state, 'queued')
  assert.ok(events.some(e => e.id === first.id && e.state === 'running' && e.startedAt))

  const xfer = await waitXfer(client, 0)
  assert.equal(xfer.type, 'put')
  assert.equal(xfer.remotePath, 'report.txt')
  assert.ok(xfer.localPath.startsWith(tempRoot))
  assert.notEqual(xfer.localPath, data)
  assert.deepEqual(fs.readFileSync(xfer.localPath), data)
  if (process.platform !== 'win32') assert.equal(fs.statSync(xfer.localPath).mode & 0o777, 0o600)
  assert.equal(walkFiles(tempRoot).length, 1)

  xfer.progress(4)
  assert.equal(service.get(first.id).transferred, 4)
  assert.ok(events.some(e => e.id === first.id && e.state === 'running' && e.transferred === 4))

  xfer.complete()
  const done = service.get(first.id)
  assert.equal(done.state, 'done')
  assert.equal(done.transferred, data.length)
  assert.equal(done.size, data.length)
  assert.ok(Date.parse(done.finishedAt) >= Date.parse(done.startedAt))
  assert.equal(done.error, undefined)
  assert.equal(xfer.sftp.endCalled, true)
  assert.deepEqual(client.remoteFiles.get('report.txt'), data)
  assert.equal(fs.existsSync(xfer.localPath), false)
  assert.equal(walkFiles(tempRoot).length, 0)
  assert.equal(events.filter(e => e.id === first.id && e.state === 'done').length, 1)

  // listeners receive copies: mutating them cannot corrupt internal state
  for (const e of events) { e.state = 'tampered'; e.size = -1 }
  assert.equal(service.get(first.id).state, 'done')
  assert.equal(service.get(first.id).size, data.length)
  expectError(() => service.downloadPath(first.id), 404, 'TRANSFER_NOT_FOUND')

  unsubscribe()
  const count = events.length
  const second = service.enqueueUpload({ sessionId: 's1', name: 'x.bin', data: Buffer.from('x'), remoteDir: '/home/u/dir///' })
  assert.equal(second.remotePath, '/home/u/dir/x.bin')
  await waitXfer(client, 1)
  assert.equal(events.length, count)
})

test('remotePath composition, plain Uint8Array payloads and synchronous completion', async (t) => {
  const { service, connections } = createEnv(t)
  const client = connections.add('s1', { syncSftp: true, syncComplete: true })
  client.remoteFiles.set('/dl/plain.dat', Buffer.from('remote-bytes'))
  const u8 = new Uint8Array([9, 8, 7, 6]).subarray(1, 3)
  const up = service.enqueueUpload({ sessionId: 's1', name: 'plain.dat', data: u8, remoteDir: '/' })
  assert.equal(up.remotePath, '/plain.dat')
  assert.equal(up.size, 2)
  assert.equal(up.state, 'done')
  assert.equal(up.transferred, 2)
  assert.deepEqual(client.remoteFiles.get('/plain.dat'), Buffer.from([8, 7]))

  const down = service.enqueueDownload({ sessionId: 's1', remotePath: '/dl/plain.dat' })
  assert.equal(down.name, 'plain.dat')
  assert.equal(down.state, 'done')
  assert.equal(down.size, 12)
  assert.equal(down.transferred, 12)
  assert.equal(fs.readFileSync(service.downloadPath(down.id).path).toString(), 'remote-bytes')

  const empty = service.enqueueUpload({ sessionId: 's1', name: 'empty.bin', data: Buffer.alloc(0), remoteDir: '.' })
  assert.equal(empty.state, 'done')
  assert.equal(empty.size, 0)
  assert.equal(empty.transferred, 0)
})

test('download: stat size hint, fastGet, downloadPath only when done, dispose removes the private directory', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  const payload = Buffer.alloc(300 * 1024 + 7, 7)
  const client = connections.add('s1')
  client.remoteFiles.set('/var/data/blob.bin', payload)
  const task = service.enqueueDownload({ sessionId: 's1', remotePath: '/var/data/blob.bin' })
  assert.equal(task.name, 'blob.bin')
  assert.equal(task.direction, 'download')
  assert.equal(task.size, 0)
  assert.equal(task.transferred, 0)
  expectError(() => service.downloadPath(task.id), 409, 'TRANSFER_NOT_READY')

  const xfer = await waitXfer(client, 0)
  assert.equal(xfer.type, 'get')
  assert.equal(xfer.remotePath, '/var/data/blob.bin')
  assert.ok(xfer.localPath.startsWith(tempRoot))
  assert.equal(service.get(task.id).size, payload.length)
  assert.equal(service.get(task.id).transferred, 0)
  expectError(() => service.downloadPath(task.id), 409, 'TRANSFER_NOT_READY')

  xfer.progress(1024)
  assert.equal(service.get(task.id).transferred, 1024)
  assert.equal(service.get(task.id).state, 'running')
  expectError(() => service.downloadPath(task.id), 409, 'TRANSFER_NOT_READY')
  xfer.complete()
  const done = service.get(task.id)
  assert.equal(done.state, 'done')
  assert.equal(done.size, payload.length)
  assert.equal(done.transferred, payload.length)
  assert.equal(xfer.sftp.endCalled, true)
  const dl = service.downloadPath(task.id)
  assert.equal(dl.name, 'blob.bin')
  assert.equal(dl.size, payload.length)
  assert.equal(dl.path, xfer.localPath)
  assert.ok(fs.readFileSync(dl.path).equals(payload))

  const rootDir = path.dirname(dl.path)
  assert.ok(fs.existsSync(rootDir))
  await service.dispose()
  assert.equal(fs.existsSync(rootDir), false)
  assert.equal(fs.existsSync(tempRoot), true)
})

test('download: derived/explicit names and non-fatal stat failure fall back to transferred bytes', async (t) => {
  const { service, connections } = createEnv(t)
  const client = connections.add('s1', { statError: Object.assign(new Error('stat not supported'), { code: 'SFTP_OP_UNSUPPORTED' }) })
  const data = Buffer.from('0123456789')
  client.remoteFiles.set('/exports/data/archive.tar.gz/', data)
  client.remoteFiles.set('/exports/data/archive.tar.gz', data)
  const a = service.enqueueDownload({ sessionId: 's1', remotePath: '/exports/data/archive.tar.gz/' })
  const b = service.enqueueDownload({ sessionId: 's1', remotePath: '/exports/data/archive.tar.gz', name: 'renamed.bin' })
  assert.equal(a.name, 'archive.tar.gz')
  assert.equal(b.name, 'renamed.bin')
  await until(() => client.starts.length === 2, 'two downloads')
  const [xa, xb] = client.starts
  assert.equal(service.get(a.id).size, 0)
  xa.progress(4); xa.progress(10); xa.complete()
  xb.progress(3); xb.progress(2); xb.complete()
  const da = service.get(a.id), db = service.get(b.id)
  assert.equal(da.state, 'done'); assert.equal(da.transferred, 10); assert.equal(da.size, 10)
  assert.equal(db.state, 'done'); assert.equal(db.transferred, 3); assert.equal(db.size, 3)
  assert.equal(service.downloadPath(a.id).size, 10)
  assert.equal(service.downloadPath(b.id).name, 'renamed.bin')
  assert.deepEqual(fs.readFileSync(service.downloadPath(a.id).path), data)
})

test('download local write failure marks failed, cleans the partial file and downloadPath stays 409', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  const client = connections.add('s1')
  client.remoteFiles.set('/a/fail.bin', Buffer.from('abc'))
  const task = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/fail.bin' })
  const xfer = await waitXfer(client, 0)
  fs.writeFileSync(xfer.localPath, 'partial bytes')
  xfer.progress(2)
  xfer.fail(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
  const failed = service.get(task.id)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error.code, 'ENOSPC')
  assert.equal(failed.error.message, 'ENOSPC: no space left on device')
  assert.ok(failed.finishedAt)
  assert.equal(xfer.sftp.destroyCalled, true)
  assert.equal(fs.existsSync(xfer.localPath), false)
  assert.equal(walkFiles(tempRoot).length, 0)
  expectError(() => service.downloadPath(task.id), 409, 'TRANSFER_NOT_READY')
})

test('concurrency: lowering never interrupts running work; raising fills free slots immediately', async (t) => {
  const { service, connections } = createEnv(t)
  const client = connections.add('s1')
  for (let i = 0; i < 5; i++) client.remoteFiles.set(`/data/f${i}.bin`, Buffer.from(`file-${i}`))
  assert.equal(service.getConcurrency(), 2)
  assert.equal(service.setConcurrency(3), 3)
  const tasks = []
  for (let i = 0; i < 5; i++) tasks.push(service.enqueueDownload({ sessionId: 's1', remotePath: `/data/f${i}.bin` }))
  const running = () => service.list().filter(x => x.state === 'running').length
  const queued = () => service.list().filter(x => x.state === 'queued').length
  assert.equal(running(), 3)
  assert.equal(queued(), 2)
  assert.equal(service.get(tasks[0].id).state, 'running')
  assert.equal(service.get(tasks[2].id).state, 'running')
  assert.equal(service.get(tasks[3].id).state, 'queued')
  assert.equal(service.get(tasks[4].id).state, 'queued')
  await until(() => client.starts.length === 3, 'three transfers')
  assert.deepEqual(connections.calls, ['s1', 's1', 's1'])

  service.setConcurrency(1)
  await delay(20)
  assert.equal(running(), 3)
  assert.equal(queued(), 2)
  assert.equal(client.sftps.length, 3)
  assert.equal(client.starts.every(x => !x.sftp.destroyed && !x.sftp.destroyCalled), true)

  client.starts[0].complete()
  assert.equal(service.get(tasks[0].id).state, 'done')
  assert.equal(running(), 2)
  assert.equal(queued(), 2)
  await delay(20)
  assert.equal(client.sftps.length, 3)

  client.starts[1].complete()
  assert.equal(service.get(tasks[1].id).state, 'done')
  assert.equal(running(), 1)
  assert.equal(queued(), 2)
  await delay(20)
  assert.equal(client.sftps.length, 3)

  client.starts[2].complete()
  assert.equal(service.get(tasks[2].id).state, 'done')
  assert.equal(running(), 1)
  assert.equal(queued(), 1)
  await until(() => client.starts.length === 4, 'fourth transfer')
  assert.equal(service.get(tasks[3].id).state, 'running')
  assert.equal(service.get(tasks[4].id).state, 'queued')

  service.setConcurrency(2)
  assert.equal(running(), 2)
  assert.equal(queued(), 0)
  assert.equal(service.get(tasks[4].id).state, 'running')
  await until(() => client.starts.length === 5, 'fifth transfer')
  for (const xfer of [...client.starts]) if (!xfer.done) xfer.complete()
  assert.equal(service.list().every(x => x.state === 'done'), true)
  assert.equal(running(), 0)
  assert.equal(connections.calls.length, 5)
})

test('setConcurrency rejects invalid values with 400 INVALID_CONCURRENCY', (t) => {
  const { service } = createEnv(t)
  for (const bad of [0, 5, -1, 1.5, '2', null, undefined, NaN, Infinity, {}, [2]]) {
    expectError(() => service.setConcurrency(bad), 400, 'INVALID_CONCURRENCY')
  }
  assert.equal(service.getConcurrency(), 2)
  for (const good of [1, 2, 3, 4]) {
    assert.equal(service.setConcurrency(good), good)
    assert.equal(service.getConcurrency(), good)
  }
  expectError(() => service.setConcurrency(5), 400, 'INVALID_CONCURRENCY')
  assert.equal(service.getConcurrency(), 4)
})

test('cancel: queued never starts; running is destroyed once, frees its slot and late callbacks cannot revive it', async (t) => {
  const { service, connections } = createEnv(t)
  const client = connections.add('s1')
  service.setConcurrency(1)
  const first = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/one.bin' })
  const second = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/two.bin' })
  const third = service.enqueueUpload({ sessionId: 's1', name: 'three.bin', data: Buffer.from('three') })
  client.remoteFiles.set('/a/one.bin', Buffer.from('one'))
  client.remoteFiles.set('/a/two.bin', Buffer.from('two'))
  const xfer1 = await waitXfer(client, 0)
  assert.equal(client.starts.length, 1)
  assert.equal(service.get(second.id).state, 'queued')
  assert.equal(service.get(third.id).state, 'queued')
  const events = []
  service.subscribe(tf => events.push({ id: tf.id, state: tf.state, transferred: tf.transferred }))

  const eventsBeforeQueuedCancel = events.length
  assert.deepEqual(service.cancel(third.id), { cancelled: true })
  const cancelledQueued = service.get(third.id)
  assert.equal(cancelledQueued.state, 'cancelled')
  assert.ok(cancelledQueued.finishedAt)
  assert.equal(cancelledQueued.error, undefined)
  assert.equal(cancelledQueued.startedAt, undefined)
  assert.equal(events.length, eventsBeforeQueuedCancel + 1)
  assert.equal(events.at(-1).state, 'cancelled')
  assert.deepEqual(service.cancel(third.id), { cancelled: false })
  await delay(10)
  assert.equal(client.starts.length, 1)
  assert.equal(client.sftpCalls, 1)

  fs.writeFileSync(xfer1.localPath, 'partial download body')
  xfer1.progress(3)
  assert.deepEqual(service.cancel(first.id), { cancelled: true })
  const cancelled = service.get(first.id)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.transferred, 3)
  assert.equal(cancelled.error, undefined)
  assert.ok(Date.parse(cancelled.finishedAt) >= Date.parse(cancelled.startedAt))
  assert.equal(xfer1.sftp.destroyCalled, true)
  assert.equal(xfer1.sftp.endCalled, false)
  assert.equal(fs.existsSync(xfer1.localPath), false)

  // the freed slot immediately starts the next queued transfer
  assert.equal(service.get(second.id).state, 'running')
  await until(() => client.starts.length === 2, 'second transfer')
  assert.equal(service.list().filter(x => x.state === 'running').length, 1)

  // late progress / callbacks / channel events must not change the cancelled record or re-notify
  const frozen = service.get(first.id)
  const eventCount = events.length
  xfer1.progress(99)
  xfer1.complete()
  xfer1.fail(new Error('channel closed'))
  xfer1.sftp.emit('close')
  xfer1.sftp.emit('error', new Error('late error'))
  await delay(10)
  assert.deepEqual(service.get(first.id), frozen)
  assert.equal(events.length, eventCount)
  assert.equal(service.list().filter(x => x.state === 'running').length, 1)
  assert.equal(client.starts.length, 2)
  assert.equal(xfer1.sftp.destroyCalled, true)

  client.starts[1].complete()
  assert.equal(service.get(second.id).state, 'done')
  assert.deepEqual(service.cancel(second.id), { cancelled: false })
  assert.deepEqual(service.cancel('nope'), { cancelled: false })
})

test('cancelSession cancels only its own queued/running work and hands the freed slots to other sessions', async (t) => {
  const { service, connections } = createEnv(t)
  const a = connections.add('session-a')
  const b = connections.add('session-b')
  service.setConcurrency(2)
  const a1 = service.enqueueDownload({ sessionId: 'session-a', remotePath: '/a/1.bin' })
  const a2 = service.enqueueDownload({ sessionId: 'session-a', remotePath: '/a/2.bin' })
  const a3 = service.enqueueDownload({ sessionId: 'session-a', remotePath: '/a/3.bin' })
  const b1 = service.enqueueDownload({ sessionId: 'session-b', remotePath: '/b/1.bin' })
  const b2 = service.enqueueDownload({ sessionId: 'session-b', remotePath: '/b/2.bin' })
  a.remoteFiles.set('/a/1.bin', Buffer.from('a1'))
  a.remoteFiles.set('/a/2.bin', Buffer.from('a2'))
  b.remoteFiles.set('/b/1.bin', Buffer.from('b1'))
  b.remoteFiles.set('/b/2.bin', Buffer.from('b2'))
  await until(() => a.starts.length === 2, 'session-a running')
  assert.equal(b.starts.length, 0)
  assert.equal(service.get(a1.id).state, 'running')
  assert.equal(service.get(a2.id).state, 'running')
  assert.equal(service.get(a3.id).state, 'queued')
  assert.equal(service.get(b1.id).state, 'queued')
  assert.equal(service.get(b2.id).state, 'queued')

  const bEvents = []
  service.subscribe(tf => { if (tf.sessionId === 'session-b') bEvents.push(tf) })
  assert.deepEqual(service.cancelSession('session-a', 'disconnect'), { cancelled: 3 })
  for (const id of [a1.id, a2.id, a3.id]) {
    const tf = service.get(id)
    assert.equal(tf.state, 'cancelled')
    assert.ok(tf.finishedAt)
  }
  assert.equal(service.get(a3.id).startedAt, undefined)
  assert.equal(a.starts.length, 2)
  assert.equal(a.starts.every(x => x.sftp.destroyCalled && x.sftp.destroyed), true)

  // both slots were freed, so both session-b tasks start; their handles were never touched
  await until(() => b.starts.length === 2, 'session-b running')
  assert.equal(service.get(b1.id).state, 'running')
  assert.equal(service.get(b2.id).state, 'running')
  assert.equal(b.starts.every(x => !x.sftp.destroyed && !x.sftp.destroyCalled && !x.sftp.endCalled), true)
  assert.equal(bEvents.some(e => e.state === 'cancelled'), false)

  assert.deepEqual(service.cancelSession('session-x'), { cancelled: 0 })
  assert.deepEqual(service.cancelSession('session-a'), { cancelled: 0 })

  // latened callbacks for cancelled session-a work cannot change state
  a.starts[0].progress(50)
  a.starts[0].fail(new Error('closed'))
  a.starts[1].complete()
  assert.equal(service.get(a1.id).state, 'cancelled')
  assert.equal(service.get(a2.id).state, 'cancelled')
  assert.equal(b.starts.length, 2)

  b.starts[0].complete()
  b.starts[1].complete()
  assert.equal(service.get(b1.id).state, 'done')
  assert.equal(service.get(b2.id).state, 'done')
})

test('failures are contained: NOT_CONNECTED, sftp errors, throwing transports and bad listeners never stall the queue', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  service.setConcurrency(1)
  const good = connections.add('good')
  const broken = connections.add('broken', { sftpError: Object.assign(new Error('channel open failed'), { code: 'EOPEN' }) })
  connections.add('throwing', { sftpThrows: true })
  connections.add('badput', { syncSftp: true, fastPutThrows: true })
  const seen = []
  service.subscribe(() => { throw new Error('listener boom') })
  service.subscribe(() => Promise.reject(new Error('async listener boom')))
  service.subscribe(tf => seen.push(tf))

  const missing = service.enqueueUpload({ sessionId: 'missing', name: 'm.bin', data: Buffer.from('m') })
  assert.equal(missing.state, 'failed')
  assert.equal(missing.error.code, 'NOT_CONNECTED')
  assert.ok(missing.error.message)
  assert.ok(missing.finishedAt)

  const brokenTask = service.enqueueDownload({ sessionId: 'broken', remotePath: '/x/y.bin' })
  assert.equal(brokenTask.state, 'running')
  await until(() => service.get(brokenTask.id).state === 'failed', 'broken sftp failure')
  assert.equal(service.get(brokenTask.id).error.code, 'EOPEN')
  assert.equal(service.get(brokenTask.id).error.message, 'channel open failed')

  const throwingTask = service.enqueueDownload({ sessionId: 'throwing', remotePath: '/x/z.bin' })
  assert.equal(throwingTask.state, 'failed')
  assert.equal(throwingTask.error.code, 'SFTP_ERROR')
  assert.equal(throwingTask.error.message, 'sftp open threw')

  const badPut = service.enqueueUpload({ sessionId: 'badput', name: 'b.bin', data: Buffer.from('b') })
  assert.equal(badPut.state, 'failed')
  assert.equal(badPut.error.code, 'TRANSFER_FAILED')
  assert.equal(badPut.error.message, 'fastPut threw')

  const goodTask = service.enqueueUpload({ sessionId: 'good', name: 'ok1.bin', data: Buffer.from('payload') })
  const xfer = await waitXfer(good, 0)
  xfer.progress(2)
  xfer.fail(new Error('disk full'))
  const failed = service.get(goodTask.id)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error.code, 'TRANSFER_FAILED')
  assert.equal(failed.error.message, 'disk full')
  assert.equal(failed.transferred, 2)
  assert.equal(xfer.sftp.destroyCalled, true)

  const goodTask2 = service.enqueueUpload({ sessionId: 'good', name: 'ok2.bin', data: Buffer.from('payload2') })
  assert.equal(service.get(goodTask2.id).state, 'running')
  await until(() => good.starts.length === 2, 'second good transfer')
  good.starts[1].progress(8)
  good.starts[1].complete()
  assert.equal(service.get(goodTask2.id).state, 'done')
  assert.ok(seen.some(tf => tf.id === goodTask2.id && tf.state === 'done'))

  // failed uploads keep their staged bytes for retry(); downloads never do; done uploads are removed
  const names = walkFiles(tempRoot).map(p => path.basename(p))
  assert.ok(names.includes(`upload-${missing.id}.part`))
  assert.ok(names.includes(`upload-${goodTask.id}.part`))
  assert.ok(names.includes(`upload-${badPut.id}.part`))
  assert.ok(!names.includes(`upload-${goodTask2.id}.part`))
  assert.equal(names.length, 3)
  const rootDir = path.dirname(walkFiles(tempRoot)[0])
  await service.dispose()
  assert.equal(fs.existsSync(rootDir), false)
})

test('failures after disconnect: a session removed before its queued task starts fails with NOT_CONNECTED', async (t) => {
  const { service, connections } = createEnv(t)
  service.setConcurrency(1)
  const client = connections.add('s1')
  const first = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/first.bin' })
  const second = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/second.bin' })
  const third = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/third.bin' })
  client.remoteFiles.set('/a/first.bin', Buffer.from('first'))
  const xfer = await waitXfer(client, 0)
  assert.equal(service.get(second.id).state, 'queued')
  connections.remove('s1')
  xfer.complete()
  assert.equal(service.get(first.id).state, 'done')
  const disconnected = service.get(second.id)
  assert.equal(disconnected.state, 'failed')
  assert.equal(disconnected.error.code, 'NOT_CONNECTED')
  assert.equal(client.sftpCalls, 1)
  assert.equal(service.get(third.id).state, 'failed')
  assert.equal(service.get(third.id).error.code, 'NOT_CONNECTED')
  assert.equal(client.sftpCalls, 1)
})

test('input validation rejects malformed requests with 400 and leaves no tasks, temp files or client lookups behind', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  connections.add('s1')
  const bad = (fn, code) => expectError(fn, 400, code)
  bad(() => service.enqueueUpload(), 'INVALID_TRANSFER')
  bad(() => service.enqueueUpload(null), 'INVALID_TRANSFER')
  bad(() => service.enqueueUpload('nope'), 'INVALID_TRANSFER')
  bad(() => service.enqueueUpload({ sessionId: '', name: 'a.txt', data: Buffer.from('a') }), 'INVALID_SESSION')
  bad(() => service.enqueueUpload({ sessionId: 42, name: 'a.txt', data: Buffer.from('a') }), 'INVALID_SESSION')
  for (const data of ['text', [1, 2, 3], null, undefined, 7, new DataView(new ArrayBuffer(2))]) {
    bad(() => service.enqueueUpload({ sessionId: 's1', name: 'a.txt', data }), 'INVALID_DATA')
  }
  for (const name of ['', '   ', 'a/b.txt', 'a\\b.txt', '..', '.', 'a..b', 'bad\nname', 'null\u0000byte', 123, null, undefined]) {
    bad(() => service.enqueueUpload({ sessionId: 's1', name, data: Buffer.from('a') }), 'INVALID_NAME')
  }
  for (const remoteDir of ['', 'home', './relative', '/abs\u0000bad', '/a/../b', 42, null]) {
    bad(() => service.enqueueUpload({ sessionId: 's1', name: 'a.txt', data: Buffer.from('a'), remoteDir }), 'INVALID_REMOTE_DIR')
  }
  bad(() => service.enqueueDownload(), 'INVALID_TRANSFER')
  bad(() => service.enqueueDownload('nope'), 'INVALID_TRANSFER')
  for (const remotePath of ['', '   ', 42, null, undefined, '/a/\u0000b', '/a/\nb']) {
    bad(() => service.enqueueDownload({ sessionId: 's1', remotePath }), 'INVALID_REMOTE_PATH')
  }
  bad(() => service.enqueueDownload({ sessionId: '', remotePath: '/a/b.txt' }), 'INVALID_SESSION')
  for (const name of ['', '   ', '..', 'a..b', '../x', 'x/y', 'x\\y', 'bad\nname', 42]) {
    bad(() => service.enqueueDownload({ sessionId: 's1', remotePath: '/a/b.txt', name }), 'INVALID_NAME')
  }
  bad(() => service.enqueueDownload({ sessionId: 's1', remotePath: '/' }), 'INVALID_NAME')
  bad(() => service.enqueueDownload({ sessionId: 's1', remotePath: '/a/..' }), 'INVALID_NAME')
  bad(() => service.enqueueDownload({ sessionId: 's1', remotePath: '/a/.' }), 'INVALID_NAME')

  assert.equal(service.list().length, 0)
  assert.equal(walkFiles(tempRoot).length, 0)
  assert.equal(connections.calls.length, 0)
  expectError(() => service.downloadPath('missing'), 404, 'TRANSFER_NOT_FOUND')
  expectError(() => service.retry('missing'), 404, 'TRANSFER_NOT_FOUND')
})

test('list is ordered by createdAt, get/list return copies, unsubscribe stops notifications', async (t) => {
  const { service, connections } = createEnv(t)
  connections.add('s1')
  const seen = []
  const unsubscribe = service.subscribe(tf => seen.push(tf))
  const ids = []
  for (let i = 0; i < 3; i++) ids.push(service.enqueueDownload({ sessionId: 's1', remotePath: `/a/f${i}.txt` }).id)
  const listed = service.list()
  assert.deepEqual(listed.map(x => x.id), ids)
  assert.deepEqual(listed.map(x => x.state), ['running', 'running', 'queued'])
  for (let i = 1; i < listed.length; i++) assert.ok(listed[i - 1].createdAt <= listed[i].createdAt)
  listed[0].state = 'tampered'
  listed[0].error = { code: 'X', message: 'X' }
  assert.equal(service.get(ids[0]).state, 'running')
  assert.equal(service.get(ids[0]).error, undefined)
  assert.equal(service.get('missing'), null)

  const before = seen.length
  unsubscribe()
  unsubscribe()
  assert.deepEqual(service.cancel(ids[0]), { cancelled: true })
  assert.deepEqual(service.cancel(ids[1]), { cancelled: true })
  assert.deepEqual(service.cancel(ids[2]), { cancelled: true })
  assert.equal(seen.length, before)

  const later = []
  service.subscribe(tf => later.push(tf))
  const next = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/next.txt' })
  assert.ok(later.some(tf => tf.id === next.id && tf.state === 'running'))
  assert.equal(service.list().length, 4)
})

test('progress notifications are throttled but completion is always delivered', async (t) => {
  const { service, connections } = createEnv(t)
  const client = connections.add('s1')
  const data = Buffer.alloc(300 * 1024, 1)
  const events = []
  service.subscribe(tf => events.push(tf))
  const task = service.enqueueUpload({ sessionId: 's1', name: 'big.bin', data })
  const xfer = await waitXfer(client, 0)
  const runningEvents = () => events.filter(e => e.id === task.id && e.state === 'running').length
  const before = runningEvents()
  for (let i = 1; i <= 300; i++) xfer.progress(i * 1024)
  const mid = service.get(task.id)
  assert.equal(mid.state, 'running')
  assert.equal(mid.transferred, 300 * 1024)
  const emitted = runningEvents() - before
  assert.ok(emitted >= 1, 'at least one progress notification')
  assert.ok(emitted <= 4, `expected throttled notifications, got ${emitted}`)
  xfer.progress(400 * 1024)
  assert.equal(service.get(task.id).transferred, data.length)
  xfer.complete()
  const done = events.filter(e => e.id === task.id && e.state === 'done')
  assert.equal(done.length, 1)
  assert.equal(done[0].transferred, data.length)
  assert.equal(done[0].size, data.length)
})

test('retry re-queues failed and cancelled work and re-acquires the session client', async (t) => {
  const { service, connections } = createEnv(t)
  service.setConcurrency(1)
  const client = connections.add('s1')
  const task = service.enqueueUpload({ sessionId: 's1', name: 'retry.bin', data: Buffer.from('retry me') })
  const first = await waitXfer(client, 0)
  const stagedPath = first.localPath
  first.fail(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
  let current = service.get(task.id)
  assert.equal(current.state, 'failed')
  assert.equal(current.error.code, 'ECONNRESET')
  assert.equal(fs.existsSync(stagedPath), true)

  const retried = service.retry(task.id)
  assert.equal(retried.id, task.id)
  assert.equal(retried.state, 'running')
  assert.equal(retried.transferred, 0)
  assert.equal(retried.error, undefined)
  assert.equal(retried.finishedAt, undefined)
  assert.equal(retried.createdAt, current.createdAt)
  assert.ok(Date.parse(retried.startedAt) >= Date.parse(current.startedAt))
  assert.equal(connections.calls.filter(s => s === 's1').length, 2)
  await until(() => client.starts.length === 2, 'second attempt')
  assert.equal(client.starts[1].localPath, stagedPath)
  client.starts[1].progress(4)
  client.starts[1].complete()
  current = service.get(task.id)
  assert.equal(current.state, 'done')
  assert.equal(current.transferred, 8)
  assert.equal(fs.existsSync(stagedPath), false)
  assert.deepEqual(client.remoteFiles.get('retry.bin'), Buffer.from('retry me'))
  expectError(() => service.retry(task.id), 409, 'TRANSFER_NOT_RETRYABLE')

  // cancelled downloads restart from scratch and can be retried too
  client.remoteFiles.set('/r/other.bin', Buffer.from('download-retry'))
  client.remoteFiles.set('/r/held.bin', Buffer.from('held'))
  const other = service.enqueueDownload({ sessionId: 's1', remotePath: '/r/other.bin' })
  const held = service.enqueueDownload({ sessionId: 's1', remotePath: '/r/held.bin' })
  await until(() => client.starts.length === 3, 'third transfer')
  assert.equal(service.get(held.id).state, 'queued')
  expectError(() => service.retry(held.id), 409, 'TRANSFER_NOT_RETRYABLE')
  client.starts[2].progress(2)
  assert.deepEqual(service.cancel(other.id), { cancelled: true })
  assert.equal(service.get(held.id).state, 'running')
  const again = service.retry(other.id)
  assert.equal(again.state, 'queued') // held still occupies the single slot
  assert.equal(again.transferred, 0)
  assert.equal(again.size, 0)
  await until(() => client.starts.length === 4, 'held transfer')
  client.starts[3].complete()
  assert.equal(service.get(held.id).state, 'done')
  await until(() => client.starts.length === 5, 'retried download')
  assert.equal(service.get(other.id).state, 'running')
  client.starts[4].progress(14)
  client.starts[4].complete()
  const doneOther = service.get(other.id)
  assert.equal(doneOther.state, 'done')
  assert.equal(doneOther.transferred, 14)
  assert.equal(doneOther.size, 14)
  assert.equal(service.downloadPath(other.id).size, 14)
  client.starts[4].fail(new Error('too late'))
  assert.equal(service.get(other.id).state, 'done')
})

test('dispose cancels everything, closes handles, removes the private directory and rejects new work', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  const client = connections.add('s1')
  service.setConcurrency(1)
  const running = service.enqueueUpload({ sessionId: 's1', name: 'run.bin', data: Buffer.from('run') })
  const queued = service.enqueueDownload({ sessionId: 's1', remotePath: '/q/file.bin' })
  const xfer = await waitXfer(client, 0)
  const rootDir = path.dirname(xfer.localPath)
  const p1 = service.dispose()
  const p2 = service.dispose()
  assert.equal(p1, p2)
  assert.equal(service.get(running.id).state, 'cancelled')
  assert.equal(service.get(queued.id).state, 'cancelled')
  assert.equal(xfer.sftp.destroyCalled, true)
  await p1
  assert.equal(fs.existsSync(rootDir), false)
  assert.equal(fs.existsSync(tempRoot), true)
  assert.equal(fs.existsSync(xfer.localPath), false)
  expectError(() => service.enqueueUpload({ sessionId: 's1', name: 'x.bin', data: Buffer.from('x') }), 503, 'SERVICE_DISPOSED')
  expectError(() => service.enqueueDownload({ sessionId: 's1', remotePath: '/x/y.bin' }), 503, 'SERVICE_DISPOSED')
  expectError(() => service.retry(running.id), 503, 'SERVICE_DISPOSED')
  xfer.fail(new Error('late failure'))
  xfer.sftp.emit('close')
  await delay(10)
  assert.equal(service.get(running.id).state, 'cancelled')
  assert.equal(service.get(queued.id).state, 'cancelled')
  assert.equal(service.list().filter(x => x.state === 'running' || x.state === 'queued').length, 0)
})

test('tempDir handling: a private subdirectory under tempDir is used and cleaned, tempDir itself is kept', async (t) => {
  const { service, connections, tempRoot } = createEnv(t)
  const client = connections.add('s1')
  client.remoteFiles.set('/a/file.bin', Buffer.from('data'))
  service.enqueueDownload({ sessionId: 's1', remotePath: '/a/file.bin' })
  const xfer = await waitXfer(client, 0)
  const rootDir = path.dirname(xfer.localPath)
  assert.equal(path.dirname(rootDir), tempRoot)
  assert.match(path.basename(rootDir), /^shelldock-transfers-/)
  // 同一服务内所有任务共用这个私有目录
  const second = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/file.bin' })
  await until(() => client.starts.length === 2, 'second download')
  assert.equal(path.dirname(client.starts[1].localPath), rootDir)
  assert.notEqual(client.starts[1].localPath, xfer.localPath)
  assert.equal(service.get(second.id).state, 'running')
})

test('without tempDir each service uses its own private directory under the OS temp dir', async (t) => {
  const connections = new FakeConnections()
  connections.add('s1')
  const service = createTransferService({ connections, clock: makeClock() })
  t.after(() => service.dispose())
  service.enqueueDownload({ sessionId: 's1', remotePath: '/a/file.bin' })
  await until(() => connections.clients.get('s1').starts.length === 1, 'download start')
  const localPath = connections.clients.get('s1').starts[0].localPath
  const rootDir = path.dirname(localPath)
  assert.equal(path.dirname(rootDir), path.resolve(os.tmpdir()))
  assert.match(path.basename(rootDir), /^shelldock-transfers-/)
  await service.dispose()
  assert.equal(fs.existsSync(rootDir), false)
})

test('logger failures never break scheduling', async (t) => {
  const logger = { warn() { throw new Error('logger down') }, info() { throw new Error('logger down') } }
  const { service, connections } = createEnv(t, { logger })
  const client = connections.add('s1')
  client.remoteFiles.set('/a/first.bin', Buffer.from('first'))
  service.setConcurrency(1)
  const orphan = service.enqueueUpload({ sessionId: 'missing', name: 'x.bin', data: Buffer.from('x') })
  assert.equal(orphan.state, 'failed')
  assert.equal(orphan.error.code, 'NOT_CONNECTED')
  const first = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/first.bin' })
  const third = service.enqueueDownload({ sessionId: 's1', remotePath: '/a/third.bin' })
  await until(() => client.starts.length === 1, 'first start')
  assert.equal(service.get(third.id).state, 'queued')
  client.starts[0].complete()
  await until(() => client.starts.length === 2, 'third start')
  assert.equal(service.get(third.id).state, 'running')
  assert.equal(service.get(first.id).state, 'done')
  assert.deepEqual(service.cancelSession('s1', 'bye'), { cancelled: 1 })
})

test('a failing session lookup for one task does not throw out of enqueue', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-transfers-test-'))
  const connections = { getSessionClient() { throw new Error('lookup exploded') } }
  const service = createTransferService({ connections, tempDir: path.join(base, 't'), clock: makeClock() })
  t.after(async () => {
    await service.dispose()
    await fsp.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const task = service.enqueueUpload({ sessionId: 's1', name: 'a.bin', data: Buffer.from('a') })
  assert.equal(task.state, 'failed')
  assert.equal(task.error.code, 'NOT_CONNECTED')
})
