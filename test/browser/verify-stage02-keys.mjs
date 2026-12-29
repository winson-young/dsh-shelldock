import assert from 'node:assert/strict'
import http from 'node:http'
import fs, { existsSync } from 'node:fs'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import ssh2 from 'ssh2'
import { createApiHandler } from '../../src/host/api.js'
import { createConnectionService } from '../../src/host/connections.js'
import { openShellDockStore } from '../../src/host/storage.js'
const here = path.dirname(fileURLToPath(import.meta.url)); const project = path.resolve(here, '..', '..');
const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-browser-keys-'));
const keyDir = await mkdtemp(path.join(tmpdir(), 'shelldock-key-files-'));
const store = openShellDockStore({ dataDir }); const records = new Map();
const vault = { async readRecord(k) { return records.has(k) ? structuredClone(records.get(k)) : undefined }, async modifyRecord(k, update) { const next = await update(records.has(k) ? structuredClone(records.get(k)) : undefined); if (next !== undefined) records.set(k, structuredClone(next)) }, async deleteRecord(k) { records.delete(k) } };
const service = createConnectionService({ store, getCredentials: () => vault, readyTimeout: 4000 }); const api = createApiHandler({ store, connections: service });
const { Server, utils } = ssh2;
const plain = utils.generateKeyPairSync('ed25519'); const encrypted = utils.generateKeyPairSync('ed25519', { cipher: 'aes256-cbc', passphrase: 'correct-key-pass-9!' });
const plainFile = path.join(keyDir, 'id_plain_ed25519'); const encryptedFile = path.join(keyDir, 'id_encrypted_ed25519');
await writeFile(plainFile, plain.private, { mode: 0o600 }); await writeFile(encryptedFile, encrypted.private, { mode: 0o600 });
const publicKeys = [utils.parseKey(plain.public), utils.parseKey(encrypted.public)]; for (const key of publicKeys) assert.ok(key && typeof key.getPublicSSH === 'function', 'generated OpenSSH public key must parse');
const privateKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private;
const stats = { connections: 0, attempts: [], accepted: [], clients: [] };
const sshServer = new Server({ hostKeys: [privateKey] }, client => {
  stats.connections++; stats.clients.push(client); client.on('error', () => {});
  client.on('authentication', ctx => {
    stats.attempts.push({ method: ctx.method, username: ctx.username });
    const verified = ctx.method === 'publickey' && publicKeys.find(pub => ctx.key.algo === pub.type && ctx.key.data.equals(pub.getPublicSSH()) && (ctx.signature === undefined || pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true));
    if (ctx.method === 'publickey' && ctx.username === 'alice' && verified) { if (ctx.signature !== undefined) stats.accepted.push('publickey'); return ctx.accept(); }
    ctx.reject(['publickey']);
  });
  client.on('ready', () => { client.on('session', accept => { const session = accept(); session.on('pty', yes => yes?.()); session.on('shell', yes => { const stream = yes?.(); stream?.on('data', () => {}); stream?.on('close', () => {}); }); session.on('exec', yes => { const stream = yes?.(); stream?.on('close', () => {}); }); }); });
});
await new Promise((resolve, reject) => { sshServer.once('error', reject); sshServer.listen(0, '127.0.0.1', resolve); }); const sshPort = sshServer.address().port;
const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'], '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'] };
const server = http.createServer(async (req, res) => { try { const pathname = new URL(req.url, 'http://localhost').pathname; if (pathname.startsWith('/shelldock/api/')) return void api(req, res); const item = assets[pathname]; if (!item) { res.writeHead(404); res.end('not found'); return; } const [file, type] = item; const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file)); res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); } catch (error) { res.writeHead(500); res.end(String(error)); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = 'http://127.0.0.1:' + server.address().port;
const get = async route => { const response = await fetch(base + '/shelldock/api' + route); assert.equal(response.status, 200); return response.json(); };
const until = async (check, label) => { let last; for (let i = 0; i < 120; i++) { try { last = await check(); if (last) return last; } catch (error) { last = error; } await new Promise(resolve => setTimeout(resolve, 75)); } throw new Error('Timed out: ' + label + '; last=' + last); };
const bytesUnder = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => { const full = path.join(directory, entry.name); return entry.isDirectory() ? bytesUnder(full) : [fs.readFileSync(full)]; });
const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => existsSync(candidate)); if (!executablePath) throw new Error('未找到 Chrome/Chromium');
const browser = await chromium.launch({ executablePath, headless: true }); const errors = []; const nativeDialogs = [];
try {
  const page = await browser.newPage({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } }); page.on('pageerror', error => errors.push(error.stack || String(error))); page.on('dialog', async dialog => { nativeDialogs.push({ type: dialog.type(), message: dialog.message() }); await dialog.dismiss(); });
  const boot = async () => { await page.goto(base); await page.evaluate(() => window.__harness.start()); await until(async () => await page.locator('[data-testid=open-shelldock]').count() === 1, 'open button'); await page.locator('[data-testid=open-shelldock]').click(); await page.locator('[data-testid=workspace-grid]').waitFor(); };
  await boot();
  await page.locator('.sd-quick-head button').filter({ hasText: '新建连接' }).click();
  let dialog = page.getByRole('dialog', { name: '新建连接' }); await dialog.waitFor();
  await page.locator('#sd-host-name').fill('Keyboard Draft'); await page.locator('#sd-host-address').fill('draft.invalid'); await page.locator('#sd-host-port').fill('2222'); await page.locator('#sd-host-username').fill('alice');
  const note = page.locator('#sd-host-note'); await note.focus(); await page.keyboard.insertText('第一行备注'); await page.keyboard.press('Enter'); await page.keyboard.insertText('第二行备注');
  assert.equal(await note.inputValue(), '第一行备注\n第二行备注'); assert.equal(await dialog.count(), 1); assert.equal((await get('/catalog')).hosts.length, 0, 'Enter in the note must insert a newline instead of submitting');
  await page.keyboard.press('Escape'); await new Promise(resolve => setTimeout(resolve, 120)); assert.equal(await dialog.count(), 1, 'Escape inside multiline notes must stay in text editing'); assert.equal(await note.inputValue(), '第一行备注\n第二行备注'); assert.equal((await get('/catalog')).hosts.length, 0); assert.deepEqual(nativeDialogs, []);
  await page.locator('.sd-quick-head button').filter({ hasText: '新建连接' }).evaluate(element => element.click()); await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(await page.getByRole('dialog', { name: '新建连接' }).count(), 1, 'reopening must not create a second editor over the draft'); assert.equal(await page.locator('#sd-host-name').inputValue(), 'Keyboard Draft'); assert.equal(await note.inputValue(), '第一行备注\n第二行备注');
  await page.locator('#sd-host-name').focus(); await page.keyboard.press('Enter'); await dialog.waitFor({ state: 'detached' });
  let saved = await until(async () => { const catalog = await get('/catalog'); return catalog.hosts.length === 1 && catalog.hosts[0].name === 'Keyboard Draft' ? catalog : false; }, 'Enter saves the host'); assert.equal(saved.hosts[0].note, '第一行备注\n第二行备注'); assert.equal(saved.hosts[0].port, 2222); assert.equal(saved.hosts[0].credential.configured, false); assert.deepEqual(nativeDialogs, []);
  console.log('PASS AUTH-01 Enter submits the single editor, Enter inserts newlines and Escape stays in multiline notes, retained draft survives repeated open requests');

  await service.saveHost({ name: 'Key Plain', address: '127.0.0.1', port: sshPort, username: 'alice', authType: 'privateKey', privateKeyPath: plainFile, credential: { mode: 'none' } });
  const encHost = await service.saveHost({ name: 'Key Encrypted', address: '127.0.0.1', port: sshPort, username: 'alice', authType: 'privateKey', privateKeyPath: encryptedFile, credential: { mode: 'none' } });
  const ephemeralHost = await service.saveHost({ name: 'Key Ephemeral', address: '127.0.0.1', port: sshPort, username: 'alice', authType: 'privateKey', privateKeyPath: encryptedFile, credential: { mode: 'none' } });
  await boot(); await until(async () => (await page.locator('.sd-quick [role=option][data-kind=host]').count()) === 4, 'seeded private-key hosts visible');
  const quickHost = name => page.locator('.sd-quick [role=option][data-kind=host]').filter({ hasText: name });
  const tabStates = () => page.locator('.sd-session-connect [role=tab]').evaluateAll(tabs => tabs.map(tab => tab.querySelector('.sd-state-label').innerText));
  await quickHost('Key Plain').dblclick();
  const fingerprint = page.getByRole('alertdialog', { name: '首次连接：核对主机指纹' }); await fingerprint.waitFor(); assert.ok((await fingerprint.innerText()).includes('SHA256:')); assert.equal(stats.attempts.length, 0); await fingerprint.getByRole('button', { name: '核对无误，信任并连接', exact: true }).click();
  await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted.length === 1, 'unencrypted OpenSSH key connects after explicit trust');
  assert.equal(await page.getByRole('dialog', { name: /输入私钥口令|输入 SSH 密码/ }).count(), 0, 'an unencrypted key must not ask for a passphrase'); assert.ok((await page.locator('.sd-session-connect [role=tab]').innerText()).includes('已连接')); assert.equal(records.size, 0); assert.ok((await get('/bootstrap')).hosts.some(h => h.name === 'Key Plain' && h.credential.configured === false)); assert.ok(stats.accepted.every(method => method === 'publickey'));
  console.log('PASS AUTH-03 trusted host accepts a real unencrypted ed25519 private-key login without prompting for a password or writing a vault credential');
  await page.locator('.sd-session-connect [role=tab]').dblclick(); await until(async () => (await get('/sessions')).sessions.length === 0 && (await page.locator('.sd-session-connect [role=tab]').count()) === 0, 'plain-key session disconnected');

  await quickHost('Key Encrypted').dblclick();
  dialog = page.getByRole('dialog', { name: '输入私钥口令' }); await dialog.waitFor(); const secretInput = dialog.locator('input[type=password]'); assert.ok(await dialog.locator('input[type=checkbox]').isChecked()); assert.equal(records.size, 0); const afterPrompt = JSON.parse(await (await fetch(base + '/shelldock/api/bootstrap')).text()); assert.ok(!JSON.stringify(afterPrompt).includes('correct-key-pass-9!'));
  await secretInput.fill('wrong-passphrase-probe'); await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await until(async () => { const noticeText = await dialog.innerText(); return noticeText.includes('私钥口令不正确') && await secretInput.inputValue() === ''; }, 'wrong passphrase stays retryable');
  assert.match(await dialog.innerText(), /私钥口令不正确.*请重新输入后重试；不会改用其他身份/s); assert.equal(await secretInput.inputValue(), ''); assert.equal(records.size, 0); assert.equal(stats.accepted.length, 1); assert.equal((await get('/sessions')).sessions.length, 0); assert.deepEqual(await tabStates(), ['连接失败']); assert.ok(await dialog.locator('input[type=checkbox]').isChecked());
  await secretInput.fill('correct-key-pass-9!'); await dialog.getByRole('button', { name: '登录', exact: true }).click(); await dialog.waitFor({ state: 'detached' });
  await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted.length === 2 && records.size === 1, 'encrypted OpenSSH key authenticates and remembers passphrase');
  assert.ok((await page.locator('.sd-session-connect [role=tab]').innerText()).includes('已连接')); assert.deepEqual(stats.accepted, ['publickey', 'publickey']); assert.ok(stats.attempts.every(attempt => !['password', 'keyboard-interactive'].includes(attempt.method)), 'public-key-only server must never receive a password fallback'); assert.ok(stats.attempts.filter(attempt => attempt.method === 'publickey').every(attempt => attempt.username === 'alice'));
  assert.deepEqual(records.get('shelldock/host-' + encHost.id), { kind: 'grant', payload: { owner: 'shelldock', authType: 'privateKeyPassphrase', secret: 'correct-key-pass-9!' } }); const afterSuccess = JSON.parse(await (await fetch(base + '/shelldock/api/bootstrap')).text()); assert.ok(!JSON.stringify(afterSuccess).includes('correct-key-pass-9!')); assert.equal(afterSuccess.hosts.find(h => h.id === encHost.id).credential.configured, true); assert.equal(afterSuccess.hosts.find(h => h.id === encHost.id).credential.authType, 'privateKeyPassphrase');
  console.log('PASS AUTH-03 encrypted ed25519 key rejects a wrong passphrase without fallback, accepts the correct retry, records only the passphrase in the vault with no response disclosure');
  const backup = store.backup(); const localBlobs = [...bytesUnder(dataDir), store.readBackup(backup.id).data]; for (const secretText of ['correct-key-pass-9!', 'wrong-passphrase-probe', plain.private, encrypted.private]) { assert.ok(!localBlobs.some(buf => buf.includes(Buffer.from(secretText, 'utf8'))), 'private-key material/passphrase must not enter SQLite or its backup'); }
  await page.locator('.sd-session-connect [role=tab]').dblclick(); await until(async () => (await get('/sessions')).sessions.length === 0 && (await page.locator('.sd-session-connect [role=tab]').count()) === 0, 'encrypted-key session disconnected');
  await boot(); await until(async () => (await quickHost('Key Encrypted').count()) === 1, 'reloaded host visible'); await quickHost('Key Encrypted').dblclick();
  await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted.length === 3, 'reload reconnects with vaulted private-key passphrase'); assert.equal(await page.getByRole('dialog', { name: /输入私钥口令|输入 SSH 密码/ }).count(), 0); assert.equal(await page.getByRole('alertdialog').count(), 0); assert.ok((await page.locator('.sd-session-connect [role=tab]').innerText()).includes('已连接')); assert.equal(records.size, 1); assert.equal(records.get('shelldock/host-' + encHost.id).payload.secret, 'correct-key-pass-9!'); assert.deepEqual(stats.accepted, ['publickey', 'publickey', 'publickey']);
  console.log('PASS AUTH-03 reload reuses the remembered passphrase to unlock the encrypted key and reconnect without displaying it or prompting again');
  await page.locator('.sd-session-connect [role=tab]').dblclick(); await until(async () => (await get('/sessions')).sessions.length === 0 && (await page.locator('.sd-session-connect [role=tab]').count()) === 0, 'remembered-key session disconnected for one-time passphrase check');
  await quickHost('Key Ephemeral').dblclick(); dialog = page.getByRole('dialog', { name: '输入私钥口令' }); await dialog.waitFor(); const oneTime = dialog.locator('input[type=password]'); const rememberBox = dialog.locator('input[type=checkbox]'); assert.equal(await rememberBox.isChecked(), true, 'the default is remembered until explicitly unchecked'); await rememberBox.uncheck(); await oneTime.fill('correct-key-pass-9!'); await dialog.getByRole('button', { name: '登录', exact: true }).click(); await dialog.waitFor({ state: 'detached' });
  await until(async () => (await get('/sessions')).sessions.length === 1 && stats.accepted.length === 4, 'encrypted key succeeds with an explicitly non-persistent passphrase'); assert.equal(records.size, 1, 'only the earlier remembered host owns a vault record'); assert.equal(records.has('shelldock/host-' + ephemeralHost.id), false); assert.equal((await get('/bootstrap')).hosts.find(h => h.id === ephemeralHost.id).credential.configured, false); await page.locator('.sd-session-connect [role=tab]').dblclick(); await until(async () => (await get('/sessions')).sessions.length === 0 && (await page.locator('.sd-session-connect [role=tab]').count()) === 0, 'one-time-key session disconnected');
  await boot(); await until(async () => (await quickHost('Key Ephemeral').count()) === 1, 'ephemeral-key host visible after reload'); await quickHost('Key Ephemeral').dblclick(); dialog = page.getByRole('dialog', { name: '输入私钥口令' }); await dialog.waitFor(); assert.equal(stats.accepted.length, 4, 'reload must prompt instead of silently authenticating with an unremembered passphrase'); assert.equal(records.size, 1); await dialog.getByRole('button', { name: '取消登录', exact: true }).click(); await dialog.waitFor({ state: 'detached' }); assert.equal((await get('/sessions')).sessions.length, 0); assert.deepEqual(await tabStates(), ['连接失败']);
  console.log('PASS AUTH-03 encrypted-key passphrase with remember unchecked authenticates once without a vault record; reload prompts again and cancelling leaves no session and only the retained failed tab');
  assert.deepEqual(errors, []); console.log('BROWSER_STAGE02_KEYS_OK (isolated host-contract emulation, real ShellDock HTTP/SQLite/vault adapter and real local ssh2 public-key server)');
} catch (error) { console.log('PAGE_ERRORS', errors); console.log('NATIVE_DIALOGS', nativeDialogs); throw error; } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); await service.dispose(); await new Promise(resolve => { for (const client of stats.clients) { client.end?.(); client.destroy?.(); } sshServer.close(() => resolve()); }); store.close(); await rm(dataDir, { recursive: true, force: true }); await rm(keyDir, { recursive: true, force: true }); }
