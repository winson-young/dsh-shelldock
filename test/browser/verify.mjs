import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createApiHandler } from '../../src/host/api.js';
import { openShellDockStore } from '../../src/host/storage.js';
const here = path.dirname(fileURLToPath(import.meta.url)); const project = path.resolve(here, '..', '..');
const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-browser-'));
const store = openShellDockStore({ dataDir }); const api = createApiHandler({ store });
const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] };
const server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) return void api(req, res); const item = assets[pathname]; if (!item) { res.writeHead(404); res.end('not found'); return; } const [file, type] = item; const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file)); res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); } catch (error) { res.writeHead(500); res.end(String(error)); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async route => { const response = await fetch(base + '/shelldock/api' + route); assert.equal(response.status, 200); return response.json(); };
const until = async (check, label) => { let last; for (let i = 0; i < 80; i++) { try { last = await check(); if (last) return last; } catch (error) { last = error; } await new Promise(resolve => setTimeout(resolve, 75)); } throw new Error(`Timed out: ${label}; last=${last}`); };
const browserCandidates = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
const executablePath = browserCandidates.find(candidate => existsSync(candidate));
if (!executablePath) throw new Error('未找到 Chrome/Chromium；请用 SHELLDOCK_BROWSER_PATH 指定浏览器可执行文件');
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];
try {
  const page = await browser.newPage({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1360, height: 900 } });
  page.on('pageerror', error => errors.push(error.stack || String(error)));
  const boot = async () => { await page.goto(base); await page.evaluate(() => window.__harness.start()); };
  await boot();
  const openButton = page.locator('[data-testid=open-shelldock]');
  await openButton.waitFor();
  assert.equal((await openButton.innerText()).trim(), '远港 ShellDock', 'registered sidebar entry label and icon-only mark');
  assert.equal(await page.locator('[data-testid=workspace-grid]').count(), 0, 'opening does not force the ShellDock main panel');
  await openButton.click();
  const grid = page.locator('[data-testid=workspace-grid]'); await grid.waitFor({ timeout: 2500 });
  const bodyText = await page.locator('body').innerText();
  for (const title of ['当前会话监控', '会话与连接', '终端 · 快速连接', '文件']) assert.ok(bodyText.includes(title), 'visible zone ' + title);
  const initial = await get('/bootstrap'); assert.equal(initial.layout.revision, 0); assert.equal(initial.layout.value.leftWidth, 280); assert.equal(initial.settings.revision, 0);
  console.log('PASS real module registration, sidebar activation and initial render');
  const toolTabs = page.locator('#sd-tool-pane').locator('..').locator('[role=tab]');
  const topTabs = page.locator('[role=tab][data-tool]'); assert.equal(await topTabs.count(), 6);
  assert.equal(await topTabs.evaluateAll(nodes => nodes.map(node => node.textContent).join(',')), '文件,传输,隧道,进程,网络,命令');
  await topTabs.filter({ hasText: '网络' }).click();
  await page.waitForTimeout(1000);
  await until(async () => (await get('/bootstrap')).layout.value.activeTool === 'network' && (await get('/bootstrap')).layout.revision === 1, 'network tool persisted');
  console.log('PASS six tool tabs and SQLite persistence of selection');
  await page.getByRole('button', { name: '选项中心', exact: true }).click();
  const dialog = page.getByRole('dialog'); await dialog.waitFor();
  const groups = ['通用', '布局与关闭', '终端', '传输', '网络监控']; const counts = [4, 4, 6, 7, 1]; const seen = [];
  for (let i = 0; i < groups.length; i++) {
    const tab = page.locator('.sd-nav [role=tab]').filter({ hasText: groups[i] });
    await tab.click(); assert.equal(await tab.getAttribute('aria-selected'), 'true');
    await until(async () => (await page.locator('.sd-setting').count()) === counts[i], groups[i] + ' control count');
    for (const id of await page.locator('.sd-setting input, .sd-setting select').evaluateAll(nodes => nodes.map(node => node.id))) seen.push(id);
  }
  assert.equal(new Set(seen).size, 22, 'all 22 settings rendered at most once per group');
  await page.locator('.sd-nav [role=tab]').filter({ hasText: '通用' }).click();
  const reduce = page.getByRole('switch', { name: '减少动效' }); assert.equal(await reduce.isChecked(), false); await reduce.click();
  await page.getByRole('button', { name: '应用并保存' }).click();
  await until(async () => (await get('/bootstrap')).settings.revision === 1 && (await get('/bootstrap')).settings.values['general.reduceMotion'] === true, 'settings commit');
  await until(async () => await page.locator('.sd-root').getAttribute('data-reduce-motion') === 'true', 'motion applied');
  assert.ok((await page.locator('.sd-modal-message').innerText()).includes('已保存并提交'));
  await page.getByRole('button', { name: '关闭选项中心' }).click(); await dialog.waitFor({ state: 'detached' });
  console.log('PASS 5 groups / 22 controls, immediate setting persisted and reflected in DOM');
  const columns = page.getByRole('separator', { name: '调整左右栏宽度', exact: true });
  await columns.focus(); await page.keyboard.press('ArrowRight');
  let saved = await until(async () => { const value = await get('/bootstrap'); return value.layout.revision >= 2 && value.layout.value; }, 'layout keyboard commit');
  assert.equal(saved.leftWidth, 292); assert.equal(saved.rightWidth, 560);
  await columns.dblclick();
  await until(async () => { const l = (await get('/bootstrap')).layout; return l.revision >= 3 && l.value.leftWidth === 280; }, 'double click resets default');
  await columns.focus(); await page.keyboard.press('ArrowRight');
  await until(async () => { const l = (await get('/bootstrap')).layout; return l.revision >= 4 && l.value.leftWidth === 292; }, 'final layout commit');
  saved = (await get('/bootstrap')).layout.value;
  const monitors = page.locator('[data-testid=sep-monitor]'); await monitors.focus(); await page.keyboard.press('ArrowDown');
  await until(async () => (await get('/bootstrap')).layout.value.monitorHeight === 202, 'monitor keyboard commit');
  // The terminal height separator belongs to the bottom-tools preset.
  await page.locator('[aria-controls=sd-layout-panel]').click();
  await page.locator('[data-preset=blueprint]').click();
  await page.locator('[aria-controls=sd-layout-panel]').click();
  await until(async () => (await get('/bootstrap')).layout.value.slots.tools === 'bottom', 'bottom tool preset committed');
  const terminal = page.locator('[data-testid=sep-terminal]'); await terminal.focus(); await page.keyboard.press('ArrowUp');
  await until(async () => (await get('/bootstrap')).layout.value.terminalHeight === 368, 'terminal keyboard commit');
  console.log('PASS four directional keyboard changes accepted by SQLite validation');
  // Exercise minimum extents through real keyboard input, then inspect geometry in the browser.
  for (const id of ['sep-columns', 'sep-monitor', 'sep-terminal']) {
    const separator = page.locator(`[data-testid=${id}]`); await separator.focus(); await page.keyboard.press('Home');
  }
  await until(async () => { const l = (await get('/bootstrap')).layout.value; return l.leftWidth === 240 && l.monitorHeight === 110 && l.terminalHeight === 300; }, 'all adjustable minima committed');
  const minimumRects = await page.evaluate(() => {
    const rect = selector => { const el = document.querySelector(selector); if (!el) return null; const box = el.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, width: box.width }; };
    return { monitor: rect('.sd-left > .sd-zone:first-child .sd-zone-head'), session: rect('.sd-left > .sd-zone:last-child .sd-session-top'), terminal: rect('.sd-right > .sd-terminal .sd-zone-head'), tools: rect('.sd-right > .sd-zone:last-child'), files: rect('.sd-right [role=tab][aria-selected=true]') };
  });
  for (const [name, rect] of Object.entries(minimumRects)) { assert.ok(rect && rect.width > 0 && rect.height > 0, `minimum layout keeps ${name} rendered`); }
  assert.ok(minimumRects.session.bottom <= minimumRects.terminal.top + 1 || minimumRects.terminal.left > minimumRects.session.right, 'session area stays inside its own column');
  assert.ok(minimumRects.files.top >= minimumRects.tools.top && minimumRects.files.bottom <= minimumRects.tools.bottom + 1, 'active tool tab stays inside the tools pane at minimum terminal extent');
  console.log('PASS minimum keyboard extents keep monitor, session, terminal and tool controls measurable and contained in their panes');
  for (const id of ['sep-columns', 'sep-monitor', 'sep-terminal']) {
    const separator = page.locator(`[data-testid=${id}]`); await separator.focus(); await separator.dblclick();
  }
  await until(async () => { const l = (await get('/bootstrap')).layout.value; return l.leftWidth === 280 && l.monitorHeight === 190 && l.terminalHeight === 380; }, 'all double-click defaults committed');
  console.log('PASS each adjustable separator restores its default by double click');
  await columns.focus(); await page.keyboard.press('ArrowRight');
  await until(async () => (await get('/bootstrap')).layout.value.leftWidth === 292, 'raised width committed');
  await monitors.focus(); await page.keyboard.press('ArrowDown');
  await until(async () => (await get('/bootstrap')).layout.value.monitorHeight === 202, 'raised monitor height committed');
  await terminal.focus(); await page.keyboard.press('ArrowUp');
  await until(async () => (await get('/bootstrap')).layout.value.terminalHeight === 368, 'raised terminal height committed');
  await page.screenshot({ path: path.join(here, 'stage01-harness.png'), fullPage: false });
  await page.reload(); await page.evaluate(() => window.__harness.start()); await page.locator('[data-testid=open-shelldock]').click(); await page.locator('[data-testid=workspace-grid]').waitFor();
  await until(async () => await page.locator('[data-testid=sep-columns]').getAttribute('aria-valuenow') === '292', 'left width restored');
  assert.equal(await page.locator('.sd-root').getAttribute('data-reduce-motion'), 'true');
  assert.equal(await page.locator('[role=tab][data-tool][aria-selected=true]').innerText(), '网络');
  const final = await get('/bootstrap'); assert.equal(final.layout.value.monitorHeight, 202); assert.equal(final.layout.value.terminalHeight, 368); assert.equal(final.settings.values['general.reduceMotion'], true);
  console.log('PASS reload restores SQLite settings, active tool and all four persisted dimensions');
  await page.setViewportSize({ width: 500, height: 900 });
  await until(async () => await page.locator('[data-testid=workspace-grid]').getAttribute('class') === 'sd-grid stacked', 'responsive stacking');
  assert.equal(await page.locator('[data-testid=sep-columns-stacked]').count(), 1);
  await page.setViewportSize({ width: 1360, height: 900 });
  await until(async () => await page.locator('[data-testid=sep-columns]').count() === 1, 'restore wide geometry');
  console.log('PASS narrow viewport stacks, wide viewport returns to two columns without dropping its saved layout');
  assert.deepEqual(errors, [], 'no uncaught page errors');
  console.log('BROWSER_HARNESS_OK (isolated host-contract emulation; not a real DSH profile or SSH session)');
} catch (error) { console.log('PAGE_ERRORS', errors); throw error; } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); store.close(); await rm(dataDir, { recursive: true, force: true }); }
