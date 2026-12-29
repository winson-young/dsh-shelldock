// Stage 01 scope regression (SET-05/1, SET-05/2, SET-04/1, WS-11/2) and Stage 02 mixed-direction cancellation.
// Real Chrome + production client bundle + production API/services + a real loopback ssh2 server.
// The fixture can hold SSH password authentication (connecting tabs) and stalled SFTP transfers (uploads and downloads).
// Native OS window chrome, tray, last-instance protection and beforeunload prompt UI are intentionally out of scope.
import assert from "node:assert/strict"
import http from "node:http"
import { readFile, mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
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

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, "..", "..")
const { Server: SshServer, utils: sshUtils } = ssh2
const { OPEN_MODE, STATUS_CODE } = sshUtils.sftp
const USERNAME = "tester"
const PASSWORD = "correct-horse-7"
const HOST_A = "scope-host-a"
const HOST_B = "scope-host-b"
const HOST_C = "scope-host-c"
const HOST_D = "scope-host-d"
const HOST_E = "scope-host-e"
const HOST_F = "scope-host-f"
const HOST_G = "scope-host-g"
const DL_A = "hold-dl-a.bin"
const DL_B = "hold-dl-b.bin"
const DL_SIZE = 160 * 1024
const TRANSFER_CONCURRENT = 2
const HOME = "/home/" + USERNAME
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label, limit = 250, every = 80) => {
  let last
  for (let i = 0; i < limit; i++) {
    try { last = await check(); if (last) return last } catch (error) { last = error }
    await sleep(every)
  }
  throw new Error("Timed out: " + label + "; last=" + (last && last.stack ? last.stack : last))
}

// Minimal SFTP + shell + exec server. "hold-*" uploads have their real WRITE left without STATUS. "hold-dl-*"
// files answer only offset 0 READ (a full 32 KiB chunk); later READs never answer, so fastGet stays running past
// transferred > 0 and < size. Closing a channel marks every held request on it aborted.
function startSshFixture() {
  const files = new Map([
    [HOME + "/notes.txt", Buffer.from("shelldock stage01 scope fixture\n")],
    [HOME + "/" + DL_A, Buffer.alloc(DL_SIZE, 0x41)],
    [HOME + "/" + DL_B, Buffer.alloc(DL_SIZE, 0x42)],
  ])
  const dirs = new Set([HOME])
  const clients = new Set()
  const state = {
    shellInput: "", execCommands: [], monitorTick: 0, sftpReads: 0, sftpWrites: 0,
    accepted: 0, connected: 0, sftpOpened: 0, sftpClosed: 0,
    pendingWrites: [], completedWrites: [], pendingReads: [], downloadReads: [],
    holdAuth: false, heldAuth: 0, pendingAuths: [], clients: 0,
  }
  const attr = p => dirs.has(p)
    ? { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
    : files.has(p) ? { mode: 0o100644, uid: 1000, gid: 1000, size: files.get(p).length, atime: 1700000000, mtime: 1700000000 } : null
  const resolve = remote => { const raw = String(remote || "."); const abs = raw.startsWith("/") ? raw : path.posix.join(HOME, raw); return path.posix.resolve(abs).replace(/\/+$/, "") || "/" }

  function monitorOutput() {
    const t = ++state.monitorTick
    const statA = ["cpu  " + (500 * t + 50) + " 0 " + (500 * t + 50) + " " + (1000 * t + 100) + " 0 0 0 0", "cpu0 1 0 1 2 0 0 0 0", "cpu1 1 0 1 2 0 0 0 0"].join("\n")
    const statB = ["cpu  " + (500 * t + 90) + " 0 " + (500 * t + 110) + " " + (1000 * t + 200) + " 0 0 0 0", "cpu0 2 0 2 4 0 0 0 0", "cpu1 2 0 2 4 0 0 0 0"].join("\n")
    const mem = ["MemTotal:       1000000 kB", "MemAvailable:    250000 kB", "MemFree:          100000 kB", "Buffers:           10000 kB", "Cached:            50000 kB"].join("\n")
    const net = ["Inter-|   Receive                                                |  Transmit", " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed", "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0", "  eth0: " + (2000000 + t * 10000) + " 10 0 0 0 0 0 0 " + (1000000 + t * 5000) + " 10 0 0 0 0 0 0"].join("\n")
    return "\n__SHELLDOCK_MON_STAT_A__\n" + statA + "\n__SHELLDOCK_MON_MEM__\n" + mem + "\n__SHELLDOCK_MON_LOAD__\n0.15 0.20 0.10 1/120 4321\n" + "\n__SHELLDOCK_MON_UPTIME__\n86400.50 172000.00\n" + "\n__SHELLDOCK_MON_HOST__\ntester-box\n" + "\n__SHELLDOCK_MON_IPS__\n10.20.30.40 \n" + "\n__SHELLDOCK_MON_STAT_B__\n" + statB + "\n__SHELLDOCK_MON_NET__\n" + net + "\n__SHELLDOCK_MON_END__\n"
  }

  function execResult(command) {
    state.execCommands.push(command)
    if (command.includes("__SHELLDOCK_MON_STAT_A__")) return { code: 0, stdout: monitorOutput(), stderr: "" }
    const cmd = command.trim()
    if (/^whoami\b/.test(cmd)) return { code: 0, stdout: USERNAME + "\n", stderr: "" }
    if (/^pwd\b/.test(cmd)) return { code: 0, stdout: HOME + "\n", stderr: "" }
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
    const ctx = { held: [], closed: false }
    state.sftpOpened++
    const markChannelClosed = () => {
      if (ctx.closed) return
      ctx.closed = true
      state.sftpClosed++
      for (const entry of ctx.held) entry.aborted = true
      state.pendingWrites = state.pendingWrites.filter(entry => entry.ctx !== ctx)
      state.pendingReads = state.pendingReads.filter(entry => entry.ctx !== ctx)
    }
    sftp.on("close", markChannelClosed)
    sftp.on("end", markChannelClosed)
    const mk = value => { const handle = Buffer.alloc(4); handle.writeUInt32BE(++next, 0); handles.set(handle.toString("hex"), value); return handle }
    const get = handle => handles.get(Buffer.from(handle).toString("hex"))
    const absent = reqid => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    sftp.on("OPEN", (reqid, filename, flags) => {
      const remote = resolve(filename)
      const writing = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC | OPEN_MODE.EXCL))
      if (writing) {
        if (remote !== "/" && !remote.startsWith(HOME + "/")) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
        if ((flags & OPEN_MODE.TRUNC) || !files.has(remote)) files.set(remote, Buffer.alloc(0))
        return sftp.handle(reqid, mk({ kind: "file", path: remote }))
      }
      if (!files.has(remote)) return absent(reqid)
      sftp.handle(reqid, mk({ kind: "file", path: remote }))
    })
    sftp.on("READ", (reqid, handle, offset, length) => {
      const h = get(handle); const data = h && h.kind === "file" ? files.get(h.path) : null
      if (!data || offset >= data.length) return sftp.status(reqid, STATUS_CODE.EOF)
      state.sftpReads++
      const name = path.posix.basename(h.path)
      if (name === DL_A || name === DL_B) {
        // fastGet asks for 32 KiB, but ssh2 splits that logical chunk into a
        // maxReadLen READ (31952) and an internal overflow READ (816). A short
        // reply is treated as EOF, so answer both pieces of the first logical
        // 32 KiB chunk, then hold every later READ to make the transfer stall.
        const firstChunk = offset + length <= 32768
        const entry = { reqid, name, offset, length, ctx, answered: firstChunk, aborted: false }
        ctx.held.push(entry); state.downloadReads.push(entry)
        if (!firstChunk) { state.pendingReads.push(entry); return }
        assert.ok(length <= data.length, "fixture download chunk fits the simulated file")
        return sftp.data(reqid, data.subarray(offset, offset + length))
      }
      sftp.data(reqid, data.subarray(offset, offset + length))
    })
    sftp.on("WRITE", (reqid, handle, offset, data) => {
      const h = get(handle)
      if (!h || h.kind !== "file") return sftp.status(reqid, STATUS_CODE.FAILURE)
      const name = path.posix.basename(h.path)
      state.sftpWrites++
      if (name.startsWith("hold-")) {
        // Deliberately no STATUS reply: the real client fastPut waits here until cancelled or finished by the test.
        const entry = { reqid, name, remotePath: h.path, size: data.length, ctx, aborted: false }
        state.pendingWrites.push(entry)
        ctx.held.push(entry)
        return
      }
      const old = files.get(h.path) || Buffer.alloc(0); const end = offset + data.length
      const next = end > old.length ? Buffer.concat([old, Buffer.alloc(end - old.length)]) : Buffer.from(old)
      data.copy(next, offset); files.set(h.path, next)
      state.completedWrites.push(name)
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on("FSTAT", (reqid, handle) => { const h = get(handle); const attrs = h && attr(h.path); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    for (const event of ["STAT", "LSTAT"]) sftp.on(event, (reqid, remote) => { const attrs = attr(resolve(remote)); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    sftp.on("REALPATH", (reqid, remote) => { const abs = resolve(remote); sftp.name(reqid, [{ filename: abs, longname: abs, attrs: attr(abs) || undefined }]) })
    sftp.on("OPENDIR", (reqid, remote) => { const abs = resolve(remote); if (!dirs.has(abs)) return absent(reqid); sftp.handle(reqid, mk({ kind: "dir", path: abs, done: false })) })
    sftp.on("READDIR", (reqid, handle) => {
      const h = get(handle); if (!h || h.kind !== "dir") return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.done) return sftp.status(reqid, STATUS_CODE.EOF)
      h.done = true
      const base = h.path
      const children = [...[...dirs].filter(d => d !== base && path.posix.dirname(d) === base).map(d => path.posix.basename(d)), ...[...files.keys()].filter(f => path.posix.dirname(f) === base).map(f => path.posix.basename(f))]
      const entries = [".", "..", ...children].map(name => {
        const full = name === "." ? base : name === ".." ? path.posix.dirname(base) : path.posix.join(base, name)
        const attrs = attr(full) || { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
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
    state.clients = clients.size
    let countedConnected = false
    client.on("close", () => {
      clients.delete(client)
      state.clients = clients.size
      for (const entry of state.pendingAuths) if (entry.client === client) entry.aborted = true
      state.pendingAuths = state.pendingAuths.filter(entry => entry.client !== client)
      if (countedConnected) { countedConnected = false; state.connected = Math.max(0, state.connected - 1) }
    })
    client.on("error", () => {})
    client.on("authentication", ctx => {
      if (ctx.method === "password" && ctx.username === USERNAME && ctx.password === PASSWORD) {
        if (state.holdAuth) { state.heldAuth++; state.pendingAuths.push({ ctx, client, aborted: false }); return }
        state.accepted++; return ctx.accept()
      }
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      countedConnected = true; state.connected++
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
      const releaseAuth = () => {
        const pending = state.pendingAuths.splice(0)
        let released = 0
        for (const entry of pending) {
          if (entry.aborted) continue
          state.accepted++; released++
          entry.ctx.accept()
        }
        return released
      }
      resolveReady({
        port: sshServer.address().port, state, files, attr, releaseAuth,
        close() {
          for (const client of [...clients]) { try { client.end() } catch {} try { client.destroy() } catch {} }
          clients.clear()
          return new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } })
        },
      })
    })
  })
}

const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-stage01-close-"))
let store, connections, terminal, transfers, monitor, api, server, browser, fixture
const errors = []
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
  api = createApiHandler({ store, connections, terminal, transfers, monitor })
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
  const base = "http://127.0.0.1:" + server.address().port
  const post = async (route, body) => {
    const response = await fetch(base + "/shelldock/api" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    const text = await response.text(); assert.equal(response.status, 200, route + " -> " + text); return JSON.parse(text)
  }
  const getJson = async route => { const response = await fetch(base + "/shelldock/api" + route); const text = await response.text(); assert.equal(response.status, 200, route + " -> " + text); return JSON.parse(text) }

  for (const name of [HOST_A, HOST_B]) {
    await post("/hosts/save", { name, address: "127.0.0.1", port: fixture.port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: {} })
  }
  assert.equal((await getJson("/bootstrap")).hosts.length, 2)

  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 }, acceptDownloads: true })
  const page = await context.newPage()
  page.on("pageerror", error => errors.push(error.stack || String(error)))
  const network = { disconnect: [], hostCancel: [], transferCancel: [], hostConnect: [] }
  page.on("request", request => {
    try {
      const pathname = new URL(request.url()).pathname
      if (request.method() !== "POST") return
      if (pathname === "/shelldock/api/hosts/disconnect") network.disconnect.push(request.postDataJSON())
      if (pathname === "/shelldock/api/hosts/cancel") network.hostCancel.push(request.postDataJSON())
      if (pathname === "/shelldock/api/hosts/connect") network.hostConnect.push(request.postDataJSON())
      if (pathname === "/shelldock/api/transfers/cancel") network.transferCancel.push(request.postDataJSON())
    } catch {}
  })
  await page.goto(base)
  await page.evaluate(() => window.__harness.start())
  await page.locator("[data-testid=open-shelldock]").waitFor({ timeout: 20000 })
  await page.locator("[data-testid=open-shelldock]").click()
  await page.locator("[data-testid=workspace-grid]").waitFor({ timeout: 20000 })

  const quick = name => page.locator(".sd-quick [role=option][data-kind=host]", { hasText: name })
  const tabRole = page.locator(".sd-session-connect [role=tab]")
  const tabWraps = page.locator(".sd-session-connect .sd-session-tab")
  const activeTab = page.locator(".sd-session-connect [role=tab][aria-selected=true]")
  const tabFor = title => tabRole.filter({ hasText: title })
  const closeButton = title => page.locator(".sd-session-connect .sd-tab-close[aria-label=\"关闭会话标签 " + title + "\"]")
  const splitRoot = page.locator("[data-testid=terminal-split]")
  const splitPanes = () => splitRoot.locator(".sd-split-pane")
  const splitButton = title => page.locator(".sd-session-connect .sd-tab-split[aria-label=\"与当前终端分屏对比 " + title + "\"]")
  const cancelSplitButton = title => page.locator(".sd-session-connect .sd-tab-split[aria-label=\"取消与当前终端分屏 " + title + "\"]")

  const waitDeep = async (read, expected, label, limit = 350) => {
    let last
    await until(async () => {
      last = await read()
      try { assert.deepEqual(last, expected); return true } catch { return false }
    }, label, limit, 80)
    assert.deepEqual(last, expected, label)
  }
  const sessionIds = async () => (await getJson("/sessions")).sessions.map(item => item.sessionId).sort()
  const terminalList = async () => (await getJson("/terminal/list")).terminals
  const openTerminalIds = async () => (await terminalList()).filter(t => t.state === "open").map(t => t.terminalId).sort()
  const transferList = async () => (await getJson("/transfers/list")).transfers
  const transferByName = async name => (await transferList()).find(t => t.name === name)
  const snapshot = id => getJson("/terminal/snapshot?id=" + encodeURIComponent(id))
  const normalized = text => text.replace(/\s+/g, " ").trim()
  const tabInfo = async title => {
    const tab = tabFor(title)
    const parts = await tab.locator(".sd-tab-label, .sd-state-label, .sd-unread").allInnerTexts()
    return {
      text: parts.map(normalized).join(" "),
      selected: await tab.getAttribute("aria-selected"),
      unread: (await tab.locator(".sd-unread").count()) ? await tab.locator(".sd-unread").getAttribute("aria-label") : null,
    }
  }
  const waitConnectedTab = async (title, selected, limit = 450) => {
    await until(async () => {
      if ((await tabFor(title).count()) !== 1) return false
      const info = await tabInfo(title)
      return info.selected === String(selected) && info.text.includes("已连接") && !info.text.includes("连接中") && info.text.includes(title)
    }, "tab " + title + " is connected and selected=" + selected, limit, 100)
    return tabInfo(title)
  }

  await until(async () => (await quick(HOST_A).count()) === 1 && (await quick(HOST_B).count()) === 1, "both saved fixture hosts appear in quick connect")

  const promptText = "tester@tester-box"
  const paneLines = async pane => (await pane.locator(".xd-term-line").allInnerTexts()).map(line => line.replace(/\u00a0/g, " ").trim())
  const waitPanePrompt = pane => until(async () => (await paneLines(pane)).some(line => line.includes(promptText)), "terminal prompt ready in pane", 350, 100)
  const typeInPane = async (pane, command, expectedLine, label) => {
    await pane.locator(".xd-term-screen").waitFor({ state: "visible", timeout: 15000 })
    await waitPanePrompt(pane)
    await pane.locator(".xd-term-screen").click()
    await page.keyboard.type(command, { delay: 15 })
    await page.keyboard.press("Enter")
    await until(async () => (await paneLines(pane)).some(line => line === expectedLine), label || ("terminal reply to " + command), 250, 80)
  }
  const singlePane = () => page.locator(".xd-term").first()
  const waitSplit = (primaryTitle, compareTitle, label) => until(async () => {
    if ((await splitRoot.count()) !== 1) return false
    const labels = await splitPanes().evaluateAll(els => els.map(el => el.getAttribute("aria-label") || ""))
    return labels.length === 2 && labels[0] === "主终端 · " + primaryTitle && labels[1] === "对比终端 · " + compareTitle
  }, label, 250, 100)
  const waitPaneLabels = async (primaryTitle, compareTitle, label) => {
    await until(async () => {
      if ((await splitRoot.count()) !== 1) return false
      const labels = await splitPanes().evaluateAll(els => els.map(el => el.getAttribute("aria-label")))
      return labels.length === 2 && labels[0] === "主终端 · " + primaryTitle && labels[1] === "对比终端 · " + compareTitle
    }, label || "split primary/compare labels", 300, 100)
    await waitPanePrompt(splitPanes().nth(0))
    await waitPanePrompt(splitPanes().nth(1))
  }
  const activeElementInfo = () => page.evaluate(() => {
    const el = document.activeElement
    return { tag: el?.tagName || null, role: el?.getAttribute?.("role") || null, label: el?.getAttribute?.("aria-label") || null, inManager: Boolean(el?.closest?.("[role=dialog][aria-label='连接管理器']")), inTerminal: Boolean(el?.closest?.(".xd-term")), inNewTab: Boolean(el?.closest?.(".sd-session-tab")), inSessionConnect: Boolean(el?.closest?.(".sd-session-connect")), text: (el?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80) }
  })

  // (1) Defaults in the real options center, then enable SSH tab-close confirmation in the UI.
  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseWindow"], true)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseSession"], false)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.autoSelectNewTab"], true)
  const openLayoutSettings = async () => {
    await page.getByRole("button", { name: "选项中心", exact: true }).click()
    const settingsDialog = page.getByRole("dialog", { name: "选项中心" })
    await settingsDialog.waitFor({ state: "visible", timeout: 5000 })
    await settingsDialog.locator("#sd-tab-layout").click()
    return settingsDialog
  }
  const saveSettings = async (settingsDialog, expected, label) => {
    await settingsDialog.getByRole("button", { name: "应用并保存", exact: true }).click()
    await until(async () => {
      const values = (await getJson("/bootstrap")).settings.values
      return Object.keys(expected).every(key => values[key] === expected[key])
    }, label || "settings persisted", 180, 80)
    await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "saved confirmation message", 120, 80)
  }
  const closeSettings = async settingsDialog => {
    await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
    await settingsDialog.waitFor({ state: "detached", timeout: 5000 })
  }
  const toggleAutoSelect = async enabled => {
    const dialog = await openLayoutSettings()
    const sw = dialog.getByRole("switch", { name: "新会话自动选中标签", exact: true })
    if ((await sw.isChecked()) !== enabled) await sw.click()
    assert.equal(await sw.isChecked(), enabled)
    await saveSettings(dialog, { "layout.autoSelectNewTab": enabled }, "autoSelect setting persisted " + enabled)
    await closeSettings(dialog)
  }
  const toggleConfirmSession = async enabled => {
    const dialog = await openLayoutSettings()
    const sw = dialog.getByRole("switch", { name: "关闭 SSH 会话标签前确认", exact: true })
    if ((await sw.isChecked()) !== enabled) await sw.click()
    assert.equal(await sw.isChecked(), enabled)
    await saveSettings(dialog, { "layout.confirmCloseSession": enabled }, "confirmCloseSession setting persisted " + enabled)
    await closeSettings(dialog)
  }
  let settingsDialog = await openLayoutSettings()
  const winSwitch = settingsDialog.getByRole("switch", { name: "关闭主窗口前确认活动会话" })
  const sessionSwitch = settingsDialog.getByRole("switch", { name: "关闭 SSH 会话标签前确认" })
  assert.equal(await winSwitch.isChecked(), true, "confirmCloseWindow defaults on in the options UI")
  assert.equal(await sessionSwitch.isChecked(), false, "confirmCloseSession defaults off in the options UI")
  await sessionSwitch.click()
  assert.equal(await sessionSwitch.isChecked(), true)
  await saveSettings(settingsDialog, { "layout.confirmCloseSession": true, "layout.confirmCloseWindow": true }, "tab-close confirmation enabled and persisted")
  console.log("PASS SET-05 defaults and preference: real options center defaults (window=true, session=false, autoSelect=true); enabling SSH tab-close confirmation persists true")

  // (2) WS-11/2: the right-column resize slider is a real keyboard-operated, persisted non-drag control (the sibling covers the other three sliders).
  const layoutButton = page.getByRole("button", { name: "布局与尺寸", exact: true })
  await closeSettings(settingsDialog)
  await layoutButton.click()
  const layoutPanel = page.locator("#sd-layout-panel")
  await until(async () => layoutPanel.isVisible(), "layout panel is visible for WS-11/2", 120, 60)
  const layoutBefore = (await getJson("/bootstrap")).layout.value
  assert.equal(layoutBefore.leftWidth, 280)
  assert.equal(layoutBefore.monitorHeight, 190)
  assert.equal(layoutBefore.terminalHeight, 380)
  const rightSlider = layoutPanel.getByRole("slider", { name: "调整右栏宽度", exact: true })
  assert.equal(await rightSlider.getAttribute("step"), "10")
  await rightSlider.focus()
  await page.keyboard.press("Home")
  const rightMin = Number(await rightSlider.getAttribute("min"))
  const rightStep = Number(await rightSlider.getAttribute("step"))
  const rightExpected = rightMin + rightStep
  await until(async () => (await getJson("/bootstrap")).layout.value.toolsDockWidth === rightMin, "toolsDockWidth slider Home commits its minimum to SQLite", 150, 80)
  await page.keyboard.press("ArrowRight")
  await until(async () => (await getJson("/bootstrap")).layout.value.toolsDockWidth === rightExpected, "toolsDockWidth slider ArrowRight commits min+step to SQLite", 150, 80)
  const afterRight = (await getJson("/bootstrap")).layout.value
  assert.equal(afterRight.leftWidth, layoutBefore.leftWidth, "rightWidth keyboard resize must not move the left separator width")
  assert.equal(afterRight.monitorHeight, layoutBefore.monitorHeight, "rightWidth keyboard resize must not change monitor height")
  assert.equal(afterRight.terminalHeight, layoutBefore.terminalHeight, "rightWidth keyboard resize must not change terminal height")
  assert.equal(normalized(await rightSlider.locator("xpath=ancestor::label[1]").innerText()), "右栏宽度 " + rightExpected + " DIP")
  await layoutPanel.getByRole("button", { name: "全部恢复默认", exact: true }).click()
  await until(async () => {
    const v = (await getJson("/bootstrap")).layout.value
    return v.toolsDockWidth === layoutBefore.toolsDockWidth && v.leftWidth === layoutBefore.leftWidth && v.monitorHeight === layoutBefore.monitorHeight && v.terminalHeight === layoutBefore.terminalHeight
  }, "reset restores all four layout sizes including toolsDockWidth", 180, 80)
  await layoutButton.click()
  await until(async () => !(await layoutPanel.isVisible()), "layout panel closes again", 100, 60)
  console.log("PASS WS-11/2 right-column resize: toolsDockWidth range slider is keyboard operable (Home then ArrowRight), commits exactly min+step to SQLite without changing the other three sizes, updates its DIP output and resets with all four sizes")

  // (3) Establish two real SSH sessions and a split comparison (primary B, compare A).
  await quick(HOST_A).dblclick()
  const trust = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" })
  await trust.waitFor({ state: "visible", timeout: 15000 })
  await trust.getByRole("button", { name: /核对无误，信任并连接/ }).click()
  await waitConnectedTab(HOST_A, true)
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
  const sA = (await getJson("/sessions")).sessions[0].sessionId
  const tA = (await terminalList()).find(t => t.sessionId === sA && t.state === "open")
  assert.ok(tA && tA.terminalId, "A has an open terminal")
  await waitPanePrompt(singlePane())
  await quick(HOST_B).dblclick()
  await waitConnectedTab(HOST_B, true)
  assert.equal(await page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" }).count(), 0, "B uses the already trusted address:port")
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
  const sB = (await getJson("/sessions")).sessions.map(x => x.sessionId).find(id => id !== sA)
  let tB = null
  await until(async () => {
    const open = (await terminalList()).filter(t => t.state === "open")
    tB = open.find(t => t.sessionId === sB)
    return open.length === 2 && open.some(t => t.terminalId === tA.terminalId) && Boolean(tB)
  }, "both sessions have open terminals", 200, 100)
  await waitPanePrompt(singlePane())
  assert.equal(fixture.state.accepted, 2)
  assert.equal(fixture.state.connected, 2)
  // With B active, split compares A in the secondary pane.
  await splitButton(HOST_A).click()
  await waitPaneLabels(HOST_B, HOST_A, "split opens primary B compare A")
  assert.equal(await activeTab.innerText().then(x => x.includes(HOST_B)), true)
  console.log("PASS split setup: two real SSH sessions and their terminals are connected; comparison mode shows primary B beside compare A")

  // (4) Fill both global transfer slots: A upload RUNNING + B download RUNNING (real fastGet stalled after its first 32KiB chunk).
  const payload = Buffer.from("stage01 mixed-direction transfer payload\n").toString("base64")
  const upload = async (sessionId, name) => (await post("/transfers/upload", { sessionId, name, dataBase64: payload, remoteDir: "." })).transfer
  const download = async (sessionId, remotePath) => (await post("/transfers/download", { sessionId, remotePath })).transfer
  const a1 = await upload(sA, "hold-a-1.bin")
  await until(async () => {
    const rec = await transferByName("hold-a-1.bin")
    return rec && rec.state === "running" && fixture.state.pendingWrites.some(e => e.name === "hold-a-1.bin" && !e.aborted)
  }, "first upload running and holding a real SFTP WRITE", 250, 80)
  const dlB = await download(sB, DL_B)
  assert.equal(dlB.direction, "download")
  assert.equal(dlB.name, DL_B)
  await until(async () => {
    const rec = await transferByName(DL_B)
    const reads = fixture.state.downloadReads.filter(e => e.name === DL_B)
    return rec && rec.state === "running" && rec.transferred > 0 && rec.transferred < rec.size && rec.size === DL_SIZE && reads.some(e => e.offset === 0) && reads.some(e => e.offset > 0) && fixture.state.pendingReads.some(e => e.name === DL_B)
  }, "download fastGet is running past transferred>0 and stalled on a real unsanswered READ", 350, 80)
  const dlBRecRunning = await transferByName(DL_B)
  const dlBReads = fixture.state.downloadReads.filter(e => e.name === DL_B)
  const dlBCtx = dlBReads[0].ctx
  assert.equal(dlBReads[0].offset, 0)
  assert.equal(dlBReads[0].answered, true, "fastGet received exactly one full offered chunk")
  assert.ok(dlBRecRunning.transferred >= 32768 && dlBRecRunning.transferred < DL_SIZE, "reported download progress is partial: " + JSON.stringify(dlBRecRunning))
  const a2 = await upload(sA, "hold-a-2.bin")
  const b1 = await upload(sB, "hold-b-1.bin")
  const dlA = await download(sA, DL_A)
  assert.equal(dlA.direction, "download")
  await until(async () => {
    const states = await transferList()
    const get = name => states.find(x => x.name === name)?.state
    return get("hold-a-1.bin") === "running" && get(DL_B) === "running" && get("hold-a-2.bin") === "queued" && get("hold-b-1.bin") === "queued" && get(DL_A) === "queued"
  }, "two slots running and three transfers queued across both sessions and both directions", 200, 80)
  assert.equal(fixture.state.pendingWrites.length, 1, "only the running upload has a held sftp WRITE")
  const heldA1 = fixture.state.pendingWrites.find(e => e.name === "hold-a-1.bin")
  assert.equal(fixture.state.downloadReads.filter(e => e.name === DL_A).length, 0, "queued download has not opened or read from a channel yet")
  await typeInPane(splitPanes().nth(0), "whoami", "tester", "primary B whoami answers before any close")
  assert.equal(await page.locator(".xd-term .xd-term-screen").count(), 2)
  console.log("PASS prefilled mixed queue: global concurrency 2; A upload running, B download running with partial real progress, A upload/B upload/A download queued; primary B terminal answers")

  // (5) SET-05/2 preserve on cancel: opening/closing confirmation must not stop sessions, split panes, or the two running transfers.
  const runningSnapshot = async () => (await transferList()).map(t => ({ ...t })).sort((a, b) => a.name.localeCompare(b.name))
  const readTransferState = async () => ({
    sessions: await sessionIds(),
    openTerminals: await openTerminalIds(),
    transfers: await runningSnapshot(),
    tabs: await tabRole.allInnerTexts(),
    selected: await activeTab.innerText(),
    paneLabels: await splitPanes().evaluateAll(els => els.map(el => el.getAttribute("aria-label"))),
    screens: await page.locator(".xd-term .xd-term-screen").count(),
    held: fixture.state.pendingWrites.filter(e => !e.aborted).map(e => ({ name: e.name, reqid: e.reqid, remotePath: e.remotePath, size: e.size, ctxClosed: e.ctx.closed })),
    pendingReadIds: fixture.state.pendingReads.filter(e => e.name === DL_B).map(e => e.reqid),
    downloadAborted: dlBReads.map(e => ({ reqid: e.reqid, offset: e.offset, aborted: e.aborted })),
    dlCtxClosed: dlBCtx.closed,
    a1CtxClosed: heldA1.ctx.closed,
    network: { disconnect: network.disconnect.length, hostCancel: network.hostCancel.length, transferCancel: network.transferCancel.length },
  })
  const beforeCancelClose = await readTransferState()
  assert.equal(beforeCancelClose.held.length, 1)
  assert.equal(beforeCancelClose.downloadAborted.every(e => e.aborted === false), true)
  const tBSeqBefore = (await snapshot(tB.terminalId)).seq
  const tASeqBeforePreserve = (await snapshot(tA.terminalId)).seq
  await closeButton(HOST_B).click()
  const confirmPreserve = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirmPreserve.waitFor({ state: "visible", timeout: 5000 })
  const preserveText = normalized(await confirmPreserve.innerText())
  const preserveExpected = "关闭活动会话？ 确认后断开「" + HOST_B + "」并关闭此标签；将停止该会话的 2 个排队或进行中的传输并清理句柄；其它会话、标签和已保存连接不受影响。取消不会改动该会话。 默认聚焦取消 取消 断开并关闭"
  assert.equal(preserveText, preserveExpected, "dialog reports the target session's exact queued+running count 2 and no other session's transfers")
  await sleep(300)
  assert.deepEqual(await readTransferState(), beforeCancelClose, "merely opening the dialog must have zero effect")
  await confirmPreserve.getByRole("button", { name: "取消", exact: true }).click()
  await confirmPreserve.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已取消，会话保持连接。" }).waitFor({ timeout: 5000 })
  await sleep(350)
  assert.deepEqual(await readTransferState(), beforeCancelClose, "cancel keeps both tabs, the active selection, both split panes, both terminals, both sessions and all five transfer records/handles unchanged")
  assert.equal(network.disconnect.length, 0)
  assert.equal(network.hostCancel.length, 0)
  assert.equal(network.transferCancel.length, 0)
  assert.ok((await snapshot(tB.terminalId)).seq >= tBSeqBefore)
  await typeInPane(splitPanes().nth(0), "whoami", "tester", "primary B still answers whoami after cancelling close")
  const tAAfterCancel = await snapshot(tA.terminalId)
  const tBAfterCancel = await snapshot(tB.terminalId)
  assert.ok(tBAfterCancel.seq > tBSeqBefore && tBAfterCancel.buffer.includes("whoami"), "typing in primary after cancel reaches B terminal")
  assert.equal(tAAfterCancel.seq, tASeqBeforePreserve, "typing in primary after cancel sends no bytes to the compare A terminal")
  assert.deepEqual(await splitPanes().evaluateAll(els => els.map(el => el.getAttribute("aria-label"))), ["主终端 · " + HOST_B, "对比终端 · " + HOST_A], "split remains primary B beside compare A")
  console.log("PASS SET-05/2 cancel preserve: dialog counts only B's 2 transfers; cancel produces zero state/transfer/channel/network change; split B/A and both sessions remain intact and B still runs whoami")

  // (6) Confirm close: only B is disconnected/cancelled; its running download channel is torn down; queued transfers for A keep their place and one is promoted.
  const tAId = tA.terminalId
  const tBId = tB.terminalId
  const tASeqBeforeClose = (await snapshot(tAId)).seq
  await closeButton(HOST_B).click()
  const confirmTarget = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirmTarget.waitFor({ state: "visible", timeout: 5000 })
  assert.ok(normalized(await confirmTarget.innerText()).startsWith(preserveExpected.split(" 取消")[0]), "reopened dialog copy/count still consistent")
  await confirmTarget.getByRole("button", { name: "断开并关闭", exact: true }).click()
  await confirmTarget.waitFor({ state: "detached", timeout: 5000 })
  await until(async () => {
    const ids = await sessionIds()
    return ids.length === 1 && ids[0] === sA && network.disconnect.length === 1 && (await tabRole.count()) === 1 && (await splitRoot.count()) === 0
  }, "confirm disconnects only B, removes its tab, clears its split and keeps A", 250, 80)
  await waitConnectedTab(HOST_A, true)
  assert.deepEqual(network.disconnect, [{ sessionId: sB }], "exactly one disconnect API request, for B's session")
  assert.equal(network.hostCancel.length, 0)
  assert.equal(network.transferCancel.length, 0, "session close cancels through the service without UI transfer-cancel calls")
  await singlePane().locator(".xd-term-screen").waitFor({ state: "visible", timeout: 15000 })
  assert.equal(await page.locator(".xd-term .xd-term-screen").count(), 1, "only A's single terminal remains after split partner B closes")
  await typeInPane(singlePane(), "pwd", HOME, "A terminal still runs pwd after B closes")
  const aSnapAfterClose = await snapshot(tAId)
  assert.ok(aSnapAfterClose.seq > tASeqBeforeClose && aSnapAfterClose.buffer.includes("/home/tester"))
  const termAfterBClose = await terminalList()
  assert.equal(termAfterBClose.find(t => t.terminalId === tAId).state, "open")
  assert.equal(termAfterBClose.find(t => t.terminalId === tBId).state, "closed", "B terminal is closed with its session")
  assert.equal(await activeTab.innerText().then(x => x.includes(HOST_A)), true)
  await until(async () => {
    const recs = await transferList()
    const get = name => recs.find(x => x.name === name)
    const bDl = get(DL_B), bUpload = get("hold-b-1.bin"), a2Live = get("hold-a-2.bin")
    return bDl?.state === "cancelled" && bUpload?.state === "cancelled" && a2Live?.state === "running" && fixture.state.pendingWrites.some(e => e.name === "hold-a-2.bin" && !e.aborted)
  }, "B's running download and queued upload cancel; A's next queued upload is promoted and holds its own WRITE", 350, 80)
  const recsAfter = await transferList()
  const byName = name => recsAfter.find(x => x.name === name)
  assert.deepEqual(Object.fromEntries(recsAfter.map(x => [x.name, x.state])), { "hold-a-1.bin": "running", "hold-a-2.bin": "running", [DL_B]: "cancelled", "hold-b-1.bin": "cancelled", [DL_A]: "queued" })
  const dlBCancelled = byName(DL_B)
  assert.ok(dlBCancelled.transferred > 0 && dlBCancelled.transferred < dlBCancelled.size, "cancelled download retained its partial progress evidence")
  assert.equal(dlBCancelled.size, DL_SIZE)
  assert.equal(typeof dlBCancelled.finishedAt, "string")
  assert.equal(dlBCancelled.error, undefined)
  assert.equal(dlBCtx.closed, true, "download cancellation destroyed its real SFTP channel")
  assert.equal(fixture.state.pendingReads.filter(e => e.ctx === dlBCtx).length, 0, "no held READ remains for the cancelled download channel")
  assert.ok(dlBReads.length >= 2 && dlBReads.every(e => e.aborted === true), "every held read on the download channel was aborted by its close")
  assert.equal(byName("hold-b-1.bin").transferred, 0, "queued B upload was cancelled before it could write any bytes")
  assert.equal(byName("hold-b-1.bin").finishedAt !== undefined, true)
  const a1AfterB = byName("hold-a-1.bin")
  assert.equal(a1AfterB.state, "running")
  assert.equal(heldA1.aborted, false)
  assert.equal(heldA1.ctx.closed, false, "A's running upload channel must not be closed with B")
  const heldA2 = fixture.state.pendingWrites.find(e => e.name === "hold-a-2.bin")
  assert.ok(heldA2 && heldA2.aborted === false && heldA2.ctx !== heldA1.ctx && heldA2.ctx.closed === false, "promoted A2 is running on a separate live channel")
  assert.deepEqual(fixture.state.pendingWrites.map(e => e.name).sort(), ["hold-a-1.bin", "hold-a-2.bin"])
  assert.equal(fixture.state.pendingReads.length, 0)
  assert.equal(byName(DL_A).state, "queued", "the third queued A transfer stays queued behind the two running A transfers")
  assert.equal(fixture.state.downloadReads.filter(e => e.name === DL_A).length, 0, "queued A download never opened/read a channel")
  const cancelledResponse = await fetch(base + "/shelldock/api/transfers/download?id=" + encodeURIComponent(dlB.id))
  const cancelledBody = await cancelledResponse.text()
  assert.equal(cancelledResponse.status, 409, "cancelled download is not offered as ready: " + cancelledBody)
  assert.ok(cancelledBody.includes("TRANSFER_NOT_READY"), "download endpoint rejects cancelled transfer with TRANSFER_NOT_READY")
  assert.equal((await getJson("/bootstrap")).hosts.length, 2)
  assert.equal(records.size, 2, "saved hosts and credentials are preserved when a live session tab closes")
  console.log("PASS SET-05/2 confirm & mixed-direction cleanup: only B disconnects; B's running download retains partial progress >0<size, closes its real SFTP channel and marks all held reads aborted, and returns 409; B queued upload cancels at zero bytes; A's running upload stays live and the next A upload is promoted to a new channel while A's later download stays queued; saved hosts/credentials survive")

  // (7) SET-04/1 autoSelect off from the manager keyboard path with split open: Enter on row C in a held-auth connecting state and after completion must not steal selection or split.
  const savedCtoG = [HOST_C, HOST_D, HOST_E, HOST_F, HOST_G]
  for (const name of savedCtoG) {
    await post("/hosts/save", { name, address: "127.0.0.1", port: fixture.port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: {} })
  }
  assert.equal((await getJson("/bootstrap")).hosts.length, 7)
  assert.equal(records.size, 7)
  await until(async () => {
    for (const name of savedCtoG) if ((await quick(name).count()) !== 1) return false
    return true
  }, "all seven saved fixture hosts appear in quick connect after catalog sync", 220, 100)

  await quick(HOST_B).dblclick()
  await waitConnectedTab(HOST_B, true)
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
  const sB2 = (await getJson("/sessions")).sessions.map(x => x.sessionId).find(id => id !== sA)
  let tB2 = null
  await until(async () => {
    const open = (await terminalList()).filter(t => t.state === "open")
    tB2 = open.find(t => t.sessionId === sB2)
    return open.length === 2 && Boolean(tB2)
  }, "reconnected B has its new terminal and A's stays open", 200, 100)
  await waitPanePrompt(singlePane())
  assert.notEqual(sB2, sB)
  // Activate A, then split against the non-active connected B. Primary A, compare B.
  await tabFor(HOST_A).click()
  await until(async () => (await activeTab.innerText()).includes(HOST_A) && (await splitButton(HOST_B).count()) === 1, "A becomes active and B exposes a split toggle", 200, 80)
  await splitButton(HOST_B).click()
  await waitPaneLabels(HOST_A, HOST_B, "split primary A compare B before opening manager")
  await typeInPane(splitPanes().nth(0), "whoami", "tester", "primary A answers before manager connection")
  const sAState = await snapshot(tAId)
  const sB2State = await snapshot(tB2.terminalId)
  assert.equal(fixture.state.accepted, 3, "A, B original and B reconnection have authenticated")
  assert.equal(fixture.state.connected, 2)
  assert.equal(fixture.state.pendingAuths.length, 0)

  await toggleAutoSelect(false)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.autoSelectNewTab"], false)
  // First-use TOFU can legitimately add a retry request; assert no new request relative to the pre-manager baseline.
  const connectRequestsBeforeManager = network.hostConnect.length
  const managerOpenButton = page.locator(".sd-quick .sd-quick-head").getByRole("button", { name: "连接管理器", exact: true })
  let manager = page.getByRole("dialog", { name: "连接管理器" })
  const waitManagerMountedFocus = async phase => {
    await until(async () => { const focus = await activeElementInfo(); return focus.inManager && focus.tag === "BUTTON" && focus.label === "关闭连接管理器" }, phase + ": manager mount focuses its first control", 120, 50)
  }
  const waitManagerOpenerFocus = async phase => {
    await until(() => managerOpenButton.evaluate(el => document.activeElement === el), phase + ": exact triggering 连接管理器 button regains focus", 150, 50)
    const focus = await activeElementInfo()
    assert.equal(focus.tag, "BUTTON", phase + ": restored focus is the opener button, not BODY")
    assert.equal(focus.inManager, false, phase + ": unmounted manager row/control no longer holds focus")
    assert.equal(focus.inNewTab, false, phase + ": restored focus is not on a session tab button")
    assert.equal(focus.inSessionConnect, true, phase + ": restored focus is the quick-connect region opener")
    assert.equal(focus.inTerminal, false, phase + ": restored focus is not in a terminal")
    assert.equal(focus.text.includes("连接管理器"), true, phase + ": restored control is the original quick-connect opener, not 新建连接")
    assert.equal(await managerOpenButton.evaluate(el => el === document.activeElement), true, phase + ": element identity equals the triggering button")
    return focus
  }

  // Normal manager dismissal without a connection: both the explicit close button and Escape must restore the opener.
  await managerOpenButton.click()
  await manager.waitFor({ state: "visible", timeout: 5000 })
  await waitManagerMountedFocus("close button")
  await manager.getByRole("button", { name: "关闭连接管理器", exact: true }).click()
  await until(async () => (await manager.count()) === 0, "manager closes from its explicit close button", 120, 60)
  await waitManagerOpenerFocus("manager close button")
  await managerOpenButton.click()
  await manager.waitFor({ state: "visible", timeout: 5000 })
  await waitManagerMountedFocus("Escape")
  await page.keyboard.press("Escape")
  await until(async () => (await manager.count()) === 0, "manager cancels/closes on Escape", 120, 60)
  await waitManagerOpenerFocus("manager Escape")
  assert.equal(await manager.count(), 0)
  console.log("PASS SET-04/1 manager normal close/cancel: opening focuses its first control; explicit close and Escape both restore focus by identity to the triggering 连接管理器 button, not BODY, a removed row, or 新建连接")

  // Now reopen and exercise background connection completion with autoSelect off.
  await managerOpenButton.click()
  await manager.waitFor({ state: "visible", timeout: 5000 })
  await waitManagerMountedFocus("background connection")
  const closeAfterLabel = manager.locator("label").filter({ hasText: "连接后关闭" })
  const closeAfterBox = closeAfterLabel.locator("input[type=checkbox]")
  assert.equal(await closeAfterBox.count(), 1)
  assert.equal(await closeAfterBox.isChecked(), false, "连接后关闭 defaults off")
  assert.equal(await page.evaluate(() => localStorage.getItem("shelldock.manager.closeAfterConnect.v1")), null)
  await closeAfterBox.click()
  assert.equal(await closeAfterBox.isChecked(), true)
  assert.equal(await page.evaluate(() => localStorage.getItem("shelldock.manager.closeAfterConnect.v1")), "1")
  fixture.state.holdAuth = true
  const managerRow = name => manager.locator("tbody tr[role=row][data-kind=host]").filter({ hasText: name })
  const rowC = managerRow(HOST_C)
  await rowC.waitFor({ state: "visible", timeout: 5000 })
  await rowC.focus()
  await until(async () => (await rowC.getAttribute("aria-selected")) === "true", "row C receives keyboard selection before Enter", 80, 50)
  const rowCFocus = await activeElementInfo()
  assert.equal(rowCFocus.inManager, true)
  assert.equal(rowCFocus.tag, "TR")
  assert.equal(network.hostConnect.length, connectRequestsBeforeManager, "no connect request before Enter")
  await page.keyboard.press("Enter")
  await until(async () => fixture.state.pendingAuths.length === 1 && fixture.state.pendingAuths[0].client && fixture.state.pendingAuths[0].aborted === false, "Enter on manager row C creates a real connecting attempt held at password auth", 250, 80)
  const pendingC = fixture.state.pendingAuths[0]
  await until(async () => (await tabRole.count()) === 3, "connecting C appears as a third tab while password auth is still pending", 150, 80)
  const cPending = await tabInfo(HOST_C)
  assert.deepEqual(cPending, { text: HOST_C + " 连接中 ●", selected: "false", unread: "后台新标签，未读，正在连接" })
  assert.deepEqual(await tabInfo(HOST_A), { text: HOST_A + " 已连接", selected: "true", unread: null })
  assert.equal(await manager.isVisible(), true, "manager stays open while C is still connecting")
  const focusPending = await activeElementInfo()
  assert.equal(focusPending.inManager, true, "creating the connecting C tab does not pull focus out of the manager")
  assert.equal(focusPending.inNewTab, false)
  assert.equal(focusPending.inTerminal, false)
  assert.equal(focusPending.tag, "TR", "focus remains on the manager row that the user activated")
  assert.equal(await activeTab.innerText().then(t => t.includes(HOST_A)), true)
  await waitPaneLabels(HOST_A, HOST_B, "split A/B untouched while C connecting in background")
  assert.equal(await cancelSplitButton(HOST_B).getAttribute("aria-pressed"), "true")
  assert.deepEqual(await openTerminalIds(), [tAId, tB2.terminalId].sort(), "background connecting C creates no terminal")
  assert.deepEqual(await sessionIds(), [sA, sB2].sort(), "pending auth is not a session")
  assert.equal(fixture.state.connected, 2)
  assert.equal(fixture.state.clients, 3, "A, B and pending C TCP clients")
  assert.equal(network.hostConnect.length, connectRequestsBeforeManager + 1, "Enter produced exactly one new connect attempt")
  assert.equal(fixture.state.heldAuth, 1)
  console.log("PASS SET-04/1 manager keyboard off (connecting): Enter activates row C, real password auth is held pending; C gets a background unread connecting tab, A stays selected, split A/B remains, no terminal/session for C, and focus remains on the activated manager row")

  const releasedC = fixture.releaseAuth()
  assert.equal(releasedC, 1)
  await until(async () => (await manager.count()) === 0, "manager auto-closes after C successfully connects", 250, 100)
  const cDone = await waitConnectedTab(HOST_C, false)
  assert.equal(cDone.unread, "后台新标签，未读，已完成连接")
  assert.equal(cDone.text, HOST_C + " 后台已连接 ●")
  assert.equal((await tabRole.count()), 3)
  await until(async () => (await sessionIds()).length === 3, "C session exists after auth release", 220, 100)
  const sC = (await getJson("/sessions")).sessions.map(x => x.sessionId).find(id => ![sA, sB2].includes(id))
  assert.ok(sC)
  assert.equal((await activeTab.innerText()).includes(HOST_A), true, "autoSelect off: C completion leaves A selected")
  assert.equal(await closeAfterBox.count(), 0)
  assert.equal(await page.evaluate(() => localStorage.getItem("shelldock.manager.closeAfterConnect.v1")), "1", "连接后关闭 persists after successful auto-close")
  assert.deepEqual(await openTerminalIds(), [tAId, tB2.terminalId].sort(), "autoSelect off: background C gets no terminal and A/B terminals stay open")
  await waitPaneLabels(HOST_A, HOST_B, "split A/B untouched after background C connected")
  assert.equal(await cancelSplitButton(HOST_B).getAttribute("aria-pressed"), "true", "B still marked as active comparison")
  assert.equal(await splitButton(HOST_C).getAttribute("aria-pressed"), "false", "C exposes an unpressed split control once it is a non-active connected tab")
  assert.equal(await tabInfo(HOST_C).then(x => x.unread), "后台新标签，未读，已完成连接", "C remains unread while A stays selected")
  const focusAfterManager = await waitManagerOpenerFocus("background C auto-close")
  assert.equal(focusAfterManager.inNewTab, false, "auto-closing the manager focuses the original opener, never the newly connected background C tab")
  assert.equal(focusAfterManager.inTerminal, false, "background connection restores opener focus instead of forcing it into a terminal")
  assert.equal((await activeTab.innerText()).includes(HOST_A), true, "restored opener focus does not change A as the active selection")
  assert.deepEqual(await openTerminalIds(), [tAId, tB2.terminalId].sort(), "restored opener focus leaves the original A/B terminals open and unmodified")
  await waitPaneLabels(HOST_A, HOST_B, "split A/B retained while opener focus is restored after background C completion")
  // Verify with real keyboard input that the still-open comparison view routes to its original primary A, not C or compare B.
  await typeInPane(splitPanes().nth(0), "pwd", HOME, "primary A still answers pwd after background C connected")
  const sAAfterC = await snapshot(tAId)
  const sB2AfterC = await snapshot(tB2.terminalId)
  assert.ok(sAAfterC.seq > sAState.seq && sAAfterC.buffer.includes("pwd"), "input reaches original primary A terminal")
  assert.equal(sB2AfterC.seq, sB2State.seq, "comparison B receives no input")
  const cOpen = (await terminalList()).find(t => t.sessionId === sC && t.state === "open")
  assert.equal(cOpen, undefined, "C terminal is still not lazily opened")
  assert.deepEqual(await sessionIds(), [sA, sB2, sC].sort())
  console.log("PASS SET-04/1 manager off after completion: manager auto-closes and keeps choice in localStorage; C is connected/background/unread with no terminal, A remains selected, split stays primary A + compare B; keyboard focus returns by element identity to the original 连接管理器 opener (not BODY, manager row, new tab, terminal or 新建连接), and keyboard pwd still routes only to original primary A")

  // Leave split for the next scenarios; B remains connected and non-active.
  await cancelSplitButton(HOST_B).click()
  await until(async () => (await splitRoot.count()) === 0 && (await page.locator(".xd-term .xd-term-screen").count()) === 1, "split closes back to single A terminal", 150, 80)
  await waitPanePrompt(singlePane())

  // (8) SET-04/1 autoSelect on from manager mouse double-click: D is immediately selected while connecting and stays selected/foreground after auth release.
  await toggleAutoSelect(true)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.autoSelectNewTab"], true)
  await managerOpenButton.click()
  manager = page.getByRole("dialog", { name: "连接管理器" })
  await manager.waitFor({ state: "visible", timeout: 5000 })
  const dblBox = manager.locator("label").filter({ hasText: "连接后关闭" }).locator("input[type=checkbox]")
  assert.equal(await dblBox.isChecked(), true, "reopening manager restores persisted 连接后关闭")
  // Confirm fixture still holds auth and no pending object from C remains.
  assert.equal(fixture.state.pendingAuths.length, 0)
  const heldAuthBeforeD = fixture.state.heldAuth
  const rowDName = manager.locator("tbody tr[role=row][data-kind=host]", { hasText: HOST_D }).getByRole("button", { name: HOST_D, exact: true })
  assert.equal(await rowDName.count(), 1)
  const connectRequestsBeforeD = network.hostConnect.length
  await rowDName.dblclick()
  await until(async () => fixture.state.pendingAuths.length === 1 && fixture.state.pendingAuths[0].aborted === false, "double-clicking host D connects via real pending auth", 250, 80)
  const pendingD = fixture.state.pendingAuths[0]
  assert.equal(fixture.state.heldAuth, heldAuthBeforeD + 1, "double-click on one host produces exactly one held authentication attempt (in-flight reuse guard)")
  assert.equal(network.hostConnect.length, connectRequestsBeforeD + 1, "double-click issues exactly one connect API request")
  assert.equal(network.hostCancel.length, 0)
  await until(async () => (await tabRole.count()) === 4, "new D tab appears while connecting", 150, 80)
  const dPendingActual = await tabInfo(HOST_D)
  assert.equal(dPendingActual.text, HOST_D + " 连接中", "autoSelect on selects D immediately while connecting")
  assert.equal(dPendingActual.selected, "true")
  assert.equal(dPendingActual.unread, null)
  assert.deepEqual(await tabInfo(HOST_A), { text: HOST_A + " 已连接", selected: "false", unread: null })
  assert.equal(await manager.isVisible(), true)
  assert.equal(await activeElementInfo().then(x => x.inManager), true, "connecting D did not focus outside the open manager")
  assert.deepEqual(await sessionIds(), [sA, sB2, sC].sort(), "pending D is not yet a session")
  assert.deepEqual(await openTerminalIds(), [tAId, tB2.terminalId].sort(), "pending D has no terminal yet")
  assert.equal(fixture.state.connected, 3)
  assert.equal(fixture.state.clients, 4)
  const releasedD = fixture.releaseAuth()
  assert.equal(releasedD, 1)
  await until(async () => (await manager.count()) === 0, "manager auto-closes after D connects", 250, 100)
  const dDone = await waitConnectedTab(HOST_D, true)
  assert.equal(dDone.unread, null)
  assert.equal(dDone.text, HOST_D + " 已连接")
  await page.locator(".sd-toast").filter({ hasText: "已连接 " + HOST_D }).waitFor({ timeout: 5000 })
  await until(async () => (await sessionIds()).length === 4, "D session exists", 220, 100)
  const sD = (await getJson("/sessions")).sessions.map(x => x.sessionId).find(id => ![sA, sB2, sC].includes(id))
  const focusAfterD = await waitManagerOpenerFocus("foreground D auto-close")
  assert.equal(focusAfterD.inNewTab, false, "foreground D completion restores the opener rather than focusing its selected tab")
  assert.equal(focusAfterD.inTerminal, false, "foreground D completion restores the opener rather than forcing terminal focus")
  let tD = null
  await until(async () => {
    const open = (await terminalList()).filter(t => t.state === "open")
    tD = open.find(t => t.sessionId === sD)
    return open.length === 3 && Boolean(tD)
  }, "foreground D opens its own terminal while A, B remain open", 250, 100)
  await singlePane().locator(".xd-term-screen").waitFor({ state: "visible", timeout: 20000 })
  await waitPanePrompt(singlePane())
  assert.equal((await activeTab.innerText()).includes(HOST_D), true)
  await waitConnectedTab(HOST_C, false)
  assert.equal((await tabInfo(HOST_C)).unread, "后台新标签，未读，已完成连接", "older background C keeps its unread state")
  assert.equal(fixture.state.accepted, 5, "A, B, B reconnect, C, D authenticated")
  assert.equal(fixture.state.connected, 4)
  assert.equal(fixture.state.pendingAuths.length, 0)
  console.log("PASS SET-04/1 autoSelect on from manager double-click: one in-flight connection only; D selected immediately with unread cleared; after release it is foreground connected with a new terminal and success toast, manager auto-close restores focus to the original 连接管理器 opener, while older C stays background unread and no existing terminal is killed")

  // (9) SET-05/1 connecting-state confirmation: cancel keeps the connecting tab and pending handshake; confirm cancels via /hosts/cancel and closes only it.
  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseSession"], true)
  fixture.state.holdAuth = true
  const rowEFocus = await tabInfo(HOST_D)
  await quick(HOST_E).dblclick()
  await until(async () => fixture.state.pendingAuths.length === 1 && fixture.state.pendingAuths[0].aborted === false, "E quick connect creates a real pending password authentication", 250, 80)
  const pendingE = fixture.state.pendingAuths[0]
  await until(async () => (await tabRole.count()) === 5, "E connecting tab appears", 150, 80)
  const ePending = await tabInfo(HOST_E)
  assert.deepEqual(ePending, { text: HOST_E + " 连接中", selected: "true", unread: null })
  assert.equal(await manager.count(), 0)
  const sessionsBeforeE = await sessionIds()
  const openBeforeE = await openTerminalIds()
  const connectedBeforeE = fixture.state.connected
  const clientsBeforeE = fixture.state.clients
  const acceptedBeforeE = fixture.state.accepted
  assert.equal(connectedBeforeE, 4)
  assert.equal(clientsBeforeE, 5)
  assert.equal(sessionsBeforeE.length, 4)
  await closeButton(HOST_E).click()
  let confirmConnecting = page.getByRole("alertdialog", { name: "取消正在进行的连接？" })
  await confirmConnecting.waitFor({ state: "visible", timeout: 5000 })
  const connectingCopy = normalized(await confirmConnecting.innerText())
  const connectingNoTransfer = "确认后停止连接「" + HOST_E + "」并关闭此标签；该会话的传输与句柄会被停止并清理；其它会话、标签和已保存连接不受影响。取消不会改动该会话。"
  assert.equal(connectingCopy, "取消正在进行的连接？ " + connectingNoTransfer + " 默认聚焦取消 取消 取消连接")
  assert.equal(network.hostCancel.length, 0, "opening cancel-connecting dialog sends no API call")
  await confirmConnecting.getByRole("button", { name: "取消", exact: true }).click()
  await confirmConnecting.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已取消，会话保持连接。" }).waitFor({ timeout: 5000 })
  await sleep(300)
  assert.equal(pendingE.aborted, false, "cancel dialog leaves the pending SSH authentication intact")
  assert.equal(fixture.state.pendingAuths.length, 1)
  assert.equal(fixture.state.pendingAuths[0], pendingE)
  assert.equal(pendingE.ctx !== null, true)
  assert.deepEqual(await tabInfo(HOST_E), { text: HOST_E + " 连接中", selected: "true", unread: null }, "connecting E tab remains selected and unchanged after cancel")
  assert.equal(await tabRole.count(), 5)
  assert.deepEqual(await sessionIds(), sessionsBeforeE)
  assert.deepEqual(await openTerminalIds(), openBeforeE)
  assert.equal(await page.locator(".xd-term .xd-term-screen").count(), 0, "active connecting tab shows no connected terminal")
  assert.equal(fixture.state.connected, connectedBeforeE)
  assert.equal(fixture.state.clients, clientsBeforeE)
  assert.equal(fixture.state.accepted, acceptedBeforeE)
  assert.equal(network.hostCancel.length, 0)
  assert.equal(network.disconnect.length, 1)
  assert.equal(await tabFor(HOST_D).count(), 1, "D tab remains present while E handles the connecting confirmation")
  assert.equal(fixture.releaseAuth(), 1)
  await waitConnectedTab(HOST_E, true)
  await page.locator(".sd-toast").filter({ hasText: "已连接 " + HOST_E }).waitFor({ timeout: 5000 })
  await until(async () => (await sessionIds()).length === 5, "E session exists after releasing its held auth", 220, 100)
  const sE = (await getJson("/sessions")).sessions.map(x => x.sessionId).find(id => ![sA, sB2, sC, sD].includes(id))
  let tE = null
  await until(async () => {
    const open = (await terminalList()).filter(t => t.state === "open")
    tE = open.find(t => t.sessionId === sE)
    return open.length === 4 && Boolean(tE)
  }, "foreground E opens its terminal after auth release", 250, 100)
  await singlePane().locator(".xd-term-screen").waitFor({ state: "visible", timeout: 20000 })
  await waitPanePrompt(singlePane())
  assert.equal(fixture.state.connected, 5)
  assert.equal(fixture.state.clients, 5)
  assert.equal(fixture.state.accepted, 6)
  assert.equal((await activeTab.innerText()).includes(HOST_E), true)
  console.log("PASS SET-05/1 connecting tab + cancel: active connecting E asks with exact zero-transfer copy; cancel keeps E selected/connecting and real pending auth/client intact with no host-cancel or disconnect; releasing the same pending auth then connects E foreground with its terminal")

  // (10) SET-05/2 unconnected (empty quick-connect) tab closes immediately without any confirmation and without touching sessions.
  const blankButton = page.getByRole("button", { name: /空白标签/ })
  assert.equal(await blankButton.count(), 1)
  const acceptedBeforeBlank = fixture.state.accepted
  const connectedBeforeBlank = fixture.state.connected
  const sessionsBeforeBlank = await sessionIds()
  await blankButton.click()
  await until(async () => (await tabRole.count()) === 6, "empty quick-connect tab is added", 100, 60)
  const blank = await tabInfo("快速连接（空白）")
  assert.deepEqual(blank, { text: "快速连接（空白）", selected: "true", unread: null })
  assert.equal(await page.locator(".xd-term .xd-term-screen").count(), 0, "blank tab has no terminal")
  await closeButton("快速连接").click()
  await page.locator(".sd-toast").filter({ hasText: "已关闭空白标签。" }).waitFor({ timeout: 5000 })
  await until(async () => (await tabRole.count()) === 5 && (await tabInfo(HOST_E)).selected === "true", "blank tab closes immediately and selection falls back to last remaining E", 150, 80)
  assert.equal(await page.getByRole("alertdialog").count(), 0, "never prompts for an unconnected empty tab")
  assert.deepEqual(await sessionIds(), sessionsBeforeBlank)
  assert.equal(fixture.state.accepted, acceptedBeforeBlank)
  assert.equal(fixture.state.connected, connectedBeforeBlank)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseSession"], true)
  console.log("PASS SET-05/2 unconnected empty tab: with confirmation on, a blank quick-connect tab closes immediately without a dialog, restores the last connected selection, and leaves all SSH sessions/counters untouched")

  // (11) SET-05/1 connecting-state confirm: confirming with autoSelect on/confirm on cancels the real handshake, closes only F, and keeps other sessions/terminals.
  const beforeF = { sessions: await sessionIds(), opened: await openTerminalIds(), connected: fixture.state.connected, clients: fixture.state.clients, accepted: fixture.state.accepted, disconnects: network.disconnect.length }
  await quick(HOST_F).dblclick()
  await until(async () => fixture.state.pendingAuths.length === 1 && fixture.state.pendingAuths[0].aborted === false, "F creates a pending authentication", 250, 80)
  const pendingF = fixture.state.pendingAuths[0]
  await until(async () => (await tabRole.count()) === 6 && (await tabInfo(HOST_F)).selected === "true", "F tab is selected immediately while connecting", 150, 80)
  assert.equal(fixture.state.clients, beforeF.clients + 1)
  await closeButton(HOST_F).click()
  confirmConnecting = page.getByRole("alertdialog", { name: "取消正在进行的连接？" })
  await confirmConnecting.waitFor({ state: "visible", timeout: 5000 })
  assert.equal(normalized(await confirmConnecting.innerText()), "取消正在进行的连接？ " + connectingNoTransfer.replace(HOST_E, HOST_F) + " 默认聚焦取消 取消 取消连接")
  await confirmConnecting.getByRole("button", { name: "取消连接", exact: true }).click()
  await confirmConnecting.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已关闭 " + HOST_F + "，其它会话未受影响。" }).waitFor({ timeout: 5000 })
  await until(async () => (await tabRole.count()) === 5 && pendingF.aborted === true && fixture.state.pendingAuths.length === 0 && fixture.state.clients === beforeF.clients, "confirm cancels pending F handshake, closes/destroys its TCP client, and removes only its tab", 250, 80)
  assert.equal(network.hostCancel.length, 1, "confirming a connecting close issues exactly one /hosts/cancel request")
  assert.deepEqual(Object.keys(network.hostCancel[0]), ["attemptId"])
  assert.equal(typeof network.hostCancel[0].attemptId, "string")
  assert.ok(network.hostCancel[0].attemptId.length > 0)
  assert.equal(network.disconnect.length, beforeF.disconnects, "connecting cancel must not call session disconnect")
  assert.deepEqual(await sessionIds(), beforeF.sessions, "connecting cancel creates/removes no session")
  assert.deepEqual(await openTerminalIds(), beforeF.opened, "connecting cancel touches no existing terminal")
  await waitConnectedTab(HOST_E, true)
  assert.equal((await tabRole.count()), 5)
  const afterFOpen = await openTerminalIds()
  assert.equal(afterFOpen.length, 4)
  assert.equal(afterFOpen.includes(tAId), true)
  assert.equal(afterFOpen.includes(tB2.terminalId), true)
  assert.equal(afterFOpen.includes(tD.terminalId), true)
  assert.equal(afterFOpen.includes(tE.terminalId), true)
  assert.equal(fixture.state.connected, beforeF.connected)
  assert.equal(fixture.state.accepted, beforeF.accepted)
  assert.equal(fixture.state.clients, beforeF.clients)
  assert.equal((await getJson("/sessions")).sessions.some(s => s.title === HOST_F), false)
  console.log("PASS SET-05/1 connecting tab confirm: 取消连接 sends only /hosts/cancel{attemptId}, aborts the held auth and destroys its client, removes only F and falls back to E; no session/terminal disconnect and existing A/B/D/E terminals stay open")

  // (12) SET-05/1 closing-confirm off: connecting G closes directly with /hosts/cancel and the direct-close toast.
  await toggleConfirmSession(false)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseSession"], false)
  const beforeG = { sessions: await sessionIds(), opened: await openTerminalIds(), connected: fixture.state.connected, clients: fixture.state.clients, accepted: fixture.state.accepted, disconnects: network.disconnect.length, hostCancels: network.hostCancel.length }
  await quick(HOST_G).dblclick()
  await until(async () => fixture.state.pendingAuths.length === 1 && fixture.state.pendingAuths[0].aborted === false, "G creates a pending authentication", 250, 80)
  const pendingG = fixture.state.pendingAuths[0]
  await until(async () => (await tabRole.count()) === 6 && (await tabInfo(HOST_G)).selected === "true", "G tab is selected immediately while connecting", 150, 80)
  assert.equal(fixture.state.clients, beforeG.clients + 1)
  await closeButton(HOST_G).click()
  assert.equal(await page.getByRole("alertdialog").count(), 0, "confirmation off: closing connecting G must not open a dialog")
  await page.locator(".sd-toast").filter({ hasText: "已取消连接并关闭 " + HOST_G + "。" }).waitFor({ timeout: 5000 })
  await until(async () => (await tabRole.count()) === 5 && pendingG.aborted === true && fixture.state.pendingAuths.length === 0 && fixture.state.clients === beforeG.clients && network.hostCancel.length === beforeG.hostCancels + 1, "G directly cancels its handshake, removes only its tab and destroys its client", 250, 80)
  assert.equal(await page.getByRole("alertdialog").count(), 0)
  await waitConnectedTab(HOST_E, true)
  assert.deepEqual(Object.keys(network.hostCancel[network.hostCancel.length - 1]), ["attemptId"])
  assert.equal(network.disconnect.length, beforeG.disconnects)
  assert.equal(network.transferCancel.length, 0)
  assert.deepEqual(await sessionIds(), beforeG.sessions)
  assert.deepEqual(await openTerminalIds(), beforeG.opened)
  assert.equal(fixture.state.connected, beforeG.connected)
  assert.equal(fixture.state.accepted, beforeG.accepted)
  assert.equal(fixture.state.clients, beforeG.clients)
  console.log("PASS SET-05/1 connecting tab confirm off: direct close sends /hosts/cancel{attemptId} with no dialog, removes G and aborts its real pending client, falls back to E, and leaves sessions/terminals/counters unchanged")

  // (13) SET-05/2 confirm off also closes a non-active connected tab directly; A's mixed transfers remain untouched.
  fixture.state.holdAuth = false
  assert.equal((await activeTab.innerText()).includes(HOST_E), true, "E is the active connected tab before directly closing inactive B")
  const beforeDirectB = { sessions: await sessionIds(), opened: await openTerminalIds(), transfers: await runningSnapshot(), connected: fixture.state.connected, accepted: fixture.state.accepted, disconnects: network.disconnect.length, held: fixture.state.pendingWrites.map(e => ({ name: e.name, ctxClosed: e.ctx.closed, aborted: e.aborted })) }
  assert.equal(beforeDirectB.connected, 5)
  assert.equal(await tabInfo(HOST_B).then(x => x.selected), "false")
  assert.equal((await tabInfo(HOST_B)).text, HOST_B + " 已连接")
  await closeButton(HOST_B).click()
  assert.equal(await page.getByRole("alertdialog").count(), 0, "confirmation off: no dialog when closing a non-active connected tab")
  await page.locator(".sd-toast").filter({ hasText: "已断开并关闭 " + HOST_B + "。" }).waitFor({ timeout: 5000 })
  await until(async () => (await tabRole.count()) === 4 && fixture.state.connected === 4 && (await sessionIds()).length === 4 && network.disconnect.length === beforeDirectB.disconnects + 1, "direct close disconnects only B and closes its terminal", 250, 80)
  assert.deepEqual(network.disconnect[network.disconnect.length - 1], { sessionId: sB2 })
  const afterDirectSessions = await sessionIds()
  assert.deepEqual(afterDirectSessions, [sA, sC, sD, sE].sort())
  await waitConnectedTab(HOST_E, true)
  const afterDirectOpen = await openTerminalIds()
  assert.deepEqual(afterDirectOpen, [tAId, tD.terminalId, tE.terminalId].sort(), "closing inactive B closes only tB2; tA/tD/tE remain open")
  assert.equal((await terminalList()).find(t => t.terminalId === tB2.terminalId).state, "closed")
  assert.equal(fixture.state.accepted, beforeDirectB.accepted)
  assert.equal(network.transferCancel.length, 0)
  assert.deepEqual(await runningSnapshot(), beforeDirectB.transfers, "closing B does not affect A's running A1/A2 and queued download")
  assert.deepEqual(await transferList().then(list => Object.fromEntries(list.map(x => [x.name, x.state]))), { "hold-a-1.bin": "running", "hold-a-2.bin": "running", [DL_A]: "queued", [DL_B]: "cancelled", "hold-b-1.bin": "cancelled" })
  assert.equal(heldA1.ctx.closed, false)
  assert.equal(heldA1.aborted, false)
  const heldA2End = fixture.state.pendingWrites.find(e => e.name === "hold-a-2.bin")
  assert.equal(heldA2End.ctx.closed, false)
  assert.equal(heldA2End.aborted, false)
  assert.equal(fixture.state.downloadReads.filter(e => e.name === DL_A).length, 0)
  assert.equal((await getJson("/bootstrap")).hosts.length, 7)
  assert.equal(records.size, 7)
  console.log("PASS SET-05/2 direct close of non-active connected B (confirm off): no dialog, only B disconnects and tB2 closes, E remains active, A/C/D terminals and all saved hosts/credentials stay intact, and A's two running uploads + queued download remain unchanged")

  assert.deepEqual(errors, [], "no uncaught page errors")
  console.log("PASS no uncaught page errors during the Stage 01 scoped regression")
  console.log("SKIP native OS window close/menu exit/tray/last-instance protection and real native beforeunload prompt: explicitly excluded from this deliverable (host lifecycle) or unavailable in headless Chrome; DOM beforeunload handler remains covered by verify-stage01-close.mjs")
} finally {
  try { await browser?.close() } catch {}
  try { terminal?.dispose() } catch {}
  try { monitor?.dispose() } catch {}
  try { await transfers?.dispose?.() } catch {}
  try { await connections?.dispose?.() } catch {}
  try { api?.dispose?.() } catch {}
  try { await fixture?.close() } catch {}
  try { if (server) { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing } } catch {}
  try { store?.close() } catch {}
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
}
