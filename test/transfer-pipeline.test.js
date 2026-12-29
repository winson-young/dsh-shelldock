import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { uploadManifest, downloadManifest, TRANSFER_CHUNK_BYTES as chunk } from '../src/host/transfer-kernel.js'
import { createTransferWindow, MAX_TRANSFER_BUFFERS } from '../src/host/transfer-window.js'

const file = (name, size) => ({ path: name, kind: 'file', size })
const noop = () => {}
const hooks = { checkpoint: noop, onBytes: noop }

// Back the callback API with real files. Hold the first wave until all expected
// requests are in flight, then complete them in reverse order (no timing guesses).
function fixture(t, firstWave, maxBytes = chunk) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-flow-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const local = path.join(root, 'local'), remote = path.join(root, 'remote')
  fs.mkdirSync(local); fs.mkdirSync(remote)
  const held = [], calls = [], events = [], buffers = new Set()
  let active = 0, peak = 0
  function issue(fd, buf, off, length, pos, done, io) {
    calls.push(pos)
    buffers.add(buf.buffer)
    peak = Math.max(peak, ++active)
    function finish(error) {
      const bytes = error ? 0 : io(fd, buf, off, Math.min(maxBytes, length), pos)
      active--
      events.push(pos)
      done(error, bytes)
    }
    if (calls.length <= firstWave) {
      held.push(finish)
      if (held.length === firstWave) sftp.release(held.reverse())
    } else setImmediate(finish)
  }
  const sftp = {
    release(callbacks) { for (const cb of callbacks) cb() },
    get peak() { return peak },
    calls, events, buffers,
    lstat(name, cb) { fs.lstat(name, cb) },
    mkdir(name, attrs, cb) { fs.mkdir(name, attrs, cb) },
    open(name, flags, attrs, cb) { fs.open(name, flags, cb || attrs) },
    read(...args) { issue(...args, fs.readSync) },
    write(...args) { issue(...args, fs.writeSync) },
    close(fd, cb) { events.push('close'); fs.close(fd, cb) },
    rename(a, b, cb) { events.push('publish'); fs.rename(a, b, cb) },
    unlink(name, cb) { events.push('unlink'); fs.unlink(name, cb) },
  }
  const upload = (manifest, options = {}) => uploadManifest({ sftp, stageRoot: local, remoteDir: remote, manifest, hooks, ...options })
  const download = (manifest, options = {}) => downloadManifest({ sftp, remotePath: path.join(remote, manifest[0].path), workRoot: path.join(root, 'parts'), destinationDir: local, manifest, hooks, ...options })
  return { local, remote, root, sftp, upload, download }
}

for (const direction of ['upload', 'download']) {
  test('07.4.1 ' + direction + ': reverse replies and short I/O preserve exact positions, quota and logical progress', async t => {
    const f = fixture(t, 4, 12347)
    const [src, dst] = direction === 'upload' ? [f.local, f.remote] : [f.remote, f.local]
    const bytes = randomBytes(11 * chunk + 37)
    fs.writeFileSync(path.join(src, 'data'), bytes)
    const progress = [], budget = [], windows = []
    const outcome = await f[direction]([file('data', bytes.length)], { hooks: {
      ...hooks, performance: { mode: 'custom', [direction]: 4 },
      onBytes(n) { progress.push(n) }, onWindow(n) { windows.push(n) },
      async throttle(n, signal) { assert.equal(signal.aborted, false); budget.push(n) },
    } })
    assert.deepEqual(outcome.failedItems, [])
    assert.equal(f.sftp.peak, 4)
    assert.deepEqual(windows, [4])
    assert.deepEqual(f.sftp.events.slice(0, 4), f.sftp.calls.slice(0, 4).reverse())
    assert.ok(f.sftp.calls.length > 12)
    assert.deepEqual(progress.sort((a, b) => b - a), [...Array(11).fill(chunk), 37])
    assert.deepEqual(budget, progress)
    assert.deepEqual(fs.readFileSync(path.join(dst, 'data')), bytes)
  })

  test('07.4.1 ' + direction + ': cancel with requests in flight never publishes and drains parts', async t => {
    const f = fixture(t, 4)
    const [src, dst] = direction === 'upload' ? [f.local, f.remote] : [f.remote, f.local]
    fs.writeFileSync(path.join(src, 'data'), randomBytes(8 * chunk))
    fs.writeFileSync(path.join(dst, 'data'), 'original')
    let cancelled = false
    f.sftp.release = callbacks => { cancelled = true; for (const cb of callbacks) setImmediate(cb) }
    await assert.rejects(f[direction]([file('data', 8 * chunk)], { policy: 'overwrite', hooks: {
      ...hooks, performance: { mode: 'conservative' },
      checkpoint() { if (cancelled) throw Object.assign(new Error('cancel'), { code: 'TRANSFER_CANCELLED' }) },
    } }), { code: 'TRANSFER_CANCELLED' })
    assert.equal(f.sftp.calls.length, 4)
    assert.equal(f.sftp.events[4], 'close')
    assert.deepEqual(fs.readdirSync(dst), ['data'])
    assert.equal(fs.readFileSync(path.join(dst, 'data'), 'utf8'), 'original')
    if (direction === 'download') assert.deepEqual(fs.readdirSync(path.join(f.root, 'parts')), [])
  })

  test('07.4.1 ' + direction + ': small siblings overlap, skip keeps original and final receipts are ordered', async t => {
    const f = fixture(t, 4)
    const [src, dst] = direction === 'upload' ? [f.local, f.remote] : [f.remote, f.local]
    fs.mkdirSync(path.join(src, 'tree')); fs.mkdirSync(path.join(dst, 'tree'))
    fs.writeFileSync(path.join(dst, 'tree/0'), 'original')
    const manifest = [{ kind: 'directory', path: 'tree' }]
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(src, 'tree', String(i)), String(i))
      manifest.push(file('tree/' + i, 1))
    }
    const out = await f[direction](manifest, { policy: 'skip' })
    assert.deepEqual(out.failedItems, [])
    assert.equal(f.sftp.peak, 4)
    assert.equal(f.sftp.calls.length, 9)
    assert.deepEqual(out.items.map(item => item.path), manifest.map(item => item.path))
    assert.deepEqual(out.skippedPaths, ['tree/0'])
    assert.equal(fs.readFileSync(path.join(dst, 'tree/0'), 'utf8'), 'original')
    for (let i = 1; i < 10; i++) assert.equal(fs.readFileSync(path.join(dst, 'tree', String(i)), 'utf8'), String(i))
  })
}

test('07.4.1 two 64-wide downloads share a single pool of 64 buffers', async t => {
  const f = fixture(t, MAX_TRANSFER_BUFFERS)
  const bytes = randomBytes(80 * chunk)
  const jobs = ['a', 'b'].map(name => {
    fs.writeFileSync(path.join(f.remote, name), bytes)
    return f.download([file(name, bytes.length)], {
      workRoot: path.join(f.root, 'parts-' + name), hooks: { ...hooks, performance: { mode: 'custom', download: 64 } },
    })
  })
  for (const outcome of await Promise.all(jobs)) assert.deepEqual(outcome.failedItems, [])
  assert.equal(f.sftp.peak, 64)
  assert.equal(f.sftp.buffers.size, 64)
  for (const name of ['a', 'b']) assert.deepEqual(fs.readFileSync(path.join(f.local, name)), bytes)
})

test('07.4.1 a failed WRITE stops admission, drains outstanding requests, reduces auto width, and never retries', async t => {
  const f = fixture(t, 4), windows = []
  fs.writeFileSync(path.join(f.local, 'bad'), randomBytes(16 * chunk))
  f.sftp.release = ([fail, ...rest]) => {
    fail(Object.assign(new Error('no space'), { code: 4 }))
    for (const cb of rest) setImmediate(cb)
  }
  const out = await f.upload([file('bad', 16 * chunk)], { hooks: { ...hooks, onWindow(n) { windows.push(n) } } })
  assert.deepEqual(windows, [4, 2])
  assert.equal(out.failedItems[0].code, 'SFTP_ERROR_4')
  assert.equal(f.sftp.calls.length, 4)
  assert.equal(new Set(f.sftp.calls).size, 4)
  assert.deepEqual(f.sftp.events.slice(4), ['close', 'unlink'])
  assert.deepEqual(fs.readdirSync(f.remote), [])
})

test('07.4.1 premature EOF aborts pending quota reservations and never publishes a sparse file', async t => {
  const f = fixture(t, 1)
  fs.writeFileSync(path.join(f.remote, 'missing'), '')
  let requests = 0, aborted = 0
  const out = await f.download([file('missing', 16 * chunk)], { hooks: {
    ...hooks, performance: { mode: 'fast', limited: true },
    throttle(n, signal) {
      if (++requests === 1) return
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted++; reject(signal.reason) }, { once: true }))
    },
  } })
  assert.equal(out.failedItems[0].code, 'TRANSFER_SIZE_MISMATCH')
  assert.equal(requests, 4)
  assert.equal(aborted, 3)
  assert.deepEqual(fs.readdirSync(f.local), [])
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'parts')), [])
})

test('07.4.1 late local creation survives exclusive copy failure', async t => {
  const f = fixture(t, 1)
  fs.writeFileSync(path.join(f.remote, 'race'), 'remote')
  const target = path.join(f.local, 'race')
  const out = await f.download([file('race', 6)], { beforePublish() { fs.writeFileSync(target, 'concurrent') } })
  assert.equal(out.failedItems[0].code, 'EEXIST')
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent')
})

test('07.4.5 auto windows grow with goodput, shrink on response spikes, respect direction caps and fixed modes', () => {
  for (const [direction, start, cap] of [['upload', 4, 16], ['download', 8, 32]]) {
    let clock = 0
    const window = createTransferWindow(direction, {}, () => clock)
    function sample(ms, rtt) {
      clock += ms
      const count = Math.max(8, window.width * 2)
      for (let i = 0; i < count; i++) window.sample(chunk, rtt)
    }
    assert.equal(window.width, start)
    sample(100, 10)
    assert.ok(window.width > start)
    const grown = window.width
    sample(100 * grown / start, 100)
    assert.ok(window.width < grown)
    for (let i = 0; i < 60; i++) sample(50, 10)
    assert.equal(window.width, cap)
    for (let i = 0; i < 8; i++) window.failed()
    assert.equal(window.width, 1)
    for (const [mode, width] of [['compatible', 1], ['conservative', 4], ['fast', 32], ['custom', 57]]) {
      const fixed = createTransferWindow(direction, { performance: { mode, [direction]: 57 } })
      fixed.failed()
      assert.equal(fixed.width, width)
    }
  }
})

test('07.4.1 cancelling a busy directory drains siblings and starts no later files', async t => {
  const f = fixture(t, 4)
  fs.mkdirSync(path.join(f.local, 'tree'))
  const manifest = Array.from({ length: 12 }, (_, i) => file('tree/' + i, 1))
  for (const item of manifest) fs.writeFileSync(path.join(f.local, item.path), 'x')
  let cancelled = false
  f.sftp.release = callbacks => { cancelled = true; for (const cb of callbacks) setImmediate(cb) }
  await assert.rejects(f.upload(manifest, { hooks: {
    ...hooks,
    checkpoint() { if (cancelled) throw Object.assign(new Error('cancel'), { code: 'TRANSFER_CANCELLED' }) },
  } }), { code: 'TRANSFER_CANCELLED' })
  assert.equal(f.sftp.calls.length, 4)
  assert.equal(f.sftp.events.filter(e => e === 'close').length, 4)
  assert.deepEqual(fs.readdirSync(path.join(f.remote, 'tree')), [])
})

test('07.4.1 a failed close is not retried and never publishes an upload', async t => {
  const f = fixture(t, 1)
  fs.writeFileSync(path.join(f.local, 'data'), 'x')
  const close = f.sftp.close
  let attempts = 0
  f.sftp.close = (fd, cb) => { attempts++; close(fd, () => cb(new Error('CLOSE failed'))) }
  const out = await f.upload([file('data', 1)])
  assert.equal(out.failedItems[0].message, 'CLOSE failed')
  assert.equal(attempts, 1)
  assert.deepEqual(fs.readdirSync(f.remote), [])
})
