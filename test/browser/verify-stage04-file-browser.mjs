// Stage 04.1 FILE-01 real-browser acceptance: real loopback SSH/SFTP fixture, temporary production store/API,
// production client bundle in headless Chrome. Covers dual-pane listing, path/breadcrumb modes, long paths,
// Unicode/spaces, relative paths, error recovery and independent session-scoped browsing.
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
  const files = new Map([
    [HOME + "/notes.txt", Buffer.from("shelldock stage04 fixture\n")],
    [HOME + "/projects/readme.md", Buffer.from("# fixture project\n")],
    [chineseVersion + "/说明.txt", Buffer.from("中文路径与空格验证。\n")],
    [DEEP + "/交付清单.txt", Buffer.from("第一项：文件和路径均可读。\n")],
  ])
  const dirs = new Set([HOME, HOME + "/projects", HOME + "/empty", HOME + "/受限目录", chineseRoot, chineseVersion, chineseArchive, chineseReport, DEEP])
  const protectedDirs = new Set([HOME + "/受限目录"])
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
    sftp.on("OPENDIR", (reqid, remote) => { const abs = resolve(remote); if (protectedDirs.has(abs)) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED); if (files.has(abs)) return sftp.status(reqid, STATUS_CODE.FAILURE); if (!dirs.has(abs)) return absent(reqid); sftp.handle(reqid, mk({ kind: "dir", path: abs, done: false })) })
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


const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-stage04-"))
let store, connections, terminal, transfers, monitor, api, server, browser, fixture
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
  base = "http://127.0.0.1:" + server.address().port
  const post = async (route, body) => {
    const response = await fetch(base + "/shelldock/api" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    const text = await response.text(); assert.equal(response.status, 200, route + " -> " + text); return JSON.parse(text)
  }
  const getJson = async route => { const response = await fetch(base + "/shelldock/api" + route); const text = await response.text(); assert.equal(response.status, 200, route + " -> " + text); return JSON.parse(text) }
  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } })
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
  check(JSON.stringify(await table.locator("thead th").allInnerTexts()) === JSON.stringify(["名称", "大小", "权限", "修改时间"]), "file table exposes name, size, permissions and modified time columns")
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
  await go(VERSION)
  await expectPath(VERSION, "second session browses Unicode directory")
  await until(async () => (await rows()).includes("文档归档"), "second session lists version contents")
  await sessionTabs.filter({ hasText: HOST_NAME }).locator(".sd-tab-label").click()
  await until(async () => (await selectedTab.innerText()).includes(HOST_NAME), "select first session tab")
  await expectPath(HOME + "/projects", "first session retained its own directory")
  await until(async () => JSON.stringify(await rows()) === JSON.stringify(["readme.md"]), "first session retained its own rows")
  check(true, "switching sessions restores the first session directory independently")
  await sessionTabs.filter({ hasText: SECOND_HOST }).locator(".sd-tab-label").click()
  await until(async () => (await selectedTab.innerText()).includes(SECOND_HOST), "select second session tab")
  await expectPath(VERSION, "second session retained its own directory")
  await until(async () => (await rows()).includes("文档归档"), "second session retained its own rows")
  check(true, "two live SFTP sessions keep independent controller state and selection")
  await sessionTabs.filter({ hasText: HOST_NAME }).locator(".sd-tab-label").click()
  await expectPath(HOME + "/projects", "first selected again for disconnect")
  const live = (await getJson("/sessions")).sessions
  check(live.length === 2, "two real SSH sessions owned by server")
  const firstLive = live.find(item => item.title === HOST_NAME)
  assert.ok(firstLive, "first session server-side identity")
  await post("/hosts/disconnect", { sessionId: firstLive.sessionId })
  await until(async () => await selectedTab.getAttribute("data-tab-status") === "disconnected", "SSE marks first tab disconnected")
  const unavailable = page.locator("#sd-tool-pane .xd-files-unavailable")
  await unavailable.waitFor({ state: "visible" })
  check((await unavailable.innerText()).includes("SSH 连接已断开") && (await pane.locator("table").count()) === 0 && (await pane.locator(".xd-tree-row").count()) === 0, "disconnected session hides cached SFTP rows and tree instead of presenting stale results")
  await sessionTabs.filter({ hasText: SECOND_HOST }).locator(".sd-tab-label").click()
  await until(async () => (await selectedTab.innerText()).includes(SECOND_HOST), "select unaffected second session")
  await expectPath(VERSION, "other session survives first disconnect")
  await until(async () => (await rows()).includes("文档归档"), "other session rows remain live")
  check(true, "disconnecting one session does not invalidate the other session directory")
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
  try { if (server) { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing } } catch {}
  try { store?.close() } catch {}
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
}
