import { isIP } from 'node:net'
import { stripVTControlCharacters } from 'node:util'
import { executeMonitor } from './monitor-exec.js'
import { parseExtras } from './monitor-extra.js'

const BEGIN = '__SHELLDOCK_SYSTEM_BEGIN__'
const END = '__SHELLDOCK_SYSTEM_END__'

// Static POSIX sh only. Read os-release as data, never as shell code. Keep
// CPU flags, serials, command lines and other unrelated fields off the wire.
const COMMAND = [
  'LC_ALL=C; export LC_ALL',
  '{',
  `printf '\\n${BEGIN}\\n'`,
  `printf 'hostname=%s\\n' "$(hostname || uname -n)"`,
  `printf 'kernel=%s\\n' "$(uname -r)"`,
  `printf 'arch=%s\\n' "$(uname -m)"`,
  `awk '/^(PRETTY_NAME|NAME)=/ {print}' /etc/os-release`,
  `awk '
  /^processor[[:space:]]*:[[:space:]]*[0-9]+[[:space:]]*$/ { count++ }
  /^(model name|Processor|cpu model|CPU model)[[:space:]]*:/ && !model {
    sub(/^[^:]+:[[:space:]]*/, ""); model=$0
  }
  END { if (model) print "cpuModel=" model; if (count) print "cpuCount=" count }
  ' /proc/cpuinfo`,
  `awk '/^MemTotal:/ && $3 == "kB" {print "memoryKiB=" $2; exit}' /proc/meminfo`,
  `awk 'NR == 1 {print "uptime=" $1}' /proc/uptime`,
  'ips=$(hostname -I) || ips=',
  `if [ -n "$ips" ]; then printf 'ips=%s\\n' "$ips"; else`,
  `  ip addr show | awk '$1 ~ /^inet6?$/ && !/scope host/ {split($2, a, "/"); print "ip=" a[1]}'`,
  'fi',
  `df -Pk / | awk 'NR > 1 && NF >= 6 && $NF == "/" {print "fs=" $(NF-4), $(NF-3), $(NF-2), $(NF-1); exit}'`,
  `printf '${END}\\n'`,
  '} 2>/dev/null',
].join('\n')

function invalid() {
  return Object.assign(new Error('远端系统信息输出无效或不完整，请重试'), { status: 502, code: 'MONITOR_INVALID_OUTPUT' })
}

function text(value) {
  const clean = stripVTControlCharacters(value || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
  return clean && clean.length <= 256 ? clean : null
}

function releaseName(value) {
  const name = text(value)
  if (name?.startsWith('"') && name.endsWith('"')) return text(name.slice(1, -1).replace(/\\(["\\$`])/g, '$1'))
  if (name?.startsWith("'") && name.endsWith("'")) return text(name.slice(1, -1))
  return name
}

function positive(value, scale = 1) {
  if (!/^\d+$/.test(value)) return null
  const n = Number(value) * scale
  return n > 0 && Number.isSafeInteger(n) ? n : null
}

function parseSystemInfo(stdout) {
  const lines = stdout.split(/\r?\n/)
  const start = lines.indexOf(BEGIN), end = lines.indexOf(END)
  if (start < 0 || end <= start) throw invalid()
  const fields = Object.create(null)
  const ips = new Set()
  for (const line of lines.slice(start + 1, end)) {
    const i = line.indexOf('=')
    if (i < 1) throw invalid()
    const key = line.slice(0, i), value = line.slice(i + 1)
    if (key === 'ip' || key === 'ips') {
      for (const token of value.split(/\s+/)) {
        if (ips.size >= 64) break
        if (token.length <= 45 && isIP(token) && !token.includes('%')) ips.add(token)
      }
    } else {
      if (key in fields) throw invalid()
      fields[key] = value
    }
  }
  // Match the dashboard’s root filesystem units and signed free-space handling.
  const { totalBytes, usedBytes, availableBytes, percent } = parseExtras({ fs: [fields.fs] }).disk
  const uptime = /^\d+(?:\.\d+)?$/.test(fields.uptime) ? Number(fields.uptime) : null
  const info = {
    hostname: text(fields.hostname),
    os: releaseName(fields.PRETTY_NAME) || releaseName(fields.NAME),
    kernel: text(fields.kernel), arch: text(fields.arch),
    cpuModel: text(fields.cpuModel), cpuCount: positive(fields.cpuCount),
    memoryBytes: positive(fields.memoryKiB, 1024),
    uptimeSeconds: uptime !== null && uptime <= Number.MAX_SAFE_INTEGER ? Math.floor(uptime) : null,
    disk: totalBytes === null ? null : { totalBytes, usedBytes, availableBytes, percent },
  }
  if (!ips.size && Object.values(info).every(value => value === null)) throw invalid()
  return { ...info, ips: [...ips] }
}

export async function readSystemInfo(client, signal) {
  const result = await executeMonitor(client, COMMAND, { signal, timeoutMs: 10_000, maxOutputBytes: 64 * 1024 })
  if (result.truncated) throw invalid()
  return parseSystemInfo(result.stdout)
}
