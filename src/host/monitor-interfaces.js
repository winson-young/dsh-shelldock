import { validInterfaceName } from '../shared/monitor-interfaces.js'

export const INTERFACE_LIMITS = Object.freeze({ count: 256, lines: 4096, bytes: 256 * 1024, lineBytes: 512 })

// Parse the same /proc/net/dev frame as the legacy aggregate, retaining loopback.
// A bounded complete scan also finds duplicate names beyond the returned 256 rows.
export function parseInterfaces(lines, previous, at) {
  const empty = () => ({ interfaces: [], interfacesTruncated: true, baseline: null })
  if (lines.length > INTERFACE_LIMITS.lines) return empty()
  let bytes = 0
  for (const line of lines) {
    bytes += Buffer.byteLength(line, 'utf8') + 1
    if (bytes > INTERFACE_LIMITS.bytes) return empty()
  }
  const devices = new Map(), seen = new Set()
  let interfacesTruncated = false
  for (const line of lines) {
    const index = line.indexOf(':')
    if (index < 1) continue
    const name = line.slice(0, index).trim()
    if (!validInterfaceName(name)) continue
    if (seen.has(name)) { devices.delete(name); continue }
    seen.add(name)
    if (Buffer.byteLength(line, 'utf8') > INTERFACE_LIMITS.lineBytes) { interfacesTruncated = true; continue }
    const fields = line.slice(index + 1).trim().split(/\s+/)
    if (fields.length < 9 || fields.length > 16 || fields.some(value => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) continue
    if (devices.size >= INTERFACE_LIMITS.count) { interfacesTruncated = true; continue }
    devices.set(name, { rxBytes: Number(fields[0]), txBytes: Number(fields[8]) })
  }
  const elapsed = at - previous?.at
  const comparable = Number.isFinite(at) && Number.isFinite(elapsed) && elapsed > 0 && elapsed <= 30000
  const interfaces = [...devices].map(([name, counters]) => {
    const last = comparable ? previous.devices.get(name) : null
    const valid = last && counters.rxBytes >= last.rxBytes && counters.txBytes >= last.txBytes
    const rate = key => valid ? Math.round(100000 * (counters[key] - last[key]) / elapsed) / 100 : null
    return { name, ...counters, rxBps: rate('rxBytes'), txBps: rate('txBytes') }
  })
  return { interfaces, interfacesTruncated, baseline: { devices, at } }
}
