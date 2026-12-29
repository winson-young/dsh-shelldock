// Stage 05 LINK-01 (user-approved revision): real Chrome + production host API + temporary SQLite.
// Only the DSH slot harness is emulated. No real Notepad document is opened or saved by this check.
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { openShellDockStore } from '../../src/host/storage.js'
import { createApiHandler } from '../../src/host/api.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..', '..')
const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shelldock-link01-browser-'))
const hostDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shelldock-link01-host-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label, limit = 300, every = 60) => { let last; for (let i = 0; i < limit; i++) { try { last = await check(); if (last) return last } catch (error) { last = error } await sleep(every) } throw new Error('Timed out: ' + label + '; last=' + (last && last.stack ? last.stack : String(last))) }
let browser; let store; let server; let api;
const errors = []
try {
  // A decoy is executable-looking by extension only in the browser listing's filter; its bytes are never read by the listing endpoint.
  const firstPath = path.join(hostDir, 'Custom Editor.EXE'); const otherDir = path.join(hostDir, 'sub'); const secondPath = path.join(otherDir, 'Nested.EXE'); const decoyPath = path.join(hostDir, 'not-a-program.txt')
  fs.mkdirSync(otherDir); fs.writeFileSync(firstPath, 'FAKE-FIRST-PROGRAM-PRIVATE-CONTENT'); fs.writeFileSync(secondPath, 'FAKE-SECOND-PROGRAM-PRIVATE-CONTENT'); fs.writeFileSync(decoyPath, 'DECOY-PRIVATE-TEXT')
  store = openShellDockStore({ dataDir }); api = createApiHandler({ store })
  const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] }
  server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) return void api(req, res); const item = assets[pathname]; if (!item) { res.writeHead(404); res.end('not found'); return } const body = await fsp.readFile(path.isAbsolute(item[0]) ? item[0] : path.join(here, item[0])); res.writeHead(200, { 'content-type': item[1], 'cache-control': 'no-store' }); res.end(body) } catch (error) { res.writeHead(500); res.end(String(error)) } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = 'http://127.0.0.1:' + server.address().port
  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => fs.existsSync(candidate)); if (!executablePath) throw new Error('Chrome/Chromium not found')
  browser = await chromium.launch({ executablePath, headless: true }); const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } }); const page = await context.newPage(); page.on('pageerror', error => errors.push(error.stack || String(error)))
  await page.goto(base); await page.evaluate(() => window.__harness.start()); await page.locator('[data-testid=open-shelldock]').waitFor({ timeout: 20000 }); await page.locator('[data-testid=open-shelldock]').click(); await page.locator('[data-testid=workspace-grid]').waitFor({ timeout: 20000 }); await page.locator('.sd-root').waitFor({ state: 'visible' })
  const settings = page.getByRole('dialog', { name: '选项中心' }); const picker = page.getByRole('dialog', { name: '选择外部编辑器程序' }); const program = settings.locator('[id="sd-control-editor.program"]'); const browse = settings.locator('#sd-editor-program-browse'); const restore = settings.locator('#sd-editor-program-default')
  const openSettings = async () => { if (await settings.count() === 0) await page.getByRole('button', { name: /选项中心/ }).first().click(); await settings.waitFor({ state: 'visible', timeout: 5000 }); await settings.locator('#sd-tab-transfer').click(); await program.waitFor({ state: 'visible' }) }
  const openPicker = async () => { await browse.click(); await picker.waitFor({ state: 'visible' }); await picker.getByRole('textbox', { name: '宿主目录路径' }).waitFor({ state: 'visible' }); await picker.locator('[role=listbox][aria-busy=false]').waitFor() }
  const go = async target => { const input = picker.getByRole('textbox', { name: '宿主目录路径' }); await input.fill(target); await input.press('Enter') }
  await openSettings()
  assert.equal(await program.inputValue(), ''); assert.equal(await restore.isDisabled(), true); assert.match(await settings.locator('.sd-program-status').innerText(), /默认程序.*宿主电脑.*不是浏览器所在设备/)
  const programText = await settings.locator('.sd-setting-wide').innerText(); assert.match(programText, /只影响运行 ShellDock 的宿主电脑/); assert.match(programText, /启动成功只表示.*监看，不保证保存一定回传成功/); assert.equal(await settings.getByRole('button', { name: '浏览…', exact: true }).count(), 1)
  console.log('PASS LINK-01 settings: default draft, disabled restore, host-only scope and monitoring-only launch wording visible')
  await openPicker(); assert.match(await picker.innerText(), /宿主电脑.*不是浏览器所在设备/); assert.match(await picker.innerText(), /扩展名为 \.exe 的程序/); await go(hostDir)
  const option = name => picker.getByRole('option', { name }); await option(/Custom Editor\.EXE/).waitFor({ state: 'visible' }); assert.equal(await option(/not-a-program\.txt/).count(), 0); assert.equal(await option(/Nested\.EXE/).count(), 0, 'child files are not listed until entering their directory'); assert.equal((await picker.innerText()).includes('PRIVATE-CONTENT'), false); assert.equal((await picker.innerText()).includes('DECOY-PRIVATE-TEXT'), false)
  const drive = path.parse(hostDir).root.slice(0, 2).toUpperCase()
  const buttons = name => picker.getByRole('button', { name, exact: true })
  const waitDir = target => until(async () => (await picker.getByRole('listbox').getAttribute('aria-busy')) === 'false' && (await picker.locator('.sd-program-filter [role=status]').innerText()).toLowerCase() === target.toLowerCase(), 'picker directory ' + target)
  const driveSelect = picker.getByRole('combobox', { name: '切换盘符' })
  await driveSelect.waitFor({ state: 'visible' })
  assert.equal(await driveSelect.inputValue(), drive + '\\')
  if (await buttons(drive).isVisible()) assert.equal(await buttons(drive).getAttribute('aria-current'), 'location')
  const filter = picker.getByRole('searchbox', { name: '筛选当前目录' })
  await filter.fill('cUsToM')
  assert.equal(await option(/sub/).count(), 0)
  await option(/Custom Editor/).click()
  const roots = (await driveSelect.locator(':scope > option:not(:disabled)').allTextContents()).map(root => root.slice(0, 2))
  const otherDrive = roots.find(root => root !== drive && /^[CD]:$/.test(root)) || drive
  if (otherDrive !== drive) await driveSelect.selectOption(otherDrive + '\\')
  else await go(drive)
  await waitDir(otherDrive + '\\')
  assert.equal(await buttons('上一级').isDisabled(), true)
  assert.equal(await buttons('使用此程序').isDisabled(), true)
  assert.equal(await filter.inputValue(), '')
  await buttons('后退').click(); await waitDir(fs.realpathSync(hostDir))
  await buttons('前进').click(); await waitDir(otherDrive + '\\')
  await buttons('后退').click(); await waitDir(fs.realpathSync(hostDir))
  await option(/sub/).press('Enter'); await waitDir(fs.realpathSync(otherDir))
  await until(() => option(/Nested/).evaluate(el => el === document.activeElement), 'keyboard focus follows folder entry')
  assert.equal(await buttons('前进').isDisabled(), true)
  await buttons('上一级').click(); await waitDir(fs.realpathSync(hostDir))
  await go(path.join(hostDir, 'missing')); await picker.getByRole('alert').waitFor()
  assert.equal(await option(/Custom Editor/).count(), 1, 'bad path retains last usable directory')
  console.log('PASS LINK-01 drive roots, history, filter, parent navigation and failed-path recovery')
  await option(/Custom Editor\.EXE/).click(); assert.equal(await option(/Custom Editor\.EXE/).getAttribute('aria-selected'), 'true'); await picker.getByRole('button', { name: '使用此程序', exact: true }).click(); await picker.waitFor({ state: 'hidden' }); const first = fs.realpathSync(firstPath); assert.equal(await program.inputValue(), first); assert.equal(store.settingsSnapshot().values['editor.program'], '', 'choosing only edits the draft; it never auto-saves'); assert.match(await settings.locator('.sd-modal-message').innerText(), /已选宿主程序.*应用并保存.*下一次打开生效/); assert.equal(await restore.isEnabled(), true); assert.equal(await settings.locator('.sd-program-status').getAttribute('data-program-mode'), 'custom'); await until(async () => await page.evaluate(() => document.activeElement?.id) === 'sd-editor-program-browse', 'focus returns to browse after choosing')
  console.log('PASS LINK-01 chooser: folder navigation lists only host .exe files + directories, selects without auto-save, returns status message and focus')
  await restore.click(); assert.equal(await program.inputValue(), ''); assert.equal(store.settingsSnapshot().values['editor.program'], ''); assert.deepEqual(await settings.locator('[id="sd-control-editor.arguments"]').inputValue(), '{file}'); assert.match(await settings.locator('.sd-modal-message').innerText(), /已恢复默认程序.*Windows.*notepad\.exe.*参数模板保持不变.*应用并保存/); assert.equal(await settings.locator('.sd-program-status').getAttribute('data-program-mode'), 'default'); assert.equal(await restore.isDisabled(), true)
  await openPicker(); assert.equal((await picker.getByRole('textbox', { name: '宿主目录路径' }).inputValue()).length > 0, true); await go(decoyPath); await picker.getByRole('alert').waitFor({ state: 'visible' }); assert.match(await picker.getByRole('alert').innerText(), /只能选择可执行程序.*\.exe/); assert.equal(await picker.getByRole('button', { name: '使用此程序', exact: true }).isDisabled(), true); assert.equal(await program.inputValue(), '', 'refused executable-looking target must not replace draft'); assert.equal(await settings.isVisible(), true); await go(secondPath); await option(/Nested\.EXE/).waitFor({ state: 'visible' }); assert.equal(await option(/Nested\.EXE/).getAttribute('aria-selected'), 'true', 'a valid full program path selects that program'); assert.equal(await option(/Custom Editor\.EXE/).count(), 0, 'the sibling directory is not shown as a program entry inside sub')
  await picker.getByRole('button', { name: '使用此程序', exact: true }).click(); await picker.waitFor({ state: 'hidden' }); const second = fs.realpathSync(secondPath); assert.equal(await program.inputValue(), second)
  const save = settings.getByRole('button', { name: '应用并保存', exact: true }); assert.equal(await save.isEnabled(), true); await save.click(); await until(async () => (await settings.locator('.sd-modal-message').innerText()).includes('已保存并提交'), 'settings save confirmation'); assert.equal(store.settingsSnapshot().values['editor.program'], second); assert.equal(store.settingsSnapshot().values['editor.arguments'], '{file}')
  console.log('PASS LINK-01 draft/save: restore-default clears only program draft, invalid .txt target gives actionable refusal and stays recoverable, valid second program saves to SQLite and arguments remain intact')
  await openPicker(); assert.equal(await picker.getByRole('option', { name: /Nested\.EXE/ }).getAttribute('aria-selected'), 'true', 'reopening starts at the saved host program with it selected'); await page.keyboard.press('Escape'); await picker.waitFor({ state: 'hidden' }); assert.equal(await settings.isVisible(), true); assert.equal(await program.inputValue(), second); await until(async () => await page.evaluate(() => document.activeElement?.id) === 'sd-editor-program-browse', 'focus returns to browse after Escape'); assert.equal(store.settingsSnapshot().values['editor.program'], second)
  await settings.getByRole('button', { name: '关闭选项中心', exact: true }).click(); await settings.waitFor({ state: 'hidden' }); await openSettings(); assert.equal(await program.inputValue(), second); assert.equal(await settings.locator('.sd-program-status').getAttribute('data-program-mode'), 'custom')
  await page.setViewportSize({ width: 520, height: 760 })
  const settingsFit = await settings.evaluate(dialog => {
    const field = dialog.querySelector('.sd-setting-wide')
    const controls = field.querySelector('.sd-setting-control').getBoundingClientRect()
    const text = field.querySelector('.sd-setting-info').getBoundingClientRect()
    const buttons = [...dialog.querySelectorAll('.sd-program-row button, .sd-modal-actions button')]
    return controls.top >= text.bottom && buttons.length === 4 && buttons.every(button => {
      const rect = button.getBoundingClientRect(); const bounds = button.parentElement.getBoundingClientRect()
      return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && button.scrollWidth <= button.clientWidth + 1
    })
  })
  assert.ok(settingsFit, 'at 520px program controls sit below the hint and all four actions fit their rows')
  await openPicker(); const box = await picker.boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= 520 && box.y >= 0 && box.y + box.height <= 760, 'narrow viewport keeps chooser inside visible window: ' + JSON.stringify(box)); const use = picker.getByRole('button', { name: '使用此程序', exact: true }); const useBox = await use.boundingBox(); assert.ok(useBox && useBox.x >= box.x && useBox.x + useBox.width <= box.x + box.width, 'primary action remains within chooser at 520px'); await page.evaluate(() => { const el = document.querySelector('.sd-dialog.sd-program-picker'); if (el) el.scrollTop = 0 }); await page.screenshot({ path: path.join(os.tmpdir(), 'shelldock-link01-picker-520.png') }); await page.keyboard.press('Escape'); await picker.waitFor({ state: 'hidden' }); await page.setViewportSize({ width: 1500, height: 1000 })
  assert.deepEqual(errors, [], 'no uncaught browser errors'); console.log('PASS LINK-01 persistence and narrow viewport: saved path is reloaded in next settings open; Escape closes only chooser, preserves saved value and returns focus; 520px chooser fits window')
  // An older desktop host may list directories without the newer locations route.
  await page.route('**/shelldock/api/local-program-locations', route => route.fulfill({ status: 404, body: '{}' }))
  await openPicker()
  await picker.getByText(/盘符列表可能不完整/).waitFor()
  assert.ok(await driveSelect.locator('optgroup option').count() > 0)
  if (roots.includes('C:') && roots.includes('D:')) {
    await go('C:'); await waitDir('C:\\')
    await driveSelect.selectOption('D:\\'); await waitDir('D:\\')
    await driveSelect.selectOption('C:\\'); await waitDir('C:\\')
  }
  await page.keyboard.press('Escape'); await picker.waitFor({ state: 'hidden' })
  await page.unroute('**/shelldock/api/local-program-locations')
  console.log('BROWSER_STAGE05_LINK01_OK: chooser, draft, restore default, refusal/recovery, SQLite save, reopen, Escape/focus, narrow layout')
} catch (error) { console.error('BROWSER_STAGE05_LINK01_FAILED:', error && error.stack ? error.stack : error); console.error('BROWSER_ERRORS', errors); process.exitCode = 1 } finally { try { await browser?.close() } catch {} try { api?.dispose?.() } catch {} try { if (server?.listening) { const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closed } } catch {} try { store?.close() } catch {} for (const dir of [dataDir, hostDir]) { try { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }) } catch {} } }
