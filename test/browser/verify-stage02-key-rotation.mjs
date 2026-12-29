import assert from 'node:assert/strict'
import http from 'node:http'
import fs, { existsSync } from 'node:fs'
import { readFile, mkdtemp, rm, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import ssh2 from 'ssh2'
import { createApiHandler } from '../../src/host/api.js'
import { createConnectionService } from '../../src/host/connections.js'
import { openShellDockStore } from '../../src/host/storage.js'
const here = path.dirname(fileURLToPath(import.meta.url)); const project = path.resolve(here, '..', '..');
const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-browser-key-rotation-'));
const keyDir = await mkdtemp(path.join(tmpdir(), 'shelldock-key-rotation-files-'));
const store = openShellDockStore({ dataDir }); const records = new Map();
const vault = { async readRecord(k) { return records.has(k) ? structuredClone(records.get(k)) : undefined }, async modifyRecord(k, update) { const next = await update(records.has(k) ? structuredClone(records.get(k)) : undefined); if (next !== undefined) records.set(k, structuredClone(next)) }, async deleteRecord(k) { records.delete(k) } };
const service = createConnectionService({ store, getCredentials: () => vault, readyTimeout: 4000 }); const api = createApiHandler({ store, connections: service });
const { Server, utils } = ssh2;
const keyA = utils.generateKeyPairSync('ed25519'); const keyB = utils.generateKeyPairSync('ed25519');
const keyPath = path.join(keyDir, 'id_active_ed25519'); await writeFile(keyPath, keyA.private, { mode: 0o600 });
const authorized = utils.parseKey(keyA.public); const replacement = utils.parseKey(keyB.public); assert.ok(authorized?.getPublicSSH && replacement?.getPublicSSH, 'two distinct OpenSSH keys generated');
const hostPrivateKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private;
const stats = { clients: [], attempts: [], accepted: 0 };
const sshServer = new Server({ hostKeys: [hostPrivateKey] }, client => {
  stats.clients.push(client); client.on('error', () => {});
  client.on('authentication', ctx => {
    stats.attempts.push({ method: ctx.method, username: ctx.username, ...(ctx.method === 'publickey' ? { offeredKey: ctx.key.data.toString('hex') } : {}) });
    const verified = ctx.method === 'publickey' && ctx.username === 'alice' && ctx.key.algo === authorized.type && ctx.key.data.equals(authorized.getPublicSSH()) && (ctx.signature === undefined || authorized.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true);
    if (verified) { if (ctx.signature !== undefined) stats.accepted++; return ctx.accept(); }
    ctx.reject(['publickey']);
  });
  client.on('ready', () => { client.on('session', accept => { const session = accept(); session.on('pty', yes => yes?.()); session.on('shell', yes => { const stream = yes?.(); stream?.on('data', () => {}); stream?.on('close', () => {}); }); session.on('exec', yes => { const stream = yes?.(); stream?.on('close', () => {}); }); }); });
});
await new Promise((resolve, reject) => { sshServer.once('error', reject); sshServer.listen(0, '127.0.0.1', resolve); }); const sshPort = sshServer.address().port;
const sshHost = await service.saveHost({ name: 'Rotating Key', address: '127.0.0.1', port: sshPort, username: 'alice', authType: 'privateKey', privateKeyPath: keyPath, credential: { mode: 'none' } });
const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] };
const server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) return void api(req, res); const item = assets[pathname]; if (!item) { res.writeHead(404); res.end('not found'); return; } const [file, type] = item; const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file)); res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); } catch (error) { res.writeHead(500); res.end(String(error)); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = 'http://127.0.0.1:' + server.address().port;
const get = async route => { const response = await fetch(base + '/shelldock/api' + route); assert.equal(response.status, 200); return response.json(); };
const until = async (check, label) => { let last; for (let i = 0; i < 120; i++) { try { last = await check(); if (last) return last; } catch (error) { last = error; } await new Promise(resolve => setTimeout(resolve, 75)); } throw new Error('Timed out: ' + label + '; last=' + last); };
const bytesUnder = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => { const full = path.join(directory, entry.name); return entry.isDirectory() ? bytesUnder(full) : [fs.readFileSync(full)]; });
const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => existsSync(candidate)); if (!executablePath) throw new Error('未找到 Chrome/Chromium');
const browser = await chromium.launch({ executablePath, headless: true }); const errors = [];
try {
  const page = await browser.newPage({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } }); page.on('pageerror', error => errors.push(error.stack || String(error)));
  const boot = async () => { await page.goto(base); await page.evaluate(() => window.__harness.start()); await until(async () => await page.locator('[data-testid=open-shelldock]').count() === 1, 'open button'); await page.locator('[data-testid=open-shelldock]').click(); await page.locator('[data-testid=workspace-grid]').waitFor(); };
  const quickHost = name => page.locator('.sd-quick [role=option][data-kind=host]').filter({ hasText: name });
  const alert = page.getByRole('alert'); const tabs = page.locator('.qh-tabs [role=tab]');
  const loginDialogs = page.getByRole('dialog', { name: /输入私钥口令|输入 SSH 密码/ });
  const expectFailure = async (text, label, count) => {
    await until(async () => { await alert.waitFor({ state: 'visible', timeout: 500 }); return (await alert.innerText()).includes(text); }, label);
    assert.equal((await get('/sessions')).sessions.length, 0, label + ': no session');
    assert.equal(await tabs.count(), count, label + ': one retained tab per attempt');
    assert.deepEqual(await tabs.evaluateAll(rows => rows.map(row => row.getAttribute('aria-label').split(' · ').at(-1))), Array(count).fill('连接失败'));
    assert.equal(await tabs.last().getAttribute('aria-selected'), 'true');
    assert.ok((await tabs.last().getAttribute('title')).includes(text));
    assert.equal(await loginDialogs.count(), 0, label + ': no misleading retry prompt');
    assert.equal(await page.getByRole('alertdialog').count(), 0, label + ': no trust dialog');
    assert.equal(records.size, 0, label + ': no credential saved or substituted');
  };
  await boot(); await until(async () => await quickHost('Rotating Key').count() === 1, 'rotating-key host visible');
  await quickHost('Rotating Key').dblclick(); const fingerprint = page.getByRole('alertdialog', { name: '首次连接：核对主机指纹' }); await fingerprint.waitFor(); assert.equal(stats.attempts.length, 0); await fingerprint.getByRole('button', { name: '核对无误，信任并连接', exact: true }).click();
  await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted === 1, 'original key signs in after explicit trust'); assert.ok((await tabs.getAttribute('aria-label')).endsWith(' · 已连接')); assert.equal(stats.attempts.some(item => ['password', 'keyboard-interactive'].includes(item.method)), false); assert.equal((await get('/known-hosts')).knownHosts.length, 1);
  console.log('PASS AUTH-03 baseline: the authorized OpenSSH private key connects through real SSH after TOFU, with no password fallback');
  await page.locator('.qh-tabs .sd-tab-close').click(); await until(async () => (await get('/sessions')).sessions.length === 0 && await tabs.count() === 0, 'baseline session disconnected');
  const beforeMissing = { attempts: stats.attempts.length, revision: (await get('/catalog')).hosts[0].revision }; await unlink(keyPath);
  await quickHost('Rotating Key').dblclick(); await expectFailure('找不到私钥文件', 'deleted private key rejects explicitly', 1); assert.equal(stats.attempts.length, beforeMissing.attempts, 'missing key is rejected locally before any server attempt'); assert.doesNotMatch(await alert.innerText(), /请重新输入|口令不正确|认证失败/); assert.equal((await get('/catalog')).hosts[0].revision, beforeMissing.revision);
  console.log('PASS AUTH-03 deleted private key: explicit missing-file error, zero server attempts, no passphrase prompt or fallback identity');
  await writeFile(keyPath, keyB.private, { mode: 0o600 }); const beforeWrongKey = stats.attempts.length;
  await quickHost('Rotating Key').dblclick(); await expectFailure('服务器拒绝了此私钥', 'replacement unauthorized key rejected explicitly', 2); assert.match(await alert.innerText(), /公钥已获服务器授权.*更换私钥文件/); assert.doesNotMatch(await alert.innerText(), /请重新输入|口令不正确|认证失败/); const wrongKeyAttempts = stats.attempts.slice(beforeWrongKey); const offered = wrongKeyAttempts.filter(item => item.method === 'publickey'); assert.ok(offered.length >= 1 && offered.every(item => item.username === 'alice' && item.offeredKey === replacement.getPublicSSH().toString('hex')), 'only the selected replacement public key is offered to the SSH server'); assert.ok(wrongKeyAttempts.every(item => !['password', 'keyboard-interactive'].includes(item.method)), 'a rejected private key must not trigger a password fallback'); assert.equal(stats.accepted, 1); assert.ok(bytesUnder(dataDir).every(bytes => !bytes.includes(Buffer.from(keyB.private.trim(), 'utf8'))));
  console.log('PASS AUTH-03 replaced private key: the server rejection is explicit, the client never asks for a useless passphrase retry and never falls back to a password or another key');
  const beforeInvalid = stats.attempts.length; await writeFile(keyPath, 'this is not a private key file', { mode: 0o600 });
  await quickHost('Rotating Key').dblclick(); await expectFailure('私钥无法解析', 'malformed replacement key rejected locally', 3); assert.equal(stats.attempts.length, beforeInvalid); assert.equal((await get('/catalog')).hosts.find(host => host.id === sshHost.id).privateKeyPath, keyPath);
  console.log('PASS AUTH-03 malformed private key: local parse failure is distinct and explicit, with no connection attempt or silent fallback');
  await writeFile(keyPath, keyA.private, { mode: 0o600 }); await quickHost('Rotating Key').dblclick(); await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted === 2, 'restored authorized key reconnects'); await until(async () => await alert.count() === 0, 'successful connection supersedes the earlier error toast'); assert.equal(await loginDialogs.count(), 0); assert.equal(await page.getByRole('alertdialog').count(), 0); assert.equal(records.size, 0); assert.equal((await get('/sessions')).sessions.length, 1); assert.deepEqual(await tabs.evaluateAll(rows => rows.map(row => row.getAttribute('aria-label').split(' · ').at(-1))), ['连接失败', '连接失败', '连接失败', '已连接']);
  console.log('PASS AUTH-03 restoring the authorized file permits a fresh real SSH session without cached secrets or a trust-again prompt');
  assert.deepEqual(errors, []); console.log('BROWSER_STAGE02_KEY_ROTATION_OK (real Chrome, SQLite, HTTP, local ssh2 server, explicit host-contract emulation)');
} finally { await browser.close(); api.dispose?.(); const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections?.(); await closing; await service.dispose(); for (const client of stats.clients) { client.end?.(); client.destroy?.(); } sshServer.close(); sshServer.closeAllConnections?.(); await new Promise(resolve => setImmediate(resolve)); store.close(); await rm(dataDir, { recursive: true, force: true }); await rm(keyDir, { recursive: true, force: true }); }
