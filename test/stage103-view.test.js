import test from 'node:test'
import assert from 'node:assert/strict'
import { SystemDialog, systemRows, systemText } from '../src/client/monitor-system.js'
import { MonitorPanel } from '../src/client/monitor-view.js'

const h = (type, props, ...children) => ({ type, props, children: children.flat() })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('10.3 clipboard uses ten displayed fields only, no raw controls, unrelated secrets or process data', () => {
  const rows = systemRows({
    hostname: 'host\r\nforged\u202e', os: 'Test', kernel: '6.1', arch: 'x86_64', cpuModel: 'demo', cpuCount: 2,
    memoryBytes: 2048, uptimeSeconds: 0, ips: ['10.1.2.3', '::1'], disk: { usedBytes: 0, totalBytes: 2048 },
    password: 'PRIVATE', topMemory: [{ name: 'PRIVATE' }], address: 'PRIVATE',
  })
  const text = systemText(rows)
  assert.equal(text.split('\n').length, 10)
  assert.doesNotMatch(text, /PRIVATE|\r|\u202e/)
  assert.match(text, /10\.1\.2\.3, ::1/)
  assert.match(text, /0 B \/ 2.0 KB/)
  assert.equal(systemRows({}).filter(([, value]) => value === '未知').length, 10)
  assert.equal(systemRows({ uptimeSeconds: 0 })[7][1], '0 秒')
})

test('10.3 one request per dialog, effect replay is harmless, stale replies cannot reach another session', async () => {
  const pending = [], written = []
  const api = (route, { signal }) => new Promise(resolve => pending.push({ route, signal, resolve }))
  function mount(sessionId) {
    let effect
    const R = { useRef: () => ({}), useLayoutEffect: () => {}, useEffect: start => { effect = start },
      useState: value => [value, next => written.push([sessionId, next])] }
    SystemDialog({ h, R, api, sessionId })
    return effect
  }
  const first = mount('a/b')
  first()()
  const closeA = first()
  const closeB = mount('b')()
  await tick()
  assert.deepEqual(pending.map(item => item.route), ['/monitor/system?sessionId=a%2Fb', '/monitor/system?sessionId=b'])
  closeA()
  assert.equal(pending[0].signal.aborted, true)
  assert.equal(pending[1].signal.aborted, false)
  pending[1].resolve({ info: { hostname: 'second' } })
  pending[0].resolve({ info: { hostname: 'first' } })
  await tick()
  closeB()
  assert.deepEqual(written, [['b', { info: { hostname: 'second' } }]])
})

test('10.3 live footer follows the active record, never its address or the legacy aggregate', async t => {
  const state = []; let index, cleanup
  const R = { useState(value) { const i = index++; return [state[i] ?? value, next => { state[i] = next }] },
    useEffect(start) { if (!cleanup) cleanup = start() } }
  globalThis.document = { hidden: false }
  t.after(() => { cleanup?.(); delete globalThis.document })
  const activeSession = { sessionId: 's', hostId: 'a', status: 'connected', execEnabled: true }
  const api = async () => ({ sample: { available: true, network: { rxBps: 999, txBps: 999 }, interfaces: [
    { name: 'eth0', rxBytes: 500, txBytes: 200, rxBps: 10, txBps: 0 },
    { name: 'vpn', rxBytes: 30, txBytes: 10, rxBps: 3, txBps: 4 },
  ] } })
  function render(id, monitorInterfaces) {
    index = 0
    return MonitorPanel({ h, R, api, activeSession, record: { id, options: { monitorInterfaces } }, settings: {} }).children[0].props.title
  }
  render('a', [])
  await tick()
  assert.match(render('a', ['eth0', 'vpn']), /↓ 13 B\/s ↑ 4 B\/s/)
  assert.match(render('a', ['vpn']), /↓ 3 B\/s ↑ 4 B\/s/)
  assert.match(render('b', ['vpn']), /↓ 10 B\/s ↑ 0 B\/s/)
})
