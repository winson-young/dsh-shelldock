import test from 'node:test'
import assert from 'node:assert/strict'
import { networkPage, sortBy, DEFAULT_SORT, columns } from '../src/client/network-table.js'
import { createPoller } from '../src/client/tool-poll.js'
import { ToolsPane } from '../src/client/tools.js'

const row = { id:'a', name:'Web Worker', pid:21, proto:'tcp', localIp:'::', localPort:443, connectionCount:2,
  connections:[{remoteIp:'2001:db8::5',remotePort:63000},{remoteIp:'10.0.0.1',remotePort:64000}], extraPeers:['[2001:db8::7]:45678'] }
const unknown = { id:'b', name:null, pid:null, proto:'udp', localIp:'0.0.0.0', localPort:53, connectionCount:null, connections:[] }

test('10.5 search spans listeners, PID, endpoint variants and peers beyond detail cap', () => {
  for (const query of ['wEB', '21', '443', '[::]:443', '10.0.0.1:64000', '2001:DB8::5', '[2001:db8::7]:45678', ' tcp ']) {
    assert.deepEqual(networkPage([row, unknown], { query }).rows, [row], query)
  }
  assert.deepEqual(networkPage([row,unknown], { query:'null' }).rows, [])
  assert.deepEqual(networkPage([row,unknown], { query:'udp' }).rows, [unknown])
})

test('10.5 all columns toggle, missing values last, numeric order, selected identity follows page', () => {
  for (const key of columns) {
    const a = sortBy(DEFAULT_SORT,key), b = sortBy(a,key)
    assert.notEqual(a.descending,b.descending)
  }
  const list = Array.from({length:225}, (_,i) => ({...row, id:String(i), connectionCount:i}))
  const values = [unknown, ...list]
  const page = networkPage(values, { selection:'1' })
  assert.equal(page.pages,3); assert.equal(page.current,2); assert.equal(page.selected,list[1])
  assert.equal(page.rows.at(-1),unknown)
  const sorted = networkPage(values, { sort:sortBy(DEFAULT_SORT,'connectionCount') })
  assert.equal(sorted.rows[0],list[0]); assert.equal(sorted.rows.length,100)
  assert.equal(values[0], unknown)
})

test('10.5 only automatic samples inherit baselines; invalid output is stale', async t => {
  t.mock.timers.enable({ apis:['setTimeout','Date'] })
  const resets = [], state = {}
  const poll = createPoller(async (_,reset) => {
    resets.push(reset)
    return resets.length === 4 ? {} : { sampledAt:new Date().toISOString(), entries:[row] }
  }, patch => Object.assign(state,patch), 'NETWORK_INVALID_OUTPUT')
  await poll.visible(true); t.mock.timers.tick(2000); await Promise.resolve()
  await poll.refresh(); poll.visible(false); await poll.visible(true)
  assert.deepEqual(resets,[true,false,true,true]); assert.equal(state.stale,true)
  assert.equal(state.error,'NETWORK_INVALID_OUTPUT'); assert.equal(state.data.entries[0],row)
  t.mock.timers.tick(2000); await Promise.resolve()
  assert.equal(resets[4],true); assert.equal(state.stale,false)
  poll.visible(false)
})

test('10.5 tools keep the session key on disconnect, replace it on reconnect and require exec', () => {
  const h = (type, props, ...children) => ({ type, props, children })
  const tool = (sessionId, status, execEnabled) => ToolsPane({ h, tool:{ id:'network', label:'网络' }, activeSession:{ sessionId,status,execEnabled } })
  const online = tool('A','connected',true), offline = tool('A','disconnected',true)
  assert.equal(online.type, offline.type); assert.equal(online.props.key, offline.props.key)
  assert.notEqual(online.props.key, tool('B','connected',true).props.key)
  assert.match(JSON.stringify(tool('A','connected',false)), /exec 通道已关闭/)
})
