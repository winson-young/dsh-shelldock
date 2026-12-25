import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createTransferService, TRANSFER_CONCURRENCY_DEFAULT, TRANSFER_CONCURRENCY_MAX } from '../src/host/transfers.js'
import { TRANSFER_CHUNK_BYTES, normalizeManifest } from '../src/host/transfer-kernel.js'

const delay = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label = 'condition', limit = 1500) => { const deadline = Date.now() + limit; while (Date.now() < deadline) { if (check()) return; await delay(2) } throw new Error('Timed out: ' + label) }
const attrs = node => ({ mode: node.kind === 'directory' ? 0o040755 : node.kind === 'symlink' ? 0o120777 : 0o100644, size: node.bytes?.length || 0, isDirectory: () => node.kind === 'directory', isFile: () => node.kind === 'file', isSymbolicLink: () => node.kind === 'symlink' })
const gone = () => Object.assign(new Error('No such file'), { code: 2, level: 'server' })

class MemorySftp extends EventEmitter {
  constructor() { super(); this.nodes = new Map([['/', { kind: 'directory' }]]); this.handles = new Map(); this.next = 1; this.failures = new Map(); this.calls = []; this.ended = false; this.destroyed = false; this.blockOpen = false; this.blocked = []; this.partialWrites = false; this.onWrite = null }
  put(target, value) { this.nodes.set(target, { kind: 'file', bytes: Buffer.from(value) }); return this }
  dir(target) { this.ensureParents(target); this.nodes.set(target, { kind: 'directory' }); return this }
  link(target) { this.nodes.set(target, { kind: 'symlink' }); return this }
  ensureParents(target) { const parts = target.split('/').filter(Boolean); let at = ''; for (let i = 0; i < parts.length - 1; i++) { at += '/' + parts[i]; if (!this.nodes.has(at)) this.nodes.set(at, { kind: 'directory' }) } }
  value(target) { return this.nodes.get(target)?.bytes }
  fail(method, target, code) { this.failures.set(method + ' ' + target, code); return this }
  call(method, args, cb, channelState) {
    this.calls.push([method, ...args]); const target = args[0]
    const injected = this.failures.get(method + ' ' + target)
    const respond = () => {
      if (injected !== undefined) return cb(Object.assign(new Error(method + ' failed: ' + target), { code: injected }))
      if (channelState?.destroyed) return cb(Object.assign(new Error('Connection lost'), { code: 6 }))
      const node = typeof target === 'string' ? this.nodes.get(target) : null
      const missing = () => { const error = gone(); error.message += ': ' + method + ' ' + String(target); return error }
      if (method === 'lstat') return node ? cb(null, attrs(node)) : cb(missing())
      if (method === 'open') {
        const flag = args[1]
        if (flag === 'r') { if (!node || node.kind !== 'file') return cb(missing()); const h = 'r' + this.next++; this.handles.set(h, { path: target, mode: 'r' }); return cb(null, h) }
        if (node && flag.includes('x')) return cb(Object.assign(new Error('File exists'), { code: 4 }))
        this.ensureParents(target); this.nodes.set(target, { kind: 'file', bytes: Buffer.alloc(0) }); const h = 'w' + this.next++; this.handles.set(h, { path: target, mode: 'w' }); return cb(null, h)
      }
      if (method === 'write') {
        const [h, buffer, offset, length, position] = args; const handle = this.handles.get(h); if (!handle || handle.mode !== 'w') return cb(Object.assign(new Error('Bad handle'), { code: 4 }))
        const item = this.nodes.get(handle.path); const take = this.partialWrites ? Math.max(1, Math.min(length, 17321)) : length
        const needed = position + take; if (item.bytes.length < needed) { const grown = Buffer.alloc(needed); item.bytes.copy(grown); item.bytes = grown }
        buffer.copy(item.bytes, position, offset, offset + take); this.onWrite?.(handle.path, position, take)
        return cb(null, take)
      }
      if (method === 'read') {
        const [h, buffer, , length, position] = args; const handle = this.handles.get(h); const item = handle && this.nodes.get(handle.path); if (!item) return cb(missing())
        const take = Math.max(0, Math.min(length, item.bytes.length - position)); if (take) item.bytes.copy(buffer, 0, position, position + take); return cb(null, take)
      }
      if (method === 'close') { if (!this.handles.has(args[0])) return cb(Object.assign(new Error('Bad handle'), { code: 4 })); this.handles.delete(args[0]); return cb(null) }
      if (method === 'mkdir') { if (node) return cb(Object.assign(new Error('Already exists'), { code: 4 })); this.ensureParents(target); this.nodes.set(target, { kind: 'directory' }); return cb(null) }
      if (method === 'rename') {
        const dest = args[1]; if (!node) return cb(gone()); if (this.nodes.has(dest)) return cb(Object.assign(new Error('Target exists'), { code: 4 }))
        const moves = [...this.nodes.keys()].filter(key => key === target || key.startsWith(target + '/')); for (const key of moves) { const value = this.nodes.get(key); this.nodes.delete(key); this.nodes.set(dest + key.slice(target.length), value) } return cb(null)
      }
      if (method === 'unlink') { if (!node) return cb(missing()); if (node.kind === 'directory') return cb(Object.assign(new Error('Is directory'), { code: 4 })); this.nodes.delete(target); return cb(null) }
      if (method === 'readdir') { if (!node || node.kind !== 'directory') return cb(missing()); const prefix = target === '/' ? '/' : target + '/'; const names = new Set(); for (const key of this.nodes.keys()) if (key.startsWith(prefix) && key !== target) { const rest = key.slice(prefix.length); if (rest) names.add(rest.split('/')[0]) } return cb(null, [...names].map(filename => ({ filename }))) }
      cb(new Error('Unexpected SFTP method ' + method))
    }
    if (method === 'open' && target.startsWith('/blocked/') && this.blockOpen) { this.blocked.push({ respond, channelState }); return }
    queueMicrotask(respond)
  }
  channel() {
    const channel = new EventEmitter()
    const channelState = { destroyed: false }
    for (const method of ['lstat', 'open', 'write', 'read', 'close', 'mkdir', 'rename', 'unlink', 'readdir']) channel[method] = (...args) => { const cb = args.pop(); this.call(method, args, cb, channelState) }
    channel.end = () => { this.ended = true; this.emit('close') }
    channel.destroy = () => { channelState.destroyed = true; this.emit('close') }
    return channel
  }
}

function setup(t, sftp = new MemorySftp()) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-transfer-04-4-')); const connections = { sftp, getSessionClient(id) { return ['S1', 'S2'].includes(id) ? { destroyed: false, sftp: cb => queueMicrotask(() => cb(null, sftp.channel())) } : null } }
  const service = createTransferService({ connections, tempDir: temp })
  t.after(async () => { await service.dispose(); await fsp.rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }) })
  return { service, sftp, temp, connections }
}

async function stageUpload(service, files, conflictPolicy) {
  const manifest = files.map(entry => ({ path: entry.path, kind: entry.kind || 'file', ...(entry.data !== undefined ? { size: Buffer.byteLength(entry.data) } : {}) }))
  const stage = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest, conflictPolicy })
  for (const entry of files) if ((entry.kind || 'file') === 'file') await service.writeStageFile(stage.id, entry.path, Readable.from(Buffer.from(entry.data)))
  return { stage, queued: service.commitUploadStage(stage.id, { conflictPolicy }) }
}

async function settle(service, id) {
  await until(() => ['done', 'failed', 'cancelled'].includes(service.get(id).state), 'transfer ' + id + ' settles')
  return service.get(id)
}

test('04.4 kernel configuration: default concurrency 2, supports 1/2/3/4 and rejects everything else', t => {
  const { service } = setup(t); assert.equal(TRANSFER_CONCURRENCY_DEFAULT, 2); assert.equal(TRANSFER_CONCURRENCY_MAX, 4); assert.equal(service.getConcurrency(), 2)
  for (const value of [1, 2, 3, 4]) assert.equal(service.setConcurrency(value), value)
  for (const bad of [0, 5, -1, 1.5, '2', null, undefined, NaN]) assert.throws(() => service.setConcurrency(bad), error => error.status === 400 && error.code === 'INVALID_CONCURRENCY')
  assert.equal(service.getConcurrency(), 4)
})

test('04.4 streaming upload: multiple 64 KiB chunks go directly through write/read handles, never fastPut/fastGet', async t => {
  const sftp = new MemorySftp(); sftp.partialWrites = true; const payload = Buffer.alloc(260123); for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 255
  const { service } = setup(t, sftp); const { queued } = await stageUpload(service, [{ path: 'large.bin', data: payload }]); const task = await settle(service, queued[0].id)
  assert.equal(task.state, 'done'); assert.equal(task.transferred, payload.length); assert.equal(task.size, payload.length); assert.equal(task.chunks, Math.ceil(payload.length / TRANSFER_CHUNK_BYTES)); assert.equal(task.chunkBytes, 65536); assert.ok(task.items.some(item => item.path === 'large.bin' && item.status === 'done'))
  assert.ok(sftp.value('/dst/large.bin').equals(payload)); assert.ok(sftp.calls.some(call => call[0] === 'write')); assert.ok(sftp.calls.some(call => call[0] === 'open' && call[2] === 'wx')); assert.equal(sftp.calls.some(call => ['fastPut', 'fastGet'].includes(call[0])), false); assert.equal(sftp.ended, true)
})

test('04.4 streaming download: private queue copy is built in chunks and survives after transfer completes; dispose removes only private bytes', async t => {
  const sftp = new MemorySftp(); const payload = Buffer.alloc(200111); for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + i % 7) & 255; sftp.dir('/remote').put('/remote/chunk.bin', payload).put('/remote/empty.bin', '')
  const { service } = setup(t, sftp); const task = service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote/chunk.bin' }); const done = await settle(service, task.id)
  assert.equal(done.state, 'done'); assert.equal(done.transferred, payload.length); assert.equal(done.chunks, 4); assert.ok(sftp.calls.some(call => call[0] === 'read')); assert.equal(sftp.calls.some(call => ['fastPut', 'fastGet'].includes(call[0])), false)
  const dl = service.downloadPath(task.id); assert.ok(fs.readFileSync(dl.path).equals(payload)); const folder = path.dirname(dl.path); assert.ok(folder.toLowerCase().startsWith(os.tmpdir().toLowerCase()), 'private bytes live under the service temp directory')
  const empty = await settle(service, service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote/empty.bin' }).id); assert.equal(empty.state, 'done'); assert.equal(empty.chunks, 0); assert.equal(empty.transferred, 0); assert.equal(fs.readFileSync(service.downloadPath(empty.id).path).length, 0)
  await service.dispose(); assert.equal(fs.existsSync(folder), false); assert.ok(fs.existsSync(path.join(os.tmpdir()))); assert.throws(() => service.downloadPath(task.id), error => error.status === 404)
})

test('04.4 upload conflict gate: preview only lists live targets; no policy fails before any write and leaves target bytes intact', async t => {
  const sftp = new MemorySftp().dir('/dst').put('/dst/existing.txt', 'OLD').dir('/dst/folder').put('/dst/folder/keep.txt', 'KEEP')
  const { service } = setup(t, sftp); const manifest = [{ path: 'existing.txt', kind: 'file', size: 3 }, { path: 'folder', kind: 'directory' }, { path: 'folder/new.txt', kind: 'file', size: 3 }, { path: 'fresh.txt', kind: 'file', size: 3 }]
  const preview = await service.previewConflicts({ sessionId: 'S1', direction: 'upload', remoteDir: '/dst', manifest }); assert.equal(preview.hasConflicts, true); assert.deepEqual(preview.conflicts.map(c => [c.path, c.action, c.sourceLabel, c.targetLabel]), [['folder', 'merge', '文件夹', '文件夹'], ['existing.txt', 'replace', '文件', '文件']]); assert.equal(sftp.calls.some(call => ['open', 'mkdir', 'write', 'rename', 'unlink'].includes(call[0])), false)
  const stage = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest }); for (const entry of manifest) if (entry.kind === 'file') await service.writeStageFile(stage.id, entry.path, Readable.from(Buffer.from(entry.path === 'existing.txt' ? 'NEW' : 'ADD'))); const before = sftp.calls.length; const submitted = service.commitUploadStage(stage.id); const failed = await settle(service, submitted[0].id)
  assert.equal(failed.state, 'failed'); assert.equal(failed.error.code, 'CONFLICT_CONFIRMATION_REQUIRED'); assert.equal(failed.error.details.conflicts.length, 2); assert.equal(sftp.calls.slice(before).some(call => ['open', 'mkdir', 'write', 'rename', 'unlink'].includes(call[0])), false); assert.equal(sftp.value('/dst/existing.txt').toString(), 'OLD'); assert.equal(sftp.nodes.has('/dst/fresh.txt'), false)
  const aborted = service.abortUploadStage(service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest }).id); assert.equal(aborted.aborted, true)
})

test('04.4 upload overwrite: merges folders, replaces same-kind files, preserves target-only entries and creates empty folders', async t => {
  const sftp = new MemorySftp().dir('/dst').dir('/dst/root').put('/dst/root/target-only.txt', 'TARGET-ONLY').dir('/dst/root/target-empty').put('/dst/root/same.txt', 'OLD').dir('/dst/root/nested').put('/dst/root/nested/same2.txt', 'OLD2').put('/dst/root/nested/target2.txt', 'KEEP2')
  const { service } = setup(t, sftp); const files = [{ path: 'root', kind: 'directory' }, { path: 'root/same.txt', data: 'NEW' }, { path: 'root/source-only.txt', data: 'SOURCE-ONLY' }, { path: 'root/empty', kind: 'directory' }, { path: 'root/nested', kind: 'directory' }, { path: 'root/nested/same2.txt', data: 'NEW2' }, { path: 'root/nested/source2.txt', data: 'SOURCE2' }, { path: 'root/nested/empty2', kind: 'directory' }]
  const preview = await service.previewConflicts({ sessionId: 'S1', direction: 'upload', remoteDir: '/dst', manifest: normalizeManifest(files.map(f => ({ path: f.path, kind: f.kind || 'file', size: f.data ? Buffer.byteLength(f.data) : 0 }))) }); assert.deepEqual(preview.conflicts.map(c => [c.path, c.action]), [['root', 'merge'], ['root/nested', 'merge'], ['root/same.txt', 'replace'], ['root/nested/same2.txt', 'replace']])
  const { queued } = await stageUpload(service, files, 'overwrite'); const done = await settle(service, queued[0].id)
  assert.equal(done.state, 'done'); assert.equal(done.size, Buffer.byteLength('NEWSOURCE-ONLYNEW2SOURCE2')); assert.equal(done.skippedCount, 0); assert.equal(done.conflictPolicy, 'overwrite')
  assert.equal(sftp.value('/dst/root/same.txt').toString(), 'NEW'); assert.equal(sftp.value('/dst/root/source-only.txt').toString(), 'SOURCE-ONLY'); assert.equal(sftp.value('/dst/root/target-only.txt').toString(), 'TARGET-ONLY'); assert.equal(sftp.nodes.get('/dst/root/empty').kind, 'directory'); assert.equal(sftp.nodes.get('/dst/root/target-empty').kind, 'directory'); assert.equal(sftp.value('/dst/root/nested/same2.txt').toString(), 'NEW2'); assert.equal(sftp.value('/dst/root/nested/source2.txt').toString(), 'SOURCE2'); assert.equal(sftp.value('/dst/root/nested/target2.txt').toString(), 'KEEP2'); assert.equal(sftp.nodes.get('/dst/root/nested/empty2').kind, 'directory'); assert.equal([...sftp.nodes.keys()].some(key => key.includes('.shelldock-')), false)
})

test('04.4 upload skip: merges folders but preserves every same-name file/link and excludes skipped bytes; non-conflicts and empty folders still transfer', async t => {
  const sftp = new MemorySftp().dir('/dst').dir('/dst/root').put('/dst/root/same.txt', 'ORIGINAL').link('/dst/root/link').put('/dst/root/target-only.txt', 'KEEP').dir('/dst/root/nested').put('/dst/root/nested/same2.txt', 'ORIGINAL2')
  const { service } = setup(t, sftp); const files = [{ path: 'root', kind: 'directory' }, { path: 'root/same.txt', data: 'MUST-NOT-WRITE' }, { path: 'root/link', data: 'source-link-bytes' }, { path: 'root/fresh.txt', data: 'FRESH' }, { path: 'root/empty', kind: 'directory' }, { path: 'root/nested', kind: 'directory' }, { path: 'root/nested/same2.txt', data: 'NO2' }, { path: 'root/nested/fresh2.txt', data: 'FRESH2' }]
  const { queued } = await stageUpload(service, files, 'skip'); const done = await settle(service, queued[0].id)
  assert.equal(done.state, 'failed'); assert.equal(done.error.code, 'TRANSFER_TYPE_MISMATCH'); assert.deepEqual(done.failedItems.map(item => item.path), ['root/link'], 'the source file over a target link is an explicit type mismatch, never overwritten')
  assert.deepEqual(done.skippedPaths.sort(), ['root/nested/same2.txt', 'root/same.txt']); assert.equal(done.skippedCount, 2); assert.equal(done.size, Buffer.byteLength('FRESHFRESH2')); assert.equal(done.transferred, done.size)
  assert.equal(sftp.value('/dst/root/same.txt').toString(), 'ORIGINAL'); assert.equal(sftp.nodes.get('/dst/root/link').kind, 'symlink'); assert.equal(sftp.value('/dst/root/target-only.txt').toString(), 'KEEP'); assert.equal(sftp.value('/dst/root/fresh.txt').toString(), 'FRESH'); assert.equal(sftp.nodes.get('/dst/root/empty').kind, 'directory'); assert.equal(sftp.value('/dst/root/nested/same2.txt').toString(), 'ORIGINAL2'); assert.equal(sftp.value('/dst/root/nested/fresh2.txt').toString(), 'FRESH2')
  const writes = sftp.calls.filter(call => call[0] === 'open' && call[2] === 'wx').map(call => call[1]); assert.equal(writes.length, 2); assert.equal(writes.some(key => key.includes('same') || key.includes('link')), false)
})

test('04.4 upload skip: a file/folder kind mismatch fails explicitly, preserves the target and still transfers unrelated items', async t => {
  const sftp = new MemorySftp().dir('/dst').put('/dst/kindfile', 'TARGET-FILE').dir('/dst/kinddir').put('/dst/kinddir/own.txt', 'OWN')
  const { service } = setup(t, sftp); const files = [{ path: 'kindfile', kind: 'directory' }, { path: 'kindfile/child.txt', data: 'NO-WRITE' }, { path: 'kinddir', data: 'WOULD-REPLACE-DIR' }, { path: 'ok.txt', data: 'OK' }]
  const { queued } = await stageUpload(service, files, 'skip'); const done = await settle(service, queued[0].id)
  assert.equal(done.state, 'failed'); assert.equal(done.error.code, 'TRANSFER_TYPE_MISMATCH'); assert.deepEqual(done.failedItems.map(item => item.path).sort(), ['kinddir', 'kindfile']); assert.ok(done.failedItems.every(item => /不匹配|未替换/.test(item.message)))
  assert.equal(sftp.value('/dst/kindfile').toString(), 'TARGET-FILE'); assert.equal(sftp.nodes.has('/dst/kindfile/child.txt'), false); assert.equal(sftp.nodes.get('/dst/kinddir').kind, 'directory'); assert.equal(sftp.value('/dst/kinddir/own.txt').toString(), 'OWN'); assert.equal(sftp.value('/dst/ok.txt').toString(), 'OK')
})

test('04.4 upload cancel stops before another chunk and preserves the existing target; no partial bytes appear under its final name', async t => {
  const sftp = new MemorySftp().dir('/dst').put('/dst/big.bin', 'ORIGINAL'); const payload = Buffer.alloc(TRANSFER_CHUNK_BYTES * 4 + 11, 0x5a)
  const { service } = setup(t, sftp); const { queued } = await stageUpload(service, [{ path: 'big.bin', data: payload }, { path: 'later.txt', data: 'LATER' }], 'overwrite'); let cancelled = false
  const off = service.subscribe(item => { if (item.id === queued[0].id && item.state === 'running' && item.chunks >= 1 && !cancelled) { cancelled = true; service.cancel(item.id) } })
  const done = await settle(service, queued[0].id); off(); assert.equal(done.state, 'cancelled'); assert.ok(done.chunks >= 1 && done.chunks < 5); assert.equal(sftp.value('/dst/big.bin').toString(), 'ORIGINAL'); assert.equal(sftp.value('/dst/later.txt'), undefined); await until(() => sftp.ended && ![...sftp.nodes.keys()].some(key => key.includes('.shelldock-')), 'the cancelled runner unlinks its private temp and releases the channel'); assert.equal([...sftp.nodes.keys()].some(key => key.includes('.shelldock-')), false, 'the private remote temp part is unlinked before the cancelled runner releases its channel'); assert.equal(sftp.ended, true)
})

test('04.5 cancel during the only in-flight chunk of an overwrite never publishes or replaces the target', async t => {
  const sftp = new MemorySftp().dir('/dst').put('/dst/small.bin', 'ORIGINAL'); const { service } = setup(t, sftp); const originalCall = sftp.call.bind(sftp); let held = false; let finishWrite = null
  sftp.call = (method, args, cb, channelState) => {
    if (method === 'write' && !held && typeof args[0] === 'string' && args[0].startsWith('w')) {
      held = true; originalCall(method, args, (error, count) => { finishWrite = () => cb(error, count) }, channelState); return
    }
    return originalCall(method, args, cb, channelState)
  }
  const { queued } = await stageUpload(service, [{ path: 'small.bin', data: 'REPLACEMENT-STILL-ONE-CHUNK' }], 'overwrite'); const id = queued[0].id
  await until(() => typeof finishWrite === 'function', 'the only chunk write is applied to the hidden temp but its SFTP response is still in flight')
  assert.equal(service.get(id).state, 'running'); assert.equal(service.get(id).chunks, 0); assert.ok([...sftp.nodes.keys()].some(key => key.includes('.shelldock-')), 'before cancel, bytes exist only in the hidden temp')
  assert.deepEqual(service.cancel(id), { cancelled: true }); assert.equal(service.get(id).state, 'cancelled'); finishWrite()
  const done = await settle(service, id); assert.equal(done.state, 'cancelled'); assert.equal(done.transferred, 0); assert.equal(done.chunks, 0); assert.equal(sftp.value('/dst/small.bin').toString(), 'ORIGINAL', 'no overwrite publication after cancellation')
  await until(() => sftp.ended && ![...sftp.nodes.keys()].some(key => key.includes('.shelldock-')), 'the cancelled runner unlinks its hidden temp and closes the channel after the in-flight WRITE completes')
  assert.equal([...sftp.nodes.keys()].some(key => key.includes('.shelldock-')), false, 'the hidden temp is unlinked when the in-flight WRITE completes')
})
test('04.4 retry rechecks live targets: stale overwrite is not reused after a failure; skip then preserves the newly changed target', async t => {
  const sftp = new MemorySftp().dir('/dst').put('/dst/a.txt', 'ORIGINAL').fail('open', '/.never', 2)
  // Fail only the first remote temp-channel write, not the target lstat.
  let firstWrite = true; const originalCall = sftp.call.bind(sftp); sftp.call = (method, args, cb) => { if (method === 'write' && firstWrite) { firstWrite = false; sftp.calls.push([method, ...args]); return queueMicrotask(() => cb(Object.assign(new Error('disk temporarily unavailable'), { code: 'EIO' }))) } originalCall(method, args, cb) }
  const { service } = setup(t, sftp); const files = [{ path: 'a.txt', data: 'FIRST-ATTEMPT' }]; const { queued } = await stageUpload(service, files, 'overwrite'); const first = await settle(service, queued[0].id)
  assert.equal(first.state, 'failed'); assert.equal(first.error.code, 'EIO'); assert.equal(sftp.value('/dst/a.txt').toString(), 'ORIGINAL')
  sftp.nodes.set('/dst/a.txt', { kind: 'file', bytes: Buffer.from('CHANGED-ELSEWHERE') }); const before = sftp.calls.length
  await assert.rejects(service.retry(first.id), error => error.status === 409 && error.code === 'CONFLICT_CONFIRMATION_REQUIRED' && error.details.conflicts.some(item => item.path === 'a.txt')); assert.equal(sftp.calls.slice(before).some(call => ['open', 'write', 'rename', 'unlink'].includes(call[0])), false); assert.equal(sftp.value('/dst/a.txt').toString(), 'CHANGED-ELSEWHERE'); assert.equal(service.get(first.id).state, 'failed')
  const retried = await service.retry(first.id, { conflictPolicy: 'skip' }); assert.ok(['queued', 'running'].includes(retried.state)); const done = await settle(service, first.id)
  assert.equal(done.state, 'done'); assert.equal(done.conflictPolicy, 'skip'); assert.deepEqual(done.skippedPaths, ['a.txt']); assert.equal(done.size, 0); assert.equal(sftp.value('/dst/a.txt').toString(), 'CHANGED-ELSEWHERE'); assert.equal(sftp.nodes.has('/dst/b.txt'), false)
  await assert.rejects(service.retry(first.id), error => error.status === 409 && error.code === 'TRANSFER_NOT_RETRYABLE')
})

test('04.4 download preview and overwrite: reports targeted local conflicts before writing, merges folders, replaces only same-kind files and preserves target-only content', async t => {
  const sftp = new MemorySftp().dir('/remote').dir('/remote/root').put('/remote/root/same.txt', 'REMOTE-NEW').put('/remote/root/remote-only.txt', 'REMOTE-ONLY').dir('/remote/root/empty').dir('/remote/root/nested').put('/remote/root/nested/same2.txt', 'REMOTE2').put('/remote/root/nested/fresh2.txt', 'FRESH2')
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-dl-overwrite-')); t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })); const root = path.join(base, 'root'); fs.mkdirSync(path.join(root, 'target-empty'), { recursive: true }); fs.mkdirSync(path.join(root, 'nested'), { recursive: true }); fs.writeFileSync(path.join(root, 'same.txt'), 'LOCAL-OLD'); fs.writeFileSync(path.join(root, 'target-only.txt'), 'LOCAL-ONLY'); fs.writeFileSync(path.join(root, 'nested', 'same2.txt'), 'LOCAL2'); fs.writeFileSync(path.join(root, 'nested', 'target2.txt'), 'KEEP2')
  const { service } = setup(t, sftp); const preview = await service.previewConflicts({ sessionId: 'S1', direction: 'download', remotePath: '/remote/root', destinationDir: base }); assert.deepEqual(preview.conflicts.map(item => [item.path, item.action]), [['root', 'merge'], ['root/nested', 'merge'], ['root/same.txt', 'replace'], ['root/nested/same2.txt', 'replace']]); assert.equal(fs.readFileSync(path.join(root, 'same.txt'), 'utf8'), 'LOCAL-OLD'); assert.equal(fs.existsSync(path.join(root, 'remote-only.txt')), false)
  assert.throws(() => service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote/root', destinationDir: base }), error => error.status === 409 && error.code === 'CONFLICT_CHECK_REQUIRED'); const task = service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote/root', destinationDir: base, conflictPolicy: 'overwrite' }); const done = await settle(service, task.id)
  assert.equal(done.state, 'done'); assert.equal(done.conflictPolicy, 'overwrite'); assert.equal(done.destinationDir, base); assert.equal(done.transferred, Buffer.byteLength('REMOTE-NEWREMOTE-ONLYREMOTE2FRESH2')); assert.equal(fs.readFileSync(path.join(root, 'same.txt'), 'utf8'), 'REMOTE-NEW'); assert.equal(fs.readFileSync(path.join(root, 'remote-only.txt'), 'utf8'), 'REMOTE-ONLY'); assert.equal(fs.readFileSync(path.join(root, 'target-only.txt'), 'utf8'), 'LOCAL-ONLY'); assert.equal(fs.readFileSync(path.join(root, 'nested', 'same2.txt'), 'utf8'), 'REMOTE2'); assert.equal(fs.readFileSync(path.join(root, 'nested', 'fresh2.txt'), 'utf8'), 'FRESH2'); assert.equal(fs.readFileSync(path.join(root, 'nested', 'target2.txt'), 'utf8'), 'KEEP2'); assert.equal(fs.statSync(path.join(root, 'empty')).isDirectory(), true); assert.equal(fs.statSync(path.join(root, 'target-empty')).isDirectory(), true); assert.equal(fs.readdirSync(root).some(name => name.includes('.shelldock-')), false)
})

test('04.4 download skip and type mismatch: skipped file bytes excluded, folder merges; file-over-folder and folder-over-file fail without replacing local targets or links', async t => {
  const sftp = new MemorySftp().dir('/remote').put('/remote/same.txt', 'REMOTE'); put: { sftp.put('/remote/remote-only.txt', 'NEW') }; sftp.put('/remote/link', 'WANTS-TO-REPLACE-LINK').put('/remote/kindfile', 'REMOTE-FILE').dir('/remote/kinddir').put('/remote/kinddir/child.txt', 'CHILD').put('/remote/ok.txt', 'OK')
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-dl-skip-')); t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })); const root = path.join(base, 'remote'); fs.mkdirSync(root); fs.mkdirSync(path.join(base, 'link-target')); fs.writeFileSync(path.join(base, 'link-target', 'inside.txt'), 'INSIDE'); fs.writeFileSync(path.join(root, 'same.txt'), 'LOCAL'); fs.symlinkSync(path.join(base, 'link-target'), path.join(root, 'link'), 'junction'); fs.mkdirSync(path.join(root, 'kindfile')); fs.writeFileSync(path.join(root, 'kindfile', 'own.txt'), 'OWN'); fs.writeFileSync(path.join(root, 'kinddir'), 'LOCAL-FILE')
  const { service } = setup(t, sftp); const task = service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote', destinationDir: base, conflictPolicy: 'skip' }); const done = await settle(service, task.id)
  assert.equal(done.state, 'failed'); assert.equal(done.error.code, 'TRANSFER_TYPE_MISMATCH'); assert.deepEqual(done.failedItems.map(item => item.path).sort(), ['remote/kinddir', 'remote/kindfile', 'remote/link']); assert.deepEqual(done.skippedPaths, ['remote/same.txt']); assert.equal(done.size, Buffer.byteLength('NEWOK')); assert.equal(done.transferred, done.size)
  assert.equal(fs.readFileSync(path.join(root, 'same.txt'), 'utf8'), 'LOCAL'); assert.equal(fs.lstatSync(path.join(root, 'link')).isSymbolicLink(), true); assert.equal(fs.readFileSync(path.join(base, 'link-target', 'inside.txt'), 'utf8'), 'INSIDE'); assert.equal(fs.readFileSync(path.join(root, 'remote-only.txt'), 'utf8'), 'NEW'); assert.equal(fs.statSync(path.join(root, 'kindfile')).isDirectory(), true); assert.equal(fs.readFileSync(path.join(root, 'kinddir'), 'utf8'), 'LOCAL-FILE'); assert.equal(fs.readFileSync(path.join(root, 'kindfile', 'own.txt'), 'utf8'), 'OWN'); assert.equal(fs.readFileSync(path.join(root, 'ok.txt'), 'utf8'), 'OK')
})

test('04.4 download rejects remote links/special items before writing and does not follow them', async t => {
  const sftp = new MemorySftp().dir('/remote').dir('/remote/root').link('/remote/root/link').put('/remote/root/normal.txt', 'N').dir('/secret').put('/secret/outside.txt', 'OUTSIDE'); const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-dl-link-')); t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }))
  const { service } = setup(t, sftp); await assert.rejects(service.previewConflicts({ sessionId: 'S1', direction: 'download', remotePath: '/remote/root', destinationDir: base }), error => error.status === 422 && error.code === 'TRANSFER_UNSUPPORTED_TYPE'); assert.deepEqual(fs.readdirSync(base), []); const task = service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote/root', destinationDir: base, conflictPolicy: 'skip' }); const done = await settle(service, task.id); assert.equal(done.state, 'failed'); assert.equal(done.error.code, 'TRANSFER_UNSUPPORTED_TYPE'); assert.deepEqual(fs.readdirSync(base), []); assert.equal(sftp.calls.some(call => call[0] === 'open'), false)
})

test('04.4 download retry must recheck a changed local target, and an explicit skip decision preserves it', async t => {
  const sftp = new MemorySftp().dir('/remote').put('/remote/a.txt', 'REMOTE-A').put('/remote/b.txt', 'REMOTE-B'); const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-dl-retry-')); t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })); const localRoot = path.join(base, 'remote'); fs.mkdirSync(localRoot); fs.writeFileSync(path.join(localRoot, 'a.txt'), 'LOCAL-ORIGINAL')
  const { service } = setup(t, sftp); const task = service.enqueueDownload({ sessionId: 'S1', remotePath: '/remote', destinationDir: base, conflictPolicy: 'overwrite' }); let failedOnce = false
  // Corrupt the first streamed read of a.txt so the first attempt fails before publish.
  const call0 = sftp.call.bind(sftp); sftp.call = (method, args, cb) => { if (method === 'read' && !failedOnce) { const item = sftp.nodes.get(sftp.handles.get(args[0])?.path); if (item && item.bytes.toString() === 'REMOTE-A') { failedOnce = true; sftp.calls.push([method, ...args]); return queueMicrotask(() => cb(Object.assign(new Error('connection interrupted'), { code: 7 }))) } } call0(method, args, cb) }
  const first = await settle(service, task.id); assert.equal(first.state, 'failed'); assert.equal(first.error.code, 'SFTP_CONNECTION_LOST'); assert.equal(fs.readFileSync(path.join(localRoot, 'a.txt'), 'utf8'), 'LOCAL-ORIGINAL')
  fs.writeFileSync(path.join(localRoot, 'a.txt'), 'LOCAL-CHANGED'); const before = sftp.calls.length; let staleError; try { await service.retry(first.id) } catch (error) { staleError = error } assert.equal(staleError.status, 409); assert.equal(staleError.code, 'CONFLICT_CONFIRMATION_REQUIRED'); assert.deepEqual(staleError.details.conflicts.map(item => item.path), ['remote', 'remote/a.txt', 'remote/b.txt']); assert.equal(sftp.calls.slice(before).some(call => ['open', 'read'].includes(call[0])), false); assert.equal(fs.readFileSync(path.join(localRoot, 'a.txt'), 'utf8'), 'LOCAL-CHANGED')
  await service.retry(first.id, { conflictPolicy: 'skip' }); const done = await settle(service, first.id); assert.equal(done.state, 'done'); assert.deepEqual(done.skippedPaths, ['remote/a.txt', 'remote/b.txt']); assert.equal(fs.readFileSync(path.join(localRoot, 'a.txt'), 'utf8'), 'LOCAL-CHANGED'); assert.equal(fs.readFileSync(path.join(localRoot, 'b.txt'), 'utf8'), 'REMOTE-B')
})

test('04.4 queue: default starts exactly 2, raising to 4 fills slots immediately, lowering never interrupts running work and cancelled sessions free slots for unrelated work', async t => {
  const sftp = new MemorySftp().dir('/dst'); sftp.dir('/blocked'); sftp.dir('/other'); sftp.blockOpen = true
  const { service } = setup(t, sftp); const create = (sessionId, name) => service.enqueueUpload({ sessionId, name, data: Buffer.from('payload-' + name), remoteDir: '/blocked' })
  const tasks = [0, 1, 2].map(i => create('S1', 'a' + i)); await until(() => tasks.filter(task => service.get(task.id).state === 'running').length === 2); assert.equal(tasks.filter(task => service.get(task.id).state === 'queued').length, 1)
  const other = create('S2', 'other.txt'); assert.equal(service.get(other.id).state, 'queued'); tasks.push(create('S1', 'a3'), create('S1', 'a4'))
  service.setConcurrency(4); await until(() => service.get(other.id).state === 'running'); assert.equal(tasks.filter(task => service.get(task.id).state === 'running').length + 1, 4); assert.equal(tasks.filter(task => service.get(task.id).state === 'running').length, 3)
  service.setConcurrency(1); assert.equal(tasks.filter(task => service.get(task.id).state === 'running').length, 3); assert.equal(service.get(other.id).state, 'running')
  const beforeCancel = sftp.calls.length; assert.deepEqual(service.cancelSession('S1', 'disconnect'), { cancelled: 5 }); assert.ok(tasks.every(task => service.get(task.id).state === 'cancelled')); assert.equal(sftp.calls.length, beforeCancel, 'queued never opened channels and running cancellation sends no new operation')
  assert.deepEqual(service.cancelSession('S1'), { cancelled: 0 }); assert.equal(service.get(other.id).state, 'running')
  sftp.blockOpen = false; const blocked = sftp.blocked.splice(0); for (const item of blocked) item.respond()
  const done = await settle(service, other.id); assert.equal(done.state, 'done'); assert.equal(sftp.value('/blocked/other.txt').toString(), 'payload-other.txt')
})

test('04.4 staging API guards manifest paths, byte counts, duplicates and incomplete commit; abort deletes only private staged data', async t => {
  const { service, sftp } = setup(t); const manifest = [{ path: 'folder', kind: 'directory' }, { path: 'folder/a.bin', kind: 'file', size: 5 }, { path: 'empty', kind: 'directory' }]
  const stage = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest }); assert.equal(stage.fileCount, 1); assert.equal(stage.bytes, 5); assert.throws(() => service.commitUploadStage(stage.id), error => error.code === 'STAGE_INCOMPLETE')
  await assert.rejects(service.writeStageFile(stage.id, '../outside', Readable.from('123')), error => error.code === 'INVALID_MANIFEST_PATH'); await assert.rejects(service.writeStageFile(stage.id, 'not-in-manifest', Readable.from('123')), error => error.code === 'INVALID_STAGE_PATH')
  await assert.rejects(service.writeStageFile(stage.id, 'folder/a.bin', Readable.from('123456')), error => error.status === 400 && error.code === 'STAGE_SIZE_MISMATCH'); await assert.rejects(service.writeStageFile(stage.id, 'folder/a.bin', Readable.from('123')), error => error.code === 'STAGE_SIZE_MISMATCH')
  const staged = await service.writeStageFile(stage.id, 'folder/a.bin', Readable.from(Buffer.from('12345'))); assert.deepEqual(staged.stage.uploaded, ['folder/a.bin']); assert.equal(staged.stage.complete, false); await assert.rejects(service.writeStageFile(stage.id, 'folder/a.bin', Readable.from('12345')), error => error.code === 'STAGE_DUPLICATE_FILE')
  const other = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest }); assert.equal(service.abortUploadStage(other.id).aborted, true); assert.throws(() => service.getUploadStage(other.id), error => error.code === 'UPLOAD_STAGE_NOT_FOUND'); assert.equal(sftp.calls.length, 0)
  await assert.rejects(service.previewConflicts({ sessionId: 'missing', direction: 'upload', remoteDir: '/dst', manifest }), error => error.status === 409 && error.code === 'NOT_CONNECTED'); await assert.rejects(service.previewConflicts({ sessionId: 'S1', direction: 'upload', remoteDir: '/dst', manifest: [{ path: '../escape', kind: 'file', size: 1 }] }), error => error.status === 400 && error.code === 'INVALID_MANIFEST_PATH')
})

test('04.4 public snapshots and listener payloads are defensive copies; terminated transfers ignore later cancellation', async t => {
  const { service } = setup(t); const events = []; service.subscribe(item => events.push(item)); const queued = service.enqueueUpload({ sessionId: 'S1', name: 'a.txt', data: Buffer.from('abc'), remoteDir: '/dst' }); const done = await settle(service, queued.id); assert.equal(done.state, 'done'); done.skippedPaths.push('tamper'); done.failedItems.push({ path: 'tamper' }); assert.deepEqual(service.get(done.id).skippedPaths, []); assert.equal(service.get(done.id).failedItems.length, 0); assert.deepEqual(service.cancel(done.id), { cancelled: false }); assert.ok(events.some(item => item.state === 'done')); const bad = service.subscribe(() => { throw new Error('bad listener') }); await new Promise(resolve => queueMicrotask(resolve)); bad(); assert.equal(service.get(done.id).state, 'done')
})

test('04.5 upload live item receipts survive cancellation, count only published work and remain defensive snapshots', async t => {
  const sftp = new MemorySftp().dir('/dst'); const { service } = setup(t, sftp); const manifest = [{ path: 'folder', kind: 'directory' }, { path: 'folder/first.txt', kind: 'file', size: 8 }, { path: 'folder/second.bin', kind: 'file', size: 200000 }]
  const stage = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest }); await service.writeStageFile(stage.id, 'folder/first.txt', Readable.from(Buffer.from('12345678'))); await service.writeStageFile(stage.id, 'folder/second.bin', Readable.from(Buffer.alloc(200000, 0x5a)))
  const queued = service.commitUploadStage(stage.id)[0]; assert.ok(queued.id); let cancelResult = null; const itemEvents = []
  const off = service.subscribe(item => { if (item.id !== queued.id) return; itemEvents.push(item); if (item.state === 'running' && !cancelResult && item.items.some(entry => entry.path === 'folder/first.txt' && entry.status === 'done')) cancelResult = service.cancel(item.id) })
  const done = await settle(service, queued.id); off(); assert.deepEqual(cancelResult, { cancelled: true }); assert.equal(done.state, 'cancelled'); assert.equal(done.transferred, 8); assert.equal(done.size, 200008, 'planned bytes remain visible while only published bytes are counted as transferred')
  assert.deepEqual(done.items.map(item => [item.path, item.kind, item.status]), [['folder', 'directory', 'created'], ['folder/first.txt', 'file', 'done']]); assert.equal(sftp.value('/dst/folder/first.txt').toString(), '12345678'); assert.equal(sftp.nodes.has('/dst/folder/second.bin'), false)
  assert.ok(itemEvents.some(item => item.state === 'running' && item.items.length === 1 && item.transferred === 0)); assert.ok(itemEvents.some(item => item.state === 'cancelled' && item.items.length === 2)); done.items.push({ path: 'tamper' }); assert.equal(service.get(done.id).items.length, 2)
})

test('04.5 upload directory receipts distinguish newly created folders from merged existing folders', async t => {
  const sftp = new MemorySftp().dir('/dst').dir('/dst/parent').dir('/dst/parent/existing'); const { service } = setup(t, sftp); const manifest = [{ path: 'parent', kind: 'directory' }, { path: 'parent/existing', kind: 'directory' }, { path: 'parent/new-empty', kind: 'directory' }, { path: 'parent/existing/a.txt', kind: 'file', size: 1 }]
  const stage = service.createUploadStage({ sessionId: 'S1', remoteDir: '/dst', manifest }); await service.writeStageFile(stage.id, 'parent/existing/a.txt', Readable.from('A')); const queued = service.commitUploadStage(stage.id, { conflictPolicy: 'overwrite' })[0]; const done = await settle(service, queued.id)
  assert.equal(done.state, 'done', JSON.stringify(done.error || done)); assert.deepEqual(done.items.map(item => [item.path, item.kind, item.status]), [['parent', 'directory', 'merged'], ['parent/existing', 'directory', 'merged'], ['parent/new-empty', 'directory', 'created'], ['parent/existing/a.txt', 'file', 'done']]); assert.equal(sftp.value('/dst/parent/existing/a.txt').toString(), 'A')
})
