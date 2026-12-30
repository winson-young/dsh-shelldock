import { stripVTControlCharacters } from 'node:util'
import { executeMonitor } from './monitor-exec.js'
import { redactCommand } from './process-detail.js'

const BEGIN = '__SHELLDOCK_PROCESS_LIST_BEGIN__'
const END = '__SHELLDOCK_PROCESS_LIST_END__'
const MAX_ROWS = 2048
const MAX_GAP_SECONDS = 15
const baselines = new WeakMap()

// Snapshot the glob before starting the pipeline. None of our ps/ls/awk
// helpers can enter the snapshot. Only fixed commands, never process text,
// reach a shell. One awk reads procfs directly even on large hosts.
const COMMAND = String.raw`
LC_ALL=C; export LC_ALL
{
printf '\n${BEGIN}\n'
os=$(uname -s) || read -r os < /proc/sys/kernel/ostype
if [ "$os" != Linux ]; then
  echo UNSUPPORTED
elif ! command -v awk >/dev/null; then
  echo NO_AWK
else
  hz=$(getconf CLK_TCK) || hz=
  read -r uptime rest < /proc/uptime || uptime=
  set -- /proc/[0-9]*
  printf '%s\n' "$@" | awk -v self="$$" -v hz="$hz" -v uptime="$uptime" '
  function clean(s, max) {
    gsub(/[[:cntrl:]]/, " ", s)
    if (length(s) > max) { cut=1; return substr(s,1,max) }
    return s
  }
  function command(s,    lower) {
    lower=tolower(s)
    if (lower ~ /pass|pwd|secret|token|(api|access|private|client)[_ -]?key|auth(orization)?[^a-z]|bearer|credential|cookie|(^|[[:space:]])-[phu]./ ||
        lower ~ /:\/\/[^ ]*@|gh[pousr]_|github_pat_|sk-[a-z0-9_-]+|eyj[^ ]+\.eyj|akia[a-z0-9]+/ ||
        lower ~ /(^|[ \/])(mysql|mariadb|redis-cli|curl|wget|unzip|7z)[^ ]* .*-[apuy]/) return "[REDACTED]"
    return clean(s,1024)
  }
  function stat(pid,    path,s,n,part,extra) {
    path="/proc/" pid "/stat"
    n=(getline s < path)
    if (n == 1 && (getline extra < path) > 0) n=0
    close(path)
    if (n != 1 || !match(s, /^[0-9]+ [(].*[)] /)) return ""
    name[pid]=clean(substr(s,length(pid)+3,RLENGTH-length(pid)-4),128)
    if (split(substr(s,RLENGTH+1),part," ") < 22) return ""
    ut[pid]=part[12]; st[pid]=part[13]
    return part[20]
  }
  function status(pid,    path,s,part) {
    path="/proc/" pid "/status"
    while ((getline s < path) > 0) {
      split(s,part," ")
      if (part[1]=="Uid:" && user[pid]=="") user[pid]=part[3]
      if (part[1]=="VmRSS:" && part[3]=="kB") { rss[pid]=part[2]; break }
    }
    close(path)
  }
  function snapshot(cmd,full,    s,part,pid,found) {
    while ((cmd | getline s) > 0) {
      split(s,part," "); pid=part[1]
      if (!(pid in start)) continue
      if (index(s,"${BEGIN}")) { helper[pid]=1; continue }
      found=1; user[pid]=clean(part[2],64)
      if (full) { rss[pid]=part[3]; cpu[pid]=part[4] }
      sub(/^[ ]*[^ ]+[ ]+[^ ]+[ ]*/,"",s)
      if (full) sub(/^[^ ]+[ ]+[^ ]+[ ]*/,"",s)
      if (s !~ /^\[.*\]( <defunct>)?$/) args[pid]=command(s)
    }
    close(cmd)
    return found
  }
  BEGIN { OFS="\t" }
  /^\/proc\/[0-9]+$/ {
    pid=substr($0,7)
    if (pid == self) next
    if (count >= ${MAX_ROWS}) { cut=1; exit }
    ids[++count]=pid; start[pid]=stat(pid)
  }
  END {
    if (snapshot("LC_ALL=C.UTF-8 COLUMNS=1536 ps -e -o pid=,user:48=,rss=,pcpu=,args=",1)) mode="ps"
    else if (snapshot("ps -o pid,user,args",0)) mode="busybox"
    else mode="proc"
    cmd="LC_ALL=C.UTF-8 ls -ldnq /proc/[0-9]*/exe"
    if (mode == "busybox") sub(/-ldnq/, "-ldn", cmd)
    while ((cmd | getline s) > 0) {
      if (!match(s,/ \/proc\/[0-9]+\/exe -> \//)) continue
      pid=substr(s,RSTART+7,RLENGTH-16)
      if (pid in start) exe[pid]=clean(substr(s,RSTART+RLENGTH-1),512)
    }
    close(cmd)
    print "M",uptime,hz,mode
    for (i=1;i<=count;i++) {
      pid=ids[i]
      if (pid in helper) continue
      if (user[pid]=="" || rss[pid]=="") status(pid)
      if (stat(pid) != start[pid]) continue
      if (start[pid]=="" && user[pid]=="" && args[pid]=="") continue
      print "P",pid,start[pid],ut[pid],st[pid],user[pid],rss[pid],cpu[pid],name[pid],exe[pid],args[pid]
    }
    if (cut) print "T"
  }'
fi
printf '${END}\n'
} 2>/dev/null
`

function failure(code, status, message) {
  return Object.assign(new Error(message), { code, status })
}

function invalid() {
  return failure('PROCESS_INVALID_OUTPUT', 502, '远端进程列表无效或不完整，请重新读取')
}

function decimal(value) {
  if (!/^\d{1,16}(?:\.\d{1,6})?$/.test(value)) return null
  const n = Number(value)
  return n <= Number.MAX_SAFE_INTEGER ? n : null
}

function integer(value, scale = 1) {
  const n = Number(value) * scale
  return /^\d+$/.test(value) && Number.isSafeInteger(n) ? n : null
}

function text(value, max) {
  if (value.length > max) return null
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim() || null
}

function parseFrame(stdout, previous, now) {
  const lines = stdout.split(/\r?\n/, MAX_ROWS + 64)
  const begin = lines.indexOf(BEGIN), end = lines.indexOf(END)
  if (begin < 0 || end < begin + 2 || end - begin > MAX_ROWS + 3) throw invalid()
  const header = lines[begin + 1]
  if (header === 'UNSUPPORTED') throw failure('PROCESS_UNSUPPORTED', 501, '仅支持 Linux 服务器')
  if (header === 'NO_AWK') throw failure('PROCESS_UNSUPPORTED', 501, '远端缺少进程采样所需的 awk')
  const [tag, time, clock, mode, extra] = header.split('\t', 5)
  if (tag !== 'M' || extra !== undefined || !['ps', 'busybox', 'proc'].includes(mode)) throw invalid()
  const uptime = decimal(time)
  // Linux USER_HZ (not kernel CONFIG_HZ) on common BusyBox targets.
  const hz = clock === '' ? 100 : integer(clock)
  const interval = uptime !== null && previous?.uptime != null ? uptime - previous.uptime : 0
  const comparable = hz > 0 && previous?.hz === hz && interval > 0 && interval <= MAX_GAP_SECONDS &&
    now >= previous.now && now - previous.now <= MAX_GAP_SECONDS * 1000
  const entries = [], samples = new Map(), seen = new Set()
  const truncated = lines[end - 1] === 'T'
  let limited = mode !== 'ps' || !clock || !hz || uptime === null
  for (const line of lines.slice(begin + 2, end - Number(truncated))) {
    const fields = line.split('\t', 12)
    if (fields.length !== 11 || fields[0] !== 'P' || seen.size >= MAX_ROWS) throw invalid()
    const [, id, start, utime, stime, user, rss, mean, name, exe, command] = fields
    const pid = integer(id)
    if (!pid || pid > 4194304 || seen.has(pid)) throw invalid()
    seen.add(pid)
    const startTime = /^(?:0|[1-9]\d{0,19})$/.test(start) && BigInt(start) <= 0xffffffffffffffffn ? start : null
    const u = integer(utime), s = integer(stime)
    let cpu = mode === 'busybox' ? 0 : mode === 'ps' ? decimal(mean) : null
    let cpuSource = cpu === null ? null : mode === 'busybox' ? 'fallback' : 'ps'
    if (startTime !== null && u !== null && s !== null) {
      const last = comparable && previous.samples.get(pid)
      if (last && last.startTime === startTime && u >= last.u && s >= last.s) {
        const tenths = Math.round(((u - last.u) + (s - last.s)) * 1000 / (hz * interval))
        if (Number.isSafeInteger(tenths)) {
          cpu = tenths / 10
          cpuSource = 'delta'
        }
      }
      samples.set(pid, { startTime, u, s })
    }
    const entry = {
      pid, startTime, user: text(user, 64), name: text(name, 128), command: redactCommand(text(command, 1024)),
      exe: exe.startsWith('/') ? text(exe, 512) : null, rssBytes: integer(rss, 1024), cpu, cpuSource,
    }
    if (Object.values(entry).includes(null)) limited = true
    entries.push(entry)
  }
  if (!entries.length) throw failure('PROCESS_DENIED', 403, '无可读取的进程，请检查 /proc 挂载及权限')
  return { snapshot: { entries, sampledAt: new Date(now).toISOString(), truncated, limited }, baseline: { now, uptime, hz, samples } }
}

export async function readProcessList(client, signal) {
  const previous = baselines.get(client)
  baselines.delete(client)
  let result
  try {
    result = await executeMonitor(client, COMMAND, { signal, timeoutMs: 10_000, maxOutputBytes: 4 * 1024 * 1024 })
  } catch (cause) {
    if (signal?.aborted) throw signal.reason
    if (cause?.code === 'MONITOR_TIMEOUT') throw cause
    if (cause?.code === 'MONITOR_UNSUPPORTED') throw failure('PROCESS_UNSUPPORTED', 501, '当前连接不支持远端进程采样')
    throw failure('PROCESS_DENIED', 403, '无法执行进程采样，请检查连接及权限')
  }
  if (signal?.aborted) throw signal.reason
  if (result.truncated) throw invalid()
  const { snapshot, baseline } = parseFrame(result.stdout, previous, Date.now())
  baselines.set(client, baseline)
  return snapshot
}
