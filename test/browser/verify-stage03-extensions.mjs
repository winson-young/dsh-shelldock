// Stage 03 real-browser regression. Emulates only the DSH host slot (test/browser/harness.jsx) and runs the
// production client bundle against a real temporary store, production API/services and a real loopback ssh2 server.
// Covered: keyboard-driven interactive terminal + command bar + persisted snapshot seq, SFTP listing/upload/download
// through transfer records and browser download bytes, monitor cards from repeated remote exec sampling, and the
// processes/network/commands tools rendering genuine remote responses. Nothing here touches the network beyond 127.0.0.1.
import assert from "node:assert/strict"
import http from "node:http"
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises"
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
const HOST_NAME = "stage03-fixture"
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

// Runs in the isolated page with one connected, trusted fixture and close confirmation off.
async function verifySessionTabs() {
  const one = selector => document.querySelector(selector)
  const rows = () => [...document.querySelectorAll('.sd-session-tab')]
  const selected = () => one('.sd-session-tab[data-selected=true]')
  const sessions = async () => (await (await fetch('/shelldock/api/sessions')).json()).sessions
  const open = async () => (await (await fetch('/shelldock/api/terminal/list')).json()).terminals.filter(t => t.state === 'open')
  const check = (ok, message) => { if (!ok) throw new Error('Stage 03: ' + message) }
  const wait = async (predicate, message) => {
    const end = performance.now() + 10000
    while (performance.now() < end) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('Stage 03 timeout: ' + message)
  }
  const menu = async action => {
    selected().dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:300, clientY:200 }))
    await wait(() => one('.sd-tab-menu'), 'context menu')
    const button = one('[data-menu-action=' + action + ']')
    check(button && !button.disabled, action + ' available')
    check(one('[data-menu-action=move-new]').disabled && one('[data-menu-action=move-window]').disabled, 'no unsupported window moves')
    button.click()
    await wait(() => !one('.sd-tab-menu'), 'close context menu')
  }
  const ready = () => one('.xd-term-capture') && one('.xd-term-lines').innerText.includes('tester@tester-box')
  check(rows().length === 1 && ready(), 'start with one interactive tab')
  const key = selected().dataset.tabKey, host = selected().querySelector('.sd-tab-label').textContent
  const first = (await open())[0]
  await menu('rename')
  const field = one('.sd-tab-rename-input')
  check(!!field, 'inline rename input appears')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '临时标签')
  field.dispatchEvent(new Event('input', { bubbles:true }))
  await new Promise(resolve => requestAnimationFrame(resolve))
  field.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', code:'Enter', bubbles:true, cancelable:true }))
  await wait(() => selected().textContent.includes('临时标签'), 'rename')
  await menu('disconnect')
  await wait(() => selected().dataset.tabStatus === 'disconnected' && one('.xd-term-status button'), 'disconnect')
  check(!one('.xd-term-capture') && !one('.sd-command-input') && one('.xd-term-lines').innerText.includes('tester@tester-box'), 'read-only last frame')
  check(!(await sessions()).length && !(await open()).length, 'release both SSH and shell')
  one('.xd-term-status button').click()
  await wait(ready, 'reconnect')
  const second = (await open())[0]
  check(second.sessionId !== first.sessionId && second.terminalId !== first.terminalId, 'new SSH connection and PTY')
  check(selected().dataset.tabKey === key && selected().textContent.includes('临时标签'), 'same renamed tab')
  await menu('copy')
  await wait(() => rows().length === 2 && selected().dataset.tabStatus === 'connected' && ready(), 'copy session')
  check(selected().querySelector('.sd-tab-label').textContent === host && (await sessions()).length === 2, 'independent copy uses host name')
  const source = selected(), target = rows()[0], dataTransfer = new DataTransfer()
  const drag = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles:true, cancelable:true, dataTransfer, clientY:target.getBoundingClientRect().top + 3 }))
  drag(source, 'dragstart'); drag(target, 'dragover')
  await wait(() => target.classList.contains('sd-drop-before'), 'insertion marker')
  drag(target, 'drop'); drag(source, 'dragend')
  await wait(() => rows()[0] === source, 'reorder')
  check(one('.sd-session-top [aria-live]').textContent === '会话 (2)', 'count excludes panels')
  await menu('close')
  await wait(() => rows().length === 1 && ready(), 'close only copy')
  check((await sessions()).length === 1 && (await open())[0].terminalId === second.terminalId, 'original shell retained')
  await menu('close')
  await wait(() => !rows().length && one('.sd-quick [data-kind=host]'), 'quick connect after last close')
  check((await sessions()).length === 0 && (await open()).length === 0 && !one('.sd-command-input'), 'no live sessions after close')
}

// Minimal SFTP + shell + exec server. CPU/memory/net counters advance per monitor sample so parsed rates stay 50% CPU / 75% memory.
function startSshFixture() {
  const files = new Map([
    [HOME + "/notes.txt", Buffer.from("shelldock stage03 fixture\n")],
    [HOME + "/projects/readme.md", Buffer.from("# fixture project\n")],
  ])
  const dirs = new Set([HOME, HOME + "/projects"])
  const clients = new Set()
  const state = { shellInput: "", execCommands: [], monitorTick: 0, sftpReads: 0, sftpWrites: 0 }
  const attr = p => dirs.has(p)
    ? { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
    : files.has(p) ? { mode: 0o100644, uid: 1000, gid: 1000, size: files.get(p).length, atime: 1700000000, mtime: 1700000000 } : null
  const resolve = remote => { const raw = String(remote || "."); const abs = raw.startsWith("/") ? raw : path.posix.join(HOME, raw); return path.posix.resolve(abs).replace(/\/+$/, "") || "/" }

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
      const old = files.get(h.path) || Buffer.alloc(0); const end = offset + data.length
      const next = end > old.length ? Buffer.concat([old, Buffer.alloc(end - old.length)]) : Buffer.from(old)
      data.copy(next, offset); files.set(h.path, next); state.sftpWrites++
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
    sftp.on("RENAME", (reqid, oldPath, newPath) => {
      const from = resolve(oldPath), to = resolve(newPath)
      if (!files.has(from)) return absent(reqid)
      files.set(to, files.get(from)); files.delete(from)
      sftp.status(reqid, STATUS_CODE.OK)
    })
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
        port: sshServer.address().port, state, files, attr,
        remoteBytes(name) { return files.get(HOME + "/" + name) },
        close() {
          for (const client of [...clients]) { try { client.end() } catch {} try { client.destroy() } catch {} }
          clients.clear()
          return new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } })
        },
      })
    })
  })
}

const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-stage03-"))
let uploadDir = ""
let downloadedLocalPath = ""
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

  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 }, acceptDownloads: true })
  const page = await context.newPage()
  page.on("pageerror", error => errors.push(error.stack || String(error)))
  await page.goto(base)
  await page.evaluate(() => window.__harness.start())
  await page.locator("[data-testid=open-shelldock]").waitFor({ timeout: 20000 })
  await page.locator("[data-testid=open-shelldock]").click()
  await page.locator("[data-testid=workspace-grid]").waitFor({ timeout: 20000 })

  // A session tab is client-side state, so connect through the real quick-connect UI (trust prompt included).
  await post("/hosts/save", { name: HOST_NAME, address: "127.0.0.1", port: fixture.port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: { exec: { enabled:true } } })
  const quickHost = page.locator(".sd-quick [role=option][data-kind=host]", { hasText: HOST_NAME })
  await until(async () => (await quickHost.count()) === 1, "saved fixture host appears in quick connect")
  await quickHost.first().dblclick()
  const confirmDialog = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" })
  await until(async () => confirmDialog.isVisible(), "host key confirmation dialog for the ssh2 server")
  await confirmDialog.getByRole("button", { name: /核对无误，信任并连接/ }).click()
  await page.locator(".xd-term").waitFor({ timeout: 25000 })

  const termLines = async () => (await page.locator(".xd-term .xd-term-line").allInnerTexts()).map(line => line.replace(/\u00a0/g, " ").trim())
  await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "interactive shell prompt renders in .xd-term")

  // (1) Real keyboard input goes through textarea.xd-term-capture to the pty mock.
  const screen = page.locator(".xd-term .xd-term-screen")
  const geometry = await screen.evaluate(el => {
    const line = el.querySelector('.xd-term-line')
    const caret = el.querySelector('.xd-term-cursor')
    const range = document.createRange()
    range.setStart(line.firstChild.firstChild, 0)
    range.setEnd(line.firstChild.firstChild, line.textContent.trimEnd().length + 1)
    return { text: line.textContent, offset: caret.getBoundingClientRect().left - range.getBoundingClientRect().right,
      height: el.parentElement.querySelector('.sd-command-bar').offsetHeight,
      overflow: el.scrollHeight - el.clientHeight }
  })
  assert.ok(geometry.text.startsWith(USERNAME + '@tester-box:~$ '), 'cursor does not insert text before prompt')
  assert.ok(Math.abs(geometry.offset) < 1, 'cursor follows the prompt including its trailing space')
  assert.ok(geometry.height <= 40 && geometry.overflow === 0, 'compact command bar and no clipped viewport row')
  await screen.click()
  assert.equal(await page.evaluate(() => document.activeElement ? document.activeElement.className : ""), "xd-term-capture", "clicking the terminal screen focuses textarea.xd-term-capture")
  await page.keyboard.type("whoami", { delay: 25 })
  await page.keyboard.press("Enter")
  await until(async () => (await termLines()).some(line => line === "tester"), "typed whoami renders shell reply tester")
  assert.ok((await termLines()).some(line => line.includes("whoami")), "typed whoami is echoed on the prompt line")
  const terminals = (await getJson("/terminal/list")).terminals
  assert.equal(terminals.length, 1, "one terminal is owned by the terminal service")
  const terminalId = terminals[0].terminalId
  const snap1 = await getJson("/terminal/snapshot?id=" + encodeURIComponent(terminalId))
  assert.equal(snap1.state, "open")
  assert.ok(snap1.seq >= 1, "terminal output chunks are sequenced: seq=" + snap1.seq)
  assert.ok(snap1.buffer.includes("whoami") && snap1.buffer.includes("tester"), "terminal snapshot retains typed command and reply")

  // Command bar path: #sd-command-input fill + Enter must hit the same terminal.
  const cmdInput = page.locator("#sd-command-input")
  await until(async () => !(await cmdInput.isDisabled()), "command bar input enabled for open terminal")
  await cmdInput.fill("pwd")
  await cmdInput.press("Enter")
  await until(async () => (await termLines()).some(line => line === "/home/tester"), "command bar pwd renders /home/tester")
  const snap2 = await getJson("/terminal/snapshot?id=" + encodeURIComponent(terminalId))
  assert.ok(snap2.seq > snap1.seq, "terminal seq grows with new output (" + snap1.seq + " -> " + snap2.seq + ")")
  assert.ok(snap2.buffer.includes("whoami") && snap2.buffer.includes("tester") && snap2.buffer.includes("/home/tester"), "terminal snapshot persists earlier whoami output and adds pwd output")
  assert.ok(fixture.state.shellInput.includes("whoami\r") && fixture.state.shellInput.includes("pwd\r"), "fixture shell received real input bytes: " + JSON.stringify(fixture.state.shellInput))

  // Cursor shape is a deferred preference: saved immediately to SQLite, applied only to the next new terminal.
  assert.equal(await screen.getAttribute("data-cursor-shape"), "block", "new terminal starts with the default block cursor")
  await page.getByRole("button", { name: "选项中心", exact: true }).click()
  const settingsDialog = page.getByRole("dialog", { name: "选项中心" })
  await settingsDialog.waitFor({ state: "visible" })
  await settingsDialog.locator("#sd-tab-terminal").click()
  await settingsDialog.getByLabel("光标形状", { exact: true }).selectOption("bar")
  await settingsDialog.getByRole("button", { name: "应用并保存" }).click()
  await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "cursor-style preference commits to SQLite")
  await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await until(async () => (await settingsDialog.count()) === 0, "settings dialog closes after save")
  await sleep(120)
  assert.equal(await screen.getAttribute("data-cursor-shape"), "block", "saving a deferred cursor style does not rebuild the active terminal")
  assert.equal((await getJson("/bootstrap")).settings.values["terminal.cursorStyle"], "bar", "preference persisted as bar")
  await page.locator(".sd-tab-close").click()
  await until(async () => (await page.locator(".xd-term .xd-term-screen").count()) === 0 && (await getJson("/terminal/list")).terminals.filter(t => t.state === "open").length === 0, "closing the connected tab closes its terminal")
  assert.equal((await getJson("/terminal/snapshot?id=" + encodeURIComponent(terminalId))).state, "closed", "previous terminal buffer is retained but no longer open")
  await quickHost.first().dblclick()
  await page.locator(".xd-term .xd-term-screen").waitFor({ timeout: 25000 })
  await until(async () => (await page.locator(".xd-term .xd-term-screen").getAttribute("data-cursor-shape")) === "bar", "next new terminal receives the saved bar cursor shape")
  const nextTerminals = (await getJson("/terminal/list")).terminals
  const openNext = nextTerminals.filter(t => t.state === "open")
  assert.equal(openNext.length, 1, "reconnect creates one fresh open terminal")
  assert.notEqual(openNext[0].terminalId, terminalId, "the old terminal was replaced rather than rebuilt in place")
  await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "reconnected terminal receives its shell prompt")
  await page.locator('.xd-term-screen').click()
  await page.keyboard.type('whoami')
  await page.keyboard.press('Enter')
  await until(async () => (await termLines()).some(line => line === 'tester'), 'reconnected terminal runs whoami with real keyboard input')
  await page.keyboard.type('pwd')
  await page.keyboard.press('Enter')
  await until(async () => (await termLines()).some(line => line === '/home/tester'), 'reconnected terminal records pwd output for later multi-session history checks')

  // (2) Files: listing through SFTP, upload through the file input, then select + download the remote file.
  await page.locator("#sd-tool-tab-files").click()
  const filesPane = page.locator("#sd-tool-pane .xd-tool.xd-files")
  await filesPane.waitFor({ timeout: 10000 })
  const filesTable = filesPane.locator('table[aria-label="远端目录内容"]')
  await until(async () => (await filesTable.innerText().catch(() => "")).includes("notes.txt"), "Files tab renders the SFTP home listing")
  const listed = await filesPane.locator("button.xd-filename").evaluateAll(buttons => buttons.map(button => button.getAttribute("title")).sort())
  assert.deepEqual(listed, ["notes.txt", "projects"], "SFTP home lists the fixture file and directory")
  assert.equal(await filesPane.locator(".sd-banner.error").count(), 0)
  const uploadName = "stage03-upload-" + process.pid + "-" + Date.now().toString(36) + ".bin"
  const uploadBytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7 + 3) % 256))
  uploadDir = await mkdtemp(path.join(tmpdir(), "shelldock-upload-"))
  const localUpload = path.join(uploadDir, uploadName)
  await writeFile(localUpload, uploadBytes)
  await page.setInputFiles(".xd-file-input", localUpload)
  const uploadDone = await until(async () => {
    const payload = await getJson("/transfers/list")
    const record = payload.transfers.find(item => item.direction === "upload" && item.name === uploadName)
    return record && record.state === "done" ? record : false
  }, "upload transfer record reaches done")
  assert.equal(uploadDone.size, uploadBytes.length)
  assert.equal(uploadDone.transferred, uploadBytes.length)
  assert.equal(uploadDone.remotePath, HOME, "upload record remotePath is the destination directory")
  assert.equal(uploadDone.name, uploadName, "upload record name is the uploaded file label")
  const remoteBytes = fixture.remoteBytes(uploadName)
  assert.ok(remoteBytes, "uploaded file exists on the fixture SFTP filesystem")
  assert.equal(remoteBytes.length, uploadBytes.length)
  assert.ok(remoteBytes.equals(uploadBytes), "remote SFTP file bytes equal local upload bytes")
  assert.ok(fixture.state.sftpWrites > 0, "upload wrote through SFTP WRITE packets")

  const uploadedButton = filesPane.locator("button.xd-filename", { hasText: uploadName })
  await uploadedButton.waitFor({ timeout: 15000 })
  await uploadedButton.click()
  const downloadSelected = filesPane.getByRole("button", { name: "下载所选", exact: true })
  await until(async () => !(await downloadSelected.isDisabled()), "下载所选 enabled after selecting the remote file")
  await downloadSelected.click()
  const downloadDone = await until(async () => {
    const payload = await getJson("/transfers/list")
    const record = payload.transfers.find(item => item.direction === "download" && item.name === uploadName)
    return record && record.state === "done" ? record : false
  }, "download transfer record reaches done")
  assert.equal(downloadDone.size, uploadBytes.length)
  assert.equal(downloadDone.transferred, uploadBytes.length)
  assert.ok(String(downloadDone.remotePath).endsWith(uploadName), "download record remotePath=" + downloadDone.remotePath)
  assert.ok(fixture.state.sftpReads > 0, "download read remote bytes through SFTP READ packets")

  await page.locator("#sd-tool-tab-transfers").click()
  const transfersPane = page.locator("#sd-tool-pane .xd-tool.xd-transfers")
  await transfersPane.waitFor({ timeout: 10000 })
  const transferRows = transfersPane.locator('table[aria-label="传输队列"] tbody tr', { hasText: uploadName })
  const rowTexts = await until(async () => {
    const texts = await transferRows.allInnerTexts().catch(() => [])
    return texts.length === 2 && texts.every(text => text.includes("已完成") && text.includes(uploadName)) ? texts : false
  }, "Transfers tab lists completed upload and download rows")
  assert.ok(rowTexts.some(text => text.includes("上传")), "upload row is shown as 上传: " + JSON.stringify(rowTexts))
  assert.ok(rowTexts.some(text => text.includes("下载")), "download row is shown as 下载: " + JSON.stringify(rowTexts))
  // Completed downloads are written directly to the resolved local Downloads directory (Stage 04.5+); the server-side
  // /transfers/download proxy intentionally refuses finished records. The unique upload name avoids stale-file conflicts
  // in the real Downloads folder, and the downloaded file is removed in the finally block below.
  assert.ok(String(downloadDone.localPath || "").endsWith(uploadName), "completed download record exposes its localPath: " + JSON.stringify(downloadDone.localPath))
  downloadedLocalPath = downloadDone.localPath
  const downloadedBytes = await readFile(downloadedLocalPath)
  assert.ok(downloadedBytes.equals(uploadBytes), "downloaded local file bytes equal the uploaded bytes")

  // (3) Monitor cards poll /monitor/sample; the fixture derives 50% CPU / 75% memory from two /proc/stat reads per sample.
  const monitorCard = page.locator(".xd-monitor")
  await monitorCard.waitFor()
  const readMonitor = async () => {
    const values = (await monitorCard.locator(".sd-metric-value").allInnerTexts()).map(text => text.replace(/\s+/g, " ").trim())
    return { cpu: values[0] || "", mem: values[1] || "", net: values[2] || "", aria: (await monitorCard.getAttribute("aria-label")) || "", id: (await monitorCard.locator(".xd-monitor-id").innerText()).trim() }
  }
  const first = await until(async () => { const current = await readMonitor(); return /^[0-9.]+%$/.test(current.cpu) && /^[0-9.]+%$/.test(current.mem) && current.net.includes("↓") ? current : false }, "monitor cards show live values instead of placeholders")
  assert.equal(first.cpu, "50.0%", "monitor CPU reading parsed from mocked /proc/stat: " + JSON.stringify(first))
  assert.equal(first.mem, "75.0%", "monitor memory reading parsed from mocked /proc/meminfo: " + JSON.stringify(first))
  assert.ok(first.net.includes("↑") && first.net.includes("/s"), "network throughput slots rendered: " + first.net)
  assert.ok(first.id.includes("tester-box") && first.id.includes("10.20.30.40"), "monitor identity shows remote hostname and IP: " + first.id)
  assert.ok(first.aria.includes("CPU 50.0%") && first.aria.includes("内存 75.0%"), "monitor aria-label exposes readings: " + first.aria)
  assert.equal(await monitorCard.locator(".sd-banner.error").count(), 0)
  await until(async () => fixture.state.monitorTick >= 2, "monitor sampled remote /proc at least twice")
  const second = await until(async () => { const current = await readMonitor(); const down = parseFloat(current.net.split("↑")[0].replace("↓", "")); return down > 0 && current.cpu === "50.0%" && current.mem === "75.0%" ? current : false }, "monitor applies a second sample with non-zero network throughput")
  assert.equal(second.cpu, "50.0%", "CPU stays 50.0% across successive sample deltas")
  assert.equal(second.mem, "75.0%")
  const netParts = second.net.split("↑").map(part => part.replace("↓", "").trim())
  assert.equal(netParts.length, 2, "network card shows receive and transmit lines: " + second.net)
  for (const part of netParts) assert.match(part, /^[0-9]+(\.[0-9]+)?\s+\S+\/s$/, "network rate renders value, unit and /s: " + part)
  assert.ok(parseFloat(netParts[0]) > 0 && parseFloat(netParts[1]) > 0, "both network rates are positive after the second sample: " + second.net)
  assert.ok(second.id.includes("tester-box") && second.id.includes("10.20.30.40"))
  assert.ok(fixture.state.execCommands.filter(command => command.includes("__SHELLDOCK_MON_STAT_A__")).length >= 2, "monitor collected samples through real SSH exec channels")

  // (4) Tools tabs render genuine remote responses: processes, network sockets and quick command execution.
  await page.locator("#sd-tool-tab-processes").click()
  const processPane = page.locator("#sd-tool-pane .xd-tool.xd-processes")
  await processPane.waitFor({ timeout: 10000 })
  const processRow = processPane.locator('table[aria-label="远端进程快照"] tbody tr', { hasText: "4242" })
  await processRow.waitFor({ timeout: 15000 })
  const processText = await processRow.innerText()
  for (const token of ["4242", "tester", "7.5", "3.4", "node /home/tester/server.js"]) assert.ok(processText.includes(token), "process row shows remote " + token + ": " + JSON.stringify(processText))
  await until(async () => (await processPane.innerText()).includes("3 个远端进程"), "process toolbar reports three remote processes")
  assert.equal(await processPane.locator(".sd-banner.error").count(), 0)
  assert.ok(fixture.state.execCommands.some(command => command.includes("ps -eo pid=")), "process snapshot came from remote exec")

  await page.locator("#sd-tool-tab-network").click()
  const networkPane = page.locator("#sd-tool-pane .xd-tool.xd-network")
  await networkPane.waitFor({ timeout: 10000 })
  const networkRow = networkPane.locator('table[aria-label="远端网络连接"] tbody tr', { hasText: "10.20.30.40:22" })
  await networkRow.waitFor({ timeout: 15000 })
  const networkText = await networkRow.innerText()
  for (const token of ["tcp", "10.20.30.40:22", "10.20.30.1:51234", "ESTAB", "sshd"]) assert.ok(networkText.includes(token), "network row shows remote " + token + ": " + JSON.stringify(networkText))
  await until(async () => (await networkPane.innerText()).includes("2 条远端网络连接摘要"), "network toolbar reports two remote connections")
  assert.equal(await networkPane.locator(".sd-banner.error").count(), 0)
  assert.ok(fixture.state.execCommands.some(command => command.includes("ss -tunap")), "network snapshot came from remote exec")

  await page.locator("#sd-tool-tab-commands").click()
  const commandsPane = page.locator("#sd-tool-pane .xd-tool.xd-commands")
  await commandsPane.waitFor({ timeout: 10000 })
  const quickCommands = (await commandsPane.locator(".xd-quickrow .xd-quickcmd").allInnerTexts()).map(text => text.trim())
  for (const command of ["uname -a", "df -h", "free -m", "whoami"]) assert.ok(quickCommands.includes(command), "quick command row present: " + command + " in " + JSON.stringify(quickCommands))
  await commandsPane.getByRole("button", { name: /运行\s*当前用户/ }).click()
  await until(async () => (await commandsPane.locator(".xd-result-head").innerText().catch(() => "")).includes("whoami"), "whoami result rendered")
  assert.equal((await commandsPane.locator(".xd-result .sd-pill").innerText()).trim(), "退出码 0")
  assert.equal((await commandsPane.locator("pre.xd-output").innerText()).trim(), "tester")
  await commandsPane.getByRole("button", { name: /运行\s*系统信息/ }).click()
  await until(async () => (await commandsPane.locator(".xd-result-head").innerText().catch(() => "")).includes("uname -a"), "uname -a result rendered")
  assert.equal((await commandsPane.locator(".xd-result .sd-pill").innerText()).trim(), "退出码 0")
  const unameOut = (await commandsPane.locator("pre.xd-output").innerText()).trim()
  assert.ok(unameOut.includes("Linux tester-box 6.8.0-mock"), "uname output rendered from remote exec: " + unameOut)
  assert.ok(fixture.state.execCommands.some(command => /^whoami\b/.test(command.trim())), "whoami ran remotely via commands/run")
  assert.ok(fixture.state.execCommands.some(command => /^uname -a\b/.test(command.trim())), "uname -a ran remotely via commands/run")
  assert.equal(await commandsPane.locator(".sd-banner.error").count(), 0)

  // (5) SET-04 multi-session policy: background completion, unread/selection, setting changes and opening with no active tab.
  const backgroundName = 'stage03-background-fixture'
  const firstTerminalId = openNext[0].terminalId
  await post('/hosts/save', { name: backgroundName, address: '127.0.0.1', port: fixture.port, username: USERNAME, note: 'multi-session fixture', folderId: null, authType: 'password', credential: { mode: 'set', value: PASSWORD } })
  const backgroundHost = page.locator('.sd-quick [role=option][data-kind=host]', { hasText: backgroundName })
  await until(async () => (await backgroundHost.count()) === 1, 'second saved host appears in quick connect')
  const sessionTabs = page.locator('.sd-session-connect [role=tab]')
  const selectedSessionTab = page.locator('.sd-session-connect [role=tab][aria-selected="true"]')
  const setAutoSelect = async enabled => {
    await page.getByRole('button', { name: '选项中心', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '选项中心' })
    await dialog.waitFor({ state: 'visible' })
    await dialog.locator('#sd-tab-layout').click()
    const toggle = dialog.getByLabel('新会话自动选中标签', { exact: true })
    if ((await toggle.isChecked()) !== enabled) await toggle.setChecked(enabled)
    await dialog.getByRole('button', { name: '应用并保存' }).click()
    await until(async () => (await dialog.locator('.sd-modal-message').innerText()).includes('已保存并提交'), 'auto-select preference commits to SQLite')
    await dialog.getByRole('button', { name: '关闭选项中心' }).click()
    await until(async () => (await dialog.count()) === 0, 'settings dialog closes')
    assert.equal((await getJson('/bootstrap')).settings.values['layout.autoSelectNewTab'], enabled)
  }
  await setAutoSelect(false)
  assert.equal((await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))).state, 'open', 'changing the new-tab preference does not kill the old session or terminal')
  await backgroundHost.dblclick()
  const backgroundTab = page.locator('.sd-session-connect [role=tab]', { hasText: backgroundName })
  await until(async () => (await sessionTabs.count()) === 2 && (await getJson('/sessions')).sessions.length === 2, 'second connection opens alongside the first')
  await until(async () => { const text = await backgroundTab.innerText(); return text.includes('后台已连接') && text.includes('●') && (await backgroundTab.getAttribute('aria-selected')) === 'false' }, 'second connection completes in the background with an unread marker')
  assert.ok((await selectedSessionTab.innerText()).includes(HOST_NAME), 'existing active session keeps selection when a background connection finishes')
  assert.match(await backgroundTab.locator('.sd-unread').getAttribute('aria-label'), /后台新标签，未读，已完成连接/)
  assert.ok((await page.locator('.sd-top').innerText()).includes('2 个会话'), 'header counts both connected sessions')
  assert.ok((await page.locator('.sd-session-top').innerText()).includes('会话 (2)'), 'this-window counter includes both session tabs')
  const backgroundOpen = (await getJson('/terminal/list')).terminals.filter(t => t.state === 'open')
  assert.deepEqual(backgroundOpen.map(t => t.terminalId), [firstTerminalId], 'background tab does not replace the active terminal; its terminal is opened when reached')
  assert.equal(await screen.getAttribute('data-cursor-shape'), 'bar')
  assert.ok((await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))).buffer.includes('whoami'))
  await backgroundTab.click()
  await until(async () => (await backgroundTab.locator('.sd-unread').count()) === 0 && (await backgroundTab.getAttribute('aria-selected')) === 'true', 'selecting the background tab clears its unread marker')
  const selectedBackgroundText = await backgroundTab.innerText()
  assert.ok(selectedBackgroundText.includes(backgroundName) && selectedBackgroundText.includes('已连接') && !selectedBackgroundText.includes('后台已连接'), 'selected tab is labelled as the active connection: ' + selectedBackgroundText)
  await until(async () => (await page.locator('.xd-term-screen').count()) === 1 && (await page.locator('.xd-term-screen').getAttribute('data-cursor-shape')) === 'bar', 'selecting the background tab displays its terminal with the saved cursor')
  const selectedOpen = await until(async () => { const open = (await getJson('/terminal/list')).terminals.filter(t => t.state === 'open'); return open.length === 2 ? open : false }, 'background terminal opens lazily when its tab is selected')
  assert.ok(selectedOpen.some(t => t.terminalId === firstTerminalId) && selectedOpen.some(t => t.terminalId !== firstTerminalId))
  const secondTerminalId = selectedOpen.find(t => t.terminalId !== firstTerminalId).terminalId
  await until(async () => { const s = await getJson('/terminal/snapshot?id=' + encodeURIComponent(secondTerminalId)); return s.state === 'open' && s.buffer.includes('tester@tester-box') }, 'background terminal is live and reachable after selection')
  assert.ok((await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))).buffer.includes('/home/tester'), 'first terminal keeps its output while background terminal is active')
  await page.locator('.sd-tab-close[aria-label="关闭会话标签 ' + backgroundName + '"]').click()
  await until(async () => (await sessionTabs.count()) === 1 && (await getJson('/sessions')).sessions.length === 1, 'closing the background tab disconnects only its session')
  const afterBackgroundClose = (await getJson('/terminal/list')).terminals
  assert.deepEqual(afterBackgroundClose.filter(t => t.state === 'open').map(t => t.terminalId), [firstTerminalId], 'closing the background session leaves the first terminal open')
  await until(async () => (await screen.innerText()).includes('whoami') && (await screen.innerText()).includes('/home/tester'), 'returning to the first tab restores its live terminal history')
  await setAutoSelect(true)
  await backgroundHost.dblclick()
  await until(async () => (await sessionTabs.count()) === 2 && (await getJson('/sessions')).sessions.length === 2, 'second host reconnects with auto-select enabled')
  await until(async () => { const selected = await selectedSessionTab.innerText(); return selected.includes(backgroundName) && selected.includes('已连接') && !selected.includes('后台已连接') && (await backgroundTab.locator('.sd-unread').count()) === 0 }, 'new connection takes focus immediately when auto-select is enabled')
  await until(async () => (await getJson('/terminal/list')).terminals.filter(t => t.state === 'open').length === 2, 'foreground next connection opens its own terminal while the old terminal stays open')
  assert.ok((await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))).state === 'open')
  await setAutoSelect(false)
  // (6) WS-11/2 + WS-07 terminal split: a paired-session comparison view on the same terminal zone, with independent input and retained history.
  const splitButton = page.locator('.sd-tab-split[aria-label="与当前终端分屏对比 ' + HOST_NAME + '"]')
  assert.equal(await page.locator('.sd-tab-split').count(), 1, 'only non-active connected tabs offer a split control')
  assert.equal(await splitButton.getAttribute('aria-pressed'), 'false')
  const splitOpenBefore = (await getJson('/terminal/list')).terminals.filter(t => t.state === 'open')
  assert.equal(splitOpenBefore.length, 2, 'both sessions already have live terminals before splitting')
  const secondNewTerminalId = splitOpenBefore.find(t => t.terminalId !== firstTerminalId).terminalId
  const beforeSecond = await getJson('/terminal/snapshot?id=' + encodeURIComponent(secondNewTerminalId))
  const beforeFirst = await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))
  await splitButton.click()
  const splitRoot = page.locator('[data-testid="terminal-split"]')
  await splitRoot.waitFor({ state: 'visible' })
  const splitToggle = page.locator('.sd-tab-split')
  assert.equal(await splitToggle.getAttribute('aria-pressed'), 'true', 'split toggle exposes pressed state')
  assert.equal(await page.locator('.sd-session-connect [role=tab][aria-selected="true"]').innerText().then(t => t.includes(backgroundName)), true, 'opening comparison does not change the selected primary tab')
  const primaryPane = splitRoot.locator('.sd-split-pane').nth(0)
  const comparePane = splitRoot.locator('.sd-split-pane').nth(1)
  assert.match(await primaryPane.getAttribute('aria-label'), new RegExp('^主终端 · ' + backgroundName))
  assert.match(await comparePane.getAttribute('aria-label'), new RegExp('^对比终端 · ' + HOST_NAME))
  assert.equal(await splitRoot.locator('.xd-term-screen').count(), 2, 'terminal zone renders one live screen per session')
  await until(async () => (await getJson('/terminal/list')).terminals.filter(t => t.state === 'open').length === 2, 'split reuses both existing terminals without creating or closing one')
  await until(async () => (await primaryPane.innerText()).includes('tester@tester-box') && (await comparePane.innerText()).includes('tester@tester-box'), 'both panes receive their own shell prompt')
  await comparePane.locator('.xd-term-capture').focus()
  await page.keyboard.press('F6')
  assert.equal(await comparePane.locator('.sd-command-input').evaluate(el => el === document.activeElement), true, 'F6 targets the command bar in its own pane')
  await primaryPane.locator('.xd-term-screen').click()
  await page.keyboard.type('pwd')
  await page.keyboard.press('Enter')
  await until(async () => (await primaryPane.locator('.xd-term-screen').innerText()).includes('/home/tester'), 'typing in the primary pane reaches the active session')
  const duringSecond = await getJson('/terminal/snapshot?id=' + encodeURIComponent(secondNewTerminalId))
  const untouchedFirst = await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))
  assert.ok(duringSecond.seq > beforeSecond.seq && duringSecond.buffer.includes('pwd'), 'primary terminal receives pwd')
  assert.equal(untouchedFirst.seq, beforeFirst.seq, 'comparison terminal receives no bytes when typing to primary pane')
  await comparePane.locator('.xd-term-screen').click()
  const firstSeqBeforeCompare = untouchedFirst.seq
  await page.keyboard.type('whoami')
  await page.keyboard.press('Enter')
  await until(async () => (await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))).seq > firstSeqBeforeCompare, 'typing in the comparison pane reaches its own session')
  const afterCompareFirst = await getJson('/terminal/snapshot?id=' + encodeURIComponent(firstTerminalId))
  const afterCompareSecond = await getJson('/terminal/snapshot?id=' + encodeURIComponent(secondNewTerminalId))
  assert.ok(afterCompareFirst.buffer.includes('pwd') && afterCompareFirst.buffer.includes('whoami') && afterCompareFirst.buffer.includes('/home/tester'), 'comparison terminal retains its earlier whoami/pwd history while running new input')
  assert.equal(afterCompareSecond.seq, duringSecond.seq, 'primary terminal receives no bytes when typing to comparison pane')
  assert.ok((await page.locator('.sd-session-connect [role=tab][aria-selected="true"]').innerText()).includes(backgroundName), 'typing in comparison keeps primary session selected')
  await splitToggle.click()
  await until(async () => (await page.locator('[data-testid="terminal-split"]').count()) === 0 && (await page.locator('.xd-term-screen').count()) === 1, 'toggling split off returns to a single terminal')
  assert.equal(await splitToggle.getAttribute('aria-pressed'), 'false')
  await until(async () => (await page.locator('.xd-term-screen').innerText()).includes('/home/tester'), 'primary terminal history survives leaving split mode')
  assert.equal((await getJson('/terminal/list')).terminals.filter(t => t.state === 'open').length, 2, 'leaving split keeps both session connections and terminals open')
  console.log('PASS split-terminal: paired sessions, separate input routing, retained history, toggle off without reconnecting')
  for (const name of [backgroundName, HOST_NAME]) {
    await page.locator('.sd-session-connect .sd-tab-close[aria-label="关闭会话标签 ' + name + '"]').click()
    await until(async () => (await page.locator('.sd-session-connect .sd-tab-close').count()) < (name === backgroundName ? 2 : 1), 'closing tab ' + name)
  }
  await until(async () => (await sessionTabs.count()) === 0 && (await getJson('/sessions')).sessions.length === 0, 'all sessions and tabs are closed')
  await quickHost.first().dblclick()
  await until(async () => { if ((await selectedSessionTab.count()) !== 1 || (await getJson('/sessions')).sessions.length !== 1) return false; const selected = await selectedSessionTab.innerText(); return selected.includes(HOST_NAME) && selected.includes('已连接') && !selected.includes('后台已连接') }, 'a connection with no active session activates its foreground tab even when auto-select is off')
  const selectedWithoutActive = await selectedSessionTab.innerText()
  assert.ok(selectedWithoutActive.includes(HOST_NAME) && selectedWithoutActive.includes('已连接') && !selectedWithoutActive.includes('后台已连接'), 'first connection gets focus with no hidden background state: ' + selectedWithoutActive)
  assert.equal(await selectedSessionTab.locator('.sd-unread').count(), 0)
  await until(async () => (await page.locator('.xd-term-screen').count()) === 1 && (await page.locator('.xd-term-screen').getAttribute('data-cursor-shape')) === 'bar', 'foreground connection opens a fresh terminal for the only session')
  assert.equal((await getJson('/bootstrap')).settings.values['layout.autoSelectNewTab'], false)
  // (7) Layout panel controls: Stage 06 replaced the legacy panel-order toggles with
  // preset/slot/anchor controls. Full layout behavior is covered by verify-stage06-workbench.mjs;
  // here we only confirm the panel still opens with the new controls and closes without touching the layout.
  {
    const layoutButton = page.getByRole('button', { name: '布局与尺寸', exact: true })
    await layoutButton.click()
    const layoutPanel = page.locator('#sd-layout-panel')
    await until(async () => await layoutPanel.isVisible(), 'layout panel opens for layout controls')
    assert.ok((await layoutPanel.locator('[data-preset]').count()) > 0, 'layout panel exposes preset buttons')
    assert.ok((await layoutPanel.getByRole('button', { name: '全部恢复默认', exact: true }).count()) === 1, 'layout panel exposes reset action')
    await layoutButton.click(); await until(async () => !(await layoutPanel.isVisible()), 'closing layout controls restores the workspace height')
    console.log('PASS layout-panel: opens with preset and reset controls; detailed layout behavior covered by verify-stage06-workbench')
  }

  // WS-07 legacy layout assertions were superseded by the Stage 06 workbench layout (default full-height terminal,
  // docked tools and preset/slot controls); verify-stage06-workbench.mjs owns those geometry assertions now.
  await page.evaluate(verifySessionTabs)
  console.log('PASS SES-01/02/03: reorder, rename, disconnect, reconnect, duplicate, close and retain quick connect')
  assert.deepEqual(errors, [], "no uncaught page errors")
  console.log("PASS terminal: keyboard whoami -> tester, command bar pwd -> /home/tester, snapshot seq " + snap1.seq + " -> " + snap2.seq)
  console.log("PASS files: SFTP listing [notes.txt, projects]; upload/download byte-exact " + uploadBytes.length + " bytes; browser download verified")
  console.log("PASS monitor: CPU " + second.cpu + ", memory " + second.mem + ", network " + second.net + ", identity " + second.id + ", samples=" + fixture.state.monitorTick)
  console.log("PASS tools: processes/network/commands rendered remote SSH output; whoami + uname -a exited 0")
  console.log("PASS multi-session: background unread/select, auto-select off/on persisted, no-active activation, first terminal retained")
  console.log("BROWSER_STAGE03_EXTENSIONS_OK")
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
  if (uploadDir) await rm(uploadDir, { recursive: true, force: true }).catch(() => {})
  if (downloadedLocalPath) await rm(downloadedLocalPath, { force: true }).catch(() => {})
}
