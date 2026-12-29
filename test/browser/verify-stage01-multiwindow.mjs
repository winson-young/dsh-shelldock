// Stage 01 WS-02/3 + WS-01.AC2 multi-window real-browser regression.
// Two pages (A/B) in ONE Chromium context share one temporary SQLite store, one production API/services and two real
// loopback ssh2 fixtures. Only the DSH host slot is emulated (test/browser/harness.jsx); the production client bundle
// and the production API/services run unmodified. Nothing here touches the network beyond 127.0.0.1.
//
// Scope:
//   WS-02.AC3  left-bottom "本窗口会话标签" count/tab list is per window: A connecting fixture-A, B connecting fixture-B
//              and then the SAME fixture-A host must not add or drop tabs in the other window, even after the other
//              window's catalog SSE event triggers a refresh. A's EventSource receipt + /sessions refetch are recorded.
//   WS-02.AC2  selected session tab and selected quick-connect row keep a computed accent (background/border/shadow)
//              after a real click moves focus into the quick-connect search input, and aria-selected stays put.
//   WS-01.AC2  switch B to the harness chat panel and back to ShellDock: layout (active tool + grid geometry) and
//              session tabs/count/selection must survive. The harness unmounts the workbench on chat by design;
//              where a harness boundary is involved it is recorded as evidence, the acceptance check stays real.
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
const USERNAME = "tester"
const PASSWORD = "correct-horse-7"
const HOME = "/home/" + USERNAME
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const norm = value => String(value == null ? "" : value).split("\n").join(" ").split("\r").join(" ").split("\t").join(" ").split(" ").filter(Boolean).join(" ").trim()
const until = async (check, label, limit = 250, every = 80) => {
  let last
  for (let i = 0; i < limit; i++) {
    try { last = await check(); if (last) return last } catch (error) { last = error }
    await sleep(every)
  }
  throw new Error("Timed out: " + label + "; last=" + (last && last.stack ? last.stack : last))
}

// Minimal ssh2 fixture (auth + shell/pty/env/window-change + exec). The shell serves the interactive terminal that
// production terminal-service opens on connect; exec serves the production monitor-service sampling command.
function startSshFixture(name) {
  const clients = new Set()
  const state = { shellInput: "", execCommands: [], monitorTick: 0, shellCount: 0 }
  function monitorOutput() {
    const t = ++state.monitorTick
    const statA = ["cpu  " + (500 * t + 50) + " 0 " + (500 * t + 50) + " " + (1000 * t + 100) + " 0 0 0 0", "cpu0 " + (250 * t + 25) + " 0 " + (250 * t + 25) + " " + (500 * t + 50) + " 0 0 0 0", "cpu1 " + (250 * t + 25) + " 0 " + (250 * t + 25) + " " + (500 * t + 50) + " 0 0 0 0"].join("\n")
    const statB = ["cpu  " + (500 * t + 90) + " 0 " + (500 * t + 110) + " " + (1000 * t + 200) + " 0 0 0 0", "cpu0 " + (250 * t + 45) + " 0 " + (250 * t + 55) + " " + (500 * t + 100) + " 0 0 0 0", "cpu1 " + (250 * t + 45) + " 0 " + (250 * t + 55) + " " + (500 * t + 100) + " 0 0 0 0"].join("\n")
    const mem = ["MemTotal:       1000000 kB", "MemAvailable:    250000 kB", "MemFree:          100000 kB", "Buffers:           10000 kB", "Cached:            50000 kB"].join("\n")
    const net = ["Inter-|   Receive                                                |  Transmit", " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed", "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0", "  eth0: " + (2000000 + t * 10000) + " 10 0 0 0 0 0 0 " + (1000000 + t * 5000) + " 10 0 0 0 0 0 0"].join("\n")
    return "\n__SHELLDOCK_MON_STAT_A__\n" + statA + "\n__SHELLDOCK_MON_MEM__\n" + mem + "\n__SHELLDOCK_MON_LOAD__\n0.15 0.20 0.10 1/120 4321\n" + "\n__SHELLDOCK_MON_UPTIME__\n86400.50 172000.00\n" + "\n__SHELLDOCK_MON_HOST__\n" + name + "\n" + "\n__SHELLDOCK_MON_IPS__\n10.20.30.40 \n" + "\n__SHELLDOCK_MON_STAT_B__\n" + statB + "\n__SHELLDOCK_MON_NET__\n" + net + "\n__SHELLDOCK_MON_END__\n"
  }
  function execResult(command) {
    state.execCommands.push(command)
    if (command.includes("__SHELLDOCK_MON_STAT_A__")) return { code: 0, stdout: monitorOutput(), stderr: "" }
    if (command.includes("ps -eo pid=")) return { code: 0, stdout: "  PID USER     %CPU %MEM COMMAND\n    1 root      0.5  1.2 /sbin/init\n 4242 tester    7.5  3.4 node /home/tester/server.js\n", stderr: "" }
    if (command.includes("ss -tunap")) return { code: 0, stdout: "Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\ntcp   ESTAB  0      0      10.20.30.40:22    10.20.30.1:51234 users:((sshd,pid=111,fd=3))\n", stderr: "" }
    const cmd = command.trim()
    if (cmd === "whoami" || cmd.startsWith("whoami ")) return { code: 0, stdout: USERNAME + "\n", stderr: "" }
    if (cmd === "uname -a" || cmd.startsWith("uname -a ")) return { code: 0, stdout: "Linux " + name + " 6.8.0-mock #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux\n", stderr: "" }
    if (cmd === "df" || cmd.startsWith("df ")) return { code: 0, stdout: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/mock        100G   20G   80G  20% /\n", stderr: "" }
    if (cmd === "free" || cmd.startsWith("free ")) return { code: 0, stdout: "               total        used        free\nMem:         1000000      750000      250000\n", stderr: "" }
    return { code: 127, stdout: "", stderr: "sh: 1: " + cmd.split(" ")[0] + ": not found\n" }
  }
  function serveShell(stream) {
    state.shellCount++
    const prompt = USERNAME + "@" + name + ":~$ "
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
        } else if (ch === "\b") {
          if (line.length) { line = line.slice(0, -1); stream.write("\b \b") }
        } else if (ch >= " ") { line += ch; stream.write(ch) }
      }
    })
    stream.on("error", () => {})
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
      })
    })
  })
  sshServer.on("error", () => {})
  return new Promise((resolveReady, rejectReady) => {
    sshServer.once("error", rejectReady)
    sshServer.listen(0, "127.0.0.1", () => {
      sshServer.removeListener("error", rejectReady)
      resolveReady({
        name, port: sshServer.address().port, state,
        close() {
          for (const client of [...clients]) { try { client.end() } catch {} try { client.destroy() } catch {} }
          clients.clear()
          return new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } })
        },
      })
    })
  })
}

// ---------- page observation helpers (run inside the browser) ----------
async function sessionUI(page) {
  return page.evaluate(() => {
    const norm = value => String(value == null ? "" : value).split("\n").join(" ").split("\r").join(" ").split("\t").join(" ").split(" ").filter(Boolean).join(" ").trim()
    const root = document.querySelector(".sd-session-connect")
    if (!root) return null
    // The Zone renders header, .sd-session-top and .sd-body.sd-session-connect as siblings inside .sd-zone.
    const zone = root.closest(".sd-zone") || root.parentElement || root
    const countEl = zone.querySelector(".sd-session-top > span[aria-live]")
    const labelEl = root.querySelector('[role="tablist"]')
    const tabs = [...root.querySelectorAll('[role="tablist"][aria-label="本窗口会话标签"] [role="tab"]')].map(tab => {
      const outer = tab.closest(".sd-session-tab")
      return {
        text: norm(tab.textContent),
        ariaSelected: tab.getAttribute("aria-selected"),
        outerAriaSelected: outer ? outer.getAttribute("aria-selected") : null,
        outerDataSelected: outer ? outer.getAttribute("data-selected") : null,
      }
    })
    const top = document.querySelector(".sd-top")
    const actions = top ? top.querySelector(".sd-actions") : null
    return {
      labelText: norm(labelEl ? labelEl.getAttribute("aria-label") : ""),
      countText: norm(countEl ? countEl.textContent : ""),
      tabs,
      emptyText: norm(root.querySelector(".sd-session-empty") ? root.querySelector(".sd-session-empty").textContent : ""),
      topActionsText: norm(actions ? actions.textContent : ""),
    }
  })
}

async function tabVisuals(page) {
  return page.evaluate(() => {
    const norm = value => String(value == null ? "" : value).split("\n").join(" ").split("\r").join(" ").split("\t").join(" ").split(" ").filter(Boolean).join(" ").trim()
    const list = document.querySelector('.sd-session-connect [role="tablist"][aria-label="本窗口会话标签"]')
    if (!list) return []
    const style = el => {
      const cs = getComputedStyle(el)
      return {
        bg: cs.backgroundColor, color: cs.color,
        border: [cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor].join(" | "),
        borderWidth: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].join(" | "),
        shadow: cs.boxShadow, weight: cs.fontWeight,
        outline: cs.outlineStyle + " " + cs.outlineWidth + " " + cs.outlineColor,
      }
    }
    return [...list.querySelectorAll('[role="tab"]')].map(tab => {
      const box = tab.closest(".sd-session-tab") || tab
      return {
        text: norm(tab.textContent),
        ariaSelected: tab.getAttribute("aria-selected"),
        boxClass: box.className,
        boxAriaSelected: box.getAttribute("aria-selected"),
        boxDataSelected: box.getAttribute("data-selected"),
        box: style(box),
        button: style(tab),
      }
    })
  })
}

async function rowVisuals(page) {
  return page.evaluate(() => {
    const norm = value => String(value == null ? "" : value).split("\n").join(" ").split("\r").join(" ").split("\t").join(" ").split(" ").filter(Boolean).join(" ").trim()
    const root = document.querySelector(".sd-quick")
    if (!root) return []
    return [...root.querySelectorAll('[role="option"]')].map(el => {
      const cs = getComputedStyle(el)
      return {
        id: el.getAttribute("data-id"), kind: el.getAttribute("data-kind"), text: norm(el.textContent),
        ariaSelected: el.getAttribute("aria-selected"), dataSelected: el.getAttribute("data-selected"),
        bg: cs.backgroundColor,
        border: [cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor].join(" | "),
        shadow: cs.boxShadow, color: cs.color, weight: cs.fontWeight,
        outline: cs.outlineStyle + " " + cs.outlineWidth + " " + cs.outlineColor,
      }
    })
  })
}

async function esLog(page) { return page.evaluate(() => window.__esLog || []) }

function tabEmphasis(sel, other) {
  const parts = []
  for (const layer of ["box", "button"]) {
    const a = sel[layer], b = other[layer]
    if (!a || !b) continue
    if (a.bg !== b.bg) parts.push(layer + ".background: " + b.bg + " -> " + a.bg)
    if (a.border !== b.border) parts.push(layer + ".borderColor: " + b.border + " -> " + a.border)
    if (a.shadow !== b.shadow) parts.push(layer + ".boxShadow: " + b.shadow + " -> " + a.shadow)
  }
  return parts
}
const isSolidBg = bg => Boolean(bg) && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)"
function rowEmphasis(sel, other) {
  const parts = []
  if (sel.bg !== other.bg) parts.push("background: " + other.bg + " -> " + sel.bg)
  if (sel.border !== other.border) parts.push("borderColor: " + other.border + " -> " + sel.border)
  if (sel.shadow !== other.shadow) parts.push("boxShadow: " + other.shadow + " -> " + sel.shadow)
  return parts
}
const tabSig = tab => JSON.stringify({ box: tab.box, button: tab.button })
const rowSig = row => JSON.stringify({ bg: row.bg, border: row.border, shadow: row.shadow, color: row.color, weight: row.weight })
const tabBrief = tab => ({ text: tab.text, ariaSelected: tab.ariaSelected, boxAriaSelected: tab.boxAriaSelected, boxDataSelected: tab.boxDataSelected })

// ---------- shared test state ----------
const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-stage01-mw-"))
let store, connections, terminal, transfers, monitor, api, server, browser
const fixtures = []
const errors = { A: [], B: [] }
const failures = []
let passCount = 0
function check(condition, label, detail) {
  if (condition) { passCount++; console.log("PASS " + label + (detail ? " :: " + detail : "")) }
  else { const line = label + (detail ? " :: " + detail : ""); failures.push(line); console.error("FAIL " + line) }
}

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
  // Production wiring, same as stage03: all real services plugged into the API adapter.
  api = createApiHandler({ store, connections, terminal, transfers, monitor })
  fixtures.push(await startSshFixture("fixture-A"))
  fixtures.push(await startSshFixture("fixture-B"))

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

  // Save both hosts once into the shared temporary store, before any page opens.
  await post("/hosts/save", { name: "fixture-A", address: "127.0.0.1", port: fixtures[0].port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: {} })
  await post("/hosts/save", { name: "fixture-B", address: "127.0.0.1", port: fixtures[1].port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: {} })
  const savedCatalog = await getJson("/catalog")
  console.log("EVIDENCE shared store: hosts=" + JSON.stringify(savedCatalog.hosts.map(h => ({ name: h.name, address: h.address, port: h.port }))) + " dataDir=" + dataDir)

  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } })
  const pages = { A: await context.newPage(), B: await context.newPage() }
  const net = {
    A: { sessionsRequests: [], sessionsResponses: [], catalogRequests: [] },
    B: { sessionsRequests: [], sessionsResponses: [], catalogRequests: [] },
  }
  for (const key of ["A", "B"]) {
    const page = pages[key]
    page.on("pageerror", error => errors[key].push(error.stack || String(error)))
    page.on("request", request => {
      try {
        const url = new URL(request.url())
        if (request.method() !== "GET") return
        if (url.pathname === "/shelldock/api/sessions") net[key].sessionsRequests.push({ t: Date.now(), url: url.pathname })
        if (url.pathname === "/shelldock/api/catalog") net[key].catalogRequests.push({ t: Date.now(), url: url.pathname + url.search })
      } catch {}
    })
    page.on("response", response => {
      try {
        const url = new URL(response.url())
        if (url.pathname === "/shelldock/api/sessions" && response.request().method() === "GET") net[key].sessionsResponses.push({ t: Date.now(), status: response.status() })
      } catch {}
    })
    // Instrument EventSource without changing its behaviour: every received event type/time is logged in the page.
    await page.addInitScript(() => {
      window.__esLog = []
      const Native = window.EventSource
      if (typeof Native !== "function") return
      const Wrapped = function (url, config) {
        const es = new Native(url, config)
        for (const type of ["open", "catalog", "session", "sessions", "message", "error"]) {
          es.addEventListener(type, () => { try { window.__esLog.push({ type: type, url: String(url), t: Date.now() }) } catch {} })
        }
        return es
      }
      Wrapped.prototype = Native.prototype
      Wrapped.CONNECTING = 0; Wrapped.OPEN = 1; Wrapped.CLOSED = 2
      window.EventSource = Wrapped
    })
  }
  const pageA = pages.A, pageB = pages.B

  const openWorkbench = async key => {
    const page = pages[key]
    await page.goto(base, { waitUntil: "domcontentloaded" })
    await page.evaluate(() => window.__harness.start())
    await page.locator('[data-testid="open-shelldock"]').waitFor({ state: "visible", timeout: 20000 })
    await page.locator('[data-testid="open-shelldock"]').click()
    await page.locator('[data-testid="workspace-grid"]').waitFor({ state: "visible", timeout: 20000 })
    await until(async () => (await page.locator('.sd-quick [role="option"][data-kind="host"]').count()) === 2, key + " quick connect lists both saved hosts")
  }
  await openWorkbench("A")
  await openWorkbench("B")
  console.log("EVIDENCE pages: A url=" + pageA.url() + " B url=" + pageB.url() + " sameContext=" + (pageA.context() === pageB.context()) + " visibility A=" + (await pageA.evaluate(() => document.visibilityState)) + " B=" + (await pageB.evaluate(() => document.visibilityState)))

  const connectHost = async (key, hostName, options) => {
    const opts = options || {}
    const page = pages[key]
    const row = page.locator('.sd-quick [role="option"][data-kind="host"]', { hasText: hostName }).first()
    await until(async () => (await row.count()) === 1, key + " quick-connect lists " + hostName)
    await row.dblclick()
    const dialog = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹" })
    const trustShown = await dialog.waitFor({ state: "visible", timeout: opts.expectTrust ? 9000 : 1500 }).then(() => true).catch(() => false)
    if (trustShown) await dialog.getByRole("button", { name: /核对无误/ }).click()
    else if (opts.expectTrust) throw new Error(key + ": host-key trust dialog did not appear for " + hostName)
    return { trustShown }
  }

  // Wait until A's EventSource logged a catalog SSE event at/after since, then until A finished GET /sessions after it.
  const waitAPropagation = async (since, label) => {
    const event = await until(async () => {
      const log = await esLog(pageA)
      const hits = log.filter(e => e.type === "catalog" && e.url.includes("/shelldock/api/events") && e.t >= since)
      return hits.length ? hits[hits.length - 1] : false
    }, "A EventSource receives a catalog SSE event from " + label, 150, 80)
    const response = await until(async () => {
      const hit = net.A.sessionsResponses.find(r => r.t >= event.t && r.status === 200)
      return hit || false
    }, "A completes GET /sessions after the catalog SSE event for " + label, 150, 80)
    return { event, response }
  }

  // ======================= WS-02.AC3 scenario 1: A connects fixture-A =======================
  const sessionA0 = await connectHost("A", "fixture-A", { expectTrust: true })
  await pageA.locator(".xd-term").first().waitFor({ state: "visible", timeout: 25000 })
  await until(async () => { const ui = await sessionUI(pageA); return ui && ui.tabs.length === 1 && ui.tabs[0].text.includes("fixture-A") && ui.tabs[0].text.includes("已连接") && ui.tabs[0].ariaSelected === "true" }, "A shows one selected connected fixture-A tab")
  const uiA1 = await sessionUI(pageA)
  const uiB0 = await sessionUI(pageB)
  const live1 = await getJson("/sessions")
  const aSessionId = live1.sessions[0] && live1.sessions[0].sessionId
  console.log("EVIDENCE step1: A=" + JSON.stringify(uiA1) + " B=" + JSON.stringify({ countText: uiB0.countText, tabs: uiB0.tabs }) + " serverSessions=" + JSON.stringify(live1.sessions.map(s => s.sessionId || s)))
  check(sessionA0.trustShown === true, "A connecting fixture-A goes through the real host-key trust prompt", "trustDialogShown=true")
  check(uiA1.labelText === "本窗口会话标签", "WS-02.AC3 A left-bottom tab list is named 本窗口会话标签", JSON.stringify(uiA1.labelText))
  check(uiA1.countText === "会话 (1)" && uiA1.tabs.length === 1 && uiA1.tabs[0].text.includes("fixture-A") && uiA1.tabs[0].ariaSelected === "true" && uiA1.tabs[0].text.includes("已连接"), "WS-02.AC3 A left-bottom count and list reflect its own single connected session (会话 (1))", JSON.stringify({ count: uiA1.countText, tabs: uiA1.tabs }))
  check(uiB0.countText === "会话 (0)" && uiB0.tabs.length === 1 && uiB0.tabs[0].ariaSelected === "true" && uiB0.tabs[0].text.includes("快速连接（空白）") && !uiB0.tabs[0].text.includes("fixture-A") && uiB0.emptyText === "", "WS-02.AC3 B still shows 会话 (0) with just its selected blank tab while only A is connected", JSON.stringify({ count: uiB0.countText, tabs: uiB0.tabs, empty: uiB0.emptyText }))
  check(live1.sessions.length === 1, "shared backend /sessions has exactly 1 live session after A connects fixture-A", JSON.stringify({ count: live1.sessions.length, sessionId: aSessionId }))
  const aSelectedTabText1 = uiA1.tabs[0].text

  // ======================= WS-02.AC3 scenario 2: B connects fixture-B (different fixture) =======================
  const tB1 = Date.now()
  await connectHost("B", "fixture-B", { expectTrust: true })
  await pageB.locator(".xd-term").first().waitFor({ state: "visible", timeout: 25000 })
  await until(async () => { const ui = await sessionUI(pageB); return ui && ui.tabs.length === 1 && ui.tabs[0].text.includes("fixture-B") && ui.tabs[0].text.includes("已连接") && ui.tabs[0].ariaSelected === "true" }, "B shows one selected connected fixture-B tab")
  const uiB1 = await sessionUI(pageB)
  const live2 = await getJson("/sessions")
  check(live2.sessions.length === 2, "shared backend /sessions has 2 live sessions after B connects fixture-B", JSON.stringify({ count: live2.sessions.length, sessionIds: live2.sessions.map(s => s.sessionId) }))
  check(uiB1.countText === "会话 (1)" && uiB1.tabs.length === 1 && uiB1.tabs[0].text.includes("fixture-B") && uiB1.tabs[0].ariaSelected === "true" && !uiB1.tabs[0].text.includes("fixture-A"), "WS-02.AC3 B counts only its own new fixture-B session (会话 (1)), not A's session in the shared store", JSON.stringify({ count: uiB1.countText, tabs: uiB1.tabs }))
  // A must receive the catalog SSE caused by B and complete a /sessions refresh while the shared backend holds 2 sessions.
  const prop1 = await waitAPropagation(tB1, "B connecting fixture-B")
  await sleep(900)
  const uiA2 = await sessionUI(pageA)
  const live3 = await getJson("/sessions")
  console.log("EVIDENCE step2: B connect started t=" + tB1 + "; A catalog SSE t=" + prop1.event.t + " (+" + (prop1.event.t - tB1) + "ms); A /sessions response t=" + prop1.response.t + " (+" + (prop1.response.t - prop1.event.t) + "ms after SSE); serverSessions=" + live3.sessions.length + "; A=" + JSON.stringify({ count: uiA2.countText, tabs: uiA2.tabs }))
  check(prop1.event.t >= tB1 && prop1.response.t >= prop1.event.t, "A actually received the cross-window catalog SSE and re-fetched /sessions while /sessions held 2 sessions", "evidence catalog@" + prop1.event.t + " /sessionsResponse@" + prop1.response.t)
  check(live3.sessions.length === 2 && live3.sessions.some(s => s.sessionId === aSessionId), "shared /sessions still has both sessions (A's session alive) after A's refresh", JSON.stringify({ count: live3.sessions.length, sessionIds: live3.sessions.map(s => s.sessionId) }))
  check(uiA2.countText === "会话 (1)", "WS-02.AC3 A left-bottom count stays 会话 (1) after B connects fixture-B and A refreshes from global /sessions", JSON.stringify({ before: uiA1.countText, after: uiA2.countText, serverSessions: live3.sessions.length }))
  check(uiA2.tabs.length === 1 && uiA2.tabs[0].text === aSelectedTabText1 && uiA2.tabs[0].ariaSelected === "true" && !uiA2.tabs.some(t => t.text.includes("fixture-B")), "WS-02.AC3 A tab list keeps only its fixture-A tab (no fixture-B tab added, no tab dropped, selection unchanged)", JSON.stringify({ before: uiA1.tabs, after: uiA2.tabs }))
  check(uiA2.tabs[0] && uiA2.tabs[0].text.includes("已连接"), "WS-02.AC3 A's own session tab stays connected after the other window's catalog/session update", JSON.stringify(uiA2.tabs))

  // ======================= WS-02.AC3 scenario 3: B connects the SAME fixture-A host =======================
  const tB2 = Date.now()
  await connectHost("B", "fixture-A", { expectTrust: false })
  await until(async () => {
    const ui = await sessionUI(pageB)
    if (!ui || ui.tabs.length !== 2) return false
    const connected = ui.tabs.filter(t => t.text.includes("已连接"))
    return connected.length === 2 && ui.tabs.some(t => t.text.includes("fixture-A")) && ui.tabs.some(t => t.text.includes("fixture-B"))
  }, "B shows two connected tabs after opening the same fixture-A host", 320, 80)
  const uiB2 = await sessionUI(pageB)
  const live4 = await getJson("/sessions")
  check(live4.sessions.length === 3, "shared backend /sessions has 3 live sessions after B also connects the same fixture-A host", JSON.stringify({ count: live4.sessions.length, sessionIds: live4.sessions.map(s => s.sessionId) }))
  check(uiB2.countText === "会话 (2)" && uiB2.tabs.length === 2 && uiB2.tabs.filter(t => t.ariaSelected === "true").length === 1 && uiB2.tabs.some(t => t.text.includes("fixture-A")) && uiB2.tabs.some(t => t.text.includes("fixture-B")), "WS-02.AC3 B now counts its own two tabs (会话 (2)), including the same fixture-A host as A", JSON.stringify({ count: uiB2.countText, tabs: uiB2.tabs }))
  const prop2 = await waitAPropagation(tB2, "B connecting the same fixture-A host")
  await sleep(900)
  const uiA3 = await sessionUI(pageA)
  const live5 = await getJson("/sessions")
  console.log("EVIDENCE step3: B second connect started t=" + tB2 + "; A catalog SSE t=" + prop2.event.t + " (+" + (prop2.event.t - tB2) + "ms); A /sessions response t=" + prop2.response.t + "; serverSessions=" + live5.sessions.length + "; A=" + JSON.stringify({ count: uiA3.countText, tabs: uiA3.tabs }) + "; B=" + JSON.stringify({ count: uiB2.countText, tabs: uiB2.tabs }))
  check(prop2.event.t >= tB2 && prop2.response.t >= prop2.event.t, "A received another catalog SSE and re-fetched /sessions after B opened the same fixture-A host", "catalog@" + prop2.event.t + " /sessionsResponse@" + prop2.response.t)
  check(live5.sessions.length === 3 && live5.sessions.some(s => s.sessionId === aSessionId), "shared /sessions has 3 sessions and still includes A's original session", JSON.stringify({ count: live5.sessions.length, sessionIds: live5.sessions.map(s => s.sessionId) }))
  check(uiA3.countText === "会话 (1)" && uiA3.tabs.length === 1 && uiA3.tabs[0].text === aSelectedTabText1 && uiA3.tabs[0].ariaSelected === "true", "WS-02.AC3 A still counts only its own fixture-A tab (会话 (1)) while B has two tabs and the backend has 3 sessions", JSON.stringify({ before: uiA1.countText, after: uiA3.countText, aTabs: uiA3.tabs, bCount: uiB2.countText, bTabs: uiB2.tabs.map(t => t.text) }))
  check(uiA3.tabs[0] && uiA3.tabs[0].text.includes("已连接") && !uiA3.tabs.some(t => t.text.includes("fixture-B")), "WS-02.AC3 A did not lose its own connected tab or absorb B's tabs after the same-host cross-window update", JSON.stringify(uiA3.tabs))

  // ======================= WS-02.AC2: selected state vs focus (run on B which has 2 connected tabs) =======================
  try {
    const quickRowsBefore = await rowVisuals(pageB)
    const unselectedQuick = quickRowsBefore.find(r => r.kind === "host" && r.dataSelected !== "true")
    if (!unselectedQuick) throw new Error("no unselected host row for the focus test: " + JSON.stringify(quickRowsBefore))
    await pageB.locator('.sd-quick [role="option"][data-kind="host"][data-id="' + unselectedQuick.id + '"]').click()
    await until(async () => {
      const rows = await rowVisuals(pageB)
      const row = rows.find(r => r.id === unselectedQuick.id)
      return row && row.dataSelected === "true" && row.ariaSelected === "true"
    }, "real click marks exactly the chosen quick-connect host row selected")
    await sleep(200)
    const tabsBeforeFocus = await tabVisuals(pageB)
    const rowsBeforeFocus = await rowVisuals(pageB)
    const selTabBefore = tabsBeforeFocus.find(t => t.ariaSelected === "true")
    const unselTabBefore = tabsBeforeFocus.find(t => t.ariaSelected !== "true")
    const selRowBefore = rowsBeforeFocus.find(r => r.dataSelected === "true")
    const unselRowBefore = rowsBeforeFocus.find(r => r.dataSelected !== "true")
    check(Boolean(selTabBefore && unselTabBefore), "WS-02.AC2 B has one selected and one unselected connected session tab to compare", JSON.stringify(tabsBeforeFocus.map(tabBrief)))
    let tabPartsBefore = []
    let rowPartsBefore = []
    if (selTabBefore && unselTabBefore) {
      tabPartsBefore = tabEmphasis(selTabBefore, unselTabBefore)
      console.log("EVIDENCE selected-tab style before focus: selected=" + JSON.stringify({ text: selTabBefore.text, box: selTabBefore.box, button: selTabBefore.button }) + " unselected=" + JSON.stringify({ text: unselTabBefore.text, box: unselTabBefore.box, button: unselTabBefore.button }))
      check(tabPartsBefore.length > 0, "WS-02.AC2 selected session tab has a computed accent (background/border/shadow) distinct from the unselected tab", tabPartsBefore.length ? tabPartsBefore.join(" ; ") : "computed selected vs unselected identical on box/button background, borderColor, boxShadow; outer .sd-session-tab aria-selected=" + JSON.stringify(selTabBefore.boxAriaSelected) + " inner button aria-selected=" + JSON.stringify(selTabBefore.ariaSelected))
    }
    if (selRowBefore && unselRowBefore) {
      rowPartsBefore = rowEmphasis(selRowBefore, unselRowBefore)
      console.log("EVIDENCE selected-row style before focus: selected=" + JSON.stringify({ id: selRowBefore.id, bg: selRowBefore.bg, border: selRowBefore.border, shadow: selRowBefore.shadow }) + " unselected=" + JSON.stringify({ id: unselRowBefore.id, bg: unselRowBefore.bg, border: unselRowBefore.border, shadow: unselRowBefore.shadow }))
      check(rowPartsBefore.length > 0 && isSolidBg(selRowBefore.bg), "WS-02.AC2 selected quick-connect row has a computed accent background/border distinct from unselected rows", rowPartsBefore.join(" ; "))
    } else {
      check(false, "WS-02.AC2 quick-connect shows selected and unselected rows", JSON.stringify(rowsBeforeFocus.map(r => ({ id: r.id, selected: r.dataSelected, ariaSelected: r.ariaSelected }))))
    }
    // Real click into the search input moves keyboard focus away from the selected row/tab.
    const searchInput = pageB.locator('.sd-quick input[type="search"][aria-label="搜索连接"]')
    await searchInput.click()
    const focusInfo = await pageB.evaluate(() => {
      const active = document.activeElement
      const quickInput = document.querySelector('.sd-quick input[type="search"]')
      return { tag: active ? active.tagName : null, type: active ? active.getAttribute("type") : null, label: active ? active.getAttribute("aria-label") : null, isQuickInput: active === quickInput, withinQuick: Boolean(quickInput && active && quickInput.contains(active)) }
    })
    check(focusInfo.tag === "INPUT" && focusInfo.type === "search" && focusInfo.isQuickInput === true, "real click moves keyboard focus into the quick-connect search input", JSON.stringify(focusInfo))
    await sleep(300)
    const tabsAfterFocus = await tabVisuals(pageB)
    const rowsAfterFocus = await rowVisuals(pageB)
    const selTabAfter = selTabBefore ? tabsAfterFocus.find(t => t.text === selTabBefore.text) : null
    const unselTabAfter = unselTabBefore ? tabsAfterFocus.find(t => t.text === unselTabBefore.text) : null
    const selRowAfter = selRowBefore ? rowsAfterFocus.find(r => r.id === selRowBefore.id) : null
    const unselRowAfter = unselRowBefore ? rowsAfterFocus.find(r => r.id === unselRowBefore.id) : null
    check(tabsAfterFocus.filter(t => t.ariaSelected === "true").length === 1 && selTabAfter && selTabAfter.ariaSelected === "true", "WS-02.AC2 aria-selected stays on the active session tab after focus moves to the search input", JSON.stringify(tabsAfterFocus.map(tabBrief)))
    let tabPartsAfter = []
    if (selTabAfter && unselTabAfter) {
      tabPartsAfter = tabEmphasis(selTabAfter, unselTabAfter)
      const sameStyle = selTabBefore && tabSig(selTabBefore) === tabSig(selTabAfter)
      check(sameStyle, "WS-02.AC2 selected session tab computed style is unchanged after focus moves to the search input", "before=" + (selTabBefore ? tabSig(selTabBefore) : "null") + " after=" + tabSig(selTabAfter))
      check(tabPartsAfter.length > 0, "WS-02.AC2 selected session tab still has a computed accent after focus moves to the search input (accent not lost on blur/focus change)", tabPartsAfter.length ? tabPartsAfter.join(" ; ") : "selected vs unselected again identical on background/borderColor/boxShadow after focus; outer aria-selected=" + JSON.stringify(selTabAfter.boxAriaSelected) + " inner aria-selected=" + JSON.stringify(selTabAfter.ariaSelected))
    } else {
      check(false, "WS-02.AC2 selected/unselected session tabs still present after focus moves to search input", JSON.stringify(tabsAfterFocus.map(tabBrief)))
    }
    check(selRowAfter && selRowAfter.ariaSelected === "true" && selRowAfter.dataSelected === "true" && focusInfo.isQuickInput === true, "WS-02.AC2 quick-connect row keeps aria-selected/data-selected while keyboard focus is in the search input (selection and focus not confused)", JSON.stringify({ row: selRowAfter ? { id: selRowAfter.id, ariaSelected: selRowAfter.ariaSelected, dataSelected: selRowAfter.dataSelected } : null, active: focusInfo }))
    if (selRowAfter && unselRowAfter && selRowBefore) {
      const rowPartsAfter = rowEmphasis(selRowAfter, unselRowAfter)
      console.log("EVIDENCE selected-row style after focus in search: selected=" + JSON.stringify({ bg: selRowAfter.bg, border: selRowAfter.border, shadow: selRowAfter.shadow }) + " unselected=" + JSON.stringify({ bg: unselRowAfter.bg, border: unselRowAfter.border, shadow: unselRowAfter.shadow }))
      check(rowPartsAfter.length > 0 && isSolidBg(selRowAfter.bg), "WS-02.AC2 selected connection accent background persists after focus moves to the search input", rowPartsAfter.join(" ; "))
      check(rowSig(selRowBefore) === rowSig(selRowAfter), "WS-02.AC2 selected connection computed style is unchanged after focus moves to the search input", "before=" + rowSig(selRowBefore) + " after=" + rowSig(selRowAfter))
    } else {
      check(false, "WS-02.AC2 selected quick-connect row still present after focus moves to search input", JSON.stringify(rowsAfterFocus.map(r => ({ id: r.id, dataSelected: r.dataSelected, ariaSelected: r.ariaSelected }))))
    }
  } catch (error) {
    failures.push("WS-02.AC2 focus/selection section: " + (error.stack || error))
    console.error("FAIL WS-02.AC2 focus/selection section: " + (error.stack || error))
  }

  // ======================= WS-01.AC2: main-panel round-trip (chat -> ShellDock) via the harness panel API =======================
  try {
    // Make the persisted layout non-default so "layout preserved" is meaningful: activate the commands tool tab.
    await pageB.locator("#sd-tool-tab-commands").click()
    await until(async () => {
      const boot = await getJson("/bootstrap")
      const value = boot && boot.layout && boot.layout.value
      return Boolean(value && value.activeTool === "commands")
    }, "layout.activeTool=commands is persisted to the shared store before the panel round-trip")
    const readPanelState = () => pageB.evaluate(() => {
      const grid = document.querySelector('[data-testid="workspace-grid"]')
      const gs = grid ? getComputedStyle(grid) : null
      const leftCol = document.querySelector('.sd-left')
      const rightCol = document.querySelector('.sd-right')
      const ls = leftCol ? getComputedStyle(leftCol) : null
      const rs = rightCol ? getComputedStyle(rightCol) : null
      const tabs = [...document.querySelectorAll(".sd-tabs [role=tab]")]
      const active = tabs.find(t => t.getAttribute("aria-selected") === "true")
      let stored = null
      try { stored = window.localStorage.getItem("shelldock.activePanel.v1") } catch {}
      return {
        gridCols: gs ? gs.gridTemplateColumns : null,
        // Explicitly-not-persisted, content-driven: .sd-grid declares no grid-template-rows, so the implicit row
        // tracks the tallest zone's min-content (an open xterm / populated pane). Recorded as evidence only.
        gridRows: gs ? gs.gridTemplateRows : null,
        monitorHeightVar: ls ? ls.getPropertyValue("--sd-monitor-height").trim() : null,
        terminalHeightVar: rs ? rs.getPropertyValue("--sd-terminal-height").trim() : null,
        activeTool: active ? active.getAttribute("data-tool") : null,
        selectedTabId: active ? active.id : null,
        rootCount: document.querySelectorAll(".sd-root").length,
        stored,
        hasMockChat: Boolean(document.querySelector('[data-testid="mock-conversation"]')),
      }
    })
    const beforeUI = await sessionUI(pageB)
    const beforePanel = await readPanelState()
    const beforeBoot = await getJson("/bootstrap")
    const beforeServer = await getJson("/sessions")
    check(beforePanel.activeTool === "commands" && beforePanel.stored === "1", "precondition: ShellDock is the active main panel with persisted activeTool=commands", JSON.stringify(beforePanel))
    await pageB.locator('[data-testid="open-chat"]').click()
    await pageB.locator('[data-testid="mock-conversation"]').waitFor({ state: "visible", timeout: 10000 })
    await sleep(500)
    const inChat = await readPanelState()
    const duringChatServer = await getJson("/sessions")
    console.log("EVIDENCE chat switch: " + JSON.stringify({ inChat, serverSessions: duringChatServer.sessions.length, harnessBoundary: "MockDshShell renders main only while active; switching to chat unmounts the ShellDock Workbench (test/browser/harness.jsx)" }))
    await pageB.locator('[data-testid="open-shelldock"]').click()
    await pageB.locator('[data-testid="workspace-grid"]').waitFor({ state: "visible", timeout: 15000 })
    await sleep(900)
    const afterUI = await sessionUI(pageB)
    const afterPanel = await readPanelState()
    const afterBoot = await getJson("/bootstrap")
    const afterServer = await getJson("/sessions")
    const beforeLayoutValue = beforeBoot && beforeBoot.layout ? beforeBoot.layout.value : null
    const afterLayoutValue = afterBoot && afterBoot.layout ? afterBoot.layout.value : null
    const beforeTabTexts = beforeUI ? beforeUI.tabs.map(t => t.text) : []
    const afterTabTexts = afterUI ? afterUI.tabs.map(t => t.text) : []
    console.log("EVIDENCE panel round-trip: beforeUI=" + JSON.stringify({ count: beforeUI && beforeUI.countText, tabs: beforeUI && beforeUI.tabs }) + " afterUI=" + JSON.stringify({ count: afterUI && afterUI.countText, tabs: afterUI && afterUI.tabs }) + " beforeLayout=" + JSON.stringify(beforePanel) + " afterLayout=" + JSON.stringify(afterPanel) + " beforeLayoutValue=" + JSON.stringify(beforeLayoutValue) + " afterLayoutValue=" + JSON.stringify(afterLayoutValue) + " beforeServer=" + beforeServer.sessions.length + " afterServer=" + afterServer.sessions.length)
    const layoutPreserved = Boolean(beforeLayoutValue && afterLayoutValue) && JSON.stringify(beforeLayoutValue) === JSON.stringify(afterLayoutValue) && afterPanel.activeTool === "commands" && afterPanel.gridCols === beforePanel.gridCols && afterPanel.monitorHeightVar === beforePanel.monitorHeightVar && afterPanel.terminalHeightVar === beforePanel.terminalHeightVar && afterPanel.monitorHeightVar && afterPanel.terminalHeightVar
    check(layoutPreserved, "WS-01.AC2 persisted layout (active tool, leftWidth/rightWidth/monitorHeight/terminalHeight) and computed grid columns / zone height variables survive switching to chat and back to ShellDock", JSON.stringify({ before: { layout: beforeLayoutValue, activeTool: beforePanel.activeTool, cols: beforePanel.gridCols, monitorHeight: beforePanel.monitorHeightVar, terminalHeight: beforePanel.terminalHeightVar, contentDrivenRowTrack: beforePanel.gridRows }, after: { layout: afterLayoutValue, activeTool: afterPanel.activeTool, cols: afterPanel.gridCols, monitorHeight: afterPanel.monitorHeightVar, terminalHeight: afterPanel.terminalHeightVar, contentDrivenRowTrack: afterPanel.gridRows } }))
    check(afterServer.sessions.length === beforeServer.sessions.length && afterServer.sessions.length === 3, "WS-01.AC2 server-side SSH sessions are still connected after the panel round-trip", JSON.stringify({ before: beforeServer.sessions.length, duringChat: duringChatServer.sessions.length, after: afterServer.sessions.length }))
    const tabsPreserved = Boolean(afterUI) && afterUI.tabs.length === beforeTabTexts.length && JSON.stringify(afterTabTexts) === JSON.stringify(beforeTabTexts) && afterUI.countText === beforeUI.countText
    check(tabsPreserved, "WS-01.AC2 session tabs and left-bottom count are preserved across the chat -> ShellDock round-trip", "before=" + JSON.stringify({ count: beforeUI && beforeUI.countText, tabs: beforeTabTexts }) + " after=" + JSON.stringify({ count: afterUI && afterUI.countText, tabs: afterTabTexts }) + " (tabs are React component state of the unmounted Workbench in the current implementation; server sessions remain connected)")
    const beforeSelected = beforeUI ? beforeUI.tabs.find(t => t.ariaSelected === "true") : null
    const afterSelected = afterUI ? afterUI.tabs.find(t => t.ariaSelected === "true") : null
    check(Boolean(beforeSelected && afterSelected && afterSelected.text === beforeSelected.text), "WS-01.AC2 active session tab selection is preserved across the chat -> ShellDock round-trip", "beforeSelected=" + JSON.stringify(beforeSelected ? beforeSelected.text : null) + " afterSelected=" + JSON.stringify(afterSelected ? afterSelected.text : null) + " afterTabCount=" + (afterUI ? afterUI.tabs.length : "null"))
  } catch (error) {
    failures.push("WS-01.AC2 panel round-trip section: " + (error.stack || error))
    console.error("FAIL WS-01.AC2 panel round-trip section: " + (error.stack || error))
  }
} catch (error) {
  failures.push("harness/setup or real-connection flow: " + (error.stack || error))
  console.error("FAIL harness/setup or real-connection flow: " + (error.stack || error))
} finally {
  try { await browser?.close() } catch {}
  try { terminal?.dispose() } catch {}
  try { monitor?.dispose() } catch {}
  try { await transfers?.dispose?.() } catch {}
  try { await connections?.dispose?.() } catch {}
  try { api?.dispose?.() } catch {}
  for (const fixture of fixtures) { try { await fixture?.close() } catch {} }
  try { if (server) { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing } } catch {}
  try { store?.close() } catch {}
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
}

check(errors.A.length === 0 && errors.B.length === 0, "no uncaught page errors on page A or page B", JSON.stringify(errors))
console.log("RESULT: " + passCount + " checks passed, " + failures.length + " failed")
if (failures.length) {
  for (const failure of failures) console.log("FAILED CHECK: " + failure)
  process.exitCode = 1
} else {
  console.log("BROWSER_STAGE01_MULTIWINDOW_OK")
}
