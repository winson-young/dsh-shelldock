// One bounded, read-only command on the session SSH connection. No daemon or extra login.
import net from 'node:net'
import { executeMonitor } from './monitor-exec.js'
import { EXTRA_MARKERS, extraSampleLines, parseExtras } from './monitor-extra.js'
import { parseInterfaces } from './monitor-interfaces.js'

export const MONITOR_DEFAULTS = Object.freeze({ timeoutMs: 10000, maxOutputBytes: 1024 * 1024, statIntervalMs: 80 })
const MAX_STAT_INTERVAL_MS = 250

export const MONITOR_MARKERS = Object.freeze({
  os: '__SHELLDOCK_MON_OS__',
  ...EXTRA_MARKERS,
  statA: '__SHELLDOCK_MON_STAT_A__',
  mem: '__SHELLDOCK_MON_MEM__',
  load: '__SHELLDOCK_MON_LOAD__',
  uptime: '__SHELLDOCK_MON_UPTIME__',
  host: '__SHELLDOCK_MON_HOST__',
  ips: '__SHELLDOCK_MON_IPS__',
  statB: '__SHELLDOCK_MON_STAT_B__',
  net: '__SHELLDOCK_MON_NET__',
  end: '__SHELLDOCK_MON_END__',
})

const MARKER_SECTIONS = new Map(Object.entries(MONITOR_MARKERS).map(([name, marker]) => [marker, name]))

function normalizeInterval(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return MONITOR_DEFAULTS.statIntervalMs
  return Math.min(MAX_STAT_INTERVAL_MS, Math.max(0, Math.round(n)))
}

/** 生成一次批量采样使用的 POSIX sh 脚本（供默认路径与测试检查）。 */
export function buildMonitorSampleCommand(statIntervalMs = MONITOR_DEFAULTS.statIntervalMs) {
  const delayMs = normalizeInterval(statIntervalMs)
  const m = MONITOR_MARKERS
  const lines = [
    'LC_ALL=C; export LC_ALL',
    `printf '\\n${m.os}\\n'; os=$(uname -s 2>/dev/null); printf '%s\\n' "$os"`,
    `case "$os" in Linux|'') ;; *) printf '\\n${m.end}\\n'; exit 0 ;; esac`,
    `printf '\\n${m.statA}\\n'; cat /proc/stat 2>/dev/null`,
    `printf '\\n${m.mem}\\n'; cat /proc/meminfo 2>/dev/null`,
    `printf '\\n${m.load}\\n'; cat /proc/loadavg 2>/dev/null`,
    `printf '\\n${m.uptime}\\n'; cat /proc/uptime 2>/dev/null`,
    `printf '\\n${m.host}\\n'; hostname 2>/dev/null || uname -n 2>/dev/null`,
    `printf '\\n${m.ips}\\n'; hostname -I 2>/dev/null`,
  ]
  if (delayMs > 0) lines.push(`sleep ${(delayMs / 1000).toFixed(3)} 2>/dev/null || :`)
  lines.push(
    `printf '\\n${m.statB}\\n'; cat /proc/stat 2>/dev/null`,
    `printf '\\n${m.net}\\n'; cat /proc/net/dev 2>/dev/null`,
    ...extraSampleLines(),
    `printf '\\n${m.end}\\n'`,
    'exit 0',
  )
  return lines.join('\n')
}

/* ------------------------------ 数值与解析 ------------------------------ */

function round2(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  const r = Math.round((n + Number.EPSILON) * 100) / 100
  return r === 0 ? 0 : r
}

function clampPercent(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return round2(Math.min(100, n))
}

function parseSections(stdout) {
  const sections = Object.fromEntries([...MARKER_SECTIONS.values()].map(name => [name, []]))
  let current = null
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const key = MARKER_SECTIONS.get(rawLine.trim())
    if (key === 'end') return sections
    if (key) { current = key; continue }
    if (current) sections[current].push(rawLine)
  }
  return null // A lost channel may contain a plausible but incomplete snapshot.
}

// /proc/stat：聚合行 cpu 给出 total/idle；cpuN 行数即逻辑核数。guest/guest_nice 已计入 user/nice，不重复相加。
function parseProcStat(lines) {
  let cpu = null
  let cpuCount = 0
  for (const raw of lines) {
    const match = /^cpu(\d*)\s+(.+)$/.exec(String(raw).trim())
    if (!match) continue
    const nums = match[2].trim().split(/\s+/).slice(0, 8).map(Number)
    if (nums.length < 4 || nums.some(n => !Number.isSafeInteger(n) || n < 0)) continue
    const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = nums
    const total = user + nice + system + idle + iowait + irq + softirq + steal
    const idleAll = idle + iowait
    if (match[1] === '') cpu = { total, idle: idleAll }
    else cpuCount += 1
  }
  return cpu ? { cpu, cpuCount: cpuCount || null } : null
}

function computeCpuPercent(previous, current) {
  if (!previous || !current) return null
  const totalDelta = current.total - previous.total
  const idleDelta = current.idle - previous.idle
  if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) return null
  return clampPercent(((totalDelta - idleDelta) / totalDelta) * 100)
}

// /proc/meminfo 单位 kB（×1024）；优先 MemAvailable，否则退回 MemFree + Buffers + Cached。
function parseMemory(lines) {
  const info = new Map()
  for (const raw of lines) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB$/.exec(raw.trim())
    if (match && Number.isSafeInteger(Number(match[2]) * 1024)) info.set(match[1], Number(match[2]) * 1024)
  }
  const usage = (total, free) => {
    const totalBytes = total ?? null
    const availableBytes = totalBytes != null && free != null ? Math.min(totalBytes, free) : null
    const usedBytes = availableBytes == null ? null : totalBytes - availableBytes
    const percent = totalBytes && usedBytes != null ? clampPercent(100 * usedBytes / totalBytes) : null
    return { totalBytes, availableBytes, usedBytes, percent }
  }
  const fallback = ['MemFree', 'Buffers', 'Cached'].map(key => info.get(key))
  const available = info.get('MemAvailable') ?? (fallback.every(Number.isFinite) ? fallback.reduce((a, b) => a + b) : null)
  return { memory: usage(info.get('MemTotal') || null, available), swap: usage(info.get('SwapTotal'), info.get('SwapFree')) }
}

// /proc/net/dev：排除 lo；每行 rx bytes 是第 1 列、tx bytes 是第 9 列。
function parseNetDev(lines, previous, at) {
  const devices = new Map()
  let rxBytes = 0, txBytes = 0, complete = true
  for (const line of lines) {
    const index = line.lastIndexOf(':')
    if (index < 1) continue
    const name = line.slice(0, index).trim()
    if (name === 'lo') continue
    const fields = line.slice(index + 1).trim().split(/\s+/)
    const rx = Number(fields[0]), tx = Number(fields[8])
    if (!name || devices.has(name) || ![rx, tx].every(n => Number.isSafeInteger(n) && n >= 0)) { complete = false; break }
    rxBytes += rx; txBytes += tx
    devices.set(name, { rx, tx })
  }
  const valid = complete && devices.size && Number.isSafeInteger(rxBytes) && Number.isSafeInteger(txBytes)
  const baseline = valid ? { devices, rxBytes, txBytes, at } : null
  // An interface reset can be masked by traffic on another one, so compare individually.
  const comparable = baseline && previous && at > previous.at && devices.size === previous.devices.size &&
    [...devices].every(([name, { rx, tx }]) => {
      const last = previous.devices.get(name)
      return last && rx >= last.rx && tx >= last.tx
    })
  const rate = key => comparable ? round2(1000 * (baseline[key] - previous[key]) / (at - previous.at)) : null
  const network = { rxBytes: baseline?.rxBytes ?? null, txBytes: baseline?.txBytes ?? null, rxBps: rate('rxBytes'), txBps: rate('txBytes') }
  return { network, baseline }
}

function numbers(lines, count) {
  const fields = lines.join(' ').trim().split(/\s+/)
  return Array.from({ length: count }, (_, i) => {
    const n = Number(fields[i])
    return /^\d+(?:\.\d+)?$/.test(fields[i]) && n <= Number.MAX_SAFE_INTEGER ? round2(n) : null
  })
}

function parseHostname(lines) {
  for (const raw of lines) {
    const text = String(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim()
    if (text) return text.slice(0, 255)
  }
  return ''
}

function parseIps(lines) {
  const ips = []
  const tokens = lines.join(' ').trim().split(/\s+/)
  for (const token of tokens) {
    if (!token) continue
    const bare = token.replace(/%.*$/, '')
    if (!net.isIP(token) && !net.isIP(bare)) continue
    if (!ips.includes(token)) ips.push(token)
    if (ips.length >= 64) break
  }
  return ips
}

/* ------------------------------ 错误与默认值 ------------------------------ */

function monitorError(code, message, status) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

function notConnectedError() {
  return monitorError('NOT_CONNECTED', '远端会话尚未连接，无法采集监控数据', 409)
}

function disposedError() {
  return monitorError('MONITOR_DISPOSED', '监控服务已释放，采样已取消', 503)
}

function unavailable(reason, sampledAt, retry = true) {
  return { available: false, reason, sampledAt, retry }
}

/* ------------------------------ 服务 ------------------------------ */

export function createMonitorService({
  connections,
  logger = null,
  execFactory = null,
  clock = () => Date.now(),
  timeoutMs = MONITOR_DEFAULTS.timeoutMs,
  maxOutputBytes = MONITOR_DEFAULTS.maxOutputBytes,
  statIntervalMs = MONITOR_DEFAULTS.statIntervalMs,
} = {}) {
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : MONITOR_DEFAULTS.timeoutMs
  const effectiveMaxBytes = Number.isFinite(Number(maxOutputBytes)) && Number(maxOutputBytes) > 0 ? Math.floor(Number(maxOutputBytes)) : MONITOR_DEFAULTS.maxOutputBytes
  const command = buildMonitorSampleCommand(statIntervalMs)

  const cache = new Map() // Only counter baselines, never command output or process lists.
  const inflight = new Map() // sessionId -> { task, controller }
  let disposed = false

  const warn = message => { try { logger?.warn?.(`shelldock monitor: ${message}`) } catch {} }

  const now = () => {
    try {
      const value = Number(clock())
      if (Number.isFinite(value) && Math.abs(value) <= 8.64e15) return value
    } catch {}
    return Date.now()
  }
  const sampledAtNow = () => new Date(now()).toISOString()

  const getClient = sessionId => {
    const client = typeof connections?.getSessionClient === 'function' ? connections.getSessionClient(sessionId) : null
    if (!client) throw notConnectedError()
    return client
  }

  const collect = async (sessionId, signal) => {
    const client = getClient(sessionId)
    if (typeof connections.isExecEnabled === 'function' && connections.isExecEnabled(sessionId) !== true) {
      cache.delete(sessionId)
      return unavailable('此主机的 exec 通道已关闭，监控已停用。请在连接编辑器中启用后重新连接。', sampledAtNow(), false)
    }
    const started = now()
    let result
    try {
      result = await executeMonitor(client, command, { timeoutMs: effectiveTimeout, maxOutputBytes: effectiveMaxBytes, signal, execFactory })
    } catch (error) {
      signal.throwIfAborted()
      cache.delete(sessionId)
      warn(`sample exec failed: ${error.code}`)
      if (error.code === 'MONITOR_UNSUPPORTED') return unavailable('远端采样失败：当前连接不支持远程命令执行', sampledAtNow(), false)
      const reason = error.code === 'MONITOR_TIMEOUT' ? `远端采样失败：远端采样超时（${effectiveTimeout}ms）` : '远端采样失败：请检查 SSH 执行权限和连接状态。'
      return unavailable(reason, sampledAtNow())
    }
    signal.throwIfAborted()
    const readAt = now()
    const sampledAt = new Date(readAt).toISOString()
    const previous = cache.get(sessionId)
    cache.delete(sessionId) // Errors and incomplete frames break the next rate interval.
    if (result.truncated) {
      warn(`sample output exceeded ${effectiveMaxBytes} bytes`)
      return unavailable(`远端采样输出超过 ${effectiveMaxBytes} 字节上限，已放弃本次采样`, sampledAt)
    }

    const sections = parseSections(result.stdout)
    if (!sections) return unavailable('未收到完整的 Linux 监控数据，请检查远端命令执行权限。', sampledAt)
    const os = sections.os[0]?.trim()
    if (os && os !== 'Linux') return unavailable('仅支持 Linux 主机监控。', sampledAt, false)
    const first = parseProcStat(sections.statA)
    const second = parseProcStat(sections.statB)
    const { memory, swap } = parseMemory(sections.mem)
    const loadavg = numbers(sections.load, 3)
    const [uptimeSeconds] = numbers(sections.uptime, 1)
    const prior = previous && readAt > previous.at && readAt - previous.at <= 30000 &&
      !(uptimeSeconds != null && previous.uptimeSeconds != null && uptimeSeconds < previous.uptimeSeconds) ? previous : null
    const { network, baseline: net } = parseNetDev(sections.net, prior?.net, readAt)
    const { interfaces, interfacesTruncated, baseline: devices } = parseInterfaces(sections.net, prior?.devices, readAt)
    const { disk, topMemory, baseline: io } = parseExtras(sections, prior?.io, readAt)
    if (!first && !second && memory.totalBytes == null && !net && !interfaces.length && uptimeSeconds == null && loadavg[0] == null && disk.totalBytes == null && !io && !topMemory?.length) {
      return unavailable('无法读取系统指标，请检查 /proc 访问权限和远端工具。', sampledAt)
    }
    const cpuCount = first?.cpuCount ?? second?.cpuCount ?? null
    const cpuPercent = prior?.cpu && prior.cpuCount === cpuCount && first
      ? computeCpuPercent(prior.cpu, first.cpu) : computeCpuPercent(first?.cpu, second?.cpu)
    cache.set(sessionId, { cpu: second?.cpu ?? first?.cpu, cpuCount, uptimeSeconds, net, devices, io, at: readAt })
    return {
      available: true, platform: 'linux', sampledAt, latencyMs: readAt >= started ? readAt - started : null,
      hostname: parseHostname(sections.host), ips: parseIps(sections.ips), uptimeSeconds, loadavg,
      cpuCount, cpuPercent, memory, swap, network, interfaces, interfacesTruncated, disk, topMemory,
    }
  }

  /** 采样指定会话；同一会话的并发调用共享同一次执行。 */
  const sample = sessionId => {
    if (disposed) return Promise.reject(disposedError())
    const running = inflight.get(sessionId)
    if (running) return running.task
    const controller = new AbortController()
    const task = collect(sessionId, controller.signal).finally(() => {
      if (inflight.get(sessionId)?.controller === controller) inflight.delete(sessionId)
    })
    inflight.set(sessionId, { task, controller })
    return task
  }

  const clearSession = sessionId => {
    cache.delete(sessionId)
    const running = inflight.get(sessionId)
    inflight.delete(sessionId)
    running?.controller.abort(notConnectedError())
  }

  /** 释放服务：取消进行中的采样（关闭通道）、清空缓存；之后 sample 会以 MONITOR_DISPOSED 拒绝。 */
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const { controller } of inflight.values()) controller.abort(disposedError())
    inflight.clear()
    cache.clear()
  }

  return { sample, dispose, clearSession }
}
