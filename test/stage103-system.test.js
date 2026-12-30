import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'

const frame = (...lines) => ['login banner', '__SHELLDOCK_SYSTEM_BEGIN__', ...lines, '__SHELLDOCK_SYSTEM_END__', ''].join('\r\n')

function fixture(t) {
  const jobs = [], warnings = []
  let emit
  const connections = {
    onSessionEvent(listener) { emit = listener; return () => { emit = null } },
    isExecEnabled: id => id !== 'disabled',
    getSessionClient: id => id === 'gone' ? null : {
      exec(command, callback) {
        const channel = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(), closed: 0, close() { this.closed++ },
        })
        jobs.push({ id, channel, command, callback })
        if (id !== 'late') callback(null, channel)
      },
    },
  }
  const handler = createApiHandler({ connections, editor: {}, logger: { warn: message => warnings.push(message) } })
  t.after(() => handler.dispose())
  function request(id = 'A', method = 'GET') {
    const req = Object.assign(new EventEmitter(), {
      method, url: SHELLDOCK_API_PREFIX + '/monitor/system?sessionId=' + encodeURIComponent(id),
    })
    const result = {}
    const res = Object.assign(new EventEmitter(), {
      writeHead(status, headers) { result.status = status; result.headers = headers },
      end(data) { result.body = JSON.parse(data) },
    })
    const done = handler(req, res).then(() => {
      assert.equal(req.listenerCount('aborted'), 0)
      assert.equal(res.listenerCount('close'), 0)
      if (result.headers) assert.equal(result.headers['Cache-Control'], 'no-store')
      return result
    })
    return { req, res, done }
  }
  return { handler, request, jobs, warnings, disconnect: sessionId => emit({ sessionId, status: 'disconnected' }) }
}

function reply(job, data, code = 0) {
  const { channel } = job
  channel.stderr.emit('data', Buffer.from('sensitive stderr'))
  channel.emit('data', Buffer.from(data))
  channel.emit('close', code)
  assert.equal(channel.closed, 1)
  assert.deepEqual(channel.eventNames(), [])
  assert.deepEqual(channel.stderr.eventNames(), [])
}

async function failure(done, status, code) {
  const result = await done
  assert.equal(result.status, status)
  assert.equal(result.body.ok, false)
  assert.equal(result.body.error.code, code)
  assert.doesNotMatch(JSON.stringify(result.body), /sensitive/)
}

test('10.3 system: one read-only exec per open, independent snapshots, controls and unrelated fields omitted', async t => {
  const { request, jobs, warnings } = fixture(t)
  const a = request('A'), b = request('B')
  await setImmediate()
  assert.deepEqual(jobs.map(job => job.id), ['A', 'B'])
  assert.equal(jobs[0].command, jobs[1].command)
  assert.match(jobs[0].command, /\/etc\/os-release/)
  assert.doesNotMatch(jobs[0].command, /\b(?:lscpu|nproc|source|eval|ps|sudo)\b|\.\s+\/etc\/os-release/)
  reply(jobs[1], frame('hostname=other'))
  reply(jobs[0], frame(
    'hostname=\x1b[31mserver\x1b[0m\u202e\x00', 'kernel=6.8.0', 'arch=x86_64',
    'NAME=Linux', 'PRETTY_NAME="示例 Linux 24.04"', 'cpuModel=CPU\x07 Model', 'cpuCount=4',
    'memoryKiB=8192', 'uptime=123.45', 'ips=192.0.2.1 2001:db8::1 192.0.2.1 bogus',
    'fs=1024 512 448 54%', 'password=sensitive',
  ))
  const result = await a.done
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ok: true, info: {
    hostname: 'server', os: '示例 Linux 24.04', kernel: '6.8.0', arch: 'x86_64', cpuModel: 'CPU Model',
    cpuCount: 4, memoryBytes: 8388608, uptimeSeconds: 123, ips: ['192.0.2.1', '2001:db8::1'],
    disk: { totalBytes: 1048576, usedBytes: 524288, availableBytes: 458752, percent: 54 },
  } })
  assert.equal((await b.done).body.info.hostname, 'other')
  const again = request('A')
  await setImmediate()
  assert.equal(jobs.length, 3)
  reply(jobs[2], frame('hostname=refreshed'))
  assert.equal((await again.done).body.info.hostname, 'refreshed')
  assert.deepEqual(warnings, [])
})

test('10.3 system: missing commands and invalid individual metrics degrade without inventing data', async t => {
  const { request, jobs } = fixture(t)
  const { done } = request()
  await setImmediate()
  reply(jobs[0], frame(
    "NAME='BusyBox Linux'", 'cpuCount=-4', 'memoryKiB=9999999999999999', 'fs=invalid',
    'uptime=NaN', 'ip=192.0.2.10', 'ip=2001:db8::2', 'ip=::1%sensitive',
  ))
  assert.deepEqual((await done).body.info, {
    hostname: null, os: 'BusyBox Linux', kernel: null, arch: null, cpuModel: null, cpuCount: null,
    memoryBytes: null, uptimeSeconds: null, ips: ['192.0.2.10', '2001:db8::2'], disk: null,
  })
})

test('10.3 system: method, session and exec permission checked before opening SSH channels', async t => {
  const { request, jobs } = fixture(t)
  await failure(request('A', 'POST').done, 405, 'METHOD_NOT_ALLOWED')
  await failure(request('').done, 400, 'INVALID_SESSION')
  await failure(request('gone').done, 409, 'NOT_CONNECTED')
  await failure(request('disabled').done, 403, 'EXEC_DISABLED')
  assert.equal(jobs.length, 0)
})

test('10.3 system: reject incomplete/oversized output and redact SSH errors, including logs', async t => {
  const { request, jobs, warnings } = fixture(t)
  for (const data of ['sensitive', '__SHELLDOCK_SYSTEM_BEGIN__\nhostname=sensitive', frame('uptime=bad'), frame('hostname=a', 'hostname=b'), frame('hostname=ok') + 'x'.repeat(65536)]) {
    const { done } = request()
    await setImmediate()
    reply(jobs.at(-1), data)
    await failure(done, 502, 'MONITOR_INVALID_OUTPUT')
  }
  const denied = request()
  await setImmediate()
  reply(jobs.at(-1), frame('hostname=sensitive'), 126)
  await failure(denied.done, 502, 'MONITOR_EXEC_FAILED')
  const failed = request('late')
  await setImmediate()
  jobs.at(-1).callback(new Error('sensitive remote error'))
  await failure(failed.done, 502, 'MONITOR_EXEC_FAILED')
  assert.doesNotMatch(warnings.join(' '), /sensitive/)
})

test('10.3 system: ten-second deadline closes channel and a fresh read can succeed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { request, jobs } = fixture(t)
  const { done } = request()
  await setImmediate()
  t.mock.timers.tick(9999)
  assert.equal(jobs[0].channel.closed, 0)
  t.mock.timers.tick(1)
  await failure(done, 504, 'MONITOR_TIMEOUT')
  assert.equal(jobs[0].channel.closed, 1)
  const retry = request()
  await setImmediate()
  reply(jobs[1], frame('hostname=ok'))
  assert.equal((await retry.done).status, 200)
})

test('10.3 system: disconnect, abort, response close and shutdown cancel only pending reads', async t => {
  const { handler, request, jobs, disconnect } = fixture(t)
  const a = request('A'), b = request('B'), late = request('late')
  await setImmediate()
  disconnect('A')
  await failure(a.done, 409, 'NOT_CONNECTED')
  assert.equal(jobs[0].channel.closed, 1)
  assert.equal(jobs[1].channel.closed, 0)
  late.req.emit('aborted')
  await failure(late.done, 499, 'REQUEST_ABORTED')
  jobs[2].callback(null, jobs[2].channel)
  assert.equal(jobs[2].channel.closed, 1)
  reply(jobs[1], frame('hostname=B'))
  assert.equal((await b.done).body.info.hostname, 'B')
  const closed = request(), disposed = request()
  await setImmediate()
  closed.res.emit('close')
  await failure(closed.done, 499, 'REQUEST_ABORTED')
  await handler.dispose()
  await failure(disposed.done, 409, 'NOT_CONNECTED')
  assert.deepEqual(jobs.map(job => job.channel.closed), [1, 1, 1, 1, 1])
})
