// Tideglass visual/motion regression: real Chrome, production API/store, isolated DSH slot harness only.
// Locks the verified visual layer, responsive overflow bounds, reduced-motion opt-out and Settings dialog layout.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { openShellDockStore } from '../../src/host/storage.js'
import { createConnectionService } from '../../src/host/connections.js'
import { createApiHandler } from '../../src/host/api.js'
const here = path.dirname(fileURLToPath(import.meta.url))
let passed = 0
const check = (value, label, detail = '') => { assert.ok(value, label + (detail ? ' :: ' + detail : '')); passed++; console.log('PASS ' + label + (detail ? ' :: ' + detail : '')) }
const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => existsSync(candidate))
if (!executablePath) throw new Error('Chrome/Chromium not found')
const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-tideglass-'))
let store, browser, server
try {
  store = openShellDockStore({ dataDir })
  const records = new Map()
  const vault = { async readRecord(k) { return records.has(k) ? structuredClone(records.get(k)) : undefined }, async modifyRecord(k, u) { const next = await u(records.has(k) ? structuredClone(records.get(k)) : undefined); if (next !== undefined) records.set(k, structuredClone(next)); return next }, async deleteRecord(k) { records.delete(k) } }
  const connections = createConnectionService({ store, getCredentials: () => vault, readyTimeout: 600 })
  const api = createApiHandler({ store, connections })
  const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.resolve(here, '..', '..', 'client.js'), 'text/javascript; charset=utf-8'] }
  server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) return void api(req, res); const asset = assets[pathname]; if (!asset) { res.writeHead(404); res.end(); return } const [file, type] = asset; const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file)); res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body) } catch (error) { res.writeHead(500); res.end(String(error)) } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({ executablePath, headless: true })
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN', colorScheme: 'dark' })
  const errors = []
  page.on('pageerror', error => errors.push(String(error)))
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('Failed to load resource')) errors.push('console: ' + message.text()) })
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  await page.evaluate(() => window.__harness.start())
  await page.locator('[data-testid=open-shelldock]').click()
  await page.locator('[data-testid=workspace-grid]').waitFor()
  await page.waitForTimeout(650)
  const tokens = await page.evaluate(() => { const read = selector => { const e = document.querySelector(selector); if (!e) return null; const c = getComputedStyle(e), r = e.getBoundingClientRect(); return { rect: [r.x, r.y, r.width, r.height], size: parseFloat(c.fontSize), weight: c.fontWeight, bg: c.backgroundImage, radius: parseFloat(c.borderTopLeftRadius), shadow: c.boxShadow, animation: c.animationName, duration: c.animationDuration, transition: c.transitionDuration } }; return { root: read('.sd-root'), title: read('.sd-title'), mark: read('.sd-mark'), zone: read('.sd-zone'), terminal: read('.sd-terminal'), button: read('.sd-btn') } })
  check(tokens.root?.bg.includes('radial-gradient') && tokens.root?.bg.includes('linear-gradient'), 'Tideglass atmospheric sea field replaces flat backdrop')
  check(tokens.title?.size >= 20 && tokens.title?.weight >= 600, 'Brand title uses display hierarchy', 'size=' + tokens.title?.size + ' weight=' + tokens.title?.weight)
  const icons = await page.locator('[data-testid=open-shelldock] img, .sd-brand img.sd-mark').evaluateAll(async images => {
    await Promise.all(images.map(image => image.decode()))
    return images.map(image => image.currentSrc)
  })
  check(icons.length === 2 && icons[0] === icons[1] && icons[0].startsWith('data:image/svg+xml'), 'Sidebar and masthead use the same bundled SVG')
  const svg = await (await fetch(icons[0])).text()
  check(svg === await readFile(path.resolve(here, '../../icon.svg'), 'utf8') && tokens.mark?.rect[2] >= 40 && tokens.mark.bg === 'none', 'Brand mark matches the README icon without a gradient tile')
  check(tokens.zone?.radius >= 16 && tokens.zone?.shadow !== 'none' && tokens.terminal?.radius >= 16, 'Workbench surfaces use rounded glass elevation', 'radius=' + tokens.zone?.radius + ' shadow=' + tokens.zone?.shadow)
  check(tokens.zone?.animation === 'sd-panel-in' && parseFloat(tokens.zone?.duration) >= 0.3, 'Workbench has native staged entrance animation', tokens.zone?.animation + ' ' + tokens.zone?.duration)
  check(tokens.button && parseFloat(tokens.button.transition) > 0.05, 'Controls animate state transitions', tokens.button?.transition)
  const measure = () => page.evaluate(() => { const root = document.querySelector('.sd-root'); const rr = root.getBoundingClientRect(); const outside = []; for (const e of root.querySelectorAll('*')) { if (!(e instanceof HTMLElement || e instanceof SVGElement) || (e.closest('svg') && e.tagName.toLowerCase() !== 'svg')) continue; const c = getComputedStyle(e), r = e.getBoundingClientRect(); if (c.display === 'none' || c.visibility === 'hidden' || r.width < 1 || r.height < 1) continue; if ((r.right > rr.right + 1 || r.left < rr.left - 1) && !['svg', 'path', 'g', 'circle', 'rect', 'line'].includes(e.tagName.toLowerCase())) outside.push({ tag: e.tagName.toLowerCase(), cls: String(e.className?.baseVal ?? e.className).slice(0, 80), text: (e.children.length === 0 ? e.textContent : '').trim().slice(0, 48), inScroller: Boolean(e.closest('.sd-tabs')), rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] }); } const clipped = []; for (const e of root.querySelectorAll('span,strong,small,button,label,a,p,h1,h2,h3,th,td')) { if (!(e instanceof HTMLElement) || e.getBoundingClientRect().width < 1 || e.closest('.sd-tabs')) continue; if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'visible' && e.children.length === 0) clipped.push({ cls: String(e.className).slice(0, 64), text: e.textContent.trim().slice(0, 48), client: e.clientWidth, scroll: e.scrollWidth }); } return { root: [Math.round(rr.x), Math.round(rr.y), Math.round(rr.width), Math.round(rr.height)], rootScroll: [root.scrollWidth, root.clientWidth], docScroll: [document.documentElement.scrollWidth, document.documentElement.clientWidth], outside, clipped } })
  const aside = page.locator('[data-testid=mock-dsh-sidebar]')
  for (const [w, h] of [[1600, 1000], [1366, 768], [1280, 800], [1024, 768], [900, 850], [768, 900], [640, 900], [480, 860], [390, 844], [320, 780]]) {
    await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(200)
    await aside.evaluate(e => { e.style.display = 'none' }); await page.waitForTimeout(180)
    const solo = await measure()
    check(solo.root[2] === w && solo.root[3] === h && solo.docScroll[0] <= solo.docScroll[1] + 1, 'solo ' + w + 'x' + h + ' fits document width', JSON.stringify(solo.root))
    const badSolo = solo.outside.filter(e => !e.inScroller)
    check(badSolo.length === 0 && solo.clipped.length === 0, 'solo ' + w + 'x' + h + ' keeps visible content in bounds', 'outside=' + JSON.stringify(badSolo.slice(0, 2)) + ' clipped=' + JSON.stringify(solo.clipped.slice(0, 2)))
    await aside.evaluate(e => { e.style.display = 'flex' }); await page.waitForTimeout(180)
    const hosted = await measure()
    check(hosted.docScroll[0] <= hosted.docScroll[1] + 1, 'hosted ' + w + 'x' + h + ' does not create document horizontal scroll', JSON.stringify(hosted.docScroll))
    if (w >= 640) check(hosted.root[2] === w - 234 && hosted.rootScroll[0] <= hosted.rootScroll[1] && hosted.outside.length === 0 && hosted.clipped.length === 0, 'hosted ' + w + 'x' + h + ' retains every workbench control', 'root=' + JSON.stringify(hosted.root) + ' outside=' + JSON.stringify(hosted.outside.slice(0, 2)) + ' clipped=' + JSON.stringify(hosted.clipped.slice(0, 2)))
    console.log('METRIC responsive ' + w + 'x' + h + ' ' + JSON.stringify({ solo: [solo.outside.length, solo.clipped.length], hosted: [hosted.root, hosted.outside.length, hosted.clipped.length] }))
  }
  await page.setViewportSize({ width: 1600, height: 1000 }); await aside.evaluate(e => { e.style.display = 'flex' }); await page.waitForTimeout(250)
  const readMotion = () => page.evaluate(() => { const read = (selector, pseudo = null) => { const c = getComputedStyle(document.querySelector(selector), pseudo); return { name: c.animationName, animation: parseFloat(c.animationDuration) || 0, transition: parseFloat(c.transitionDuration) || 0 } }; return { elements: Object.fromEntries(['.sd-zone', '.sd-terminal', '.sd-btn'].map(selector => [selector, read(selector)])), pseudo: { tide: read('.sd-root', '::after'), orbit: read('.sd-screen:not(.xd-term-screen)', '::after') } } })
  const normal = await readMotion()
  await page.emulateMedia({ reducedMotion: 'reduce' }); await page.waitForTimeout(100)
  const osReduced = await readMotion()
  await page.emulateMedia({ reducedMotion: 'no-preference' }); await page.evaluate(() => document.querySelector('.sd-root').setAttribute('data-reduce-motion', 'true')); await page.waitForTimeout(100)
  const attrReduced = await readMotion()
  await page.evaluate(() => document.querySelector('.sd-root').removeAttribute('data-reduce-motion'))
  const allMotion = state => [...Object.values(state.elements), ...Object.values(state.pseudo)]
  check(normal.elements['.sd-terminal'].animation > 0 && normal.elements['.sd-btn'].transition > 0 && normal.pseudo.tide.animation > 0 && normal.pseudo.orbit.animation > 0, 'normal motion is active on controls and ambient pseudo-elements', JSON.stringify(normal))
  check(allMotion(osReduced).every(v => v.animation <= 0.001 && v.transition <= 0.001), 'OS prefers-reduced-motion removes element and ambient animations/transitions', JSON.stringify(osReduced))
  check(allMotion(attrReduced).every(v => v.animation === 0 && v.transition === 0), 'in-product reduce-motion preference stops ambient pseudo-elements and controls', JSON.stringify(attrReduced))
  const readSettings = () => page.evaluate(() => { const read = selector => { const e = document.querySelector(selector); if (!e) return null; const r = e.getBoundingClientRect(), c = getComputedStyle(e); return { rect: [r.x, r.y, r.width, r.height], top: r.top, bottom: r.bottom, width: r.width, height: r.height, overflowY: c.overflowY } }; const modal = document.querySelector('.sd-modal'), main = document.querySelector('.sd-modal-main'), footer = document.querySelector('.sd-modal-foot'); return { modal: read('.sd-modal'), main: read('.sd-modal-main'), nav: read('.sd-nav'), pane: read('.sd-settings-pane'), info: read('.sd-setting-info'), desc: read('.sd-setting-desc'), footer: read('.sd-modal-foot'), message: read('.sd-modal-message'), actions: read('.sd-modal-actions'), footerParent: footer?.parentElement?.className, mainChildren: main ? Array.from(main.children).map(e => e.className) : [], activeId: document.activeElement?.id, selectedTab: document.querySelector('.sd-nav [aria-selected=true]')?.id, controls: document.querySelectorAll('.sd-settings-pane input,.sd-settings-pane select').length } })
  const options = page.getByRole('button', { name: '选项中心', exact: true })
  await options.click(); await page.locator('.sd-modal').waitFor(); await page.waitForTimeout(350)
  const desktop = await readSettings()
  console.log('METRIC settings-desktop ' + JSON.stringify(desktop))
  check(desktop.footerParent === 'sd-modal' && desktop.mainChildren.join(' ') === 'sd-nav sd-settings-pane', 'Settings dialog places only nav and pane in main grid; footer is a direct modal child')
  check(desktop.pane.width >= 600 && desktop.info.width >= 240 && desktop.desc.width >= 240 && desktop.desc.height < 70, 'Settings text column is readable at desktop width', 'pane=' + desktop.pane.width + ' desc=' + JSON.stringify([desktop.desc.width, desktop.desc.height]))
  check(desktop.message.width >= 80 && desktop.message.height < 70 && desktop.footer.top >= desktop.main.bottom - 1 && desktop.footer.width >= 800, 'Settings status and actions occupy a full-width footer below main', JSON.stringify({ message: desktop.message.rect, footer: desktop.footer.rect, mainBottom: desktop.main.bottom }))
  await page.locator('#sd-tab-general').focus()
  const expected = [[4, 'general'], [4, 'layout'], [6, 'terminal'], [7, 'transfer'], [1, 'monitor']]
  for (const [count, id] of expected) { const m = await readSettings(); check(m.controls === count && m.selectedTab === 'sd-tab-' + id, 'Settings keyboard view ' + id + ' renders ' + count + ' real control(s)', 'active=' + m.activeId) ; await page.keyboard.press('ArrowDown') }
  check((await readSettings()).activeId === 'sd-tab-general', 'Settings tablist arrow navigation wraps to first group', (await readSettings()).activeId)
  await page.keyboard.press('Escape'); await page.locator('.sd-modal').waitFor({ state: 'detached' })
  const savedFolder = await page.evaluate(async () => { const response = await fetch('/shelldock/api/folders/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '生产环境', parentId: null }) }); return { status: response.status, body: await response.json() } })
  check(savedFolder.status === 200 && typeof savedFolder.body.folder?.name === 'string', 'Manager regression fixture stores a real folder name', JSON.stringify(savedFolder.body))
  await page.locator('.sd-quick-head').getByRole('button', { name: '连接管理器', exact: true }).click()
  const folderManager = page.getByRole('dialog', { name: '连接管理器' }); await folderManager.waitFor(); await page.waitForTimeout(250)
  const folderCell = folderManager.locator('tr[data-kind=folder] .sd-name-cell'); await folderCell.waitFor()
  const folderLabel = { text: await folderCell.innerText(), hiddenArrow: await folderCell.locator('[aria-hidden=true]').innerText(), outerHidden: await folderCell.locator('span').first().getAttribute('aria-hidden'), outerClass: await folderCell.locator('span').first().getAttribute('class') }
  check(folderLabel.text.includes('生产环境') && !folderLabel.text.includes('[object Object]'), 'Manager folder row renders its persisted name, never an object string', JSON.stringify(folderLabel))
  check(folderLabel.hiddenArrow.trim() === '▸' && folderLabel.outerHidden === null && await folderManager.getByRole('button', { name: '生产环境', exact: true }).count() === 1, 'Manager folder exposes the name to accessibility while hiding only the disclosure glyph', JSON.stringify(folderLabel))
  const aligned = await folderManager.evaluate(dialog => {
    const cells = dialog.querySelectorAll('tbody tr:first-child td')
    return [...dialog.querySelectorAll('th')].every((th,i) => Math.abs(th.getBoundingClientRect().left - cells[i].getBoundingClientRect().left) < 1)
  })
  check(aligned, 'Manager table headers align with their body columns')
  await folderManager.getByRole('button', { name:'新建连接', exact:true }).first().click()
  const editor = page.getByRole('dialog', { name:'新建连接' })
  await editor.getByRole('tab', { name:'exec 通道' }).click()
  const exec = editor.locator('#sd-host-execEnabled')
  check(await exec.isChecked(), 'New host enables exec by default')
  check(await exec.evaluate(input => {
    const box = input.getBoundingClientRect(), label = input.nextElementSibling.getBoundingClientRect()
    return box.width >= 12 && box.width <= 20 && label.left > box.right && Math.abs(box.top + box.height/2 - label.top - label.height/2) < 1
  }), 'Exec checkbox is compact and vertically centered alongside the label')
  await editor.getByRole('button', { name:'关闭连接编辑器' }).click()
  await editor.waitFor({ state:'detached' })
  await folderManager.focus(); await page.keyboard.press('Escape'); await folderManager.waitFor({ state: 'detached' })
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(200); await aside.evaluate(e => { e.style.display = 'none' }); await page.waitForTimeout(200)
  await options.click(); await page.locator('.sd-modal').waitFor(); await page.waitForTimeout(350)
  const mobile = await readSettings()
  console.log('METRIC settings-mobile ' + JSON.stringify(mobile))
  check(mobile.footerParent === 'sd-modal' && mobile.mainChildren.join(' ') === 'sd-nav sd-settings-pane', 'Mobile Settings dialog keeps the corrected semantic/grid hierarchy')
  check(mobile.modal.rect[0] >= 0 && mobile.modal.rect[0] + mobile.modal.width <= 390.5 && mobile.modal.top >= 0 && mobile.modal.bottom <= 844.5, 'Mobile Settings dialog remains inside viewport', JSON.stringify(mobile.modal.rect))
  check(mobile.pane.width >= 280 && mobile.info.width >= 200 && mobile.desc.width >= 200 && mobile.desc.height < 100, 'Mobile Settings copy wraps into a usable content column', 'pane=' + mobile.pane.width + ' desc=' + JSON.stringify([mobile.desc.width, mobile.desc.height]))
  check(mobile.message.width >= 80 && mobile.message.height < 100 && mobile.footer.top >= mobile.main.bottom - 1, 'Mobile Settings footer stays readable and outside main grid', JSON.stringify({ message: mobile.message.rect, footer: mobile.footer.rect }))
  check(errors.length === 0, 'No page errors or unexpected console errors in Tideglass regression', JSON.stringify(errors))
  console.log('TIDEGLASS_VISUAL_OK ' + passed + ' assertions')
} finally {
  try { await browser?.close() } catch {}
  try { await new Promise(resolve => server ? server.close(resolve) : resolve()) } catch {}
  try { await store?.close?.() } catch {}
  await rm(dataDir, { recursive: true, force: true })
}
