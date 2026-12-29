import assert from 'node:assert/strict'
import http from 'node:http'
import fs, { existsSync } from 'node:fs'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import ssh2 from 'ssh2'
import { createApiHandler } from '../../src/host/api.js'
import { createConnectionService } from '../../src/host/connections.js'
import { openShellDockStore } from '../../src/host/storage.js'
const here = path.dirname(fileURLToPath(import.meta.url)); const project = path.resolve(here, '..', '..');
const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-browser-credentials-'));
const store = openShellDockStore({ dataDir }); let credentialServiceLookups = 0;
const service = createConnectionService({ store, getCredentials: () => { credentialServiceLookups++; return undefined; }, readyTimeout: 4000 });
const api = createApiHandler({ store, connections: service });
const { Server, utils } = ssh2; const privateKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private; const password = 'correct-horse-unavailable-7';
const stats = { attempts: [], accepted: [], clients: [] };
const sshServer = new Server({ hostKeys: [privateKey] }, client => { stats.clients.push(client); client.on('error', () => {});
  client.on('authentication', ctx => { stats.attempts.push({ method: ctx.method, username: ctx.username }); if (ctx.method === 'password' && ctx.username === 'alice' && ctx.password === password) { stats.accepted.push('password'); return ctx.accept(); } ctx.reject(['password']); });
  client.on('ready', () => { client.on('session', accept => { const session = accept(); session.on('pty', yes => yes?.()); session.on('shell', yes => { const stream = yes?.(); stream?.on('data', () => {}); stream?.on('close', () => {}); }); }); });
});
await new Promise((resolve, reject) => { sshServer.once('error', reject); sshServer.listen(0, '127.0.0.1', resolve); }); const sshPort = sshServer.address().port;
const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] };
const server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) return void api(req, res); const item = assets[pathname]; if (!item) { res.writeHead(404); res.end('not found'); return; } const [file, type] = item; const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file)); res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); } catch (error) { res.writeHead(500); res.end(String(error)); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = 'http://127.0.0.1:' + server.address().port;
const get = async route => { const response = await fetch(base + '/shelldock/api' + route); assert.equal(response.status, 200); return response.json(); };
const until = async (check, label) => { let last; for (let i = 0; i < 160; i++) { try { last = await check(); if (last) return last; } catch (error) { last = error; } await new Promise(resolve => setTimeout(resolve, 75)); } throw new Error('Timed out: ' + label + '; last=' + last); };
const bytesUnder = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => { const full = path.join(directory, entry.name); return entry.isDirectory() ? bytesUnder(full) : [fs.readFileSync(full)]; });
const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => existsSync(candidate)); if (!executablePath) throw new Error('未找到 Chrome/Chromium');
const browser = await chromium.launch({ executablePath, headless: true }); const errors = [];
try {
  const page = await browser.newPage({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } }); page.on('pageerror', error => errors.push(error.stack || String(error)));
  const boot = async () => { await page.goto(base); await page.evaluate(() => window.__harness.start()); await until(async () => await page.locator('[data-testid=open-shelldock]').count() === 1, 'open button'); await page.locator('[data-testid=open-shelldock]').click(); await page.locator('[data-testid=workspace-grid]').waitFor(); };
  await boot(); let bootData = await get('/bootstrap'); assert.equal(bootData.credentials.available, false, 'harness must genuinely lack a credential service');
  await page.locator('.sd-quick-head button').filter({ hasText: '新建连接' }).click(); let dialog = page.getByRole('dialog', { name: '新建连接' }); await dialog.waitFor();
  await page.locator('#sd-host-name').fill('One-time Lab'); await page.locator('#sd-host-address').fill('127.0.0.1'); await page.locator('#sd-host-port').fill(String(sshPort)); await page.locator('#sd-host-username').fill('alice');
  await dialog.getByRole('tab', { name: /认证/ }).click();
  assert.ok((await dialog.innerText()).includes('DSH 凭据服务当前不可用，不能保存密码或口令；仍可用于本次连接，不会降级为明文或写入 SQLite'));
  const editorRemember = dialog.locator('label').filter({ hasText: '在 DSH 凭据服务中记住' }).locator('input[type=checkbox]'); assert.equal(await editorRemember.isDisabled(), true); assert.equal(await editorRemember.isChecked(), false);
  await dialog.locator('input[type=password]').fill(password); await dialog.getByRole('button', { name: '创建并连接', exact: true }).click(); await dialog.waitFor({ state: 'detached' });
  const saved = await until(async () => { const v = await get('/bootstrap'); return v.hosts.length === 1 && v.hosts[0].credential.configured === null ? v : false; }, 'metadata saved with unknown credential state'); assert.equal(saved.credentials.available, false); assert.equal(saved.hosts[0].credential.authType, null); assert.equal(saved.hosts[0].credential.error, 'CREDENTIAL_SERVICE_UNAVAILABLE'); assert.equal(saved.hosts[0].configured, null);
  const fingerprint = page.getByRole('alertdialog', { name: '首次连接：核对主机指纹' }); await fingerprint.waitFor(); assert.equal(stats.attempts.length, 0); assert.equal(stats.accepted.length, 0); await fingerprint.getByRole('button', { name: '核对无误，信任并连接', exact: true }).click();
  await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted.length === 1, 'one-time password completes real SSH with no credential service');
  assert.ok(credentialServiceLookups > 0, 'catalog probes consulted the unavailable provider without fabricating one'); assert.deepEqual(stats.accepted, ['password']);
  console.log('PASS AUTH-02 unavailable credential service is explicit; remembered disabled, metadata has no credential and a one-time password connects once over real SSH');
  const backup = store.backup(); const filesAndBackup = [...bytesUnder(dataDir), store.readBackup(backup.id).data]; assert.ok(!filesAndBackup.some(buf => buf.includes(Buffer.from(password, 'utf8'))), 'one-time password must not enter SQLite, WAL/SHM or backup'); assert.ok(!JSON.stringify(saved).includes(password));
  await page.locator('.sd-session-connect [role=tab]').dblclick(); await until(async () => (await get('/sessions')).sessions.length === 0 && (await page.locator('.sd-session-connect [role=tab]').count()) === 0, 'one-time session disconnected');
  await boot(); const quickHost = page.locator('.sd-quick [role=option][data-kind=host]').filter({ hasText: 'One-time Lab' }); await until(async () => (await quickHost.count()) === 1, 'reopened ShellDock shows the host'); await quickHost.dblclick();
  const login = page.getByRole('dialog', { name: '输入 SSH 密码' }); await login.waitFor(); assert.ok((await login.innerText()).includes('DSH 凭据服务不可用，本次只用于当前连接，不会保存到任何本地文件')); const loginRemember = login.locator('input[type=checkbox]'); assert.equal(await loginRemember.isDisabled(), true); assert.equal(await loginRemember.isChecked(), false);
  await login.locator('input[type=password]').fill(password); await login.getByRole('button', { name: '登录', exact: true }).click(); await login.waitFor({ state: 'detached' }); await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted.length === 2, 'reload requires and accepts re-entered password');
  const afterReload = await get('/bootstrap'); assert.equal(afterReload.hosts[0].credential.configured, null); assert.equal(afterReload.credentials.available, false); assert.ok(!JSON.stringify(afterReload).includes(password)); assert.ok(!JSON.stringify(await get('/catalog')).includes(password));
  console.log('PASS AUTH-02 after reopening, no automatic login occurs; login dialog requires a fresh one-time password and never claims it was saved');
  assert.deepEqual(errors, []); console.log('BROWSER_STAGE02_CREDENTIALS_OK (isolated host-contract emulation, real Chrome/HTTP/SQLite, no credential service and real local SSH)');
} catch (error) { console.log('PAGE_ERRORS', errors); throw error; } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); await service.dispose(); await new Promise(resolve => { for (const client of stats.clients) { client.end?.(); client.destroy?.(); } sshServer.close(() => resolve()); }); store.close(); await rm(dataDir, { recursive: true, force: true }); }
