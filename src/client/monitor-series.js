// Session-local counters and interface rates; no host identity, processes or persistence.
const WINDOW_MS = 120000
const MAX_POINTS = 120
const DEFAULT_INTERVAL = 2000
const KEYS = ['cpu', 'memory', 'swap', 'load', 'rx', 'tx', 'read', 'write', 'latency', 'disk']
const baseline = Symbol('monitor numeric baseline')
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const percent = value => number(value) != null && value <= 100 ? value : null
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15
const round = value => Math.round(value * 1000) / 1000

/** Append one sample without changing either input. Missing legacy timestamps use a
 * deterministic clock (first point 0, then intervalMs), never the browser wall clock.
 * A clock rollback starts a new history; pauses/errors should pass breakBefore=true.
 */
export function appendSample(history = [], sample = {}, intervalMs = DEFAULT_INTERVAL, breakBefore = false) {
  const interval = number(intervalMs) > 0 ? intervalMs : DEFAULT_INTERVAL
  let records = Array.isArray(history) ? history.filter(item => item && timestamp(item.at)) : []
  const last = records.at(-1)
  const parsedAt = typeof sample?.sampledAt === 'string' ? Date.parse(sample.sampledAt) : NaN
  const timed = timestamp(parsedAt)
  const fallbackAt = last ? last.at + interval : 0
  const at = timed ? parsedAt : (timestamp(fallbackAt) ? fallbackAt : 0)
  const previous = last?.[baseline]
  const uptime = number(sample?.uptimeSeconds)
  const rxBytes = number(sample?.network?.rxBytes)
  const txBytes = number(sample?.network?.txBytes)
  const restarted = uptime != null && previous?.uptime != null && uptime < previous.uptime
  const clockChanged = previous && previous.timed !== timed
  const invalidTime = sample?.sampledAt != null && !timed
  const rollback = last && at < last.at
  if (rollback || clockChanged) records = []
  // Duplicate snapshots replace the latest point instead of drawing a vertical line.
  const duplicate = records.at(-1)?.at === at
  if (duplicate) records = records.slice(0, -1)
  const disconnected = Boolean(breakBefore || restarted || rollback || clockChanged || invalidTime ||
    last && at - last.at > interval * 1.75 || duplicate && last.breakBefore)
  const available = sample?.available !== false
  const value = (input, isPercent = false) => available ? (isPercent ? percent(input) : number(input)) : null
  const record = {
    at, cpu: value(sample?.cpuPercent, true), memory: value(sample?.memory?.percent, true),
    swap: value(sample?.swap?.percent, true), load: value(sample?.loadavg?.[0]),
    rx: value(sample?.network?.rxBps), tx: value(sample?.network?.txBps),
    read: value(sample?.disk?.readBps), write: value(sample?.disk?.writeBps),
    latency: value(sample?.latencyMs), disk: value(sample?.disk?.percent, true),
  }
  if (Array.isArray(sample?.interfaces)) {
    const interfaces = Object.create(null)
    for (const { name, rxBps, txBps } of sample.interfaces) {
      interfaces[name] = Object.freeze({ rx: value(rxBps), tx: value(txBps) })
    }
    record.interfaces = Object.freeze(interfaces)
  }
  if (disconnected || !available) record.breakBefore = true
  // Counter resets are local to their line. Missing metrics never break other lines.
  const breaks = ['rx', 'tx'].filter(key => {
    const current = key === 'rx' ? rxBytes : txBytes
    return Boolean(duplicate && previous?.breaks.includes(key) ||
      current != null && previous?.[key] != null && current < previous[key])
  })
  Object.defineProperty(record, baseline, { value: Object.freeze({ uptime, rx: rxBytes, tx: txBytes, timed, breaks: Object.freeze(breaks) }) })
  records = records.filter(item => item.at >= at - WINDOW_MS && item.at < at)
  return Object.freeze([...records.slice(1 - MAX_POINTS), Object.freeze(record)])
}

/** Shared zero-based Y scale; 2px padding on all sides of viewBox 0 0 240 52.
 * The latest timestamp is x=238, two minutes ago is x=2; Y ranges from 50 to 2.
 * points includes isolated readings so callers can draw a circle for an M-only path.
 */
export function plotSeries(history = [], keys = [], ceiling) {
  const selected = Array.isArray(keys) ? [...new Set(keys.filter(key => KEYS.includes(key)))] : []
  const records = Array.isArray(history) ? history.filter(item => item && timestamp(item.at)) : []
  const end = records.at(-1)?.at ?? 0
  const window = records.filter(item => item.at >= end - WINDOW_MS && item.at <= end)
  let max = number(ceiling) > 0 ? ceiling : 0
  if (!max) {
    for (const item of window) for (const key of selected) max = Math.max(max, number(item[key]) ?? 0)
    if (!max) max = 1
  }
  const lines = selected.map(key => {
    const points = [], commands = []
    let connected = false, previousAt = null
    for (const item of window) {
      const value = number(item[key])
      if (value == null) { connected = false; previousAt = item.at; continue }
      const x = round(238 - ((end - item.at) / WINDOW_MS) * 236)
      const y = round(50 - Math.min(1, value / max) * 48)
      const split = item.breakBefore || item[baseline]?.breaks.includes(key) || previousAt != null && item.at <= previousAt
      commands.push((connected && !split ? 'L' : 'M') + x + ',' + y)
      points.push([x, y])
      connected = true; previousAt = item.at
    }
    return { key, path: commands.join(' '), points }
  })
  return { max, lines }
}
