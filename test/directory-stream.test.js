import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import http from 'node:http'
import ssh2 from 'ssh2'
import { handleRemoteApi } from '../src/host/api-remote.js'

const route = '/files/list'
const request = route + '?sessionId=S&stream=1'
const file = (filename, mode = 0o100644) => ({ filename, attrs: { mode } })
function handle(client, res) {
  return handleRemoteApi({
    method: 'GET', route, url: new URL(request, 'http://local'), res,
    connections: { getSessionClient: () => client },
  })
}

test('directory stream: a real ssh2 NAME reaches HTTP before EOF and CLOSE', { timeout: 10000 }, async t => {
  const key = ssh2.utils.generateKeyPairSync('ed25519').private
  let reads = 0, closes = 0, resolvePath
  const eof = Promise.withResolvers()
  const ssh = new ssh2.Server({ hostKeys: [key] }, peer => {
    peer.on('authentication', ctx => ctx.accept())
    peer.on('session', accept => accept().on('sftp', open => {
      const sftp = open()
      sftp.on('REALPATH', id => { resolvePath = () => sftp.name(id, [file('/home/test')]) })
      sftp.on('OPENDIR', id => {
        // Waiting for REALPATH before sending OPENDIR would deadlock here.
        resolvePath()
        sftp.handle(id, Buffer.from([1]))
      })
      sftp.on('READDIR', id => {
        reads++
        if (reads === 1) sftp.name(id, [file('.'), file('..')])
        else if (reads === 2) sftp.name(id, [file('first.txt')])
        else eof.resolve(() => sftp.status(id, 1))
      })
      sftp.on('CLOSE', id => { closes++; sftp.status(id, 0) })
    }))
  })
  ssh.listen(0, '127.0.0.1')
  await once(ssh, 'listening')
  const client = new ssh2.Client()
  t.after(() => { client.end(); ssh.close() })
  client.connect({ host: '127.0.0.1', port: ssh.address().port, username: 'test' })
  await once(client, 'ready')
  const server = http.createServer((_, res) => handle(client, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const response = await fetch(`http://127.0.0.1:${server.address().port}${request}`)
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let body = ''
  while (!body.includes('\n')) body += (await reader.read()).value
  const first = JSON.parse(body)
  assert.equal(first.type, 'batch')
  assert.equal(first.path, '/home/test')
  assert.deepEqual(first.entries.map(item => item.name), ['first.txt'])
  assert.equal(closes, 0)
  const finishReading = await eof.promise
  finishReading()
  let tail = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    tail += value
  }
  assert.deepEqual(JSON.parse(tail), { ...first, type: 'done', parent: '/home' })
  assert.equal(closes, 1)
})

function host(t, overrides) {
  const client = new EventEmitter()
  client.channels = []
  client.sftp = done => {
    const channel = Object.assign(new EventEmitter(), {
      reads: 0, closed: 0, ended: 0,
      realpath(_, cb) { cb(null, '/root') },
      opendir(_, cb) { cb(null, Buffer.from([1])) },
      readdir(_, cb) { cb({ code: 1 }) },
      close(_, cb) { this.closed++; cb() },
      end() { this.ended++; this.emit('close') },
    }, overrides)
    client.channels.push(channel)
    done(null, channel)
  }
  t.after(() => client.emit('close'))
  return client
}

function stream(client, writable = true) {
  const frames = []
  const res = Object.assign(new EventEmitter(), {
    writeHead() {},
    write(line) { frames.push(JSON.parse(line)); return writable },
    end(line) { frames.push(JSON.parse(line)); this.writableEnded = true },
  })
  return { res, frames, done: handle(client, res) }
}

test('directory stream: batches do not wait for link metadata and probes stay bounded across packets', async t => {
  let pending = 0, peak = 0
  const gate = Promise.withResolvers()
  function defer(fn) {
    peak = Math.max(peak, ++pending)
    gate.promise.then(() => { pending--; fn() })
  }
  const client = host(t, {
    readdir(_, cb) {
      if (++this.reads === 4) return cb({ code: 1 })
      cb(null, [file('z' + this.reads), file('d' + this.reads, 0o040755),
        ...Array.from({ length: 5 }, (_, i) => file(`link${this.reads}-${i}`, 0o120777))])
    },
    readlink(path, cb) { defer(() => cb(null, path + '.dest')) },
    stat(path, cb) {
      defer(() => {
        if (path.endsWith('-0')) cb({ code: 2 })
        else if (path.endsWith('-1')) cb({ code: 3 })
        else cb(null, { mode: 0o040755 })
      })
    },
  })
  const { frames, done } = stream(client)
  await setImmediate()
  assert.deepEqual(frames.map(x => x.type), ['batch', 'batch', 'batch'])
  assert.equal(client.channels[0].closed, 1)
  assert.equal(pending, 8)
  const preview = frames.flatMap(x => x.entries)
  assert.equal(preview.length, 21)
  for (const row of preview) assert.equal(row.pending, row.type === 'symlink' ? true : undefined)
  gate.resolve()
  await done
  assert.equal(peak, 8)
  assert.equal(pending, 0)
  const result = frames.at(-1)
  assert.equal(result.type, 'done')
  assert.equal(result.entries.length, 21)
  assert.deepEqual(result.entries.slice(0, 3).map(x => x.name), ['d1', 'd2', 'd3'])
  for (const row of result.entries.filter(x => x.type === 'symlink')) {
    assert.equal(row.pending, undefined)
    assert.equal(row.linkTarget, '/root/' + row.name + '.dest')
    assert.equal(row.broken, row.name.endsWith('-0') ? true : undefined)
    assert.equal(row.targetType, /-[01]$/.test(row.name) ? undefined : 'directory')
  }
})

test('directory stream: errors close the handle, never replay visible batches or produce done', async t => {
  const client = host(t, {})
  await stream(client).done
  const ch = client.channels[0]
  ch.readdir = function (_, cb) {
    if (!this.reads++) cb(null, [file('before')])
    else cb(new Error('No response from server'))
  }
  const { done, frames } = stream(client)
  await done
  assert.deepEqual(frames.map(x => x.type), ['batch', 'error'])
  assert.equal(client.channels.length, 1)
  assert.equal(ch.closed, 2)
  assert.equal(ch.ended, 1)
  const inaccessible = host(t, {
    realpath(_, cb) { cb({ code: 3 }) },
    close(_, cb) { this.closed++; cb({ code: 7 }) },
  })
  const denied = stream(inaccessible)
  await denied.done
  assert.equal(inaccessible.channels[0].closed, 1)
  assert.equal(denied.frames[0].error.code, 'SFTP_PERMISSION_DENIED')
})

test('directory stream: path-only adapters retain canonical paths and ordinary entries', async t => {
  let requested
  const client = host(t, {
    opendir: undefined,
    readdir(path, cb) { requested = path; cb(null, [{ filename: 'a', attrs: null }]) },
  })
  const { frames, done } = stream(client)
  await done
  assert.equal(requested, '/root')
  assert.deepEqual(frames.map(x => x.type), ['batch', 'done'])
  assert.deepEqual(frames[0].entries, frames[1].entries)
  assert.equal(frames[0].entries[0].name, 'a')
  assert.equal(client.channels[0].closed, 0)
})

test('directory stream: HTTP and SSH disconnect release pending reads and backpressure', async t => {
  for (const writable of [false, true]) {
    const client = host(t, {
      readdir(_, cb) { if (!this.reads++) cb(null, [file('one')]) },
    })
    const { res, frames, done } = stream(client, writable)
    await setImmediate()
    const ch = client.channels[0]
    assert.equal(ch.reads, writable ? 2 : 1)
    if (writable) res.emit('close')
    else ch.emit('close')
    await done
    assert.equal(ch.closed, 1)
    assert.equal(ch.ended, 1)
    assert.equal(res.listenerCount('drain'), 0)
    assert.deepEqual(frames.map(x => x.type), writable ? ['batch'] : ['batch', 'error'])
  }
})

test('directory stream: per-client queue allows one spare, skips cancellation and retains just one idle channel', async t => {
  const gate = Promise.withResolvers()
  let opened = 0
  const client = host(t, { opendir(_, cb) { opened++; gate.promise.then(() => cb(null, Buffer.from([1]))) } })
  const jobs = Array.from({ length: 12 }, () => stream(client))
  await setImmediate()
  assert.equal(client.channels.length, 2)
  jobs[3].res.emit('close')
  await jobs[3].done
  gate.resolve()
  await Promise.all(jobs.map(x => x.done))
  assert.equal(opened, 11)
  assert.equal(jobs[3].frames.length, 0)
  assert.equal(client.channels.filter(ch => !ch.ended).length, 1)
  assert.equal(client.channels.reduce((n, ch) => n + ch.closed, 0), 11)
})
