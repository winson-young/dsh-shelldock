import test from 'node:test'
import assert from 'node:assert/strict'
import { appendSample, plotSeries } from '../src/client/monitor-series.js'

const START = Date.parse('2026-12-30T04:00:00.000Z')
const sample = (seconds = 0, patch = {}) => ({
  available: true, sampledAt: new Date(START + seconds * 1000).toISOString(),
  uptimeSeconds: 1000 + seconds, cpuPercent: 20, memory: { percent: 30 }, swap: { percent: 0 },
  loadavg: [1, 2, 3], network: { rxBps: 100, txBps: 50, rxBytes: 1000 + seconds * 100, txBytes: 500 + seconds * 50 },
  disk: { percent: 40, readBps: 200, writeBps: 75 }, latencyMs: 12, ...patch,
})
const commands = line => line.path.match(/[ML]/g) || []
const line = (history, key = 'cpu', ceiling = 100) => plotSeries(history, [key], ceiling).lines[0]
const append = (history, seconds, patch = {}, gap = false) => appendSample(history, sample(seconds, patch), 2000, gap)

test('10.2 series: stores only numeric measurements, with immutable inputs and output', () => {
  const input = sample(0, { hostname: 'private-host', ips: ['10.0.0.1'], topMemory: [{ name: 'private-process' }] })
  const inputCopy = structuredClone(input)
  const first = appendSample(undefined, input, 2000)
  const second = append(first, 2)
  assert.equal(first.length, 1)
  assert.equal(second.length, 2)
  assert.equal(second[0], first[0])
  assert.ok(Object.isFrozen(second))
  assert.ok(Object.isFrozen(second[1]))
  assert.deepEqual(input, inputCopy)
  assert.deepEqual(Object.keys(first[0]), ['at', 'cpu', 'memory', 'swap', 'load', 'rx', 'tx', 'read', 'write', 'latency', 'disk'])
  assert.deepEqual(JSON.parse(JSON.stringify(first[0])), { at: START, cpu: 20, memory: 30, swap: 0, load: 1, rx: 100, tx: 50, read: 200, write: 75, latency: 12, disk: 40 })
  assert.doesNotMatch(JSON.stringify(second), /private|10.0.0.1/)
})

test('10.2 series: null, missing, negative and nonnumeric values remain unknown, genuine zero remains zero', () => {
  const history = appendSample([], sample(0, { cpuPercent: null, memory: { percent: '' }, swap: { percent: false },
    loadavg: [NaN], network: { rxBps: -1, txBps: '0' }, disk: { readBps: Infinity, writeBps: 0, percent: 101 }, latencyMs: undefined }))
  for (const key of ['cpu', 'memory', 'swap', 'load', 'rx', 'tx', 'read', 'latency', 'disk']) assert.equal(history[0][key], null, key)
  assert.equal(history[0].write, 0)
  const zero = appendSample([], sample(0, { cpuPercent: 0 }))
  assert.deepEqual(line(zero).points, [[238, 50]])
})

test('10.2 series: retains at most 120 points and only the trailing 120 seconds', () => {
  let history = []
  for (let i = 0; i < 300; i++) history = appendSample(history, sample(i / 2), 500)
  assert.equal(history.length, 120)
  assert.equal(history[0].at, START + 90000)
  history = appendSample(history, sample(250), 500)
  assert.equal(history[0].at, START + 130000)
  assert.equal(history.at(-1).at, START + 250000)
  assert.ok(history.every(item => item.at >= START + 130000))
  history = appendSample(history, sample(500), 500)
  assert.equal(history.length, 1)
})

test('10.2 series: legacy missing timestamps use a deterministic interval clock', () => {
  const legacy = sample(0); delete legacy.sampledAt
  let history = appendSample(undefined, legacy, 5000)
  history = appendSample(history, legacy, 5000)
  assert.deepEqual(history.map(item => item.at), [0, 5000])
  assert.deepEqual(commands(line(history)), ['M', 'L'])
  assert.equal(appendSample([], legacy, NaN)[0].at, 0)
  assert.equal(appendSample(history, legacy, -1).at(-1).at, 7000)
})

test('10.2 series: real timestamps use a fixed two-minute horizontal scale and 2px padding', () => {
  let history = append([], 0)
  history = append(history, 60, { cpuPercent: 50 })
  history = append(history, 120, { cpuPercent: 100 })
  assert.deepEqual(line(history).points, [[2, 40.4], [120, 26], [238, 2]])
  const short = append(append([], 0), 2)
  assert.deepEqual(line(short).points, [[234.067, 40.4], [238, 40.4]])
})

test('10.2 series: pause, explicit gaps and a missing poll break paths without dropping retained history', () => {
  let history = append(append([], 0), 2)
  history = append(history, 4, {}, true)
  history = append(history, 6)
  history = append(history, 10)
  assert.equal(history.length, 5)
  assert.deepEqual(commands(line(history)), ['M', 'L', 'M', 'L', 'M'])
  const jitter = append(append([], 0), 3)
  assert.deepEqual(commands(line(jitter)), ['M', 'L'])
})

test('10.2 series: missing individual measurements break only their own line and expose isolated points', () => {
  let history = append([], 0)
  history = append(history, 2, { cpuPercent: null, network: { rxBps: null, txBps: 0 } })
  history = append(history, 4)
  const cpu = line(history)
  assert.deepEqual(commands(cpu), ['M', 'M'])
  assert.equal(cpu.points.length, 2)
  assert.deepEqual(commands(line(history, 'memory')), ['M', 'L', 'L'])
  assert.deepEqual(commands(line(history, 'rx')), ['M', 'M'])
  assert.deepEqual(commands(line(history, 'tx')), ['M', 'L', 'L'])
})

test('10.2 series: time rollback starts a new timeline; duplicate timestamps replace a point', () => {
  const first = append(append([], 0), 2)
  const replaced = append(first, 2, { cpuPercent: 60 })
  assert.equal(replaced.length, 2)
  assert.equal(replaced.at(-1).cpu, 60)
  assert.equal(first.at(-1).cpu, 20)
  assert.deepEqual(commands(line(replaced)), ['M', 'L'])
  const rolled = append(replaced, 1)
  assert.equal(rolled.length, 1)
  assert.equal(rolled[0].breakBefore, true)
  assert.equal(rolled[0].at, START + 1000)
})

test('10.2 series: reboot breaks every line, network counter reset breaks only its own line', () => {
  const first = append([], 0)
  const reboot = append(first, 2, { uptimeSeconds: 1 })
  for (const key of ['cpu', 'memory', 'rx', 'read']) assert.deepEqual(commands(line(reboot, key)), ['M', 'M'])
  const reset = append(first, 2, { network: { rxBps: 10, txBps: 20, rxBytes: 1, txBytes: 600 } })
  assert.deepEqual(commands(line(reset, 'rx')), ['M', 'M'])
  assert.deepEqual(commands(line(reset, 'tx')), ['M', 'L'])
  assert.deepEqual(commands(line(reset)), ['M', 'L'])
  const duplicate = append(reset, 2, { network: { rxBps: 10, txBps: 20, rxBytes: 1, txBytes: 600 } })
  assert.deepEqual(commands(line(duplicate, 'rx')), ['M', 'M'])
  const paused = append(first, 2, {}, true)
  assert.deepEqual(commands(line(append(paused, 2))), ['M', 'M'])
})

test('10.2 series: invalid timestamps never join traces; synthetic and real clocks do not mix', () => {
  const first = append([], 0)
  const invalid = appendSample(first, sample(2, { sampledAt: 'not-a-date' }), 2000)
  assert.equal(invalid.length, 1)
  assert.equal(invalid[0].at, START + 2000)
  assert.equal(invalid[0].breakBefore, true)
  const real = append(invalid, 4)
  assert.equal(real.length, 1)
  assert.equal(real[0].at, START + 4000)
})

test('10.2 series: grouped speeds share the same scale; percentages use an explicit fixed ceiling', () => {
  const history = append([], 0)
  const speeds = plotSeries(history, ['rx', 'tx'])
  assert.equal(speeds.max, 100)
  assert.deepEqual(speeds.lines.map(item => item.points), [[[238, 2]], [[238, 26]]])
  assert.equal(plotSeries(history, ['cpu', 'memory'], 100).max, 100)
  const empty = plotSeries([], ['rx', 'tx'])
  assert.equal(empty.max, 1)
  assert.deepEqual(empty.lines, [{ key: 'rx', path: '', points: [] }, { key: 'tx', path: '', points: [] }])
  const zeros = plotSeries([{ at: 0, rx: 0, tx: 0 }], ['rx', 'tx'])
  assert.equal(zeros.max, 1)
  assert.ok(zeros.lines.every(item => item.path === 'M238,50'))
})

test('10.2 series: invalid history and keys are harmless, old samples cannot affect scaling', () => {
  assert.deepEqual(plotSeries(null, ['__proto__', 'hostname']), { max: 1, lines: [] })
  const history = [{ at: START - 120001, cpu: 1000 }, { at: START - 2000, cpu: 10 }, { at: START, cpu: 20 }]
  const plotted = plotSeries(history, ['cpu', 'cpu'])
  assert.equal(plotted.max, 20)
  assert.equal(plotted.lines.length, 1)
  assert.equal(plotted.lines[0].points.length, 2)
  assert.equal(appendSample(null, null)[0].cpu, null)
  const failed = appendSample(append([], 0), sample(2, { available: false }))
  assert.equal(failed[1].cpu, null)
  assert.equal(failed[1].breakBefore, true)
  const noTime = sample(); delete noTime.sampledAt
  const overflow = appendSample([{ at: 8.64e15 }], noTime, Number.MAX_VALUE)
  assert.equal(overflow.length, 1)
  assert.equal(overflow[0].at, 0)
  assert.equal(overflow[0].breakBefore, true)
})
