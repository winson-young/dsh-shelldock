import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { createCredentialVault } from '../src/host/credentials.js'
import { createApiHandler } from '../src/host/api.js'

function bytesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? bytesUnder(file) : [fs.readFileSync(file)]
  })
}
function foundIn(buffers, secret) {
  const needle = Buffer.from(secret, 'utf8')
  return buffers.some(buf => buf.includes(needle))
}

test('saved password never reaches SQLite, WAL, backups or error responses and is scrubbed from API logs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-secret-surface-'))
  const store = openShellDockStore({ dataDir: dir })
  const secret = 'S3cret-surface-password-!only-in-vault'
  const records = new Map(); let failRead = false
  const credentials = {
    async readRecord(key) { if (failRead) throw new Error('credential backend diagnostic: ' + secret); return records.has(key) ? structuredClone(records.get(key)) : undefined },
    async modifyRecord(key, update) { const next = await update(records.has(key) ? structuredClone(records.get(key)) : undefined); if (next !== undefined) records.set(key, structuredClone(next)) },
    async deleteRecord(key) { records.delete(key) },
  }
  const service = createConnectionService({ store, getCredentials: () => credentials })
  const warnings = []; const server = http.createServer(createApiHandler({ store, connections: service, logger: { warn: message => warnings.push(String(message)) } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const base = 'http://127.0.0.1:' + server.address().port
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const post = async (route, body) => { const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const text = await res.text(); return { status: res.status, text } }
  const get = async route => { const res = await fetch(base + route); return { status: res.status, text: await res.text() } }
  const saved = await post('/shelldock/api/hosts/save', { name: 'Audit', address: '127.0.0.1', port: 22, username: 'alice', authType: 'password', credential: { mode: 'set', value: secret, remember: true } })
  assert.equal(saved.status, 200); assert.ok(!saved.text.includes(secret)); const id = JSON.parse(saved.text).host.id
  assert.equal(records.get('shelldock/host-' + id).payload.secret, secret)
  const second = await post('/shelldock/api/hosts/save', { id, baseRevision: 1, name: 'Audit renamed', address: '127.0.0.1', port: 22, username: 'alice', authType: 'password', credential: { mode: 'keep' } })
  assert.equal(second.status, 200); assert.ok(!second.text.includes(secret)); assert.equal(records.get('shelldock/host-' + id).payload.secret, secret)
  for (const route of ['/shelldock/api/health', '/shelldock/api/bootstrap', '/shelldock/api/catalog', '/shelldock/api/credentials/status', '/shelldock/api/known-hosts']) { const got = await get(route); assert.equal(got.status, 200); assert.ok(!got.text.includes(secret), route + ' must not disclose the credential') }
  const backup = store.backup()
  assert.ok(foundIn([Buffer.from(records.get('shelldock/host-' + id).payload.secret)], secret), 'the control byte scan must recognize the real vault-only value')
  assert.ok(!foundIn(bytesUnder(dir), secret), 'no SQLite/WAL/backup file may contain the saved password')
  assert.ok(!store.readBackup(backup.id).data.includes(Buffer.from(secret)), 'archived backup payload must also exclude the password')
  assert.ok(!JSON.stringify(store.listBackups()).includes(secret))
  failRead = true
  const failed = await post('/shelldock/api/hosts/connect', { id })
  assert.equal(failed.status, 503); assert.equal(JSON.parse(failed.text).error.code, 'CREDENTIAL_SERVICE_UNAVAILABLE'); assert.ok(!failed.text.includes(secret))
  assert.ok(warnings.length > 0, 'the 503 should be recorded'); assert.ok(warnings.every(line => !line.includes(secret)), 'API warning logs must not include the saved password or raw backend diagnostic')
  assert.ok(!foundIn(bytesUnder(dir), secret), 'even after a vault failure no local file should gain the password')
})
