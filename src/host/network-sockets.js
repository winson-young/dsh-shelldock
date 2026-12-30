import { isIP } from 'node:net'
import { stripVTControlCharacters } from 'node:util'
import { executeMonitor } from './monitor-exec.js'

const BEGIN = '__SHELLDOCK_NETWORK_BEGIN__'
const END = '__SHELLDOCK_NETWORK_END__'
const MAX_ROWS = 12_000

// Keep the existing ten fields and one exec. Only enrich a numeric PID when
// its comm agrees with procfs. Missing or ambiguous identities stay display-only.
const OWNER = String.raw`
  function owner(p,label,    path,s,extra,n,a) {
    if (p !~ /^[1-9][0-9]*$/ || length(p)>7 || !length(label)) return p
    if (!(p in ticks)) {
      ticks[p]=""; path="/proc/" p "/stat"
      n=(getline s < path)
      if (n==1 && (getline extra < path)>0) n=0
      close(path)
      if (n==1 && match(s,"^" p " [(].*[)] ")) {
        observed[p]=substr(s,length(p)+3,RLENGTH-length(p)-4)
        if (split(substr(s,RLENGTH+1),a," ")>=22 && a[20] ~ /^[0-9]+$/) ticks[p]=a[20]
      }
    }
    return length(ticks[p]) && ("x" observed[p])==("x" label) ? p "@" ticks[p] : p
  }
`

// Only ten fields cross SSH. Buffer compact rows until ss has succeeded: a
// failed ss may already have printed partial data, which must not mix with proc.
const COMMAND = String.raw`
LC_ALL=C; export LC_ALL
{
printf '\n${BEGIN}\n'
os=$(uname -s) || read -r os < /proc/sys/kernel/ostype
if [ "$os" != Linux ] || ! command -v awk >/dev/null; then
  echo UNSUPPORTED
elif command -v ss >/dev/null && { ss -tunapiHe && echo __SS_OK__; } | awk '
${OWNER}
  BEGIN { OFS="\t" }
  function save() {
    if (n) rows[n]=proto OFS state OFS localAddr OFS peer OFS owner(pid,name) OFS name OFS sk OFS ino OFS ack OFS recv
    pid=name=sk=ino=ack=recv=""
  }
  function owners(s,    label,id,best,who) {
    if (sub(/^users:[(]/,"",s)) {
      while (sub(/^[(]"/,"",s)) {
        if (!match(s,/",pid=[0-9]+,fd=[0-9]+[)]/)) return
        label=substr(s,1,RSTART-1); id=substr(s,RSTART+6,RLENGTH-6)
        sub(/,.*/,"",id)
        if (best=="" || id+0 < best+0) { best=id; who=label }
        s=substr(s,RSTART+RLENGTH); sub(/^,/,"",s)
      }
      if (!sub(/^[)]([[:space:]]+|$)/,"",s)) return
      pid=best; name=substr(who,1,128); gsub(/[[:cntrl:]]/," ",name)
    }
    # Never search a cgroup path or process name for metadata.
    sub(/^uid:[0-9]+[[:space:]]+/,"",s)
    if (match(s,/^ino:[0-9]+/)) { ino=substr(s,5,RLENGTH-4); s=substr(s,RLENGTH+1) }
    sub(/^[[:space:]]+/,"",s)
    if (match(s,/^sk:[0-9A-Fa-f]+/)) sk=substr(s,4,RLENGTH-3)
  }
  /^__SS_OK__$/ { ok=1; next }
  $1=="tcp" || $1=="udp" {
    if (n==${MAX_ROWS}) { cut=1; exit }
    if (NF<6 || $3 !~ /^[0-9]+$/ || $4 !~ /^[0-9]+$/) { bad=1; next }
    save(); n++; proto=$1; state=$2; localAddr=$5; peer=$6
    s=$0; sub(/^[[:space:]]*/,"",s)
    for (i=1;i<=6;i++) sub(/^[^[:space:]]+[[:space:]]*/,"",s)
    owners(s); next
  }
  /^[[:space:]]/ && n {
    if (proto=="tcp") for (i=1;i<=NF;i++) {
      if ($i ~ /^bytes_acked:[0-9]+$/) ack=substr($i,13)
      if ($i ~ /^bytes_received:[0-9]+$/) recv=substr($i,16)
    }
    next
  }
  NF { bad=1 }
  END {
    if (!ok && !cut) exit 1
    if (bad) { print "INVALID"; exit }
    save(); print "ss"
    for (i=1;i<=n;i++) print rows[i]
    if (cut) print "T"
  }'; then
  :
else
  # Keep fd targets inside the remote pipeline. Only socket:[inode] is usable.
  flags=-lnq; ls -dnq /proc/self >/dev/null || flags=-ln
  endian=$(printf '\001\000' | od -An -tu2)
  awk -v flags="$flags" -v endian="$endian" '
${OWNER}
  function load(proto,    path,r,line,f) {
    path="/proc/net/" proto
    r=(getline line < path)
    if (r<0) { limited=1; return }
    if (r!=1 || line !~ /local_address/) { bad=1; return }
    tables++
    while ((r=getline line < path)>0) {
      if (n==${MAX_ROWS}) { cut=1; break }
      if (split(line,f," ")<10 || f[10] !~ /^[0-9]+$/) { bad=1; break }
      rows[++n]=proto OFS f[4] OFS f[2] OFS f[3]
      inode[n]=f[10]; if (f[10]!="0") wanted["i" f[10]]=1
    }
    if (r<0) bad=1
    close(path)
  }
  function owners(    cmd,s,p,id,count) {
    cmd="ls " flags " /proc/[0-9]*/fd/ /proc/self/fd/"
    while ((cmd | getline s)>0) {
      if (++count>262144) { limited=1; break }
      if (s ~ /^\/proc\/.*:$/) {
        p=""
        if (s ~ /^\/proc\/[0-9]+\/fd\/?:$/) { p=substr(s,7); sub(/\/.*/,"",p) }
      }
      if (!p || s !~ /^l/ || !match(s,/ [0-9]+ -> socket:\[[0-9]+\]$/)) continue
      if (index(s," -> ") < RSTART) continue
      id=substr(s,RSTART,RLENGTH-1); sub(/^.*\[/,"i",id)
      if (id in wanted && (!(id in pid) || p+0 < pid[id]+0)) pid[id]=p
    }
    if (close(cmd)!=0) limited=1
  }
  function comm(p,    path,s) {
    if (!p) return ""
    if (!(p in names)) {
      path="/proc/" p "/comm"
      if ((getline s < path)!=1) s=""
      close(path); gsub(/[[:cntrl:]]/," ",s); names[p]=substr(s,1,128)
    }
    return names[p]
  }
  BEGIN {
    OFS="\t"
    load("tcp"); load("tcp6"); load("udp"); load("udp6")
    if (bad) { print "INVALID"; exit }
    if (!tables) { print "DENIED"; exit }
    if (n) owners()
    print "proc"
    if (endian+0==256) print "B"
    for (i=1;i<=n;i++) {
      p=pid["i" inode[i]]
      print rows[i],owner(p,comm(p)),comm(p),"",inode[i],"",""
    }
    if (limited) print "L"
    if (cut) print "T"
  }'
fi
printf '${END}\n'
} 2>/dev/null
`

const STATES = ['', 'ESTAB', 'SYN-SENT', 'SYN-RECV', 'FIN-WAIT-1', 'FIN-WAIT-2', 'TIME-WAIT',
  'UNCONN', 'CLOSE-WAIT', 'LAST-ACK', 'LISTEN', 'CLOSING', 'NEW-SYN-RECV', 'BOUND-INACTIVE']

function failure(code, status, message) {
  return Object.assign(new Error(message), { code, status })
}

function invalid() {
  return failure('NETWORK_INVALID_OUTPUT', 502, '远端网络采样无效或不完整，请重新读取')
}

function denied() {
  return failure('NETWORK_DENIED', 403, '无法读取网络连接，请检查连接及 /proc 访问权限')
}

function ssEndpoint(text, local) {
  if (text.length > 100) throw invalid()
  const colon = text.lastIndexOf(':')
  let ip = text.slice(0, colon)
  const value = text.slice(colon + 1)
  if (colon < 1 || (value === '*' ? local : !/^\d{1,5}$/.test(value) || Number(value) > 65535)) throw invalid()
  const port = value === '*' ? null : Number(value)
  const bracket = /^\[([^\]]+)\](%[^%]+)?$/.exec(ip)
  if (bracket) ip = bracket[1] + (bracket[2] || '')
  const [address, zone, extra] = ip.split('%')
  if (extra !== undefined || zone !== undefined && !/^[a-zA-Z0-9_.@-]{1,32}$/.test(zone)) throw invalid()
  if (address !== '*' && !isIP(address)) throw invalid()
  if (!local && address === '*' && port) throw invalid()
  return [ip, port]
}

// Linux prints each 32-bit address word in native byte order, but the port as a number.
function procEndpoint(text, v6, bigEndian) {
  const match = /^([a-f0-9]{8}|[a-f0-9]{32}):([a-f0-9]{4})$/i.exec(text)
  if (!match || match[1].length !== (v6 ? 32 : 8)) throw invalid()
  const bytes = Buffer.from(match[1], 'hex')
  if (!bigEndian) bytes.swap32()
  const ip = v6 ? new URL(`http://[${bytes.toString('hex').match(/..../g).join(':')}]`).hostname.slice(1, -1)
    : bytes.join('.')
  return [ip, parseInt(match[2], 16)]
}

function counter(raw) {
  return /^(?:0|[1-9]\d{0,19})$/.test(raw) && BigInt(raw) <= 0xffffffffffffffffn ? raw : null
}

function parseSocket(line, proc, bigEndian) {
  const fields = line.split('\t', 11)
  if (fields.length !== 10) throw invalid()
  const [type, st, local, remote, id, label, cookie, inode, ack, recv] = fields
  if (!(proc ? /^(tcp|udp)6?$/ : /^(tcp|udp)$/).test(type)) throw invalid()
  const v6 = type.endsWith('6'), proto = type.slice(0, 3)
  if (proc && !/^[a-f0-9]{2}$/i.test(st)) throw invalid()
  const state = proc ? STATES[parseInt(st, 16)] : st
  if (!state || !STATES.includes(state)) throw invalid()
  const [localIp, localPort] = proc ? procEndpoint(local, v6, bigEndian) : ssEndpoint(local, true)
  let [remoteIp, remotePort] = proc ? procEndpoint(remote, v6, bigEndian) : ssEndpoint(remote, false)
  if (!remotePort && ['*', '::', '0.0.0.0'].includes(remoteIp)) remoteIp = remotePort = null
  const [pidText, tick] = id.split('@')
  const pid = pidText ? Number(pidText) : null
  if (id && (!/^[1-9][0-9]{0,6}(?:@[0-9]{1,20})?$/.test(id) || pid > 4194304 || (tick && !counter(tick)))) throw invalid()
  const name = pid && label.length <= 128 ? stripVTControlCharacters(label).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim() || null : null
  const sk = !proc && /^[a-f0-9]{1,16}$/i.test(cookie) && cookie.toLowerCase().replace(/^0+/, '')
  const socketId = sk ? `sk:${sk}` : counter(inode) && inode !== '0' ? `ino:${inode}` : null
  const tcpInfo = !proc && proto === 'tcp' && state !== 'TIME-WAIT' && state !== 'LISTEN'
  return { proto, state, localIp, localPort, remoteIp, remotePort, pid, name, socketId, ...(tick && name ? { startTime: tick } : {}),
    acked: tcpInfo ? counter(ack) : null, received: tcpInfo ? counter(recv) : null }
}

function parseFrame(stdout) {
  const lines = stdout.split(/\r?\n/, MAX_ROWS + 64)
  const begin = lines.indexOf(BEGIN), end = lines.indexOf(END)
  if (begin < 0 || end < begin + 2) throw invalid()
  const source = lines[begin + 1]
  if (source === 'UNSUPPORTED') throw failure('NETWORK_UNSUPPORTED', 501, '网络采样需要 Linux 和 awk')
  if (source === 'DENIED') throw denied()
  const proc = source === 'proc'
  if (!proc && source !== 'ss') throw invalid()
  const sockets = []
  const bigEndian = proc && lines[begin + 2] === 'B'
  let limited = false, truncated = false
  for (let i = begin + 2 + Number(bigEndian); i < end; i++) {
    const line = lines[i]
    if (line === 'T') { truncated = true; continue }
    if (line === 'L') { limited = true; continue }
    if (line.length > 512 || sockets.length >= MAX_ROWS) throw invalid()
    const socket = parseSocket(line, proc, bigEndian)
    if (socket.state !== 'TIME-WAIT' && (!socket.pid || !socket.name ||
      !proc && socket.proto === 'tcp' && socket.remoteIp && (!socket.socketId || !socket.acked || !socket.received))) limited = true
    sockets.push(socket)
  }
  return { source, sockets, limited, truncated }
}

export async function readNetworkSockets(client, signal) {
  let result
  try {
    result = await executeMonitor(client, COMMAND, { signal, timeoutMs: 10_000, maxOutputBytes: 6 * 1024 * 1024 })
  } catch (cause) {
    if (signal?.aborted) throw signal.reason
    if (cause?.code === 'MONITOR_TIMEOUT') throw cause
    if (cause?.code === 'MONITOR_UNSUPPORTED') throw failure('NETWORK_UNSUPPORTED', 501, '当前连接不支持远端网络采样')
    throw denied()
  }
  if (signal?.aborted) throw signal.reason
  if (result.truncated) throw invalid()
  return parseFrame(result.stdout)
}
