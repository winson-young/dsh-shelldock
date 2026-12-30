import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SORT, PAGE_SIZE, identity, processPage, sortBy, createPoller } from '../src/client/process-model.js'
import { ToolsPane } from '../src/client/tools.js'

const init = { query:'', sort:DEFAULT_SORT, page:0, selection:null }
const rows = [
  { pid:83, name:'Worker', user:'Bob', command:'node task.js', exe:'/b', cpu:25, rssBytes:3000, startTime:'123' },
  { pid:42, name:'node', user:'Alice', command:'node MY app', exe:'/a', cpu:151, rssBytes:1000, startTime:'33' },
  { pid:9, name:null, user:null, command:null, exe:null, cpu:null, rssBytes:null, startTime:null },
]
test('10.4 all columns sort both directions; nulls stay last and ties use PID', () => {
  const ids = sort => processPage(rows, { ...init, sort }).rows.map(row => row.pid)
  assert.deepEqual(ids(DEFAULT_SORT), [42,83,9])
  for (const key of ['pid','name','user','command','exe','cpu','rssBytes']) {
    const sort = sortBy(DEFAULT_SORT, key)
    const a = ids(sort), b = ids(sortBy(sort, key))
    if (key === 'pid') assert.deepEqual(a, [9,42,83])
    else assert.equal(a[2], 9)
    assert.deepEqual(b, key === 'pid' ? a.reverse() : [a[1],a[0],9])
  }
  assert.deepEqual(rows.map(r => r.pid), [83,42,9])
  const tied = processPage(rows.map(r => ({ ...r, cpu:1 })), init)
  assert.deepEqual(tied.rows.map(r => r.pid), [9,42,83])
})

test('10.4 folded substring searches only user, name, command; counts follow filters', () => {
  for (const [query, expected] of [['WorK',83],[' bOB ',83],['my APP',42],['alice',42],['/a',null],['none',null]]) {
    const view = processPage(rows, { ...init, query })
    assert.equal(view.count, expected ? 1 : 0)
    assert.equal(view.count, view.rows.length)
    assert.equal(view.rows[0]?.pid ?? null, expected)
  }
})

test('10.4 selection follows CPU movement across pages, not PID reuse or missing identity', () => {
  const many = Array.from({ length:PAGE_SIZE + 5 }, (_, i) => ({ pid:i+1, startTime:'0', cpu:i }))
  const target = many[0], filters = { ...init, selection:identity(target) }
  assert.equal(processPage(many, filters).current, 1)
  target.cpu = 300
  const next = processPage(many, filters)
  assert.equal(next.current, 0); assert.equal(next.selected, target)
  target.startTime = '123'
  assert.equal(processPage(many, filters).selected, undefined)
  assert.equal(identity(rows[2]), null)
  assert.equal(processPage([], filters).selected, undefined)
})

const sample = { sampledAt:'2026-12-30T08:00:00Z', entries:rows }
test('10.4 poller: no overlap, immediate resume, no delayed result after cancellation', async t => {
  t.mock.timers.enable({ apis:['setTimeout','Date'] })
  const seen = [], jobs = []
  const poll = createPoller(signal => new Promise(resolve => jobs.push({ resolve, signal })), patch => seen.push(patch))
  const old = poll.visible(true)
  poll.refresh(); poll.visible(true); t.mock.timers.tick(7000)
  assert.equal(jobs.length, 1)
  poll.visible(false); assert.ok(jobs[0].signal.aborted)
  t.mock.timers.tick(30000); assert.equal(jobs.length, 1)
  const fresh = poll.visible(true)
  jobs[1].resolve(sample); await fresh
  jobs[0].resolve({ ...sample, entries:[] }); await old
  assert.equal(seen.at(-1).data, sample)
  t.mock.timers.tick(1999); assert.equal(jobs.length, 2)
  t.mock.timers.tick(1); assert.equal(jobs.length, 3)
  t.mock.timers.tick(15000); assert.equal(seen.at(-1).error, 'MONITOR_TIMEOUT')
  assert.ok(jobs[2].signal.aborted)
  poll.refresh(); assert.equal(jobs.length, 4)
  poll.visible(false); jobs[2].resolve(sample); jobs[3].resolve(sample)
  await Promise.resolve(); assert.equal(seen.filter(p => p.data).length, 1)
})

test('10.4 invalid and failed samples cannot replace the last good snapshot', async () => {
  const state = {}, queue = [sample, {}, null, sample]
  const poll = createPoller(async () => { const data = queue.shift(); if (!data) throw new Error('untrusted'); return data }, patch => Object.assign(state, patch))
  await poll.visible(true)
  for (const code of ['PROCESS_INVALID_OUTPUT','FAILED']) {
    await poll.refresh(); assert.equal(state.error, code); assert.equal(state.stale, true); assert.equal(state.data, sample)
  }
  await poll.refresh(); assert.equal(state.stale, false); poll.visible(false)
})

test('10.4 tools keep the session key on disconnect, replace it on reconnect and require exec', () => {
  const h = (type, props, ...children) => ({ type, props, children })
  const tool = (sessionId, status, execEnabled) => ToolsPane({ h, tool:{ id:'processes', label:'进程' }, activeSession:{ sessionId,status,execEnabled } })
  const online = tool('A','connected',true), offline = tool('A','disconnected',true)
  assert.equal(online.type, offline.type); assert.equal(online.props.key, offline.props.key)
  assert.notEqual(online.props.key, tool('B','connected',true).props.key)
  assert.match(JSON.stringify(tool('A','connected',false)), /exec 通道已关闭/)
})
