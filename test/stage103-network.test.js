import test from 'node:test'
import assert from 'node:assert/strict'
import { appendSample, plotSeries } from '../src/client/monitor-series.js'
import { resolveInterfaces, projectNetwork, InterfacePicker } from '../src/client/monitor-network.js'

const nic = (name, rxBytes, txBytes, rxBps = 0, txBps = 0) => ({ name, rxBytes, txBytes, rxBps, txBps })
const lo = nic('lo', 1e6, 1e6, 900, 800), eth = nic('eth0', 100, 90, 10, 2), vpn = nic('wg0', 20, 30, 20, 1)
const veth = nic('veth9', 5, 7, 1, 2)
const push = (history, interfaces, seconds, split = false) => appendSample(history, {
  interfaces, network: { rxBps: 999, txBps: 999 }, sampledAt: new Date(seconds * 1000).toISOString(),
}, 2000, split)

test('10.3 auto selects by both cumulative counters, not current speed; loopback is manual only', () => {
  assert.deepEqual(resolveInterfaces([lo, vpn, eth]).effective, [eth.name])
  assert.deepEqual(resolveInterfaces([lo, eth, nic('wan', 1, 200)]).effective, ['wan'])
  assert.deepEqual(resolveInterfaces([lo]).effective, [])
  assert.deepEqual(resolveInterfaces([lo], ['lo']).effective, ['lo'])
  assert.equal(projectNetwork(push([], [lo], 0), [])[0].rx, null)
})

test('10.3 partial loss, all missing, fallback, discovery and return do not mutate saved choices', () => {
  const saved = Object.freeze(['eth0', 'wg0'])
  const partial = resolveInterfaces([lo, eth, veth], saved)
  assert.deepEqual(partial.missing, ['wg0'])
  assert.deepEqual(partial.effective, ['eth0'])
  assert.equal(partial.automatic, false)
  const fallback = resolveInterfaces([lo, veth], saved)
  assert.equal(fallback.automatic, true)
  assert.deepEqual(fallback.effective, ['veth9'])
  assert.deepEqual(fallback.missing, saved)
  const back = resolveInterfaces([vpn, eth, lo, veth], fallback.selected)
  assert.deepEqual(back.effective, saved)
  assert.deepEqual(back.missing, [])
})

test('10.3 switching, adding and reselecting reuses a full two-minute window without aggregate points', () => {
  let history = []
  for (let s = 0; s <= 150; s += 2) history = push(history, [lo, eth, vpn], s)
  const sum = projectNetwork(history, ['eth0', 'wg0'])
  assert.equal(sum.length, 61)
  assert.equal(sum.at(-1).at - sum[0].at, 120000)
  assert.ok(sum.every(item => item.rx === 30 && item.tx === 3))
  assert.ok(projectNetwork(history, ['wg0']).every(item => item.rx === 20 && item.tx === 1))
  assert.deepEqual(projectNetwork(history, ['wg0', 'eth0']), sum)
  assert.equal(history[0].rx, 999)
  assert.ok(Object.isFrozen(history[0].interfaces.eth0))
})

test('10.3 no partial totals in history, switching auto never splices devices, gaps break paths', () => {
  let history = push([], [eth], 0)
  history = push(history, [eth, vpn], 2)
  history = push(history, [eth, { ...vpn, rxBps: null }], 4)
  history = push(history, [eth, vpn], 6)
  history = push(history, [eth, vpn], 8, true)
  const sum = projectNetwork(history, ['eth0', 'wg0'])
  assert.deepEqual(sum.map(x => x.rx), [null, 30, null, 30, 30])
  assert.deepEqual(sum.map(x => x.tx), [null, 3, 3, 3, 3])
  assert.equal(plotSeries(sum, ['rx']).lines[0].path.match(/M/g).length, 3)
  assert.equal(projectNetwork(history, ['wg0'])[0].rx, null)
  assert.equal(projectNetwork(history, ['eth0'])[0].rx, 10)
})

test('10.3 zero stays zero, keys cannot collide with JS built-ins, and empty samples do not borrow legacy speeds', () => {
  const first = push([], [nic('__proto__', 0, 0)], 0)
  assert.equal(projectNetwork(first, ['__proto__'])[0].rx, 0)
  assert.equal(projectNetwork(first, ['constructor'])[0].rx, null)
  assert.equal(projectNetwork(push(first, [], 2), ['__proto__'])[1].rx, null)
})

test('10.3 missing cards stay checked; explicit uncheck and automatic reset use host id and revision', async () => {
  const calls = []
  const h = (type, props, ...children) => ({ type, props, children: children.flat() })
  const R = { useState: value => [value, () => {}] }
  const model = resolveInterfaces([eth], ['eth0', 'wg0'])
  const tree = InterfacePicker({ h, R, model, host: { id: 'target', revision: 7 },
    api: async (path, { body }) => calls.push({ path, body }), reloadCatalog: async () => true })
  const [reset, active, missing] = tree.children[0].children[1].children
  assert.equal(missing.children[0].props.checked, true)
  assert.equal(active.children[0].props.checked, true)
  await missing.children[0].props.onChange()
  await reset.props.onClick()
  assert.deepEqual(calls, [['eth0'], []].map(interfaces => ({ path: '/hosts/monitor-interfaces', body: { id: 'target', baseRevision: 7, interfaces } })))
})
