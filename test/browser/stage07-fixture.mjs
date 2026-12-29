// Stage 07.5 quality-replay fixture. Real Chromium + isolated host services + a real SSH endpoint.
// The host-side store is a throwaway directory; the SSH fixture is any reachable POSIX host/container.
import http from 'node:http'
import net from 'node:net'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createApiHandler } from '../../src/host/api.js'
import { openShellDockStore } from '../../src/host/storage.js'
import { createConnectionService } from '../../src/host/connections.js'
import { createTerminalService } from '../../src/host/terminal.js'
import { createTransferService } from '../../src/host/transfers.js'
import { createMonitorService } from '../../src/host/monitor.js'

export const here = path.dirname(fileURLToPath(import.meta.url))
export const project = path.resolve(here, '..', '..')
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
export const until = async (check, message, timeout = 15000) => {
  const deadline = Date.now() + timeout
  for (;;) {
    try { if (await check()) return } catch {}
    if (Date.now() >= deadline) throw new Error('Timed out: ' + message)
    await sleep(60)
  }
}
export const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
export const connectable = (host, port, timeout = 900) => new Promise(resolve => {
  const socket = net.connect({ host, port })
  const done = ok => { socket.destroy(); resolve(ok) }
  socket.setTimeout(timeout, () => done(false))
  socket.on('error', () => done(false))
  socket.on('connect', () => done(true))
})

export async function openQualityHarness(options = {}) {
  const host = options.host || process.env.SD07_HOST || '127.0.0.1'
  const port = Number(options.port || process.env.SD07_PORT || 22222)
  const username = options.username || process.env.SD07_USER || 'root'
  const password = options.password || process.env.SD07_PASS || 'quality'
  const hostName = options.hostName || 'quality-tui'
  const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-quality-'))
  let server, browser, terminal, connections, transfers, monitor
  const close = async () => {
    try { terminal?.dispose?.() } catch {}
    try { transfers?.dispose?.() } catch {}
    try { monitor?.dispose?.() } catch {}
    try { await connections?.dispose?.() } catch {}
    await Promise.race([browser?.close().catch(() => {}), sleep(4000)])
    server?.closeAllConnections?.()
    await Promise.race([new Promise(resolve => server ? server.close(resolve) : resolve()), sleep(2000)])
    await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  }
  try {
    const store = openShellDockStore({ dataDir })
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
    const api = createApiHandler({ store, connections, terminal, transfers, monitor })
    const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] }
    server = http.createServer(async (req, res) => {
      try {
        const pathname = new URL(req.url, 'http://localhost').pathname
        if (pathname.startsWith('/shelldock/api/')) return void api(req, res)
        const item = assets[pathname]
        if (!item) { res.writeHead(404); res.end('not found'); return }
        const [file, type] = item
        const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file))
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
        res.end(body)
      } catch (error) { res.writeHead(500); res.end(String(error)) }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + server.address().port
    const post = async (route, body) => { const response = await fetch(base + '/shelldock/api' + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const text = await response.text(); if (response.status !== 200) throw new Error(route + ' -> ' + text); return JSON.parse(text) }
    const getJson = async route => { const response = await fetch(base + '/shelldock/api' + route); const text = await response.text(); if (response.status !== 200) throw new Error(route + ' -> ' + text); return JSON.parse(text) }
    const openTerminals = async () => (await getJson('/terminal/list')).terminals.filter(entry => entry.state === 'open')
    const sessionCount = async () => (await getJson('/sessions')).sessions.length
    const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean).find(candidate => existsSync(candidate))
    if (!executablePath) throw new Error('Chrome/Chromium not found; set SHELLDOCK_BROWSER_PATH')
    browser = await chromium.launch({ executablePath, headless: true })
    const browserVersion = await browser.version()
    const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1600, height: 1000 } })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    const pageErrors = []
    page.on('pageerror', error => { pageErrors.push(error.stack || String(error)) })
    await page.addInitScript(() => {
      const original = window.fetch.bind(window)
      window.__q7 = { sends: [], keys: [], resizes: [], inputData: [] }
      window.fetch = (...args) => {
        try {
          const input = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || ''
          if (String(input).includes('/terminal/input')) {
            window.__q7.sends.push(performance.now())
            try { window.__q7.inputData.push(JSON.parse(args[1].body).data) } catch { window.__q7.inputData.push(null) }
          }
          if (String(input).includes('/terminal/resize')) { try { window.__q7.resizes.push({ at: performance.now(), body: JSON.parse(args[1].body) }) } catch {} }
        } catch {}
        return original(...args)
      }
      window.addEventListener('keydown', event => { if (event.key && event.key.length === 1 && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey) window.__q7.keys.push(performance.now()) }, true)
    })
    await page.goto(base)
    await page.evaluate(() => window.__harness.start())
    await page.locator('[data-testid=open-shelldock]').waitFor({ timeout: 20000 })
    await page.locator('[data-testid=open-shelldock]').click()
    await page.locator('[data-testid=workspace-grid]').waitFor({ timeout: 20000 })
    await post('/hosts/save', { name: hostName, address: host, port, username, folderId: null, authType: 'password', credential: { mode: 'set', value: password }, options: { exec: { enabled: true } } })
    const search = page.locator('.sd-quick input[type="search"][aria-label="搜索连接"]')
    const tabRows = page.locator('.qh-tabs .sd-session-tab')
    const paneEls = page.locator('.sd-pane')
    const screenText = async scope => (await scope.locator('.xd-term-line').allInnerTexts()).map(t => t.split(String.fromCharCode(160)).join(' ').trimEnd()).join('\n')
    const linesOf = async scope => (await scope.locator('.xd-term-line').allInnerTexts()).map(t => t.split(String.fromCharCode(160)).join(' ').trim())
    const connectViaQuick = async () => {
      await search.fill('')
      const row = page.locator('.sd-quick [role=option][data-kind=host]', { hasText: hostName }).first()
      await until(async () => (await row.count()) > 0, 'saved host appears in quick connect')
      const before = (await openTerminals()).length
      await row.dblclick()
      const dialog = page.getByRole('alertdialog', { name: '首次连接：核对主机指纹' })
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        if (await dialog.isVisible().catch(() => false)) { await dialog.getByRole('button', { name: /核对无误，信任并连接/ }).click(); break }
        if ((await openTerminals()).length > before) break
        await sleep(80)
      }
      await until(async () => (await openTerminals()).length > before, 'a new terminal opens', 30000)
    }
    const ctx = { base, post, getJson, openTerminals, sessionCount, browser, browserVersion, context, page, cdp, pageErrors, store, terminal, hostName, search, tabRows, paneEls, screenText, linesOf, connectViaQuick, close }
    return ctx
  } catch (error) { await close(); throw error }
}
