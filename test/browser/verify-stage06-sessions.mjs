// Stage 06 part 1 real-browser verification: session experience (rename / restore / search / document title),
// close-all summary confirmation from the tab-list blank area, and reconnect history retention.
// Runs the production client bundle against a real temp store, production API/services and a loopback ssh2 fixture.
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
const HOST_NAME = "stage06-sessions-fixture"
const HOST_TWO = "stage06-second-fixture"
const HOME = "/home/" + USERNAME
const PROJECTS = HOME + "/projects"
const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, message, timeout = 15000) => {
  const deadline = Date.now() + timeout
  for (;;) {
    try { if (await check()) return } catch {}
    if (Date.now() >= deadline) throw new Error("Timed out: " + message)
    await sleep(60)
  }
}

// Multi-shell ssh2 fixture. Every shell records its own input and cwd (via OSC 7 on cd), can be told to exit,
// and the next session-channel open can be refused to emulate MaxSessions / an administratively refused channel.
function startSshFixture() {
  const files = new Map([
    [HOME + "/notes.txt", Buffer.from("shelldock stage06 fixture\n")],
    [PROJECTS + "/readme.md", Buffer.from("# stage06 fixture project\n")],
  ])
  const dirs = new Set([HOME, PROJECTS])
  const clients = new Set()
  const state = { shells: [], pty: [], rejectedSessions: 0, rejectNextSession: false, rejectAuth: false, execCommands: [], sftpReads: 0 }
  const attr = p => dirs.has(p)
    ? { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
    : files.has(p) ? { mode: 0o100644, uid: 1000, gid: 1000, size: files.get(p).length, atime: 1700000000, mtime: 1700000000 } : null
  const resolve = remote => { const raw = String(remote || "."); const abs = raw.startsWith("/") ? raw : path.posix.join(HOME, raw); return path.posix.resolve(abs).replace(/\/+$/, "") || "/" }

  function serveShell(stream) {
    const shell = { id: state.shells.length + 1, input: "", cwd: HOME }
    state.shells.push(shell)
    const prompt = () => USERNAME + "@tester-box:" + (shell.cwd === HOME ? "~" : shell.cwd.startsWith(HOME + "/") ? "~/" + shell.cwd.slice(HOME.length + 1) : shell.cwd) + "$ "
    stream.write(prompt())
    let line = ""; let last = ""
    stream.on("data", chunk => {
      const text = chunk.toString("utf8")
      shell.input += text
      for (const ch of text) {
        if (ch === "\n" && last === "\r") { last = ch; continue }
        last = ch
        if (ch === "\r" || ch === "\n") {
          const command = line.trim(); line = ""
          stream.write("\r\n")
          if (command === "exit") { stream.exit(0); stream.end(); return }
          if (command === "whoami") stream.write(USERNAME + "\r\n")
          else if (command === "pwd") stream.write(shell.cwd + "\r\n")
          else if (command.startsWith("echo ")) stream.write(command.slice(5) + "\r\n")
          else if (command === "cd" || command.startsWith("cd ")) {
            const raw = command === "cd" ? HOME : command.slice(3).trim()
            const target = raw === "~" ? HOME : resolve(raw)
            if (dirs.has(target)) { shell.cwd = target; stream.write(ESC + "]7;file://tester-box" + target + BEL) }
            else stream.write("cd: no such directory: " + raw + "\r\n")
          } else if (command) stream.write("OUT:" + command + "\r\n")
          stream.write(prompt())
        } else if (ch === "\u007f" || ch === "\b") { if (line.length) { line = line.slice(0, -1); stream.write("\b \b") } }
        else if (ch >= " ") { line += ch; stream.write(ch) }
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
      if (writing) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
      if (!files.has(remote)) return absent(reqid)
      sftp.handle(reqid, mk({ kind: "file", path: remote }))
    })
    sftp.on("READ", (reqid, handle, offset, length) => {
      const h = get(handle); const data = h && h.kind === "file" ? files.get(h.path) : null
      if (!data || offset >= data.length) return sftp.status(reqid, STATUS_CODE.EOF)
      state.sftpReads++
      sftp.data(reqid, data.subarray(offset, offset + length))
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
      const planned = [...[...dirs].filter(d => d !== base && path.posix.dirname(d) === base).map(d => path.posix.basename(d)), ...[...files.keys()].filter(f => path.posix.dirname(f) === base).map(f => path.posix.basename(f))]
      const entries = [".", "..", ...planned].map(name => {
        const full = name === "." ? base : name === ".." ? path.posix.dirname(base) : path.posix.join(base, name)
        const attrs = attr(full) || { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
        return { filename: name, longname: name, attrs }
      })
      sftp.name(reqid, entries)
    })
    sftp.on("CLOSE", (reqid, handle) => { handles.delete(Buffer.from(handle).toString("hex")); sftp.status(reqid, STATUS_CODE.OK) })
    sftp.on("error", () => {})
  }

  const hostKey = sshUtils.generateKeyPairSync("rsa", { bits: 2048 }).private
  const sshServer = new SshServer({ hostKeys: [hostKey] }, client => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("error", () => {})
    client.on("authentication", ctx => {
      if (!state.rejectAuth && ctx.method === "password" && ctx.username === USERNAME && ctx.password === PASSWORD) return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("session", (accept, reject) => {
        if (state.rejectNextSession) { state.rejectNextSession = false; state.rejectedSessions += 1; reject(); return }
        const session = accept()
        session.on("pty", (accept, reject, info) => { state.pty.push({ term: info && info.term, cols: info && info.cols, rows: info && info.rows, modes: info && info.modes ? { ...info.modes } : null }); accept() })
        session.on("window-change", a => a && a())
        session.on("env", a => a && a())
        session.on("shell", a => serveShell(a()))
        session.on("exec", (a, rej, info) => {
          const command = String((info && info.command) || "")
          state.execCommands.push(command)
          const stream = a()
          stream.write("EXEC:" + command + "\n")
          stream.exit(0); stream.end()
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

const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-stage06-sessions-"))
let store, connections, terminal, transfers, monitor, api, server, browser, fixture
const pageErrors = []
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
  const openTerminals = async () => (await getJson("/terminal/list")).terminals.filter(t => t.state === "open")
  const sessionCount = async () => (await getJson("/sessions")).sessions.length

  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1600, height: 1000 } })
  const page = await context.newPage()
  page.on("pageerror", error => pageErrors.push(error.stack || String(error)))
  await page.goto(base)
  await page.evaluate(() => window.__harness.start())
  await page.locator("[data-testid=open-shelldock]").waitFor({ timeout: 20000 })
  await page.locator("[data-testid=open-shelldock]").click()
  await page.locator("[data-testid=workspace-grid]").waitFor({ timeout: 20000 })

  const search = page.locator('.sd-quick input[type="search"][aria-label="搜索连接"]')
  const tabRows = page.locator(".qh-tabs .sd-session-tab")
  const paneEls = page.locator(".sd-pane")
  const paneById = id => page.locator('.sd-pane[data-pane-id="' + id + '"]')
  const termOf = scope => scope.locator(".xd-term")
  const screenOf = scope => scope.locator(".xd-term .xd-term-screen")
  const linesOf = async scope => (await termOf(scope).locator(".xd-term-line").allInnerTexts()).map(t => t.split(String.fromCharCode(160)).join(" ").trim())
  const screenText = async scope => (await linesOf(scope)).join("\n")
  const selectedTabLabel = async () => (await page.locator(".qh-tabs .sd-session-tab[data-selected=true] .sd-tab-label").first().innerText()).trim()
  const blankRightClick = async () => {
    const blank = page.locator(".sd-tabs-blank")
    await blank.waitFor()
    const box = await blank.boundingBox()
    assert.ok(box && box.width >= 8 && box.height >= 8, "blank tab-list area has a clickable size")
    await blank.click({ button: "right", position: { x: Math.max(2, Math.min(12, box.width - 3)), y: Math.max(2, Math.min(8, box.height - 3)) } })
  }
  const saveHost = (name, port) => post("/hosts/save", { name, address: "127.0.0.1", port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: { exec: { enabled: true } } })
  const connectViaQuick = async (name) => {
    await search.fill("")
    const row = page.locator(".sd-quick [role=option][data-kind=host]", { hasText: name }).first()
    await until(async () => (await row.count()) > 0, "saved host appears in quick connect: " + name)
    const before = (await openTerminals()).length
    await row.dblclick()
    const dialog = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" })
    const deadline = Date.now() + 15000
    let trusted = false
    while (Date.now() < deadline) {
      if (await dialog.isVisible().catch(() => false)) { await dialog.getByRole("button", { name: /核对无误，信任并连接/ }).click(); trusted = true; break }
      if ((await openTerminals()).length > before || await page.getByRole("alertdialog").count() > 0) break
      await sleep(80)
    }
    if (!trusted) {
      // Another host dialog (for example a failure) should surface, not hang the wait.
      const other = page.getByRole("alertdialog")
      if (await other.count() && await other.isVisible().catch(() => false)) {
        const text = await other.innerText()
        if (!text.includes("核对主机指纹")) throw new Error("Unexpected dialog while connecting " + name + ": " + text)
      }
    }
    await until(async () => (await openTerminals()).length > before, "a new terminal opens for " + name, 25000)
  }
  const openSettings = async () => {
    await page.getByRole("button", { name: "选项中心", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "选项中心" })
    await dialog.waitFor({ state: "visible" })
    return dialog
  }
  const setConfirmClose = async (enabled) => {
    const dialog = await openSettings()
    await dialog.locator("#sd-tab-layout").click()
    const control = dialog.locator('[id="sd-control-layout.confirmCloseSession"]')
    await control.waitFor()
    const checked = await control.isChecked()
    if (checked !== enabled) await control.click()
    assert.equal(await control.isChecked(), enabled)
    await dialog.getByRole("button", { name: "应用并保存" }).click()
    await until(async () => (await dialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "settings saved")
    await dialog.getByRole("button", { name: "关闭选项中心" }).click()
    await until(async () => (await page.getByRole("dialog", { name: "选项中心" }).count()) === 0, "settings dialog closed")
  }
  const sendInPane = async (pane, text) => {
    await screenOf(pane).click()
    await page.keyboard.type(text, { delay: 8 })
    await page.keyboard.press("Enter")
  }
  const tabMenuFor = async (label) => {
    await tabRows.filter({ hasText: label }).first().click({ button: "right" })
    const menu = page.locator('.sd-tab-menu[role="menu"]')
    await menu.waitFor()
    return menu
  }

  await saveHost(HOST_NAME, fixture.port)
  await connectViaQuick(HOST_NAME)
  await until(async () => (await screenText(paneEls.first())).includes("tester@tester-box"), "first prompt renders")
  assert.equal(await tabRows.count(), 1)
  assert.equal(await page.title(), HOST_NAME + " · 远港", "document title names the active session")

  // SET-02 / SET-03: change display preferences without replacing the open shell.
  {
    const before = (await openTerminals()).map(t => t.terminalId)
    const screen = screenOf(paneEls.first())
    const original = await screen.elementHandle()
    const dark = await screen.evaluate(el => getComputedStyle(el).backgroundImage)
    const draft = page.locator(".xd-term-command input").first()
    await draft.fill("原样保留 {0} $&")
    await openSettings()
    const applyDisplay = async (language, appearance, follow, expectedLang, expectedTheme) => {
      await page.locator("#sd-tab-general").click()
      await page.locator('[id="sd-control-general.language"]').selectOption(language)
      await page.locator('[id="sd-control-general.appearance"]').selectOption(appearance)
      await page.locator("#sd-tab-terminal").click()
      await page.locator('[id="sd-control-terminal.followAppearance"]').setChecked(follow)
      await page.locator(".sd-modal-actions .primary").click()
      await until(async () => page.evaluate(([lang, theme, follow]) => {
        const root = document.querySelector(".sd-root")
        return root.lang === lang && root.dataset.theme === theme &&
          document.querySelector(".xd-term-screen")?.dataset.followAppearance === String(follow) &&
          !!document.querySelector(".sd-modal-message.ok")
      }, [expectedLang, expectedTheme, follow]), "display settings applied")
      assert.ok(await original.evaluate(el => el.isConnected), "same live terminal element")
      assert.deepEqual((await openTerminals()).map(t => t.terminalId), before)
      assert.equal(await draft.inputValue(), "原样保留 {0} $&")
    }
    await applyDisplay("en", "light", false, "en", "light")
    assert.equal(await screen.getAttribute("aria-label"), "Interactive terminal output")
    assert.equal(await screen.evaluate(el => getComputedStyle(el).backgroundImage), dark)
    await applyDisplay("en", "light", true, "en", "light")
    assert.equal(await screen.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(247, 251, 252)")
    await applyDisplay("zh-CN", "dark", true, "zh-CN", "dark")
    assert.equal(await screen.evaluate(el => getComputedStyle(el).backgroundImage), dark)
    await applyDisplay("system", "system", false, "zh-CN", "dark")
    await page.getByRole("button", { name: "关闭选项中心" }).click()
    await draft.fill("")
    await original.dispose()
    console.log("PASS SET-02/03 live language, appearance, terminal palette and draft")
  }

  // ---------------- SES-04: rename / restore / search / title ----------------
  console.log("CHECK SES-04 rename and restore")
  const firstRow = tabRows.first()
  const menu1 = await tabMenuFor(HOST_NAME)
  await menu1.locator('[data-menu-action="rename"]').click()
  const renameInput = firstRow.locator("input.sd-tab-rename-input")
  await renameInput.waitFor()
  await until(async () => await renameInput.evaluate(el => el === document.activeElement), "rename input takes focus")
  assert.equal(await renameInput.inputValue(), HOST_NAME, "rename input starts with the current label")
  await renameInput.fill("构建会话")
  await renameInput.press("Enter")
  await until(async () => (await firstRow.locator(".sd-tab-label").innerText()).trim() === "构建会话", "tab shows the custom name")
  assert.equal(await renameInput.count(), 0)
  await until(async () => await page.title() === "构建会话 · 远港", "document title follows the custom name")
  assert.ok((await firstRow.innerText()).includes("已连接"), "rename does not touch the connection")

  const sessionResult = page.locator('.sd-quick [role="option"][data-kind="session"]')
  await search.fill("构建会话")
  await until(async () => await sessionResult.count() === 1, "quick search finds the renamed session")
  assert.ok((await sessionResult.innerText()).includes("构建会话"), "search hit shows the session label")
  await sessionResult.click()
  await until(async () => await firstRow.getAttribute("data-selected") === "true", "clicking the session hit activates that tab")
  await search.fill("no-such-session-zzz")
  await until(async () => await sessionResult.count() === 0, "non-matching query lists no session")
  assert.ok((await page.locator(".sd-quick").innerText()).includes("没有"), "empty query state explains that nothing matched")
  await search.fill("")
  await until(async () => (await page.locator('.sd-quick [role="option"][data-kind="host"]').count()) > 0, "clearing search restores the host list")

  const menu2 = await tabMenuFor("构建会话")
  await menu2.locator('[data-menu-action="restore-name"]').click()
  await until(async () => (await firstRow.locator(".sd-tab-label").innerText()).trim() === HOST_NAME, "restore name returns to the host name")
  await until(async () => await page.title() === HOST_NAME + " · 远港", "document title follows the restored name")

  // ---------------- SES-05: close-all from the blank tab-list area ----------------
  console.log("CHECK SES-05 close-all confirmation")
  await setConfirmClose(true)
  await blankRightClick()
  const blankMenu = page.locator('.sd-tab-menu[data-tab-menu="blank"]')
  await blankMenu.waitFor()
  assert.equal(await blankMenu.locator('[role="menuitem"]').count(), 1, "blank area offers only close-all")
  assert.ok((await blankMenu.innerText()).includes("关闭全部"))
  await blankMenu.locator('[data-menu-action="close-all"]').click()
  let confirm = page.getByRole("alertdialog")
  await confirm.waitFor({ state: "visible" })
  const confirmText = await confirm.innerText()
  assert.ok(confirmText.includes("关闭全部会话"), "close-all asks once with a summary title: " + confirmText)
  assert.ok(confirmText.includes("断开 1 个活动 SSH 会话"), "summary counts active SSH sessions: " + confirmText)
  assert.ok(confirmText.includes("不会退出") || confirmText.includes("保持打开"), "summary explains the app stays open: " + confirmText)
  await confirm.getByRole("button", { name: "取消" }).click()
  await until(async () => (await page.getByRole("alertdialog").count()) === 0, "cancel dismisses the confirmation")
  await until(async () => (await page.locator(".sd-toast").innerText()).includes("全部会话保持不变"), "cancel reports that nothing changed")
  assert.equal(await tabRows.count(), 1, "cancel keeps the tab open")
  assert.equal(await sessionCount(), 1, "cancel keeps the SSH session connected")
  assert.equal((await openTerminals()).length, 1, "cancel keeps the terminal open")
  assert.ok((await screenText(paneEls.first())).includes("tester@tester-box"), "cancel leaves the shell usable")

  await blankRightClick()
  await page.locator('.sd-tab-menu[data-tab-menu="blank"] [data-menu-action="close-all"]').click()
  confirm = page.getByRole("alertdialog")
  await confirm.waitFor({ state: "visible" })
  await confirm.getByRole("button", { name: "全部关闭" }).click()
  await until(async () => await tabRows.count() === 0, "confirm closes every tab")
  await until(async () => await sessionCount() === 0 && (await openTerminals()).length === 0, "confirm disconnects every session and ends every terminal")
  assert.equal(await page.locator("[data-testid=workspace-grid]").count(), 1, "closing all sessions does not exit the workspace")
  await until(async () => (await page.locator(".sd-toast").innerText()).includes("已关闭全部会话"), "close-all reports the result")

  console.log("CHECK SES-05 without confirmation setting")
  await setConfirmClose(false)
  await connectViaQuick(HOST_NAME)
  await until(async () => (await screenText(paneEls.first())).includes("tester@tester-box"), "second connection renders its prompt")
  assert.equal(await tabRows.count(), 1)
  await blankRightClick()
  await page.locator('.sd-tab-menu[data-tab-menu="blank"] [data-menu-action="close-all"]').click()
  await until(async () => await tabRows.count() === 0 && await sessionCount() === 0 && (await openTerminals()).length === 0, "close-all with confirmation disabled closes immediately")
  assert.equal(await page.getByRole("alertdialog").count(), 0, "no confirmation dialog when the setting is off")
  assert.equal(await page.locator("[data-testid=workspace-grid]").count(), 1, "immediate close-all keeps the app open")
  console.log("PASS stage06-sessions part 1")

  // ---------------- SES-09: disconnect keeps the last frame; reconnect keeps old main-screen history ----------------
  console.log("CHECK SES-09 reconnect history")
  await connectViaQuick(HOST_NAME)
  const firstPane = paneEls.first()
  await until(async () => (await screenText(firstPane)).includes("tester@tester-box"), "fresh shell prompt after reconnect")
  await sendInPane(firstPane, "echo HISTORY-MARK-1")
  await until(async () => (await linesOf(firstPane)).includes("HISTORY-MARK-1"), "marker output renders")
  const shellsBeforeDisconnect = fixture.state.shells.length
  let m = await tabMenuFor(HOST_NAME)
  await m.locator('[data-menu-action="disconnect"]').click()
  await until(async () => (await openTerminals()).length === 0, "disconnect ends the shell")
  await until(async () => (await page.locator(".xd-term-screen").count()) === 1 && (await screenText(firstPane)).includes("HISTORY-MARK-1"), "disconnected view keeps the last frame")
  const disconnectedText = await termOf(firstPane).innerText()
  assert.ok(disconnectedText.includes("SSH 连接已断开"), "disconnected view explains why input is unavailable")
  assert.ok(disconnectedText.includes("重新连接"), "disconnected view offers a reconnect entry")

  fixture.state.rejectAuth = true
  const loginDialog = page.getByRole("dialog", { name: "输入 SSH 密码" })
  for (let attempt = 1; attempt <= 2; attempt++) {
    const inline = termOf(firstPane).getByRole("button", { name: "重新连接" })
    if (await inline.count()) await inline.first().click()
    else {
      const retryMenu = await tabMenuFor(HOST_NAME)
      await retryMenu.locator('[data-menu-action="reconnect"]').click()
    }
    await until(async () => (await tabRows.first().getAttribute("data-tab-status")) === "failed" && (await loginDialog.count()) > 0, "failed reconnect attempt " + attempt + " asks for credentials", 25000)
    assert.ok((await loginDialog.innerText()).includes("SSH 认证失败"), "failed auth is explained to the user (attempt " + attempt + ")")
    assert.equal(await screenOf(firstPane).count(), 1, "failed reconnect keeps the old screen (attempt " + attempt + ")")
    assert.ok((await screenText(firstPane)).includes("HISTORY-MARK-1"), "failed reconnect keeps old output (attempt " + attempt + ")")
    assert.ok((await screenText(firstPane)).includes("tester@tester-box"), "failed reconnect keeps the old prompt (attempt " + attempt + ")")
    assert.equal(fixture.state.shells.length, shellsBeforeDisconnect, "failed reconnect opens no shell (attempt " + attempt + ")")
    assert.equal((await openTerminals()).length, 0, "failed reconnect leaves no open terminal (attempt " + attempt + ")")
    await loginDialog.getByRole("button", { name: "取消", exact: true }).click()
    await until(async () => (await loginDialog.count()) === 0, "credential prompt can be dismissed without clearing the tab")
    assert.equal(await tabRows.count(), 1, "session tab survives a failed reconnect")
  }
  fixture.state.rejectAuth = false
  const reconnectMenu = await tabMenuFor(HOST_NAME)
  await reconnectMenu.locator('[data-menu-action="reconnect"]').click()
  await until(async () => (await tabRows.first().getAttribute("data-tab-status")) === "connected" && (await openTerminals()).length === 1, "reconnect succeeds once authentication is accepted", 25000)
  await until(async () => (await screenText(firstPane)).includes("HISTORY-MARK-1") && (await screenText(firstPane)).includes("tester@tester-box"), "reconnected shell shows retained history and a fresh prompt")
  assert.equal(fixture.state.shells.length, shellsBeforeDisconnect + 1, "reconnect starts exactly one new shell")
  await sendInPane(firstPane, "echo AFTER-RECONNECT")
  await until(async () => (await linesOf(firstPane)).includes("AFTER-RECONNECT"), "new shell accepts input after reconnect")
  const reconnectedLines = await linesOf(firstPane)
  assert.ok(reconnectedLines.indexOf("HISTORY-MARK-1") >= 0 && reconnectedLines.indexOf("HISTORY-MARK-1") < reconnectedLines.indexOf("AFTER-RECONNECT"), "old output sits above new shell output")
  console.log("PASS SES-09 reconnect history")

  // ================= SES-10/11/12: multi-pane terminals, layout and focus routing =================
  console.log("CHECK SES-10 split right/down, independent shells and focus")
  const paneInfo = () => page.evaluate(() => Array.from(document.querySelectorAll(".sd-pane")).map(el => ({ id: el.getAttribute("data-pane-id"), focused: el.getAttribute("data-focused") === "true", label: el.getAttribute("aria-label") || "" })))
  const focusedPaneId = async () => { const found = (await paneInfo()).find(item => item.focused); return found ? found.id : null }
  const shellWith = needle => { for (let i = fixture.state.shells.length - 1; i >= 0; i--) if (fixture.state.shells[i].input.includes(needle)) return i; return -1 }
  const appears = (text, needle) => text.split(needle).length - 1
  const paneStyle = pane => pane.evaluate(el => { const cs = getComputedStyle(el); return { opacity: cs.opacity, boxShadow: cs.boxShadow } })
  const exactLines = async (pane, text) => (await linesOf(pane)).filter(line => line === text).length
  const paneBoxes = () => page.evaluate(() => { const out = {}; for (const el of document.querySelectorAll(".sd-pane")) { const r = el.getBoundingClientRect(); out[el.getAttribute("data-pane-id")] = { x: r.x, y: r.y, width: r.width, height: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 } } return out })
  const paneVisibleCount = () => paneEls.evaluateAll(els => els.filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== "none" }).length)
  const dragHold = async (x0, y0, x1, y1, steps) => { await page.mouse.move(x0, y0); await page.mouse.down(); await page.mouse.move(x1, y1, { steps: steps || 10 }) }
  const pickToolTab = async id => { const button = page.locator("#sd-tool-tab-" + id); if ((await button.getAttribute("aria-pressed")) !== "true") await button.click(); await until(async () => (await button.getAttribute("aria-pressed")) === "true", "tool tab " + id + " is selected") }
  const paneReady = async pane => (await pane.locator("input.sd-command-input").getAttribute("placeholder")) === "输入命令，Enter 发送"

  let ids = (await paneInfo()).map(item => item.id)
  assert.equal(ids.length, 1, "one pane before splitting")
  const p1Id = ids[0]
  const p1 = paneById(p1Id)
  await sendInPane(p1, "echo P1-OK")
  await until(async () => (await linesOf(p1)).includes("P1-OK"), "first pane prints its own marker")
  const leftShell = shellWith("echo P1-OK")
  assert.ok(leftShell >= 0, "first pane owns a shell")

  await page.locator('[data-pane-action="split-right"]').click()
  await until(async () => (await paneEls.count()) === 2 && (await openTerminals()).length === 2, "splitting right opens a second shell")
  ids = (await paneInfo()).map(item => item.id)
  const p2Id = ids.find(id => id !== p1Id)
  assert.ok(p2Id, "second pane has its own id")
  const p2 = paneById(p2Id)
  await until(async () => (await screenText(p2)).includes("tester@tester-box"), "second pane shows its own prompt")
  assert.equal(await focusedPaneId(), p2Id, "new pane takes focus")
  assert.equal(await page.locator(".sd-pane-workspace").getAttribute("data-focused-pane"), p2Id)
  const misaligned = await page.evaluate(() => {
    const issues = []
    // Use a copy of the chrome so this check never resizes a live PTY.
    const pane = document.querySelector(".sd-pane")
    const probe = pane.cloneNode(false)
    probe.style.cssText = "position:absolute;visibility:hidden;left:0;top:0;width:120px"
    probe.append(pane.querySelector(".sd-pane-head").cloneNode(true))
    pane.parentElement.append(probe)
    try {
      const buttons = probe.querySelectorAll("button")
      if (buttons.length !== 5 || probe.offsetWidth !== 120) issues.push("unexpected split layout")
      const box = probe.getBoundingClientRect()
      for (const b of buttons) {
        const r = b.getBoundingClientRect()
        if (!r.width || r.left < box.left || r.right > box.right + 0.5) issues.push(b.ariaLabel)
      }
      for (const b of document.querySelectorAll(".sd-quick-heading button,.qh-tabs .sd-iconbtn,.sd-pane-head button")) {
        const r = b.getBoundingClientRect()
        const icon = b.querySelector("svg")?.getBoundingClientRect()
        if (!icon || Math.abs(icon.left + icon.right - r.left - r.right) > 1 ||
            Math.abs(icon.top + icon.bottom - r.top - r.bottom) > 1) issues.push(b.ariaLabel)
      }
      const tabs = document.querySelector(".qh-rail")
      if (tabs.scrollWidth > tabs.clientWidth) issues.push("clipped tools")
      return issues
    } finally { probe.remove() }
  })
  assert.deepEqual(misaligned, [], "pane and toolbar actions fit and have centered icons")
  assert.ok((await p2.getAttribute("aria-label")).includes("焦点"), "focused pane is labelled")
  assert.ok(!(await p1.getAttribute("aria-label")).includes("焦点"), "old pane is not labelled focused")
  const focusStyles = { a: await paneStyle(p1), b: await paneStyle(p2) }
  assert.equal(focusStyles.b.opacity, "1", "focused pane is fully opaque")
  assert.equal(focusStyles.a.opacity, "1", "unfocused output stays readable")
  assert.notEqual(focusStyles.b.boxShadow, focusStyles.a.boxShadow, "only the active pane has the accent edge")
  assert.notEqual(focusStyles.b.boxShadow, "none")
  assert.ok((await p2.getAttribute("aria-label")).includes("分屏 2"), "second pane is labelled as split 2")
  assert.ok((await tabRows.first().locator(".sd-pane-count").innerText()).includes("2"), "tab row shows the split count 2")
  await sendInPane(p2, "echo P2-OK")
  await until(async () => (await linesOf(p2)).includes("P2-OK"), "second pane prints its own marker")
  const rightShell = shellWith("echo P2-OK")
  assert.ok(rightShell !== leftShell, "each pane has an independent shell")
  assert.ok(fixture.state.shells[leftShell].input.includes("echo P1-OK") && !fixture.state.shells[leftShell].input.includes("echo P2-OK"), "first shell only received its own input")
  assert.ok(fixture.state.shells[rightShell].input.includes("echo P2-OK") && !fixture.state.shells[rightShell].input.includes("echo P1-OK"), "second shell only received its own input")

  await sendInPane(p1, "echo R1")
  await until(async () => (await linesOf(p1)).includes("R1"), "old pane still accepts input after focus moved")
  await until(async () => (await focusedPaneId()) === p1Id, "clicking the old pane gives it focus back")
  const swapped = { a: await paneStyle(p1), b: await paneStyle(p2) }
  assert.equal(swapped.a.opacity, "1", "clicked pane becomes fully opaque")
  assert.equal(swapped.a.boxShadow, focusStyles.b.boxShadow, "accent edge follows focus")
  assert.equal(swapped.b.opacity, "1", "previously focused pane remains readable")

  await p2.locator('[data-pane-action="split-down"]').click()
  await until(async () => (await paneEls.count()) === 3 && (await openTerminals()).length === 3, "splitting down opens a third shell")
  ids = (await paneInfo()).map(item => item.id)
  const p3Id = ids.find(id => id !== p1Id && id !== p2Id)
  assert.ok(p3Id, "third pane has its own id")
  const p3 = paneById(p3Id)
  await until(async () => (await screenText(p3)).includes("tester@tester-box"), "third pane shows its own prompt")
  assert.equal(await focusedPaneId(), p3Id, "third pane takes focus")
  assert.ok((await p3.getAttribute("aria-label")).includes("分屏 3"), "third pane is labelled as split 3")
  assert.ok((await tabRows.first().locator(".sd-pane-count").innerText()).includes("3"), "tab row shows the split count 3")
  await sendInPane(p3, "echo P3-OK")
  await until(async () => (await linesOf(p3)).includes("P3-OK"), "third pane prints its own marker")
  console.log("PASS SES-10 independent panes and focus frame")

  console.log("CHECK SES-10 maximize and restore keep every shell alive")
  await p3.locator('[data-pane-action="maximize"]').click()
  await until(async () => (await page.locator(".sd-pane-workspace.sd-pane-maximized").count()) === 1 && (await paneVisibleCount()) === 1, "maximizing shows only the focused pane")
  assert.equal(await paneEls.count(), 3, "hidden panes stay mounted so their shells stay alive")
  assert.equal(await p3.locator('[data-pane-action="maximize"]').getAttribute("aria-pressed"), "true", "maximize button reports pressed")
  assert.equal((await openTerminals()).length, 3, "maximizing does not end the other shells")
  await sendInPane(p3, "echo MAXIMIZED")
  await until(async () => (await linesOf(p3)).includes("MAXIMIZED"), "focused pane works while maximized")
  await p3.locator('[data-pane-action="maximize"]').click()
  await until(async () => (await paneVisibleCount()) === 3 && (await page.locator(".sd-pane-workspace.sd-pane-maximized").count()) === 0, "restoring shows every pane again")
  assert.equal((await openTerminals()).length, 3, "restoring keeps all shells open")
  await sendInPane(p1, "echo AFTER-MAX")
  await until(async () => (await linesOf(p1)).includes("AFTER-MAX"), "pane hidden during maximize still accepts input afterwards")
  await sendInPane(p2, "echo AFTER-MAX-2")
  await until(async () => (await linesOf(p2)).includes("AFTER-MAX-2"), "second hidden pane still accepts input afterwards")
  console.log("PASS SES-10 maximize and restore")

  console.log("CHECK SES-11 divider, minimum sizes, equalize")
  const rowSplit = page.locator(".sd-pane-split-row").first()
  const rowSplitId = await rowSplit.getAttribute("data-split-id")
  const rowDivider = page.locator('[data-pane-divider="' + rowSplitId + '"]')
  const rowBox = await rowSplit.boundingBox()
  const divBox = await rowDivider.boundingBox()
  assert.ok(rowBox && divBox, "outer divider is rendered")
  const startAria = Number(await rowDivider.getAttribute("aria-valuenow"))
  assert.ok(startAria >= 5 && startAria <= 95, "divider exposes its ratio")
  const outerDividerX = async () => { const b = await rowDivider.boundingBox(); return b.x + b.width / 2 }
  const outerDividerY = async () => { const b = await rowDivider.boundingBox(); return b.y + b.height / 2 }
  await dragHold(await outerDividerX(), await outerDividerY(), (await outerDividerX()) + 140, await outerDividerY())
  await until(async () => Number(await rowDivider.getAttribute("aria-valuenow")) > startAria + 5, "dragging the divider changes the split ratio")
  await page.mouse.up()
  await until(async () => (await page.locator(".sd-pane-divider").count()) === 2, "two dividers exist for the nested layout")
  let geom = await paneBoxes()
  assert.ok(geom[p1Id].width > geom[p3Id].width + 30, "first pane grew after dragging right")
  await dragHold(await outerDividerX(), await outerDividerY(), (await outerDividerX()) + 2000, await outerDividerY(), 14)
  const narrowRatio = Number(await rowDivider.getAttribute("aria-valuenow"))
  await page.mouse.up()
  geom = await paneBoxes()
  assert.ok(geom[p3Id].width >= 119, "right pane never shrinks below the 120 DIP minimum: " + geom[p3Id].width)
  assert.ok(geom[p1Id].width < rowBox.width * 0.95, "the other pane keeps a slice when dragged to the limit")
  await dragHold(await outerDividerX(), await outerDividerY(), (await outerDividerX()) - 160, await outerDividerY())
  await page.mouse.up()
  await until(async () => Number(await rowDivider.getAttribute("aria-valuenow")) < narrowRatio, "divider can be dragged back")

  const innerSplitId = await p3.evaluate(el => el.closest(".sd-pane-split-col").getAttribute("data-split-id"))
  const colDivider = page.locator('[data-pane-divider="' + innerSplitId + '"]')
  const colBox = await p3.evaluate(el => el.closest(".sd-pane-split-col").getBoundingClientRect().toJSON())
  const colDivBox = await colDivider.boundingBox()
  const colStart = Number(await colDivider.getAttribute("aria-valuenow"))
  const colDividerX = async () => { const b = await colDivider.boundingBox(); return b.x + b.width / 2 }
  const colDividerY = async () => { const b = await colDivider.boundingBox(); return b.y + b.height / 2 }
  await dragHold(await colDividerX(), await colDividerY(), await colDividerX(), (await colDividerY()) - 500, 14)
  await until(async () => Number(await colDivider.getAttribute("aria-valuenow")) < colStart - 5, "dragging the horizontal divider changes the vertical ratio")
  await page.mouse.up()
  geom = await paneBoxes()
  assert.ok(geom[p2Id].height >= 59, "bottom pane never shrinks below the 60 DIP minimum: " + geom[p2Id].height)
  assert.ok(geom[p3Id].height >= 59, "top pane keeps the 60 DIP minimum: " + geom[p3Id].height)
  assert.ok(Math.abs(geom[p2Id].height + geom[p3Id].height + 6 - colBox.height) < 3, "vertical panes plus divider fill their split container")

  await colDivider.dblclick()
  await until(async () => (await colDivider.getAttribute("aria-valuenow")) === "50", "double-clicking the divider splits the column evenly")
  await until(async () => { const g = await paneBoxes(); return Math.abs(g[p2Id].height - g[p3Id].height) <= 2 }, "vertical panes become equal after double-click")
  await rowDivider.dblclick()
  await until(async () => (await rowDivider.getAttribute("aria-valuenow")) === "50", "double-clicking the outer divider splits it evenly")
  await rowDivider.focus()
  await page.keyboard.press("ArrowLeft")
  await until(async () => Number(await rowDivider.getAttribute("aria-valuenow")) < 50, "arrow keys adjust the divider for keyboard users")

  await p3.locator('[data-pane-action="equalize"]').click()
  await until(async () => (await rowDivider.getAttribute("aria-valuenow")) === "50" && (await colDivider.getAttribute("aria-valuenow")) === "50", "equalize resets every split ratio")
  await until(async () => { const g = await paneBoxes(); return Math.abs(g[p1Id].width - g[p3Id].width) <= 2 && Math.abs(g[p2Id].height - g[p3Id].height) <= 2 }, "equalize makes the panes the same size")
  console.log("PASS SES-11 divider and equalize")

  console.log("SES-11: stage each pane's cwd/output before rearranging")
  await sendInPane(p1, "cd /home/tester/projects")
  await until(async () => (await linesOf(p1)).some(line => line.includes("projects$")), "first pane changes directory and reports it")
  await until(async () => fixture.state.shells[leftShell].input.includes("cd /home/tester/projects"), "cd reaches the first shell")
  await sendInPane(p1, "echo SHELL-LEFT-1")
  await until(async () => (await linesOf(p1)).includes("SHELL-LEFT-1"), "first pane output prepared")
  await sendInPane(p2, "echo SHELL-RIGHT-1")
  await until(async () => (await linesOf(p2)).includes("SHELL-RIGHT-1"), "second pane output prepared")
  await sendInPane(p3, "echo SHELL-THIRD-1")
  await until(async () => (await linesOf(p3)).includes("SHELL-THIRD-1"), "third pane output prepared")

  console.log("CHECK SES-11 drag handle to four sides, Esc cancel")
  await p1.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p1Id, "first pane focused again for drag tests")
  const handle = p1.locator("[data-pane-drag]")
  assert.ok((await handle.getAttribute("data-pane-drag")) === p1Id, "pane header exposes the drag handle for this pane")
  const handleBox = await handle.boundingBox()
  const termBox = await p1.locator(".xd-term-screen").boundingBox()
  const textLineBox = await p1.locator(".xd-term-line").first().boundingBox()
  const textLineWidth = await p1.locator(".xd-term-line").first().evaluate(el => Math.min(el.scrollWidth, el.getBoundingClientRect().width))
  assert.ok(textLineBox && textLineWidth > 20, "terminal text row is measurable")
  await dragHold(textLineBox.x + 4, textLineBox.y + textLineBox.height / 2, textLineBox.x + Math.min(textLineWidth - 2, 140), textLineBox.y + textLineBox.height / 2, 8)
  const draggedSelection = await page.evaluate(() => String(window.getSelection()))
  assert.ok(draggedSelection.length > 0, "dragging across terminal text selects text instead of starting a pane move")
  assert.equal(await page.locator(".sd-pane-drag-preview").count(), 0, "selecting terminal text does not start a pane move")
  await page.mouse.up()
  await until(async () => (await paneEls.count()) === 3 && (await page.locator(".sd-pane-drag-preview").count()) === 0, "terminal drag left the panes untouched")
  await p1.locator(".xd-term-screen").click({ position: { x: termBox.width - 24, y: termBox.height - 24 } })
  await until(async () => p1.locator(".xd-term-capture").evaluate(el => el === document.activeElement), "a plain click on the terminal hands it the keyboard")
  await p1.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p1Id, "clicking the terminal screen keeps the pane focused")

  const sideProbe = async (targetPane, side) => {
    const tb = await targetPane.boundingBox()
    if (side === "left") return { x: tb.x + tb.width * 0.12, y: tb.y + tb.height / 2 }
    if (side === "right") return { x: tb.x + tb.width * 0.88, y: tb.y + tb.height / 2 }
    if (side === "top") return { x: tb.x + tb.width / 2, y: tb.y + tb.height * 0.12 }
    return { x: tb.x + tb.width / 2, y: tb.y + tb.height * 0.88 }
  }
  const beforeCancelIds = (await paneInfo()).map(item => item.id).join(",")
  const topPoint = await sideProbe(p2, "top")
  await dragHold(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2, topPoint.x, topPoint.y, 12)
  await until(async () => (await page.locator('[data-pane-drop="top"]').count()) > 0 && (await page.locator(".sd-pane-drag-preview").getAttribute("data-drag-preview")) === "top", "drag over a target edge previews the drop side")
  assert.ok((await page.locator(".sd-pane-drag-preview").innerText()).includes("上方"), "preview explains the drop side")
  await page.keyboard.press("Escape")
  await until(async () => (await page.locator(".sd-pane-drag-preview").count()) === 0 && (await page.locator("[data-pane-drop]").count()) === 0, "Escape cancels the drag")
  await page.mouse.up()
  assert.equal((await paneInfo()).map(item => item.id).join(","), beforeCancelIds, "cancelled drag leaves the layout untouched")
  assert.equal((await paneInfo()).length, 3, "cancelled drag keeps every pane")

  const dragSide = async (sourcePane, targetPane, side, expect) => {
    const hb = await sourcePane.locator("[data-pane-drag]").boundingBox()
    const point = await sideProbe(targetPane, side)
    await dragHold(hb.x + hb.width / 2, hb.y + hb.height / 2, point.x, point.y, 12)
    await until(async () => (await page.locator('[data-pane-drop="' + side + '"]').count()) > 0 && (await page.locator(".sd-pane-drag-preview").getAttribute("data-drag-preview")) === side, "drop highlight for side " + side)
    assert.ok(await page.locator('[data-pane-drop="' + side + '"]').isVisible(), "highlighted drop zone is visible")
    await page.mouse.up()
    await until(async () => (await page.locator(".sd-pane-drag-preview").count()) === 0 && (await page.locator("[data-pane-drop]").count()) === 0, "drag preview clears after dropping " + side)
    await until(async () => expect(await paneBoxes()), "pane moved to the " + side + " of the target")
  }
  await dragSide(p1, p2, "right", q => q[p1Id].cx > q[p2Id].cx + 10 && Math.abs(q[p1Id].cy - q[p2Id].cy) < 12)
  await dragSide(p1, p2, "left", q => q[p1Id].cx < q[p2Id].cx - 10 && Math.abs(q[p1Id].cy - q[p2Id].cy) < 12)
  await dragSide(p1, p2, "top", q => q[p1Id].cy < q[p2Id].cy - 10 && Math.abs(q[p1Id].cx - q[p2Id].cx) < 12)
  await dragSide(p1, p2, "bottom", q => q[p1Id].cy > q[p2Id].cy + 10 && Math.abs(q[p1Id].cx - q[p2Id].cx) < 12)
  await until(async () => (await screenText(p1)).includes("SHELL-LEFT-1"), "pane keeps its output after four moves")
  await until(async () => (await screenText(p2)).includes("SHELL-RIGHT-1"), "target pane keeps its output after four moves")
  await until(async () => (await screenText(p3)).includes("SHELL-THIRD-1"), "third pane keeps its output after four moves")
  assert.equal((await openTerminals()).length, 3, "rearranging never restarts a shell")
  assert.equal(shellWith("echo SHELL-LEFT-1"), leftShell, "moved pane still owns the same shell")
  assert.ok((await p1.locator("[data-pane-drag]").getAttribute("data-pane-drag")) === p1Id, "drag handle follows the moved pane")
  await sendInPane(p1, "echo STILL-MOVED")
  await until(async () => (await linesOf(p1)).includes("STILL-MOVED"), "moved pane accepts input in place")
  assert.ok(fixture.state.shells[leftShell].input.includes("echo STILL-MOVED"), "input reaches the original shell after moving")
  console.log("PASS SES-11 drag/drop rearrange, Esc cancel, text selection untouched")

  console.log("CHECK SES-10 tab close covers the whole session; pane close preserves peers")
  await p2.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p2Id, "second pane is focused before closing")
  const openBeforeClose = (await openTerminals()).length
  await tabRows.first().locator(".sd-tab-close").click()
  const closing = page.getByRole("alertdialog")
  await closing.waitFor()
  assert.match(await closing.innerText(), /全部 3 个分屏/)
  await closing.getByRole("button", { name:"取消", exact:true }).click()
  assert.equal((await openTerminals()).length, openBeforeClose)
  await p2.locator('[data-pane-action="close-pane"]').click()
  await until(async () => (await paneEls.count()) === 2 && (await focusedPaneId()) !== p2Id, "pane close only closes the focused pane")
  await until(async () => (await openTerminals()).length === openBeforeClose - 1, "closed pane's shell ends")
  assert.equal(await tabRows.first().getAttribute("data-tab-status"), "connected", "session stays connected after closing one pane")
  assert.equal(await sessionCount(), 1, "closing a pane does not disconnect the session")
  await until(async () => (await tabRows.first().locator(".sd-pane-count").innerText()).includes("2"), "tab row shows 2 remaining panes")
  ids = (await paneInfo()).map(item => item.id)
  assert.ok(ids.includes(p1Id) && ids.includes(p3Id), "the other panes survive")
  await until(async () => (await screenText(p1)).includes("SHELL-LEFT-1") && (await screenText(p3)).includes("SHELL-THIRD-1"), "surviving panes keep their screens")
  console.log("PASS SES-10 close focused pane first")

  console.log("CHECK SES-10 shell exit closes only its pane and moves focus to a neighbour")
  await p1.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p1Id, "first pane focused before splitting again")
  await p1.locator('[data-pane-action="split-right"]').click()
  await until(async () => (await paneEls.count()) === 3 && (await openTerminals()).length === 3, "third shell opens for the exit test")
  ids = (await paneInfo()).map(item => item.id)
  const exitPaneId = ids.find(id => id !== p1Id && id !== p3Id)
  const exitPane = paneById(exitPaneId)
  await until(async () => (await screenText(exitPane)).includes("tester@tester-box"), "exit-test pane shows its prompt")
  assert.equal(await focusedPaneId(), exitPaneId, "exit-test pane is focused")
  const shellsBeforeExit = fixture.state.shells.length
  await sendInPane(exitPane, "exit")
  await until(async () => (await paneEls.count()) === 2 && (await paneById(exitPaneId).count()) === 0, "shell exit removes only its pane")
  await until(async () => (await openTerminals()).length === 2, "shell exit ends that terminal")
  await until(async () => (await focusedPaneId()) === p1Id, "focus moves to the neighbouring pane")
  assert.equal(fixture.state.shells.length, shellsBeforeExit, "no other shell is restarted by a pane exit")
  assert.ok((await screenText(p3)).includes("SHELL-THIRD-1"), "other panes keep their screens after a shell exits")
  await sendInPane(p1, "echo AFTER-EXIT")
  await until(async () => (await linesOf(p1)).includes("AFTER-EXIT"), "neighbour pane accepts input after focus transfer")
  console.log("PASS SES-10 shell exit closes pane and restores focus")

  console.log("CHECK SES-10 rejected new channel keeps original panes and explains why")
  fixture.state.rejectNextSession = true
  const rejectedBefore = fixture.state.rejectedSessions
  const openBeforeReject = (await openTerminals()).length
  await p1.locator('[data-pane-action="split-right"]').click()
  await until(async () => fixture.state.rejectedSessions === rejectedBefore + 1, "fixture rejected the new SSH session channel")
  await until(async () => (await paneEls.count()) === 3, "rejected channel keeps the pane layout slot")
  ids = (await paneInfo()).map(item => item.id)
  const failPaneId = ids.find(id => id !== p1Id && id !== p3Id)
  const failPane = paneById(failPaneId)
  await until(async () => (await failPane.locator(".xd-term-status").innerText()).includes("无法打开终端通道"), "rejected pane explains the refusal")
  assert.ok((await failPane.innerText()).includes("重试打开分屏"), "rejected pane offers a retry action")
  assert.equal((await openTerminals()).length, openBeforeReject, "rejected channel opens no extra terminal")
  assert.equal(await tabRows.first().getAttribute("data-tab-status"), "connected", "rejected extra channel leaves the session connected")
  await sendInPane(p1, "echo DURING-REJECT")
  await until(async () => (await linesOf(p1)).includes("DURING-REJECT"), "original pane keeps working while the new pane failed")
  assert.ok((await screenText(p3)).includes("SHELL-THIRD-1"), "other original pane is untouched by the refusal")
  const failShellIndexBefore = fixture.state.shells.length
  await screenOf(failPane).click({ force: true })
  await page.keyboard.type("echo SHOULD-NOT-SEND", { delay: 8 })
  await page.keyboard.press("Enter")
  await page.waitForTimeout(250)
  assert.equal((await linesOf(failPane)).some(line => line.includes("SHOULD-NOT-SEND")), false, "a rejected pane accepts no keyboard input")
  assert.ok(fixture.state.shells.every(shell => !shell.input.includes("SHOULD-NOT-SEND")), "no shell received input typed into the rejected pane")
  assert.equal(fixture.state.shells.length, failShellIndexBefore, "a rejected pane has no shell attached")
  await failPane.locator('[data-action="retry-pane"]').click()
  await until(async () => (await openTerminals()).length === openBeforeReject + 1 && (await screenText(failPane)).includes("tester@tester-box"), "retrying opens the pane's own shell", 20000)
  await until(async () => (await failPane.locator('[data-action="retry-pane"]').count()) === 0, "retry action disappears after success")
  await until(async () => (await focusedPaneId()) === failPaneId, "retried pane takes focus")
  await sendInPane(failPane, "echo RETRIED")
  await until(async () => (await linesOf(failPane)).includes("RETRIED"), "retried pane accepts input")
  console.log("PASS SES-10 rejected channel and retry")

  console.log("CHECK SES-11/10 reconnect restores every pane with its own shell, history and focus")
  const layoutBefore = await page.locator(".sd-pane-workspace").getAttribute("data-pane-count")
  const focusBefore = await focusedPaneId()
  const shellsBeforeReconnect = fixture.state.shells.length
  const reconnectMenu2 = await tabMenuFor(HOST_NAME)
  await reconnectMenu2.locator('[data-menu-action="disconnect"]').click()
  await until(async () => (await openTerminals()).length === 0 && (await sessionCount()) === 0, "disconnect ends every shell in the tab")
  await until(async () => (await tabRows.first().getAttribute("data-tab-status")) !== "connected", "tab shows the disconnected state")
  await until(async () => (await paneEls.count()) === 3, "all panes stay laid out while disconnected")
  for (const paneId of [p1Id, p3Id, failPaneId]) {
    assert.ok((await screenText(paneById(paneId))).includes("tester@tester-box"), "disconnected pane " + paneId + " keeps its last screen")
  }
  assert.ok((await screenText(p1)).includes("SHELL-LEFT-1"), "history stays visible across disconnect")
  const reMenu = await tabMenuFor(HOST_NAME)
  await reMenu.locator('[data-menu-action="reconnect"]').click()
  await until(async () => (await tabRows.first().getAttribute("data-tab-status")) === "connected" && (await openTerminals()).length === 3, "reconnect opens one shell per pane", 25000)
  await until(async () => { for (const pane of [p1, p3, failPane]) { if (!(await paneReady(pane))) return false } return true }, "every pane becomes ready with its fresh shell", 20000)
  assert.equal(fixture.state.shells.length, shellsBeforeReconnect + 3, "reconnect starts exactly one new shell per pane")
  assert.equal(await page.locator(".sd-pane-workspace").getAttribute("data-pane-count"), layoutBefore, "reconnect keeps the pane layout")
  assert.equal(await focusedPaneId(), focusBefore, "reconnect keeps focus on the same pane")
  for (const paneId of [p1Id, p3Id, failPaneId]) {
    const pane = paneById(paneId)
    const marker = "echo NEW-" + paneId.slice(-4)
    await sendInPane(pane, marker)
    await until(async () => (await linesOf(pane)).includes("NEW-" + paneId.slice(-4)), "reconnected pane " + paneId + " runs in its own new shell")
  }
  const newShellIds = new Set()
  for (const paneId of [p1Id, p3Id, failPaneId]) newShellIds.add(shellWith("echo NEW-" + paneId.slice(-4)))
  assert.equal(newShellIds.size, 3, "each pane after reconnect is bound to a distinct new shell")
  for (const id of newShellIds) assert.ok(id >= shellsBeforeReconnect, "each pane runs a shell created by the reconnect")
  assert.ok((await screenText(p1)).includes("SHELL-LEFT-1"), "old main-screen history stays visible above the new prompt")
  assert.ok((await screenText(p3)).includes("SHELL-THIRD-1"), "third pane keeps its history too")
  assert.ok((await screenText(p1)).includes("SHELL-LEFT-1") && (await screenText(p1)).includes("NEW-" + p1Id.slice(-4)), "new pane output is appended below retained history")
  console.log("PASS SES-10/11 reconnect per-pane shells, history and focus")

  console.log("CHECK SES-12 commands, file panel and command bar follow the focused pane")
  const p3Shell = shellWith("echo NEW-" + p3Id.slice(-4))
  const p1Shell = shellWith("echo NEW-" + p1Id.slice(-4))
  const failShell = shellWith("echo NEW-" + failPaneId.slice(-4))
  await p1.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p1Id, "first pane focused for command routing")
  await sendInPane(p1, "cd /home/tester/projects")
  await until(async () => fixture.state.shells[p1Shell].input.includes("cd /home/tester/projects"), "focused pane's new shell changed directory")

  await pickToolTab("files")
  const remoteCwd = page.locator('.xd-files-current code[aria-label="当前远端目录"]')
  await remoteCwd.waitFor()
  await until(async () => (await remoteCwd.innerText()).trim() === "/home/tester/projects", "file panel follows the focused pane's cwd")
  await p3.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p3Id, "clicking the other pane moves focus")
  await until(async () => (await remoteCwd.innerText()).trim() === "/home/tester", "file panel updates when focus moves to a pane in another directory: " + (await remoteCwd.innerText()))
  await p1.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p1Id, "focus returns to the first pane")
  await until(async () => (await remoteCwd.innerText()).trim() === "/home/tester/projects", "file panel returns to the first pane's directory")

  await pickToolTab("commands")
  const who1 = appears(fixture.state.shells[p1Shell].input, "whoami")
  const who3 = appears(fixture.state.shells[p3Shell].input, "whoami")
  const whoFail = appears(fixture.state.shells[failShell].input, "whoami")
  await page.getByRole("button", { name: "运行 当前用户" }).click()
  await until(async () => (await page.locator(".xd-result").innerText()).includes("已发送到焦点分屏"), "single command page run reports delivery to the focused pane")
  await until(async () => appears(fixture.state.shells[p1Shell].input, "whoami") === who1 + 1, "focused shell received the command once")
  await until(async () => (await exactLines(p1, "tester")) >= 1, "focused pane shows the command output")
  assert.equal(appears(fixture.state.shells[p3Shell].input, "whoami"), who3, "command page run does not go to the other pane")
  assert.equal(appears(fixture.state.shells[failShell].input, "whoami"), whoFail, "command page run does not go to the third pane")

  await p3.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p3Id, "third pane focused")
  await pickToolTab("commands")
  const beforeAllOne = { p1: appears(fixture.state.shells[p1Shell].input, "whoami"), p3: appears(fixture.state.shells[p3Shell].input, "whoami"), fail: appears(fixture.state.shells[failShell].input, "whoami") }
  await page.locator('button[data-command-all="当前用户"]').click()
  await page.locator(".xd-command-confirm").click()
  await until(async () => (await page.locator(".xd-result").innerText()).includes("已发送到 1 个会话"), "run-all reports the connected session count")
  await until(async () => appears(fixture.state.shells[p3Shell].input, "whoami") === beforeAllOne.p3 + 1, "run-all reaches the focused pane of the single connected session")
  await page.waitForTimeout(200)
  assert.equal(appears(fixture.state.shells[p3Shell].input, "whoami"), beforeAllOne.p3 + 1, "focused pane receives exactly one copy")
  assert.equal(appears(fixture.state.shells[p1Shell].input, "whoami"), beforeAllOne.p1, "run-all does not target the non-focused pane")
  assert.equal(appears(fixture.state.shells[failShell].input, "whoami"), beforeAllOne.fail, "run-all does not target the third pane")

  await p3.locator("input.sd-command-input").fill("echo BAR-THIRD")
  await p3.locator("input.sd-command-input").press("Enter")
  await until(async () => (await linesOf(p3)).includes("BAR-THIRD"), "command bar sends to the focused pane only")
  await page.waitForTimeout(150)
  assert.equal((await linesOf(p1)).some(line => line.includes("BAR-THIRD")), false, "other panes do not receive the command bar input")
  assert.ok(fixture.state.shells[p3Shell].input.includes("echo BAR-THIRD"), "third pane's shell received the command bar input")
  assert.ok(!fixture.state.shells[p1Shell].input.includes("echo BAR-THIRD") && !fixture.state.shells[failShell].input.includes("echo BAR-THIRD"), "command bar input stays in the focused pane")

  await p1.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p1Id, "first pane focused for quick command insert")
  await pickToolTab("commands")
  const beforeInsert = appears(fixture.state.shells[p1Shell].input, "whoami")
  const otherInputBefore = await p3.locator("input.sd-command-input").inputValue()
  await page.locator('button[data-command-insert="当前用户"]').click()
  await until(async () => (await p1.locator("input.sd-command-input").inputValue()) === "whoami", "quick command fills the focused pane's command input")
  assert.equal(await p3.locator("input.sd-command-input").inputValue(), otherInputBefore, "other pane command input stays unchanged")
  assert.equal(appears(fixture.state.shells[p1Shell].input, "whoami"), beforeInsert, "inserting does not send anything yet")
  await p1.locator("input.sd-command-input").press("Enter")
  await until(async () => appears(fixture.state.shells[p1Shell].input, "whoami") === beforeInsert + 1, "pressing Enter sends the inserted command only to the focused pane")
  await page.waitForTimeout(150)
  assert.equal(appears(fixture.state.shells[p1Shell].input, "whoami"), beforeInsert + 1, "inserted command is sent exactly once")
  assert.equal(appears(fixture.state.shells[p3Shell].input, "whoami"), beforeAllOne.p3 + 1, "inserted command not sent to the other pane")
  console.log("PASS SES-12 focused-pane commands, file panel cwd and command bar")

  console.log("CHECK SES-12 run-all sends to each connected session's focused pane once")
  await p3.locator(".xd-term-screen").click()
  await until(async () => (await focusedPaneId()) === p3Id, "third pane focused before adding a second session")
  await saveHost(HOST_TWO, fixture.port)
  await connectViaQuick(HOST_TWO)
  const hostTwoShell = fixture.state.shells.length - 1
  await until(async () => (await screenText(paneEls.first())).includes("tester@tester-box"), "second session renders its prompt")
  await until(async () => (await tabRows.count()) === 2, "both sessions have tabs")
  assert.equal(await tabRows.filter({ hasText: HOST_TWO }).locator(".sd-pane-count").count(), 0, "single-pane session hides the split count")
  assert.equal(appears(fixture.state.shells[hostTwoShell].input, "whoami"), 0, "new session has not received commands yet")
  await tabRows.filter({ hasText: HOST_NAME }).first().locator(".sd-session-tab-main").click()
  await until(async () => (await selectedTabLabel()) === HOST_NAME, "switching back selects the three-pane session")
  await until(async () => (await paneEls.count()) === 3 && (await focusedPaneId()) === p3Id, "switching back keeps the focused pane")
  const shellFocused = () => page.evaluate(() => document.activeElement?.matches('.sd-pane[data-focused="true"] .xd-term-capture'))
  await until(shellFocused, "clicking a session focuses its last active Shell without a second click")
  await page.keyboard.press("F6")
  await until(async () => !(await shellFocused()), "F6 leaves Shell input")
  await tabRows.filter({ hasText: HOST_NAME }).first().locator(".sd-session-tab-main").click()
  await until(shellFocused, "clicking the selected tab restores Shell input too")
  const priorInput = fixture.state.shells.map(shell => shell.input)
  await page.keyboard.type("focuscheck")
  await until(async () => fixture.state.shells[p3Shell].input === priorInput[p3Shell] + "focuscheck", "typing goes to the selected pane")
  fixture.state.shells.forEach((shell, i) => { if (i !== p3Shell) assert.equal(shell.input, priorInput[i]) })
  await page.keyboard.press("Enter")
  await pickToolTab("commands")
  const beforeAllTwo = { p1: appears(fixture.state.shells[p1Shell].input, "whoami"), p3: appears(fixture.state.shells[p3Shell].input, "whoami"), fail: appears(fixture.state.shells[failShell].input, "whoami"), hostTwo: appears(fixture.state.shells[hostTwoShell].input, "whoami") }
  await page.locator('button[data-command-all="当前用户"]').click()
  await page.locator(".xd-command-confirm").click()
  await until(async () => (await page.locator(".xd-result").innerText()).includes("已发送到 2 个会话"), "run-all reports both sessions")
  await until(async () => appears(fixture.state.shells[p3Shell].input, "whoami") === beforeAllTwo.p3 + 1 && appears(fixture.state.shells[hostTwoShell].input, "whoami") === beforeAllTwo.hostTwo + 1, "each connected session receives the command in its own focused pane once")
  await page.waitForTimeout(250)
  assert.equal(appears(fixture.state.shells[p3Shell].input, "whoami"), beforeAllTwo.p3 + 1, "focused pane of the first session receives exactly one copy")
  assert.equal(appears(fixture.state.shells[hostTwoShell].input, "whoami"), beforeAllTwo.hostTwo + 1, "second session receives exactly one copy")
  assert.equal(appears(fixture.state.shells[p1Shell].input, "whoami"), beforeAllTwo.p1, "non-focused pane of the first session is not targeted")
  assert.equal(appears(fixture.state.shells[failShell].input, "whoami"), beforeAllTwo.fail, "third pane of the first session is not targeted")
  const allText = await page.locator(".xd-result").innerText()
  assert.ok(allText.includes("[" + HOST_NAME + "] 已发送到焦点分屏"), "result names the first session's focused pane: " + allText)
  assert.ok(allText.includes("[" + HOST_TWO + "] 已发送到焦点分屏"), "result names the second session's focused pane: " + allText)
  console.log("PASS SES-12 run-all per session focused pane")

  console.log("CHECK SES-10 splits inherit the first pane's frozen terminal parameters; reconnecting picks up new settings")
  assert.ok(fixture.state.pty.length >= 4, "fixture recorded pty requests")
  for (const request of fixture.state.pty) {
    assert.equal(request.term, "xterm-256color", "connected panes negotiated xterm-256color")
    assert.notEqual(request.modes && request.modes.VERASE, 8, "connected panes use DEL backspace")
  }
  const beforeProfileChange = await openTerminals()
  assert.equal(beforeProfileChange.length, 4, "three panes on the first session and one on the second")
  assert.ok(beforeProfileChange.every(t => t.encoding === "utf-8"), "connected terminals started on UTF-8")
  const settingsDialog = await openSettings()
  await settingsDialog.locator("#sd-tab-terminal").click()
  const encodingControl = settingsDialog.locator('[id="sd-control-terminal.encoding"]')
  await encodingControl.waitFor()
  await encodingControl.selectOption("gb18030")
  await settingsDialog.getByRole("button", { name: "应用并保存" }).click()
  await until(async () => (await settingsDialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "encoding setting saved")
  await settingsDialog.getByRole("button", { name: "关闭选项中心" }).click()
  await until(async () => (await page.getByRole("dialog", { name: "选项中心" }).count()) === 0, "settings dialog closed")
  await until(async () => (await openTerminals()).every(t => t.encoding === "utf-8"), "existing terminals keep their UTF-8 encoding")
  await tabRows.filter({ hasText: HOST_NAME }).first().locator(".sd-session-tab-main").click()
  await until(async () => (await selectedTabLabel()) === HOST_NAME && (await focusedPaneId()) === p3Id, "first session focused on the third pane")
  const ptyBeforeSplit = fixture.state.pty.length
  await page.locator('.sd-pane[data-pane-id="' + p3Id + '"] [data-pane-action="split-right"]').click()
  await until(async () => (await openTerminals()).length === 5, "split opens its terminal after the settings change")
  const afterSplit = await openTerminals()
  assert.equal(afterSplit.filter(t => t.encoding === "utf-8").length, 5, "the new split inherits the session's frozen UTF-8 encoding")
  assert.equal(afterSplit.filter(t => t.encoding === "gb18030").length, 0, "the next-connection encoding is not applied to a split")
  assert.equal(fixture.state.pty.length, ptyBeforeSplit + 1, "the split negotiated exactly one pty")
  const splitPty = fixture.state.pty[fixture.state.pty.length - 1]
  assert.equal(splitPty.term, "xterm-256color", "the split inherits the terminal type")
  assert.notEqual(splitPty.modes && splitPty.modes.VERASE, 8, "the split inherits DEL backspace")
  const ptyBeforeReconnect = fixture.state.pty.length
  const disconnectProfile = await tabMenuFor(HOST_NAME)
  await disconnectProfile.locator('[data-menu-action="disconnect"]').click()
  await until(async () => (await openTerminals()).length === 1, "disconnect ends every shell of the first session")
  const reconnectProfile = await tabMenuFor(HOST_NAME)
  await reconnectProfile.locator('[data-menu-action="reconnect"]').click()
  await until(async () => (await tabRows.filter({ hasText: HOST_NAME }).first().getAttribute("data-tab-status")) === "connected" && (await openTerminals()).length === 5, "reconnect opens one shell per pane", 25000)
  const reconnectedTerminals = await openTerminals()
  assert.equal(reconnectedTerminals.filter(t => t.encoding === "gb18030").length, 4, "reconnecting applies the new encoding to every recreated pane")
  assert.equal(reconnectedTerminals.filter(t => t.encoding === "utf-8").length, 1, "the untouched second session keeps its original encoding")
  const reconnectedPtys = fixture.state.pty.slice(ptyBeforeReconnect)
  assert.equal(reconnectedPtys.length, 4, "reconnect negotiates one pty per pane")
  for (const request of reconnectedPtys) {
    assert.equal(request.term, "xterm-256color", "the reconnected panes keep the same terminal type")
    assert.notEqual(request.modes && request.modes.VERASE, 8, "the reconnected panes keep DEL backspace")
  }
  console.log("PASS SES-10 terminal profile inheritance and reconnect refresh")

  console.log("PASS stage06-sessions part 2")

} catch (error) {
  console.error("STAGE06-SESSIONS FAILED:", error.stack || error)
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch {}
  try { await fixture?.close() } catch {}
  try { await new Promise(resolve => { if (server) server.close(() => resolve()); else resolve() }) } catch {}
  try { await rm(dataDir, { recursive: true, force: true }) } catch {}
  if (pageErrors.length) { console.error("PAGE ERRORS:\n" + pageErrors.join("\n")); process.exitCode = 1 }
  else console.log("NO PAGE ERRORS")
}
