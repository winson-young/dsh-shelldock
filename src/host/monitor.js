/**
 * ShellDock 远端会话监控采样。
 *
 * 每次采样只通过一条 exec 通道运行一段 POSIX sh 脚本，批量读取 /proc 指标：
 *   - /proc/stat 读取两次（间隔极短，默认 80ms，上限 250ms），用于计算 CPU 增量；
 *   - /proc/meminfo、/proc/loadavg、/proc/uptime、/proc/net/dev；
 *   - hostname 与 hostname -I。
 * 同一会话的 CPU/网络基线会被缓存；并发调用同一会话共享同一次采样。
 * 非 Linux 或远端命令失败时返回 available:false 的安全默认值，只有未连接或服务已释放才抛错。
 */
import net from 'node:net'
import { releaseIdleDirectory } from './directory-channel.js'

export const MONITOR_DEFAULTS = Object.freeze({ timeoutMs: 8000, maxOutputBytes: 1024 * 1024, statIntervalMs: 80 })
const MAX_STAT_INTERVAL_MS = 250

export const MONITOR_MARKERS = Object.freeze({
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

const MARKER_SECTIONS = new Map([
  [MONITOR_MARKERS.statA, 'statA'],
  [MONITOR_MARKERS.mem, 'mem'],
  [MONITOR_MARKERS.load, 'load'],
  [MONITOR_MARKERS.uptime, 'uptime'],
  [MONITOR_MARKERS.host, 'host'],
  [MONITOR_MARKERS.ips, 'ips'],
  [MONITOR_MARKERS.statB, 'statB'],
  [MONITOR_MARKERS.net, 'net'],
  [MONITOR_MARKERS.end, 'end'],
])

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
  const sections = { statA: [], mem: [], load: [], uptime: [], host: [], ips: [], statB: [], net: [] }
  let current = null
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const key = MARKER_SECTIONS.get(rawLine.trim())
    if (key) { current = key === 'end' ? null : key; continue }
    if (current) sections[current].push(rawLine)
  }
  return sections
}

// /proc/stat：聚合行 cpu 给出 total/idle；cpuN 行数即逻辑核数。guest/guest_nice 已计入 user/nice，不重复相加。
function parseProcStat(lines) {
  let cpu = null
  let cpuCount = 0
  for (const raw of lines) {
    const match = /^cpu(\d*)\s+(.+)$/.exec(String(raw).trim())
    if (!match) continue
    const nums = match[2].trim().split(/\s+/).slice(0, 8).map(Number)
    if (nums.length < 4 || nums.some(n => !Number.isFinite(n) || n < 0)) continue
    const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = nums
    const total = user + nice + system + idle + iowait + irq + softirq + steal
    const idleAll = idle + iowait
    if (match[1] === '') cpu = { total, idle: idleAll }
    else cpuCount += 1
  }
  return cpu ? { cpu, cpuCount } : null
}

function computeCpuPercent(previous, current) {
  if (!previous || !current) return 0
  const totalDelta = current.total - previous.total
  if (!(totalDelta > 0)) return 0
  const idleDelta = Math.min(totalDelta, Math.max(0, current.idle - previous.idle))
  return clampPercent(((totalDelta - idleDelta) / totalDelta) * 100)
}

// /proc/meminfo 单位 kB（×1024）；优先 MemAvailable，否则退回 MemFree + Buffers + Cached。
function parseMemory(lines) {
  const info = new Map()
  for (const raw of lines) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(String(raw).trim())
    if (!match) continue
    const kb = Number(match[2])
    if (Number.isFinite(kb) && kb >= 0) info.set(match[1], kb)
  }
  const toBytes = kb => (Number.isFinite(kb) && kb > 0 ? Math.round(kb) * 1024 : 0)
  const totalBytes = toBytes(info.get('MemTotal') ?? 0)
  const availableKb = info.has('MemAvailable')
    ? info.get('MemAvailable')
    : (info.get('MemFree') ?? 0) + (info.get('Buffers') ?? 0) + (info.get('Cached') ?? 0)
  const availableBytes = Math.min(totalBytes, toBytes(availableKb))
  const usedBytes = Math.max(0, totalBytes - availableBytes)
  const percent = totalBytes > 0 ? clampPercent((usedBytes / totalBytes) * 100) : 0
  return { totalBytes, availableBytes, usedBytes, percent }
}

// /proc/net/dev：排除 lo；每行 rx bytes 是第 1 列、tx bytes 是第 9 列。
function parseNetDev(lines) {
  let rxBytes = 0
  let txBytes = 0
  let seen = false
  for (const raw of lines) {
    const at = raw.indexOf(':')
    if (at < 0) continue
    const iface = raw.slice(0, at).trim()
    if (!iface || iface === 'lo') continue
    const cols = raw.slice(at + 1).trim().split(/\s+/).map(Number)
    if (cols.length < 9 || !Number.isFinite(cols[0]) || !Number.isFinite(cols[8])) continue
    if (cols[0] < 0 || cols[8] < 0) continue
    rxBytes += cols[0]
    txBytes += cols[8]
    seen = true
  }
  return { rxBytes: Math.round(rxBytes), txBytes: Math.round(txBytes), seen }
}

function parseLoadavg(lines) {
  const text = lines.join(' ').trim()
  const nums = text ? text.split(/\s+/).slice(0, 3).map(Number) : []
  const out = []
  for (let i = 0; i < 3; i += 1) {
    const n = nums[i]
    out.push(Number.isFinite(n) && n > 0 ? round2(n) : 0)
  }
  return out
}

function parseUptime(lines) {
  const first = lines.join(' ').trim().split(/\s+/)[0]
  const n = Number(first)
  return Number.isFinite(n) && n > 0 ? round2(n) : 0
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

function unavailable(reason, sampledAt) {
  return {
    available: false,
    reason,
    platform: 'unknown',
    hostname: '',
    ips: [],
    cpuCount: 0,
    cpuPercent: 0,
    loadavg: [0, 0, 0],
    memory: { totalBytes: 0, availableBytes: 0, usedBytes: 0, percent: 0 },
    network: { rxBytes: 0, txBytes: 0, rxBps: 0, txBps: 0 },
    uptimeSeconds: 0,
    sampledAt,
  }
}

/* ------------------------------ 默认 exec 通道 ------------------------------ */

/**
 * 通过 ssh2 风格的 client.exec(command, cb) 采集 stdout。
 * - stdout 上限 maxOutputBytes（超出后截断并标记 truncated）；
 * - 处理 channel/stdout 的 error 与 close；超时/abort 时关闭通道并 reject；
 * - 只监听 exec 返回的 stream，不触碰 client 上已有的监听器。
 */
function execOnClient(client, command, { timeoutMs, maxOutputBytes, signal }) {
  return new Promise((resolve, reject) => {
    if (!client || typeof client.exec !== 'function') {
      reject(monitorError('MONITOR_UNSUPPORTED', '当前连接不支持远程命令执行', 501))
      return
    }
    let settled = false
    let channel = null
    let timer = null
    const chunks = []
    let bytes = 0
    let truncated = false

    const onAbort = () => finish(disposedError())

    function release() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener?.('abort', onAbort)
      try { channel?.close?.() } catch {}
      try { if (typeof channel?.destroy === 'function' && !channel.destroyed) channel.destroy() } catch {}
    }

    function finish(error, value) {
      if (settled) return
      settled = true
      release()
      if (error) reject(error)
      else resolve(value)
    }

    function succeed() {
      finish(null, { stdout: Buffer.concat(chunks, bytes).toString('utf8'), truncated })
    }

    function fail(error) {
      finish(monitorError('MONITOR_EXEC_FAILED', `远端采样执行失败：${error?.message || error || '未知错误'}`, 502))
    }

    if (signal) {
      if (signal.aborted) { reject(disposedError()); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    timer = setTimeout(() => finish(monitorError('MONITOR_TIMEOUT', `远端采样超时（${timeoutMs}ms）`, 504)), timeoutMs)

    function attach(stream) {
      if (!stream || typeof stream.on !== 'function') return
      if (settled) { try { stream.close?.() } catch {}; return }
      if (channel) return
      channel = stream
      const stdout = stream.stdout || stream
      stream.on?.('error', fail)
      stream.on?.('close', succeed)
      if (stdout !== stream) {
        stdout.on?.('error', fail)
        stdout.on?.('close', succeed)
      }
      // 兼容两种流形态：channel.stdout 子流，或 channel 自身直接产出数据。
      stdout.on?.('data', chunk => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
        if (bytes + buf.length > maxOutputBytes) {
          const remain = Math.max(0, maxOutputBytes - bytes)
          if (remain > 0) { chunks.push(buf.subarray(0, remain)); bytes += remain }
          truncated = true
          return
        }
        chunks.push(buf)
        bytes += buf.length
      })
      if (stream.stderr && stream.stderr !== stream && stream.stderr !== stdout) {
        stream.stderr.on?.('error', () => {})
        stream.stderr.on?.('data', () => {})
      }
    }

    try {
      // ssh2 1.x: exec() 返回的是 Client 自身（EventEmitter），真正的 exec 通道只通过回调交付。
      // 仅以回调参数为准；若回调同步交付则 attach 会立即绑定，返回的 Client 不可误当通道。
      const onOpen = (error, stream) => {
        if (error) { fail(error); return }
        attach(stream)
      }
      client.exec(command, (error, stream) => {
        // Periodic samples should not evict the directory channel on every tick.
        // A numeric ssh2 OPEN_FAILURE means the server never started this command.
        if (!settled && Number.isInteger(error?.reason) && releaseIdleDirectory(client)) {
          try { client.exec(command, onOpen) } catch (retryError) { fail(retryError) }
          return
        }
        onOpen(error, stream)
      })
    } catch (error) {
      fail(error)
    }
  })
}

function normalizeExecResult(result) {
  if (typeof result === 'string') return { stdout: result, truncated: false }
  if (Buffer.isBuffer(result)) return { stdout: result.toString('utf8'), truncated: false }
  const stdout = result?.stdout
  const text = typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : ''
  return { stdout: text, truncated: result?.truncated === true }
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

  const cache = new Map() // sessionId -> { cpu: {total, idle}, net: {rxBytes, txBytes, at} }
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

  const raceAbort = (promise, signal) => {
    if (signal.aborted) return Promise.reject(disposedError())
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(disposedError())
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  const execCommand = (client, text, signal) => {
    if (typeof execFactory === 'function') {
      // 测试注入：(client, command) => Promise<{stdout, stderr?}>
      const pending = Promise.resolve().then(() => {
        signal.throwIfAborted()
        return execFactory(client, text)
      }).then(normalizeExecResult)
      return raceAbort(pending, signal)
    }
    return execOnClient(client, text, { timeoutMs: effectiveTimeout, maxOutputBytes: effectiveMaxBytes, signal })
  }

  const collect = async (sessionId, signal) => {
    const client = getClient(sessionId)
    if (typeof connections.isExecEnabled === 'function' && connections.isExecEnabled(sessionId) !== true) {
      return unavailable('此主机的 exec 通道已关闭，监控已停用。请在连接编辑器中启用后重新连接。', sampledAtNow())
    }
    let result
    try {
      result = await execCommand(client, command, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'MONITOR_DISPOSED') throw error
      warn(`sample exec failed: ${error?.message || error}`)
      return unavailable(`远端采样失败：${error?.message || error || '未知错误'}`, sampledAtNow())
    }
    signal.throwIfAborted()

    const readAt = now()
    const sampledAt = new Date(readAt).toISOString()
    if (result.truncated) {
      warn(`sample output exceeded ${effectiveMaxBytes} bytes`)
      return unavailable(`远端采样输出超过 ${effectiveMaxBytes} 字节上限，已放弃本次采样`, sampledAt)
    }

    const sections = parseSections(result.stdout)
    const first = parseProcStat(sections.statA)
    if (!first) return unavailable('无法读取 /proc/stat，远端主机可能不是 Linux', sampledAt)
    const second = parseProcStat(sections.statB)
    const memory = parseMemory(sections.mem)
    const netNow = parseNetDev(sections.net)
    const loadavg = parseLoadavg(sections.load)
    const uptimeSeconds = parseUptime(sections.uptime)
    const hostname = parseHostname(sections.host)
    const ips = parseIps(sections.ips)

    const previous = cache.get(sessionId)
    let cpuPercent = 0
    let cpuBaseline = first.cpu
    if (previous?.cpu) {
      // 后续采样：与上次脚本末尾的累计值差分，覆盖两次采样之间的整段区间。
      cpuPercent = computeCpuPercent(previous.cpu, first.cpu)
      if (second) cpuBaseline = second.cpu
    } else if (second) {
      // 首次采样：使用同一次脚本内间隔极短的两次 /proc/stat 读数。
      cpuPercent = computeCpuPercent(first.cpu, second.cpu)
      cpuBaseline = second.cpu
    }

    let rxBps = 0
    let txBps = 0
    let netBaseline = previous?.net || null
    if (previous?.net) {
      const elapsedMs = readAt - previous.net.at
      if (elapsedMs > 0) {
        const seconds = elapsedMs / 1000
        // 计数器回绕/接口消失导致的负增量按 0 处理。
        rxBps = round2(Math.max(0, netNow.rxBytes - previous.net.rxBytes) / seconds)
        txBps = round2(Math.max(0, netNow.txBytes - previous.net.txBytes) / seconds)
        if (netNow.seen) netBaseline = { rxBytes: netNow.rxBytes, txBytes: netNow.txBytes, at: readAt }
      }
    } else if (netNow.seen) {
      // 首次采样没有速率基线，本次速率保持 0。
      netBaseline = { rxBytes: netNow.rxBytes, txBytes: netNow.txBytes, at: readAt }
    }
    cache.set(sessionId, { cpu: cpuBaseline, net: netBaseline })

    return {
      available: true,
      platform: 'linux',
      hostname,
      ips,
      cpuCount: first.cpuCount,
      cpuPercent,
      loadavg,
      memory,
      network: { rxBytes: netNow.rxBytes, txBytes: netNow.txBytes, rxBps, txBps },
      uptimeSeconds,
      sampledAt,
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
