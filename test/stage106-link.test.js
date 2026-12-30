import test from 'node:test'
import assert from 'node:assert/strict'
import { dashboard } from '../src/client/monitor-dashboard.js'
import { diagnosticFilters, DiagnosticActions } from '../src/client/diagnostic-link.js'
import { processPage } from '../src/client/process-model.js'
import { networkPage } from '../src/client/network-table.js'
import { networkSnapshot } from '../src/host/network-aggregate.js'
import { MonitorPanel } from '../src/client/monitor-view.js'

const h = (type, props, ...children) => ({ type, props:props || {}, children:children.flat() })
const walk = view => view && typeof view === 'object' ? [view, ...view.children.flatMap(walk)] : []
const process = { pid:42, startTime:'9007199254740993', name:'remote', rssBytes:8192, cpu:1 }
const another = { ...process, startTime:'9007199254740992', name:'remote', cpu:10, rssBytes:4096 }
const links = { cpu:true, memory:true, network:true, processes:true }
const sample = { available:true, sampledAt:'2026-12-30T08:00:00Z', topMemory:[process, { pid:7, name:'other' }] }
const request = { sessionId:'a', tool:'processes', key:'rssBytes', pid:process.pid, startTime:process.startTime }

test('10.6 dashboard: only visible live cards emit scope-limited targets, no weak PID link', () => {
  const jumps = []
  const buttons = (visible, stale) => walk(dashboard(h, sample, [], visible, stale, [], null, (...a) => jumps.push(a))).filter(n => n.type === 'button')
  assert.equal(buttons(links, true).length, 0)
  assert.equal(buttons({}, false).length, 0)
  assert.equal(buttons({ processes:true }, false).length, 1)
  for (const b of buttons(links, false)) b.props.onClick()
  assert.deepEqual(jumps, [
    ['processes', { key:'cpu' }], ['processes', { key:'rssBytes' }], ['network', { key:'downBps' }], ['network', { key:'upBps' }],
    ['processes', { key:'rssBytes', pid:42, startTime:process.startTime }],
  ])
})

test('10.6 never apply a diagnostic request to another session, tool, weak identity or arbitrary sort key', () => {
  assert.equal(diagnosticFilters(request,'b','processes'), null)
  assert.equal(diagnosticFilters(request,'a','network'), null)
  for (const patch of [{ startTime:null }, { startTime:200 }, { key:'command' }, { key:'upBps' }, { pid:0 }]) {
    assert.equal(diagnosticFilters({ ...request, ...patch },'a','processes'), null)
  }
})

test('10.6 process jumps ignore name and PID substrings and never select a recycled PID', () => {
  const filters = diagnosticFilters(request,'a','processes')
  const other = { ...process, pid:142, name:'42', command:'42' }
  assert.equal(processPage([other, another],filters).count, 0)
  assert.equal(processPage([other, another, process],filters).selected, process)
  const rank = key => processPage([process, another], diagnosticFilters({ sessionId:'a', tool:'processes', key },'a','processes')).rows[0]
  assert.equal(rank('cpu'),another); assert.equal(rank('rssBytes'),process)
})

test('10.6 exact network owner spans multiple rows but does not match numeric endpoints, unknown or reused IDs', () => {
  const owner = { ...request, tool:'network', key:'connectionCount' }
  const filters = diagnosticFilters(owner,'a','network')
  const row = { ...process, id:'a', connections:[], upBps:70, downBps:1, connectionCount:1 }
  const next = { ...row, id:'b', upBps:10, downBps:80, connectionCount:2 }
  const entries = [row, next, { ...row, id:'c', pid:null, localPort:42 }, { ...row, ...another, id:'d' }]
  assert.deepEqual(networkPage(entries, filters).rows, [next, row])
  const rank = key => networkPage([row, next],diagnosticFilters({ sessionId:'a', tool:'network', key },'a','network')).rows[0]
  assert.equal(rank('upBps'),row); assert.equal(rank('downBps'),next)
})

test('10.6 listener owns inbound groups, unmatched socket attribution is not inherited across process replacement', () => {
  const client = {}, socket = { ...process, proto:'tcp', state:'ESTAB', localIp:'127.0.0.1', localPort:8080, remoteIp:'127.0.0.1', remotePort:43210, socketId:'sk:3', acked:'10', received:'0' }
  const snap = (sockets, now) => networkSnapshot(client, { sockets, source:'ss' }, { now }).entries[0]
  const row = snap([socket],1000)
  const next = snap([{ ...socket, ...another, acked:'80' }],2000)
  assert.notEqual(next.id, row.id); assert.equal(next.upBps, 0)
  const listener = { ...socket, ...another, socketId:'sk:4', state:'LISTEN', remoteIp:null, remotePort:null }
  assert.equal(snap([listener, socket],3000).startTime, another.startTime)
  assert.equal(snap([listener, { ...listener, socketId:'sk:5', pid:100 }, { ...socket, pid:2 }],4000).kind, 'listen')
})

test('10.6 row jumps use the latest owner, never include commands or addresses, reject stale snapshots', () => {
  const sent = [], R = { useState:() => [null, () => {}] }
  const button = (tool, selected, live) => walk(DiagnosticActions({ h, R, tool, selected, live, filters:{}, sessionId:'a', onDiagnose:(...args) => sent.push(args) })).find(n => n.type === 'button')
  for (const b of [button('processes',process,false), button('network',{ pid:42 },true)]) { assert.ok(b.props.disabled); b.props.onClick() }
  button('processes',process,true).props.onClick(); button('network',process,true).props.onClick()
  assert.deepEqual(sent, [['a','network',{ pid:42, startTime:process.startTime, key:'connectionCount' }], ['a','processes',{ pid:42, startTime:process.startTime, key:'cpu' }]])
})

test('10.6 monitor preview is anchored to its original session and does not sample again', async t => {
  const values = []; let index, cleanup, calls = 0
  const R = { useState(initial) { const i = index++; return [values[i] ?? initial, v => { values[i] = v }] }, useEffect(start) { cleanup ??= start() } }
  const session = { sessionId:'a', hostId:'host', status:'connected', execEnabled:true }
  globalThis.document = { hidden:false }
  t.after(() => { cleanup?.(); delete globalThis.document })
  const render = () => { index = 0; return MonitorPanel({ h,R, activeSession:session, settings:{}, api:async () => { calls++; return { sample } } }) }
  render(); await Promise.resolve()
  render().children[0].props.onClick({ currentTarget:{ focus(){} } })
  walk(render()).find(n => n.children[0] === '选取诊断摘要').props.onClick()
  const preview = () => walk(render()).find(n => n.props.source?.kind === 'monitor')
  assert.equal(preview().props.source.sample, sample)
  session.status = 'disconnected'; assert.equal(preview().props.stale,true)
  session.sessionId = 'b'; assert.equal(preview(), undefined)
  assert.equal(calls,1)
})
