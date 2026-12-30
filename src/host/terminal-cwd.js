/** Conservative Linux cwd sampling; no input is ever sent to an interactive shell. */
import { releaseIdleDirectory } from './directory-channel.js'

export const CWD_LIMITS = Object.freeze({ terminals: 32, processes: 256, identities: 256, bytes: 64 * 1024, timeoutMs: 2000, intervalMs: 1000, concurrent: 4 })

// Fixed, isolated standard-library probe. Missing Python/Linux/proc permission is unsupported.
// The exec's own sshd ancestor identifies this transport, never a username or global ps match.
const SCRIPT = [
  'import os, sys, json, time',
  'deadline = time.monotonic() + 1.2',
  'seen = set()',
  'def read(path, limit):',
  '    if time.monotonic() > deadline: raise ValueError()',
  '    with open(path, "rb") as f: data = f.read(limit + 1)',
  '    if len(data) > limit: raise ValueError()',
  '    return data',
  'def proc(pid):',
  '    if pid <= 1: raise ValueError()',
  '    raw = read("/proc/%d/stat" % pid, 4096)',
  '    end = raw.rfind(b") ")',
  '    if end < 0 or int(raw.split(b" ", 1)[0]) != pid: raise ValueError()',
  '    fields = raw[end+2:].split()',
  '    if len(fields) < 20: raise ValueError()',
  '    uid = None',
  '    for line in read("/proc/%d/status" % pid, 8192).splitlines():',
  '        if line.startswith(b"Uid:"): uid = [int(x) for x in line.split()[1:]]',
  '    if uid is None or len(uid) != 4 or len(set(uid)) != 1: raise ValueError()',
  '    return dict(pid=pid, name=raw[raw.find(b"(")+1:end].decode("utf-8", "strict"), ppid=int(fields[1]), group=int(fields[2]), sid=int(fields[3]), tty=int(fields[4]), fg=int(fields[5]), start=int(fields[19]), uid=uid[0])',
  'def children(p):',
  '    values = [int(x) for x in read("/proc/%d/task/%d/children" % (p, p), 8192).split()]',
  '    if len(values) > 64 or len(set(values)) != len(values): raise ValueError()',
  '    return values',
  'def identity(p): return (p["pid"], p["start"], p["ppid"], p["sid"], p["tty"], p["uid"], p["name"])',
  'def main():',
  '    if sys.platform != "linux" or os.getuid() != os.geteuid(): return',
  '    me = proc(os.getpid()); child = me; anchor = None',
  '    for _ in range(5):',
  '        parent = proc(child["ppid"])',
  '        if parent["name"] in ("sshd", "sshd-session"):',
  '            anchor = parent; break',
  '        if parent["tty"] != 0 or parent["uid"] != me["uid"]: return',
  '        child = parent',
  '    if anchor is None or anchor["uid"] != me["uid"]: return',
  '    direct = children(anchor["pid"]); rows = []',
  '    if child["pid"] not in direct: return',
  '    shells = ("sh", "bash", "dash", "zsh", "fish", "ksh", "ksh93", "ash", "csh", "tcsh")',
  '    blocked = ("sudo", "su", "doas", "ssh", "sshd", "tmux", "screen", "mosh", "mosh-client", "nsenter", "unshare")',
  '    for pid in direct:',
  '        if pid == child["pid"]: continue',
  '        shell = proc(pid)',
  '        if shell["ppid"] != anchor["pid"]: return',
  '        if shell["tty"] == 0: continue',
  '        if len(rows) >= 32: return',
  '        valid = shell["name"] in shells and shell["sid"] == pid and shell["group"] == pid and shell["uid"] == me["uid"]',
  '        group = []; queue = [shell]; members = []',
  '        while queue:',
  '            p = queue.pop(0)',
  '            if p["pid"] in seen or len(seen) >= 256: return',
  '            seen.add(p["pid"]); members.append(p)',
  '            if p["uid"] != me["uid"] or p["sid"] != pid or p["tty"] != shell["tty"]: valid = False',
  '            if p["name"] in blocked: valid = False',
  '            if p["group"] == shell["fg"]: group.append(p)',
  '            p["kids"] = children(p["pid"])',
  '            for kid in p["kids"]:',
  '                item = proc(kid)',
  '                if item["ppid"] != p["pid"]: return',
  '                queue.append(item)',
  '        leader = next((p for p in group if p["pid"] == shell["fg"]), None)',
  '        cwd = ""',
  '        if valid and leader is not None:',
  '            candidate = os.readlink("/proc/%d/cwd" % leader["pid"])',
  '            if candidate.startswith("/") and len(candidate.encode("utf-8")) <= 4096 and not candidate.endswith(" (deleted)") and not any(ord(c) < 32 or 127 <= ord(c) < 160 for c in candidate): cwd = candidate',
  '        for p in members:',
  '            current = proc(p["pid"])',
  '            if identity(current) != identity(p) or current["fg"] != p["fg"] or current["group"] != p["group"] or children(p["pid"]) != p["kids"]: return',
  '        rows.append(dict(pid=pid, start=shell["start"], tty=shell["tty"], cwd=cwd))',
  '    if children(anchor["pid"]) != direct or identity(proc(anchor["pid"])) != identity(anchor): return',
  '    print(json.dumps(dict(version=1, anchor=[anchor["pid"], anchor["start"]], rows=rows), ensure_ascii=True))',
  'try: main()',
  'except (OSError, ValueError, UnicodeError, KeyError, IndexError): pass',
].join('\n')
export const LINUX_CWD_COMMAND = '/usr/bin/python3 -I -S -B -c ' + "'" + SCRIPT.replaceAll("'", "'\"'\"'") + "'"

export function parseCwdProbe(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > CWD_LIMITS.bytes) return null
  let data; try { data = JSON.parse(text) } catch { return null }
  const positive = n => Number.isSafeInteger(n) && n > 0
  if (data?.version !== 1 || !Array.isArray(data.anchor) || data.anchor.length !== 2 || !data.anchor.every(positive) || !Array.isArray(data.rows) || data.rows.length > CWD_LIMITS.terminals) return null
  const pids = new Set(); const ttys = new Set()
  for (const row of data.rows) {
    if (!row || !positive(row.pid) || !positive(row.start) || !positive(row.tty) || pids.has(row.pid) || ttys.has(row.tty) || typeof row.cwd !== 'string') return null
    if (row.cwd && (!row.cwd.startsWith('/') || Buffer.byteLength(row.cwd) > 4096 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(row.cwd) || row.cwd.endsWith(' (deleted)'))) return null
    pids.add(row.pid); ttys.add(row.tty)
  }
  data.rows.sort((a, b) => a.start - b.start)
  if (data.rows.some((row, i) => i && row.start <= data.rows[i - 1].start)) return null
  return data
}

function execute(client, signal, timeoutMs) {
  return new Promise(resolve => {
    let stream = null; let done = false; let bytes = 0; let errorBytes = 0; const chunks = []
    const close = channel => { try { channel?.close?.() } catch {}; try { channel?.destroy?.() } catch {} }
    const finish = value => { if (done) return; done = true; clearTimeout(timer); signal.removeEventListener('abort', abort); close(stream); resolve(value) }
    const abort = () => finish(null)
    const timer = setTimeout(abort, timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) return abort()
    releaseIdleDirectory(client)
    try { client.exec(LINUX_CWD_COMMAND, (error, channel) => {
      if (done) { close(channel); return }
      if (error || !channel) { finish(null); return }
      stream = channel
      channel.on('error', abort)
      channel.on('data', chunk => {
        if (done) return
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += data.length; if (bytes > CWD_LIMITS.bytes) { abort(); return }; chunks.push(data)
      })
      channel.stderr?.on('error', abort)
      channel.stderr?.on('data', chunk => { errorBytes += Buffer.byteLength(chunk); if (errorBytes > CWD_LIMITS.bytes) abort() })
      channel.on('close', (code, signalName) => finish(code === 126 || code === 127 ? { unsupported: true } : code === 0 && !signalName ? parseCwdProbe(Buffer.concat(chunks).toString('utf8')) : null))
    }) } catch { abort() }
  })
}

export function createCwdProbe({ clock = Date.now, timeoutMs = CWD_LIMITS.timeoutMs } = {}) {
  const states = new WeakMap(); const running = new Set()
  let disposed = false
  function stateFor(client) {
    let state = states.get(client)
    if (!state) { state = { nextAt: 0, pending: null, anchor: null, pins: new Map(), used: new Set(), unsupported: false, failures: 0 }; states.set(client, state) }
    return state
  }
  async function read(client, terms, valid) {
    if (disposed || !terms.length || terms.length > CWD_LIMITS.terminals || terms.some(term => !term.ready)) return new Map()
    const state = stateFor(client)
    const key = terms.map(term => term.terminalId).join(',')
    if (state.pending) return state.pending.key === key ? state.pending.task : new Map()
    if (state.unsupported || clock() < state.nextAt || running.size >= CWD_LIMITS.concurrent || state.used.size >= CWD_LIMITS.identities) return new Map()
    state.nextAt = clock() + CWD_LIMITS.intervalMs
    const controller = new AbortController(); running.add(controller)
    const task = (async () => {
      const result = await execute(client, controller.signal, timeoutMs)
      const values = new Map()
      if (result?.unsupported) { state.unsupported = true; return values }
      state.failures = result ? 0 : Math.min(6, state.failures + 1)
      if (!result || !valid() || result.rows.length !== terms.length) return values
      const anchor = result.anchor.join(':')
      if (state.anchor && state.anchor !== anchor) return values
      const ids = result.rows.map(row => [anchor, row.pid, row.start, row.tty].join(':'))
      for (let i = 0; i < terms.length; i++) {
        const pin = state.pins.get(terms[i].terminalId)
        if ((pin && pin !== ids[i]) || (!pin && state.used.has(ids[i]))) return values
      }
      state.anchor = anchor
      const active = new Set(terms.map(term => term.terminalId))
      for (const id of state.pins.keys()) if (!active.has(id)) state.pins.delete(id)
      for (let i = 0; i < terms.length; i++) { state.pins.set(terms[i].terminalId, ids[i]); state.used.add(ids[i]); values.set(terms[i].terminalId, result.rows[i].cwd) }
      return values
    })().finally(() => { running.delete(controller); state.pending = null; state.nextAt = clock() + CWD_LIMITS.intervalMs * (2 ** state.failures) })
    state.pending = { key, task, controller }
    return task
  }
  return { read, invalidate(client) { states.get(client)?.pending?.controller.abort() }, dispose() { disposed = true; for (const controller of running) controller.abort() } }
}
