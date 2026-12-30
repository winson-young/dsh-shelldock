import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createTransferService } from '../src/host/transfers.js'
import { TRANSFER_CHUNK_BYTES as CHUNK } from '../src/host/transfer-kernel.js'
import { handleRemoteApi } from '../src/host/api-remote.js'
import { normalizeTransfer } from '../src/client/tools.js'

const until = async (predicate, label) => {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}
const settled = async (service, id) => {
  await until(() => ['done', 'failed', 'cancelled'].includes(service.get(id).state), 'terminal queue state')
  return service.get(id)
}
const sftpError = (code, message = 'injected data I/O failure') => Object.assign(new Error(message), { code })

// A callback SFTP boundary backed only by this test's fresh private directory.
// Holds delay actual acknowledgements, not planning or UI state updates.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-stage096-queue-'))
  const remote = path.join(root, 'remote'), destination = path.join(root, 'destination')
  fs.mkdirSync(remote); fs.mkdirSync(destination)
  const state = { now: 1000, calls: [], io: 0, failAt: 0, hold: false, pending: [], channels: [], connected: true }
  const local = remotePath => path.join(remote, ...remotePath.split('/').filter(Boolean))
  const put = (remotePath, bytes) => { fs.mkdirSync(path.dirname(local(remotePath)), { recursive: true }); fs.writeFileSync(local(remotePath), bytes) }
  const channel = () => {
    const ch = new EventEmitter(), handles = new Map()
    ch.closed = false; state.channels.push(ch)
    const mapped = cb => (error, value) => cb(error?.code === 'ENOENT' ? sftpError(2, error.message) : error, value)
    ch.lstat = (target, cb) => fs.lstat(local(target), mapped(cb))
    ch.readdir = (target, cb) => fs.readdir(local(target), { withFileTypes: true }, (err, entries) => cb(err, entries?.map(entry => ({ filename: entry.name }))))
    ch.mkdir = (target, options, cb) => fs.mkdir(local(target), options, cb)
    ch.unlink = (target, cb) => fs.unlink(local(target), mapped(cb))
    ch.rename = (from, to, cb) => fs.access(local(to), err => err ? fs.rename(local(from), local(to), cb) : cb(sftpError(4, 'target already exists')))
    ch.open = (target, flags, ...args) => {
      const cb = args.pop()
      state.calls.push({ method: 'open', path: target, flags })
      fs.open(local(target), flags, (err, fd) => { if (!err) handles.set(fd, target); mapped(cb)(err, fd) })
    }
    ch.close = (fd, cb) => { handles.delete(fd); fs.close(fd, cb) }
    for (const method of ['read', 'write']) ch[method] = (fd, buffer, offset, length, position, cb) => {
      const number = ++state.io, target = handles.get(fd)
      state.calls.push({ method, path: target, position, length, number })
      if (number === state.failAt) return queueMicrotask(() => cb(sftpError(method === 'write' ? 4 : 7)))
      fs[method](fd, buffer, offset, length, position, (error, count) => {
        let delivered = false
        const reply = { method, path: target, number, channel: ch, release(cause) {
          if (delivered) return; delivered = true
          const index = state.pending.indexOf(reply); if (index >= 0) state.pending.splice(index, 1)
          cb(cause || error, count)
        } }
        if (ch.closed) reply.release(sftpError(7, 'closed channel'))
        else if (state.hold) state.pending.push(reply)
        else reply.release()
      })
    }
    ch.end = () => { ch.closed = true }
    ch.destroy = () => { ch.closed = true; for (const reply of [...state.pending]) if (reply.channel === ch) reply.release(sftpError(7, 'closed channel')) }
    return ch
  }
  const connections = { getSessionClient: id => state.connected && ['S1', 'S2'].includes(id) ? { destroyed: false, sftp: cb => queueMicrotask(() => cb(null, channel())) } : null }
  const service = createTransferService({ connections, tempDir: root, clock: () => state.now })
  service.setPerformance({ 'transfer.mode': 'compatible' })
  t.after(async () => {
    state.hold = false; for (const reply of [...state.pending]) reply.release()
    await until(() => state.pending.length === 0, 'held replies released')
    await service.dispose()
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  })
  return { service, state, root, remote, destination, local, put }
}
async function upload(service, files, conflictPolicy) {
  const stage = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', conflictPolicy, manifest: files.map(([name, bytes]) => ({ path: name, kind: 'file', size: bytes.length })) })
  for (const [name, bytes] of files) await service.writeStageFile(stage.id, name, Readable.from([Buffer.from(bytes)]))
  return service.commitUploadStage(stage.id, { conflictPolicy })[0]
}
function assertActivity(service) {
  const list = service.list(), active = list.filter(item => ['queued', 'running'].includes(item.state))
  const activity = service.activity()
  assert.equal(activity.active, active.length)
  assert.equal(activity.failed, list.filter(item => item.state === 'failed').length)
  assert.equal(activity.rate, active.reduce((sum, item) => sum + (item.state === 'running' ? item.bytesPerSecond || 0 : 0), 0))
  assert.equal(activity.progress, active.length === 1 && active[0].size > 0 ? active[0].progress : null)
}

for (const direction of ['upload', 'download']) {
  test('09.6 ' + direction + ': second stream failure stops later admission; retry rechecks and preserves skipped targets', async t => {
    const f = fixture(t), { service, state, destination, local, put } = f
    const files = [['0-skip.txt', 'SOURCE'], ['a.txt', 'AAA'], ['b.txt', 'BBBB'], ['c.txt', 'CCCCC']]
    const target = name => direction === 'upload' ? local('/dst/' + name) : path.join(destination, 'src', name)
    if (direction === 'upload') put('/dst/0-skip.txt', 'KEEP')
    else { for (const [name, bytes] of files) put('/src/' + name, bytes); fs.mkdirSync(path.join(destination, 'src')); fs.writeFileSync(target('0-skip.txt'), 'KEEP') }
    state.failAt = 2
    const task = direction === 'upload' ? await upload(service, files, 'skip') : service.enqueueDownload({ sessionId: 'S1', remotePath: '/src', destinationDir: destination, conflictPolicy: 'skip' })
    const failed = await settled(service, task.id)
    assert.equal(failed.state, 'failed')
    assert.equal(failed.failedCount, 1)
    assert.match(failed.failedItems[0].path, /b.txt$/)
    assert.equal(failed.failedItems[0].code, direction === 'upload' ? 'SFTP_ERROR_4' : 'SFTP_CONNECTION_LOST')
    assert.ok(failed.error.message.includes('injected data I/O failure'))
    assert.equal(failed.transferred, 3, 'failed chunks are never credited')
    assert.equal(state.io, 2, 'c is not scheduled after the second data operation fails')
    assert.equal(fs.readFileSync(target('a.txt'), 'utf8'), 'AAA')
    assert.equal(fs.existsSync(target('b.txt')), false)
    assert.equal(fs.existsSync(target('c.txt')), false)
    assert.equal(fs.readFileSync(target('0-skip.txt'), 'utf8'), 'KEEP')
    assert.equal(failed.items.filter(item => item.status === 'done').length, 1)
    assert.equal(failed.items.some(item => /c.txt$/.test(item.path)), false)
    const targetDir = path.dirname(target('a.txt'))
    assert.equal(fs.readdirSync(targetDir).some(name => name.includes('.shelldock-')), false)
    assertActivity(service)
    fs.writeFileSync(target('a.txt'), 'CHANGED-AFTER-FAILURE')
    const before = state.io
    await assert.rejects(service.retry(task.id), error => error.code === 'CONFLICT_CONFIRMATION_REQUIRED')
    assert.equal(state.io, before, 'conflict discovery never starts payload I/O')
    state.failAt = 0; state.now += 1000
    await service.retry(task.id, { conflictPolicy: 'skip' })
    const done = await settled(service, task.id)
    assert.equal(done.state, 'done')
    assert.equal(done.transferred, 9)
    assert.equal(done.failedCount, 0)
    assert.equal(done.skippedCount, 2)
    assert.equal(fs.readFileSync(target('0-skip.txt'), 'utf8'), 'KEEP')
    assert.equal(fs.readFileSync(target('a.txt'), 'utf8'), 'CHANGED-AFTER-FAILURE')
    assert.equal(fs.readFileSync(target('b.txt'), 'utf8'), 'BBBB')
    assert.equal(fs.readFileSync(target('c.txt'), 'utf8'), 'CCCCC')
    assertActivity(service)
  })

  test('09.6 ' + direction + ': active progress uses acknowledgements, list/activity agree and progress events are limited', async t => {
    const { service, state, put } = fixture(t)
    state.hold = true
    const bytes = Buffer.alloc(CHUNK * 8 + 3, 0x61)
    put('/dst/keep.txt', 'KEEP'); put('/src/data.bin', bytes)
    const events = []; service.subscribe(item => events.push({ at: state.now, ...item }))
    const task = direction === 'upload' ? await upload(service, [['data.bin', bytes]]) : service.enqueueDownload({ sessionId: 'S1', remotePath: '/src/data.bin' })
    for (let completed = 0; completed < 8; completed++) {
      await until(() => state.pending.length === 1, 'next payload acknowledgement')
      const live = service.get(task.id)
      assert.equal(live.state, 'running')
      assert.equal(live.transferred, CHUNK * completed)
      assert.equal(live.chunks, completed)
      assert.deepEqual(service.list().find(item => item.id === task.id), live)
      assert.equal(normalizeTransfer(live).percent, Math.round(live.progress * 100))
      assertActivity(service)
      if (completed >= 2) { assert.ok(live.bytesPerSecond > 0); assert.ok(Number.isFinite(live.etaSeconds)) }
      state.now += 100; state.pending[0].release()
    }
    await until(() => state.pending.length === 1, 'last partial chunk acknowledgement')
    const progressEvents = events.filter(item => item.state === 'running' && item.transferred > 0 && item.transferred < bytes.length)
    assert.ok(progressEvents.length >= 2)
    for (let i = 1; i < progressEvents.length; i++) assert.ok(progressEvents[i].at - progressEvents[i - 1].at >= 250)
    state.hold = false; state.now += 100; state.pending[0].release()
    const done = await settled(service, task.id)
    assert.equal(done.state, 'done'); assert.equal(done.transferred, bytes.length); assert.equal(done.chunks, 9); assert.equal(done.progress, 1)
    assert.equal(done.etaSeconds, 0); assertActivity(service)
    if (direction === 'download') assert.deepEqual(fs.readFileSync(service.downloadPath(task.id).path), bytes)
  })
}

for (const direction of ['upload', 'download']) {
  test('09.6 ' + direction + ': a failed sibling drains the current window and never admits the remaining files', async t => {
    const { service, state, put, destination, local } = fixture(t)
    service.setPerformance({ 'transfer.mode': 'conservative' })
    state.failAt = 1; state.hold = true
    const files = Array.from({ length: 12 }, (_, index) => ['file-' + String(index).padStart(2, '0') + '.txt', 'PAYLOAD'])
    put('/dst/seed.txt', 'SEED')
    for (const [name, data] of files) put('/src/' + name, data)
    const task = direction === 'upload' ? await upload(service, files) : service.enqueueDownload({ sessionId: 'S1', remotePath: '/src', destinationDir: destination, requiresPolicy: false })
    await until(() => state.pending.length > 0 || service.get(task.id).state === 'failed', 'failed sibling or in-flight peer')
    state.hold = false; for (const reply of [...state.pending]) reply.release()
    const failed = await settled(service, task.id)
    assert.equal(failed.state, 'failed'); assert.ok(failed.failedCount >= 1)
    assert.ok(state.io <= 4, 'only the already-admitted four-wide group may issue data I/O')
    const opened = state.calls.filter(call => call.method === 'open').length
    assert.ok(opened <= 4, 'no later file handles are opened after the failure')
    assert.ok(failed.transferred < failed.size)
    const target = direction === 'upload' ? local('/dst') : path.join(destination, 'src')
    assert.equal(fs.readdirSync(target).some(name => name.includes('.shelldock-')), false)
    assertActivity(service)
  })
}

test('09.6 download cancellation during an unacknowledged final chunk never publishes and retry starts fresh', async t => {
  const { service, state, put, destination } = fixture(t)
  const target = path.join(destination, 'data.bin')
  put('/src/data.bin', Buffer.alloc(CHUNK + 3, 0x6a)); fs.writeFileSync(target, 'KEEP')
  state.hold = true
  const task = service.enqueueDownload({ sessionId: 'S1', remotePath: '/src/data.bin', destinationDir: destination, conflictPolicy: 'overwrite' })
  await until(() => state.pending.length === 1, 'first download reply')
  state.now += 300; state.pending[0].release()
  await until(() => state.pending.length === 1, 'last download reply')
  assert.equal(service.get(task.id).transferred, CHUNK)
  assert.deepEqual(service.cancel(task.id), { cancelled: true })
  assert.equal(service.get(task.id).state, 'cancelled')
  assert.equal(service.get(task.id).transferred, CHUNK)
  assert.equal(fs.readFileSync(target, 'utf8'), 'KEEP'); assertActivity(service)
  state.hold = false
  await assert.rejects(service.retry(task.id), error => error.code === 'CONFLICT_CONFIRMATION_REQUIRED')
  await service.retry(task.id, { conflictPolicy: 'skip' })
  const done = await settled(service, task.id)
  assert.equal(done.state, 'done'); assert.equal(done.transferred, 0); assert.equal(done.chunks, 0)
  assert.equal(fs.readFileSync(target, 'utf8'), 'KEEP')
})

test('09.6 cancel running and queued work keeps acknowledged bytes stable; retry is isolated from the draining attempt', async t => {
  const { service, state, put, local } = fixture(t)
  service.setConcurrency(1); state.hold = true; put('/dst/first.bin', 'ORIGINAL')
  const first = await upload(service, [['first.bin', Buffer.alloc(CHUNK * 2, 0x62)]], 'overwrite')
  await until(() => state.pending.length === 1, 'held first write')
  const queued = service.enqueueUpload({ sessionId: 'S1', remoteDir: '/dst', name: 'queued.bin', data: Buffer.from('NEVER') })
  assert.equal(service.get(queued.id).state, 'queued'); assertActivity(service)
  assert.deepEqual(service.cancel(queued.id), { cancelled: true })
  assert.deepEqual(service.cancel(first.id), { cancelled: true })
  assert.equal(service.get(first.id).transferred, 0)
  let retried = false
  const retry = service.retry(first.id, { conflictPolicy: 'skip' }).then(value => { retried = true; return value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(retried, false, 'retry must await the old write and cleanup')
  assert.equal(state.io, 1)
  state.hold = false; state.pending[0].release(); await retry
  const done = await settled(service, first.id)
  assert.equal(done.state, 'done'); assert.equal(done.transferred, 0); assert.equal(done.skippedCount, 1)
  assert.equal(fs.readFileSync(local('/dst/first.bin'), 'utf8'), 'ORIGINAL')
  assert.equal(fs.existsSync(local('/dst/queued.bin')), false)
  assert.equal(fs.readdirSync(local('/dst')).some(name => name.includes('.shelldock-')), false)
  assert.equal(service.get(queued.id).state, 'cancelled'); assertActivity(service)
  assert.deepEqual(service.list().map(row => row.id), [queued.id, first.id], 'retry keeps its ID but moves to the end')
})

test('09.6 clear completed is session-scoped and keeps failed, cancelled, active and queued work plus download delivery intact', async t => {
  const { service, state, put, destination } = fixture(t)
  put('/src/saved.txt', 'SAVED'); put('/src/private.txt', 'PRIVATE'); put('/dst/seed.txt', 'SEED')
  const saved = service.enqueueDownload({ sessionId: 'S1', remotePath: '/src/saved.txt', destinationDir: destination, requiresPolicy: false })
  const privateCopy = service.enqueueDownload({ sessionId: 'S1', remotePath: '/src/private.txt' })
  await settled(service, saved.id); await settled(service, privateCopy.id)
  const other = service.enqueueUpload({ sessionId: 'S2', remoteDir: '/dst', name: 'other.txt', data: Buffer.from('OTHER') })
  await settled(service, other.id)
  const failed = service.enqueueDownload({ sessionId: 'S1', remotePath: '/missing.txt' }); await settled(service, failed.id)
  service.setConcurrency(1); state.hold = true
  const running = service.enqueueUpload({ sessionId: 'S1', remoteDir: '/dst', name: 'running.txt', data: Buffer.from('RUN') })
  await until(() => state.pending.length === 1, 'running upload')
  const queued = service.enqueueUpload({ sessionId: 'S1', remoteDir: '/dst', name: 'queued.txt', data: Buffer.from('QUEUE') })
  const cancelled = service.enqueueUpload({ sessionId: 'S1', remoteDir: '/dst', name: 'cancelled.txt', data: Buffer.from('CANCEL') }); service.cancel(cancelled.id)
  for (const args of [{}, { sessionId: '' }, { sessionId: ' ' }, { sessionId: null }]) assert.throws(() => service.clearCompleted(args), error => error.code === 'INVALID_SESSION')
  const before = service.activity(), delivered = service.downloadPath(privateCopy.id)
  assert.deepEqual(service.clearCompleted({ sessionId: 'S1' }), { cleared: 2 })
  assert.deepEqual(service.list().map(item => item.id).sort(), [other, failed, running, queued, cancelled].map(item => item.id).sort())
  assert.deepEqual(service.activity(), before); assertActivity(service)
  assert.equal(fs.readFileSync(path.join(destination, 'saved.txt'), 'utf8'), 'SAVED')
  assert.equal(fs.readFileSync(service.downloadPath(privateCopy.id).path, 'utf8'), 'PRIVATE')
  assert.equal(service.get(privateCopy.id).state, 'done', 'an already waiting consumer can still observe completion')
  assert.equal(service.downloadPath(privateCopy.id).path, delivered.path)
  assert.deepEqual(service.clearCompleted({ sessionId: 'S1' }), { cleared: 0 })
  state.hold = false; state.pending[0].release(); await settled(service, running.id); await settled(service, queued.id)
  assert.deepEqual(service.clearCompleted({ sessionId: 'S1' }), { cleared: 2 })
  assert.deepEqual(service.clearCompleted({ sessionId: 'S2' }), { cleared: 1 })
  await service.dispose()
  assert.equal(fs.existsSync(delivered.path), false, 'private delivery bytes expire at service disposal')
  assert.equal(fs.readFileSync(path.join(destination, 'saved.txt'), 'utf8'), 'SAVED', 'clearing/disposal never deletes the published local download')
})

test('09.6 clear-completed API requires POST and a session; response/list reflect only that session', async t => {
  const { service, put } = fixture(t); put('/dst/seed.txt', 'seed')
  const done = service.enqueueUpload({ sessionId: 'S1', remoteDir: '/dst', name: 'done.txt', data: Buffer.from('done') }); await settled(service, done.id)
  const invoke = async (method, body, transfers = service) => {
    let sent
    const handled = await handleRemoteApi({ route: '/transfers/clear-completed', url: new URL('http://local/transfers/clear-completed'), method, req: {}, res: {}, transfers, readJson: async () => body, send: (_res, status, data) => { sent = { status, data } } })
    return { handled, ...sent }
  }
  await assert.rejects(invoke('GET', { sessionId: 'S1' }), error => error.status === 405)
  await assert.rejects(invoke('POST', {}), error => error.status === 400 && error.code === 'INVALID_SESSION')
  await assert.rejects(invoke('POST', { sessionId: 'S1' }, null), error => error.status === 503)
  assert.deepEqual(await invoke('POST', { sessionId: 'S2' }), { handled: true, status: 200, data: { ok: true, cleared: 0 } })
  assert.deepEqual(await invoke('POST', { sessionId: 'S1' }), { handled: true, status: 200, data: { ok: true, cleared: 1 } })
  assert.deepEqual(service.list(), [])
})
