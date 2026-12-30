import test from 'node:test'
import assert from 'node:assert/strict'
import { runConnectionBatch } from '../src/client/connection-batch.js'

const saved = id => ({ id, revision:7, authType:'password', credential:{ configured:true } })
const missing = id => ({ ...saved(id), credential:null })
const fail = (code, details) => Object.assign(new Error(code), { code, details })
const tick = () => new Promise(resolve => setImmediate(resolve))
const success = body => ({ session:{ sessionId:'session-' + body.id } })
function fixture(hosts) {
  const log = [], results = {}, tabs = [], controller = new AbortController()
  const job = { hosts, signal:controller.signal, validate() {}, ask:async () => null,
    api:async (_, { body }) => success(body),
    progress(id, status, message) { log.push([id, status, message]); results[id] = status },
    attach(host, session, key) { tabs.push({ id:host.id, sessionId:session.sessionId, key }) },
  }
  return { job, controller, log, results, tabs }
}

test('08.3 · at most three connections, unique attempts and transfer keys, one failure does not stop others', async () => {
  const hosts = Array.from({ length:11 }, (_, i) => saved('h' + i))
  const { job, tabs, results } = fixture(hosts)
  const bodies = []; let now = 0, peak = 0
  job.api = async (path, { body }) => {
    assert.equal(path, '/hosts/connect')
    bodies.push(body); peak = Math.max(peak, ++now)
    await tick(); now--
    if (body.id === 'h4') throw fail('SSH_TIMEOUT')
    return success(body)
  }
  await runConnectionBatch(job)
  assert.equal(peak, 3)
  assert.equal(results.h4, 'failed')
  assert.equal(tabs.length, 10)
  assert.equal(new Set(bodies.map(b => b.attemptId)).size, 11)
  assert.equal(new Set(bodies.map(b => b.transferKey)).size, 11)
  assert.ok(bodies.every(b => b.baseRevision === 7 && !('password' in b)))
})

test('08.3 · one interactive host at a time through fingerprint, retry, skip and passphrase', async () => {
  const { job, log, tabs, results } = fixture([missing('a'), missing('b'), { ...saved('c'), authType:'privateKey' }])
  const prompts = [], bodies = [], trust = []; let entered = 0, active = 0, peak = 0
  job.ask = async ({ host, kind }) => {
    peak = Math.max(peak, ++active); await tick(); active--
    prompts.push(host.id + ':' + kind)
    if (host.id === 'b') return null
    if (kind === 'fingerprint') return true
    return { secret:'one-off-' + ++entered }
  }
  job.api = async (route, { body }) => {
    if (route === '/known-hosts/trust') { trust.push(body); return {} }
    bodies.push(body)
    if (body.id === 'c' && !body.passphrase) throw fail('PASSPHRASE_REQUIRED')
    if (body.id === 'a' && !trust.length) throw fail('HOST_KEY_UNKNOWN', { challengeId:'k' })
    if (body.id === 'a' && body.password === 'one-off-1') throw fail('SSH_AUTH_FAILED', { retryable:true })
    return success(body)
  }
  await runConnectionBatch(job)
  assert.equal(peak, 1)
  assert.deepEqual(prompts, ['a:password','a:fingerprint','a:password','b:password','c:passphrase'])
  assert.deepEqual(trust, [{ challengeId:'k' }])
  assert.deepEqual(results, { a:'connected', b:'skipped', c:'connected' })
  assert.deepEqual(bodies.filter(b => b.id === 'a').map(b => b.password), ['one-off-1','one-off-1','one-off-2'])
  assert.equal(new Set(bodies.filter(b => b.id === 'a').map(b => b.transferKey)).size, 1)
  assert.equal(bodies.at(-1).passphrase, 'one-off-3')
  assert.ok(!bodies.some(b => b.id === 'b' || (b.id === 'c' && b.password)))
  assert.doesNotMatch(JSON.stringify({ tabs, log }), /one-off/)
})

test('08.3 · changed keys and jump authentication fail closed; declining trust only skips that host', async () => {
  const { job, results, tabs } = fixture(['changed','hop','decline','ok'].map(saved))
  const questions = [], routes = []
  job.ask = async request => { questions.push(request.kind); return request.code === 'HOST_KEY_CHANGED' }
  job.api = async (route, { body }) => {
    routes.push(route)
    if (body.id === 'hop') throw fail('SSH_AUTH_FAILED', { hopId:'h', retryable:true })
    if (body.id === 'changed') throw fail('HOST_KEY_CHANGED', { challengeId:'forbidden' })
    if (body.id === 'decline') throw fail('HOST_KEY_UNKNOWN', { challengeId:'unknown' })
    return success(body)
  }
  await runConnectionBatch(job)
  assert.deepEqual(questions, ['fingerprint','fingerprint'])
  assert.ok(routes.every(path => path === '/hosts/connect'))
  assert.deepEqual(results, { changed:'failed', hop:'failed', decline:'skipped', ok:'connected' })
  assert.deepEqual(tabs.map(item => item.id), ['ok'])
})

test('08.3 · stop cancels only in-flight attempts, disconnects late success and skips queued items', async () => {
  const { job, controller, results, tabs } = fixture(['a','b','c','d','e'].map(saved))
  const requests = [], cancelled = [], closed = []
  job.api = async (route, { body }) => {
    if (route === '/hosts/cancel') { cancelled.push(body.attemptId); return {} }
    if (route === '/hosts/disconnect') { closed.push(body.sessionId); return {} }
    requests.push(body); await tick(); return success(body)
  }
  const promise = runConnectionBatch(job)
  controller.abort(); await promise
  assert.equal(requests.length, 3)
  assert.deepEqual(cancelled, requests.map(b => b.attemptId))
  assert.deepEqual(closed.sort(), ['session-a', 'session-b', 'session-c'])
  assert.deepEqual(tabs, [])
  assert.deepEqual(Object.values(results), Array(5).fill('skipped'))
})

test('08.3 · changes during prompt prevent dispatch, changes during handshake release the session', async () => {
  const { job, results, tabs } = fixture([missing('prompt'), saved('live')])
  const stale = new Set(), paths = []
  job.validate = host => { if (stale.has(host.id)) throw fail('STALE') }
  job.ask = async ({ host }) => { stale.add(host.id); return { secret:'discard' } }
  job.api = async (path, { body }) => { paths.push(path); stale.add(body.id); return success(body) }
  await runConnectionBatch(job)
  assert.deepEqual(paths, ['/hosts/connect','/hosts/disconnect'])
  assert.deepEqual(results, { prompt:'failed', live:'failed' })
  assert.deepEqual(tabs, [])
})
