/** Extra Linux metrics; all commands run inside the existing sample exec channel.
 * Capacity describes / only. I/O sums whole leaf block devices visible in sysfs,
 * including non-root disks, excluding partitions, loop/ram/zram and stacked devices.
 * Linux stat sectors are always 512 bytes, independent of the device block size.
 * Process RSS covers processes visible to the SSH user; comm never includes args.
 */
export const EXTRA_MARKERS = Object.freeze({
  fs: '__SHELLDOCK_MON_FS__',
  disk: '__SHELLDOCK_MON_DISK__',
  top: '__SHELLDOCK_MON_TOP__',
})

const MAX_DEVICES = 256
const MAX_COUNTER = (1n << 64n) - 1n
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

export function extraSampleLines() {
  return [
    `printf '\n${EXTRA_MARKERS.fs}\n'`,
    "(df -Pk / 2>/dev/null | awk 'NR > 1 && NF >= 6 && $NF == \"/\" { print $(NF-4), $(NF-3), $(NF-2), $(NF-1); exit }') 2>/dev/null || :",
    `printf '\n${EXTRA_MARKERS.disk}\n'`,
    '(',
    '  [ -d /sys/block ] || exit 0',
    '  sd_count=0; sd_seen=0; sd_bad=0',
    '  for sd_path in /sys/block/*; do',
    '    [ -d "$sd_path" ] || continue',
    '    sd_seen=$((sd_seen + 1)); [ "$sd_seen" -le 1024 ] || { sd_bad=1; break; }',
    '    sd_name=${sd_path##*/}',
    '    case "$sd_name" in loop*|ram*|zram*|nvme*c*n*) continue ;; esac',
    '    [ ! -e "$sd_path/partition" ] || continue',
    '    [ -d "$sd_path/slaves" ] || { sd_bad=1; break; }',
    '    sd_stacked=0',
    '    for sd_slave in "$sd_path"/slaves/*; do [ ! -e "$sd_slave" ] || sd_stacked=1; done',
    '    [ "$sd_stacked" -eq 0 ] || continue',
    '    sd_count=$((sd_count + 1)); [ "$sd_count" -le 256 ] || { sd_bad=1; break; }',
    '    IFS= read -r sd_id < "$sd_path/dev" || { sd_bad=1; break; }',
    '    read -r sd_rio sd_rm sd_rs sd_rt sd_wio sd_wm sd_ws sd_wt sd_inflight sd_io sd_weight sd_rest < "$sd_path/stat" || { sd_bad=1; break; }',
    '    [ -n "$sd_weight" ] || { sd_bad=1; break; }',
    '    printf "%s:%s %s %s\n" "$sd_id" "$sd_name" "$sd_rs" "$sd_ws"',
    '  done',
    '  [ "$sd_bad" -ne 0 ] || printf "ok %s\n" "$sd_count"',
    ') 2>/dev/null || :',
    `printf '\n${EXTRA_MARKERS.top}\n'`,
    "( { ps -eo pid=,rss=,comm= 2>/dev/null || printf '\nfailed\n'; } | awk '",
    '  NR > 131072 { bad=1; exit }',
    '  NF == 0 { next }',
    '  $1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ || NF < 3 { bad=1; next }',
    '  {',
    '    pid=$1; rss=$2; name=$0; sub(/^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+/, "", name)',
    '    gsub(/[[:cntrl:]]/, "?", name); name=substr(name, 1, 128)',
    '    pos=6; for (i=1; i<=5; i++) if (p[i] == "" || rss+0 > r[i]+0 || (rss+0 == r[i]+0 && pid+0 < p[i]+0)) { pos=i; break }',
    '    if (pos <= 5) { for (i=5; i>pos; i--) { p[i]=p[i-1]; r[i]=r[i-1]; n[i]=n[i-1] }; p[pos]=pid; r[pos]=rss; n[pos]=name }',
    '  }',
    '  END { if (!bad) { count=0; for (i=1; i<=5; i++) if (p[i] != "") { print p[i], r[i], n[i]; count++ }; print "ok", count } }',
    "') 2>/dev/null || :",
  ]
}

function boundedLines(value, count, length) {
  if (!Array.isArray(value) || value.length > count) return null
  if (value.some(line => typeof line !== 'string' || line.length > length)) return null
  return value.map(line => line.trim()).filter(Boolean)
}

function integer(text, signed = false) {
  if (typeof text !== 'string' || text.length > 21 || !(signed ? /^-?\d+$/ : /^\d+$/).test(text)) return null
  const n = Number(text)
  return Number.isSafeInteger(n) ? n : null
}

function bytes(text, signed = false) {
  const n = integer(text, signed)
  return n !== null && Number.isSafeInteger(n * 1024) ? n * 1024 : null
}

function capacity(lines) {
  const result = { totalBytes: null, usedBytes: null, availableBytes: null, percent: null }
  const rows = boundedLines(lines, 8, 256)
  if (!rows || rows.length !== 1) return result
  const match = /^(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)%$/.exec(rows[0])
  if (!match) return result
  const totalBytes = bytes(match[1]), usedBytes = bytes(match[2]), availableBytes = bytes(match[3], true)
  const percent = integer(match[4])
  if (totalBytes === null || usedBytes === null || availableBytes === null || percent === null || totalBytes === 0) return result
  return { totalBytes, usedBytes, availableBytes: Math.max(0, availableBytes), percent }
}

function counter(text) {
  if (typeof text !== 'string' || !/^\d{1,20}$/.test(text)) return null
  const n = BigInt(text)
  return n <= MAX_COUNTER ? n : null
}

function devices(lines) {
  const rows = boundedLines(lines, MAX_DEVICES + 4, 256)
  if (!rows || !/^ok \d+$/.test(rows.at(-1) || '')) return null
  const count = integer(rows.pop().slice(3))
  if (!count || count > MAX_DEVICES || rows.length !== count) return null
  const result = Object.create(null)
  const ids = new Set()
  for (const row of rows) {
    const match = /^(\d{1,10}:\d{1,10}):([A-Za-z0-9_.!+-]{1,128}) (\d{1,20}) (\d{1,20})$/.exec(row)
    if (!match || /^(?:loop|ram|zram)/.test(match[2]) || /^nvme.*c.*n/.test(match[2]) || ids.has(match[1])) return null
    if (counter(match[3]) === null || counter(match[4]) === null) return null
    ids.add(match[1])
    result[`${match[1]}:${match[2]}`] = [match[3], match[4]]
  }
  return result
}

function rates(current, previous, at) {
  const unknown = { readBps: null, writeBps: null }
  if (!current || !previous?.devices || !Number.isFinite(previous.at) || !Number.isFinite(at) || at <= previous.at) return unknown
  const keys = Object.keys(current)
  if (keys.length !== Object.keys(previous.devices).length) return unknown
  let read = 0n, write = 0n
  for (const key of keys) {
    const old = previous.devices[key]
    if (!Array.isArray(old)) return unknown
    const oldRead = counter(old[0]), oldWrite = counter(old[1])
    const nowRead = counter(current[key][0]), nowWrite = counter(current[key][1])
    if (oldRead === null || oldWrite === null || nowRead < oldRead || nowWrite < oldWrite) return unknown
    read += (nowRead - oldRead) * 512n; write += (nowWrite - oldWrite) * 512n
  }
  if (read > MAX_SAFE || write > MAX_SAFE) return unknown
  const seconds = (at - previous.at) / 1000
  const readBps = Number(read) / seconds, writeBps = Number(write) / seconds
  if (![readBps, writeBps].every(n => Number.isFinite(n) && n <= Number.MAX_SAFE_INTEGER)) return unknown
  return { readBps, writeBps }
}

function processes(lines) {
  const rows = boundedLines(lines, 10, 256)
  if (!rows || !/^ok [0-5]$/.test(rows.at(-1) || '')) return null
  const count = Number(rows.pop().slice(3))
  if (!count || rows.length !== count) return null
  const result = [], ids = new Set()
  for (const row of rows) {
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(row)
    if (!match) return null
    const pid = integer(match[1]), rssBytes = bytes(match[2])
    const name = match[3].replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 128)
    if (!pid || pid < 0 || rssBytes === null || !name || ids.has(pid)) return null
    ids.add(pid); result.push({ pid, name, rssBytes })
  }
  return result.sort((a, b) => b.rssBytes - a.rssBytes || a.pid - b.pid)
}

/** previous is the opaque baseline from the preceding sample, or null after reboot. */
export function parseExtras(sections, previous, at) {
  const current = devices(sections?.disk)
  return {
    disk: { ...capacity(sections?.fs), ...rates(current, previous, at) },
    topMemory: processes(sections?.top),
    baseline: current && Number.isFinite(at) ? { at, devices: current } : null,
  }
}
