import test from 'node:test'
import assert from 'node:assert/strict'
import { createMonitorService, buildMonitorSampleCommand, MONITOR_MARKERS as M } from '../src/host/monitor.js'
import { parseInterfaces, INTERFACE_LIMITS as LIMITS } from '../src/host/monitor-interfaces.js'

// Reuse the marker-framed /proc fixture approach and injected executor from monitor tests.
const row = (name, rx = 100, tx = 200) => `  ${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0`
function frame(net = '', overrides = {}) {
  const values = { os: 'Linux', statA: 'cpu 3 0 2 10', statB: 'cpu 3 0 2 20', uptime: '500 20', net, ...overrides }
  return Object.entries(values).flatMap(([key, value]) => [M[key], value]).concat(M.end).join('\n')
}
function probe(t) {
  let time = 1_800_000_000_000, next = frame()
  const calls = [], clients = new Map([['a', {}], ['b', {}]])
  const monitor = createMonitorService({
    connections: { getSessionClient: id => clients.get(id) }, clock: () => time,
    execFactory: (client, command) => { calls.push({ client, command }); if (next instanceof Error) throw next; return next },
  })
  t.after(() => monitor.dispose())
  return { monitor, calls, async sample(output, step = 2000, id = 'a') { next = output; time += step; return monitor.sample(id) } }
}
const byName = sample => Object.fromEntries(sample.interfaces.map(item => [item.name, item]))

test('10.3: one existing exec exposes loopback, veth and VPN alongside unchanged aggregate', async t => {
  const h = probe(t)
  const first = await h.sample(frame([row('lo', 999, 888), row('eth0', 100, 200), row('veth-test', 10, 20), row('wg0', 30, 40)].join('\n')))
  assert.deepEqual(first.interfaces.map(item => item.name), ['lo', 'eth0', 'veth-test', 'wg0'])
  assert.equal(first.interfacesTruncated, false)
  for (const item of first.interfaces) assert.deepEqual([item.rxBps, item.txBps], [null, null])
  assert.deepEqual(first.network, { rxBytes: 140, txBytes: 260, rxBps: null, txBps: null })
  const second = await h.sample(frame([row('lo', 1999, 1888), row('eth0', 300, 600), row('veth-test', 20, 40), row('wg0', 30, 40)].join('\n')))
  assert.deepEqual(byName(second).eth0, { name: 'eth0', rxBytes: 300, txBytes: 600, rxBps: 100, txBps: 200 })
  assert.deepEqual(byName(second).wg0, { name: 'wg0', rxBytes: 30, txBytes: 40, rxBps: 0, txBps: 0 })
  assert.equal(byName(second).lo.rxBps, 500)
  assert.deepEqual(second.network, { rxBytes: 350, txBytes: 680, rxBps: 105, txBps: 210 })
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[0].command, buildMonitorSampleCommand())
  assert.equal(h.calls[0].command.split('/proc/net/dev').length - 1, 1)
})

test('10.3: names rather than position or aggregate membership determine differences', async t => {
  const h = probe(t)
  await h.sample(frame([row('eth0'), row('wg0')].join('\n')))
  const added = await h.sample(frame([row('wg0', 120, 240), row('tun0', 1, 2), row('eth0', 300, 600)].join('\n')))
  assert.equal(byName(added).eth0.rxBps, 100)
  assert.equal(byName(added).wg0.rxBps, 10)
  assert.equal(byName(added).tun0.rxBps, null)
  assert.equal(added.network.rxBps, null)
  const removed = await h.sample(frame(row('eth0', 500, 1000)))
  assert.equal(byName(removed).eth0.rxBps, 100)
  assert.equal(removed.interfaces.length, 1)
  const returned = await h.sample(frame([row('eth0', 700, 1400), row('wg0', 320, 440)].join('\n')))
  assert.equal(byName(returned).eth0.rxBps, 100)
  assert.equal(byName(returned).wg0.rxBps, null)
})

test('10.3: a reset or malformed card never masks its gap or invalidates other cards', async t => {
  const h = probe(t)
  await h.sample(frame([row('eth0'), row('wg0')].join('\n')))
  const reset = await h.sample(frame([row('eth0', 300, 600), row('wg0', 99, 1000)].join('\n')))
  assert.equal(byName(reset).eth0.rxBps, 100)
  assert.deepEqual([byName(reset).wg0.rxBps, byName(reset).wg0.txBps], [null, null])
  const bad = await h.sample(frame([row('eth0', 500, 1000), row('wg0', 'oops', 1200)].join('\n')))
  assert.equal(byName(bad).eth0.rxBps, 100)
  assert.equal(byName(bad).wg0, undefined)
  const recovered = await h.sample(frame([row('eth0', 700, 1400), row('wg0', 199, 1400)].join('\n')))
  assert.equal(byName(recovered).wg0.rxBps, null)
})

test('10.3: missing /proc/net/dev yields [] and clears all card baselines', async t => {
  const h = probe(t)
  await h.sample(frame(row('eth0')))
  const empty = await h.sample(frame())
  assert.deepEqual(empty.interfaces, [])
  assert.equal(empty.interfacesTruncated, false)
  assert.equal((await h.sample(frame(row('eth0', 400, 800)))).interfaces[0].rxBps, null)
  const only = await h.sample(frame(row('lo'), { statA: '', statB: '', uptime: '' }))
  assert.equal(only.available, true)
  assert.equal(only.interfaces[0].name, 'lo')
  assert.equal(only.network.rxBytes, null)
})

test('10.3: zero or backwards time, long gaps and reboots break all card rates', async t => {
  const h = probe(t)
  await h.sample(frame(row('eth0')))
  for (const step of [0, -1000, 30001]) assert.equal((await h.sample(frame(row('eth0')), step)).interfaces[0].rxBps, null)
  assert.equal((await h.sample(frame(row('eth0')), 30000)).interfaces[0].rxBps, 0)
  assert.equal((await h.sample(frame(row('eth0'), { uptime: '1 1' }))).interfaces[0].rxBps, null)
})

test('10.3: exec failure, truncated output or incomplete frame breaks the next rate', async t => {
  const h = probe(t)
  for (const invalid of [new Error('private remote error'), { stdout: frame(row('eth0')), truncated: true }, frame(row('eth0')).replace(M.end, '')]) {
    await h.sample(frame(row('eth0')))
    assert.equal((await h.sample(invalid)).available, false)
    assert.equal((await h.sample(frame(row('eth0', 300, 600)))).interfaces[0].rxBps, null)
  }
})

test('10.3: session baselines stay isolated and clearSession resets them', async t => {
  const h = probe(t)
  await h.sample(frame(row('eth0')), 2000, 'a')
  assert.equal((await h.sample(frame(row('eth0', 500, 1000)), 2000, 'b')).interfaces[0].rxBps, null)
  assert.equal((await h.sample(frame(row('eth0', 300, 600)), 2000, 'a')).interfaces[0].rxBps, 50)
  h.monitor.clearSession('a')
  assert.equal((await h.sample(frame(row('eth0', 500, 1000)), 2000, 'a')).interfaces[0].rxBps, null)
})

test('10.3: invalid names and counters never become labels or fabricated zero', () => {
  const invalid = ['', 'a b', 'a/b', 'x:y', '.', '..', 'abcdefghijklmnop', 'a\u001b', 'a\u202e']
  const lines = invalid.map(name => row(name))
  for (const value of ['-1', '1.5', '1e3', 'NaN', 'Infinity', '9007199254740992', '0x12']) lines.push(row('bad' + lines.length, value))
  lines.push('short: 0', row('网卡', 0, 0), row('__proto__'), row('eth0.2'), row('wg-test'))
  const parsed = parseInterfaces(lines, null, 1000)
  assert.deepEqual(parsed.interfaces.map(item => item.name), ['网卡', '__proto__', 'eth0.2', 'wg-test'])
  assert.deepEqual(parsed.interfaces[0], { name: '网卡', rxBytes: 0, txBytes: 0, rxBps: null, txBps: null })
})

test('10.3: duplicates are excluded even if the other row is invalid or beyond the cap', () => {
  for (const duplicate of [row('eth0'), row('eth0', 'bad'), row('eth0') + ' '.repeat(600)]) {
    const parsed = parseInterfaces([row('eth0'), row('wg0'), duplicate], null, 1000)
    assert.deepEqual(parsed.interfaces.map(item => item.name), ['wg0'])
  }
  const lines = Array.from({ length: 257 }, (_, i) => row('eth' + i))
  lines.push(row('eth0'))
  const parsed = parseInterfaces(lines, null, 1000)
  assert.equal(parsed.interfaces.length, 255)
  assert.equal(parsed.interfaces.some(item => item.name === 'eth0'), false)
  assert.equal(parsed.interfacesTruncated, true)
})

test('10.3: result, scan and single-line budgets are explicit and bounded', () => {
  assert.deepEqual(LIMITS, { count: 256, lines: 4096, bytes: 262144, lineBytes: 512 })
  const lines = Array.from({ length: 257 }, (_, i) => row('eth' + i))
  assert.equal(parseInterfaces(lines.slice(0, 256), null, 1000).interfacesTruncated, false)
  const limited = parseInterfaces(lines, null, 1000)
  assert.equal(limited.interfaces.length, 256)
  assert.equal(limited.interfacesTruncated, true)
  assert.equal(limited.baseline.devices.size, 256)
  for (const oversized of [Array(4097).fill(''), ['x'.repeat(262144)]]) {
    assert.deepEqual(parseInterfaces(oversized, limited.baseline, 2000), { interfaces: [], interfacesTruncated: true, baseline: null })
  }
  const long = parseInterfaces([row('eth0').padEnd(513), row('wg0')], null, 1000)
  assert.deepEqual(long.interfaces.map(item => item.name), ['wg0'])
  assert.equal(long.interfacesTruncated, true)
  assert.equal(parseInterfaces([row('eth0').padEnd(512)], null, 1000).interfaces.length, 1)
})

test('10.3: counters stay exact and rates round to two decimals', () => {
  const first = parseInterfaces([row('eth0', Number.MAX_SAFE_INTEGER - 1, 2)], null, 1000)
  const second = parseInterfaces([row('eth0', Number.MAX_SAFE_INTEGER, 3)], first.baseline, 4000)
  assert.deepEqual(second.interfaces[0], { name: 'eth0', rxBytes: Number.MAX_SAFE_INTEGER, txBytes: 3, rxBps: 0.33, txBps: 0.33 })
})
