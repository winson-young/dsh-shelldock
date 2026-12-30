import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createApiHandler } from '../src/host/api.js'
import { setImmediate as dispatched } from 'node:timers/promises'

function fixture(t) {
  const jobs = [], warnings = []
  const client = { exec(command, cb) {
    const channel = Object.assign(new EventEmitter(), { stderr:new EventEmitter(), closed:0, close() { this.closed++ } })
    jobs.push({ command, channel, finish(text) { channel.emit('data', text); channel.emit('close', 0) } })
    cb(null, channel)
  } }
  const handler = createApiHandler({ connections:{ getSessionClient:id => id === 'gone' ? null : client, isExecEnabled:id => id === 'A' }, logger:{ warn:text => warnings.push(text) } })
  t.after(() => handler.dispose())
  function call(path, method = 'GET', req = new EventEmitter()) {
    Object.assign(req, { url:'/shelldock/api' + path, headers:{}, method })
    const res = Object.assign(new EventEmitter(), { writeHead(status, headers) { Object.assign(this, { status, headers }) }, end(raw) { this.body = JSON.parse(raw) } })
    return handler(req,res).then(() => res)
  }
  return { jobs, warnings, call }
}
const list = '/network?sessionId=A'
const frame = "__SHELLDOCK_NETWORK_BEGIN__\nss\ntcp\tLISTEN\t10.20.30.40:22\t0.0.0.0:*\t111\tsshd\t001\t1001\t\t\ntcp\tESTAB\t10.20.30.40:22\t10.20.30.1:51234\t113\tsshd\t002\t1002\t1200\t2400\ntcp\tESTAB\t10.20.30.40:443\t10.20.30.9:60001\t222\tnginx\t003\t1003\t800\t400\n__SHELLDOCK_NETWORK_END__\n"

test('10.5 network: require an authorized GET on a live exec-enabled session', async t => {
  const { jobs, call } = fixture(t)
  assert.equal((await call('/network?sessionId=off&execEnabled=1')).status, 403)
  assert.equal((await call('/network?sessionId=gone')).status, 409)
  assert.equal((await call(list, 'POST')).status, 405)
  assert.equal(jobs.length, 0)
})

test('10.5 only one list at a time, HTTP abort closes its exec and permits a fresh call', async t => {
  const { jobs, call } = fixture(t), req = new EventEmitter()
  const a = call(list, 'GET', req)
  assert.equal((await call(list)).body.error.code, 'NETWORK_BUSY')
  assert.equal(jobs.length, 1)
  req.emit('aborted'); assert.equal((await a).status, 499)
  assert.equal(jobs[0].channel.closed, 1)
  const fresh = call(list)
  await dispatched()
  jobs[1].finish(frame)
  const res = await fresh
  assert.equal(res.status, 200); assert.equal(res.body.entries.length, 2)
  assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.equal(res.body.entries[0].pid, 111); assert.equal(res.body.entries[0].connections[0].remotePort, 51234)
})

test('10.5 network: explicit refresh, bad frame and abort all clear throughput baselines', async t => {
  const { jobs, warnings, call } = fixture(t)
  t.mock.timers.enable({ apis:['Date'], now:10000 })
  async function read(n, reset = false) {
    t.mock.timers.tick(2000)
    const pending = call(list + (reset ? '&reset=1' : ''))
    await dispatched()
    jobs.at(-1).finish(n ? frame.replace('1200', String(n)) : 'secret-canary')
    const { body } = await pending
    if (n) return body.entries[0].upBps
    assert.equal(body.error.code, 'NETWORK_INVALID_OUTPUT')
    assert.doesNotMatch(JSON.stringify([body,warnings]), /secret-canary/)
  }
  assert.equal(await read(1200), 0); assert.equal(await read(2200), 500)
  assert.equal(await read(3200, true), 0); assert.equal(await read(4200), 500)
  await read(null); assert.equal(await read(6200), 0)
  const req = new EventEmitter(), pending = call(list, 'GET', req)
  await dispatched(); req.emit('aborted'); await pending
  assert.equal(await read(7200), 0)
})
