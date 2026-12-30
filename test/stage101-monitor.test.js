import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMonitorService, MONITOR_MARKERS as M } from '../src/host/monitor.js'

function frame(overrides = {}) {
  const values = { os: 'Linux', statA: 'cpu 3 0 2 10', statB: 'cpu 3 0 2 20',
    mem: 'MemTotal: 4096 kB\nMemAvailable: 0 kB\nSwapTotal: 2048 kB\nSwapFree: 512 kB',
    net: 'eth0: 100 0 0 0 0 0 0 0 200', uptime: '500 20', load: '0 0.01 0.02', ...overrides }
  return Object.entries(values).flatMap(([key, val]) => [M[key], val]).concat(M.end).join('\n')
}

function probe(t, execFactory, config = {}) {
  let time = 1_800_000_000_000
  const client = {}
  const monitor = createMonitorService({ connections: { getSessionClient: () => client }, clock: () => time, execFactory, ...config })
  t.after(() => monitor.dispose())
  return (step = 2000) => { time += step; return monitor.sample('session') }
}

test('10.1: unknown, fully used and idle remain distinct, including swap and guest ticks', async t => {
  const sample = probe(t, () => frame({ statB: 'cpu 3 0 2 20 0 0 0 0 9999' }))
  const a = await sample()
  assert.equal(a.cpuPercent, 0)
  assert.equal(a.cpuCount, null)
  assert.deepEqual(a.loadavg, [0, 0.01, 0.02])
  assert.equal(a.memory.percent, 100)
  assert.equal(a.swap.percent, 75)
  assert.equal(a.swap.usedBytes, 1536 * 1024)
  assert.equal(a.network.rxBps, null)
  assert.equal((await sample()).network.rxBps, 0)
})

test('10.1: restricted /proc/stat does not discard readable counters; missing tools never invent a number', async t => {
  const sample = probe(t, () => frame({ statA: '', statB: '', mem: 'MemTotal: 4096 kB', load: 'bad 1.4 0', uptime: '', net: '' }))
  const s = await sample()
  assert.equal(s.available, true)
  assert.deepEqual(s.loadavg, [null, 1.4, 0])
  for (const n of [s.cpuPercent, s.cpuCount, s.uptimeSeconds, s.memory.percent, s.swap.totalBytes, s.network.rxBps, s.disk.totalBytes, s.topMemory]) assert.equal(n, null)
  const denied = probe(t, () => [M.os, 'Linux', M.end].join('\n'))
  assert.match((await denied()).reason, /权限/)
})

test('10.1: do not subtract counters across failed frames, reboots, time changes or interface replacements', async t => {
  let next = frame()
  const sample = probe(t, () => next)
  await sample()
  for (const step of [0, -1000, 31000]) assert.equal((await sample(step)).network.rxBps, null)
  next = frame({ uptime: '3 1' })
  assert.equal((await sample()).network.rxBps, null)
  next = frame().replace('eth0:', 'eth1:')
  assert.equal((await sample()).network.rxBps, null)
  next = next.replace(M.end, '')
  assert.equal((await sample()).available, false)
  next = frame().replace('eth0:', 'eth1:')
  assert.equal((await sample()).network.rxBps, null)
  next = frame({ net: 'a: 40 0 0 0 0 0 0 0 50\nb: 40 0 0 0 0 0 0 0 50' })
  await sample()
  next = next.replace('a: 40', 'a: 30').replace('b: 40', 'b: 1000')
  assert.equal((await sample()).network.rxBps, null)
})

test('10.1: hung collector times out once, leaves no raw data, then resumes with fresh rates', async t => {
  let count = 0
  const sample = probe(t, () => ++count === 2 ? new Promise(() => {}) : frame(), { timeoutMs: 35 })
  await sample()
  const pending = sample()
  assert.equal(sample(), pending)
  const result = await pending
  assert.equal(result.available, false)
  assert.match(result.reason, /超时/)
  assert.equal(result.retry, true)
  assert.equal((await sample()).network.rxBps, null)
  assert.equal(count, 3)
})

test('10.1: disabled exec never starts a channel, and a known non-Linux platform stops polling', async t => {
  let calls = 0
  const sample = probe(t, () => { calls++; return frame() }, { connections: { getSessionClient: () => ({}), isExecEnabled: () => false } })
  assert.equal((await sample()).retry, false)
  assert.equal(calls, 0)
  const other = probe(t, () => frame({ os: 'Darwin' }))
  assert.equal((await other()).retry, false)
})
