// Stage 04.1 FILE-01 + Stage 04.2 FILE-02 real-browser acceptance: real loopback SSH/SFTP fixture,
// temporary production store/API, production client bundle in headless Chrome. Covers dual-pane listing,
// path/breadcrumb modes, long paths, Unicode/spaces, relative paths, error recovery, column sorting and
// current-directory filtering with independent session-scoped browsing state.
import assert from "node:assert/strict"
import http from "node:http"
import { readFile, mkdtemp, rm, mkdir, writeFile, stat, readdir, realpath } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import ssh2 from "ssh2"
import { createApiHandler } from "../../src/host/api.js"
import { openShellDockStore } from "../../src/host/storage.js"
import { createConnectionService } from "../../src/host/connections.js"
import { createTerminalService } from "../../src/host/terminal.js"
import { createTransferService } from "../../src/host/transfers.js"
import { createMonitorService } from "../../src/host/monitor.js"
import { createExternalEditorService } from "../../src/host/external-editor.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, "..", "..")
const { Server: SshServer, utils: sshUtils } = ssh2
const { OPEN_MODE, STATUS_CODE } = sshUtils.sftp
const USERNAME = "tester"
const PASSWORD = "correct-horse-7"
const HOST_NAME = "stage04-primary"
const SECOND_HOST = "stage04-secondary"
const HOME = "/home/" + USERNAME
const CHINESE = HOME + "/项目 资料"
const VERSION = CHINESE + "/版本 一"
const DEEP = VERSION + "/文档归档/2026年第四季度验收记录/详细说明"
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label, limit = 250, every = 80) => {
  let last
  for (let i = 0; i < limit; i++) {
    try { last = await check(); if (last) return last } catch (error) { last = error }
    await sleep(every)
  }
  throw new Error("Timed out: " + label + "; last=" + (last && last.stack ? last.stack : last))
}

// Minimal SFTP + shell + exec server. CPU/memory/net counters advance per monitor sample so parsed rates stay 50% CPU / 75% memory.
function startSshFixture() {
  const chineseRoot = HOME + "/项目 资料"
  const chineseVersion = chineseRoot + "/版本 一"
  const chineseArchive = chineseVersion + "/文档归档"
  const chineseReport = chineseArchive + "/2026年第四季度验收记录"
  const sortRoot = HOME + "/排序 筛选"
  const archiveDir = sortRoot + "/Archive"
  const files = new Map([
    [HOME + "/notes.txt", Buffer.from("shelldock stage04 fixture\n")],
    [HOME + "/projects/readme.md", Buffer.from("# fixture project\n")],
    [chineseVersion + "/说明.txt", Buffer.from("中文路径与空格验证。\n")],
    [DEEP + "/交付清单.txt", Buffer.from("第一项：文件和路径均可读。\n")],
    [archiveDir + "/inside.txt", Buffer.from("nested only\n")],
    [sortRoot + "/Alpha.txt", Buffer.from("alpha-file-content")],
    [sortRoot + "/beta.txt", Buffer.from("beta!")],
    [sortRoot + "/report.txt", Buffer.from("0123456789012345678901234567890123456789")],
  ])
  const symlinks = new Map([
    [sortRoot + "/good-link.txt", "report.txt"],
    [sortRoot + "/broken-a", "missing-a.txt"],
    [sortRoot + "/broken-z", "missing-z.txt"],
  ])
  const dirs = new Set([HOME, HOME + "/projects", HOME + "/empty", HOME + "/受限目录", chineseRoot, chineseVersion, chineseArchive, chineseReport, DEEP, sortRoot, archiveDir, sortRoot + "/z-dir"])
  const protectedDirs = new Set([HOME + "/受限目录"])
  const clients = new Set()
  const operations = {
    failures: new Map(), failWhere: [], hold: null, deleteActive: 0, maxDeleteActive: 0, deleteRequests: 0, deleteDelayMs: 0,
    activeWrites: 0, maxActiveWrites: 0, writeRequests: 0, writeDelayMs: 0,
    activeReads: 0, maxActiveReads: 0, readRequests: 0, readDelayMs: 0, readPaths: [],
  }
  const state = { shellInput: "", execCommands: [], monitorTick: 0, sftpReads: 0, sftpWrites: 0 }
  const resolve = remote => { const raw = String(remote || "."); const abs = raw.startsWith("/") ? raw : path.posix.join(HOME, raw); return path.posix.resolve(abs).replace(/\/+$/, "") || "/" }
  const seconds = value => Date.parse(value) / 1000
  const nowSeconds = () => Math.floor(Date.now() / 1000)
  const isProtectedPath = target => [...protectedDirs].some(dir => target === dir || target.startsWith(dir + "/"))
  const writablePath = target => target.startsWith(HOME + "/") && target !== HOME && !isProtectedPath(target)
  const nodeExists = target => dirs.has(target) || files.has(target) || symlinks.has(target)
  const failureCode = (action, target) => operations.failures.get(action + ":" + target) ?? operations.failWhere.find(entry => entry.action === action && entry.predicate(target))?.code ?? 0
  const movePath = (from, to, target) => target === from ? to : target.startsWith(from + "/") ? to + target.slice(from.length) : target
  const rewriteSet = (set, from, to) => { for (const item of [...set]) { if (item !== from && !item.startsWith(from + "/")) continue; set.delete(item); set.add(movePath(from, to, item)) } }
  const rewriteMap = (map, from, to) => { const entries = [...map]; map.clear(); for (const [key, value] of entries) map.set(movePath(from, to, key), value) }
  const metadata = new Map([
    [archiveDir, { mode: 0o040755, mtime: seconds("2026-05-01T00:00:00Z") }],
    [sortRoot + "/z-dir", { mode: 0o040700, mtime: seconds("2024-05-01T00:00:00Z") }],
    [sortRoot + "/Alpha.txt", { mode: 0o100640, mtime: seconds("2025-04-05T06:07:08Z") }],
    [sortRoot + "/beta.txt", { mode: 0o100600, mtime: seconds("2026-02-03T04:05:06Z") }],
    [sortRoot + "/report.txt", { mode: 0o100644, mtime: seconds("2024-06-07T08:09:10Z") }],
    [sortRoot + "/good-link.txt", { mode: 0o120777, mtime: seconds("2025-03-03T03:03:03Z") }],
    [sortRoot + "/broken-a", { mode: 0o120777, mtime: seconds("2023-01-01T00:00:00Z") }],
    [sortRoot + "/broken-z", { mode: 0o120777, mtime: seconds("2027-01-01T00:00:00Z") }],
  ])
  const linkDestination = p => { const raw = symlinks.get(p); return raw ? path.posix.resolve(path.posix.dirname(p), raw) : null }
  const baseAttrs = (mode, size, mtime) => ({ mode, uid: 1000, gid: 1000, size, atime: mtime, mtime })
  const attr = (p, follow = true) => {
    const custom = metadata.get(p)
    if (symlinks.has(p)) {
      if (!follow) return baseAttrs(custom?.mode ?? 0o120777, symlinks.get(p).length, custom?.mtime ?? 1700000000)
      const destination = linkDestination(p)
      return destination ? attr(destination, true) : null
    }
    if (dirs.has(p)) return baseAttrs(custom?.mode ?? 0o040755, 0, custom?.mtime ?? 1700000000)
    if (files.has(p)) return baseAttrs(custom?.mode ?? 0o100644, files.get(p).length, custom?.mtime ?? 1700000000)
    return null
  }

  function monitorOutput() {
    const t = ++state.monitorTick
    const statA = ["cpu  " + (500 * t + 50) + " 0 " + (500 * t + 50) + " " + (1000 * t + 100) + " 0 0 0 0", "cpu0 " + (250 * t + 25) + " 0 " + (250 * t + 25) + " " + (500 * t + 50) + " 0 0 0 0", "cpu1 " + (250 * t + 25) + " 0 " + (250 * t + 25) + " " + (500 * t + 50) + " 0 0 0 0"].join("\n")
    const statB = ["cpu  " + (500 * t + 90) + " 0 " + (500 * t + 110) + " " + (1000 * t + 200) + " 0 0 0 0", "cpu0 " + (250 * t + 45) + " 0 " + (250 * t + 55) + " " + (500 * t + 100) + " 0 0 0 0", "cpu1 " + (250 * t + 45) + " 0 " + (250 * t + 55) + " " + (500 * t + 100) + " 0 0 0 0"].join("\n")
    const mem = ["MemTotal:       1000000 kB", "MemAvailable:    250000 kB", "MemFree:          100000 kB", "Buffers:           10000 kB", "Cached:            50000 kB"].join("\n")
    const net = ["Inter-|   Receive                                                |  Transmit", " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed", "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0", "  eth0: " + (2000000 + t * 10000) + " 10 0 0 0 0 0 0 " + (1000000 + t * 5000) + " 10 0 0 0 0 0 0"].join("\n")
    return "\n__SHELLDOCK_MON_STAT_A__\n" + statA + "\n__SHELLDOCK_MON_MEM__\n" + mem + "\n__SHELLDOCK_MON_LOAD__\n0.15 0.20 0.10 1/120 4321\n" + "\n__SHELLDOCK_MON_UPTIME__\n86400.50 172000.00\n" + "\n__SHELLDOCK_MON_HOST__\ntester-box\n" + "\n__SHELLDOCK_MON_IPS__\n10.20.30.40 \n" + "\n__SHELLDOCK_MON_STAT_B__\n" + statB + "\n__SHELLDOCK_MON_NET__\n" + net + "\n__SHELLDOCK_MON_END__\n"
  }

  function execResult(command) {
    state.execCommands.push(command)
    if (command.includes("__SHELLDOCK_MON_STAT_A__")) return { code: 0, stdout: monitorOutput(), stderr: "" }
    if (command.includes("ps -eo pid=")) return { code: 0, stdout: "  PID USER     %CPU %MEM COMMAND\n    1 root      0.5  1.2 /sbin/init\n 4242 tester    7.5  3.4 node /home/tester/server.js\n 5151 tester    1.0  0.5 -bash\n", stderr: "" }
    if (command.includes("ss -tunap")) return { code: 0, stdout: "Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\ntcp   ESTAB  0      0      10.20.30.40:22    10.20.30.1:51234 users:((\"sshd\",pid=111,fd=3))\ntcp   ESTAB  0      0      10.20.30.40:443   10.20.30.9:60001 users:((\"nginx\",pid=222,fd=4))\n", stderr: "" }
    const cmd = command.trim()
    if (/^whoami\b/.test(cmd)) return { code: 0, stdout: USERNAME + "\n", stderr: "" }
    if (/^uname -a\b/.test(cmd)) return { code: 0, stdout: "Linux tester-box 6.8.0-mock #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux\n", stderr: "" }
    if (/^df\b/.test(cmd)) return { code: 0, stdout: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/mock        100G   20G   80G  20% /\n", stderr: "" }
    if (/^free\b/.test(cmd)) return { code: 0, stdout: "               total        used        free\nMem:         1000000      750000      250000\n", stderr: "" }
    return { code: 127, stdout: "", stderr: "sh: 1: " + cmd.split(/\s+/)[0] + ": not found\n" }
  }

  function serveShell(stream) {
    const prompt = USERNAME + "@tester-box:~$ "
    let line = ""; let last = ""
    stream.write(prompt)
    stream.on("data", chunk => {
      const text = chunk.toString("utf8")
      state.shellInput += text
      for (const ch of text) {
        if (ch === "\n" && last === "\r") { last = ch; continue }
        last = ch
        if (ch === "\r" || ch === "\n") {
          const command = line.trim(); line = ""
          stream.write("\r\n")
          if (command === "whoami") stream.write(USERNAME + "\r\n")
          else if (command === "pwd") stream.write(HOME + "\r\n")
          else if (command) stream.write("sh: " + command + ": not found\r\n")
          stream.write(prompt)
        } else if (ch === "\u007f" || ch === "\b") {
          if (line.length) { line = line.slice(0, -1); stream.write("\b \b") }
        } else if (ch >= " ") { line += ch; stream.write(ch) }
      }
    })
    stream.on("error", () => {})
  }

  function attachSftp(sftp) {
    const handles = new Map(); let next = 0
    const mk = value => { const handle = Buffer.alloc(4); handle.writeUInt32BE(++next, 0); handles.set(handle.toString("hex"), value); return handle }
    const get = handle => handles.get(Buffer.from(handle).toString("hex"))
    const absent = reqid => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    const sendStatus = (reqid, code) => { try { sftp.status(reqid, code) } catch {} }
    const beginDelete = () => {
      operations.deleteActive += 1; operations.deleteRequests += 1; operations.maxDeleteActive = Math.max(operations.maxDeleteActive, operations.deleteActive)
      let ended = false
      return () => { if (ended) return; ended = true; operations.deleteActive -= 1 }
    }
    sftp.on("OPEN", (reqid, filename, flags) => {
      const remote = resolve(filename)
      const writing = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC | OPEN_MODE.EXCL))
      if (writing) {
        if (!writablePath(remote) || failureCode("open", remote)) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
        if ((flags & OPEN_MODE.EXCL) && nodeExists(remote)) return sftp.status(reqid, STATUS_CODE.FAILURE)
        if (dirs.has(remote) || symlinks.has(remote)) return sftp.status(reqid, STATUS_CODE.FAILURE)
        if (!dirs.has(path.posix.dirname(remote))) return absent(reqid)
        if (!files.has(remote) && !(flags & OPEN_MODE.CREAT)) return absent(reqid)
        const old = metadata.get(remote)
        if ((flags & OPEN_MODE.TRUNC) || !files.has(remote)) files.set(remote, Buffer.alloc(0))
        metadata.set(remote, { mode: 0o100000 | ((old && typeof old.mode === "number" ? old.mode : 0o100644) & 0o7777), mtime: nowSeconds() })
        return sftp.handle(reqid, mk({ kind: "file", path: remote }))
      }
      if (!files.has(remote)) return absent(reqid)
      sftp.handle(reqid, mk({ kind: "file", path: remote }))
    })
    sftp.on("READ", (reqid, handle, offset, length) => {
      const h = get(handle); const data = h && h.kind === "file" ? files.get(h.path) : null
      if (!data || offset >= data.length) return sftp.status(reqid, STATUS_CODE.EOF)
      state.sftpReads++
      const packet = data.subarray(offset, offset + length); const denied = failureCode('read', h.path); operations.readPaths.push(h.path)
      const reply = () => { try { if (denied) sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED); else sftp.data(reqid, packet) } catch { /* The channel may have been detached by cancellation. */ } }
      if (operations.readDelayMs > 0) {
        operations.readRequests += 1; operations.activeReads += 1
        operations.maxActiveReads = Math.max(operations.maxActiveReads, operations.activeReads)
        setTimeout(() => { operations.activeReads -= 1; reply() }, operations.readDelayMs).unref?.()
      } else reply()
    })
    sftp.on("WRITE", (reqid, handle, offset, data) => {
      const h = get(handle)
      if (!h || h.kind !== "file") return sftp.status(reqid, STATUS_CODE.FAILURE)
      const commit = () => {
        const old = files.get(h.path) || Buffer.alloc(0); const end = offset + data.length
        const next = end > old.length ? Buffer.concat([old, Buffer.alloc(end - old.length)]) : Buffer.from(old)
        data.copy(next, offset); files.set(h.path, next); state.sftpWrites++
        if (operations.writeDelayMs > 0) operations.activeWrites -= 1
        sendStatus(reqid, STATUS_CODE.OK)
      }
      if (operations.writeDelayMs > 0) {
        operations.writeRequests += 1; operations.activeWrites += 1
        operations.maxActiveWrites = Math.max(operations.maxActiveWrites, operations.activeWrites)
        setTimeout(commit, operations.writeDelayMs)
      } else commit()
    })
    sftp.on("FSTAT", (reqid, handle) => { const h = get(handle); const attrs = h && attr(h.path); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    sftp.on("STAT", (reqid, remote) => { const attrs = attr(resolve(remote), true); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    sftp.on("LSTAT", (reqid, remote) => { const attrs = attr(resolve(remote), false); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    sftp.on("READLINK", (reqid, remote) => { const abs = resolve(remote); const target = symlinks.get(abs); if (target === undefined) return absent(reqid); sftp.name(reqid, [{ filename: target, longname: target, attrs: attr(abs, false) || undefined }]) })
    sftp.on("REALPATH", (reqid, remote) => { const abs = resolve(remote); sftp.name(reqid, [{ filename: abs, longname: abs, attrs: attr(abs) || undefined }]) })
    sftp.on("MKDIR", (reqid, remote, attrs) => {
      const abs = resolve(remote)
      if (!writablePath(abs) || failureCode("mkdir", abs)) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
      if (!dirs.has(path.posix.dirname(abs))) return absent(reqid)
      if (nodeExists(abs)) return sftp.status(reqid, STATUS_CODE.FAILURE)
      dirs.add(abs); metadata.set(abs, { mode: 0o040000 | ((typeof attrs?.mode === "number" ? attrs.mode : 0o755) & 0o7777), mtime: nowSeconds() })
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on("RENAME", (reqid, oldPath, newPath) => {
      const from = resolve(oldPath), to = resolve(newPath)
      if (!writablePath(from) || !writablePath(to) || failureCode("rename", from) || failureCode("rename", to)) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
      if (!nodeExists(from)) return absent(reqid)
      if (!dirs.has(path.posix.dirname(to)) || nodeExists(to)) return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (dirs.has(from)) rewriteSet(dirs, from, to)
      for (const [file, data] of [...files]) { if (file !== from && !file.startsWith(from + "/")) continue; files.delete(file); files.set(movePath(from, to, file), data) }
      for (const [link, target] of [...symlinks]) { if (link !== from && !link.startsWith(from + "/")) continue; symlinks.delete(link); symlinks.set(movePath(from, to, link), target) }
      rewriteMap(metadata, from, to)
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on("REMOVE", (reqid, remote) => {
      const target = resolve(remote); const done = beginDelete(); const finish = code => { done(); sendStatus(reqid, code) }
      if (!writablePath(target) || failureCode("remove", target)) return finish(STATUS_CODE.PERMISSION_DENIED)
      if (dirs.has(target)) return finish(STATUS_CODE.FAILURE)
      if (!files.has(target) && !symlinks.has(target)) return finish(STATUS_CODE.NO_SUCH_FILE)
      const proceed = () => {
        const commit = () => { files.delete(target); symlinks.delete(target); metadata.delete(target); finish(STATUS_CODE.OK) }
        if (operations.deleteDelayMs > 0) setTimeout(commit, operations.deleteDelayMs); else commit()
      }
      const hold = operations.hold
      if (hold && hold.predicate(target)) { hold.entries.push({ path: target, complete: proceed }); return }
      proceed()
    })
    sftp.on("RMDIR", (reqid, remote) => {
      const target = resolve(remote); const done = beginDelete(); const finish = code => { done(); sendStatus(reqid, code) }
      if (!writablePath(target) || failureCode("rmdir", target)) return finish(STATUS_CODE.PERMISSION_DENIED)
      if (!dirs.has(target)) return finish(STATUS_CODE.NO_SUCH_FILE)
      const children = [...dirs, ...files.keys(), ...symlinks.keys()].some(item => item !== target && path.posix.dirname(item) === target)
      if (children) return finish(STATUS_CODE.FAILURE)
      const proceed = () => {
        const commit = () => { dirs.delete(target); metadata.delete(target); finish(STATUS_CODE.OK) }
        if (operations.deleteDelayMs > 0) setTimeout(commit, operations.deleteDelayMs); else commit()
      }
      const hold = operations.hold
      if (hold && hold.predicate(target)) { hold.entries.push({ path: target, complete: proceed }); return }
      proceed()
    })
    sftp.on("OPENDIR", (reqid, remote) => { const abs = resolve(remote); if (protectedDirs.has(abs)) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED); if (files.has(abs)) return sftp.status(reqid, STATUS_CODE.FAILURE); if (!dirs.has(abs)) return absent(reqid); sftp.handle(reqid, mk({ kind: "dir", path: abs, done: false })) })
    sftp.on("READDIR", (reqid, handle) => {
      const h = get(handle); if (!h || h.kind !== "dir") return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.done) return sftp.status(reqid, STATUS_CODE.EOF)
      h.done = true
      const base = h.path
      const children = [...[...dirs].filter(d => d !== base && path.posix.dirname(d) === base).map(d => path.posix.basename(d)), ...[...files.keys()].filter(f => path.posix.dirname(f) === base).map(f => path.posix.basename(f)), ...[...symlinks.keys()].filter(s => path.posix.dirname(s) === base).map(s => path.posix.basename(s))]
      const entries = [".", "..", ...children].map(name => {
        const full = name === "." ? base : name === ".." ? path.posix.dirname(base) : path.posix.join(base, name)
        const attrs = attr(full, false) || { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
        return { filename: name, longname: name, attrs }
      })
      sftp.name(reqid, entries)
    })
    sftp.on("CLOSE", (reqid, handle) => { handles.delete(Buffer.from(handle).toString("hex")); sftp.status(reqid, STATUS_CODE.OK) })
    sftp.on("SETSTAT", reqid => sftp.status(reqid, STATUS_CODE.OK))
    sftp.on("error", () => {})
  }

  const hostKey = sshUtils.generateKeyPairSync("rsa", { bits: 2048 }).private
  const sshServer = new SshServer({ hostKeys: [hostKey] }, client => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("error", () => {})
    client.on("authentication", ctx => {
      if (ctx.method === "password" && ctx.username === USERNAME && ctx.password === PASSWORD) return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("session", accept => {
        const session = accept()
        session.on("pty", a => a && a())
        session.on("window-change", a => a && a())
        session.on("env", a => a && a())
        session.on("shell", a => serveShell(a()))
        session.on("exec", (a, reject, info) => {
          const stream = a(); const result = execResult(String((info && info.command) || ""))
          if (result.stdout) stream.write(result.stdout)
          if (result.stderr) stream.stderr.write(result.stderr)
          stream.exit(result.code); stream.end()
        })
        session.on("sftp", a => attachSftp(a()))
      })
    })
  })
  sshServer.on("error", () => {})
  return new Promise((resolveReady, rejectReady) => {
    sshServer.once("error", rejectReady)
    sshServer.listen(0, "127.0.0.1", () => {
      sshServer.removeListener("error", rejectReady)
      resolveReady({
        port: sshServer.address().port, state, files, attr, dirs, symlinks, operations,
        fail(action, target, code = STATUS_CODE.PERMISSION_DENIED) { operations.failures.set(action + ":" + resolve(target), code); return this },
        clearFailures() { operations.failures.clear(); operations.failWhere.length = 0; return this },
        /** Fail only when the action's target matches, so a kernel rollback rename keeps working. */
        failWhere(action, predicate, code = STATUS_CODE.PERMISSION_DENIED) { operations.failWhere.push({ action, predicate, code }); return this },
        holdDeletes(predicate) { operations.hold = { predicate, entries: [] }; return this },
        releaseDeletes() { const held = operations.hold; operations.hold = null; const entries = held ? held.entries.splice(0) : []; for (const entry of entries) entry.complete(); return entries.length },
        resetDeleteStats() { operations.deleteActive = 0; operations.maxDeleteActive = 0; operations.deleteRequests = 0; return this },
        resetWriteStats() { operations.activeWrites = 0; operations.maxActiveWrites = 0; operations.writeRequests = 0; return this },
        remoteBytes(name) { return files.get(HOME + "/" + name) },
        close() {
          for (const entry of operations.hold ? operations.hold.entries.splice(0) : []) { try { entry.complete() } catch {} }
          operations.hold = null
          for (const client of [...clients]) { try { client.end() } catch {} try { client.destroy() } catch {} }
          clients.clear()
          return new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } })
        },
      })
    })
  })
}


const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-stage04-"))
let store, connections, terminal, transfers, monitor, api, server, browser, fixture
// Stage 04.7: temp roots and private editor copies observed during the EXT checks, removed in finally.
let editorHelperRoot047 = null
const editorTempDirs047 = []
const errors = []
let passed = 0
const check = (ok, label) => { assert.ok(ok, label); passed += 1; if (passed <= 80 || passed % 5 === 0) console.log("PASS " + passed + " " + label) }
let page, base
try {
  store = openShellDockStore({ dataDir })
  const records = new Map()
  const vault = {
    async readRecord(key) { return records.has(key) ? structuredClone(records.get(key)) : undefined },
    async modifyRecord(key, update) { const next = await update(records.has(key) ? structuredClone(records.get(key)) : undefined); if (next !== undefined) records.set(key, structuredClone(next)) },
    async deleteRecord(key) { records.delete(key) },
  }
  connections = createConnectionService({ store, getCredentials: () => vault })
  terminal = createTerminalService({ connections })
  transfers = createTransferService({ connections })
  monitor = createMonitorService({ connections })
  const openedLocals = []; let failLocalOpen = ''
  const fakeLocalOpen = async (target, action) => { if (failLocalOpen) { const reason = failLocalOpen; throw Object.assign(new Error(reason), { code: 'LOCAL_OPEN_FAILED', status: 502 }) } openedLocals.push({ target, action }); return { action, target, launched: true } }
  // Test-only seam: expose the real temporary copy paths to this acceptance script; production defaults to false.
  const testEditor = createExternalEditorService({ connections, getSettings: () => store.settingsSnapshot().values, exposeLocalPaths: true, tempDir: dataDir, reveal: fakeLocalOpen })
  api = createApiHandler({ store, connections, terminal, transfers, monitor, editor: testEditor, openLocal: fakeLocalOpen })
  fixture = await startSshFixture()
  const assets = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/harness.js": ["harness.js", "text/javascript; charset=utf-8"],
    "/client.js": [path.join(project, "client.js"), "text/javascript; charset=utf-8"],
  }
  server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://localhost").pathname
      if (pathname.startsWith("/shelldock/api/")) return void api(req, res)
      const item = assets[pathname]
      if (!item) { res.writeHead(404); res.end("not found"); return }
      const [file, type] = item
      const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file))
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" }); res.end(body)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  base = "http://127.0.0.1:" + server.address().port
  const post = async (route, body) => {
    const response = await fetch(base + "/shelldock/api" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    const text = await response.text(); assert.equal(response.status, 200, route + " -> " + text); return JSON.parse(text)
  }
  const getJson = async route => { const response = await fetch(base + "/shelldock/api" + route); const text = await response.text(); assert.equal(response.status, 200, route + " -> " + text); return JSON.parse(text) }
  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } })
  page = await context.newPage()
  page.on("pageerror", error => errors.push(error.stack || String(error)))
  await page.goto(base)
  await page.evaluate(() => window.__harness.start())
  await page.locator("[data-testid=open-shelldock]").waitFor({ timeout: 20000 })
  await page.locator("[data-testid=open-shelldock]").click()
  await page.locator("[data-testid=workspace-grid]").waitFor({ timeout: 20000 })
  await post("/hosts/save", { name: HOST_NAME, address: "127.0.0.1", port: fixture.port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: { exec: { enabled:true } } })
  const quickHost = page.locator(".sd-quick [role=option][data-kind=host]", { hasText: HOST_NAME })
  await until(async () => (await quickHost.count()) === 1, "saved fixture host appears in quick connect")
  await quickHost.first().dblclick()
  const confirmDialog = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" })
  await until(async () => confirmDialog.isVisible(), "host key confirmation dialog")
  await confirmDialog.getByRole("button", { name: /核对无误，信任并连接/ }).click()
  await page.locator(".xd-term").waitFor({ timeout: 25000 })
  const pane = page.locator("#sd-tool-pane .xd-tool.xd-files")
  await pane.waitFor({ state: "visible", timeout: 15000 })
  const currentPath = async () => (await pane.locator("code[aria-label=当前远端目录]").innerText()).trim()
  const table = pane.locator("table[aria-label=远端目录内容]")
  const rows = async () => pane.locator("table[aria-label=远端目录内容] tbody tr").evaluateAll(list => list.map(row => row.dataset.fileName))
  const addressInput = pane.locator("input[aria-label=远端目录路径]")
  const go = async value => { await addressInput.fill(value); await addressInput.press("Enter") }
  const expectPath = (value, label) => until(async () => (await currentPath()) === value && (await pane.locator(".xd-files-loading").count()) === 0, label)
  await until(async () => (await rows()).includes("notes.txt"), "initial home listing")
  check(await currentPath() === HOME, "initial SFTP directory resolves canonical HOME")
  check(await pane.locator(".sd-address-breadcrumb").isVisible(), "fresh file pane defaults to breadcrumbs")
  await page.getByRole("button", { name: "选项中心", exact: true }).click()
  const initialDialog = page.getByRole("dialog", { name: "选项中心" })
  await initialDialog.waitFor({ state: "visible" })
  const initialStyle = initialDialog.locator(`[id="sd-control-general.addressBarStyle"]`)
  check(await initialStyle.count() === 1, "address bar style appears in the real Options Center form")
  await initialStyle.selectOption("path")
  await initialDialog.getByRole("button", { name: "应用并保存" }).click()
  await until(async () => (await initialDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "persist path preference")
  check((await getJson("/bootstrap")).settings.values["general.addressBarStyle"] === "path", "bootstrap settings persist path without reload")
  await initialDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await until(async () => (await initialDialog.count()) === 0, "close options")
  check(JSON.stringify(await table.locator("thead .xd-sort-label").allInnerTexts()) === JSON.stringify(["名称", "大小", "类型", "修改时间", "权限"]), "file table exposes sortable name, size, type, modified time and permission columns")
  const initialRows = await rows()
  check(initialRows.includes("projects") && initialRows.includes("notes.txt") && initialRows.includes("项目 资料") && initialRows.includes("受限目录"), "home table includes real directories and files")
  const firstFile = initialRows.findIndex(n => ["notes.txt"].includes(n))
  check(firstFile > initialRows.findIndex(n => n === "projects") && firstFile > initialRows.findIndex(n => n === "项目 资料"), "directories sort before files on the real listing")
  const notesRow = await pane.locator(`tr[data-file-name="notes.txt"]`).innerText()
  check(notesRow.includes("26 B") && notesRow.includes("644"), "file row displays real size and permissions " + notesRow.replace(/\s+/g, " "))
  const tree = pane.locator("aside.xd-dir-pane ul[role=tree]")
  check(await tree.getAttribute("aria-label") === "远端目录树", "directory tree has role tree and accessible name")
  await until(async () => (await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => el.dataset.treePath))).includes(CHINESE), "directory tree reflects listed directories")
  const treeBefore = await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => ({ path:el.dataset.treePath, current:el.classList.contains("current"), selected:el.getAttribute("aria-selected"), expanded:el.getAttribute("aria-expanded") })))
  check(!treeBefore.some(item => item.path.endsWith("notes.txt")) && !treeBefore.some(item => item.path.endsWith("说明.txt")), "directory tree lists only directories, never files")
  check(treeBefore.some(item => item.path === "/" ) && treeBefore.some(item => item.path === "/home") && treeBefore.find(item => item.path === HOME)?.current === true && treeBefore.find(item => item.path === HOME)?.selected === "true", "tree includes synthetic ancestors and marks canonical current directory")
  check(treeBefore.find(item => item.path === HOME + "/projects")?.expanded === "false", "collapsed directory reports aria-expanded false")
  await pane.getByRole("button", { name: "展开目录 " + CHINESE, exact: true }).click()
  await until(async () => (await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => el.dataset.treePath))).includes(VERSION), "expand Chinese directory loads child")
  check(true, "clicking tree toggle expands a Unicode/spaces directory")
  await pane.getByRole("button", { name: "折叠目录 " + CHINESE, exact: true }).click()
  await until(async () => !(await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => el.dataset.treePath))).includes(VERSION), "collapse hides child")
  check(true, "clicking tree toggle collapses the directory without losing home rows")
  await pane.locator("tr[data-file-name=projects]").dblclick()
  await expectPath(HOME + "/projects", "double click directory enters it")
  await until(async () => JSON.stringify(await rows()) === JSON.stringify(["readme.md"]), "projects lists only its direct child")
  check(true, "double-click changes both tree current and table to the same canonical directory")
  await pane.getByRole("button", { name: "上一级", exact: true }).click()
  await expectPath(HOME, "up returns to parent")
  await until(async () => (await rows()).includes("notes.txt"), "parent listing restored")
  // Large directories paint the first rows before mounting the rest. Navigation still uses all entries.
  const bulkNames = Array.from({ length: 160 }, (_, i) => `bulk-${String(i).padStart(3, '0')}.txt`)
  for (const name of bulkNames) fixture.files.set(HOME + '/projects/' + name, Buffer.from(name))
  await pane.locator('tr[data-file-name=projects] .xd-filename').dblclick()
  await expectPath(HOME + '/projects', 'open large directory by double-clicking its name')
  const firstBulk = pane.locator('tr[data-file-name="bulk-000.txt"]')
  await firstBulk.press('End')
  await until(async () => (await rows()).length === bulkNames.length + 1 && await page.evaluate(() => document.activeElement?.dataset.fileName === 'readme.md'), 'all rows mount and End reaches the final file')
  await page.keyboard.press('Home')
  check(await firstBulk.evaluate(el => el === document.activeElement), 'Home returns focus to the first row')
  for (const name of bulkNames) fixture.files.delete(HOME + '/projects/' + name)
  await pane.locator('button.xd-files-up').click()
  await expectPath(HOME, 'leave large directory')
  await pane.locator(`.xd-tree-row[data-tree-path="${HOME}/projects"] .xd-tree-name`).click()
  await expectPath(HOME + "/projects", "tree click navigates")
  await until(async () => (await rows()).includes("readme.md"), "tree and table current directory agree")
  check(await pane.locator(".xd-tree-row.current").getAttribute("data-tree-path") === HOME + "/projects" && await pane.locator(`.xd-tree-row[data-tree-path="${HOME}/projects"]`).getAttribute("aria-selected") === "true", "tree click updates aria-selected and current styling")
  check(await pane.locator(".xd-tree-row.current .xd-tree-toggle").isDisabled(), "current directory toggle is disabled when it has no loaded children")
  await go("../projects/../empty")
  await expectPath(HOME + "/empty", "relative ../ path normalized from current canonical path")
  await pane.locator(".xd-files-empty").waitFor({ state: "visible" })
  check((await pane.locator(".xd-files-empty").innerText()).includes("空目录") && (await pane.locator("tbody tr").count()) === 0, "empty directory shows a dedicated empty state")
  await pane.getByRole("button", { name: "上一级", exact: true }).click()
  await expectPath(HOME, "up from empty directory")
  await until(async () => (await rows()).includes("notes.txt"), "home listing after empty")
  check(true, "path bar and up button complete directory round trip")
  let delayed = false
  const routePattern = "**/shelldock/api/files/list**"
  await page.route(routePattern, async route => { if (!delayed && decodeURIComponent(route.request().url()).includes("详细说明")) { delayed = true; await sleep(650) } await route.continue() })
  await go(DEEP)
  await pane.locator(".xd-files-loading").waitFor({ state: "visible", timeout: 5000 })
  check((await pane.locator("table").count()) === 0 && (await pane.locator(".xd-files-loading").innerText()).includes("旧目录内容已清除"), "during an in-flight navigation loading state clears old rows instead of showing stale entries")
  await expectPath(DEEP, "absolute Unicode/spaces path reaches deep directory")
  await until(async () => (await rows()).includes("交付清单.txt"), "deep directory loads real file")
  check(delayed, "in-flight SFTP latency was observed through a real /files/list request")
  await until(async () => (await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => el.dataset.treePath))).includes(DEEP), "directory tree follows deep navigation")
  check(await pane.locator(".xd-tree-row.current").getAttribute("data-tree-path") === DEEP, "deep canonical path marked current in directory tree")
  await page.unroute(routePattern)
  await go("../../")
  await expectPath(VERSION + "/文档归档", "relative parent traversal out of nested Unicode directories")
  await until(async () => JSON.stringify(await rows()) === JSON.stringify(["2026年第四季度验收记录"]), "relative navigation lands in expected directory")
  check(true, "relative parent segments resolve from the current Unicode directory, not HOME")
  await go("../../")
  await expectPath(CHINESE, "relative traversal returns to Chinese parent")
  await go("版本 一/文档归档")
  await expectPath(VERSION + "/文档归档", "relative Chinese directory names resolve from the current parent")
  await until(async () => JSON.stringify(await rows()) === JSON.stringify(["2026年第四季度验收记录"]), "relative Unicode names round trip")
  await go(HOME + "/notes.txt")
  await expectPath(HOME + "/notes.txt", "file path surfaces error after loading ends")
  await until(async () => await pane.locator(".xd-files-error").getAttribute("data-error-code").catch(() => null) === "SFTP_NOT_DIRECTORY", "file as directory error")
  check((await pane.locator(".xd-files-error").innerText()).includes("不是可读取的目录") && (await pane.locator("table").count()) === 0 && (await pane.locator(".xd-files-loading").count()) === 0, "NOT_DIRECTORY error clears old directory rows and is not a generic failure")
  await go(HOME + "/不存在目录")
  await until(async () => await pane.locator(".xd-files-error").getAttribute("data-error-code").catch(() => null) === "SFTP_NOT_FOUND", "missing directory error")
  check((await pane.locator(".xd-files-error").innerText()).includes("不存在") && (await pane.locator("table").count()) === 0, "missing directory reports SFTP_NOT_FOUND and clears old rows")
  await go(HOME + "/受限目录")
  await until(async () => await pane.locator(".xd-files-error").getAttribute("data-error-code").catch(() => null) === "SFTP_PERMISSION_DENIED", "permission directory error")
  check((await pane.locator(".xd-files-error").innerText()).includes("无权限") && (await pane.locator("table").count()) === 0, "permission error reports denied and clears old rows")
  await go(HOME)
  await expectPath(HOME, "recover after errors")
  await until(async () => (await rows()).includes("notes.txt") && (await pane.locator(".xd-files-error").count()) === 0, "recovered directory has fresh rows and no stale error")
  check(true, "error banners recover on next successful navigation")
  await go(DEEP)
  await expectPath(DEEP, "return deep for breadcrumb")
  await until(async () => (await rows()).includes("交付清单.txt"), "deep listing before breadcrumb")
  await page.getByRole("button", { name: "选项中心", exact: true }).click()
  const settingsDialog = page.getByRole("dialog", { name: "选项中心" })
  await settingsDialog.waitFor({ state: "visible" })
  const styleControl = settingsDialog.locator(`[id="sd-control-general.addressBarStyle"]`)
  check(await styleControl.count() === 1, "address bar style appears in the real Options Center form")
  await styleControl.selectOption("breadcrumb")
  await settingsDialog.getByRole("button", { name: "应用并保存" }).click()
  await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "persist breadcrumb preference")
  check((await getJson("/bootstrap")).settings.values["general.addressBarStyle"] === "breadcrumb", "bootstrap settings persist breadcrumb without reload")
  await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await until(async () => (await settingsDialog.count()) === 0, "close options")
  const crumbNav = pane.locator(`nav[aria-label="远端目录路径（面包屑）"]`)
  await crumbNav.waitFor({ state: "visible", timeout: 8000 })
  check(await addressInput.count() === 0 && await currentPath() === DEEP, "switching to breadcrumb immediately replaces path input while preserving directory state")
  await page.setViewportSize({ width: 1180, height: 960 })
  const overflow = pane.locator("button.sd-crumb-overflow")
  await until(async () => await overflow.isVisible(), "long Unicode breadcrumb compacts to overflow button at narrower width")
  const visibleLabels = await crumbNav.locator("button.sd-crumb:not(.sd-crumb-overflow)").allInnerTexts()
  const currentCrumb = await crumbNav.locator(".sd-crumb.current").getAttribute("title")
  check(currentCrumb === DEEP && visibleLabels.includes("详细说明") && visibleLabels.length < 8, "breadcrumb keeps current segment and shows only fitting visible ancestors: " + visibleLabels.join(" / "))
  await overflow.click()
  const crumbMenu = crumbNav.locator(".sd-crumb-menu")
  await crumbMenu.waitFor({ state: "visible" })
  check(await overflow.getAttribute("aria-expanded") === "true" && await crumbMenu.getAttribute("role") === "menu", "ellipsis opens accessible overflow menu")
  const hiddenPaths = await crumbMenu.locator("[role=menuitem]").evaluateAll(list => list.map(el => ({ title:el.title, text:el.textContent })))
  check(hiddenPaths.some(item => item.title === CHINESE) && hiddenPaths.some(item => item.title === HOME), "overflow menu contains real hidden ancestors: " + hiddenPaths.map(item => item.text).join(" / "))
  await crumbMenu.locator(`[role=menuitem][title="${CHINESE}"]`).click()
  await expectPath(CHINESE, "selecting overflow ancestor navigates")
  await until(async () => (await rows()).includes("版本 一") && (await crumbMenu.count()) === 0, "overflow closes and target listing loads")
  check(true, "clicking a hidden ancestor edits real current directory through breadcrumb menu")
  await pane.locator("button.sd-address-edit").click()
  const editForm = pane.locator("form.sd-path-edit")
  await editForm.waitFor({ state: "visible" })
  const editInput = editForm.locator("input[aria-label=远端目录路径]")
  check(await editInput.inputValue() === CHINESE, "pencil opens edit form prefilled with canonical current path")
  await until(async () => await editInput.evaluate(el => el === document.activeElement), "pencil places focus in path input")
  check(true, "pencil focuses the edit input asynchronously without losing canonical value")
  await editInput.press("Escape")
  await until(async () => (await editForm.count()) === 0, "Esc cancels breadcrumb edit")
  check(await currentPath() === CHINESE && await crumbNav.isVisible(), "Esc leaves directory and breadcrumb untouched")
  await pane.locator(".sd-address .sd-crumb-sep").first().dblclick()
  await editForm.waitFor({ state: "visible" })
  check(await editInput.inputValue() === CHINESE, "double-clicking breadcrumb whitespace enters edit mode with canonical path")
  await editInput.fill(HOME + "/empty")
  await editInput.press("Enter")
  await expectPath(HOME + "/empty", "breadcrumb edit submits absolute path")
  await pane.locator(".xd-files-empty").waitFor({ state: "visible" })
  check(true, "edited breadcrumb path submits and renders empty directory")
  await page.setViewportSize({ width: 1500, height: 1000 })
  await page.getByRole("button", { name: "选项中心", exact: true }).click()
  await settingsDialog.waitFor({ state: "visible" })
  await settingsDialog.locator(`[id="sd-control-general.addressBarStyle"]`).selectOption("path")
  await settingsDialog.getByRole("button", { name: "应用并保存" }).click()
  await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "persist switch back to path")
  check((await getJson("/bootstrap")).settings.values["general.addressBarStyle"] === "path", "path mode persists as user choice")
  await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await until(async () => (await settingsDialog.count()) === 0, "close options after switching back")
  await until(async () => await addressInput.isVisible(), "path input returns immediately")
  check(await pane.locator(`nav[aria-label="远端目录路径（面包屑）"]`).count() === 0 && await currentPath() === HOME + "/empty", "switching back to path restores input without losing directory")
  await go(HOME + "/projects")
  await expectPath(HOME + "/projects", "projects navigation completes before next address entry")
  // Stage 04.2 (FILE-02): real SFTP sortable columns, locale-aware type labels, debounced current-directory filtering,
  // visible-only selection/range behavior, refresh retention and non-recursive folder search.
  const SORT_ROOT = HOME + "/排序 筛选"
  const ARCHIVE = SORT_ROOT + "/Archive"
  const NAME_ASC = ["Archive", "z-dir", "Alpha.txt", "beta.txt", "broken-a", "broken-z", "good-link.txt", "report.txt"]
  const NAME_DESC = ["z-dir", "Archive", "report.txt", "good-link.txt", "broken-z", "broken-a", "beta.txt", "Alpha.txt"]
  const SIZE_ASC = ["Archive", "z-dir", "beta.txt", "good-link.txt", "Alpha.txt", "report.txt", "broken-a", "broken-z"]
  const SIZE_DESC = ["Archive", "z-dir", "report.txt", "Alpha.txt", "good-link.txt", "beta.txt", "broken-a", "broken-z"]
  const TYPE_ZH_ASC = ["Archive", "z-dir", "good-link.txt", "broken-a", "broken-z", "Alpha.txt", "beta.txt", "report.txt"]
  const TYPE_ZH_DESC = ["Archive", "z-dir", "Alpha.txt", "beta.txt", "report.txt", "broken-a", "broken-z", "good-link.txt"]
  const TYPE_EN_ASC = ["Archive", "z-dir", "broken-a", "broken-z", "Alpha.txt", "beta.txt", "report.txt", "good-link.txt"]
  const TYPE_EN_DESC = ["Archive", "z-dir", "good-link.txt", "Alpha.txt", "beta.txt", "report.txt", "broken-a", "broken-z"]
  const MTIME_ASC = ["z-dir", "Archive", "broken-a", "report.txt", "good-link.txt", "Alpha.txt", "beta.txt", "broken-z"]
  const MTIME_DESC = ["Archive", "z-dir", "broken-z", "beta.txt", "Alpha.txt", "good-link.txt", "report.txt", "broken-a"]
  const PERMS_ASC = ["z-dir", "Archive", "beta.txt", "Alpha.txt", "report.txt", "broken-a", "broken-z", "good-link.txt"]
  const PERMS_DESC = ["Archive", "z-dir", "broken-a", "broken-z", "good-link.txt", "report.txt", "Alpha.txt", "beta.txt"]
  const FILTER_A_DESC = ["Archive", "Alpha.txt", "beta.txt", "broken-a"]
  const sortButton = key => pane.locator('thead .xd-sort-button[data-sort-key="' + key + '"]')
  const sortState = () => pane.locator("thead th").evaluateAll(list => list.map(th => ({ key: th.querySelector(".xd-sort-button")?.dataset.sortKey || "", label: th.querySelector(".xd-sort-label")?.textContent || "", sort: th.getAttribute("aria-sort") || "", arrow: th.querySelector(".xd-sort-arrow")?.textContent || "" })))
  const waitSort = (key, dir, label) => until(async () => { const list = await sortState(); const active = list.find(item => item.key === key); return Boolean(active && active.sort === (dir === "asc" ? "ascending" : "descending") && active.arrow === (dir === "asc" ? "↑" : "↓") && list.filter(item => item.sort !== "none").length === 1) }, label || "sort " + key + " " + dir)
  const waitRows = (expected, label) => until(async () => JSON.stringify(await rows()) === JSON.stringify(expected), label || "rows " + expected.join(", "))
  const selectedInUi = () => pane.locator('tbody tr[aria-selected="true"]').evaluateAll(list => list.map(row => row.dataset.fileName))
  const liveCount = () => pane.locator(".xd-files-current span[aria-live=polite]").innerText()
  const searchToggle = pane.locator("button.xd-files-search-toggle")
  const searchInput = pane.locator("input.xd-file-search-input")
  const searchClear = pane.locator("button.xd-file-search-clear")
  const downloadBtn = pane.locator("button.xd-files-download")
  const typeLabels = () => pane.locator("td.xd-file-type").allInnerTexts()
  await go(SORT_ROOT)
  await expectPath(SORT_ROOT, "navigate to the deterministic sorting/filtering fixture")
  await waitRows(NAME_ASC, "default name ascending rows with directories pinned first")
  const fileHelp = pane.locator('.xd-files-help')
  check(!await fileHelp.evaluate(el => el.open), 'file help leaves space for the list by default')
  await fileHelp.locator('summary').press('Enter')
  check((await fileHelp.innerText()).includes('F2 重命名') && (await fileHelp.innerText()).includes('根目录不可改名或删除'), 'keyboard users can reveal shortcuts and root protection')
  await fileHelp.locator('summary').press('Enter')
  check(!await fileHelp.evaluate(el => el.open), 'keyboard users can collapse file help without changing folders')
  let heads = await sortState()
  check(heads.map(item => item.label).join("|") === "名称|大小|类型|修改时间|权限" && heads[0].sort === "ascending" && heads[0].arrow === "↑" && heads.slice(1).every(item => item.sort === "none" && item.arrow === ""), "table defaults to directories-first name ascending with one accessible active sort arrow")
  const alphaRow = pane.locator('tr[data-file-name="Alpha.txt"]')
  const reportRow = pane.locator('tr[data-file-name="report.txt"]')
  const alphaMeta = { size: await alphaRow.locator(".xd-file-size").innerText(), type: await alphaRow.locator(".xd-file-type").innerText(), mtime: await alphaRow.locator(".xd-file-mtime").innerText(), perms: await alphaRow.locator(".xd-file-perms").innerText() }
  const reportMtime = { text: await reportRow.locator(".xd-file-mtime").innerText(), title: await reportRow.locator(".xd-file-mtime").getAttribute("title") }
  check(alphaMeta.size === "18 B" && alphaMeta.type === "文件" && alphaMeta.perms === "640" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(alphaMeta.mtime) && reportMtime.title === "2024-06-07T08:09:10.000Z" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(reportMtime.text), "rows show formatted size/type/permissions and local full timestamp over raw SFTP mtime")
  const goodRow = pane.locator('tr[data-file-name="good-link.txt"]')
  const brokenRows = pane.locator('tbody tr[data-broken="true"]')
  const iconOf = node => node.locator('.xd-filename').getAttribute('data-file-icon')
  check(await iconOf(alphaRow) === 'text' && await iconOf(goodRow) === 'link' && await iconOf(brokenRows.first()) === 'broken', 'folder listing uses distinct text and link icons')
  check(await alphaRow.locator('.xd-filename').evaluate(el => {
    const glyph = getComputedStyle(el, '::before')
    return el.textContent === 'Alpha.txt' && glyph.maskImage !== 'none' && parseFloat(glyph.width) > 0
  }), 'file glyph is rendered without adding text to names')
  const goodColor = await goodRow.locator(".xd-filename").evaluate(el => getComputedStyle(el).color)
  const brokenColor = await brokenRows.first().locator(".xd-filename").evaluate(el => getComputedStyle(el).color)
  check((await brokenRows.count()) === 2 && JSON.stringify(await brokenRows.evaluateAll(list => list.map(row => row.dataset.fileName))) === JSON.stringify(["broken-a", "broken-z"]) && (await goodRow.locator(".xd-file-type").innerText()) === "链接" && (await goodRow.locator(".xd-filename").innerText()).includes("→ report.txt") && (await goodRow.getAttribute("data-broken")) === null && (await brokenRows.first().locator(".xd-file-type").innerText()) === "失效链接" && (await brokenRows.first().locator(".xd-file-size").innerText()) === "—" && goodColor !== brokenColor, "real SFTP readlink/stat distinguishes valid links from broken links, shows targets and danger styling")
  await sortButton("name").click()
  await waitSort("name", "desc")
  await waitRows(NAME_DESC, "name descending rows (directories remain first but reverse by name)")
  check(true, "clicking the active name column flips only its direction and sorts real rows descending")
  await sortButton("size").click()
  await waitSort("size", "asc")
  await waitRows(SIZE_ASC, "size ascending rows")
  check(true, "changing column starts ascending: numeric size order, directory ties by name, broken links last")
  await sortButton("size").click()
  await waitSort("size", "desc")
  await waitRows(SIZE_DESC, "size descending rows")
  check(true, "clicking active size column reverses regular file sizes while directories and broken links keep stable name order")
  await sortButton("type").click()
  await waitSort("type", "asc")
  await waitRows(TYPE_ZH_ASC, "type ascending zh rows")
  check(JSON.stringify(await typeLabels()) === JSON.stringify(["文件夹", "文件夹", "链接", "失效链接", "失效链接", "文件", "文件", "文件"]), "Chinese type sort groups localized labels as 链接, 失效链接, 文件 with directories prepended")
  const originalLang = await page.evaluate(() => document.documentElement.lang)
  await page.evaluate(() => { document.documentElement.lang = "en-US" })
  await waitRows(TYPE_EN_ASC, "English ascending type rows after document lang changes")
  await until(async () => JSON.stringify(await typeLabels()) === JSON.stringify(["Folder", "Folder", "Broken link", "Broken link", "File", "File", "File", "Link"]), "English type labels follow html lang")
  check(true, "changing document html lang to English reformats type cells and re-sorts the same type column")
  await sortButton("type").click()
  await waitSort("type", "desc")
  await waitRows(TYPE_EN_DESC, "English descending type rows")
  check(JSON.stringify(await typeLabels()) === JSON.stringify(["Folder", "Folder", "Link", "File", "File", "File", "Broken link", "Broken link"]), "English descending locates Link before File before Broken link with names stable inside equal labels")
  await page.evaluate(lang => { document.documentElement.lang = lang }, originalLang)
  await waitRows(TYPE_ZH_DESC, "Chinese descending type rows after restoring document lang")
  await until(async () => JSON.stringify(await typeLabels()) === JSON.stringify(["文件夹", "文件夹", "文件", "文件", "文件", "失效链接", "失效链接", "链接"]), "Chinese type labels restored")
  check(true, "restoring html lang returns Chinese labels and re-sorts the active column back to localized order")
  await sortButton("mtime").click()
  await waitSort("mtime", "asc")
  await waitRows(MTIME_ASC, "mtime ascending rows")
  check(true, "modified-time ascending uses full timestamps (including second precision) while keeping directories grouped first")
  await sortButton("mtime").click()
  await waitSort("mtime", "desc")
  await waitRows(MTIME_DESC, "mtime descending rows")
  check(true, "clicking modified time again reverses the full timestamp ordering")
  await sortButton("permissions").click()
  await waitSort("permissions", "asc")
  await waitRows(PERMS_ASC, "permissions ascending rows")
  check(true, "permissions ascending compares numeric rwx bits (600 < 640 < 644 < 777; directory 700 < 755)")
  await sortButton("permissions").click()
  await waitSort("permissions", "desc")
  await waitRows(PERMS_DESC, "permissions descending rows")
  check(true, "permissions descending reverses numeric bits and keeps equal-permission links ordered by name")
  await sortButton("name").click()
  await waitSort("name", "asc")
  await waitRows(NAME_ASC, "name ascending restored by switching columns")
  check(true, "switching back to an inactive column always starts ascending and restores the default ordering")
  // Filtering: a hidden selection is pruned, cannot become a download target, and never revives after clearing.
  const actions = pane.locator('.xd-file-actions')
  const returnToDirectoryActions = async () => {
    // A completed upload selects the newly published roots in the current directory.
    await until(async () => await pane.getAttribute('data-upload-state') === 'idle' && await actions.locator('.xd-files-more').isEnabled(), 'directory has settled after any in-flight upload')
    const clear = actions.locator('.xd-files-clear-selection')
    if (await clear.isVisible()) await clear.click()
    await actions.locator('.xd-files-upload').waitFor({ state: 'visible' })
  }
  const beta = pane.locator('tr[data-file-name="beta.txt"]')
  check(await actions.getAttribute('data-mode') === 'directory' && await actions.locator('.xd-files-upload-folder').isVisible() && await downloadBtn.count() === 0, 'no selection offers directory actions only')
  await beta.click()
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["beta.txt"]), "select beta before filtering")
  check(await downloadBtn.isEnabled(), "a single selected regular file enables the download action before filtering")
  check(await actions.getAttribute('data-mode') === 'selection' && await actions.locator('.xd-files-edit').isVisible() && await actions.locator('.xd-files-upload').count() === 0, 'one regular file replaces directory actions with editing and download actions')
  await actions.locator('.xd-files-more').click()
  check(await pane.locator('[data-menu-item=upload-folder]').isVisible() && await pane.locator('[data-menu-item=create-file]').isVisible(), 'More keeps directory actions accessible during a selection')
  await page.keyboard.press('Escape')
  await actions.locator('.xd-files-clear-selection').click()
  check((await selectedInUi()).length === 0 && await beta.evaluate(el => el === document.activeElement), 'clearing a selection returns focus to its row')
  await beta.click()
  await beta.press('Escape')
  check(await actions.getAttribute('data-mode') === 'directory', 'Escape from the table returns to directory actions')
  await beta.click()
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await until(() => searchInput.evaluate(el => el === document.activeElement), "opening search focuses its input")
  const beforeDebounce = await page.evaluate(() => {
    const tool = document.querySelector("#sd-tool-pane .xd-tool.xd-files")
    const input = tool.querySelector(".xd-file-search-input")
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "ALPHA")
    input.dispatchEvent(new Event("input", { bubbles: true }))
    return { names: [...tool.querySelectorAll("tbody tr")].map(row => row.dataset.fileName), count: tool.querySelector(".xd-files-current span[aria-live]").textContent }
  })
  check(JSON.stringify(beforeDebounce.names) === JSON.stringify(NAME_ASC) && beforeDebounce.count === "共 8 项", "typed search text does not immediately filter rows or change the committed count during the debounce window")
  await waitRows(["Alpha.txt"], "uppercase ALPHA matches Alpha.txt after debounce")
  check((await liveCount()) === "共 8 项 · 匹配 1 项" && (await selectedInUi()).length === 0 && await downloadBtn.count() === 0, "case-insensitive debounced filter hides other rows, prunes the hidden selection and removes download")
  await pane.locator('tr[data-file-name="Alpha.txt"]').click()
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["Alpha.txt"]), "select visible filtered file")
  check(await downloadBtn.isEnabled(), "a visible selected result becomes the actionable target")
  await searchInput.focus()
  await searchInput.press("Escape")
  await until(async () => (await pane.locator(".xd-file-search").count()) === 0 && JSON.stringify(await rows()) === JSON.stringify(NAME_ASC), "Escape closes search and restores all rows")
  check((await liveCount()) === "共 8 项" && JSON.stringify(await selectedInUi()) === JSON.stringify(["Alpha.txt"]) && await downloadBtn.isEnabled(), "Esc clears filtering while retaining the still-visible selection; pruned hidden names do not revive")
  await until(async () => await searchToggle.evaluate(el => el === document.activeElement), "Esc returns focus to the search toggle")
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await searchInput.fill("REPORT")
  await waitRows(["report.txt"], "case-insensitive REPORT filter")
  check((await liveCount()) === "共 8 项 · 匹配 1 项" && (await selectedInUi()).length === 0 && await downloadBtn.count() === 0, "changing the filter prunes Alpha.txt once it is hidden and removes the download target")
  await searchInput.fill("good")
  await searchInput.press("Enter")
  await waitRows(["good-link.txt"], "Enter applies the current query without waiting for debounce")
  check((await liveCount()) === "共 8 项 · 匹配 1 项" && (await searchInput.inputValue()) === "good", "Enter commits a valid symlink result immediately")
  await searchClear.click()
  await until(async () => (await pane.locator(".xd-file-search").count()) === 0 && JSON.stringify(await rows()) === JSON.stringify(NAME_ASC), "clear button closes search and restores all rows")
  check((await liveCount()) === "共 8 项" && (await selectedInUi()).length === 0 && await downloadBtn.count() === 0, "× button clears the filter, closes search, and leaves no actionable selection")
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await searchInput.fill("zzz-no-such-file")
  await pane.locator(".xd-files-nomatch").waitFor({ state: "visible" })
  const noMatch = pane.locator(".xd-files-nomatch")
  const noMatchText = await noMatch.innerText()
  check((await noMatch.getAttribute("data-filter")) === "zzz-no-such-file" && noMatchText.includes("没有匹配的文件或文件夹") && noMatchText.includes("当前筛选：") && await pane.locator("table[aria-label=远端目录内容]").count() === 0 && (await liveCount()) === "共 8 项 · 匹配 0 项" && await downloadBtn.count() === 0, "a no-match query shows an explicit filtered empty state, removes the stale table, and has no download target")
  await searchInput.press("Escape")
  await until(async () => (await pane.locator(".xd-files-nomatch").count()) === 0 && JSON.stringify(await rows()) === JSON.stringify(NAME_ASC), "Escape clears no-match state")
  check(true, "Esc recovers from a no-match filter to the complete directory")
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await until(() => searchInput.evaluate(el => el === document.activeElement), "empty reopened input focused")
  await pane.locator(".xd-files-current strong").first().click()
  await until(async () => (await pane.locator(".xd-file-search").count()) === 0, "click outside empty search closes it")
  check(JSON.stringify(await rows()) === JSON.stringify(NAME_ASC) && await searchToggle.isVisible(), "clicking outside an empty filter box dismisses search and leaves the complete listing")
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await searchInput.fill("beta")
  await waitRows(["beta.txt"], "beta filter before outside click")
  await pane.locator(".xd-files-current").click()
  await sleep(120)
  check((await pane.locator(".xd-file-search").count()) === 1 && (await searchInput.inputValue()) === "beta" && JSON.stringify(await rows()) === JSON.stringify(["beta.txt"]) && (await liveCount()) === "共 8 项 · 匹配 1 项", "clicking outside a non-empty filter keeps search open and its query/results intact")
  await searchInput.fill("inside")
  await searchInput.press("Enter")
  await pane.locator(".xd-files-nomatch").waitFor({ state: "visible" })
  check((await pane.locator(".xd-files-nomatch").getAttribute("data-filter")) === "inside" && JSON.stringify(await rows()) === "[]", "searching for a filename that only exists inside a child folder yields no match, not recursive results")
  await searchInput.press("Escape")
  await waitRows(NAME_ASC, "full rows before folder search")
  const treePathsBeforeFilter = await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => el.dataset.treePath))
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await searchInput.fill("Archive")
  await searchInput.press("Enter")
  await waitRows(["Archive"], "folder name search returns the directory itself")
  check((await typeLabels())[0] === "文件夹" && (await liveCount()) === "共 8 项 · 匹配 1 项" && JSON.stringify(await pane.locator(".xd-tree-row").evaluateAll(list => list.map(el => el.dataset.treePath))) === JSON.stringify(treePathsBeforeFilter), "filtering includes a matching folder while leaving the directory tree unfiltered")
  await pane.locator('tr[data-file-name="Archive"]').dblclick()
  await expectPath(ARCHIVE, "double-click matching folder enters it")
  await waitRows(["inside.txt"], "nested child listing after entering folder")
  check((await pane.locator(".xd-file-search").count()) === 0 && (await searchToggle.count()) === 1 && (await liveCount()) === "共 1 项" && (await selectedInUi()).length === 0, "entering a directory clears filter, search UI and selection and loads only its direct children")
  await pane.getByRole("button", { name: "上一级", exact: true }).click()
  await expectPath(SORT_ROOT, "up returns to sorted/filter fixture root")
  await waitRows(NAME_ASC, "sort choice survives ordinary navigation after filter reset")
  check((await pane.locator(".xd-file-search").count()) === 0 && (await selectedInUi()).length === 0, "ordinary navigation resets filtering and selection but keeps the sort preference")
  // Refresh with a real held /files/list response: loading clears rows but keeps search/sort; ready restores filter and visible selection.
  await sortButton("size").click()
  await waitSort("size", "asc")
  await sortButton("size").click()
  await waitSort("size", "desc")
  await waitRows(SIZE_DESC, "size descending before refresh")
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await searchInput.fill("a")
  await searchInput.press("Enter")
  await waitRows(FILTER_A_DESC, "filter a with size descending before refresh")
  await pane.locator('tr[data-file-name="beta.txt"]').click()
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["beta.txt"]), "select visible beta for refresh retention")
  let releaseRefresh
  const refreshGate = new Promise(resolve => { releaseRefresh = resolve })
  const refreshPattern = "**/shelldock/api/files/list**"
  await page.route(refreshPattern, async route => { await refreshGate; await route.continue() })
  await pane.locator("button.xd-files-refresh").click()
  await pane.locator(".xd-files-loading").waitFor({ state: "visible", timeout: 5000 })
  check((await pane.locator("table[aria-label=远端目录内容]").count()) === 0 && (await pane.locator(".xd-file-search").count()) === 1 && (await searchInput.inputValue()) === "a" && (await pane.locator(".xd-files-loading").innerText()).includes("旧目录内容已清除"), "during real in-flight refresh old rows clear while open search input and query text remain")
  releaseRefresh()
  await until(async () => (await pane.locator(".xd-files-loading").count()) === 0 && JSON.stringify(await rows()) === JSON.stringify(FILTER_A_DESC), "refresh response reloads filtered rows")
  await page.unroute(refreshPattern)
  heads = await sortState()
  check(heads.find(item => item.key === "size")?.sort === "descending" && heads.find(item => item.key === "size")?.arrow === "↓" && heads.filter(item => item.sort !== "none").length === 1, "refresh retains active size descending sort and arrow")
  check((await pane.locator(".xd-file-search").count()) === 1 && (await searchInput.inputValue()) === "a" && (await liveCount()) === "共 8 项 · 匹配 4 项" && JSON.stringify(await selectedInUi()) === JSON.stringify(["beta.txt"]) && await downloadBtn.isEnabled(), "refresh retains search text, committed filter/count, and visible selected download target")
  await searchInput.fill("r")
  await searchInput.press("Enter")
  await waitRows(["Archive", "z-dir", "report.txt", "broken-a", "broken-z"], "filter r under size descending")
  check((await liveCount()) === "共 8 项 · 匹配 5 项" && (await selectedInUi()).length === 0, "changing the query after refresh prunes the now-hidden beta selection")
  await pane.locator('tr[data-file-name="report.txt"]').click()
  await pane.locator('tr[data-file-name="broken-a"]').click({ modifiers: ["Shift"] })
  check(JSON.stringify(await selectedInUi()) === JSON.stringify(["report.txt", "broken-a"]) && await downloadBtn.count() === 0, "Shift range is limited to the visible filtered slice; hidden full-list rows are never selected")
  await searchInput.focus()
  await searchInput.press("Escape")
  await waitRows(SIZE_DESC, "clearing filter returns complete rows with sort retained")
  check(JSON.stringify(await selectedInUi()) === JSON.stringify(["report.txt", "broken-a"]) && await downloadBtn.count() === 0, "visible-only range selections remain selected after clearing filter but do not enable a multi-target download")
  await pane.locator('tr[data-file-name="broken-a"]').click()
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["broken-a"]), "select broken symlink alone")
  check(await downloadBtn.count() === 0, "a selected broken symlink alone is not a valid download target")
  await sortButton("permissions").click()
  await waitSort("permissions", "asc")
  await sortButton("permissions").click()
  await waitSort("permissions", "desc")
  await waitRows(PERMS_DESC, "leave first session sorted by permissions descending")
  check(true, "first session sorting state prepared for cross-session isolation checks")

  await go(HOME + "/projects")
  await expectPath(HOME + "/projects", "first session moves to projects")
  await until(async () => (await rows()).includes("readme.md"), "first session projects rows")
  await post("/hosts/save", { name: SECOND_HOST, address: "127.0.0.1", port: fixture.port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: { exec: { enabled:true } } })
  const secondQuick = page.locator(".sd-quick [role=option][data-kind=host]", { hasText: SECOND_HOST })
  await until(async () => (await secondQuick.count()) === 1, "second saved host appears")
  await secondQuick.first().dblclick()
  const sessionTabs = page.locator(".sd-session-tab")
  await until(async () => (await sessionTabs.count()) === 2, "second saved host opens a new tab without replacing the first session")
  check(!(await confirmDialog.isVisible()), "known_hosts already verified for this address and port is reused by the second host")
  const selectedTab = page.locator(".sd-session-tab[data-selected=true]")
  await until(async () => (await sessionTabs.count()) === 2 && await selectedTab.getAttribute("data-tab-status") === "connected", "second real SSH session connected")
  await expectPath(HOME, "second session opens its own controller at HOME")
  await until(async () => (await rows()).includes("notes.txt"), "second session home listing")
  heads = await sortState()
  check(heads[0].key === "name" && heads[0].sort === "ascending" && heads.every(item => item.sort === "none" || item.key === "name") && (await pane.locator(".xd-file-search").count()) === 0, "new second session starts with default name ascending sort and no inherited search from the first session")
  await go(VERSION)
  await expectPath(VERSION, "second session browses Unicode directory")
  await until(async () => (await rows()).includes("文档归档"), "second session lists version contents")
  await sortButton("size").click()
  await waitSort("size", "asc")
  await sortButton("size").click()
  await waitSort("size", "desc")
  await searchToggle.click()
  await searchInput.waitFor({ state: "visible" })
  await searchInput.fill("档")
  await searchInput.press("Enter")
  await waitRows(["文档归档"], "second session local filter while sorting by size")
  check((await liveCount()) === "共 2 项 · 匹配 1 项" && (await pane.locator(".xd-file-search").count()) === 1, "second session independently sets size descending sort and a live folder filter")
  await sessionTabs.filter({ hasText: HOST_NAME }).locator(".sd-tab-label").click()
  await until(async () => (await selectedTab.innerText()).includes(HOST_NAME), "select first session tab")
  await expectPath(HOME + "/projects", "first session retained its own directory")
  await until(async () => JSON.stringify(await rows()) === JSON.stringify(["readme.md"]), "first session retained its own rows")
  check(true, "switching sessions restores the first session directory independently")
  heads = await sortState()
  check(heads.find(item => item.key === "permissions")?.sort === "descending" && heads.find(item => item.key === "permissions")?.arrow === "↓" && (await pane.locator(".xd-file-search").count()) === 0, "returning to first session restores its own permissions descending sort without inheriting the second session search")
  await sessionTabs.filter({ hasText: SECOND_HOST }).locator(".sd-tab-label").click()
  await until(async () => (await selectedTab.innerText()).includes(SECOND_HOST), "select second session tab")
  await expectPath(VERSION, "second session retained its own directory")
  await until(async () => (await rows()).includes("文档归档"), "second session retained its own rows")
  check(true, "two live SFTP sessions keep independent controller state and selection")
  await waitRows(["文档归档"], "second session retained filtered rows")
  heads = await sortState()
  check(heads.find(item => item.key === "size")?.sort === "descending" && heads.find(item => item.key === "size")?.arrow === "↓" && (await searchInput.inputValue()) === "档" && (await liveCount()) === "共 2 项 · 匹配 1 项", "returning to second session restores its own size descending sort, open search text and filtered folder result")
  await sessionTabs.filter({ hasText: HOST_NAME }).locator(".sd-tab-label").click()
  await expectPath(HOME + "/projects", "first selected again for disconnect")
  const live = (await getJson("/sessions")).sessions
  check(live.length === 2, "two real SSH sessions owned by server")
  const firstLive = live.find(item => item.title === HOST_NAME)
  assert.ok(firstLive, "first session server-side identity")
  // Stage 04.3 FILE-06 / FILE-08: real-browser mutations against the SFTP fixture.
  const WORK = HOME + "/操作 验收"
  const EMPTY_CREATED = WORK + "/新文件夹 一"
  const FILTER_RENAMED = WORK + "/改名后清筛选.txt"
  const FILTER_CREATED = WORK + "/新建不命中.txt"
  const TREE_CREATED = WORK + "/保留目标/树中新建文件.txt"
  const ORIGINAL_FILE = WORK + "/原文件.txt"
  const ORIGINAL_BYTES = Buffer.from("ORIGINAL-CONTENT-不可覆盖-0123456789")
  const EMPTY_DELETE = WORK + "/待删空目录"
  const MULTI_EMPTY = WORK + "/多选空目录"
  const SOURCE_DIR = WORK + "/原目录 旧名"
  const RENAMED_DIR = WORK + "/原目录 新名"
  const FINAL_DIR = WORK + "/目录再次改名"
  const KEEP_DIR = WORK + "/保留目标"
  const LINK_PATH = WORK + "/目录链接"
  const LARGE_DIR = WORK + "/待删大树"
  const CANCEL_DIR = WORK + "/取消目录"
  const PARTIAL_DIR = WORK + "/部分失败"
  fixture.dirs.add(WORK); fixture.dirs.add(MULTI_EMPTY)
  fixture.dirs.add(EMPTY_DELETE); fixture.dirs.add(SOURCE_DIR); fixture.dirs.add(KEEP_DIR)
  fixture.dirs.add(LARGE_DIR); fixture.dirs.add(CANCEL_DIR); fixture.dirs.add(PARTIAL_DIR)
  fixture.files.set(ORIGINAL_FILE, ORIGINAL_BYTES)
  fixture.files.set(WORK + "/命中 旧名.txt", Buffer.from("rename-original-content"))
  fixture.files.set(WORK + "/多选甲.txt", Buffer.from("multi-a"))
  fixture.files.set(WORK + "/多选乙.txt", Buffer.from("multi-b"))
  fixture.files.set(WORK + "/取消确认.txt", Buffer.from("must-survive-cancel"))
  fixture.files.set(WORK + "/筛选基准.txt", Buffer.from("filter-baseline"))
  fixture.files.set(SOURCE_DIR + "/子文件.txt", Buffer.from("child-follows-directory-rename"))
  fixture.files.set(KEEP_DIR + "/保留内容.txt", Buffer.from("symlink-target-must-survive"))
  fixture.files.set(PARTIAL_DIR + "/保留锁定.txt", Buffer.from("locked-file-remains"))
  fixture.files.set(PARTIAL_DIR + "/已删除.txt", Buffer.from("partial-success-file"))
  fixture.symlinks.set(LINK_PATH, "保留目标")
  for (let index = 1; index <= 40; index++) {
    fixture.files.set(LARGE_DIR + "/批量 " + String(index).padStart(2, "0") + ".txt", Buffer.from("large-" + index))
    fixture.files.set(CANCEL_DIR + "/取消 " + String(index).padStart(2, "0") + ".txt", Buffer.from("cancel-" + index))
  }
  const mutationLog = []
  page.on("request", request => {
    const pathname = new URL(request.url()).pathname
    if (/^\/shelldock\/api\/files\/(create|rename|delete|delete-cancel)$/.test(pathname)) mutationLog.push({ method: request.method(), pathname, body: request.postData() })
  })
  const mutationCount = route => mutationLog.filter(item => item.pathname.endsWith(route)).length
  const menu = page.locator(".xd-context-menu[role=menu]")
  const menuItem = name => menu.getByRole("menuitem", { name, exact: true })
  const menuLabels = () => menu.locator(".xd-context-item").allInnerTexts()
  const entryDialog = kind => page.locator('.xd-dialog-overlay[data-dialog-kind="' + kind + '"]')
  const deleteDialog = phase => page.locator('.xd-dialog-overlay[data-delete-phase="' + phase + '"]')
  const deleteNotice = pane.locator('.xd-delete-notice[role="status"]')
  const row = name => pane.locator('tr[data-file-name="' + name + '"]')
  const treeRow = target => pane.locator('.xd-tree-row[data-tree-path="' + target + '"]')
  const sortedSelection = async () => (await selectedInUi()).slice().sort()
  const closeDeleteNotice = async () => { await deleteNotice.locator('.xd-delete-notice-close').click(); await until(async () => (await deleteNotice.count()) === 0, "delete notice dismissed") }
  const waitCompletedNotice = async (status, label) => { await until(async () => (await deleteNotice.count()) === 1 && (await deleteNotice.getAttribute('data-delete-status')) === status, label); return await deleteNotice.innerText() }
  await go(WORK)
  await expectPath(WORK, "first session browses isolated Stage 04.3 work directory")
  await until(async () => (await rows()).includes("待删大树") && (await rows()).includes("目录链接"), "mutation fixture listing ready")
  await sortButton("name").click()
  await waitSort("name", "asc")
  check((await rows()).length === 14 && (await rows()).every(name => fixture.dirs.has(WORK + "/" + name) || fixture.files.has(WORK + "/" + name) || fixture.symlinks.has(WORK + "/" + name)), "isolated mutation fixture has 14 real SFTP entries under name ascending")

  // FILE-06 AC1: blank table context menu creates a legal folder, then an empty-directory menu creates a file.
  const blankTableMenu = async (label) => {
    const wrapper = pane.locator(".xd-files-tablewrap")
    const box = await wrapper.boundingBox(); assert.ok(box, label + " table bounds")
    await wrapper.dispatchEvent("contextmenu", { bubbles: true, cancelable: true, button: "right", clientX: box.x + 4, clientY: box.y + 4 })
    await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "table", label + " table context menu")
  }
  await blankTableMenu("blank table")
  check(JSON.stringify(await menuLabels()) === JSON.stringify(["新建文件夹", "新建文件", "粘贴"]), "blank table context menu offers create directory, create file and clipboard paste only")
  await menuItem("新建文件夹").click()
  let dialog = entryDialog("create-dir")
  await dialog.waitFor({ state: "visible" })
  let nameInput = dialog.locator('input[aria-label="名称"]'); let entryError = dialog.locator('.xd-dialog-error[role="alert"]'); let submitButton = dialog.locator('.xd-dialog-submit')
  await until(async () => await nameInput.evaluate(el => document.activeElement === el), "create folder name input focused")
  check((await dialog.locator('#xd-entry-dialog-title').innerText()) === "新建文件夹" && (await submitButton.innerText()) === "创建文件夹", "legal create-folder dialog is labeled and ready")
  const dirsBeforeInvalid = [...fixture.dirs].sort(); const filesBeforeInvalid = [...fixture.files.keys()].sort()
  const invalidNames = [["", "empty"], [".", "dot"], ["..", "dot-dot"], ["非法/名称", "slash"], ["非法\\名称", "backslash"], ["原文件.txt", "duplicate"]]
  for (const [candidate, kind] of invalidNames) {
    await nameInput.fill(candidate); await submitButton.click()
    await until(async () => (await entryError.count()) === 1 && (await entryError.innerText()).trim().length > 0, "invalid create name " + kind + " error")
    const message = await entryError.innerText()
    check(kind === "duplicate" ? message.includes("已存在") && message.includes("原文件.txt") : message.length > 0, "local validation explains rejected " + kind + " create name")
    check((await dialog.isVisible()) && (await nameInput.inputValue()) === candidate && await submitButton.isEnabled(), "rejected " + kind + " create keeps editable dialog without busy submit")
  }
  check(mutationCount("/files/create") === 0 && mutationCount("/files/rename") === 0 && mutationCount("/files/delete") === 0, "all invalid create names are rejected before any mutation request is sent")
  check(JSON.stringify([...fixture.dirs].sort()) === JSON.stringify(dirsBeforeInvalid) && JSON.stringify([...fixture.files.keys()].sort()) === JSON.stringify(filesBeforeInvalid) && Buffer.compare(fixture.files.get(ORIGINAL_FILE), ORIGINAL_BYTES) === 0, "rejected create attempts leave remote names, nodes and existing bytes unchanged")
  await nameInput.fill("新文件夹 一"); await submitButton.click()
  await until(async () => (await dialog.count()) === 0 && fixture.dirs.has(EMPTY_CREATED), "legal empty folder created on real fixture")
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["新文件夹 一"]), "newly created folder is selected in refreshed table")
  check(mutationCount("/files/create") === 1 && mutationLog.at(-1).body.includes("新文件夹 一"), "legal folder creation sends one server create request")
  await row("新文件夹 一").dblclick(); await expectPath(EMPTY_CREATED, "new folder opens as real empty directory")
  await pane.locator(".xd-files-empty").waitFor({ state: "visible" })
  await pane.locator(".xd-files-empty").click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "table", "empty directory context menu")
  check(JSON.stringify(await menuLabels()) === JSON.stringify(["新建文件夹", "新建文件", "粘贴"]), "right-click empty directory offers create actions and clipboard paste using current directory")
  await menuItem("新建文件").click(); dialog = entryDialog("create-file"); await dialog.waitFor({ state: "visible" })
  nameInput = dialog.locator('input[aria-label="名称"]'); submitButton = dialog.locator('.xd-dialog-submit')
  check((await dialog.locator('#xd-entry-dialog-title').innerText()) === "新建文件", "empty-directory menu opens labeled create-file dialog")
  await nameInput.fill("空目录新文件.txt"); await submitButton.click()
  await until(async () => (await dialog.count()) === 0 && fixture.files.has(EMPTY_CREATED + "/空目录新文件.txt"), "legal file created from empty directory menu")
  await waitRows(["空目录新文件.txt"])
  check(JSON.stringify(await selectedInUi()) === JSON.stringify(["空目录新文件.txt"]) && fixture.files.get(EMPTY_CREATED + "/空目录新文件.txt").length === 0, "new empty regular file appears alone and selected")

  // FILE-06 AC2: real SFTP permission denial is visible inline and a retained dialog accepts corrected input.
  await go(WORK); await expectPath(WORK, "back to work directory for permission failure")
  await until(async () => (await rows()).includes("原文件.txt"), "work rows restored after returning")
  const deniedPath = WORK + "/被拒文件.txt"; fixture.fail("open", deniedPath, STATUS_CODE.PERMISSION_DENIED)
  await pane.locator(".xd-files-pane > .xd-hint").click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "table", "current directory hint context menu")
  await menuItem("新建文件").click(); dialog = entryDialog("create-file"); await dialog.waitFor({ state: "visible" })
  nameInput = dialog.locator('input[aria-label="名称"]'); entryError = dialog.locator('.xd-dialog-error[role="alert"]'); submitButton = dialog.locator('.xd-dialog-submit')
  await nameInput.fill("被拒文件.txt"); const createBeforeDenied = mutationCount("/files/create"); await submitButton.click()
  await until(async () => (await entryError.count()) === 1 && (await entryError.innerText()).trim().length > 0, "server permission error shown inside dialog")
  const deniedMessage = await entryError.innerText()
  check(deniedMessage.includes("无权限") && !fixture.files.has(deniedPath), "real SFTP permission failure maps to visible denial and creates no file")
  check((await dialog.isVisible()) && (await nameInput.inputValue()) === "被拒文件.txt" && await submitButton.isEnabled() && mutationCount("/files/create") === createBeforeDenied + 1, "denied create keeps dialog and entered name editable after the failed request")
  fixture.clearFailures()
  await nameInput.fill("改许可后成功.txt"); await submitButton.click()
  await until(async () => (await dialog.count()) === 0 && fixture.files.has(WORK + "/改许可后成功.txt"), "corrected after-denial create succeeds")
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["改许可后成功.txt"]), "corrected create selects newly visible file")
  check(!fixture.files.has(deniedPath) && mutationCount("/files/create") === createBeforeDenied + 2, "corrected retry creates only the new name after clearing simulated denial")

  // FILE-06 AC3: F2 selects the basename before the extension; file and folder renames preserve content and paths.
  await row("命中 旧名.txt").click(); await row("命中 旧名.txt").press("F2")
  dialog = entryDialog("rename"); await dialog.waitFor({ state: "visible" })
  nameInput = dialog.locator('input[aria-label="名称"]')
  await until(async () => (await nameInput.inputValue()) === "命中 旧名.txt", "F2 rename dialog prefilled")
  await until(async () => JSON.stringify(await nameInput.evaluate(el => [el.selectionStart, el.selectionEnd])) === JSON.stringify([0, "命中 旧名.txt".lastIndexOf(".")]), "F2 selects file stem only")
  check((await dialog.locator('#xd-entry-dialog-title').innerText()) === "重命名项目" && JSON.stringify(await nameInput.evaluate(el => [el.selectionStart, el.selectionEnd])) === "[0,5]", "F2 defaults selection to stem before .txt and leaves extension outside selection")
  await nameInput.fill("命中 新名.txt"); await dialog.locator('.xd-dialog-submit').click()
  await until(async () => (await dialog.count()) === 0 && fixture.files.has(WORK + "/命中 新名.txt"), "renamed regular file exists under new path")
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["命中 新名.txt"]), "renamed file selected at new row")
  const renamedFileExcludedFromTree = async () => (await treeRow(SOURCE_DIR).count()) === 1 && (await treeRow(WORK + "/命中 新名.txt").count()) === 0
  check(await renamedFileExcludedFromTree(), "F2 rename does not insert a file beside real directory nodes")
  await pane.locator("button.xd-files-refresh").click()
  await row("命中 新名.txt").waitFor({ state: "visible" })
  check(await renamedFileExcludedFromTree(), "refresh keeps the renamed file out of the tree")
  await page.locator("#sd-tool-tab-transfers").click(); await pane.waitFor({ state: "hidden" })
  await page.locator(".sd-tab[data-tool=files]").click(); await row("命中 新名.txt").waitFor({ state: "visible" })
  check(await renamedFileExcludedFromTree(), "returning from transfers keeps the renamed file out of the tree")
  check(!fixture.files.has(WORK + "/命中 旧名.txt") && fixture.files.get(WORK + "/命中 新名.txt").toString() === "rename-original-content" && Buffer.compare(fixture.files.get(ORIGINAL_FILE), ORIGINAL_BYTES) === 0, "file rename preserves exact bytes and leaves other original content intact")
  await row("原目录 旧名").click(); await row("原目录 旧名").press("F2")
  dialog = entryDialog("rename"); await dialog.waitFor({ state: "visible" }); nameInput = dialog.locator('input[aria-label="名称"]')
  await until(async () => JSON.stringify(await nameInput.evaluate(el => [el.selectionStart, el.selectionEnd])) === JSON.stringify([0, "原目录 旧名".length]), "folder rename selects whole folder name")
  await nameInput.fill("原目录 新名"); await dialog.locator('.xd-dialog-submit').click()
  await until(async () => (await dialog.count()) === 0 && fixture.dirs.has(RENAMED_DIR), "rename folder moves real directory")
  await until(async () => JSON.stringify(await selectedInUi()) === JSON.stringify(["原目录 新名"]), "renamed folder selected in parent table")
  check(!fixture.dirs.has(SOURCE_DIR) && fixture.dirs.has(RENAMED_DIR + "/") === false && fixture.files.get(RENAMED_DIR + "/子文件.txt")?.toString() === "child-follows-directory-rename", "folder rename rewrites its own and descendants' remote paths without losing child data")
  await row("原目录 新名").dblclick(); await expectPath(RENAMED_DIR, "renamed folder opens at new path")
  await waitRows(["子文件.txt"])
  await until(async () => (await treeRow(RENAMED_DIR).count()) === 1 && await treeRow(RENAMED_DIR).getAttribute("aria-selected") === "true", "renamed current folder present and current in tree")
  await treeRow(RENAMED_DIR).click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "tree", "tree rename menu on current folder")
  check((await menuLabels()).includes("重命名") && (await menuLabels()).includes("删除"), "non-root directory tree menu includes rename and delete")
  await menuItem("重命名").click(); dialog = entryDialog("rename"); await dialog.waitFor({ state: "visible" }); nameInput = dialog.locator('input[aria-label="名称"]')
  check((await dialog.locator('#xd-entry-dialog-title').innerText()) === "重命名文件夹" && (await nameInput.inputValue()) === "原目录 新名", "tree rename identifies folder and original name")
  await nameInput.fill("目录再次改名"); await dialog.locator('.xd-dialog-submit').click()
  await expectPath(FINAL_DIR, "renaming current directory follows to new canonical path")
  await until(async () => (await dialog.count()) === 0 && (await rows()).includes("子文件.txt"), "renamed current directory keeps child listing")
  check(await pane.locator(".xd-tree-row.current").getAttribute("data-tree-path") === FINAL_DIR && !fixture.dirs.has(RENAMED_DIR) && fixture.files.get(FINAL_DIR + "/子文件.txt").toString() === "child-follows-directory-rename", "current directory identity, tree selection and child path all follow tree rename")
  await go(WORK); await expectPath(WORK, "return from renamed current folder to work directory")
  await until(async () => (await rows()).includes("改名后清筛选.txt") === false && (await rows()).includes("命中 新名.txt"), "work listing includes renamed file after returning")

  // FILE-06 AC3 / FILE-02 integration: rename and create whose new names do not match an active filter.
  await searchToggle.click(); await searchInput.waitFor({ state: "visible" }); await searchInput.fill("命中"); await searchInput.press("Enter")
  await waitRows(["命中 新名.txt"])
  await row("命中 新名.txt").click(); await row("命中 新名.txt").press("F2")
  dialog = entryDialog("rename"); await dialog.waitFor({ state: "visible" }); nameInput = dialog.locator('input[aria-label="名称"]')
  await nameInput.fill("改名后清筛选.txt"); await dialog.locator('.xd-dialog-submit').click()
  await until(async () => (await dialog.count()) === 0 && fixture.files.has(FILTER_RENAMED), "filtered rename applies new server name")
  await until(async () => (await pane.locator('.xd-file-search').count()) === 0 && (await rows()).includes("改名后清筛选.txt"), "renamed file leaving active filter clears search and shows full directory")
  check(JSON.stringify(await selectedInUi()) === JSON.stringify(["改名后清筛选.txt"]) && !fixture.files.has(WORK + "/命中 新名.txt") && (await liveCount()).startsWith("共 "), "filter-hidden renamed target is revealed and selected after clearing the filter")
  await searchToggle.click(); await searchInput.waitFor({ state: "visible" }); await searchInput.fill("筛选"); await searchInput.press("Enter")
  await until(async () => { const names = await rows(); return names.length === 2 && names.includes("筛选基准.txt") && names.includes("改名后清筛选.txt") }, "filter 筛选 shows both matching fixture files")
  await pane.locator(".xd-files-pane > .xd-hint").click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "table", "create menu under active filter")
  await menuItem("新建文件").click(); dialog = entryDialog("create-file"); await dialog.waitFor({ state: "visible" }); nameInput = dialog.locator('input[aria-label="名称"]')
  await nameInput.fill("新建不命中.txt"); await dialog.locator('.xd-dialog-submit').click()
  await until(async () => (await dialog.count()) === 0 && fixture.files.has(FILTER_CREATED), "filtered create applies new server file")
  await until(async () => (await pane.locator('.xd-file-search').count()) === 0 && (await rows()).includes("新建不命中.txt"), "created file absent from active filter query clears search and reveals full listing")
  check(JSON.stringify(await selectedInUi()) === JSON.stringify(["新建不命中.txt"]), "newly created filter-nonmatching file is selected after clearing the filter")

  // FILE-08 menu boundaries and tree-targeted creation/deletion.
  await until(async () => (await treeRow(WORK).count()) === 1, "work directory tree row")
  if (await treeRow(WORK).getAttribute("aria-expanded") === "false") await treeRow(WORK).locator(".xd-tree-toggle").click()
  await until(async () => (await treeRow(EMPTY_DELETE).count()) === 1, "empty fixture child appears in tree")
  await treeRow("/").click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "tree", "root tree menu")
  check(JSON.stringify(await menuLabels()) === JSON.stringify(["新建文件夹", "新建文件", "粘贴"]), "root directory tree menu offers create and paste actions, no rename or delete")
  await page.keyboard.press("Escape"); await until(async () => (await menu.count()) === 0, "root tree menu closed by Escape")
  await until(async () => (await page.evaluate(() => document.activeElement?.getAttribute("data-tree-path"))) === "/", "Escape restores focus to root tree trigger")
  check(true, "Escape restores focus to root tree trigger")
  await treeRow(HOME).click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "tree", "non-root tree menu")
  check(JSON.stringify(await menuLabels()) === JSON.stringify(["新建文件夹", "新建文件", "粘贴", "下载文件夹", "下载文件夹到…", "重命名", "删除"]), "non-root directory tree menu includes create, paste, folder downloads, rename and delete")
  await page.keyboard.press("Escape"); await until(async () => (await menu.count()) === 0, "non-root tree menu closed")
  await treeRow(KEEP_DIR).click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "tree", "target directory tree menu")
  await menuItem("新建文件").click(); dialog = entryDialog("create-file"); await dialog.waitFor({ state: "visible" })
  check((await dialog.locator('#xd-entry-dialog-desc').innerText()).includes(KEEP_DIR), "tree create dialog targets the right-clicked directory instead of current directory")
  await dialog.locator('input[aria-label="名称"]').fill("树中新建文件.txt"); await dialog.locator('.xd-dialog-submit').click()
  await until(async () => (await dialog.count()) === 0 && fixture.files.has(TREE_CREATED), "tree-targeted create writes into selected directory")
  check(!fixture.files.has(WORK + "/树中新建文件.txt") && !(await rows()).includes("树中新建文件.txt"), "tree-targeted creation does not put the file in current directory")
  await go(KEEP_DIR); await expectPath(KEEP_DIR, "tree-created file is visible on entering its target directory"); await until(async () => { const names = await rows(); return names.includes("保留内容.txt") && names.includes("树中新建文件.txt") && names.length === 2 }, "target directory rows include tree-created file")
  await go(WORK); await expectPath(WORK, "back to work after tree-target verification")
  await until(async () => (await treeRow(EMPTY_DELETE).count()) === 1, "empty directory row available for tree delete")
  await treeRow(EMPTY_DELETE).click({ button: "right" }); await until(async () => (await menu.count()) === 1, "empty directory tree menu")
  await menuItem("删除").click(); let confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  check((await confirmDel.innerText()).includes("待删空目录") && (await confirmDel.innerText()).includes("尚未发送删除请求"), "tree delete confirmation names the folder and sends nothing before confirmation")
  await confirmDel.locator(".xd-delete-confirm").click()
  let noticeText = await waitCompletedNotice("completed", "empty directory deletion completed")
  check(noticeText.includes("删除完成") && noticeText.includes("已删除 1 项（1 个选中项目）") && noticeText.includes("递归删除"), "tree deletion reports recursive one-item success without rollback")
  check(!fixture.dirs.has(EMPTY_DELETE) && await treeRow(EMPTY_DELETE).count() === 0 && !(await rows()).includes("待删空目录"), "emptied deleted directory disappears from fixture, tree and parent table")
  await closeDeleteNotice()

  // FILE-08 AC1: delete confirmation cancellation has zero side effects; keyboard multi-select deletes files and a directory.
  await row("取消确认.txt").click({ button: "right" })
  await until(async () => (await menu.count()) === 1 && (await menu.getAttribute("data-context-kind")) === "table", "row context menu before delete confirmation")
  check(JSON.stringify(await menuLabels()) === JSON.stringify(["新建文件夹", "新建文件", "粘贴", "用外部编辑器打开", "重命名", "下载", "下载到…", "删除"]) && JSON.stringify(await selectedInUi()) === JSON.stringify(["取消确认.txt"]), "right-click single row selects it and offers complete per-entry actions including the Stage 04.7 external editor entry plus clipboard paste")
  const deleteBeforeConfirm = mutationCount("/files/delete")
  await menuItem("删除").click(); confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  check((await confirmDel.innerText()).includes("取消确认.txt") && (await confirmDel.innerText()).includes("尚未发送删除请求"), "delete confirmation lists target and explicitly says no request sent yet")
  check(fixture.files.get(WORK + "/取消确认.txt").toString() === "must-survive-cancel" && mutationCount("/files/delete") === deleteBeforeConfirm, "opening delete confirmation has no server side effect and sends no delete request")
  await confirmDel.getByRole("button", { name: "取消", exact: true }).click(); await until(async () => (await confirmDel.count()) === 0, "delete confirmation cancelled")
  check(fixture.files.get(WORK + "/取消确认.txt").toString() === "must-survive-cancel" && mutationCount("/files/delete") === deleteBeforeConfirm && await deleteNotice.count() === 0, "cancelling delete confirmation leaves target and absence of task unchanged")
  await row("多选甲.txt").click(); await row("多选乙.txt").click({ modifiers: ["Control"] }); await row("多选空目录").click({ modifiers: ["Control"] })
  const multiExpected = ["多选乙.txt", "多选甲.txt", "多选空目录"].sort()
  await until(async () => JSON.stringify(await sortedSelection()) === JSON.stringify(multiExpected), "multi-select files and empty folder")
  await row("多选空目录").press("Delete"); confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  const multiConfirmText = await confirmDel.innerText()
  check(["多选甲.txt", "多选乙.txt", "多选空目录"].every(name => multiConfirmText.includes(name)) && fixture.files.has(WORK + "/多选甲.txt") && fixture.files.has(WORK + "/多选乙.txt") && fixture.dirs.has(MULTI_EMPTY), "Delete key on multiple selected entries confirms all targets before any change")
  const deleteBeforeMulti = mutationCount("/files/delete"); await confirmDel.locator(".xd-delete-confirm").click()
  noticeText = await waitCompletedNotice("completed", "multi-target recursive deletion completed")
  check(noticeText.includes("已删除 3 项（3 个选中项目）") && noticeText.includes("递归删除"), "multi-select recursive delete reports every file and top-level folder without rollback")
  check(!fixture.files.has(WORK + "/多选甲.txt") && !fixture.files.has(WORK + "/多选乙.txt") && !fixture.dirs.has(MULTI_EMPTY) && fixture.files.has(WORK + "/取消确认.txt") && mutationCount("/files/delete") === deleteBeforeMulti + 1, "recursive multi-delete removes only selected nodes in one task and keeps cancelled target")
  await closeDeleteNotice()

  // FILE-08 AC2: deleting a directory symlink preserves its target; 40 files run through 16 bounded real SFTP requests.
  await row("目录链接").click(); await row("目录链接").press("Delete"); confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  check((await confirmDel.innerText()).includes("目录链接") && fixture.symlinks.get(LINK_PATH) === "保留目标" && fixture.dirs.has(KEEP_DIR), "symlink confirmation precedes unlink and target still exists")
  await confirmDel.locator(".xd-delete-confirm").click(); noticeText = await waitCompletedNotice("completed", "directory symlink unlink completed")
  check(noticeText.includes("已删除 1 项（1 个选中项目）") && !fixture.symlinks.has(LINK_PATH) && fixture.dirs.has(KEEP_DIR) && fixture.files.get(KEEP_DIR + "/保留内容.txt").toString() === "symlink-target-must-survive" && fixture.files.get(TREE_CREATED).toString() === "", "deleting directory symlink removes only the link and leaves target directory and contents intact")
  check(!(await rows()).includes("目录链接") && (await rows()).includes("保留目标"), "unlinked row disappears while target directory row remains")
  await closeDeleteNotice()
  fixture.resetDeleteStats(); fixture.operations.deleteDelayMs = 25
  await row("待删大树").click(); await row("待删大树").press("Delete"); confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  await confirmDel.locator(".xd-delete-confirm").click(); noticeText = await waitCompletedNotice("completed", "large recursive deletion completed within bounded concurrency")
  check(noticeText.includes("已删除 41 项（1 个选中项目）") && !fixture.dirs.has(LARGE_DIR) && ![...fixture.files.keys()].some(key => key.startsWith(LARGE_DIR + "/")), "recursive non-empty tree deletion removes all 40 files and then the folder")
  check(fixture.operations.maxDeleteActive === 16 && fixture.operations.maxDeleteActive <= 16 && fixture.operations.deleteRequests === 41 && fixture.operations.deleteActive === 0, "real SFTP deletion queue caps 40 file removes plus final rmdir at 16 concurrent requests and drains fully")
  fixture.operations.deleteDelayMs = 0
  check(!(await rows()).includes("待删大树") && mutationCount("/files/delete") >= deleteBeforeMulti + 2, "large deleted folder vanishes from UI after terminal task status")
  await closeDeleteNotice()

  // FILE-08 AC3: cancel stops queued requests, in-flight requests finish, and UI reports the partial result honestly.
  fixture.resetDeleteStats()
  fixture.holdDeletes(target => target.startsWith(CANCEL_DIR + "/"))
  await row("取消目录").click(); await row("取消目录").press("Delete"); confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  await confirmDel.locator(".xd-delete-confirm").click()
  const runningDel = deleteDialog("running"); await runningDel.waitFor({ state: "visible" })
  await until(async () => fixture.operations.deleteRequests === 16 && fixture.operations.deleteActive === 16, "cancel fixture saturated at 16 in-flight deletes")
  await until(async () => (await runningDel.locator('.xd-delete-progress').innerText()).includes("进行中请求 16") && await runningDel.locator(".xd-delete-cancel").isEnabled(), "running deletion UI observes 16 active requests and enables cancel")
  const progressAtCancel = await runningDel.locator('.xd-delete-progress').innerText()
  check(/已删除 0 项/.test(progressAtCancel) && /进行中请求 16/.test(progressAtCancel) && fixture.operations.deleteRequests === 16, "cancelable UI shows pending held deletes without claiming completion")
  await runningDel.locator(".xd-delete-cancel").click()
  await until(async () => (await page.locator('#xd-delete-title').innerText()) === "正在取消删除" && await runningDel.locator(".xd-delete-cancel").isDisabled(), "cancel request acknowledged while deletions are still running")
  await sleep(180)
  check(fixture.operations.deleteRequests === 16 && fixture.operations.maxDeleteActive === 16 && fixture.operations.deleteActive === 16, "after cancel no queued delete is sent; only the original 16 held in-flight requests remain")
  const beforeRelease = [...fixture.files.keys()].filter(key => key.startsWith(CANCEL_DIR + "/")).length
  const releasedHeld = fixture.releaseDeletes()
  noticeText = await waitCompletedNotice("cancelled", "cancelled deletion reaches terminal notice after inflight completions")
  check(releasedHeld === 16 && beforeRelease === 40 && noticeText.includes("删除已取消") && noticeText.includes("已删除 16 项") && noticeText.includes("1 个选中项目未完成/保留") && noticeText.includes("取消目录") && noticeText.includes("不会回滚"), "partial cancellation notice reports exactly 16 deleted, one retained top-level folder, and no rollback")
  const leftovers = [...fixture.files.keys()].filter(key => key.startsWith(CANCEL_DIR + "/"))
  check(fixture.operations.deleteRequests === 16 && fixture.operations.deleteActive === 0 && fixture.dirs.has(CANCEL_DIR) && leftovers.length === 24 && (await rows()).includes("取消目录"), "cancel sends no new requests, leaves the top-level folder and its 24 undeleted files visible without rollback")
  await closeDeleteNotice()

  // FILE-08 partial failure: successful sibling deletion is kept; failed path and parent stay visible and reported.
  const lockedPath = PARTIAL_DIR + "/保留锁定.txt"; const unlockedPath = PARTIAL_DIR + "/已删除.txt"
  fixture.fail("remove", lockedPath, STATUS_CODE.PERMISSION_DENIED)
  await row("部分失败").click(); await row("部分失败").press("Delete"); confirmDel = deleteDialog("confirm"); await confirmDel.waitFor({ state: "visible" })
  await confirmDel.locator(".xd-delete-confirm").click(); noticeText = await waitCompletedNotice("failed", "partial failure terminal notice")
  check(noticeText.includes("删除部分失败") && noticeText.includes("已删除 1 项") && noticeText.includes("仍有 1 个选中项目未删除") && noticeText.includes("记录到 2 个错误") && noticeText.includes("首个错误") && noticeText.includes("无权限操作远端项目"), "partial failure notice distinguishes deleted count, one retained top-level target, protected-child error and retained-parent error")
  check(fixture.dirs.has(PARTIAL_DIR) && fixture.files.get(lockedPath).toString() === "locked-file-remains" && !fixture.files.has(unlockedPath) && (await rows()).includes("部分失败"), "partial failure keeps locked child and parent visible while already deleted sibling is not rolled back")
  await closeDeleteNotice(); fixture.clearFailures()


  // Stage 04.4 (FILE-14): conflict decisions, live retry checks and the single streaming upload path in real Chrome/SFTP.
  const UPLOAD_DIR = HOME + "/上传 验收"
  const SAME_FILE = UPLOAD_DIR + "/同名.txt"
  const KEEP_SAME_FILE = UPLOAD_DIR + "/保留旧版.txt"
  const TARGET_ONLY_FILE = UPLOAD_DIR + "/仅远端.txt"
  const KIND_NAME = "种类目录"
  const KIND_TARGET = UPLOAD_DIR + "/" + KIND_NAME
  const LATE_NAME = "迟到.txt"
  const LATE_TARGET = UPLOAD_DIR + "/" + LATE_NAME
  fixture.dirs.add(UPLOAD_DIR); fixture.dirs.add(KIND_TARGET)
  fixture.files.set(SAME_FILE, Buffer.from("TARGET-ORIGINAL-overwrite"))
  fixture.files.set(KEEP_SAME_FILE, Buffer.from("TARGET-KEEP-ONLY"))
  fixture.files.set(TARGET_ONLY_FILE, Buffer.from("ONLY-ON-REMOTE"))
  fixture.files.set(KIND_TARGET + "/目标专有.txt", Buffer.from("DIRECTORY-MUST-REMAIN"))
  await go(UPLOAD_DIR)
  await expectPath(UPLOAD_DIR, "real conflict fixture directory loaded")
  await until(async () => (await rows()).includes("同名.txt") && (await rows()).includes(KIND_NAME), "conflict fixture entries listed")
  const transferAudit = []
  page.on("request", request => {
    const route = new URL(request.url()).pathname
    if (route.startsWith("/shelldock/api/transfers/")) transferAudit.push({ method: request.method(), route: route.slice("/shelldock/api".length), body: request.postData() || "", contentType: request.headers()["content-type"] || "" })
  })
  const audited = (method, route) => transferAudit.filter(item => item.method === method && item.route === route)
  const conflict = page.locator(".xd-conflict-overlay")
  const uploadNotice = pane.locator(".xd-transfer-notice[data-transfer-status]")
  const chooseLocalFiles = async entries => uploadInputSet(entries.map(entry => ({ name: entry.name, mimeType: "application/octet-stream", buffer: Buffer.from(entry.text) })))
  const uploadInputSet = entries => pane.locator("input.xd-file-input").setInputFiles(entries)
  const focusedClass = () => page.evaluate(() => String((document.activeElement && document.activeElement.className) || ""))
  const conflictItems = () => conflict.locator("li[data-conflict-path]").evaluateAll(list => list.map(el => ({ path: el.dataset.conflictPath, action: el.dataset.conflictAction, text: el.innerText })))
  const waitUploadNotice = async (status, label) => { await until(async () => await uploadNotice.count() === 1 && await uploadNotice.getAttribute("data-transfer-status") === status, label, 500, 50); return await uploadNotice.innerText() }
  const closeUploadNotice = async () => { if (await uploadNotice.count()) { await uploadNotice.locator(".xd-transfer-notice-close").click(); await until(async () => await uploadNotice.count() === 0, "upload result notice dismissed") } }
  const residue = () => [...fixture.files.keys(), ...fixture.dirs].some(key => key.startsWith(UPLOAD_DIR + "/") && key.includes(".shelldock-"))
  const initialTransferSettings = (await getJson("/bootstrap")).settings.values
  check(initialTransferSettings["transfer.concurrent"] === 2 && initialTransferSettings["transfer.confirmOverwrite"] === true, "defaults are concurrency 2 and confirm overwrite on before any 04.4 upload")
  await page.getByRole("button", { name: "选项中心", exact: true }).click()
  await settingsDialog.waitFor({ state: "visible" })
  await settingsDialog.locator("#sd-tab-transfer").click()
  const concurrencyControl = settingsDialog.locator('[id="sd-control-transfer.concurrent"]')
  const confirmControl = settingsDialog.locator('[id="sd-control-transfer.confirmOverwrite"]')
  await concurrencyControl.waitFor({ state: "visible" })
  const offeredConcurrency = await concurrencyControl.locator("option").evaluateAll(list => list.map(item => item.value))
  check(JSON.stringify(offeredConcurrency) === JSON.stringify(["1", "2", "3", "4"]) && await concurrencyControl.inputValue() === "2", "Options Center offers exactly 1, 2, 3, 4 concurrent transfers and starts at 2")
  check(await confirmControl.isChecked() === true, "Options Center shows overwrite confirmation enabled by default")
  await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await until(async () => await settingsDialog.count() === 0 && await pane.locator(".xd-files-upload").isVisible(), "options closed without changing transfer defaults")

  // AC2: default focus is overwrite; Esc cancels with no staging, enqueue, or remote write.
  const beforeEscapeWrites = fixture.state.sftpWrites
  await chooseLocalFiles([{ name: "同名.txt", text: "LOCAL-MUST-NOT-WRITE-取消内容" }])
  await conflict.waitFor({ state: "visible" })
  check((await conflict.getAttribute("data-conflict-direction")) === "upload" && (await conflict.getByRole("alertdialog").count()) === 1 && (await focusedClass()).includes("xd-conflict-overwrite"), "same-name upload opens an alert dialog with focus on overwrite, not on cancel")
  check((await conflict.locator(".xd-conflict-summary").innerText()).includes("共 1 项冲突：覆盖同名文件 1 项 · 合并同名文件夹 0 项 · 类型不符 0 项"), "dialog distinguishes replace, merge and mismatch counts")
  let uiConflicts = await conflictItems()
  check(uiConflicts.length === 1 && uiConflicts[0].path === "同名.txt" && uiConflicts[0].action === "replace" && uiConflicts[0].text.includes("本次上传来源：文件 → 远端目标：文件") && uiConflicts[0].text.includes("选择“覆盖”会替换目标旧内容；选择“跳过”会保留目标旧内容"), "conflict item shows path, source/target file labels and exact overwrite versus skip effects")
  await page.keyboard.press("Escape")
  await until(async () => await conflict.count() === 0 && await pane.locator(".xd-files-upload").isEnabled() && (await focusedClass()).includes("xd-files-upload") && (await page.locator(".sd-toast").allInnerTexts()).some(text => text.includes("已取消上传")), "Esc cancels conflict decision, returns focus to upload and shows cancellation feedback")
  check(fixture.state.sftpWrites === beforeEscapeWrites && fixture.files.get(SAME_FILE).toString() === "TARGET-ORIGINAL-overwrite" && audited("POST", "/transfers/upload-stage").length === 0 && audited("PUT", "/transfers/upload-stage/file").length === 0 && audited("POST", "/transfers/upload-stage/commit").length === 0, "opening and cancelling conflict review sent no staging/write/commit request and changed no target bytes")
  check(audited("POST", "/transfers/conflicts").length === 1 && (await focusedClass()).includes("xd-files-upload") && (await page.locator(".sd-toast").allInnerTexts()).some(text => text.includes("已取消上传")), "Esc restores focus, displays cancellation feedback, and only the read-only conflict preview reached the server")

  // AC1 skip: same-name files stay untouched; a fresh non-conflict file still uploads via raw staging and the kernel.
  await closeUploadNotice()
  const beforeSkipAudit = transferAudit.length; const beforeSkipWrites = fixture.state.sftpWrites
  await chooseLocalFiles([{ name: "同名.txt", text: "LOCAL-SHOULD-NOT-REPLACE" }, { name: "保留旧版.txt", text: "LOCAL-SHOULD-NOT-REPLACE-EITHER" }, { name: "新文件.txt", text: "FRESH-FILE-跳过其余-新内容" }])
  await conflict.waitFor({ state: "visible" })
  uiConflicts = await conflictItems()
  check(uiConflicts.length === 2 && uiConflicts.every(item => item.action === "replace" && item.text.includes("本次上传来源：文件 → 远端目标：文件")) && (await conflict.locator(".xd-conflict-summary").innerText()).includes("覆盖同名文件 2 项"), "multiple conflicts are listed individually before any destination changes")
  await conflict.locator(".xd-conflict-skip").click()
  const skipNoticeText = await waitUploadNotice("completed", "skip-policy upload completes")
  check(skipNoticeText.includes("上传完成") && skipNoticeText.includes("已跳过 2 个同名文件并保留目标旧版") && skipNoticeText.includes("本次采用跳过策略：同名文件保留，目标独有内容保留"), "skip result explicitly reports two preserved files and target-only content")
  check(fixture.files.get(SAME_FILE).toString() === "TARGET-ORIGINAL-overwrite" && fixture.files.get(KEEP_SAME_FILE).toString() === "TARGET-KEEP-ONLY" && fixture.state.sftpWrites - beforeSkipWrites === 1 && fixture.files.get(UPLOAD_DIR + "/新文件.txt").toString() === "FRESH-FILE-跳过其余-新内容", "skip sends one actual SFTP write for only the fresh file after staging three raw PUTs, preserves both existing files, and writes the expected fresh bytes")
  check(audited("POST", "/transfers/upload-stage").length === 1 && audited("POST", "/transfers/upload-stage/commit").length === 1 && transferAudit.slice(beforeSkipAudit).filter(item => item.route === "/transfers/upload-stage/file").length === 3 && transferAudit.slice(beforeSkipAudit).filter(item => item.route === "/transfers/upload-stage/file").every(item => item.method === "PUT" && item.contentType.startsWith("application/octet-stream")), "upload uses one declared stage, three raw octet-stream PUTs and one commit, never the old base64 endpoint")
  await until(async () => (await rows()).includes("新文件.txt") && !residue(), "fresh uploaded item appears in the real directory without private kernel temp files")

  // AC1 overwrite: default-focused primary action replaces only the selected same-name file; target-only items survive.
  await closeUploadNotice()
  await chooseLocalFiles([{ name: "同名.txt", text: "NEW-CONTENT-覆盖内容-0123456789" }, { name: "不冲突新文件.txt", text: "ALSO-FRESH" }])
  await conflict.waitFor({ state: "visible" })
  check((await focusedClass()).includes("xd-conflict-overwrite") && (await conflictItems()).length === 1, "overwrite is the focused action and only the existing file is a conflict")
  await conflict.locator(".xd-conflict-overwrite").click()
  const overwriteNoticeText = await waitUploadNotice("completed", "overwrite-policy upload completes")
  check(overwriteNoticeText.includes("上传已完成") && overwriteNoticeText.includes("本次采用覆盖策略：同名文件由本次内容替换") && fixture.files.get(SAME_FILE).toString() === "NEW-CONTENT-覆盖内容-0123456789" && fixture.files.get(UPLOAD_DIR + "/不冲突新文件.txt").toString() === "ALSO-FRESH", "confirmed overwrite replaces the same-name file with exact bytes and still uploads non-conflicting files")
  check(fixture.files.get(KEEP_SAME_FILE).toString() === "TARGET-KEEP-ONLY" && fixture.files.get(TARGET_ONLY_FILE).toString() === "ONLY-ON-REMOTE" && !residue(), "overwrite keeps unrelated same-directory files and target-only content, with no leftover temp file")

  // AC3 mismatch: both policies explicitly fail this item and keep an existing folder and its contents.
  await closeUploadNotice()
  const beforeMismatchWrites = fixture.state.sftpWrites
  await chooseLocalFiles([{ name: KIND_NAME, text: "THIS-LOCAL-FILE-MUST-NOT-REPLACE-A-DIRECTORY" }])
  await conflict.waitFor({ state: "visible" })
  uiConflicts = await conflictItems()
  check(uiConflicts.length === 1 && uiConflicts[0].action === "mismatch" && uiConflicts[0].text.includes("本次上传来源：文件 → 远端目标：文件夹") && uiConflicts[0].text.includes("绝不替换或删除目标") && (await conflict.locator(".xd-conflict-summary").innerText()).includes("类型不符 1 项"), "mismatched conflict is labelled as a source file targeting a folder, never as replaceable")
  check((await focusedClass()).includes("xd-conflict-overwrite"), "mismatch dialog remains explicit and defaults to the documented primary button rather than silently continuing")
  await conflict.locator(".xd-conflict-overwrite").click()
  const mismatchText = await waitUploadNotice("failed", "mismatched item reaches a reported failed terminal state")
  check((await uploadNotice.getAttribute("role")) === "alert" && mismatchText.includes("上传失败或部分失败") && mismatchText.includes("TRANSFER_TYPE_MISMATCH") && mismatchText.includes("失败/类型不符的冲突目标不会被替换"), "UI reports mismatch failure as an alert with the kernel error and no false success")
  check(fixture.dirs.has(KIND_TARGET) && fixture.files.get(KIND_TARGET + "/目标专有.txt").toString() === "DIRECTORY-MUST-REMAIN" && !fixture.files.has(KIND_TARGET) && fixture.state.sftpWrites === beforeMismatchWrites && !residue(), "mismatch writes zero bytes, leaves the target folder and its child intact and replaces nothing")

  // Live target changes after preview: the kernel refuses without a policy; the queue offers a fresh retry decision.
  await closeUploadNotice()
  const beforeLateAudit = transferAudit.length; const beforeLateWrites = fixture.state.sftpWrites
  const lateCommitPattern = "**/shelldock/api/transfers/upload-stage/commit"
  let injectLate = true
  const lateCommitHandler = async route => { if (injectLate) { injectLate = false; fixture.files.set(LATE_TARGET, Buffer.from("TARGET-APPEARED-LATE")) } await route.continue() }
  await page.route(lateCommitPattern, lateCommitHandler)
  try {
    await chooseLocalFiles([{ name: LATE_NAME, text: "LOCAL-LATE-MUST-NOT-OVERWRITE" }])
    const lateNoticeText = await waitUploadNotice("failed", "a target created between preview and commit fails the live conflict gate")
    check(!injectLate && lateNoticeText.includes("目标在上传前发生变化") && lateNoticeText.includes("本次未覆盖新目标") && lateNoticeText.includes("传输页重试"), "late same-name target causes an honest failure that asks for a fresh retry instead of committing with a stale decision")
  } finally { await page.unroute(lateCommitPattern, lateCommitHandler) }
  check(fixture.state.sftpWrites === beforeLateWrites && fixture.files.get(LATE_TARGET).toString() === "TARGET-APPEARED-LATE" && !residue() && audited("POST", "/transfers/upload-stage/commit").length === 4, "late conflict leaves the newly appeared target intact and its job writes no bytes after the already accepted commit")
  await page.locator("#sd-tool-tab-transfers").click()
  const queuePane = page.locator("#sd-tool-pane .xd-tool.xd-transfers")
  await queuePane.waitFor({ state: "visible" })
  const lateRow = queuePane.locator("tbody tr").filter({ hasText: LATE_NAME })
  await until(async () => await lateRow.count() === 1 && (await lateRow.innerText()).includes("失败") && (await lateRow.locator(".xd-transfer-retry").count()) === 1, "failed late upload is visible in the real transfer queue")
  const retryStart = transferAudit.length
  await lateRow.locator(".xd-transfer-retry").click()
  await conflict.waitFor({ state: "visible" })
  uiConflicts = await conflictItems()
  check((await conflict.getAttribute("data-conflict-retry")) === "true" && (await conflict.getByRole("alertdialog").count()) === 1 && (await focusedClass()).includes("xd-conflict-overwrite"), "retry opens a new alert dialog focused on overwrite only after the fresh check finds a conflict")
  check(uiConflicts.length === 1 && uiConflicts[0].path === LATE_NAME && uiConflicts[0].action === "replace" && uiConflicts[0].text.includes("本次上传来源：文件 → 远端目标：文件") && (await conflict.locator("#xd-conflict-desc").innerText()).includes("重试前已重新读取当前目标"), "retry dialog describes the newly discovered live target and clearly labels both kinds")
  let lateRecord = (await getJson("/transfers/list")).transfers.find(item => item.name === LATE_NAME)
  const retryChecks = transferAudit.slice(retryStart).filter(item => item.method === "POST" && item.route === "/transfers/retry")
  check(lateRecord && lateRecord.state === "failed" && retryChecks.length === 1 && !JSON.parse(retryChecks[0].body).conflictPolicy && fixture.files.get(LATE_TARGET).toString() === "TARGET-APPEARED-LATE" && fixture.state.sftpWrites === beforeLateWrites, "retry preflight sends no old policy, leaves the task failed and writes nothing while awaiting a decision")
  await conflict.locator(".xd-conflict-skip").click()
  await until(async () => { lateRecord = (await getJson("/transfers/list")).transfers.find(item => item.name === LATE_NAME); return lateRecord && lateRecord.state === "done" && lateRecord.skippedCount === 1 && fixture.operations.activeWrites === 0 }, "retry with freshly chosen skip finishes as a skipped task")
  await until(async () => { const text = await lateRow.innerText(); return text.includes("已完成") && text.includes("跳过 1 个同名文件（保留旧版）") }, "queue UI shows the retried task as complete with one preserved file", 350, 100)
  const retryCalls = transferAudit.slice(retryStart).filter(item => item.method === "POST" && item.route === "/transfers/retry")
  check(retryCalls.length === 2 && JSON.parse(retryCalls[1].body).conflictPolicy === "skip" && lateRecord.conflictPolicy === "skip" && lateRecord.skippedCount === 1 && fixture.state.sftpWrites === beforeLateWrites, "confirmed retry sends only the newly chosen skip policy; no stale overwrite decision or file bytes are reused")
  check(fixture.files.get(LATE_TARGET).toString() === "TARGET-APPEARED-LATE" && !fixture.files.has(UPLOAD_DIR + "/.shelldock-") && !residue(), "skip retry preserves the late target bytes and leaves no kernel temp artifacts")

  // Default scheduler concurrency: six one-chunk files with deliberately slow real SFTP WRITEs observe exactly two active writes.
  await page.locator(".sd-tab[data-tool=files]").click()
  await pane.waitFor({ state: "visible" })
  await expectPath(UPLOAD_DIR, "file browser returns to the transfer directory")
  await returnToDirectoryActions()
  await until(async () => (await rows()).includes("新文件.txt") && (await pane.locator(".xd-files-upload").isEnabled()), "uploaded rows remain visible after returning from queue")
  // The scheduler limits independent transfer tasks, not files inside one staged task. Prepare independent tasks through
  // the same authenticated HTTP routes and real transfer service; only their commit calls are started together.
  const submitConcurrentTasks = async (entries, policy = "overwrite") => {
    const prepared = []
    for (const entry of entries) {
      const payload = Buffer.from(entry.text), apiRoot = base + "/shelldock/api"
      const staged = await fetch(apiRoot + "/transfers/upload-stage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: firstLive.sessionId, remoteDir: UPLOAD_DIR, manifest: [{ path: entry.name, kind: "file", size: payload.length }] }) })
      const stagedText = await staged.text(); assert.equal(staged.status, 201, "independent stage -> " + stagedText); const stage = JSON.parse(stagedText).stage; assert.ok(stage && stage.id)
      const put = await fetch(apiRoot + "/transfers/upload-stage/file?stageId=" + encodeURIComponent(stage.id) + "&path=" + encodeURIComponent(entry.name), { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: payload })
      const putText = await put.text(); assert.equal(put.status, 200, "independent raw PUT -> " + putText)
      prepared.push(stage.id)
    }
    const committed = await Promise.all(prepared.map(async stageId => {
      const response = await fetch(base + "/shelldock/api/transfers/upload-stage/commit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stageId, conflictPolicy: policy }) })
      const text = await response.text(); assert.equal(response.status, 200, "independent commit -> " + text); const result = JSON.parse(text); const task = result.transfer || (result.transfers && result.transfers[0]); assert.ok(task && task.id); return task.id
    }))
    return committed
  }
  const waitConcurrentTasks = async (ids, label) => {
    await until(async () => { const listed = (await getJson("/transfers/list")).transfers; return ids.every(id => listed.find(task => task.id === id)?.state === "done") && fixture.operations.activeWrites === 0 }, label, 600, 40)
  }

  fixture.resetWriteStats(); fixture.operations.writeDelayMs = 240
  const defaultBatch = Array.from({ length: 6 }, (_, index) => ({ name: "默认并发 0" + (index + 1) + ".txt", text: "default-scheduler-payload-" + index + "-" + "x".repeat(96) }))
  await chooseLocalFiles(defaultBatch)
  const defaultBatchNotice = await waitUploadNotice("completed", "six slow files in one upload task complete under the default scheduler setting")
  check(fixture.operations.maxActiveWrites === 1 && fixture.operations.writeRequests === 6 && fixture.operations.activeWrites === 0, `one multi-file task streams its six files sequentially to a single SFTP channel: ${JSON.stringify(fixture.operations)}`)
  check(defaultBatch.every(entry => fixture.files.get(UPLOAD_DIR + "/" + entry.name)?.toString() === entry.text) && defaultBatchNotice.includes("上传已完成") && !residue(), "all six files finish with exact bytes inside the single task and leave no temporary residue")
  check(audited("POST", "/transfers/upload-stage/commit").length === 5 && audited("PUT", "/transfers/upload-stage/file").length === 13 && audited("POST", "/transfers/upload").length === 0, "real browser traffic consists only of raw staged transfers (thirteen PUT files so far), never the legacy upload endpoint")

  fixture.resetWriteStats(); fixture.operations.writeDelayMs = 240
  const defaultQueued = Array.from({ length: 6 }, (_, index) => ({ name: "调度默认 0" + (index + 1) + ".txt", text: "default-task-payload-" + index + "-" + "x".repeat(96) }))
  const defaultTaskIds = await submitConcurrentTasks(defaultQueued)
  await waitConcurrentTasks(defaultTaskIds, "six independent slow tasks all finish under default concurrency two")
  check(defaultTaskIds.length === 6 && fixture.operations.maxActiveWrites === 2 && fixture.operations.writeRequests === 6 && fixture.operations.activeWrites === 0, `real SFTP WRITE instrumentation observes exactly two active writes for six independent tasks at default concurrency: ${JSON.stringify(fixture.operations)}`)
  check(defaultQueued.every(entry => fixture.files.get(UPLOAD_DIR + "/" + entry.name)?.toString() === entry.text) && !residue(), "all six independent default-concurrency tasks finish with exact bytes and no temporary residue")

  // Save concurrency 4 and confirmation off through the real Options Center; both take effect without reconnect.
  await page.getByRole("button", { name: "选项中心", exact: true }).click()
  await settingsDialog.waitFor({ state: "visible" })
  await settingsDialog.locator("#sd-tab-transfer").click()
  await concurrencyControl.waitFor({ state: "visible" })
  await concurrencyControl.selectOption("4")
  await confirmControl.setChecked(false)
  await settingsDialog.getByRole("button", { name: "应用并保存" }).click()
  await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "apply transfer concurrency and confirmation preferences")
  const changedTransferSettings = (await getJson("/bootstrap")).settings.values
  check(changedTransferSettings["transfer.concurrent"] === 4 && changedTransferSettings["transfer.confirmOverwrite"] === false && transfers.getConcurrency() === 4, "saved values are 4 and confirmation off, and the live transfer service already reports concurrency 4")
  await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await returnToDirectoryActions()
  await until(async () => await settingsDialog.count() === 0 && await pane.locator(".xd-files-upload").isEnabled(), "options closes and upload button becomes available")
  fixture.resetWriteStats(); fixture.operations.writeDelayMs = 240
  const auditBeforeRaised = transferAudit.length; const writesBeforeRaised = fixture.state.sftpWrites
  const overwriteOffText = "OVERWRITE-WITHOUT-DIALOG-升到四并发-新内容"
  const raisedBatch = [{ name: "同名.txt", text: overwriteOffText }, ...Array.from({ length: 7 }, (_, index) => ({ name: "四并发 0" + (index + 1) + ".txt", text: "raised-scheduler-payload-" + index + "-" + "y".repeat(96) }))]
  await chooseLocalFiles(raisedBatch)
  check(await conflict.count() === 0, "with overwrite confirmation disabled, an existing target produces no conflict dialog")
  const raisedNoticeText = await waitUploadNotice("completed", "eight slow files in the confirmation-off upload task complete")
  const raisedAudit = transferAudit.slice(auditBeforeRaised)
  check(fixture.operations.maxActiveWrites === 1 && fixture.operations.writeRequests === 8 && fixture.operations.activeWrites === 0, "the eight-file confirmation-off upload remains one sequential staging task, not eight concurrent writes")
  check(fixture.files.get(SAME_FILE).toString() === overwriteOffText && fixture.state.sftpWrites - writesBeforeRaised === 8 && fixture.files.get(KEEP_SAME_FILE).toString() === "TARGET-KEEP-ONLY" && raisedBatch.slice(1).every(entry => fixture.files.get(UPLOAD_DIR + "/" + entry.name)?.toString() === entry.text), "confirmation-off path explicitly overwrites only the same-name file with new bytes while all fresh files finish and unrelated files survive")
  const lastCommit = raisedAudit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").at(-1)
  check(raisedNoticeText.includes("上传已完成") && raisedNoticeText.includes("本次采用覆盖策略：同名文件由本次内容替换") && lastCommit && JSON.parse(lastCommit.body).conflictPolicy === "overwrite" && raisedAudit.filter(item => item.route === "/transfers/upload-stage/file").length === 8 && !residue(), "raw streaming used eight PUTs and committed the explicit overwrite decision, reported honestly and left no temp files")
  fixture.resetWriteStats(); fixture.operations.writeDelayMs = 240
  const raisedQueued = Array.from({ length: 8 }, (_, index) => ({ name: "调度四并发 0" + (index + 1) + ".txt", text: "raised-task-payload-" + index + "-" + "y".repeat(96) }))
  const raisedTaskIds = await submitConcurrentTasks(raisedQueued)
  await waitConcurrentTasks(raisedTaskIds, "eight independent slow tasks all finish under the newly applied concurrency four")
  check(raisedTaskIds.length === 8 && fixture.operations.maxActiveWrites === 4 && fixture.operations.writeRequests === 8 && fixture.operations.activeWrites === 0, `live SFTP WRITE instrumentation observes raised concurrency four for eight independent tasks: ${JSON.stringify(fixture.operations)}`)
  check(raisedQueued.every(entry => fixture.files.get(UPLOAD_DIR + "/" + entry.name)?.toString() === entry.text) && !residue(), "all eight raised-concurrency tasks finish with exact bytes and no temporary residue")
  check(audited("POST", "/transfers/upload").length === 0 && fixture.state.sftpWrites === 31 && audited("POST", "/transfers/upload-stage/commit").length === 6, "all 04.4 transfers used the chunked kernel: thirty-one actual SFTP WRITEs across six browser-submitted jobs and fourteen independent HTTP tasks, zero legacy base64 upload requests")
  fixture.operations.writeDelayMs = 0

  // Stage 04.5 (FILE-12): the complete upload entry points in production Chrome. Every actual remote write
  // below still passes through the already-audited private-stage + raw PUT + commit path.
  await closeUploadNotice()
  const UP05 = HOME + "/上传文件验收 045"
  const UP05_TREE_TARGET = UP05 + "/树落点 目录"
  const UP05_KEEP_DIR = UP05 + "/远端已有 文件夹"
  const UP05_KEEP_TEXT = "远端已有文件夹中的原文件，必须保留。\n"
  const UP05_UNTOUCHED_TEXT = "UNSELECTED-REMOTE-SIBLING-045"
  const UP05_OUTSIDE_TEXT = "OUTSIDE-SELECTED-FOLDER-045"
  fixture.dirs.add(UP05); fixture.dirs.add(UP05_TREE_TARGET); fixture.dirs.add(UP05_KEEP_DIR)
  fixture.dirs.add(HOME + "/未选择同级目录 045")
  fixture.files.set(UP05_KEEP_DIR + "/远端已有.txt", Buffer.from(UP05_KEEP_TEXT))
  fixture.files.set(UP05 + "/未选择-保留.txt", Buffer.from(UP05_UNTOUCHED_TEXT))
  fixture.files.set(HOME + "/未选择同级目录 045/外部保留.txt", Buffer.from(UP05_OUTSIDE_TEXT))
  fixture.operations.writeDelayMs = 0; fixture.clearFailures()
  await go(UP05)
  await expectPath(UP05, "dedicated 04.5 upload directory loaded")
  await until(async () => (await rows()).includes("未选择-保留.txt") && (await rows()).includes("远端已有 文件夹"), "04.5 baseline remote rows visible")
  const tree05 = remotePath => pane.locator('.xd-tree-row[data-tree-path="' + remotePath + '"]')
  const uploadActivity05 = pane.locator(".xd-upload-progress")
  const folderButton05 = pane.locator(".xd-files-upload-folder")
  await until(async () => await tree05(UP05).count() === 1, "upload directory is represented in the directory tree")
  await page.evaluate(() => { window.__stage045OriginalPicker = window.showDirectoryPicker })
  const origin05 = new URL(page.url()).origin
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: origin05 })

  // Real file chooser dismissed with an empty selection: no preview/stage/transfer request, no stale state.
  fixture.resetWriteStats()
  const auditBeforeChooserCancel = transferAudit.length; const writesBeforeChooserCancel = fixture.state.sftpWrites; const filesBeforeChooserCancel = [...fixture.files.keys()].sort().join("\n")
  const [cancelChooser05] = await Promise.all([page.waitForEvent("filechooser"), pane.locator(".xd-files-upload").click()])
  await cancelChooser05.setFiles([])
  await sleep(180)
  check(transferAudit.length === auditBeforeChooserCancel && fixture.state.sftpWrites === writesBeforeChooserCancel && [...fixture.files.keys()].sort().join("\n") === filesBeforeChooserCancel && await pane.locator(".xd-upload-progress").count() === 0 && await uploadNotice.count() === 0 && await pane.locator(".xd-file-input").inputValue() === "", "empty file-chooser selection sends no conflict preview, staging or write request and leaves no progress/result state or selected file behind")

  // Real Playwright filechooser on the production input: one non-ASCII name with whitespace, raw streaming.
  const real045Name = "真实选择-中文 空行.txt"
  const real045Text = "第一行：通过真实文件选择器上传 045。\n第二行：保留原始字节与换行。\n"
  const auditBeforeReal045 = transferAudit.length
  await chooseLocalFiles([{ name: real045Name, text: real045Text }])
  const real045Notice = await waitUploadNotice("completed", "file chosen in the real browser chooser completes its staged upload")
  const real045Audit = transferAudit.slice(auditBeforeReal045)
  const real045Puts = real045Audit.filter(item => item.method === "PUT" && item.route === "/transfers/upload-stage/file")
  check(fixture.files.get(UP05 + "/" + real045Name)?.toString() === real045Text && fixture.state.sftpWrites - writesBeforeChooserCancel === 1 && !residue(), "real chooser upload writes the exact UTF-8/newline bytes to the current remote directory and leaves no private staging residue")
  check(real045Notice.includes("上传已完成") && real045Notice.includes("本次任务已确认写入 1 个文件、创建 0 个文件夹") && await uploadNotice.getAttribute("role") === "status" && real045Audit.filter(item => item.method === "POST" && item.route === "/transfers/conflicts").length === 1 && real045Audit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage").length === 1 && real045Puts.length === 1 && real045Puts[0].contentType.startsWith("application/octet-stream") && real045Audit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && audited("POST", "/transfers/upload").length === 0, "file chooser uses the modern read-only conflict preview, private stage, raw octet-stream PUT and one commit, then reports an honest completed result")
  await closeUploadNotice()

  // Chromium DataTransfer with real File objects; drag/drop events are synthesized in DOM, not OS drag-and-drop.
  const dropAt05 = (selector, entries, phase) => page.locator(selector).evaluate((target, payload) => {
    let dt = window.__stage045DragData
    if (payload.phase === "over") { dt = new DataTransfer(); for (const entry of payload.entries) dt.items.add(new File([entry.text], entry.name, { type: "application/octet-stream" })); window.__stage045DragData = dt }
    const rect = target.getBoundingClientRect()
    const event = new DragEvent(payload.phase === "over" ? "dragover" : "drop", { bubbles: true, cancelable: true, clientX: rect.left + 6, clientY: rect.top + 6, dataTransfer: dt })
    const dispatched = target.dispatchEvent(event)
    return { dispatched, defaultPrevented: event.defaultPrevented, types: Array.from(dt.types) }
  }, { entries, phase })
  const tableDropName = "表区落点-中文.txt"; const tableDropText = "拖放到文件表的原始文件流 045\n"
  const auditBeforeTableDrop = transferAudit.length
  const tableOver = await dropAt05("section.xd-files-pane", [{ name: tableDropName, text: tableDropText }], "over")
  check(tableOver.defaultPrevented && tableOver.types.includes("Files"), "dragging a File over the file pane is accepted as a copy candidate")
  await until(async () => await pane.evaluate(el => el.classList.contains("xd-upload-dragging")), "drag-over marks upload root active")
  check(await pane.locator("section.xd-files-pane").getAttribute("data-drop-target") === "true" && await pane.locator("section.xd-files-pane").evaluate(el => el.classList.contains("xd-drop-target")) && await tree05(UP05_TREE_TARGET).getAttribute("data-drop-target") !== "true" && await uploadActivity05.count() === 0, "drag-over highlights the current directory target without marking another directory-tree target or starting an upload")
  const tableDrop = await dropAt05("section.xd-files-pane", [], "drop")
  const tableDropNotice = await waitUploadNotice("completed", "dropping File objects over the file pane uploads through raw staging")
  const tableDropAudit = transferAudit.slice(auditBeforeTableDrop)
  check(tableDrop.defaultPrevented && fixture.files.get(UP05 + "/" + tableDropName)?.toString() === tableDropText && tableDropNotice.includes("本次任务已确认写入 1 个文件、创建 0 个文件夹") && tableDropAudit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && tableDropAudit.filter(item => item.method === "PUT" && item.route === "/transfers/upload-stage/file" && item.contentType.startsWith("application/octet-stream")).length === 1 && !residue(), "file-pane drop streams the dropped file into the current directory, not the tree target, and clears staging residue")
  check(await pane.locator(".xd-upload-progress").count() === 0 && await pane.evaluate(el => !el.classList.contains("xd-upload-dragging")) && await pane.locator("section.xd-files-pane").getAttribute("data-drop-target") === null, "successful drop clears drag highlight and in-progress UI, leaving only the result notice")
  await closeUploadNotice()

  // Drop specifically on an expanded directory-tree node; the destination must be that node, not the current table dir.
  if (await tree05(UP05).getAttribute("aria-expanded") !== "true") await tree05(UP05).locator(".xd-tree-toggle").click()
  await until(async () => await tree05(UP05_TREE_TARGET).count() === 1, "tree exposes the explicit nested upload destination")
  const treeDropName = "树落点-中文.txt"; const treeDropText = "拖放到目录树种指定子目录 045\n"
  const auditBeforeTreeDrop = transferAudit.length
  const treeSelector05 = '.xd-tree-row[data-tree-path="' + UP05_TREE_TARGET + '"]'
  const treeOver = await dropAt05(treeSelector05, [{ name: treeDropName, text: treeDropText }], "over")
  check(treeOver.defaultPrevented && await pane.evaluate(el => el.classList.contains("xd-upload-dragging")), "dragging over a directory-tree row accepts the file and keeps the upload root active")
  await until(async () => await tree05(UP05_TREE_TARGET).getAttribute("data-drop-target") === "true", "tree drop target carries its own data-drop-target state")
  check(await tree05(UP05_TREE_TARGET).evaluate(el => el.classList.contains("xd-drop-target")) && await pane.locator("section.xd-files-pane").getAttribute("data-drop-target") !== "true" && await uploadNotice.count() === 0, "tree drag-over marks only the tree directory and does not start the upload yet")
  await dropAt05(treeSelector05, [], "drop")
  const treeDropNotice = await waitUploadNotice("completed", "dropping onto a tree node uploads to that directory")
  const treeDropAudit = transferAudit.slice(auditBeforeTreeDrop)
  check(fixture.files.get(UP05_TREE_TARGET + "/" + treeDropName)?.toString() === treeDropText && !fixture.files.has(UP05 + "/" + treeDropName) && treeDropNotice.includes("本次任务已确认写入 1 个文件、创建 0 个文件夹") && treeDropAudit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && !residue(), "tree-targeted drop writes only the selected target directory, leaves the current directory free of that file, and completes with exact bytes")
  await closeUploadNotice()
  if (await tree05(UP05).getAttribute("aria-expanded") !== "true") await tree05(UP05).locator(".xd-tree-toggle").click()
  await until(async () => await tree05(UP05_TREE_TARGET).count() === 1, "tree target remains reachable after its directory refresh")

  // Real OS clipboard (granted loopback permission): produce PNG bytes, press actual Ctrl+V outside an input.
  const clipboardPng045 = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 12; canvas.height = 10
    const ctx = canvas.getContext("2d"); ctx.fillStyle = "#123456"; ctx.fillRect(0, 0, 7, 10); ctx.fillStyle = "#fedcba"; ctx.fillRect(7, 0, 5, 10)
    const png = await new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG clipboard blob failed")), "image/png"))
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })])
    return Array.from(new Uint8Array(await png.arrayBuffer()))
  })
  const clipboardReadBytes045 = await page.evaluate(async () => {
    const items = await navigator.clipboard.read(); const item = items.find(entry => Array.from(entry.types).includes("image/png")); const blob = await item.getType("image/png")
    return { name: blob.name || "", bytes: Array.from(new Uint8Array(await blob.arrayBuffer())) }
  })
  const clipboardBuffer045 = Buffer.from(clipboardReadBytes045.bytes)
  check(clipboardPng045.slice(0, 8).join(",") === "137,80,78,71,13,10,26,10" && clipboardBuffer045.length > 0 && clipboardBuffer045.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "loopback clipboard contains an image/png with a valid PNG signature for the paste upload test")
  await pane.locator(".xd-files-current strong").click()
  check(await page.evaluate(() => !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName) && !document.activeElement?.isContentEditable), "focus is outside text-editing controls before the real Ctrl+V paste upload")
  const auditBeforePasteKey = transferAudit.length
  await page.keyboard.press("Control+V")
  const pasteKeyNotice = await waitUploadNotice("completed", "real Ctrl+V pastes and uploads the clipboard PNG")
  const pasteKeyAudit = transferAudit.slice(auditBeforePasteKey)
  const pastedPng = fixture.files.get(UP05 + "/image.png")
  check(pastedPng && Buffer.compare(pastedPng, clipboardBuffer045) === 0 && pasteKeyNotice.includes("本次任务已确认写入 1 个文件、创建 0 个文件夹") && pasteKeyAudit.filter(item => item.method === "POST" && item.route === "/transfers/conflicts").length === 1 && pasteKeyAudit.filter(item => item.method === "PUT" && item.route === "/transfers/upload-stage/file" && item.contentType.startsWith("application/octet-stream")).length === 1 && pasteKeyAudit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && !residue(), "real Ctrl+V transfers the clipboard PNG through raw private staging and preserves its exact bytes at the remote destination")
  await closeUploadNotice()

  // Context-menu clipboard.read() path, targeting a directory-tree node rather than the current directory.
  await tree05(UP05_TREE_TARGET).click({ button: "right", position: { x: 12, y: 10 } })
  const treeMenu05 = pane.locator('.xd-context-menu[data-context-kind="tree"]')
  await treeMenu05.waitFor({ state: "visible" })
  check(await treeMenu05.getByRole("menuitem", { name: "粘贴" }).isEnabled(), "tree context menu offers clipboard paste when upload is idle")
  const auditBeforeMenuPaste = transferAudit.length
  await treeMenu05.getByRole("menuitem", { name: "粘贴" }).click()
  const menuPasteNotice = await waitUploadNotice("completed", "tree context-menu paste reads the clipboard and uploads")
  const menuPasteAudit = transferAudit.slice(auditBeforeMenuPaste)
  const menuPasted = fixture.files.get(UP05_TREE_TARGET + "/剪贴板文件-1.png")
  check(menuPasted && Buffer.compare(menuPasted, clipboardBuffer045) === 0 && !fixture.files.has(UP05 + "/剪贴板文件-1.png") && menuPasteNotice.includes("本次任务已确认写入 1 个文件、创建 0 个文件夹") && menuPasteAudit.filter(item => item.method === "POST" && item.route === "/transfers/conflicts").length === 1 && menuPasteAudit.filter(item => item.method === "PUT" && item.route === "/transfers/upload-stage/file" && item.contentType.startsWith("application/octet-stream")).length === 1 && menuPasteAudit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && !residue(), "tree paste names the unnamed binary clipboard file, writes only to the tree target with the original PNG bytes, and uses raw staging")
  await closeUploadNotice()
  fixture.files.delete(UP05 + "/image.png")

  // Native directory-picker handle contract simulated in the page (not a claim to automate the OS folder dialog).
  // Includes explicit empty folders, a nested 150123-byte binary, UTF-8 text and a 0-byte file.
  const folder045 = { root: "上传树 045", child: "子目录 甲", deep: "深层 级", nestedEmpty: "二级 空目录", empty: "空目录 甲", rootTextName: "根-中文 文件.txt", rootText: "根目录 UTF-8 文本：雪与树。\n", contentName: "说明-中文 文件.txt", contentText: "第一级文件夹中的说明🌲\n第二行保留。\n", zeroName: "零字节.txt", bigName: "数据-深层.bin", bigLength: 150123 }
  const big045 = Buffer.alloc(folder045.bigLength); for (let i = 0; i < big045.length; i++) big045[i] = (i * 31 + 7) % 256
  await page.evaluate(spec => {
    const encoder = new TextEncoder()
    const bigBytes = new Uint8Array(spec.bigLength); for (let i = 0; i < bigBytes.length; i++) bigBytes[i] = (i * 31 + 7) % 256
    const fileNode = (name, bytes) => ({ kind: "file", name, async getFile() { return new File([bytes], name, { type: "application/octet-stream" }) } })
    const dirNode = (name, children) => ({ kind: "directory", name, async *values() { for (const child of children) yield child } })
    const root = dirNode(spec.root, [
      dirNode(spec.child, [dirNode(spec.deep, [fileNode(spec.bigName, bigBytes)]), dirNode(spec.nestedEmpty, []), fileNode(spec.contentName, encoder.encode(spec.contentText))]),
      dirNode(spec.empty, []), fileNode(spec.rootTextName, encoder.encode(spec.rootText)), fileNode(spec.zeroName, new Uint8Array(0)),
    ])
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, writable: true, value: async options => { window.__stage045PickerOptions = options; window.__stage045PickerCalls = (window.__stage045PickerCalls || 0) + 1; return root } })
  }, folder045)
  fixture.resetWriteStats()
  const auditBeforeFolder = transferAudit.length
  await returnToDirectoryActions()
  await folderButton05.click()
  const folderNotice = await waitUploadNotice("completed", "selected directory handle uploads multi-level folders and files")
  const folderAudit = transferAudit.slice(auditBeforeFolder)
  const pickerOptions045 = await page.evaluate(() => ({ options: window.__stage045PickerOptions, calls: window.__stage045PickerCalls, restored: window.__stage045OriginalPicker !== undefined }))
  const folderRoot05 = UP05 + "/" + folder045.root; const folderChild05 = folderRoot05 + "/" + folder045.child; const folderDeep05 = folderChild05 + "/" + folder045.deep
  check(pickerOptions045.options?.mode === "read" && pickerOptions045.calls === 1, "upload-folder opens the directory picker once in read mode so it cannot modify the local source")
  check([folderRoot05, folderChild05, folderDeep05, folderChild05 + "/" + folder045.nestedEmpty, folderRoot05 + "/" + folder045.empty].every(dir => fixture.dirs.has(dir)), "recursive folder upload preserves every selected directory, including both explicit empty nested and empty siblings")
  check(Buffer.compare(fixture.files.get(folderDeep05 + "/" + folder045.bigName), big045) === 0 && fixture.files.get(folderChild05 + "/" + folder045.contentName)?.toString() === folder045.contentText && fixture.files.get(folderRoot05 + "/" + folder045.rootTextName)?.toString() === folder045.rootText && fixture.files.get(folderRoot05 + "/" + folder045.zeroName)?.length === 0, "recursive folder upload preserves the large binary, UTF-8 text, relative paths and a zero-byte file exactly")
  check(folderNotice.includes("上传已完成") && folderNotice.includes("本次任务已确认写入 4 个文件、创建 5 个文件夹") && folderAudit.filter(item => item.method === "POST" && item.route === "/transfers/conflicts").length === 1 && folderAudit.filter(item => item.method === "PUT" && item.route === "/transfers/upload-stage/file" && item.contentType.startsWith("application/octet-stream")).length === 4 && folderAudit.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && audited("POST", "/transfers/upload").length === 0 && !residue(), "folder handle uploads four files via four raw PUTs, creates five directories and one transfer, with no legacy base64 upload or temp residue")
  check(fixture.files.get(UP05_KEEP_DIR + "/远端已有.txt")?.toString() === UP05_KEEP_TEXT && fixture.files.get(folderRoot05 + "/" + folder045.zeroName)?.length === 0 && fixture.files.get(UP05 + "/未选择-保留.txt")?.toString() === UP05_UNTOUCHED_TEXT && fixture.files.get(HOME + "/未选择同级目录 045/外部保留.txt")?.toString() === UP05_OUTSIDE_TEXT, "folder upload leaves existing remote directories, unrelated selected-parent content and files outside the chosen handle untouched")
  await closeUploadNotice()

  // A source handle whose getFile fails: stop before any preview/stage/transfer request and show a visible error.
  await page.evaluate(() => {
    const brokenRoot = { kind: "directory", name: "读取失败目录 045", async *values() { yield { kind: "file", name: "无法读取.txt", async getFile() { throw new DOMException("仿真不可读", "NotReadableError") } } } }
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, writable: true, value: async () => brokenRoot })
  })
  const auditBeforeUnreadable = transferAudit.length; const writesBeforeUnreadable = fixture.state.sftpWrites
  await returnToDirectoryActions()
  await folderButton05.click()
  const unreadableNotice = await waitUploadNotice("error", "unreadable directory-handle file surfaces an upload source error")
  check(unreadableNotice.includes("无法读取上传源") && unreadableNotice.includes("读取失败目录 045/无法读取.txt") && unreadableNotice.includes("未发送任何内容") && unreadableNotice.includes("仿真不可读") && await uploadNotice.getAttribute("role") === "alert", "unreadable selected file names the failing relative path, keeps an alert visible and states truthfully that nothing was sent")
  check(transferAudit.length === auditBeforeUnreadable && fixture.state.sftpWrites === writesBeforeUnreadable && !fixture.dirs.has(UP05 + "/读取失败目录 045") && await uploadActivity05.count() === 0 && await pane.locator(".xd-files-upload").isEnabled() && !residue(), "failed source read issues no preview/stage/write request, creates no remote folder and unlocks uploads without stale progress")
  await closeUploadNotice()

  // SFTP rename rejection for the first file in a sibling batch: first fails visibly, second still completes.
  const deniedName045 = "权限拒绝-中文.txt"; const deniedTarget045 = UP05 + "/" + deniedName045
  const deniedText045 = "MUST-NOT-EXIST-ON-REMOTE-045"; const siblingName045 = "权限继续-中文.txt"; const siblingText045 = "SIBLING-WRITTEN-045-" + "s".repeat(120)
  fixture.fail("rename", deniedTarget045)
  const auditBeforePartial045 = transferAudit.length
  await chooseLocalFiles([{ name: deniedName045, text: deniedText045 }, { name: siblingName045, text: siblingText045 }])
  const partialNotice045 = await waitUploadNotice("failed", "one permission-denied file reports a partial upload failure")
  const partialAudit045 = transferAudit.slice(auditBeforePartial045)
  const failedRow045 = uploadNotice.locator('.xd-upload-failures li[data-upload-failure-path="' + deniedTarget045 + '"]')
  check(!fixture.files.has(deniedTarget045) && fixture.files.get(UP05 + "/" + siblingName045)?.toString() === siblingText045 && !residue(), "first file's rename rejection leaves no target or temp part, while the second sibling is still written with exact bytes")
  check(partialNotice045.includes("上传失败或部分失败") && partialNotice045.includes("本次任务已确认写入 1 个文件、创建 0 个文件夹") && partialNotice045.includes("记录到 1 个失败项") && partialNotice045.includes("SFTP_PERMISSION_DENIED") && await uploadNotice.getAttribute("role") === "alert" && await failedRow045.count() === 1 && (await failedRow045.innerText()).includes(deniedTarget045) && (await failedRow045.locator(".xd-upload-failure-code").innerText()) === "SFTP_PERMISSION_DENIED" && partialAudit045.filter(item => item.method === "POST" && item.route === "/transfers/conflicts").length === 1 && partialAudit045.filter(item => item.method === "PUT" && item.route === "/transfers/upload-stage/file" && item.contentType.startsWith("application/octet-stream")).length === 2 && partialAudit045.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1, "partial failure alert counts one confirmed write and one failed item, exposes the path and SFTP_PERMISSION_DENIED, and does not claim full success")
  await closeUploadNotice(); fixture.clearFailures()

  // Real UI cancel of an accepted task: delayed SFTP write keeps the first file in flight long enough to cancel.
  const cancelName045 = "取消首项-中文.txt"; const cancelText045 = "FIRST-CANCELLED-UPLOAD-045-" + "a".repeat(80); const secondCancelName045 = "取消次项-中文.txt"; const secondCancelText045 = "SECOND-MUST-NOT-BE-WRITTEN-045-" + "b".repeat(80)
  fixture.resetWriteStats(); fixture.operations.writeDelayMs = 1100
  const auditBeforeCancel045 = transferAudit.length
  await chooseLocalFiles([{ name: cancelName045, text: cancelText045 }, { name: secondCancelName045, text: secondCancelText045 }])
  const runningTask05 = pane.locator('.xd-upload-progress[data-upload-task][data-upload-phase="running"]')
  await runningTask05.waitFor({ state: "visible", timeout: 12000 })
  const cancelTaskId045 = await runningTask05.getAttribute("data-upload-task")
  const cancelButton045 = runningTask05.locator(".xd-upload-cancel")
  check(Boolean(cancelTaskId045) && await cancelButton045.isEnabled() && (await cancelButton045.innerText()) === "取消上传" && !fixture.files.has(UP05 + "/" + cancelName045), "real running task shows its progress and an enabled cancel button before the delayed first write has finished")
  await until(() => fixture.operations.activeWrites === 1, "first delayed SFTP write is actually in flight before requesting cancellation", 400, 30)
  await cancelButton045.click()
  // Cancellation can be acknowledged and settle between UI polls; either a truthful interim state or the terminal cancelled result is acceptable, never an invented "still pending" state.
  let interimCancelText045 = ""
  await until(async () => {
    if ((await runningTask05.count()) === 1 && (await runningTask05.getAttribute("data-upload-phase")) === "running" && await cancelButton045.isDisabled() && (await runningTask05.innerText()).includes("正在取消上传…") && (await cancelButton045.innerText()).includes("正在取消")) { interimCancelText045 = await runningTask05.innerText(); return true }
    return (await uploadNotice.count()) > 0 && (await uploadNotice.getAttribute("data-transfer-status")) === "cancelled"
  }, "accepted cancellation shows a disabled interim state or settles cancelled", 160, 30)
  const cancelObserved045 = interimCancelText045.includes("取消后不回滚已写入内容")
  check(cancelObserved045 || (interimCancelText045 === "" && await uploadNotice.getAttribute("data-transfer-status") === "cancelled"), "accepted cancel either shows the confirmed cancelling state or settles cancelled without claiming rollback")
  const cancelledNotice045 = await waitUploadNotice("cancelled", "cancelled two-file upload reports a terminal cancelled result")
  const cancelAudit045 = transferAudit.slice(auditBeforeCancel045)
  const cancelCalls045 = cancelAudit045.filter(item => item.method === "POST" && item.route === "/transfers/cancel")
  await until(() => fixture.operations.activeWrites === 0 && !residue(), "cooperative cancellation unwinds the in-flight write and removes its private remote temp part", 400, 30)
  fixture.operations.writeDelayMs = 0
  check(!fixture.files.has(UP05 + "/" + cancelName045) && !fixture.files.has(UP05 + "/" + secondCancelName045) && fixture.operations.maxActiveWrites === 1 && fixture.operations.writeRequests === 1 && fixture.operations.activeWrites === 0 && !residue(), "cancelled UI upload finishes only the already in-flight write to its hidden part, publishes neither file, starts no write for the second, and unlinks the remote temp without residue: " + JSON.stringify({ operations: fixture.operations, residue: residue(), firstPublished: fixture.files.has(UP05 + "/" + cancelName045), secondPublished: fixture.files.has(UP05 + "/" + secondCancelName045) }))
  check(cancelCalls045.length === 1 && JSON.parse(cancelCalls045[0].body).id === cancelTaskId045 && (interimCancelText045 === "" || interimCancelText045.includes("取消后不回滚已写入内容")) && cancelAudit045.filter(item => item.method === "POST" && item.route === "/transfers/upload-stage/commit").length === 1 && cancelAudit045.filter(item => item.method === "POST" && item.route === "/transfers/conflicts").length === 1, "one task-scoped cancel request is sent through the real UI for the displayed task id, without re-uploading or submitting a second task")
  await returnToDirectoryActions()
  check(cancelledNotice045.includes("上传已取消") && cancelledNotice045.includes("本次任务已确认写入 0 个文件、创建 0 个文件夹") && cancelledNotice045.includes("收到取消请求") && cancelledNotice045.includes("已发布或已写入的内容不会回滚") && cancelledNotice045.includes("未完成项目") && cancelledNotice045.includes("不会冒充成功") && await uploadNotice.getAttribute("role") === "status" && await uploadNotice.getAttribute("data-transfer-status") === "cancelled" && await pane.locator(".xd-upload-progress").count() === 0 && await pane.locator(".xd-files-upload").isEnabled(), "cancelled result confirms zero published files and zero created folders, reports accepted cancellation without claiming rollback or full success")
  await closeUploadNotice()
  await page.evaluate(() => {
    if (window.__stage045OriginalPicker === undefined) delete window.showDirectoryPicker
    else Object.defineProperty(window, "showDirectoryPicker", { configurable: true, writable: true, value: window.__stage045OriginalPicker })
    delete window.__stage045OriginalPicker; delete window.__stage045PickerOptions; delete window.__stage045PickerCalls; delete window.__stage045DragData
  })


  // Stage 04.6 (FILE-13 + FILE-18): real UI download forms, conflict decisions and session-scoped queue. Never writes the real user Downloads folder.
  await closeUploadNotice()
  const DOWN046 = HOME + '/下载验收 046'
  const folders046 = [path.posix.join(DOWN046, '下载树 甲'), path.posix.join(DOWN046, '下载树 甲', '嵌套 层'), path.posix.join(DOWN046, '下载树 甲', '顶层 空目录'), path.posix.join(DOWN046, '下载树 甲', '嵌套 层', '更深 空目录')]
  fixture.dirs.add(DOWN046)
  for (const dir of folders046) fixture.dirs.add(dir)
  const small046 = { '另存取消.txt': 'CANCEL-PICKER-MUST-NOT-DOWNLOAD-046', '另存下载.txt': 'RIGHT-CLICK-SAVE-AS-046-中文', '自定义单文件.txt': 'CUSTOM-DIRECT-046', '冲突下载.txt': 'REMOTE-CONFLICT-NEW-046', '冲突类型本机目录.txt': 'REMOTE-FILE-BUT-LOCAL-DIRECTORY-046', '断线重试.txt': 'RECONNECT-RETRY-046-' + 'r'.repeat(70000) }
  for (const [name, text] of Object.entries(small046)) fixture.files.set(DOWN046 + '/' + name, Buffer.from(text))
  const folderBytes046 = Buffer.from([0, 1, 2, 255, 254, 13, 10, 65, 66, 67]); const zero046 = Buffer.alloc(0)
  fixture.files.set(folders046[0] + '/根文件.txt', Buffer.from('FOLDER-ROOT-FILE-046'))
  fixture.files.set(folders046[1] + '/子文件.bin', folderBytes046)
  fixture.files.set(folders046[0] + '/空文件.txt', zero046)
  const queue046Names = Array.from({ length: 6 }, (_, i) => '队列 ' + String(i + 1).padStart(2, '0') + '.txt')
  for (let i = 0; i < 6; i++) fixture.files.set(DOWN046 + '/' + queue046Names[i], Buffer.alloc(256 * 1024, 0x41 + i))
  const localBase046 = path.join(dataDir, '本机下载 046'); const custom046 = path.join(localBase046, '自定义 目标'); const picker046 = path.join(localBase046, '另存浏览 根'); const askTarget046 = path.join(picker046, '每次询问 目标'); const chooser046 = path.join(picker046, '另存子目录 乙')
  const folder046 = path.join(localBase046, '目录下载目标'); const queueDir046 = path.join(localBase046, '队列并发目标')
  await mkdir(chooser046, { recursive: true }); await mkdir(path.join(picker046, '另存子目录 甲'), { recursive: true }); await mkdir(askTarget046, { recursive: true }); await mkdir(folder046, { recursive: true }); await mkdir(queueDir046, { recursive: true })
  await writeFile(path.join(folder046, '已有 无关文件.txt'), 'UNRELATED-LOCAL-MUST-SURVIVE-046')
  check(!existsSync(custom046), 'custom configured destination does not exist before any download; saving it must not create it')
  fixture.operations.readDelayMs = 0; fixture.operations.readPaths.length = 0; fixture.clearFailures()
  await go(DOWN046); await expectPath(DOWN046, 'dedicated 04.6 download fixture directory loaded')
  await until(async () => (await rows()).includes('队列 06.txt') && (await rows()).includes('下载树 甲'), '04.6 remote download sources visible')
  const toast046 = async fragment => { await until(async () => (await page.locator('.sd-toast').allInnerTexts()).some(text => text.includes(fragment)), 'toast includes ' + fragment, 160, 80); return (await page.locator('.sd-toast').allInnerTexts()).join(' / ') }
  const list046 = async () => (await getJson('/transfers/list')).transfers
  const fresh046 = async before => (await list046()).filter(item => !before.includes(item.id))
  const waitFresh046 = async (before, pred, label) => { let hit = null; await until(async () => { hit = (await list046()).find(item => !before.includes(item.id) && pred(item)); return Boolean(hit) }, label, 500, 80); return hit }
  const done046 = async (before, name, label) => { const task = await waitFresh046(before, item => item.name === name && item.direction === 'download' && ['done', 'failed', 'cancelled'].includes(item.state), label); check(task.state === 'done' && task.error == null, label + ': completed cleanly, got ' + task.state + ' ' + JSON.stringify(task.error || null)); return task }
  const transferDirectory046 = settingsDialog.locator('[id="sd-control-transfer.downloadDirectory"]'); const ask046 = settingsDialog.locator('[id="sd-control-transfer.askDownloadLocation"]')
  const openTransferOptions046 = async () => { await page.getByRole('button', { name: '选项中心', exact: true }).click(); await settingsDialog.waitFor({ state: 'visible' }); await settingsDialog.locator('#sd-tab-transfer').click(); await concurrencyControl.waitFor({ state: 'visible' }) }
  const saveTransferOptions046 = async label => { await settingsDialog.getByRole('button', { name: '应用并保存' }).click(); await until(async () => (await settingsDialog.locator('.sd-modal-message').innerText()).includes('已保存并提交'), label); await settingsDialog.getByRole('button', { name: '关闭选项中心' }).click(); await until(async () => await settingsDialog.count() === 0, label + ': options closed') }
  const initialPreferences046 = await transfers.getDownloadPreferences()
  check(initialPreferences046.directory === path.join(homedir(), 'Downloads') && initialPreferences046.configured === '' && initialPreferences046.askDownloadLocation === false, 'default download preference resolves to the OS Downloads directory without reading/writing user files')
  await openTransferOptions046()
  check((await transferDirectory046.inputValue()) === '' && !(await ask046.isChecked()), 'new directory and ask-on-each-download settings start at their documented defaults in the real form')
  await transferDirectory046.fill(custom046); await ask046.setChecked(false); await confirmControl.setChecked(true); await concurrencyControl.selectOption('3')
  await saveTransferOptions046('save custom download directory with confirmation and concurrency three')
  const prefsSoft046 = await transfers.getDownloadPreferences(); const savedSoft046 = await getJson('/transfers/preferences')
  check(prefsSoft046.configured === custom046 && prefsSoft046.directory === custom046 && prefsSoft046.askDownloadLocation === false && savedSoft046.preferences.directory === custom046 && !existsSync(custom046), 'custom absolute directory is live in preferences but saving it has not created it')
  const persisted046 = (await getJson('/bootstrap')).settings.values
  check(persisted046['transfer.downloadDirectory'] === custom046 && persisted046['transfer.askDownloadLocation'] === false && persisted046['transfer.confirmOverwrite'] === true && persisted046['transfer.concurrent'] === 3 && transfers.getConcurrency() === 3, 'custom destination, ask=false, overwrite confirmation and concurrency three persist and take effect live')

  // Destination chooser cancelled: no conflict preview, queue item, local creation or remote READ.
  await row('另存取消.txt').click(); const beforeCancelPick046 = (await list046()).map(item => item.id); const readsBeforeCancelPick046 = fixture.state.sftpReads; const auditBeforeCancelPick046 = transferAudit.length; const openedBefore046 = openedLocals.length
  await pane.locator('.xd-files-download-to').click()
  const picker046Ui = page.locator('.xd-directory-overlay[data-directory-picker="true"]'); await picker046Ui.waitFor({ state: 'visible' })
  const pickerInput046 = picker046Ui.locator('.xd-directory-input'); await until(async () => (await pickerInput046.inputValue()) === custom046 && await picker046Ui.locator('.xd-directory-go').isEnabled(), 'download-to opens with the configured custom destination and a settled read-only directory probe')
  check((await picker046Ui.innerText()).includes('取消不会加入队列') && !existsSync(custom046), 'picker explains side-effect boundary and still has not created the absent configured directory')
  await picker046Ui.locator('.xd-directory-cancel').click(); await until(async () => await picker046Ui.count() === 0, 'cancel download destination closes chooser'); await toast046('已取消下载：未加入队列')
  await sleep(180); const auditCancelPick046 = transferAudit.slice(auditBeforeCancelPick046)
  check(JSON.stringify((await list046()).map(item => item.id)) === JSON.stringify(beforeCancelPick046) && fixture.state.sftpReads === readsBeforeCancelPick046 && !existsSync(custom046) && auditCancelPick046.every(item => !(item.method === 'POST' && ['/transfers/conflicts', '/transfers/download'].includes(item.route))) && openedLocals.length === openedBefore046, 'cancelled save-as sends no preview/download mutation, reads no remote bytes and creates no destination')

  // Right-click Save As on a real row, browse read-only and explicitly choose a nested absolute directory.
  await row('另存下载.txt').click({ button: 'right' }); await menuItem('下载到…').click(); await picker046Ui.waitFor({ state: 'visible' })
  const pickerInput046b = picker046Ui.locator('.xd-directory-input'); await until(async () => await picker046Ui.locator('.xd-directory-go').isEnabled(), 'save-as picker ready'); await pickerInput046b.fill(picker046); await picker046Ui.locator('.xd-directory-go').click()
  await until(async () => (await picker046Ui.locator('.xd-directory-current').innerText()).includes(picker046), 'save-as picker lists an existing absolute directory')
  check(await picker046Ui.locator('.xd-directory-entry[data-file-icon=folder]').count() > 0, 'local target picker uses the shared folder glyph')
  const subdirEntry046 = picker046Ui.locator('.xd-directory-entry', { hasText: '另存子目录 乙' }); await subdirEntry046.waitFor({ state: 'visible' }); await subdirEntry046.click()
  await until(async () => (await picker046Ui.locator('.xd-directory-current').innerText()).includes(chooser046) && (await pickerInput046b.inputValue()) === chooser046, 'save-as picker descends into the chosen subdirectory')
  const beforeRightSave046 = (await list046()).map(item => item.id); await picker046Ui.locator('.xd-directory-confirm').click(); await toast046('已加入下载队列：1 项'); await picker046Ui.waitFor({ state: 'detached' })
  const rightTask046 = await done046(beforeRightSave046, '另存下载.txt', 'right-click Save As download completes'); await until(async () => await readFile(path.join(chooser046, '另存下载.txt'), 'utf8') === small046['另存下载.txt'], 'save-as file appears with exact text in selected nested directory')
  check(rightTask046.destinationDir === chooser046 && !existsSync(custom046) && (await list046()).filter(item => !beforeRightSave046.includes(item.id)).length === 1, 'right-click save-as uses the browsed directory, not the configured destination, and enqueues exactly one task')

  // Standard single-file download resolves custom directory and creates it only when work starts.
  check(!existsSync(custom046), 'custom directory remains absent immediately before the first configured download'); await row('自定义单文件.txt').click(); const beforeCustom046 = (await list046()).map(item => item.id); await pane.locator('.xd-files-download').click(); await toast046('已加入下载队列：1 项')
  const customTask046 = await done046(beforeCustom046, '自定义单文件.txt', 'single configured download completes'); await until(async () => existsSync(custom046) && await readFile(path.join(custom046, '自定义单文件.txt'), 'utf8') === small046['自定义单文件.txt'], 'custom destination created with exact file contents')
  check(customTask046.destinationDir === custom046 && !existsSync(path.join(custom046, '另存取消.txt')) && !existsSync(path.join(custom046, '另存下载.txt')), 'only the custom single requested file lands in custom directory')
  const conflictLocal046 = path.join(custom046, '冲突下载.txt'); await writeFile(conflictLocal046, 'LOCAL-OLD-MUST-STAY-046')
  const conflictPreview046 = await page.evaluate(async ({ sessionId, remotePath, destinationDir }) => { const r = await fetch('/shelldock/api/transfers/conflicts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, direction: 'download', remotePath, destinationDir }) }); return r.json() }, { sessionId: firstLive.sessionId, remotePath: DOWN046 + '/冲突下载.txt', destinationDir: custom046 })
  check(conflictPreview046.ok === true && conflictPreview046.hasConflicts === true && conflictPreview046.conflicts.some(c => c.action === 'replace'), 'download preview is read-only and identifies the existing local file as replaceable')

  // FILE-14 apply to download: Esc leaves old local bytes; skip preserves; overwrite replaces; mismatch fails without replacing a directory.
  const beforeEsc046 = (await list046()).map(item => item.id); await row('冲突下载.txt').click(); await pane.locator('.xd-files-download').click(); await conflict.waitFor({ state: 'visible' })
  const escDialogText046 = await conflict.innerText(); check(await conflict.getAttribute('data-conflict-direction') === 'download' && escDialogText046.includes(custom046) && escDialogText046.includes('本机目标') && escDialogText046.includes('覆盖同名文件') && escDialogText046.includes('进入决策前尚未覆盖') && await readFile(conflictLocal046, 'utf8') === 'LOCAL-OLD-MUST-STAY-046' && (await list046()).length === beforeEsc046.length, 'download conflict dialog names absolute local target and roles, with old bytes intact and no queued mutation yet')
  await page.keyboard.press('Escape'); await until(async () => await conflict.count() === 0, 'Esc dismisses download conflict choices'); await toast046('已取消下载'); await sleep(180)
  check(await readFile(conflictLocal046, 'utf8') === 'LOCAL-OLD-MUST-STAY-046' && JSON.stringify((await list046()).map(item => item.id)) === JSON.stringify(beforeEsc046), 'Esc conflict cancel preserves local file and enqueue list')
  const beforeSkip046 = (await list046()).map(item => item.id); await row('冲突下载.txt').click(); await pane.locator('.xd-files-download').click(); await conflict.waitFor({ state: 'visible' }); const auditSkip046 = transferAudit.length; await conflict.locator('.xd-conflict-skip').click()
  const skipTask046 = await waitFresh046(beforeSkip046, item => item.name === '冲突下载.txt' && item.direction === 'download' && ['done', 'failed', 'cancelled'].includes(item.state), 'skip download reaches terminal'); await until(async () => await conflict.count() === 0, 'skip decision closes download conflict dialog'); check(skipTask046.state === 'done' && skipTask046.conflictPolicy === 'skip' && skipTask046.skippedCount >= 1 && await readFile(conflictLocal046, 'utf8') === 'LOCAL-OLD-MUST-STAY-046' && transferAudit.slice(auditSkip046).filter(item => item.method === 'POST' && item.route === '/transfers/download').length === 1 && transferAudit.slice(auditSkip046).filter(item => item.method === 'POST' && item.route === '/transfers/conflicts').length === 0, 'skip decision enqueues once directly without re-preview loop, preserves local bytes and records the skip')
  const beforeOverwrite046 = (await list046()).map(item => item.id); await row('冲突下载.txt').click(); await pane.locator('.xd-files-download').click(); await conflict.waitFor({ state: 'visible' }); await conflict.locator('.xd-conflict-overwrite').click()
  const overwriteTask046 = await done046(beforeOverwrite046, '冲突下载.txt', 'overwrite download completes'); await until(async () => await readFile(conflictLocal046, 'utf8') === small046['冲突下载.txt'], 'overwrite publishes remote bytes over the local old file')
  check(overwriteTask046.conflictPolicy === 'overwrite', 'overwrite decision is recorded on the actual queue item')
  const mismatchLocal046 = path.join(custom046, '冲突类型本机目录.txt'); await mkdir(mismatchLocal046); await writeFile(path.join(mismatchLocal046, '保留目录内文件.txt'), 'LOCAL-DIRECTORY-CHILD-MUST-SURVIVE-046')
  const beforeMismatch046 = (await list046()).map(item => item.id); await row('冲突类型本机目录.txt').click(); await pane.locator('.xd-files-download').click(); await conflict.waitFor({ state: 'visible' }); const mismatchText046 = await conflict.innerText(); check(mismatchText046.includes('类型不符') && mismatchText046.includes('绝不替换或删除目标'), 'download dialog clearly marks file-versus-local-directory mismatch as nonreplaceable')
  await conflict.locator('.xd-conflict-overwrite').click(); const mismatchTask046 = await waitFresh046(beforeMismatch046, item => item.name === '冲突类型本机目录.txt' && item.direction === 'download' && ['done', 'failed', 'cancelled'].includes(item.state), 'mismatch download terminal'); await sleep(160)
  check(mismatchTask046.state === 'failed' && (await stat(mismatchLocal046)).isDirectory() && await readFile(path.join(mismatchLocal046, '保留目录内文件.txt'), 'utf8') === 'LOCAL-DIRECTORY-CHILD-MUST-SURVIVE-046', 'download mismatch fails explicitly and keeps the local directory and its unrelated child intact')

  // Complete folder download with nested files, binary/zero-byte payloads and retained empty directories.
  await openTransferOptions046(); await transferDirectory046.fill(folder046); await saveTransferOptions046('change configured download destination to existing folder target')
  const beforeFolder046 = (await list046()).map(item => item.id); await row('下载树 甲').click({ button: 'right' }); await menuItem('下载').click(); await toast046('已加入下载队列：1 项'); const folderTask046 = await done046(beforeFolder046, '下载树 甲', 'nested folder download completes with empty directories')
  const localFolder046 = path.join(folder046, '下载树 甲'); await until(async () => existsSync(path.join(localFolder046, '空文件.txt')), 'folder tree appears at destination')
  const walk046 = async root => { const found = []; const visit = async (dir, prefix) => { for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) { const rel = prefix ? prefix + '/' + entry.name : entry.name; if (entry.isDirectory()) { found.push(rel + '/'); await visit(path.join(dir, entry.name), rel) } else found.push(rel) } }; await visit(root, ''); return found.sort() }
  const folderTree046 = await walk046(localFolder046); check(JSON.stringify(folderTree046) === JSON.stringify(['嵌套 层/', '嵌套 层/子文件.bin', '嵌套 层/更深 空目录/', '根文件.txt', '空文件.txt', '顶层 空目录/'].sort()), 'folder download preserves exact relative nested paths and empty directories: ' + JSON.stringify(folderTree046))
  check((await readFile(path.join(localFolder046, '根文件.txt'), 'utf8')) === 'FOLDER-ROOT-FILE-046' && Buffer.compare(await readFile(path.join(localFolder046, '嵌套 层', '子文件.bin')), folderBytes046) === 0 && (await stat(path.join(localFolder046, '空文件.txt'))).size === 0 && await readFile(path.join(folder046, '已有 无关文件.txt'), 'utf8') === 'UNRELATED-LOCAL-MUST-SURVIVE-046', 'folder download preserves binary and zero-byte contents and does not touch an unrelated local sibling')
  check(folderTask046.destinationDir === folder046 && folderTask046.failedCount === 0, 'folder task targets the configured absolute directory without failures')
  // End basic download forms.

  // FILE-18: six simultaneous downloads, real three-active/three-queued scheduling, cancellation while hidden and visible, and no leaked local bytes.
  fixture.operations.readDelayMs = 1000; fixture.operations.readRequests = 0; fixture.operations.activeReads = 0; fixture.operations.maxActiveReads = 0; fixture.operations.readPaths = []; fixture.state.sftpReads = 0
  // Use a dedicated empty destination for this queue so cancelled tasks cannot be confused with the unrelated files in folder046.
  await openTransferOptions046(); await transferDirectory046.fill(queueDir046); await saveTransferOptions046('change configured download destination to dedicated queue target')
  const beforeQueue046 = (await list046()).map(item => item.id); await row(queue046Names[0]).click(); for (let i = 1; i < 6; i++) await row(queue046Names[i]).click({ modifiers: ['Control'] })
  check((await selectedInUi()).length === 6, 'six ordinary remote files can be selected together for one multi-download action')
  await pane.locator('.xd-files-download').click(); await toast046('已加入下载队列：6 项')
  let queuedItems046 = []; await until(async () => { queuedItems046 = (await list046()).filter(item => !beforeQueue046.includes(item.id) && item.direction === 'download' && queue046Names.includes(item.name)); return queuedItems046.length === 6 && queuedItems046.every(item => ['queued', 'running', 'done'].includes(item.state)) }, 'six multi-selected download tasks exist in the real global queue', 400, 60)
  const queueIds046 = queuedItems046.map(item => item.id); const queuePage046 = page.locator('#sd-tool-pane .xd-tool.xd-transfers'); await page.locator('#sd-tool-tab-transfers').click(); await queuePage046.waitFor({ state: 'visible' })
  const queueRow046 = id => queuePage046.locator('.xd-transfer-row[data-transfer-id="' + id + '"]')
  await until(async () => { const fresh = (await list046()).filter(item => queueIds046.includes(item.id)); return fresh.filter(item => item.state === 'running').length === 3 && fresh.filter(item => item.state === 'queued').length === 3 }, 'six queued downloads schedule exactly three running and three queued', 150, 30)
  check(await queuePage046.getAttribute('data-transfer-counts') === '3:3' && (await queuePage046.innerText()).includes('并发上限 3'), 'transfer pane reports three active and three queued under live concurrency three across all sessions')
  let runningWithRate046 = null; await until(async () => { for (const item of queuedItems046) { const rowUi = queueRow046(item.id); if (await rowUi.count() === 0 || await rowUi.getAttribute('data-transfer-status') !== 'running') continue; const rateUi = rowUi.locator('.xd-transfer-rate'); const bps = await rateUi.getAttribute('data-bytes-per-second'); const eta = await rateUi.getAttribute('data-eta-seconds'); const value = await rowUi.locator('.xd-transfer-progress progress').evaluate(el => el.value); if (bps && Number(bps) > 0 && eta !== null && eta !== '' && value > 0 && value < 100) { runningWithRate046 = { id: item.id, bps, eta, value, text: await rateUi.innerText() }; return true } } return false }, 'a running row exposes positive observed speed, numeric ETA and intermediate progress', 160, 50)
  check(runningWithRate046.text.includes('/s') && runningWithRate046.text.includes('ETA 约') && Number(runningWithRate046.eta) > 0, 'real transfer UI renders observed speed and ETA for the running download: ' + runningWithRate046.text)
  await page.locator('.sd-tab[data-tool=files]').click(); await until(async () => await pane.isVisible(), 'files pane visible while downloads continue in background'); await sleep(650); await page.locator('#sd-tool-tab-transfers').click(); await queuePage046.waitFor({ state: 'visible' })
  let afterHide046 = null; await until(async () => { const rowUi = queueRow046(runningWithRate046.id); if (await rowUi.count() === 0 || await rowUi.getAttribute('data-transfer-status') !== 'running') return false; const rateUi = rowUi.locator('.xd-transfer-rate'); const bps = await rateUi.getAttribute('data-bytes-per-second'); const value = await rowUi.locator('.xd-transfer-progress progress').evaluate(el => el.value); if (bps && value >= runningWithRate046.value) { afterHide046 = { bps, value, text: await rateUi.innerText() }; return true } return false }, 'same running transfer keeps or advances progress and speed after panel remount', 120, 50)
  check(afterHide046.value >= runningWithRate046.value && afterHide046.text.includes('/s') && !afterHide046.text.includes('ETA 已完成'), 'hiding and restoring the transfer pane neither restarts nor loses live progress/speed/ETA for the same task id')
  const queuedVictim046 = (await list046()).find(item => queueIds046.includes(item.id) && item.state === 'queued'); check(Boolean(queuedVictim046), 'one of the three queued tasks is still waiting before cancellation')
  await queueRow046(queuedVictim046.id).locator('.xd-transfer-cancel').click(); let queuedAfterCancel046 = null; await until(async () => { queuedAfterCancel046 = (await list046()).find(item => item.id === queuedVictim046.id); return queuedAfterCancel046 && queuedAfterCancel046.state === 'cancelled' }, 'queued cancellation is terminal cancelled', 120, 50)
  await until(async () => await queueRow046(queuedVictim046.id).getAttribute('data-transfer-status') === 'cancelled', 'cancelled queued task is reflected in the queue row')
  check(queuedAfterCancel046.transferred === 0 && queuedAfterCancel046.items.length === 0 && !fixture.operations.readPaths.includes(queuedVictim046.remotePath), 'cancelling a queued item marks it cancelled without ever opening or reading its remote file')
  const activeVictim046 = (await list046()).find(item => queueIds046.includes(item.id) && item.state === 'running'); check(Boolean(activeVictim046), 'an in-flight download is available for active cancellation')
  await queueRow046(activeVictim046.id).locator('.xd-transfer-cancel').click(); let activeAfterCancel046 = null; await until(async () => { activeAfterCancel046 = (await list046()).find(item => item.id === activeVictim046.id); return activeAfterCancel046 && activeAfterCancel046.state === 'cancelled' }, 'active cancellation stops after the in-flight READ and settles cancelled', 260, 60)
  await until(async () => await queueRow046(activeVictim046.id).getAttribute('data-transfer-status') === 'cancelled', 'cancelled active task is reflected in the queue row')
  await until(async () => { const fresh = (await list046()).filter(item => queueIds046.includes(item.id)); return fresh.every(item => ['done', 'failed', 'cancelled'].includes(item.state)) }, 'the remaining downloads drain through the released slots', 800, 100); await until(() => fixture.operations.activeReads === 0, 'all delayed READ responses have completed or unwound')
  const finalQueue046 = (await list046()).filter(item => queueIds046.includes(item.id)); const doneQueue046 = finalQueue046.filter(item => item.state === 'done'); const cancelledQueue046 = finalQueue046.filter(item => item.state === 'cancelled'); const stoppedReads046 = fixture.operations.readPaths.filter(p => p === activeVictim046.remotePath).length
  check(doneQueue046.length === 4 && cancelledQueue046.length === 2 && cancelledQueue046.some(item => item.id === queuedVictim046.id) && cancelledQueue046.some(item => item.id === activeVictim046.id), 'four uncancelled downloads finish and exactly the two requested tasks end cancelled')
  // ssh2 splits each 64 KiB logical read into smaller SFTP wire fragments and awaits the next fragment inside the same read() call. Count arrivals on the wire, but assert the task-level fact through the task receipt: three concurrent runners, victim cancelled before its fourth logical chunk.
  check(fixture.operations.maxActiveReads === 3 && fixture.operations.readRequests > 0 && stoppedReads046 >= 1 && stoppedReads046 < 8 && activeAfterCancel046.transferred > 0 && activeAfterCancel046.transferred < activeAfterCancel046.size && activeAfterCancel046.chunks < 4, 'delayed SFTP instrumentation observes at most three concurrent runners, and the active victim is cancelled mid-file before its fourth 64 KiB logical chunk: wire READ arrivals=' + stoppedReads046 + ', confirmed logical bytes=' + activeAfterCancel046.transferred)
  await until(async () => { const names = await readdir(queueDir046); return names.length === 4 && names.every(name => queue046Names.includes(name)) }, 'local destination contains only four published files and removes hidden partials after cancellation')
  const localNamesDone046 = doneQueue046.map(item => item.name).sort(); check(JSON.stringify((await readdir(queueDir046)).sort()) === JSON.stringify(localNamesDone046) && !localNamesDone046.includes(queuedVictim046.name) && !localNamesDone046.includes(activeVictim046.name), 'cancelled queued and active targets publish no files; four completed targets remain')
  let bytesGood046 = true; for (const item of doneQueue046) { const index = queue046Names.indexOf(item.name); if (Buffer.compare(await readFile(path.join(queueDir046, item.name)), Buffer.alloc(256 * 1024, 0x41 + index)) !== 0) bytesGood046 = false }; check(bytesGood046, 'all four completed downloads have exact 256 KiB binary payloads under their original names')
  fixture.operations.readDelayMs = 0; fixture.operations.readPaths = []

  // Completed download open / reveal actions use only the service-local target; injected opener makes no OS launch in this headless test.
  const customRow046 = queueRow046(customTask046.id); await customRow046.waitFor({ state: 'visible' })
  check(await customRow046.locator('.xd-transfer-open').count() === 1 && await customRow046.locator('.xd-transfer-reveal').count() === 1 && await customRow046.locator('.xd-transfer-destination').innerText() === '本机目标：' + custom046, 'completed download offers open and reveal actions and displays its absolute local destination directory')
  await customRow046.locator('.xd-transfer-open').click(); await until(() => openedLocals.length === openedBefore046 + 1, 'open action reaches injected host opener'); check(openedLocals.at(-1).action === 'open' && path.resolve(openedLocals.at(-1).target) === path.resolve(path.join(custom046, '自定义单文件.txt')), 'open resolves the completed local file and delegates the open action without UI-supplied command or path')
  await toast046('已请求打开：'); await customRow046.locator('.xd-transfer-reveal').click(); await until(() => openedLocals.length === openedBefore046 + 2, 'reveal action reaches injected host opener'); check(openedLocals.at(-1).action === 'reveal' && path.resolve(openedLocals.at(-1).target) === path.resolve(path.join(custom046, '自定义单文件.txt')), 'reveal uses the same completed local target with reveal action')
  await toast046('已在文件夹中定位：'); failLocalOpen = '本机没有关联的应用（046 注入仿真）'; await customRow046.locator('.xd-transfer-open').click(); const localError046 = queuePage046.locator('.xd-transfer-action-error'); await localError046.waitFor({ state: 'visible' }); await until(async () => (await localError046.innerText()).includes('本机没有关联的应用'), 'missing application error shown inline')
  const openErrorText046 = await localError046.innerText(); check(openErrorText046.includes('无法用关联程序打开') && openErrorText046.includes(custom046) && openErrorText046.includes('在文件夹中显示') && openedLocals.length === openedBefore046 + 2 && await customRow046.locator('.xd-transfer-reveal').isEnabled(), 'opener failure is explicit, names the local location and keeps reveal enabled as fallback')
  failLocalOpen = ''; await customRow046.locator('.xd-transfer-reveal').click(); await until(() => openedLocals.length === openedBefore046 + 3, 'reveal still works after open failure'); await until(async () => await localError046.count() === 0, 'successful reveal clears stale inline opener error')
  check(openedLocals.at(-1).action === 'reveal' && path.resolve(openedLocals.at(-1).target) === path.resolve(path.join(custom046, '自定义单文件.txt')), 'reveal fallback succeeds on the original completed item after open failure')

  // Ask every time: the standard download button must open the real directory picker before any preview, queue or creation.
  await openTransferOptions046(); await transferDirectory046.fill(folder046); await ask046.setChecked(true); await saveTransferOptions046('restore folder target and enable ask on every download'); await page.locator('#sd-tool-tab-files').click(); await pane.waitFor({ state: 'visible' })
  const askPrefs046 = await getJson('/transfers/preferences'); check(askPrefs046.preferences.askDownloadLocation === true && askPrefs046.preferences.directory === folder046, 'ask-on-each-download is persisted live with the previously saved custom directory')
  const beforeAsk046 = (await list046()).map(item => item.id); const askLocalFile046 = path.join(askTarget046, '另存取消.txt')
  check(!existsSync(askLocalFile046) && await pane.isVisible(), 'ask test starts with no local target file and the files tool visible')
  await row('另存取消.txt').click(); await pane.locator('.xd-files-download').click(); await picker046Ui.waitFor({ state: 'visible' })
  const pickerInputAsk046 = picker046Ui.locator('.xd-directory-input'); await until(async () => (await pickerInputAsk046.inputValue()) === folder046 && await picker046Ui.locator('.xd-directory-confirm').isEnabled(), 'ask-every-time standard download shows picker initialized to configured directory')
  await sleep(180); check(!existsSync(askLocalFile046) && !existsSync(path.join(folder046, '另存取消.txt')) && JSON.stringify((await list046()).map(item => item.id)) === JSON.stringify(beforeAsk046), 'ask picker confirmation boundary: no queue task or local file exists in either destination before choosing')
  await pickerInputAsk046.fill(askTarget046); await picker046Ui.locator('.xd-directory-go').click(); await until(async () => (await picker046Ui.locator('.xd-directory-current').innerText()).includes(askTarget046) && await picker046Ui.locator('.xd-directory-confirm').isEnabled(), 'ask picker browses and selects the independent existing target')
  await picker046Ui.locator('.xd-directory-confirm').click(); await toast046('已加入下载队列：1 项'); await picker046Ui.waitFor({ state: 'detached' })
  const askTask046 = await done046(beforeAsk046, '另存取消.txt', 'per-download chosen target completes'); await until(async () => existsSync(askLocalFile046) && await readFile(askLocalFile046, 'utf8') === small046['另存取消.txt'], 'ask download lands with exact bytes in the target selected for this invocation')
  check(askTask046.destinationDir === askTarget046 && !existsSync(path.join(folder046, '另存取消.txt')) && !existsSync(path.join(custom046, '另存取消.txt')), 'ask decision overrides configured directory for this task only and does not leak into other destinations')
  await openTransferOptions046(); await ask046.setChecked(false); await saveTransferOptions046('restore ask=false after per-invocation destination test')
  const restoredPrefs046 = await getJson('/transfers/preferences'); check(restoredPrefs046.preferences.askDownloadLocation === false && restoredPrefs046.preferences.directory === folder046, 'ask preference restored without changing configured directory or completing any additional download')

  // FILE-18 disconnect/reconnect: real read failure keeps an explicit failed state; retry is blocked offline and uses the current replacement connection after same-tab reconnect.
  const retryName046 = '断线重试.txt'; const retryRemote046 = DOWN046 + '/' + retryName046; const retryLocal046 = path.join(folder046, retryName046)
  fixture.fail('read', retryRemote046, STATUS_CODE.PERMISSION_DENIED)
  const beforeRetryFail046 = (await list046()).map(item => item.id); const auditBeforeRetryFail046 = transferAudit.length
  await row(retryName046).click(); await pane.locator('.xd-files-download').click(); await toast046('已加入下载队列：1 项')
  const failedRetry046 = await waitFresh046(beforeRetryFail046, item => item.name === retryName046 && item.direction === 'download' && ['done', 'failed', 'cancelled'].includes(item.state), 'denied remote read settles as explicit failure')
  check(failedRetry046.state === 'failed' && failedRetry046.error && failedRetry046.error.code === 'SFTP_PERMISSION_DENIED' && !existsSync(retryLocal046) && (await readdir(folder046)).every(name => !name.startsWith('.shelldock-')), 'denied source read reports the mapped failure, publishes no local file or hidden leftover, and leaves unrelated destination files intact')
  await page.locator('#sd-tool-tab-transfers').click(); await queuePage046.waitFor({ state: 'visible' }); const failedRow046 = queueRow046(failedRetry046.id); await until(async () => await failedRow046.count() === 1 && await failedRow046.getAttribute('data-transfer-status') === 'failed', 'failed task appears in global transfer queue')
  check(await failedRow046.locator('.xd-transfer-retry').isEnabled() && await failedRow046.getAttribute('data-connected') === 'true', 'while owner connection is live a failed task exposes an enabled retry action')
  // An unrelated completed download owned by the other still-live SSH session must retain its own connected state.
  const secondLive046 = (await getJson('/sessions')).sessions.find(item => item.title === SECOND_HOST); assert.ok(secondLive046, 'other live session is available for transfer ownership isolation')
  const secondDest046 = path.join(localBase046, '其他会话 目标'); const beforeSecond046 = (await list046()).map(item => item.id)
  const secondPreview046 = await post('/transfers/conflicts', { sessionId: secondLive046.sessionId, direction: 'download', remotePath: HOME + '/notes.txt', destinationDir: secondDest046 }); check(Array.isArray(secondPreview046.conflicts) && secondPreview046.conflicts.length === 0 && !existsSync(secondDest046), 'other owner read-only preview reports no conflicts and creates no local target')
  const secondDownload046 = await post('/transfers/download', { sessionId: secondLive046.sessionId, remotePath: HOME + '/notes.txt', destinationDir: secondDest046, requiresPolicy: false })
  const secondTask046 = await done046(beforeSecond046, 'notes.txt', 'independent download owned by the second live session')
  const secondRow046 = queueRow046(secondTask046.id); await until(async () => await secondRow046.count() === 1 && await secondRow046.getAttribute('data-connected') === 'true', 'unrelated owner completed row shows its own live connection')
  check(secondTask046.id === secondDownload046.transfer.id && secondTask046.sessionId === secondLive046.sessionId && secondTask046.sessionId !== firstLive.sessionId && await readFile(path.join(secondDest046, 'notes.txt'), 'utf8') === 'shelldock stage04 fixture\n', 'second owner task completes real payload under its own session and destination')
  const ownerKey046 = await selectedTab.getAttribute('data-tab-key'); const oldSessionId046 = firstLive.sessionId
  await post('/hosts/disconnect', { sessionId: oldSessionId046 })
  await until(async () => await selectedTab.getAttribute('data-tab-status') === 'disconnected', 'original first tab disconnected while remaining on transfers page')
  await until(async () => await failedRow046.getAttribute('data-connected') === 'false' && await failedRow046.locator('.xd-transfer-retry').isDisabled(), 'disconnected failed row disables retry in real UI')
  const offlineRetryText046 = await failedRow046.locator('.xd-retry-blocked').innerText(); const offlineFailedText046 = await failedRow046.locator('.xd-transfer-state').innerText()
  check(offlineRetryText046.includes('所属连接已断开') && offlineFailedText046.includes('所属连接已断开') && await failedRow046.locator('.xd-transfer-retry').getAttribute('title') === offlineRetryText046, 'offline failed row and disabled retry explain that the owning connection is disconnected')
  const cancelledRowOffline046 = queueRow046(activeVictim046.id); await until(async () => await cancelledRowOffline046.count() === 1 && await cancelledRowOffline046.getAttribute('data-connected') === 'false' && await cancelledRowOffline046.locator('.xd-transfer-retry').isDisabled(), 'previous active-cancelled task also reflects offline state')
  check((await cancelledRowOffline046.locator('.xd-retry-blocked').innerText()).includes('所属连接已断开') && await queueRow046(doneQueue046[0].id).getAttribute('data-connected') === 'false' && await secondRow046.getAttribute('data-connected') === 'true' && await secondRow046.getAttribute('data-transfer-session') === secondLive046.sessionId, 'cancel row explains its owning connection is offline, another row of the same owner reflects that outage, and the unrelated second session completed task remains connected')
  const offlineAuditStart046 = transferAudit.length; await failedRow046.locator('.xd-transfer-retry').click({ force: true }).catch(() => {}); await sleep(150)
  const stillOffline046 = (await list046()).find(item => item.id === failedRetry046.id); check(stillOffline046.state === 'failed' && stillOffline046.error.code === 'SFTP_PERMISSION_DENIED' && stillOffline046.connected === false && stillOffline046.transferred === failedRetry046.transferred && transferAudit.slice(offlineAuditStart046).every(item => item.route !== '/transfers/retry'), 'disabled offline retry does not submit a retry request or change the failed task')

  // Reconnect the same original session tab through its real context menu and saved credential, not a new tab.
  const firstTab046 = sessionTabs.filter({ hasText: HOST_NAME }); await firstTab046.locator('.sd-tab-label').click({ button: 'right' })
  const reconnectMenu046 = page.locator('.sd-tab-menu[data-tab-menu="' + ownerKey046 + '"]'); await reconnectMenu046.waitFor({ state: 'visible' })
  await reconnectMenu046.locator('button[data-menu-action="reconnect"]').click()
  await until(async () => await firstTab046.getAttribute('data-tab-key') === ownerKey046 && await firstTab046.getAttribute('data-tab-status') === 'connected', 'same original tab reconnects through saved credential', 1200, 120)
  let newSession046 = null; await until(async () => { newSession046 = (await getJson('/sessions')).sessions.find(item => item.title === HOST_NAME); return Boolean(newSession046) && newSession046.sessionId !== oldSessionId046 }, 'server owns a fresh session id under reconnected original tab')
  check(await firstTab046.getAttribute('data-tab-key') === ownerKey046 && newSession046.sessionId !== oldSessionId046, 'reconnection replaced only the server session behind the same original tab owner key')
  await until(async () => await failedRow046.getAttribute('data-connected') === 'true' && await failedRow046.locator('.xd-transfer-retry').isEnabled(), 'queue observes fresh connection and enables retry for the old failed record')
  await until(async () => await cancelledRowOffline046.getAttribute('data-connected') === 'true' && await cancelledRowOffline046.locator('.xd-transfer-retry').isEnabled(), 'old cancelled record is also retryable against the fresh owner connection')
  fixture.clearFailures(); const auditBeforeOnlineRetry046 = transferAudit.length
  await failedRow046.locator('.xd-transfer-retry').click()
  let retriedDone046 = null; await until(async () => { retriedDone046 = (await list046()).find(item => item.id === failedRetry046.id); return retriedDone046 && retriedDone046.state === 'done' }, 'same failed record retries to done over current connection', 500, 80)
  await until(async () => existsSync(retryLocal046) && await readFile(retryLocal046, 'utf8') === small046[retryName046], 'retried download publishes full 70000-byte payload at original configured directory')
  check(retriedDone046.id === failedRetry046.id && retriedDone046.sessionId === newSession046.sessionId && retriedDone046.sessionId !== oldSessionId046 && retriedDone046.destinationDir === folder046 && retriedDone046.transferred === Buffer.byteLength(small046[retryName046]) && retriedDone046.failedCount === 0, 'retry keeps task identity, rebinds it to the current session, keeps the original session destination and completes exact bytes')
  const onlineRetryPosts046 = transferAudit.slice(auditBeforeOnlineRetry046).filter(item => item.method === 'POST' && item.route === '/transfers/retry'); check(onlineRetryPosts046.length === 1 && JSON.parse(onlineRetryPosts046[0].body).id === failedRetry046.id && !('conflictPolicy' in JSON.parse(onlineRetryPosts046[0].body)), 'retry click posts one id-only fresh preview request, without reusing a stale policy')
  const finalFolder046Names = (await readdir(folder046)).sort(); check(JSON.stringify(finalFolder046Names) === JSON.stringify(['已有 无关文件.txt', '下载树 甲', '断线重试.txt'].sort()), 'retry leaves existing unrelated and previously downloaded items intact, adding only the retried file; observed=' + JSON.stringify(finalFolder046Names))
  await page.locator('.sd-tab[data-tool=files]').click(); await pane.waitFor({ state: 'visible' }); await go(DOWN046); await expectPath(DOWN046, 'fresh reconnected session reopens the SFTP file browser for final baseline')
  const currentSession046 = newSession046.sessionId; await post('/hosts/disconnect', { sessionId: currentSession046 })
  await until(async () => await selectedTab.getAttribute("data-tab-status") === "disconnected", "SSE marks reconnected first tab disconnected")
  const unavailable = page.locator("#sd-tool-pane .xd-files-unavailable")
  await unavailable.waitFor({ state: "visible" })
  check((await unavailable.innerText()).includes("SSH 连接已断开") && (await pane.locator("table").count()) === 0 && (await pane.locator(".xd-tree-row").count()) === 0, "disconnected session hides cached SFTP rows and tree instead of presenting stale results")
  await sessionTabs.filter({ hasText: SECOND_HOST }).locator(".sd-tab-label").click()
  await until(async () => (await selectedTab.innerText()).includes(SECOND_HOST), "select unaffected second session")
  await expectPath(VERSION, "other session survives first disconnect")
  await until(async () => (await rows()).includes("文档归档"), "other session rows remain live")
  check(true, "disconnecting one session does not invalidate the other session directory")
  // ===== Stage 04.7 EXT-01 (AC1–AC6): external editor open, save detection, automatic write-back =====
  // Real page → HTTP → loopback SFTP → host-private temp copy → a real detached Node script acting as
  // the "external editor" writes that copy → the service detects the stable save and writes it back
  // through the 64 KiB kernel. No real Notepad window is edited by a human here.
  const EXT_DIR = HOME + "/外部编辑 验收"
  const EXT_NOTE = EXT_DIR + "/说明文档.txt"
  const EXT_FOLDER = EXT_DIR + "/子文件夹"
  const EXT_LINK = EXT_DIR + "/链接.txt"
  const EXT_BIN = EXT_DIR + "/二进制.dat"
  const EXT_BIG = EXT_DIR + "/超大文本.txt"
  const EXT_ORIGINAL = Buffer.from("EXT 原始第一版\n")
  fixture.dirs.add(EXT_DIR); fixture.dirs.add(EXT_FOLDER)
  fixture.files.set(EXT_NOTE, Buffer.from(EXT_ORIGINAL))
  fixture.files.set(EXT_BIN, Buffer.from([0x41, 0x00, 0x42]))
  fixture.files.set(EXT_BIG, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))
  fixture.symlinks.set(EXT_LINK, "说明文档.txt")
  editorHelperRoot047 = await mkdtemp(path.join(tmpdir(), "shelldock-browser-editor047-"))
  const extHelper047 = path.join(editorHelperRoot047, "script-editor.cjs")
  await writeFile(extHelper047, ['const fs = require("node:fs")', 'const file = process.argv[2]', 'fs.appendFileSync(file, "外部编辑器脚本保存行 EXT。\\n", "utf8")'].join("\n"))
  const extToast047 = async fragment => { let texts = []; for (let i = 0; i < 200; i++) { texts = await page.locator('.sd-toast').allInnerTexts(); if (texts.some(text => text.includes(fragment))) return texts.join(' / '); await sleep(80) } throw new Error('Timed out: toast includes ' + fragment + '; actual=' + JSON.stringify(texts)) }
  const extLiveSession047 = async () => (await getJson('/sessions')).sessions.find(item => item.title === SECOND_HOST)
  const extList047 = async () => (await getJson('/editor/list?sessionId=' + encodeURIComponent((await extLiveSession047()).sessionId))).sessions
  const extMenu047 = page.locator('.xd-context-menu[role=menu]')
  const extMenuItem047 = extMenu047.locator('[data-menu-item="external-edit"]')
  const openExtMenu047 = async name => { await row(name).click({ button: 'right' }); await extMenu047.waitFor({ state: 'visible' }); return extMenuItem047 }
  const closeExtMenu047 = async () => { await page.keyboard.press('Escape'); await until(async () => await extMenu047.count() === 0, 'external editor context menu closed') }

  // AC6: the two new editor settings are in the real Options Center transfer group and save.
  if (await settingsDialog.count() === 0) { await page.getByRole('button', { name: '选项中心', exact: true }).click(); await settingsDialog.waitFor({ state: 'visible' }) }
  await settingsDialog.locator('#sd-tab-transfer').click()
  const extProgram047 = settingsDialog.locator('[id="sd-control-editor.program"]'); const extArgs047 = settingsDialog.locator('[id="sd-control-editor.arguments"]')
  await extProgram047.waitFor({ state: 'visible' })
  const extSettingsText047 = await settingsDialog.locator('#sd-settings-pane').innerText()
  check((await extProgram047.inputValue()) === '' && (await extArgs047.inputValue()) === '{file}', 'editor.program defaults to empty (system default) and editor.arguments to {file} in the real settings form')
  check(extSettingsText047.includes('editor.program') && extSettingsText047.includes('editor.arguments') && extSettingsText047.includes('下次打开文件生效'), 'both editor keys appear in the transfer group with their effective time')
  await extProgram047.fill(process.execPath); await extArgs047.fill('"' + extHelper047 + '" {file}')
  await settingsDialog.getByRole('button', { name: '应用并保存' }).click()
  await until(async () => (await settingsDialog.locator('.sd-modal-message').innerText()).includes('已保存并提交'), 'save external editor program and argument template')
  const extSaved047 = (await getJson('/bootstrap')).settings.values
  check(extSaved047['editor.program'] === process.execPath && extSaved047['editor.arguments'] === '"' + extHelper047 + '" {file}', 'saved editor.program/editor.arguments persist and are what the next open reads')
  await settingsDialog.getByRole('button', { name: '关闭选项中心' }).click(); await until(async () => await settingsDialog.count() === 0, 'options closed after editor settings')

  await go(EXT_DIR); await expectPath(EXT_DIR, '04.7 external editor fixture directory loaded')
  await until(async () => (await rows()).includes('说明文档.txt') && (await rows()).includes('子文件夹') && (await rows()).includes('链接.txt'), '04.7 fixture rows are listed')

  // AC1: folder, symlink and multi-select refuse at the entry and say why; nothing is created or launched.
  const folderEntry047 = await openExtMenu047('子文件夹')
  check(await folderEntry047.isDisabled() && ((await folderEntry047.getAttribute('aria-label')) || '').includes('文件夹不能用外部编辑器打开'), 'a folder entry is refused in the menu with its reason')
  await closeExtMenu047()
  const linkEntry047 = await openExtMenu047('链接.txt')
  check(await linkEntry047.isDisabled() && ((await linkEntry047.getAttribute('aria-label')) || '').includes('符号链接不能用外部编辑器打开'), 'a symlink entry is refused in the menu with its reason')
  const targetEntry047 = extMenu047.locator('[data-menu-item=external-edit-target]')
  check(await targetEntry047.isEnabled() && (await targetEntry047.innerText()).includes('编辑链接目标：说明文档.txt'), 'a separate opt-in entry identifies the exact link target')
  await closeExtMenu047()
  await row('说明文档.txt').click(); await row('二进制.dat').click({ modifiers: ['Control'] })
  await row('二进制.dat').click({ button: 'right' }); await extMenu047.waitFor({ state: 'visible' })
  check(await extMenuItem047.isDisabled() && ((await extMenuItem047.getAttribute('aria-label')) || '').includes('一次只能用外部编辑器打开一个文件'), 'multi-select refuses the entry with its reason')
  await closeExtMenu047()

  // AC1: server-side gates refuse binary and oversized files with named reasons and create no copy/session.
  await row('二进制.dat').click()
  const binaryEntry047 = await openExtMenu047('二进制.dat')
  check(await binaryEntry047.isEnabled(), 'a single remote regular file enables the external editor entry')
  await binaryEntry047.click()
  const binaryToast047 = await extToast047('打开失败')
  check(binaryToast047.includes('打开失败') && binaryToast047.includes('NUL') && !binaryToast047.includes('未创建临时副本'), 'a binary open failure reports the server reason without claiming no copy was created: ' + binaryToast047.slice(0, 160))
  await row('超大文本.txt').click()
  const bigEntry047 = await openExtMenu047('超大文本.txt')
  await bigEntry047.click()
  const bigToast047 = await extToast047('超过外部编辑上限')
  check(bigToast047.includes('打开失败') && bigToast047.includes('2097152') && !bigToast047.includes('未创建临时副本') && (await extList047()).length === 0, 'an oversized open failure names the 2 MiB cap, leaves no session and never promises no copy exists')
  check(fixture.files.get(EXT_NOTE).equals(EXT_ORIGINAL), 'refused targets never touched any remote file')

  // AC1/AC2/AC6: open the one real file; the configured argv program writes the copy; the save is written back.
  fixture.clearFailures()
  await row('说明文档.txt').click()
  const noteEntry047 = await openExtMenu047('说明文档.txt')
  check(((await noteEntry047.getAttribute('title')) || '').includes('运行 ShellDock 的宿主电脑') && ((await noteEntry047.getAttribute('title')) || '').includes('不是浏览器设备') && ((await noteEntry047.getAttribute('title')) || '').includes('本地副本保留'), 'LINK-01 scope: the external editor menu entry states the host-computer scope, monitoring-only launch and dirty-copy retention')
  await noteEntry047.click()
  const openedText047 = await extToast047('已用外部编辑器打开')
  const extPanel047 = pane.locator('.xd-editor-panel')
  await extPanel047.waitFor({ state: 'visible' })
  check(openedText047.includes('启动成功只表示已交付副本并开始监看') && openedText047.includes('不保证保存一定回传成功') && openedText047.includes('宿主电脑'), 'LINK-01 scope: the open confirmation distinguishes host execution from confirmed write-back')
  check((await extPanel047.locator('[data-editor-scope-note]').innerText()).includes('不是浏览器所在设备') && (await extPanel047.locator('[data-editor-scope-note]').innerText()).includes('冲突或失败时') && (await extPanel047.locator('[data-editor-scope-note]').innerText()).includes('保留本地副本'), 'LINK-01 scope: the active session panel keeps host scope, failure states and copy retention visible')
  const extSession047 = extPanel047.locator('.xd-editor-session').first()
  const sessionId047 = await extSession047.getAttribute('data-editor-session')
  check(typeof sessionId047 === 'string' && sessionId047.startsWith('editor-'), 'an external editor session appears in the page after open: ' + sessionId047)
  const synced047 = async id => (await extList047()).some(item => item.id === id && item.syncState === 'uploaded' && item.lastUpload?.verified)
  const history047 = page.locator('#sd-tool-pane .xd-transfers .xd-editor-history')
  const historyCard047 = id => history047.locator('.xd-editor-session[data-editor-session="' + id + '"]')
  const showHistory047 = async id => {
    await page.locator('#sd-tool-tab-transfers').click()
    const card = historyCard047(id); await card.waitFor({ state: 'visible' }); return card
  }
  const backToFiles047 = async () => {
    await page.locator('#sd-tool-tab-files').click(); await pane.waitFor({ state: 'visible' })
    await expectPath(EXT_DIR, 'the editor directory is preserved when switching tools')
  }
  await until(() => synced047(sessionId047), 'the detached script editor save is verified', 600, 100)
  const extExpected047 = Buffer.from('EXT 原始第一版\n外部编辑器脚本保存行 EXT。\n')
  check(fixture.files.get(EXT_NOTE).equals(extExpected047), 'the loopback remote file holds the editor-saved copy byte for byte after write-back')
  const extMark047 = pane.locator('tr[data-file-name="说明文档.txt"] .xd-editor-mark')
  const extInfo047 = (await extList047()).find(item => item.id === sessionId047)
  editorTempDirs047.push(extInfo047.directory)
  check(extInfo047.editor.command === process.execPath && extInfo047.editor.arguments === 2 && extInfo047.baseline.size === extExpected047.length && extInfo047.baseline.sha256 === extInfo047.local.sha256 && Boolean(extInfo047.uploadedAt), 'the service launched the configured program with the saved argv, recorded the upload time and updated the baseline')
  const extRow047 = row('说明文档.txt')
  const expectedMtime047 = new Date(extInfo047.baseline.mtime * 1000).toISOString()
  await until(async () => (await extRow047.locator('.xd-file-mtime').getAttribute('title')) === expectedMtime047 &&
    (await extRow047.locator('.xd-file-size').innerText()) === extExpected047.length + ' B',
    'confirmed editor save updates the file row time and size without a manual refresh', 100, 100)
  const highlighted047 = extRow047.locator('.xd-file-mtime.xd-mtime-updated')
  await highlighted047.waitFor({ state: 'visible' })
  check(!(await extMark047.count()) && !(await extPanel047.count()), 'only the time is highlighted, without success badge or session card')
  await pane.locator('button.xd-files-refresh').click(); await expectPath(EXT_DIR, 'manual refresh completes')
  await until(async () => (await extRow047.locator('.xd-file-mtime').getAttribute('title')) === expectedMtime047 && !(await highlighted047.count()), 'refresh clears the time highlight but keeps the new timestamp')

  // AC5: switching tool pages and returning never ends the session or the external editor.
  const transferSession047 = await showHistory047(sessionId047)
  check((await transferSession047.locator('.xd-editor-state').innerText()).includes('已同步') && (await transferSession047.innerText()).includes(EXT_NOTE), 'Transfers keeps the session receipt and remote path')
  const extAcrossTools047 = (await extList047()).find(item => item.id === sessionId047)
  check(extAcrossTools047 && extAcrossTools047.state === 'uploaded' && extAcrossTools047.cleanup === null, 'leaving the files tool page keeps the host session alive and unfinished')
  await backToFiles047()
  const extSessionAfterRemount047 = pane.locator('.xd-editor-session[data-editor-session="' + sessionId047 + '"]')
  await extRow047.waitFor({ state: 'visible' })
  check(!(await extSessionAfterRemount047.count()) && !(await extMark047.count()) && !(await highlighted047.count()), 'returning to Files does not replay success')

  // AC3: a remote change during editing becomes a visible conflict with explicit, confirmed decisions.
  const extLocalCopy047 = extInfo047.localPath
  fixture.files.set(EXT_NOTE, Buffer.from('其他通道在远端改的内容\n'))
  await writeFile(extLocalCopy047, '本地冲突前保存的版本\n', 'utf8')
  await until(async () => (await extSessionAfterRemount047.getAttribute('data-editor-state')) === 'conflict', 'a remote change during editing becomes a conflict', 200, 100)
  const conflictText047 = await extSessionAfterRemount047.innerText()
  check(conflictText047.includes('冲突') && conflictText047.includes('未回传') && fixture.files.get(EXT_NOTE).equals(Buffer.from('其他通道在远端改的内容\n')), 'the conflict is shown with a named reason and never overwrites the remote on its own')
  check((await readFile(extLocalCopy047, 'utf8')) === '本地冲突前保存的版本\n' && (await pane.locator('tr[data-file-name="说明文档.txt"] .xd-editor-mark').getAttribute('data-editor-state')) === 'conflict', 'the conflict keeps the local copy and marks the file row as conflicted')
  const extReview047 = extSessionAfterRemount047.locator('[data-editor-action=review]')
  const extChoices047 = page.locator('.xd-editor-review-dialog[role=dialog]')
  const extOverwrite047 = extChoices047.locator('[data-editor-action=overwrite]')
  const extReload047 = extChoices047.locator('[data-editor-action=reload]')
  const extSaveAs047 = extChoices047.locator('[data-editor-action=saveAs]')
  const extConfirm047 = page.locator('.xd-editor-confirm-dialog[role=alertdialog]')
  const extReveal047 = extSessionAfterRemount047.locator('[data-editor-action=revealBackup]')
  const verifyBackup047 = async (expected, inHistory = false) => {
    const reveal = inHistory ? (await showHistory047(sessionId047)).locator('[data-editor-action=revealBackup]') : extReveal047
    const before = openedLocals.length
    await reveal.click()
    await until(async () => openedLocals.length > before && await reveal.isEnabled(), 'the session can locate its backup')
    if (inHistory) await backToFiles047()
    const { target, action } = openedLocals.at(-1)
    check(action === 'reveal' && (await readFile(target, 'utf8')) === expected, 'the located backup contains the exact pre-resolution bytes')
  }
  check(await extReview047.isEnabled() && await extSessionAfterRemount047.locator('[data-editor-action=end]').isEnabled(), 'the conflict offers review and end, not direct edits')
  await extReview047.focus(); await page.keyboard.press('Enter')
  await extChoices047.waitFor({ state: 'visible' })
  await until(async () => extChoices047.locator('.xd-editor-confirm-cancel').evaluate(el => document.activeElement === el), 'the review starts with cancel focused')
  check(await extOverwrite047.isEnabled() && await extReload047.isEnabled() && await extSaveAs047.isEnabled(), 'review offers overwrite, reload or a local conflict copy')
  const reviewViewport = page.viewportSize()
  await page.setViewportSize({ width: 1024, height: 720 })
  await until(async () => extChoices047.evaluate(dialog => {
    const buttons = [...dialog.querySelectorAll("footer button")]
    return buttons.length === 4 && buttons.every(button => {
      const rect = button.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
        button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    })
  }), 'all four conflict actions are visible and hit-testable in the compact workbench')
  await page.setViewportSize(reviewViewport)
  check((await extChoices047.locator('[data-side=local]').innerText()).includes('本地冲突前保存的版本') && (await extChoices047.locator('[data-side=remote]').innerText()).includes('其他通道在远端改的内容'), 'read-only review separates saved local and remote lines')
  await extChoices047.locator('.sd-iconbtn').click()
  await extReview047.click(); await extChoices047.locator('.xd-editor-confirm-cancel').click()
  await extReview047.click(); await extOverwrite047.click()
  await extConfirm047.waitFor({ state: 'visible' })
  const confirmText047 = await extConfirm047.innerText()
  check(confirmText047.includes('确认覆盖远端文件') && confirmText047.includes('先备份当前远端文件'), 'the keyboard-reachable confirmation explains that the changed remote content is backed up first')
  const focusedDialogControl047 = () => page.evaluate(() => {
    const active = document.activeElement
    return active ? active.className.split(/\s+/).filter(Boolean).filter(name => name.startsWith('xd-editor-confirm-') || name === 'sd-iconbtn') : []
  })
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-cancel'), 'overwrite confirmation defaults focus to the cancel button')
  check(true, 'the overwrite confirmation starts with focus on its default cancel action')
  await page.keyboard.press('Tab')
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-ok'), 'Tab moves from cancel to confirm inside the dialog')
  check(true, 'Tab moves the dialog focus from cancel to confirm')
  await page.keyboard.press('Tab')
  await until(async () => (await focusedDialogControl047()).includes('sd-iconbtn'), 'Tab moves from confirm to the dialog close button without leaving the modal')
  await page.keyboard.press('Tab')
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-cancel'), 'Tab continues from close to the default cancel control inside the modal')
  await page.keyboard.press('Shift+Tab')
  await until(async () => (await focusedDialogControl047()).includes('sd-iconbtn'), 'Shift+Tab moves backwards from cancel to close inside the modal')
  await page.keyboard.press('Shift+Tab')
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-ok'), 'Shift+Tab wraps backwards from the first modal control to confirm')
  await page.keyboard.press('Shift+Tab')
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-cancel'), 'Shift+Tab moves backwards from confirm to cancel inside the modal')
  check(true, 'Tab and Shift+Tab loop through all three modal controls in both directions without escaping the dialog')
  await page.keyboard.press('Escape'); await until(async () => await extConfirm047.count() === 0, 'Esc closes the overwrite confirmation')
  await until(async () => await extReview047.evaluate(el => document.activeElement === el), 'Esc returns focus to the review trigger')
  check((await readFile(extLocalCopy047, 'utf8')) === '本地冲突前保存的版本\n' && fixture.files.get(EXT_NOTE).equals(Buffer.from('其他通道在远端改的内容\n')) && !(await extReveal047.count()), 'closing, cancelling and escaping leave both files unchanged and create no backup')
  await extReview047.click(); await extSaveAs047.click()
  await verifyBackup047('本地冲突前保存的版本\n')
  const afterSaveAs047 = (await extList047()).find(item => item.id === sessionId047)
  check(afterSaveAs047.state === 'conflict' && afterSaveAs047.baseline.sha256 === extInfo047.baseline.sha256 && !afterSaveAs047.conflict.diff && fixture.files.get(EXT_NOTE).equals(Buffer.from('其他通道在远端改的内容\n')), 'saveAs leaves remote and baseline untouched; the list carries no diff')
  await extReview047.click(); await extOverwrite047.click(); await extConfirm047.waitFor({ state: 'visible' })
  fixture.files.set(EXT_NOTE, Buffer.from('确认期间又更新的远端版本\n'))
  const staleResponse047 = page.waitForResponse(response => response.url().endsWith('/editor/action') && response.request().postDataJSON().action === 'overwrite')
  await extConfirm047.locator('.xd-editor-confirm-ok').click()
  check((await staleResponse047).status() === 409 && fixture.files.get(EXT_NOTE).equals(Buffer.from('确认期间又更新的远端版本\n')), 'a stale confirmation does not replace a newer remote version')
  await extReview047.click()
  check((await extChoices047.locator('[data-side=remote]').innerText()).includes('确认期间又更新的远端版本'), 'the next review shows the newer version')
  await extOverwrite047.click(); await extConfirm047.locator('.xd-editor-confirm-ok').click()
  await until(() => synced047(sessionId047), 'a confirmed overwrite writes the local copy back', 200, 100)
  check(fixture.files.get(EXT_NOTE).equals(Buffer.from('本地冲突前保存的版本\n')), 'the confirmed overwrite replaces the changed remote file with the local copy')
  await highlighted047.waitFor({ state: 'visible' })
  await verifyBackup047('确认期间又更新的远端版本\n', true)
  check(!(await highlighted047.count()), 'switching tools clears a fresh highlight without refreshing the directory')

  // AC3 reload: back up the saved local edit and rewrite the managed copy after confirmation.
  fixture.files.set(EXT_NOTE, Buffer.from('远端再次被改动\n'))
  await writeFile(extLocalCopy047, '本地第二次未回传修改\n', 'utf8')
  await until(async () => (await extSessionAfterRemount047.getAttribute('data-editor-state')) === 'conflict', 'the next remote change becomes a conflict again', 200, 100)
  await extReview047.click(); await extReload047.click(); await extConfirm047.waitFor({ state: 'visible' })
  const reloadNotice047 = await extConfirm047.innerText()
  check(reloadNotice047.includes('备份本地已保存的修改') && reloadNotice047.includes('外部编辑器中重新加载'), 'reload backs up only saved edits and asks the user to refresh their editor')
  await extConfirm047.locator('.xd-editor-confirm-ok').click()
  await until(async () => (await extSessionAfterRemount047.getAttribute('data-editor-state')) === 'editing', 'a confirmed reload returns to waiting for saves', 200, 100)
  check((await readFile(extLocalCopy047, 'utf8')) === '远端再次被改动\n' && fixture.files.get(EXT_NOTE).equals(Buffer.from('远端再次被改动\n')), 'reload rewrites the local copy from the remote and leaves the remote untouched')
  await verifyBackup047('本地第二次未回传修改\n')

  // AC4: a remote permission failure is a named failure; the copy and remote survive; retry re-checks and succeeds.
  fixture.failWhere('open', target => target.includes('/.shelldock-'), STATUS_CODE.PERMISSION_DENIED)
  await writeFile(extLocalCopy047, '本地第三版：将被拒绝\n', 'utf8')
  await until(async () => (await extSessionAfterRemount047.getAttribute('data-editor-state')) === 'error', 'a denied remote write becomes a failed state', 250, 100)
  const extFailedText047 = await extSessionAfterRemount047.innerText()
  check(extFailedText047.includes('失败') && extFailedText047.includes('回传失败（远端权限不足）') && extFailedText047.includes('本地副本保留'), 'the failure names its reason and says the local copy is kept: ' + extFailedText047.replace(/\s+/g, ' ').slice(0, 240))
  check(fixture.files.get(EXT_NOTE).equals(Buffer.from('远端再次被改动\n')) && (await readFile(extLocalCopy047, 'utf8')) === '本地第三版：将被拒绝\n', 'a failed write-back leaves the remote bytes and the local copy untouched')
  const extRemoteNames047 = [...fixture.files.keys()].filter(name => name.startsWith(EXT_DIR + '/')).map(name => path.posix.basename(name)).sort()
  check(JSON.stringify(extRemoteNames047) === JSON.stringify(['二进制.dat', '说明文档.txt', '超大文本.txt']), 'no hidden remote part file is left behind after the failed write-back: ' + extRemoteNames047.join(','))
  const extRetry047 = extSessionAfterRemount047.locator('.xd-editor-action[data-editor-action="retry"]')
  check(await extRetry047.isEnabled(), 'a failure offers retry while the owning connection is alive')
  fixture.clearFailures()
  await extRetry047.click()
  await until(() => synced047(sessionId047), 'retry re-reads the live baseline and writes back', 200, 100)
  check(fixture.files.get(EXT_NOTE).equals(Buffer.from('本地第三版：将被拒绝\n')), 'the retried write-back publishes the newest local copy at the original remote path')
  const extBaseline047 = (await extList047()).find(item => item.id === sessionId047).baseline.sha256

  // AC4: after the owning connection drops, the failure stays readable with retry disabled and a reason;
  // reconnecting the same tab rebinds the session by its owner key and retry succeeds.
  fixture.failWhere('open', target => target.includes('/.shelldock-'), STATUS_CODE.PERMISSION_DENIED)
  await writeFile(extLocalCopy047, '断线前的失败版本\n', 'utf8')
  await until(async () => (await extSessionAfterRemount047.getAttribute('data-editor-state')) === 'error', 'a failure before the disconnect', 250, 100)
  const extTabKey047 = await selectedTab.getAttribute('data-tab-key'); const extOfflineSessionId047 = (await extLiveSession047()).sessionId
  await post('/hosts/disconnect', { sessionId: extOfflineSessionId047 })
  await until(async () => await page.locator('#sd-tool-pane .xd-files-unavailable').count() === 1, 'files page shows the disconnected notice')
  const extOfflineSession047 = page.locator('#sd-tool-pane .xd-editor-session[data-editor-session="' + sessionId047 + '"]')
  await extOfflineSession047.waitFor({ state: 'visible' })
  check((await extOfflineSession047.getAttribute('data-editor-state')) === 'error' && await extOfflineSession047.locator('.xd-editor-action[data-editor-action="retry"]').isDisabled() && (await extOfflineSession047.innerText()).includes('所属连接已断开'), 'a disconnected owner keeps the failed session readable, disables retry and explains why')
  check((await extOfflineSession047.locator('.xd-editor-blocked').innerText()).includes('请先重新连接同一已保存连接'), 'the blocked retry names the recovery step')
  fixture.clearFailures()
  await selectedTab.locator('.sd-tab-label').click({ button: 'right' })
  const extReconnectMenu047 = page.locator('.sd-tab-menu[data-tab-menu="' + extTabKey047 + '"]'); await extReconnectMenu047.waitFor({ state: 'visible' })
  await extReconnectMenu047.locator('button[data-menu-action="reconnect"]').click()
  await until(async () => await selectedTab.getAttribute('data-tab-key') === extTabKey047 && await selectedTab.getAttribute('data-tab-status') === 'connected', 'the same tab reconnects', 1200, 120)
  await pane.waitFor({ state: 'visible' })
  const extRebound047 = pane.locator('.xd-editor-session[data-editor-session="' + sessionId047 + '"]')
  await until(async () => await extRebound047.count() === 1 && await extRebound047.locator('.xd-editor-action[data-editor-action="retry"]').isEnabled(), 'the reconnected owner rebinds the old session and enables retry', 600, 120)
  const extReboundInfo047 = (await extList047()).find(item => item.id === sessionId047)
  check(extReboundInfo047.disconnected === false && extReboundInfo047.sessionId !== extOfflineSessionId047 && extReboundInfo047.remotePath === EXT_NOTE && extReboundInfo047.baseline.sha256 === extBaseline047, 'the rebound session keeps its remote path and baseline on the fresh connection')
  await extRebound047.locator('.xd-editor-action[data-editor-action="retry"]').click()
  await until(() => synced047(sessionId047), 'retry after reconnect writes the local copy back', 300, 100)
  check(fixture.files.get(EXT_NOTE).equals(Buffer.from('断线前的失败版本\n')), 'the rebound session retried against the original remote path')
  await go(EXT_DIR); await expectPath(EXT_DIR, 'the reconnected session browses the external editor fixture again')
  await until(async () => (await rows()).includes('说明文档.txt'), 'reconnected session lists the editor fixture rows')

  // AC5: ending the edit removes the private copy and reports it; the marker disappears; a new open starts fresh.
  const endCard047 = await showHistory047(sessionId047)
  await endCard047.locator('.xd-editor-action[data-editor-action="end"]').click()
  await until(async () => (await endCard047.getAttribute('data-editor-state')) === 'ended', 'end reports the session as ended', 200, 100)
  const extEndedText047 = await endCard047.innerText()
  await backToFiles047()
  check(extEndedText047.includes('已结束') && extEndedText047.includes('已结束编辑并清理临时副本'), 'ending the edit reports that the private copy was cleaned up')
  check(!existsSync(extInfo047.directory), 'ending the edit removed the private temp copy directory ' + extInfo047.directory)
  check((await pane.locator('tr[data-file-name="说明文档.txt"] .xd-editor-mark').count()) === 0, 'the ended session no longer marks the file row')
  await row('说明文档.txt').click(); const reopenEntry047 = await openExtMenu047('说明文档.txt'); await reopenEntry047.click()
  await extToast047('已用外部编辑器打开')
  await until(async () => { const items = pane.locator('.xd-editor-session'); return await items.count() === 1 && (await items.first().getAttribute('data-editor-session')) !== sessionId047 }, 'a new open after ending starts a fresh session', 300, 100)
  const extSecond047 = (await extList047())[0]
  editorTempDirs047.push(extSecond047.directory)
  check(extSecond047.id !== sessionId047 && extSecond047.state !== 'ended' && fixture.files.get(EXT_NOTE).equals(Buffer.from('断线前的失败版本\n')), 'reopening after an ended edit creates a new session and preserves the remote content')
  await until(() => synced047(extSecond047.id), 'the new session writes back again', 600, 100)
  const secondCard047 = await showHistory047(extSecond047.id)
  await secondCard047.locator('[data-editor-action=end]').click()
  await until(async () => (await secondCard047.getAttribute('data-editor-state')) === 'ended', 'the reopened session is ended too', 200, 100)
  await backToFiles047()
  check(!existsSync(extSecond047.directory) && (await extList047()).every(item => item.cleanup && item.cleanup.removed === true), 'every session ended with its private copy cleaned up; no editor session is left running')
  // Stage 04.7 client-only regressions: focusable aria-disabled menu items, keyboard row menus,
  // honest failure toasts, and a bounded scrollable multi-session editor panel.
  const activeMenuId047 = () => page.evaluate(() => document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-menu-item'))
  await row('子文件夹').click({ button: 'right' })
  await extMenu047.waitFor({ state: 'visible' })
  const menuIds047 = await extMenu047.locator('[role="menuitem"]').evaluateAll(items => items.map(item => item.getAttribute('data-menu-item')))
  await until(async () => (await activeMenuId047()) === menuIds047[0], 'context menu focuses its first menuitem')
  const visitedMenuIds047 = []
  for (let index = 0; index < menuIds047.length; index += 1) {
    visitedMenuIds047.push(await activeMenuId047())
    await page.keyboard.press('ArrowDown')
  }
  check(JSON.stringify(visitedMenuIds047) === JSON.stringify(menuIds047) && menuIds047.includes('external-edit'), 'ArrowDown visits every context menu item, including aria-disabled entries')
  let menuSteps047 = 0
  while ((await activeMenuId047()) !== 'external-edit' && menuSteps047 < menuIds047.length) { await page.keyboard.press('ArrowDown'); menuSteps047 += 1 }
  const disabledMenuState047 = await extMenuItem047.evaluate(el => ({ ariaDisabled: el.getAttribute('aria-disabled'), nativeDisabled: el.hasAttribute('disabled'), tabIndex: el.tabIndex, label: el.getAttribute('aria-label'), title: el.title }))
  check(disabledMenuState047.ariaDisabled === 'true' && !disabledMenuState047.nativeDisabled && disabledMenuState047.tabIndex === -1 && (disabledMenuState047.label || '').includes('文件夹不能用外部编辑器打开') && (disabledMenuState047.title || '').includes('文件夹不能用外部编辑器打开'), 'an unavailable menu entry uses aria-disabled, stays programmatically focusable and exposes its reason in label and title')
  const realEditorCountBefore047 = (await extList047()).length
  await page.keyboard.press('Enter'); await sleep(160)
  check(await extMenu047.count() === 1 && (await activeMenuId047()) === 'external-edit' && (await extList047()).length === realEditorCountBefore047, 'Enter on an aria-disabled menu item keeps focus and the menu open without running its action')
  await page.keyboard.press('Space'); await sleep(160)
  check(await extMenu047.count() === 1 && (await activeMenuId047()) === 'external-edit' && (await extList047()).length === realEditorCountBefore047, 'Space on an aria-disabled menu item does not run its action')
  await extMenuItem047.dispatchEvent('click'); await sleep(160)
  check(await extMenu047.count() === 1 && (await activeMenuId047()) === 'external-edit' && (await extList047()).length === realEditorCountBefore047, 'clicking an aria-disabled menu item does not run its action and keeps the menu available')
  await page.keyboard.press('Escape')
  await until(async () => await extMenu047.count() === 0, 'Escape closes the aria-disabled traversal menu')
  await until(async () => (await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-file-name'))) === '子文件夹', 'Escape restores focus to the row that opened the context menu')
  check(true, 'dismissing the context menu restores focus to its row trigger')

  const keyboardRow047 = row('说明文档.txt')
  await keyboardRow047.click(); await keyboardRow047.focus()
  await until(async () => await keyboardRow047.evaluate(el => document.activeElement === el), 'the file row can hold keyboard focus')
  const rowMenuGeometry047 = async () => {
    const rowBox = await keyboardRow047.boundingBox(); const menuBox = await extMenu047.boundingBox()
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    const count = await extMenu047.locator('[role="menuitem"]').count()
    const expectedX = Math.max(4, Math.min(rowBox.x + 8, viewport.width - 212))
    const expectedY = Math.max(4, Math.min(rowBox.y + rowBox.height, viewport.height - count * 34 - 20))
    return { ok: Boolean(menuBox) && Math.abs(menuBox.x - expectedX) <= 1.5 && Math.abs(menuBox.y - expectedY) <= 1.5, rowBox, menuBox, expectedX, expectedY }
  }
  await page.keyboard.press('Shift+F10')
  await extMenu047.waitFor({ state: 'visible' })
  check(await extMenu047.getAttribute('data-context-kind') === 'table' && await page.evaluate(() => document.activeElement?.getAttribute('role')) === 'menuitem', 'Shift+F10 on a focused file row opens its labeled table context menu with item focus')
  const shiftF10Geometry047 = await rowMenuGeometry047()
  check(shiftF10Geometry047.ok, 'Shift+F10 places the row menu at the row trigger rather than the viewport corner: ' + JSON.stringify(shiftF10Geometry047))
  await page.keyboard.press('Escape'); await until(async () => await extMenu047.count() === 0, 'Escape closes the Shift+F10 row menu')
  await until(async () => await keyboardRow047.evaluate(el => document.activeElement === el), 'Shift+F10 menu focus returns to the file row')
  await page.keyboard.press('ContextMenu')
  await extMenu047.waitFor({ state: 'visible' })
  const contextKeyGeometry047 = await rowMenuGeometry047()
  check(contextKeyGeometry047.ok && await page.evaluate(() => document.activeElement?.getAttribute('role')) === 'menuitem', 'the ContextMenu key also opens the row menu at the focused row and focuses an item')
  await page.keyboard.press('Escape'); await until(async () => await extMenu047.count() === 0, 'Escape closes the ContextMenu-key row menu')
  await until(async () => await keyboardRow047.evaluate(el => document.activeElement === el), 'ContextMenu-key menu focus returns to the file row')
  check(true, 'both keyboard context-menu shortcuts keep focus navigation intact and restore row focus')

  const mockSessions047 = []
  const mockPaths047 = [EXT_NOTE, EXT_BIN, EXT_BIG]
  for (let index = 0; index < 10; index += 1) {
    const state = index === 0 ? 'conflict' : index === 2 ? 'ended' : index === 4 ? 'uploaded' : index === 8 ? 'ended' : index === 9 ? 'error' : index % 2 === 0 ? 'error' : 'conflict'
    const remotePath = mockPaths047[index % mockPaths047.length]
    mockSessions047.push({ id: 'editor-client-regress-' + String(index + 1).padStart(2, '0'), remotePath, filename: path.posix.basename(remotePath), state, recoveryPending: index === 4 || index === 8, createdAt: '2026-01-01T00:00:' + String(index + 1).padStart(2, '0') + '.000Z', disconnected: false, retryBlockedReason: null, error: state === 'error' ? { code: 'EDITOR_WRITE_FAILED', message: '模拟回传失败：第 ' + (index + 1) + ' 个会话遇到远端只读拒绝' } : null, conflict: state === 'conflict' ? { code: 'EDITOR_CONFLICT', message: '模拟远端冲突：第 ' + (index + 1) + ' 个会话的远端基线已变化' } : null, cleanup: state === 'ended' ? { removed: false, error: { code: 'EDITOR_CLEANUP_FAILED', message: '模拟清理失败：目录仍被占用' } } : null })
  }
  let mockEditorMode047 = ''
  const mockActionBodies047 = []
  const listRoute047 = '**/shelldock/api/editor/list**'
  const actionRoute047 = '**/shelldock/api/editor/action'
  await page.route(listRoute047, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, sessions: mockSessions047.map(item => ({ ...item })) }) }))
  await page.route(actionRoute047, async route => {
    const body = route.request().postDataJSON(); mockActionBodies047.push(body)
    const target = mockSessions047.find(item => item.id === body.id)
    if (body.action === 'review' && target) {
      const conflict = { ...target.conflict, token: 'review-token', localSha: 'local', canReload: true, canOverwrite: true, diff: { lines: [], summary: '模拟摘要' } }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, session: { ...target, conflict } }) })
    }
    let patch
    if (mockEditorMode047 === 'reload-error') patch = { state: 'error', error: { code: 'EDITOR_RELOAD_FAILED', message: '模拟重新载入失败：远端只读无法读取当前版本' }, conflict: null, cleanup: null }
    else if (mockEditorMode047 === 'retry-error') patch = { state: 'error', error: { code: 'EDITOR_WRITE_FAILED', message: '模拟重试仍失败：只读挂载仍拒绝' }, conflict: null, cleanup: null }
    else if (mockEditorMode047 === 'retry-conflict') patch = { state: 'conflict', error: null, conflict: { code: 'EDITOR_CONFLICT', message: '模拟重试前冲突：远端基线已变化' }, cleanup: null }
    else if (mockEditorMode047 === 'overwrite-error') patch = { state: 'error', error: { code: 'EDITOR_WRITE_FAILED', message: '模拟回传失败：远端只读挂载拒绝覆盖' }, conflict: null, cleanup: null }
    else if (mockEditorMode047 === 'retry-success') patch = { state: 'uploaded', error: null, conflict: null, cleanup: null, uploadedAt: '2026-01-01T00:00:00.000Z' }
    else if (mockEditorMode047 === 'cleanup-failed') patch = { state: 'ended', error: null, conflict: null, cleanup: { removed: false, error: { code: 'EDITOR_CLEANUP_FAILED', message: '模拟清理失败：目录被占用' } } }
    else if (mockEditorMode047 === 'cleanup-success') patch = { state: 'ended', error: null, conflict: null, cleanup: { removed: true } }
    else if (mockEditorMode047 === 'uploaded-recovery-cleanup-success') patch = { state: 'uploaded', recoveryPending: false, error: null, conflict: null, cleanup: null, lastUpload: { mode: 'save' } }
    else if (mockEditorMode047 === 'ended-recovery-cleanup-success') patch = { state: 'ended', recoveryPending: false, error: null, conflict: null }
    else if (mockEditorMode047 === 'managed' && body.action === 'fallback') patch = { state: 'uploaded', syncState: 'uploaded', canFallback: false, error: null, dirty: false, baseline: target.local, lastUpload: { nonAtomic: true } }
    else if (mockEditorMode047 === 'managed' && body.action === 'restoreBackup') patch = { backup: { id: 'local-export', kind: 'remote', name: 'previous.txt', sha256: target.previousVersion.sha256, size: 12 } }
    else if (mockEditorMode047 === 'managed' && body.action === 'revealBackup') patch = {}
    else if (mockEditorMode047 === 'managed' && body.action === 'end') patch = { state: 'ended', syncState: 'ended', cleanup: { removed: false, preserved: true } }
    else if (mockEditorMode047 === 'managed' && body.action === 'clear') patch = { state: 'ended', syncState: 'ended', dirty: false, canClear: false, previousVersion: null, cleanup: { removed: true } }
    else patch = { state: body.action === 'reload' ? 'editing' : 'uploaded', error: null, conflict: null, cleanup: null }
    if (!target) { await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { message: 'mock session missing' } }) }); return }
    Object.assign(target, patch)
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, session: { ...target } }) })
  })
  // Remount the files page so its real polling hook reads the deterministic session list.
  await page.locator('#sd-tool-tab-transfers').click(); await page.locator('#sd-tool-pane .xd-tool.xd-transfers').waitFor({ state: 'visible' })
  await sleep(120)
  await page.locator('#sd-tool-tab-files').click(); await pane.waitFor({ state: 'visible' })
  await go(EXT_DIR); await expectPath(EXT_DIR, 'the mocked external editor regression stays on the real fixture directory')
  await until(async () => (await rows()).includes('说明文档.txt'), 'fixture rows load beside the multi-session panel')
  const multiPanel047 = pane.locator('.xd-editor-panel')
  await until(async () => await multiPanel047.count() === 1 && await multiPanel047.getAttribute('data-editor-count') === '10' && await multiPanel047.locator('.xd-editor-session').count() === 10, 'ten editor sessions render in the panel', 300, 100)
  check(true, 'a mocked host list of ten sessions renders all ten editor cards')
  const panelLayout047 = () => multiPanel047.evaluate(el => {
    const style = getComputedStyle(el); const rect = el.getBoundingClientRect(); const paneRect = el.closest('.xd-files-pane').getBoundingClientRect(); const card = el.querySelector('.xd-editor-session'); const cardStyle = card ? getComputedStyle(card) : null
    return { overflowY: style.overflowY, overscrollBehaviorY: style.overscrollBehaviorY, maxHeight: style.maxHeight, height: rect.height, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop, paneHeight: paneRect.height, cardFlexShrink: cardStyle ? cardStyle.flexShrink : null }
  })
  const desktopPanel047 = await panelLayout047()
  check(desktopPanel047.overflowY === 'auto' && desktopPanel047.overscrollBehaviorY === 'contain' && desktopPanel047.height <= 281 && desktopPanel047.height < desktopPanel047.paneHeight * 0.38 + 2 && desktopPanel047.scrollHeight > desktopPanel047.clientHeight && desktopPanel047.cardFlexShrink === '0', 'the desktop session panel is height-bounded, scrolls internally, contains overscroll and never shrinks its cards: ' + JSON.stringify(desktopPanel047))
  const tableWrap047 = pane.locator('.xd-files-tablewrap')
  const desktopTable047 = await tableWrap047.boundingBox(); const desktopPaneBox047 = await pane.boundingBox()
  check(desktopTable047.height >= 80 && desktopTable047.y >= desktopPaneBox047.y && desktopTable047.y + desktopTable047.height <= desktopPaneBox047.y + desktopPaneBox047.height + 1 && (await rows()).includes('说明文档.txt'), 'with ten sessions the file table keeps a visible bounded region instead of being clipped away')
  const panelActions047 = multiPanel047.locator('.xd-editor-action')
  const actionKinds047 = await panelActions047.evaluateAll(buttons => [...new Set(buttons.map(button => button.getAttribute('data-editor-action')))].sort())
  check(['cleanup', 'end', 'review', 'retry'].every(kind => actionKinds047.includes(kind)) && !actionKinds047.includes('overwrite') && !actionKinds047.includes('reload'), 'the multi-session panel gates destructive choices behind review: ' + actionKinds047.join(','))
  const lastMockSession047 = multiPanel047.locator('.xd-editor-session').last()
  await lastMockSession047.scrollIntoViewIfNeeded()
  const lastSessionScroll047 = await multiPanel047.evaluate(el => {
    const panelRect = el.getBoundingClientRect(); const lastRect = el.lastElementChild.getBoundingClientRect()
    return { scrollTop: el.scrollTop, inside: lastRect.top >= panelRect.top - 1 && lastRect.bottom <= panelRect.bottom + 1 }
  })
  check(lastSessionScroll047.scrollTop > 0 && lastSessionScroll047.inside, 'scrolling the bounded panel reaches the tenth session card and its controls')
  let allActionsReachable047 = true
  for (let index = 0; index < await panelActions047.count(); index += 1) {
    const button = panelActions047.nth(index)
    await button.scrollIntoViewIfNeeded()
    if (!(await button.isEnabled()) || !(await button.evaluate(el => {
      const rect = el.getBoundingClientRect(); const panelRect = el.closest('.xd-editor-panel').getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.top >= panelRect.top - 1 && rect.bottom <= panelRect.bottom + 1
    }))) allActionsReachable047 = false
  }
  check(allActionsReachable047, 'every action button of all ten sessions is reachable by scrolling the panel, including the bottom retry and end buttons')
  await page.setViewportSize({ width: 480, height: 540 }); await sleep(180)
  const smallPanel047 = await panelLayout047()
  const actionsFit047 = () => pane.locator('.xd-file-actions').evaluate(bar => {
    const bounds = bar.getBoundingClientRect()
    const buttons = [...bar.querySelectorAll('button')]
    return buttons.length >= 4 && buttons.every(button => {
      const rect = button.getBoundingClientRect()
      return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && button.scrollWidth <= button.clientWidth + 1
    })
  })
  await returnToDirectoryActions()
  check(await actionsFit047(), 'at 480px the directory actions fit without clipping')
  await pane.locator('tr[data-file-name="说明文档.txt"]').click()
  check(await actionsFit047() && await downloadBtn.isVisible(), 'at 480px selected-file actions also fit without clipping')
  await pane.locator('.xd-files-clear-selection').click()
  check(smallPanel047.overflowY === 'auto' && smallPanel047.height > 0 && smallPanel047.height <= 281 && smallPanel047.height <= smallPanel047.paneHeight * 0.38 + 2 && smallPanel047.scrollHeight > smallPanel047.clientHeight, 'at a 480x540 viewport the session panel remains bounded to its share of the pane: ' + JSON.stringify(smallPanel047))
  const smallTable047 = await tableWrap047.boundingBox()
  await tableWrap047.evaluate(el => { el.scrollTop = 0 })
  const smallFirstRow047 = await pane.locator('tbody tr').first().boundingBox()
  const smallTableMetrics047 = { table: smallTable047, firstRow: smallFirstRow047, panel: smallPanel047, pane: await pane.boundingBox(), tableScroll: await tableWrap047.evaluate(el => ({ top: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight })) }
  check(smallTable047.height >= 80 && smallTable047.width > 0 && smallFirstRow047 && smallFirstRow047.y + smallFirstRow047.height > smallTable047.y && smallFirstRow047.y < smallTable047.y + smallTable047.height, 'at 480x540 the file table stays visible with a real row inside its viewport below the bounded sessions: ' + JSON.stringify(smallTableMetrics047))
  await lastMockSession047.scrollIntoViewIfNeeded()
  const smallLastScroll047 = await multiPanel047.evaluate(el => {
    const panelRect = el.getBoundingClientRect(); const lastRect = el.lastElementChild.getBoundingClientRect()
    return { scrollTop: el.scrollTop, inside: lastRect.top >= panelRect.top - 1 && lastRect.bottom <= panelRect.bottom + 1, panelTop: panelRect.top, panelBottom: panelRect.bottom, lastTop: lastRect.top, lastBottom: lastRect.bottom, lastHeight: lastRect.height, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })
  const smallLastButton047 = lastMockSession047.locator('.xd-editor-action').last(); await smallLastButton047.scrollIntoViewIfNeeded()
  const smallLastAfter047 = await multiPanel047.evaluate(el => { const panelRect = el.getBoundingClientRect(); const lastRect = el.lastElementChild.getBoundingClientRect(); return { scrollTop: el.scrollTop, atBottom: Math.abs(el.scrollTop + el.clientHeight - el.scrollHeight) <= 1, cardBottomInside: lastRect.bottom <= panelRect.bottom + 1, panelTop: panelRect.top, panelBottom: panelRect.bottom, lastBottom: lastRect.bottom } })
  const smallLastAccess047 = { scrollBeforeAction: smallLastScroll047, afterAction: smallLastAfter047, actionBox: await smallLastButton047.boundingBox(), actionVisible: await smallLastButton047.isVisible(), actionEnabled: await smallLastButton047.isEnabled(), panel: await panelLayout047() }
  // A narrow card may be taller than the bounded scroller; its bottom edge and real last action must still be fully reachable inside the panel.
  check(smallLastScroll047.scrollTop > 0 && smallLastAfter047.atBottom && smallLastAfter047.cardBottomInside && smallLastAccess047.actionVisible && smallLastAccess047.actionEnabled && smallLastAccess047.actionBox && smallLastAccess047.actionBox.y >= smallLastAfter047.panelTop - 1 && smallLastAccess047.actionBox.y + smallLastAccess047.actionBox.height <= smallLastAfter047.panelBottom + 1, 'at 480x540 scrolling still reaches the bottom session and its last action: ' + JSON.stringify(smallLastAccess047))
  await page.setViewportSize({ width: 1500, height: 1000 }); await sleep(180)

  const mockToast047 = async (fragment, label) => {
    await until(async () => (await page.locator('.sd-toast').count()) === 1 && (await page.locator('.sd-toast').innerText()).includes(fragment), label, 250, 80)
    const toast = page.locator('.sd-toast')
    return { text: await toast.innerText(), className: (await toast.getAttribute('class')) || '', role: await toast.getAttribute('role') }
  }
  const session047 = id => multiPanel047.locator('.xd-editor-session[data-editor-session="' + id + '"]')
  const action047 = (session, action) => session.locator('.xd-editor-action[data-editor-action="' + action + '"]')
  const firstMock047 = session047('editor-client-regress-01')
  await firstMock047.scrollIntoViewIfNeeded()
  mockEditorMode047 = 'reload-error'
  await action047(firstMock047, 'review').click(); await extReload047.click()
  await extConfirm047.waitFor({ state: 'visible' })
  check((await extConfirm047.innerText()).includes('备份本地已保存的修改'), 'the mocked conflict reload still requires explicit confirmation')
  await extConfirm047.locator('.xd-editor-confirm-ok').click()
  const reloadErrorToast047 = await mockToast047('模拟重新载入失败：远端只读无法读取当前版本', 'reload failure surfaces the server error')
  await until(async () => (await firstMock047.getAttribute('data-editor-state')) === 'error', 'mocked reload failure leaves the session in error state')
  check(reloadErrorToast047.text.includes('重新载入失败') && !reloadErrorToast047.text.includes('已用远端当前内容重写') && reloadErrorToast047.className.includes('error') && reloadErrorToast047.role === 'alert', 'a reload that returns state=error is shown as an error and never reports the success wording: ' + reloadErrorToast047.text)
  mockEditorMode047 = 'retry-error'
  await action047(firstMock047, 'retry').click()
  const retryErrorToast047 = await mockToast047('模拟重试仍失败：只读挂载仍拒绝', 'retry failure surfaces its actual error message')
  check(retryErrorToast047.text.includes('重试仍未成功') && !retryErrorToast047.text.includes('已重新回传') && retryErrorToast047.className.includes('error') && retryErrorToast047.role === 'alert', 'a retrying session that remains error reports the actual error.message without claiming success: ' + retryErrorToast047.text)
  mockEditorMode047 = 'retry-conflict'
  await action047(firstMock047, 'retry').click()
  const retryConflictToast047 = await mockToast047('已转为冲突状态', 'retry conflict is reported as a conflict')
  await until(async () => (await firstMock047.getAttribute('data-editor-state')) === 'conflict', 'mocked retry conflict updates the session to conflict')
  check(retryConflictToast047.text.includes('未覆盖远端') && !retryConflictToast047.text.includes('已重新回传') && retryConflictToast047.className.includes('error') && retryConflictToast047.role === 'alert', 'a retry that turns into conflict reports the conflict and never claims the remote was overwritten: ' + retryConflictToast047.text)
  mockEditorMode047 = 'overwrite-error'
  await action047(firstMock047, 'review').click(); await extOverwrite047.click()
  await extConfirm047.waitFor({ state: 'visible' })
  await extConfirm047.locator('.xd-editor-confirm-ok').click()
  const overwriteErrorToast047 = await mockToast047('模拟回传失败：远端只读挂载拒绝覆盖', 'overwrite failure surfaces the error message')
  await until(async () => (await firstMock047.getAttribute('data-editor-state')) === 'error', 'mocked overwrite failure leaves the session in error state')
  check(overwriteErrorToast047.text.includes('覆盖失败') && !overwriteErrorToast047.text.includes('已按确认用本地副本覆盖远端原路径') && overwriteErrorToast047.className.includes('error') && overwriteErrorToast047.role === 'alert', 'an HTTP 200 overwrite answer whose session.state is error is a failure toast, not a success: ' + overwriteErrorToast047.text)
  mockEditorMode047 = 'retry-success'
  await action047(firstMock047, 'retry').click()
  const retrySuccessToast047 = await mockToast047('已重新回传并更新基线', 'retry success reports only after uploaded state')
  check(!retrySuccessToast047.className.includes('error') && retrySuccessToast047.role === 'status' && !(await firstMock047.count()), 'a retry whose resulting state is uploaded is reported as success and clears error severity')

  // Stage 04.7 recoveryPending contract: retry only cleans remote backup/recovery state, never re-uploads.
  const pendingUploaded047 = session047('editor-client-regress-05')
  await pendingUploaded047.scrollIntoViewIfNeeded()
  check((await pendingUploaded047.getAttribute('data-editor-state')) === 'uploaded' && (await pendingUploaded047.innerText()).includes('已回传（待清理）') && (await pendingUploaded047.innerText()).includes('不会再次回传本地内容'), 'an uploaded session with recoveryPending is labelled cleanup-pending and explains it will not re-upload')
  check(await action047(pendingUploaded047, 'retry').innerText() === '重试清理' && await action047(pendingUploaded047, 'retry').isEnabled() && await action047(pendingUploaded047, 'cleanup').count() === 0 && await action047(pendingUploaded047, 'end').count() === 1, 'uploaded recoveryPending exposes enabled cleanup-only retry instead of re-upload, without a local cleanup action')
  mockEditorMode047 = 'uploaded-recovery-cleanup-success'
  await action047(pendingUploaded047, 'retry').click()
  const recoveryCleanupToast047 = await mockToast047('已清理上次回传留下的临时备份', 'cleanup-only retry reports the server-confirmed cleanup')
  check(recoveryCleanupToast047.text.includes('未再次回传本地内容') && !recoveryCleanupToast047.text.includes('已重新回传') && !recoveryCleanupToast047.text.includes('并更新基线') && !recoveryCleanupToast047.className.includes('error') && recoveryCleanupToast047.role === 'status' && await action047(pendingUploaded047, 'retry').count() === 0, 'cleanup-only retry success never claims a re-upload or baseline rewrite and removes the pending action')
  const pendingEnded047 = session047('editor-client-regress-09')
  await pendingEnded047.scrollIntoViewIfNeeded()
  check((await pendingEnded047.getAttribute('data-editor-state')) === 'ended' && (await pendingEnded047.innerText()).includes('已结束（清理失败·远端待清理）') && (await pendingEnded047.innerText()).includes('仍待重试清理') && (await pendingEnded047.innerText()).includes('不会重新启动监视或再次回传本地内容'), 'an ended session with pending remote recovery remains ended and explains monitoring will not restart')
  check(await action047(pendingEnded047, 'retry').innerText() === '重试清理' && await action047(pendingEnded047, 'retry').isEnabled() && await action047(pendingEnded047, 'cleanup').innerText() === '再次清理' && await action047(pendingEnded047, 'end').count() === 0, 'ended recoveryPending exposes cleanup-only retry independently alongside failed local cleanup')
  mockEditorMode047 = 'ended-recovery-cleanup-success'
  await action047(pendingEnded047, 'retry').click()
  const endedRecoveryToast047 = await mockToast047('编辑保持已结束，未重启监视', 'ended cleanup-only retry keeps the session ended')
  check(endedRecoveryToast047.text.includes('清理远端临时备份') === false && endedRecoveryToast047.text.includes('未再次回传本地内容') && !endedRecoveryToast047.text.includes('已重新回传') && (await pendingEnded047.getAttribute('data-editor-state')) === 'ended' && await action047(pendingEnded047, 'retry').count() === 0 && await action047(pendingEnded047, 'cleanup').count() === 1, 'successful remote recovery cleanup keeps ended state and retains independent local cleanup action')
  check(['reload', 'overwrite'].every(action => mockActionBodies047.some(body => body.action === action && body.confirm === true && body.conflictToken === 'review-token')), 'reload and overwrite send explicit confirmation for the exact reviewed version')

  const cleanupMock047 = session047('editor-client-regress-03')
  await cleanupMock047.scrollIntoViewIfNeeded()
  mockEditorMode047 = 'cleanup-failed'
  await action047(cleanupMock047, 'cleanup').click()
  const cleanupFailedToast047 = await mockToast047('模拟清理失败：目录被占用', 'cleanup failure surfaces the cleanup error')
  check(cleanupFailedToast047.text.includes('清理临时副本失败') && !cleanupFailedToast047.text.includes('已清理临时副本。') && cleanupFailedToast047.className.includes('error') && cleanupFailedToast047.role === 'alert', 'a cleanup result with removed=false is reported as failure, never as already cleaned: ' + cleanupFailedToast047.text)
  mockEditorMode047 = 'cleanup-success'
  await action047(cleanupMock047, 'cleanup').click()
  const cleanupSuccessToast047 = await mockToast047('已清理临时副本。', 'cleanup success is reported only for removed=true')
  check(!cleanupSuccessToast047.className.includes('error') && cleanupSuccessToast047.role === 'status' && await action047(cleanupMock047, 'cleanup').count() === 0, 'cleanup with removed=true reports success once and removes the repeated-cleanup action')

  // LINK-06/07: managed copies are retained on end. The live Stage 04 fixture above uses temporary copies.
  mockEditorMode047 = 'managed'
  const managed047 = { id: 'managed-sync', remotePath: EXT_NOTE, managed: true, hostId: 'connection-42', generation: 5, state: 'error', syncState: 'error', dirty: true, canClear: true, canFallback: true,
    local: { sha256: 'a'.repeat(64), size: 20 }, baseline: { sha256: 'b'.repeat(64), size: 12 }, previousVersion: { id: 'private-4', generation: 4, size: 12, sha256: 'c'.repeat(64) },
    error: { message: '不支持原子替换。' } }
  const dirty047 = { ...managed047, id: 'managed-dirty', remotePath: EXT_BIN, canFallback: false, previousVersion: null, error: { message: '恢复未完成。', residualPart: '.part-1', residualBackup: '.bak-1' } }
  mockSessions047.splice(0, mockSessions047.length, managed047, dirty047)
  const managedCard047 = session047(managed047.id), dirtyCard047 = session047(dirty047.id)
  const confirm047 = extConfirm047.locator('.xd-editor-confirm-ok')
  await managedCard047.locator('summary').click()
  const detail047 = await managedCard047.locator('details').innerText()
  check(['connection-42', EXT_NOTE, '第 5 代', '本地落盘副本', '远端同步基线', managed047.local.sha256, managed047.baseline.sha256, managed047.previousVersion.sha256].every(value => detail047.includes(value)), 'LINK-07: expandable details identify the connection, mapped path, generation, and complete hashes')
  check(await managedCard047.locator('.xd-editor-state[role=status]').count() === 1 && (await extMark047.innerText()).includes('失败') && (await dirtyCard047.innerText()).includes('.part-1、.bak-1') && !await action047(dirtyCard047, 'fallback').count(), 'LINK-06: textual state and residual names are visible; no fallback without host approval')
  await managedCard047.locator('summary').click()
  const beforeRisk047 = mockActionBodies047.length
  await action047(managedCard047, 'fallback').click()
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-cancel'), 'non-atomic fallback defaults to cancel')
  check(/非原子.*短暂不可用.*手动恢复/s.test(await extConfirm047.innerText()), 'LINK-06: the fallback dialog explains the interruption and recovery risk')
  await page.keyboard.press('Escape')
  await until(async () => action047(managedCard047, 'fallback').evaluate(el => document.activeElement === el), 'cancelling fallback restores focus')
  check(mockActionBodies047.length === beforeRisk047, 'cancelling risk confirmation causes no request')
  await action047(managedCard047, 'fallback').click(); await confirm047.click()
  await mockToast047('已按确认完成非原子回传', 'the fallback receipt is explicit')
  assert.deepEqual(mockActionBodies047.at(-1), { id: managed047.id, action: 'fallback', confirm: true, expectedSha: managed047.local.sha256 })
  await until(async () => !(await managedCard047.count()) && !(await extMark047.count()), 'a successful fallback also leaves the file list clean')
  await until(() => pane.locator('.xd-files-refresh').evaluate(el => el === document.activeElement), 'a removed session moves focus to refresh')
  const managedHistory047 = await showHistory047(managed047.id)
  check((await managedHistory047.innerText()).includes('非原子') && !await action047(managedHistory047, 'fallback').count(), 'Transfers retains the non-atomic warning and removes the one-time action')
  await action047(managedHistory047, 'restoreBackup').click(); await confirm047.click()
  await mockToast047('previous.txt', 'previous version exported privately')
  assert.deepEqual(mockActionBodies047.at(-1), { id: managed047.id, action: 'restoreBackup', backupId: 'private-4' })
  await until(() => action047(managedHistory047, 'restoreBackup').evaluate(el => el === document.activeElement), 'a retained action regains focus after success')
  await action047(managedHistory047, 'revealBackup').click(); await mockToast047('定位备份', 'the restored version can be located')
  assert.equal(mockActionBodies047.at(-1).backupId, 'local-export')
  await action047(managedHistory047, 'end').click(); await mockToast047('受管本地副本已保留', 'end retains synced managed copy')
  check((await managedHistory047.innerText()).includes('已结束') && await action047(managedHistory047, 'clear').isEnabled(), 'LINK-07: end retains the managed copy and explicit clear action in Transfers')
  await action047(managedHistory047, 'clear').click(); await confirm047.click()
  await mockToast047('已清除受管本地副本', 'confirmed clean clear has its own receipt')
  await backToFiles047()

  assert.deepEqual(mockActionBodies047.at(-1), { id: managed047.id, action: 'clear', confirm: true, expectedSha: managed047.local.sha256 })
  await action047(dirtyCard047, 'end').click(); await mockToast047('未同步修改已保留', 'ending a dirty copy does not discard it')
  const beforeDiscard047 = mockActionBodies047.length
  await action047(dirtyCard047, 'clear').click(); await confirm047.click()
  await until(async () => (await focusedDialogControl047()).includes('xd-editor-confirm-cancel') && (await extConfirm047.innerText()).includes('永久丢弃'), 'discarding unsynced bytes requires separate confirmation with cancel focused')
  await page.keyboard.press('Escape')
  check(mockActionBodies047.length === beforeDiscard047, 'cancelling the second confirmation leaves unsynced content untouched')
  await action047(dirtyCard047, 'clear').click(); await confirm047.click()
  await extConfirm047.getByRole('button', { name: '丢弃修改并清除' }).click()
  await mockToast047('已清除受管本地副本', 'discard confirmed and acknowledged')
  assert.deepEqual(mockActionBodies047.at(-1), { id: dirty047.id, action: 'clear', confirm: true, expectedSha: dirty047.local.sha256, discard: true })

  await page.unroute(actionRoute047); await page.unroute(listRoute047)
  await page.locator('#sd-tool-tab-transfers').click(); await page.locator('#sd-tool-pane .xd-tool.xd-transfers').waitFor({ state: 'visible' })
  await page.locator('#sd-tool-tab-files').click(); await pane.waitFor({ state: 'visible' })
  await go(EXT_DIR); await expectPath(EXT_DIR, 'the real files page returns after client regression mocks')
  check(!(await multiPanel047.count()), 'no clean history or mock cards remain in Files')
  const restoredReal047 = await showHistory047(extSecond047.id)
  check((await restoredReal047.getAttribute('data-editor-state')) === 'ended' && await history047.locator('.xd-editor-session').count() === 1, 'Transfers retains the one real ended record after reopening pruned the old one')
  await backToFiles047()

  fixture.clearFailures(); fixture.operations.writeDelayMs = 0; fixture.operations.readDelayMs = 0
  assert.deepEqual(errors, [], "no uncaught browser page errors")
  console.log("BROWSER_STAGE04_FILE_BROWSER_OK checks=" + passed)
} finally {
  try { await browser?.close() } catch {}
  try { terminal?.dispose() } catch {}
  try { monitor?.dispose() } catch {}
  try { await transfers?.dispose?.() } catch {}
  try { await connections?.dispose?.() } catch {}
  try { api?.dispose?.() } catch {}
  try { await fixture?.close() } catch {}
  for (const dir of editorTempDirs047) { try { await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 }) } catch {} }
  try { if (editorHelperRoot047) await rm(editorHelperRoot047, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 }) } catch {}
  try { if (server) { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing } } catch {}
  try { store?.close() } catch {}
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
}
