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
const list = '/processes?sessionId=A'
const details = '/processes/detail?sessionId=A&pid=42&startTime=33'

test('10.4 routes enforce SSH ownership, exec permission, GET and decimal identity before work', async t => {
  const { jobs, call } = fixture(t)
  for (const path of [list, details]) {
    assert.equal((await call(path.replace('=A','=off') + '&execEnabled=1')).status, 403)
    assert.equal((await call(path.replace('=A','=gone'))).status, 409)
    assert.equal((await call(path,'POST')).status, 405)
  }
  for (const path of [details.replace('42','0'), details.replace('42','-2'), details.replace('42','1.0'), details.replace('33',''), details.replace('33','a'), details + 'x']) assert.equal((await call(path)).status, 400)
  assert.equal(jobs.length, 0)
})

test('10.4 only one list at a time, HTTP abort closes its exec and permits a fresh call', async t => {
  const { jobs, call } = fixture(t), req = new EventEmitter()
  const a = call(list, 'GET', req)
  assert.equal((await call(list)).body.error.code, 'PROCESS_BUSY')
  assert.equal(jobs.length, 1)
  req.emit('aborted'); assert.equal((await a).status, 499)
  assert.equal(jobs[0].channel.closed, 1)
  const fresh = call(list)
  await dispatched()
  jobs[1].finish("__SHELLDOCK_PROCESS_LIST_BEGIN__\nM\t120.00\t100\tps\nP\t1\t1\t2\t0\troot\t700\t0.5\tinit\t/sbin/init\t/sbin/init\nP\t4242\t20\t1\t0\ttester\t3482\t7.5\tnode\t/usr/bin/node\tnode /home/tester/server.js\nP\t5151\t10\t1\t0\ttester\t210\t1\tbash\t/bin/bash\t-bash\n__SHELLDOCK_PROCESS_LIST_END__\n")
  const res = await fresh
  assert.equal(res.status, 200); assert.equal(res.body.entries.length, 3)
  assert.equal(res.headers['Cache-Control'], 'no-store')
})

test('10.4 detail is independent, single-read and never logs untrusted diagnostics', async t => {
  const { jobs, warnings, call } = fixture(t)
  const a = call(details)
  await dispatched()
  jobs[0].finish(['SDPD1','pid','42','startTime','33','user','alice','name','worker','command','node worker.js','exe','/bin/node','cwd','/','environment','available','env','LANG=C','env','NOT_LISTED=canary','endStartTime','33','END',''].join('\0'))
  const res = await a
  assert.equal(res.status, 200); assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.deepEqual(res.body.detail.environment, [{ name:'LANG', value:'C' }])
  assert.equal(jobs.length, 1)
  const b = call(details)
  await dispatched()
  jobs[1].finish('bad canary')
  const invalid = await b
  assert.equal(invalid.body.error.code, 'PROCESS_INVALID_OUTPUT')
  assert.doesNotMatch(JSON.stringify([warnings,res.body,invalid.body]), /canary/)
})
