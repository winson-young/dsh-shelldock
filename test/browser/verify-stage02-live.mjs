import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createApiHandler } from '../../src/host/api.js'
import { openShellDockStore } from '../../src/host/storage.js'
import { createConnectionService } from '../../src/host/connections.js'
const here = path.dirname(fileURLToPath(import.meta.url)); const project = path.resolve(here, '..', '..');
const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-browser-live-'));
const store = openShellDockStore({ dataDir }); const records = new Map();
const vault = { async readRecord(key) { return records.has(key) ? structuredClone(records.get(key)) : undefined }, async modifyRecord(key, update) { const next = await update(records.has(key) ? structuredClone(records.get(key)) : undefined); if (next !== undefined) records.set(key, structuredClone(next)) }, async deleteRecord(key) { records.delete(key) } };
const service = createConnectionService({ store, getCredentials: () => vault }); const api = createApiHandler({ store, connections: service });
const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] };
const catalogReads = [];
const server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) { if (pathname === '/shelldock/api/catalog') catalogReads.push(Date.now()); return void api(req, res); } const item = assets[pathname]; if (!item) { res.writeHead(404); res.end('not found'); return; } const [file, type] = item; const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file)); res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); } catch (error) { res.writeHead(500); res.end(String(error)); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = `http://127.0.0.1:${server.address().port}`;
const post = async (route, body) => { const response = await fetch(base + '/shelldock/api' + route, { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body) }); const text = await response.text(); assert.equal(response.status, 200, text); return JSON.parse(text); };
const until = async (check, label, limit = 100) => { let last; for (let i = 0; i < limit; i++) { try { last = await check(); if (last) return last; } catch (error) { last = error; } await new Promise(resolve => setTimeout(resolve, 40)); } throw new Error(`Timed out: ${label}; last=${last}`); };
const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => existsSync(candidate)); if (!executablePath) throw new Error('未找到 Chrome/Chromium');
const browser = await chromium.launch({ executablePath, headless: true }); const errors = [];
const bootPage = async (context, label) => { await context.addInitScript(() => { const nativeInterval = window.setInterval.bind(window); window.__shelldockDelayedPolls = 0; window.setInterval = (fn, ms, ...args) => { if (ms === 3500) { window.__shelldockDelayedPolls++; return nativeInterval(fn, 60000, ...args); } return nativeInterval(fn, ms, ...args); }; }); const page = await context.newPage(); page.on('pageerror', error => errors.push(label + ': ' + (error.stack || String(error)))); await page.goto(base); await page.evaluate(() => window.__harness.start()); await until(async () => await page.locator('[data-testid=open-shelldock]').count() === 1, label + ' open button'); await page.locator('[data-testid=open-shelldock]').click(); await page.locator('[data-testid=workspace-grid]').waitFor(); assert.equal(await page.evaluate(() => window.__shelldockDelayedPolls), 1, 'periodic catalog polling is installed but held back for this SSE test'); return page; };
const quickHosts = page => page.evaluate(() => [...document.querySelectorAll('.sd-quick [role=option][data-kind=host]')].map(el => el.innerText));
const managerText = page => page.evaluate(() => document.querySelector('[role=dialog][aria-label="连接管理器"]')?.textContent || '');
const hostBody = { address:'192.0.2.31', port:22, username:'operator', folderId:null, authType:'password', credential:{ mode:'none' }, options:{} };
try {
  const quick = await bootPage(await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport:{ width:1500, height:1000 } }), 'quick');
  const manager = await bootPage(await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport:{ width:1500, height:1000 } }), 'manager');
  const managerDialog = manager.getByRole('dialog', { name:'连接管理器' });
  await until(async () => (await quickHosts(quick)).length === 0 && catalogReads.length === 2, 'initial empty catalog and both initial syncs complete'); await new Promise(resolve => setTimeout(resolve, 200));
  await manager.getByRole('button', { name:'连接管理器', exact:true }).click(); await managerDialog.waitFor(); await managerDialog.getByText('0 台主机 · 0 个文件夹').waitFor();
  await managerDialog.getByRole('button', { name:'新建连接', exact:true }).click(); const editor = manager.getByRole('dialog', { name:'新建连接' }); await editor.waitFor(); await editor.locator('#sd-host-name').fill('尚未保存的草稿');
  catalogReads.length = 0; const createdStarted = Date.now();
  const created = await post('/hosts/save', { ...hostBody, name:'外部目录写入' }); assert.equal(created.host.name, '外部目录写入');
  await until(async () => (await quickHosts(quick)).some(text => text.includes('外部目录写入')), 'external host appears in quick connect without focus or reload');
  await until(async () => (await managerText(manager)).includes('1 台主机 · 0 个文件夹'), 'external host reflected in hidden manager behind the open editor');
  const elapsed = Date.now() - createdStarted; assert.ok(elapsed < 3000, 'live delivery should not wait for the delayed polling interval'); assert.ok(catalogReads.length >= 2, 'both independent windows refetch catalog after server event');
  assert.equal(await editor.locator('#sd-host-name').inputValue(), '尚未保存的草稿', 'background refresh preserves unsaved editor draft'); assert.equal((await quickHosts(quick)).length, 1);
  manager.once('dialog', async dialog => { assert.equal(dialog.type(), 'confirm'); await dialog.accept(); }); await editor.locator('#sd-host-name').press('Escape'); await editor.waitFor({ state:'detached' }); await until(async () => (await managerText(manager)).includes('外部目录写入'), 'manager visible after closing the dirty editor');
  catalogReads.length = 0; const renamedStarted = Date.now();
  const renamed = await post('/hosts/save', { ...hostBody, id:created.host.id, baseRevision:created.host.revision, name:'外部改名即时可见', credential:{ mode:'keep' } }); assert.equal(renamed.host.revision, created.host.revision + 1);
  await until(async () => (await quickHosts(quick)).some(text => text.includes('外部改名即时可见')), 'rename pushed to quick window');
  await until(async () => { const text = await managerText(manager); return text.includes('外部改名即时可见') && !text.includes('外部目录写入'); }, 'rename pushed to manager window');
  assert.ok(catalogReads.length >= 2); assert.ok(Date.now() - renamedStarted < 3000);
  assert.equal(await quick.evaluate(() => window.__shelldockDelayedPolls), 1); assert.equal(await manager.evaluate(() => window.__shelldockDelayedPolls), 1); assert.deepEqual(errors, []);
  console.log('PASS two isolated contexts receive external create/rename over SSE (<3s), preserve a dirty draft; polling delayed to 60s; catalog refreshes=' + catalogReads.length); console.log('BROWSER_STAGE02_LIVE_OK');
} finally { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing; await browser.close(); api.dispose(); void service.dispose(); store.close(); await rm(dataDir, { recursive: true, force: true }); }
