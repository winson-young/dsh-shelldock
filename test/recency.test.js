import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ssh2 from 'ssh2'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
const { Server, utils } = ssh2
test('recent connections retain only the 30 newest successful timestamps and can restart after clear', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-recent-')); const store = openShellDockStore({ dataDir }); let tick = Date.parse('2026-01-01T00:00:00.000Z'); const clock = () => new Date(tick += 1000)
  const hostKey = utils.generateKeyPairSync('rsa', { bits: 2048 }).private; const password = 'recency-only-secret'; const clients = []; const connectedUsers = []
  const server = new Server({ hostKeys: [hostKey] }, client => { clients.push(client); client.on('error', () => {}); client.on('authentication', ctx => { if (ctx.method === 'password' && ctx.username === 'alice' && ctx.password === password) return ctx.accept(); ctx.reject(['password']); }); client.on('ready', () => connectedUsers.push('alice')); })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); const port = server.address().port
  const service = createConnectionService({ store, getCredentials: () => null, clock, readyTimeout: 4000 })
  t.after(async () => { await service.dispose(); for (const client of clients) { client.end?.(); client.destroy?.() } await new Promise(resolve => server.close(resolve)); store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); })
  const hosts = []; for (let i = 0; i < 31; i++) hosts.push(await service.saveHost({ name: 'Host ' + String(i + 1).padStart(2, '0'), address: '127.0.0.1', port, username: 'alice', note: '', folderId: null, authType: 'password', credential: { mode: 'none' } }))
  let challenge; try { await service.connect({ id: hosts[0].id, password }) } catch (error) { challenge = error }
  assert.equal(challenge.code, 'HOST_KEY_UNKNOWN'); await service.trustHostKey({ challengeId: challenge.details.challengeId })
  await assert.rejects(service.connect({ id: hosts[0].id, password: 'wrong-password' }), error => error.code === 'SSH_AUTH_FAILED' && error.status === 422 && error.details?.retryable === true); assert.equal((await service.bootstrap()).hosts.find(host => host.id === hosts[0].id).lastConnectAt, null); assert.equal(service.getSessions().length, 0)
  for (const host of hosts.slice(1)) { const opened = await service.connect({ id: host.id, password }); assert.match(opened.sessionId, /^[a-f0-9-]{36}$/); assert.ok(opened.connectedAt) }
  assert.equal(connectedUsers.length, 30); const listed = (await service.bootstrap()).hosts; const active = listed.filter(host => host.lastConnectAt !== null); assert.equal(active.length, 30); assert.equal(listed.find(host => host.id === hosts[0].id).lastConnectAt, null); for (const host of listed.slice(1)) assert.ok(host.lastConnectAt); const distinct = new Set(active.map(host => host.lastConnectAt)); assert.equal(distinct.size, 30, 'each accepted login gets its own persisted time'); assert.ok(!JSON.stringify(listed).includes(password))
  const cleared = await service.clearRecent(); assert.equal(cleared.cleared, 30); assert.ok((await service.bootstrap()).hosts.every(host => host.lastConnectAt === null))
  const reopened = await service.connect({ id: hosts[0].id, password }); assert.ok(reopened.connectedAt); const after = (await service.bootstrap()).hosts; assert.ok(after[0].lastConnectAt); assert.ok(after.slice(1).every(host => host.lastConnectAt === null)); assert.equal(service.getSessions().length, 31)
})
