// Stage 01 SET-05 real-browser regression: close confirmation, two live SSH sessions and in-flight transfers.
// Emulates only the DSH host slot (test/browser/harness.jsx); runs the production client bundle against a real
// temporary SQLite store, production API/services and a real loopback ssh2 server. Nothing leaves 127.0.0.1.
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
const HOST_A = "close-host-a"
const HOST_B = "close-host-b"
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

// Minimal SFTP + shell + exec server. Uploads whose basename starts with "hold-" get their real SFTP WRITE packet
// (OPEN + WRITE payload) recorded and deliberately left without a STATUS reply, so ssh2 fastPut / the production
// transfer service stay in the running state until the session is really cancelled (client destroys the channel).
function startSshFixture() {
  const files = new Map([[HOME + "/notes.txt", Buffer.from("shelldock stage01 close fixture\n")]])
  const dirs = new Set([HOME])
  const clients = new Set()
  const state = {
    shellInput: "", execCommands: [], monitorTick: 0, sftpReads: 0, sftpWrites: 0,
    accepted: 0, connected: 0, sftpOpened: 0, sftpClosed: 0,
    pendingWrites: [], completedWrites: [],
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
    let countedConnected = false
    client.on("close", () => {
      clients.delete(client)
      if (countedConnected) { countedConnected = false; state.connected = Math.max(0, state.connected - 1) }
    })
    client.on("error", () => {})
    client.on("authentication", ctx => {
      if (ctx.method === "password" && ctx.username === USERNAME && ctx.password === PASSWORD) { state.accepted++; return ctx.accept() }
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
      resolveReady({
        port: sshServer.address().port, state, files, attr,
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
  // Production wiring: remote features are only reachable because they are injected into the API adapter.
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

  // Seed two real saved hosts pointing at the same loopback ssh2 fixture (the second inherits the trusted host key).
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
  const network = { disconnect: [], transferCancel: [] }
  page.on("request", request => {
    try {
      const pathname = new URL(request.url()).pathname
      if (request.method() !== "POST") return
      if (pathname === "/shelldock/api/hosts/disconnect") network.disconnect.push(request.postDataJSON())
      if (pathname === "/shelldock/api/transfers/cancel") network.transferCancel.push(request.postDataJSON())
    } catch {}
  })
  await page.goto(base)
  await page.evaluate(() => window.__harness.start())
  await page.locator("[data-testid=open-shelldock]").waitFor({ timeout: 20000 })
  await page.locator("[data-testid=open-shelldock]").click()
  await page.locator("[data-testid=workspace-grid]").waitFor({ timeout: 20000 })

  const quick = name => page.locator(".sd-quick [role=option][data-kind=host]", { hasText: name })
  const tabRole = page.locator(".sd-top .qh-tabs [role=tab]")
  const activeTab = page.locator(".sd-top .qh-tabs [role=tab][aria-selected=true]")
  const closeButton = name => page.locator(".sd-top .qh-tabs .sd-tab-close[aria-label=\"关闭会话标签 " + name + "\"]")
  await until(async () => (await quick(HOST_A).count()) === 1 && (await quick(HOST_B).count()) === 1, "both saved fixture hosts appear in quick connect")

  const termLines = async () => (await page.locator(".xd-term .xd-term-line").allInnerTexts()).map(line => line.replace(/\u00a0/g, " ").trim())
  const typeInTerminal = async (command, expectedLine, label) => {
    await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 15000 })
    await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "terminal prompt ready before typing", 250, 80)
    await page.locator(".xd-term .xd-term-screen").click()
    await page.keyboard.type(command, { delay: 15 })
    await page.keyboard.press("Enter")
    await until(async () => (await termLines()).some(line => line === expectedLine), label || ("terminal reply to " + command), 200, 80)
  }
  const wouldPromptBeforeUnload = () => page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })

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
    }, label || "settings persisted", 150, 80)
    await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "saved confirmation message", 100, 80)
  }
  const closeSettings = async settingsDialog => {
    await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
    await settingsDialog.waitFor({ state: "detached", timeout: 5000 })
  }
  const sessionIds = async () => (await getJson("/sessions")).sessions.map(item => item.sessionId).sort()
  const openTerminals = async () => (await getJson("/terminal/list")).terminals.filter(t => t.state === "open").map(t => t.terminalId).sort()
  const transferStates = async () => Object.fromEntries((await getJson("/transfers/list")).transfers.map(t => [t.name, t.state]))

  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseWindow"], true)
  assert.equal((await getJson("/bootstrap")).settings.values["layout.confirmCloseSession"], false)
  let settingsDialog = await openLayoutSettings()
  let winSwitch = settingsDialog.getByRole("switch", { name: "关闭主窗口前确认活动会话" })
  let sessionSwitch = settingsDialog.getByRole("switch", { name: "关闭 SSH 会话标签前确认" })
  assert.equal(await winSwitch.isChecked(), true, "layout.confirmCloseWindow must default to true in the real options UI")
  assert.equal(await sessionSwitch.isChecked(), false, "layout.confirmCloseSession must default to false in the real options UI")
  await sessionSwitch.click()
  assert.equal(await sessionSwitch.isChecked(), true)
  assert.equal(await winSwitch.isChecked(), true)
  await saveSettings(settingsDialog, { "layout.confirmCloseWindow": true, "layout.confirmCloseSession": true }, "session-close confirmation enabled and persisted")
  await closeSettings(settingsDialog)
  console.log("PASS settings: options center shows window-close confirmation on by default and session-close confirmation off by default; toggling session-close and 应用并保存 persists both true through the real API")

  // Connect host A through quick connect: first TOFU prompt for 127.0.0.1:<port>, then a real shell terminal.
  await quick(HOST_A).dblclick()
  const trust = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" })
  await trust.waitFor({ state: "visible", timeout: 15000 })
  await trust.getByRole("button", { name: /核对无误，信任并连接/ }).click()
  await until(async () => {
    const sessions = (await getJson("/sessions")).sessions
    if (sessions.length !== 1 || (await tabRole.count()) !== 1) return false
    return (await activeTab.getAttribute("aria-label")).includes("已连接")
  }, "host A connected and its tab selected", 400, 100)
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
  await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "host A shell prompt renders", 250, 100)
  const sA = (await getJson("/sessions")).sessions[0].sessionId
  const tA = (await getJson("/terminal/list")).terminals.find(t => t.sessionId === sA && t.state === "open")
  assert.ok(tA && tA.terminalId, "A has an open terminal")

  // Connect host B (same address:port is already trusted -> no second TOFU prompt).
  await quick(HOST_B).dblclick()
  await until(async () => {
    const sessions = (await getJson("/sessions")).sessions
    if (sessions.length !== 2 || (await tabRole.count()) !== 2) return false
    const selected = await activeTab.getAttribute("aria-label")
    return selected.includes(HOST_B) && selected.includes("已连接")
  }, "host B connected and selected", 400, 100)
  assert.equal(await page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" }).count(), 0, "host B on the already trusted address:port must not prompt for the host key again")
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
  await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "host B shell prompt renders", 250, 100)
  const sessions2 = (await getJson("/sessions")).sessions
  const sB = sessions2.find(item => item.sessionId !== sA).sessionId
  let tB = null
  await until(async () => {
    const open = (await getJson("/terminal/list")).terminals.filter(t => t.state === "open")
    tB = open.find(t => t.sessionId === sB)
    return open.length === 2 && open.some(t => t.terminalId === tA.terminalId) && Boolean(tB)
  }, "both sessions keep open terminals while the background tab is inactive", 150, 80)
  assert.equal(fixture.state.accepted, 2)
  assert.equal(fixture.state.connected, 2)
  assert.deepEqual(await sessionIds(), [sA, sB].sort())
  assert.deepEqual(await openTerminals(), [tA.terminalId, tB.terminalId].sort())
  console.log("PASS connect: two fixture hosts connected through quick connect (one TOFU trust); two tabs, two live SSH sessions and two open terminals active, B selected")

  // Window-close guard is the real beforeunload listener registered by app.js. Native prompt/OS chrome is out of scope.
  assert.equal(await wouldPromptBeforeUnload(), true, "with confirmCloseWindow=true and two active sessions the beforeunload handler must call preventDefault")
  console.log("PASS window guard on: confirmCloseWindow=true + active sessions -> the registered beforeunload handler prevents unload (real handler via synthetic DOM BeforeUnloadEvent)")

  // Turn confirmCloseWindow off through the options UI: handler must stop preventing unload even with two active sessions.
  settingsDialog = await openLayoutSettings()
  winSwitch = settingsDialog.getByRole("switch", { name: "关闭主窗口前确认活动会话" })
  sessionSwitch = settingsDialog.getByRole("switch", { name: "关闭 SSH 会话标签前确认" })
  assert.equal(await winSwitch.isChecked(), true)
  assert.equal(await sessionSwitch.isChecked(), true)
  await winSwitch.click()
  assert.equal(await winSwitch.isChecked(), false)
  await saveSettings(settingsDialog, { "layout.confirmCloseWindow": false, "layout.confirmCloseSession": true }, "window-close confirmation disabled and persisted")
  await closeSettings(settingsDialog)
  assert.equal(await wouldPromptBeforeUnload(), false, "with confirmCloseWindow=false the beforeunload handler must not prevent unload despite active sessions")
  console.log("PASS window guard off: UI toggle + save persists confirmCloseWindow=false while session-close stays true; beforeunload event stays unprevented with two active sessions")

  // (1) Closing the active connected tab with NO transfers: dialog copy, cancel keeps everything, confirm disconnects only B.
  const visibleState = async () => ({
    tabs: (await tabRole.allInnerTexts()).map(text => text.replace(/\s+/g, " ").trim()).sort(),
    selected: (await activeTab.innerText()).replace(/\s+/g, " ").trim(),
    terminalVisible: await page.locator(".xd-term .xd-term-screen").isVisible(),
    terminalShape: await page.locator(".xd-term .xd-term-screen").getAttribute("data-cursor-shape"),
  })
  const beforeB = {
    sessions: await sessionIds(),
    openTerminals: await openTerminals(),
    transfers: await transferStates(),
    view: await visibleState(),
  }
  assert.deepEqual(beforeB.sessions, [sA, sB].sort())
  assert.deepEqual(beforeB.openTerminals, [tA.terminalId, tB.terminalId].sort())
  assert.deepEqual(beforeB.transfers, {})
  await closeButton(HOST_B).click()
  let confirm = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirm.waitFor({ state: "visible", timeout: 5000 })
  const dialogZero = await confirm.innerText()
  assert.ok(dialogZero.includes("确认后断开「" + HOST_B + "」并关闭此标签；该会话的传输与句柄会被停止并清理；其它会话、标签和已保存连接不受影响。取消不会改动该会话。"), "connected tab with zero pending transfers must get the exact no-transfer warning copy: " + dialogZero)
  assert.equal(await confirm.getByRole("button", { name: "取消", exact: true }).count(), 1)
  assert.equal(await confirm.getByRole("button", { name: "断开并关闭", exact: true }).count(), 1)
  assert.equal(network.disconnect.length, 0, "opening the dialog must not disconnect anything")
  await confirm.getByRole("button", { name: "取消", exact: true }).click()
  await confirm.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已取消，会话保持连接。" }).waitFor({ timeout: 5000 })
  await sleep(350)
  assert.deepEqual(await sessionIds(), beforeB.sessions, "cancel must keep both sessions")
  assert.deepEqual(await openTerminals(), beforeB.openTerminals, "cancel must keep both terminals open")
  assert.deepEqual(await transferStates(), beforeB.transfers, "cancel must keep the transfer list empty")
  assert.deepEqual(await visibleState(), beforeB.view, "cancel must keep both tabs, the selected tab and the visible terminal unchanged")
  assert.equal(network.disconnect.length, 0, "cancelling the close-session dialog must send no /hosts/disconnect request")
  await typeInTerminal("whoami", "tester", "cancelled-close terminal still answers whoami")
  assert.ok((await getJson("/terminal/snapshot?id=" + encodeURIComponent(tB.terminalId))).buffer.includes("whoami"), "the still-open B terminal really executed whoami after cancel")
  console.log("PASS tab-close cancel (0 transfers): ConfirmDialog shows zero-transfer copy; cancel keeps tabs/sessions/terminals unchanged, sends no disconnect API call, and the terminal still executes whoami")

  await closeButton(HOST_B).click()
  confirm = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirm.waitFor({ state: "visible", timeout: 5000 })
  assert.ok((await confirm.innerText()).includes("该会话的传输与句柄会被停止并清理；"), "no-transfer dialog copy stays consistent on reopen")
  await confirm.getByRole("button", { name: "断开并关闭", exact: true }).click()
  await confirm.waitFor({ state: "detached", timeout: 5000 })
  await until(async () => {
    const ids = await sessionIds()
    if (ids.length !== 1 || ids[0] !== sA) return false
    if ((await tabRole.count()) !== 1) return false
    return (await activeTab.innerText()).includes(HOST_A)
  }, "confirming closes only B and A becomes the remaining selected tab", 200, 80)
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 15000 })
  await until(async () => {
    const list = (await getJson("/terminal/list")).terminals
    const open = list.filter(t => t.state === "open")
    return open.length === 1 && open[0].terminalId === tA.terminalId && list.find(t => t.terminalId === tB.terminalId)?.state === "closed"
  }, "only B's terminal is closed; A's original terminal stays open and is reattached", 200, 80)
  await until(async () => fixture.state.connected === 1, "real loopback SSH connections drop from 2 to 1", 150, 80)
  assert.equal(network.disconnect.length, 1, "exactly one /hosts/disconnect request was sent")
  assert.deepEqual(network.disconnect[0], { sessionId: sB })
  await page.locator(".sd-toast").filter({ hasText: "已关闭 " + HOST_B + "，其它会话未受影响。" }).waitFor({ timeout: 5000 })
  assert.equal((await getJson("/bootstrap")).hosts.length, 2, "closing a session must preserve both saved hosts")
  assert.equal(records.size, 2, "closing a session must preserve both saved credential records")
  await typeInTerminal("whoami", "tester", "remaining A terminal answers whoami after B closed")
  assert.ok((await getJson("/terminal/snapshot?id=" + encodeURIComponent(tA.terminalId))).buffer.includes("whoami"), "A's original terminal really executed whoami after B was disconnected")
  console.log("PASS tab-close confirm (0 transfers): only B disconnects (one /hosts/disconnect for B, SSH connections 2->1); B's terminal closes; A stays connected with its original terminal still executing whoami; both hosts and credentials persist")

  // Re-enable confirmCloseWindow while A is still active: handler must prevent unload again.
  settingsDialog = await openLayoutSettings()
  winSwitch = settingsDialog.getByRole("switch", { name: "关闭主窗口前确认活动会话" })
  sessionSwitch = settingsDialog.getByRole("switch", { name: "关闭 SSH 会话标签前确认" })
  assert.equal(await winSwitch.isChecked(), false, "persisted off state is shown when options center is reopened")
  assert.equal(await sessionSwitch.isChecked(), true)
  await winSwitch.click()
  assert.equal(await winSwitch.isChecked(), true)
  await saveSettings(settingsDialog, { "layout.confirmCloseWindow": true, "layout.confirmCloseSession": true }, "window-close confirmation re-enabled and persisted")
  await closeSettings(settingsDialog)
  assert.equal(await wouldPromptBeforeUnload(), true, "re-enabled confirmCloseWindow must prevent unload again while A is active")
  console.log("PASS window guard re-enabled: options center reopened showing persisted off state; UI toggle + save restores confirmCloseWindow=true; beforeunload is prevented again with the remaining active session")

  // (2) Reconnect B as a second live session, then drive real queued/running uploads held at SFTP WRITE.
  await quick(HOST_B).dblclick()
  await until(async () => {
    const ids = await sessionIds()
    if (ids.length !== 2 || !ids.includes(sA)) return false
    if ((await tabRole.count()) !== 2) return false
    return (await activeTab.innerText()).includes(HOST_B)
  }, "B reconnects as the second session and is selected", 400, 100)
  const sB2 = (await sessionIds()).find(id => id !== sA)
  assert.ok(sB2 && sB2 !== sB, "reconnected B gets a fresh sessionId")
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
  await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "reconnected B shell prompt renders", 250, 100)
  assert.equal(fixture.state.accepted, 3, "only B's reconnect authenticated again; A never reconnected")
  assert.equal(fixture.state.connected, 2)

  const uploads = [
    { sessionId: sA, name: "hold-a-1.bin" },
    { sessionId: sB2, name: "hold-b-1.bin" },
    { sessionId: sA, name: "hold-a-2.bin" },
    { sessionId: sB2, name: "hold-b-2.bin" },
    { sessionId: sA, name: "hold-a-3.bin" },
  ]
  for (const item of uploads) {
    const payload = Buffer.from("stage01-close payload for " + item.name + "\n", "utf8").toString("base64")
    const result = await post("/transfers/upload", { sessionId: item.sessionId, name: item.name, dataBase64: payload, remoteDir: "." })
    assert.equal(result.ok, true)
    assert.equal(result.transfer.name, item.name)
  }
  // transfer.concurrent defaults to 2 (global across sessions): A1+B1 occupy both slots, A2/B2/A3 wait queued.
  const expectedRunning = { "hold-a-1.bin": "running", "hold-b-1.bin": "running", "hold-a-2.bin": "queued", "hold-b-2.bin": "queued", "hold-a-3.bin": "queued" }
  await until(async () => {
    const states = await transferStates()
    return Object.keys(expectedRunning).every(name => states[name] === expectedRunning[name])
  }, "global concurrency 2: A1/B1 running, A2/B2/A3 queued", 250, 80)
  await until(async () => {
    const names = fixture.state.pendingWrites.map(entry => entry.name).sort()
    return names.length === 2 && names[0] === "hold-a-1.bin" && names[1] === "hold-b-1.bin"
  }, "the fixture holds the real fastPut WRITE packets for A1 and B1 without replying", 250, 80)
  assert.deepEqual(fixture.state.completedWrites, [], "no held upload may appear completed on the server")
  const heldA1 = fixture.state.pendingWrites.find(entry => entry.name === "hold-a-1.bin")
  const heldB1 = fixture.state.pendingWrites.find(entry => entry.name === "hold-b-1.bin")
  assert.ok(heldA1.size > 0 && heldB1.size > 0, "held SFTP WRITE packets carried real payload bytes: " + heldA1.size + "/" + heldB1.size)
  console.log("SETUP transfers (not a PASS): 5 uploads via production API (A1,B1,A2,B2,A3); A1/B1 running with real SFTP WRITE held, A2/B2/A3 queued under global concurrency 2; A has 3 pending (1 running + 2 queued), B has 2 pending (1 running + 1 queued)")

  // Make A the active tab before opening the close dialog for A.
  await page.locator(".sd-top .qh-tabs [role=tab]", { hasText: HOST_A }).click()
  await until(async () => (await activeTab.innerText()).includes(HOST_A), "host A tab becomes active", 100, 80)
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 15000 })

  await closeButton(HOST_A).click()
  confirm = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirm.waitFor({ state: "visible", timeout: 5000 })
  const dialogTransfers = await confirm.innerText()
  assert.ok(dialogTransfers.includes("确认后断开「" + HOST_A + "」并关闭此标签；将停止该会话的 3 个排队或进行中的传输并清理句柄；其它会话、标签和已保存连接不受影响。取消不会改动该会话。"), "dialog must report A's real pending count 3 (A1 running + A2/A3 queued) and exclude B's two tasks: " + dialogTransfers)
  assert.equal(await confirm.locator(".sd-confirm-count").count(), 0, "close-session confirmation uses the inline per-session copy, not the big instance-deletion count element")
  assert.equal(network.disconnect.length, 1, "opening the transfer-aware dialog must not send a disconnect request")
  console.log("PASS tab-close dialog with transfers: active A shows the exact real pending count 3 for its own session only (A1 running + A2/A3 queued), excluding B's running and queued two; no disconnect request before confirm")

  const snapshotTransfers = async () => {
    const list = (await getJson("/transfers/list")).transfers
    return {
      sessions: await sessionIds(),
      openTerminals: await openTerminals(),
      terminalDetails: (await getJson("/terminal/list")).terminals.map(t => t.sessionId + ":" + t.terminalId + ":" + t.state).sort(),
      transfers: list.map(t => t.name + "@" + t.sessionId + "=" + t.state).sort(),
      tabs: (await tabRole.allInnerTexts()).map(text => text.replace(/\s+/g, " ").trim()).sort(),
      selected: (await activeTab.innerText()).replace(/\s+/g, " ").trim(),
      pendingWrites: fixture.state.pendingWrites.map(entry => entry.name + ":closed=" + entry.ctx.closed + ":aborted=" + entry.aborted).sort(),
      terminalVisible: await page.locator(".xd-term .xd-term-screen").isVisible(),
    }
  }
  const beforeCancelTransfers = await snapshotTransfers()
  await confirm.getByRole("button", { name: "取消", exact: true }).click()
  await confirm.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已取消，会话保持连接。" }).waitFor({ timeout: 5000 })
  await sleep(400)
  const afterCancelTransfers = await snapshotTransfers()
  assert.deepEqual(afterCancelTransfers, beforeCancelTransfers, "cancelling the transfer-aware close dialog must leave every observable state unchanged")
  assert.equal(network.disconnect.length, 1, "cancelling with transfers must send no /hosts/disconnect request")
  assert.equal(network.transferCancel.length, 0, "cancelling with transfers must send no /transfers/cancel request")
  assert.equal(heldA1.aborted, false, "cancel must not abort A1's held SFTP WRITE")
  assert.equal(heldA1.ctx.closed, false, "cancel must not close A1's SFTP channel")
  assert.equal(heldB1.aborted, false)
  assert.equal(heldB1.ctx.closed, false)
  const stillPending = (await getJson("/transfers/list")).transfers.filter(t => t.state === "queued" || t.state === "running").map(t => t.name).sort()
  assert.deepEqual(stillPending, ["hold-a-1.bin", "hold-a-2.bin", "hold-a-3.bin", "hold-b-1.bin", "hold-b-2.bin"].sort(), "all five transfers remain queued/running after cancel")
  console.log("PASS tab-close cancel with transfers: snapshot identical before/after (2 sessions, 2 open terminals, 2 tabs, A active, A1/B1 running, A2/B2/A3 queued, server still holds only A1/B1 WRITEs); zero disconnect/cancel API calls and zero SFTP aborts")

  await closeButton(HOST_A).click()
  confirm = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirm.waitFor({ state: "visible", timeout: 5000 })
  assert.ok((await confirm.innerText()).includes("将停止该会话的 3 个排队或进行中的传输并清理句柄；"), "reopened dialog still reports the real count 3 for A")
  await confirm.getByRole("button", { name: "断开并关闭", exact: true }).click()
  await confirm.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已关闭 " + HOST_A + "，其它会话未受影响。" }).waitFor({ timeout: 5000 })
  await until(async () => {
    const ids = await sessionIds()
    return ids.length === 1 && ids[0] === sB2 && (await tabRole.count()) === 1 && (await activeTab.innerText()).includes(HOST_B)
  }, "only A is closed; B becomes the selected remaining tab", 200, 80)
  await until(async () => {
    const open = (await getJson("/terminal/list")).terminals.filter(t => t.state === "open")
    return open.length === 1 && open[0].sessionId === sB2
  }, "A's original terminal is closed; B keeps its open terminal", 200, 80)
  await until(async () => {
    const states = await transferStates()
    return states["hold-a-1.bin"] === "cancelled" && states["hold-a-2.bin"] === "cancelled" && states["hold-a-3.bin"] === "cancelled" && states["hold-b-1.bin"] === "running" && states["hold-b-2.bin"] === "running"
  }, "A1 (running) and A2/A3 (queued) are cancelled; B1 stays running and B2 is promoted queued->running", 300, 80)
  await until(async () => {
    const names = fixture.state.pendingWrites.map(entry => entry.name).sort()
    return names.length === 2 && names[0] === "hold-b-1.bin" && names[1] === "hold-b-2.bin" && fixture.state.connected === 1
  }, "server-side: A1's SFTP channel torn down, B1's WRITE still held, B2 begins writing, only B SSH client connected", 250, 80)
  assert.equal(heldA1.aborted, true, "cancelling running A1 really destroyed its SFTP channel")
  assert.equal(heldA1.ctx.closed, true)
  assert.equal(heldB1.aborted, false, "B1's running upload must not be aborted by cancelling A")
  assert.equal(heldB1.ctx.closed, false)
  const heldB2 = fixture.state.pendingWrites.find(entry => entry.name === "hold-b-2.bin")
  assert.ok(heldB2 && heldB2.aborted === false && heldB2.ctx.closed === false, "B2 is now running with its own held SFTP WRITE")
  assert.equal(network.disconnect.length, 2)
  assert.deepEqual(network.disconnect[1], { sessionId: sA }, "confirm sent /hosts/disconnect for A's sessionId only")
  assert.equal(network.transferCancel.length, 0, "cancellation happened server-side inside /hosts/disconnect (cancelSession), not via per-transfer cancel API calls")
  assert.equal((await getJson("/bootstrap")).hosts.length, 2, "saved hosts survive closing A")
  assert.equal(records.size, 2, "saved credentials survive closing A")
  assert.deepEqual(await transferStates(), { "hold-a-1.bin": "cancelled", "hold-a-2.bin": "cancelled", "hold-a-3.bin": "cancelled", "hold-b-1.bin": "running", "hold-b-2.bin": "running" })
  assert.deepEqual(fixture.state.completedWrites, [], "no held upload completed anywhere")
  await page.locator(".xd-term .xd-term-screen").waitFor({ state: "visible", timeout: 15000 })
  await typeInTerminal("pwd", "/home/tester", "remaining B terminal answers pwd after A's transfers were cancelled")
  const openBAfterA = (await getJson("/terminal/list")).terminals.find(t => t.state === "open")
  assert.ok(openBAfterA && openBAfterA.sessionId === sB2)
  assert.ok((await getJson("/terminal/snapshot?id=" + encodeURIComponent(openBAfterA.terminalId))).buffer.includes("/home/tester"), "B's live terminal really executed pwd after A was closed")
  console.log("PASS tab-close confirm with transfers: confirm cancels exactly A's target tasks (A1 running -> its SFTP channel torn down; A2/A3 queued -> cancelled); B stays connected with its terminal executing pwd, B1 keeps running undisturbed and B2 is promoted to running; saved hosts/credentials preserved")

  // (3) Closing the other session B now reports its own real count 2 and cancels B1/B2 without touching A's cancelled records.
  await closeButton(HOST_B).click()
  confirm = page.getByRole("alertdialog", { name: "关闭活动会话？" })
  await confirm.waitFor({ state: "visible", timeout: 5000 })
  const dialogB = await confirm.innerText()
  assert.ok(dialogB.includes("确认后断开「" + HOST_B + "」并关闭此标签；将停止该会话的 2 个排队或进行中的传输并清理句柄；其它会话、标签和已保存连接不受影响。取消不会改动该会话。"), "closing B reports its own two running transfers: " + dialogB)
  await confirm.getByRole("button", { name: "断开并关闭", exact: true }).click()
  await confirm.waitFor({ state: "detached", timeout: 5000 })
  await page.locator(".sd-toast").filter({ hasText: "已关闭 " + HOST_B + "，其它会话未受影响。" }).waitFor({ timeout: 5000 })
  await until(async () => {
    const ids = await sessionIds()
    const states = await transferStates()
    const allTerminalsClosed = (await getJson("/terminal/list")).terminals.every(t => t.state === "closed")
    return ids.length === 0 && (await tabRole.count()) === 0 && allTerminalsClosed
      && states["hold-a-1.bin"] === "cancelled" && states["hold-a-2.bin"] === "cancelled" && states["hold-a-3.bin"] === "cancelled"
      && states["hold-b-1.bin"] === "cancelled" && states["hold-b-2.bin"] === "cancelled"
  }, "closing B cancels B1/B2; all five transfers end cancelled and no sessions/tabs/open terminals remain", 300, 80)
  await until(async () => fixture.state.pendingWrites.length === 0 && fixture.state.connected === 0, "all held SFTP channels and SSH clients are closed", 200, 80)
  assert.equal(heldB1.aborted, true)
  assert.equal(heldB1.ctx.closed, true)
  assert.equal(heldB2.aborted, true)
  assert.equal(heldB2.ctx.closed, true)
  assert.equal(network.disconnect.length, 3)
  assert.deepEqual(network.disconnect[2], { sessionId: sB2 })
  assert.equal(fixture.state.completedWrites.length, 0)
  assert.equal((await getJson("/bootstrap")).hosts.length, 2)
  assert.equal(records.size, 2)
  console.log("PASS tab-close confirm on B with running transfers: dialog reports B's real count 2; B1/B2 are cancelled with their SFTP channels torn down; A1-A3 records remain cancelled; both saved hosts and credentials preserved")

  assert.equal(await wouldPromptBeforeUnload(), false, "with confirmCloseWindow=true and zero active sessions the beforeunload handler must not prevent unload")
  console.log("PASS window guard idle: confirmCloseWindow=true with zero active sessions leaves beforeunload unprevented (no unnecessary prompt request)")

  assert.deepEqual(errors, [], "no uncaught page errors")
  console.log("PASS no uncaught page errors during the real-browser close-confirmation regression")

  console.log("SKIP native beforeunload prompt / OS window-close button / exit confirmation count / tray hide-vs-exit / last-exit local-shell prompt: headless Chrome only exposes the DOM beforeunload handler (verified above with a real handler-driven preventDefault check); the DSH ShellDock host slot in this harness provides no native window chrome or tray surface, so no OS prompt, tray menu, or local-shell exit confirmation can be driven or claimed here")
  console.log("SKIP closing a tab in the connecting (handshake in progress) state / 取消正在进行的连接？ dialog: this fixture completes loopback handshakes immediately, so only connected tabs were driven; connecting-state cancel was not stably constructible here without changing production code")
  console.log("SKIP download-direction queued/running transfer cancellation: this regression holds real upload fastPut WRITEs (queued and running); download fastGet cancellation follows the same service path but was not separately driven in the browser UI")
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
