import { stripVTControlCharacters } from 'node:util'
import { executeMonitor } from './monitor-exec.js'
import { scanSecrets } from './storage-secrets.js'

const MAX_BYTES = 128 * 1024
const MAX_FIELD = 65536
const ENV_NAMES = new Set(['LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME', 'TZ', 'PATH', 'HOME', 'PWD', 'SHELL', 'TERM', 'COLORTERM', 'COLUMNS', 'LINES'])
// Conservative whole-command masking also covers quoted or joined argv values.
const SENSITIVE = /(?:pass(?:word|wd|phrase)?|pwd|cookie|auth(?:[:=\s]|$)|gh[pousr]_|github_pat_|sk-[a-z0-9_-]+|eyj[a-z0-9_-]+\.eyj|xox[baprs]-|(?:akia|asia)[a-z0-9]{16}|redis-cli.*\s-a(?:\s|=|[^\s])|secret|token|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|bearer|-----BEGIN[\s\S]*PRIVATE KEY|[a-z][a-z0-9+.-]*:\/\/[^\s/]*@|(?:^|\s)-(?:p|pw|H|u)(?:\s|=|[^\s]))/i

export function redactCommand(command) {
  if (typeof command !== 'string') return null
  const clean = stripVTControlCharacters(command).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  if (command.length > MAX_FIELD || SENSITIVE.test(command) || SENSITIVE.test(clean) || !scanSecrets(clean).clean) return '[REDACTED]'
  return clean
}

function error(code) {
  const errors = {
    PROCESS_GONE: [409, '进程已结束或身份已变化'],
    PROCESS_DENIED: [403, '无权限读取进程信息'],
    PROCESS_UNSUPPORTED: [501, '当前服务器不支持读取进程信息'],
    PROCESS_INVALID_OUTPUT: [502, '远端进程信息输出无效或不完整，请重试'],
  }
  const known = Object.hasOwn(errors, code)
  const [status, message] = known ? errors[code] : errors.PROCESS_INVALID_OUTPUT
  return Object.assign(new Error(message), { code: known ? code : 'PROCESS_INVALID_OUTPUT', status })
}

function validIdentity(pid, startTime) {
  return Number.isSafeInteger(pid) && pid > 0 && typeof startTime === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(startTime)
}

// Decode NUL-delimited /proc data remotely from decimal bytes: no NUL-awk
// extension, shell evaluation, temporary file, or unfiltered environ output.
const DECODE = [
  'function emit(k,v) { printf "%s%c%s%c", k,0,v,0 }',
  "function sensitive(v) { return tolower(v) ~ /([[:cntrl:]]|pass(word|wd|phrase)?|pwd|cookie|auth([:=[:space:]]|$)|gh[pousr]_|github_pat_|sk-[a-z0-9_-]+|eyj[a-z0-9_-]+[.]eyj|xox[baprs]-|(akia|asia)[a-z0-9]+|redis-cli.*[[:space:]]-a([[:space:]]|=|[^[:space:]])|secret|token|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|bearer|-----begin.*private key|(^|[[:space:]])-(p|pw|h|u)([[:space:]]|=|[^[:space:]]))/ || (index(v, \":\") && index(v, \"@\")) }",
  'function entry(v, n,p,value) {',
  '  if (mode == "command") { if (args++) command=command " "; command=command v; return }',
  '  p=index(v,"="); n=substr(v,1,p-1); value=substr(v,p+1)',
  '  if (!p || n !~ /^(LANG|LANGUAGE|LC_ALL|LC_CTYPE|LC_MESSAGES|LC_COLLATE|LC_MONETARY|LC_NUMERIC|LC_TIME|TZ|PATH|HOME|PWD|SHELL|TERM|COLORTERM|COLUMNS|LINES)$/ || seen[n]++ || length(value)>2048 || value ~ /[[:cntrl:]]/ || sensitive(value)) { filtered=1; return }',
  '  if (count++ >= 64) { filtered=1; truncated=1; return }',
  '  emit("env",v)',
  '}',
  '{ for(i=1;i<=NF;i++) {',
  '  if ($i == "FAILED") { failed=1; continue }',
  '  if (++bytes>65536) { truncated=1; continue }',
  '  if ($i == 0) { entry(value); value="" } else value=value sprintf("%c",$i)',
  '} }',
  'END {',
  '  if (length(value)) truncated=1',
  '  if (mode == "command") {',
  '    if (failed || truncated) emit("restricted","command")',
  '    else emit("command",sensitive(command) ? "[REDACTED]" : command)',
  '  } else {',
  '    if (failed) emit("restricted","environment"); else emit("environment","available")',
  '    emit("environmentFiltered",(filtered || truncated) ? "1" : "0")',
  '  }',
  '  if (truncated) emit("truncated","1")',
  '}',
].join('\n')

function commandFor(pid, startTime) {
  return [
    "LC_ALL=C; export LC_ALL; set -f",
    "{",
    "printf 'SDPD1\\000'",
    "emit() { printf '%s\\000%s\\000' \"$1\" \"$2\"; }",
    "fail() { emit error \"$1\"; printf 'END\\000'; exit 0; }",
    "[ \"$(uname -s)\" = Linux ] && [ -d /proc/self ] || fail PROCESS_UNSUPPORTED",
    "for tool in head od awk readlink; do command -v \"$tool\" >/dev/null || fail PROCESS_UNSUPPORTED; done",
    "pid=@PID@; expected=@START@; base=/proc/@PID@",
    "identity() {",
    "  [ -d \"$base\" ] || fail PROCESS_GONE",
    "  [ -r \"$base/stat\" ] || fail PROCESS_DENIED",
    "  stat=$(head -c 8193 \"$base/stat\") || fail PROCESS_DENIED",
    "  [ ${#stat} -le 8192 ] || fail PROCESS_INVALID_OUTPUT",
    "  case \"$stat\" in \"$pid (\"*\") \"*) ;; *) fail PROCESS_INVALID_OUTPUT ;; esac",
    "  rest=${stat##*) }; set -- $rest; [ \"$#\" -ge 20 ] || fail PROCESS_INVALID_OUTPUT",
    "  shift 19; current=$1",
    "  case \"$current\" in \"\"|*[!0-9]*) fail PROCESS_INVALID_OUTPUT ;; esac",
    "  [ \"$current\" = \"$expected\" ] || fail PROCESS_GONE",
    "}",
    "identity; emit pid \"$pid\"; emit startTime \"$current\"",
    "name=${stat#*(}; name=${name%)*}; emit name \"$name\"",
    "user=$(ps -p \"$pid\" -o user=) || user=",
    "if [ -n \"$user\" ]; then emit user \"$user\"; else",
    "  user=$(awk '$1==\"Uid:\" { print $2; exit }' \"$base/status\")",
    "  if [ -n \"$user\" ]; then emit user \"$user\"; else emit restricted user; fi",
    "fi",
    "for field in exe cwd; do",
    "  value=$(readlink \"$base/$field\")",
    "  if [ \"$?\" = 0 ]; then emit \"$field\" \"$value\"; else emit restricted \"$field\"; fi",
    "done",
    "for field in cmdline environ; do",
    "  if [ \"$field\" = cmdline ]; then mode=command; else mode=environment; fi",
    "  if [ -r \"$base/$field\" ]; then",
    "    { od -An -v -tu1 -N65537 \"$base/$field\" || printf 'FAILED\\n'; } | awk -v mode=\"$mode\" '@DECODE@'",
    "  else emit restricted \"$mode\"; fi",
    "done",
    "identity; emit endStartTime \"$current\"; printf 'END\\000'",
    "} 2>/dev/null",
  ].join('\n').replaceAll('@PID@', String(pid)).replaceAll('@START@', startTime).replace('@DECODE@', DECODE)
}

function clean(value) {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
}

function parse(stdout, pid, startTime) {
  const pieces = stdout.split('\0')
  if (pieces.shift() !== 'SDPD1' || pieces.pop() !== '' || pieces.pop() !== 'END' || pieces.length % 2) throw error('PROCESS_INVALID_OUTPUT')
  const fields = new Map(), restricted = new Set(), environment = [], envNames = new Set()
  let truncated = false, environmentFiltered = false
  for (let i = 0; i < pieces.length; i += 2) {
    const key = pieces[i], value = pieces[i + 1]
    if (value.length > MAX_FIELD) throw error('PROCESS_INVALID_OUTPUT')
    if (key === 'error') throw error(value)
    if (key === 'restricted') {
      if (!['user', 'name', 'command', 'exe', 'cwd', 'environment'].includes(value)) throw error('PROCESS_INVALID_OUTPUT')
      restricted.add(value); continue
    }
    if (key === 'truncated' || key === 'environmentFiltered') {
      if (value !== '0' && value !== '1') throw error('PROCESS_INVALID_OUTPUT')
      if (key === 'truncated') truncated ||= value === '1'
      else environmentFiltered ||= value === '1'
      continue
    }
    if (key === 'env') {
      const at = value.indexOf('='), name = value.slice(0, at), raw = value.slice(at + 1)
      if (at < 1 || !ENV_NAMES.has(name) || envNames.has(name) || raw.length > 2048 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw) || SENSITIVE.test(raw)) { environmentFiltered = true; continue }
      if (environment.length >= 64) { truncated = true; environmentFiltered = true; continue }
      envNames.add(name); environment.push({ name, value: raw }); continue
    }
    if (!['pid', 'startTime', 'endStartTime', 'user', 'name', 'command', 'exe', 'cwd', 'environment'].includes(key) || fields.has(key)) throw error('PROCESS_INVALID_OUTPUT')
    fields.set(key, value)
  }
  if (fields.get('pid') !== String(pid)) throw error('PROCESS_INVALID_OUTPUT')
  if (!fields.has('startTime') || !fields.has('endStartTime')) throw error('PROCESS_INVALID_OUTPUT')
  if (fields.get('startTime') !== startTime || fields.get('endStartTime') !== startTime) throw error('PROCESS_GONE')
  const detail = { pid, startTime }
  for (const key of ['user', 'name', 'command', 'exe', 'cwd']) {
    if (!fields.has(key) && !restricted.has(key)) throw error('PROCESS_INVALID_OUTPUT')
    detail[key] = restricted.has(key) ? null : key === 'command' ? redactCommand(fields.get(key)) : clean(fields.get(key))
    if (key === 'user' && detail[key] !== null) detail[key] = detail[key].trim() || null
  }
  if (!restricted.has('environment') && fields.get('environment') !== 'available') throw error('PROCESS_INVALID_OUTPUT')
  detail.environment = restricted.has('environment') ? null : environment
  detail.environmentFiltered = environmentFiltered
  detail.restricted = [...restricted]
  detail.truncated = truncated
  return detail
}

export async function readProcessDetail(client, identity, signal) {
  const { pid, startTime } = identity || {}
  if (!validIdentity(pid, startTime)) throw error('PROCESS_INVALID_OUTPUT')
  let result
  try {
    result = await executeMonitor(client, commandFor(pid, startTime), { signal, timeoutMs: 10_000, maxOutputBytes: MAX_BYTES })
  } catch (cause) {
    if (signal?.aborted) throw signal.reason
    if (cause?.code === 'MONITOR_TIMEOUT') throw cause
    throw error(cause?.code === 'MONITOR_UNSUPPORTED' ? 'PROCESS_UNSUPPORTED' : 'PROCESS_DENIED')
  }
  if (result.truncated) throw error('PROCESS_INVALID_OUTPUT')
  return parse(result.stdout, pid, startTime)
}
