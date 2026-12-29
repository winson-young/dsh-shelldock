import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import React from 'react'
import ReactDOMServer from 'react-dom/server'
import { openShellDockStore, SCHEMA_VERSION } from '../src/host/storage.js'
import { handleStorageApi } from '../src/host/api-storage.js'
import { StoragePanel } from '../src/client/storage-view.js'

const PREFIX = '/shelldock/api'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = path.join(HERE, '..', 'src', 'client')
const JSON_TYPE = 'application/json'

function miniHttpError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

function assertNoLeak(payload, dir) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const needles = [dir, dir.replace(/\\/g, '\\\\'), dir.replace(/\\/g, '/'), 'shelldock.sqlite']
  for (const needle of needles) {
    assert.equal(text.includes(needle), false, 'response must not leak ' + needle)
  }
}

function hasHeader(headers, name) {
  return Object.keys(headers || {}).some(key => key.toLowerCase() === name.toLowerCase())
}

// Mirrors the contract of the helpers that src/host/api.js passes to handleRemoteApi.
async function harness(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-storage-admin-'))
  const real = openShellDockStore({ dataDir: dir, ...(options.storeOptions || {}) })
  const state = { store: options.wrapStore ? options.wrapStore(real, dir) : real }
  const ctxOptions = { ...(options.ctx || {}) }
  const responseHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  const send = (res, status, payload) => { res.writeHead(status, responseHeaders); res.end(JSON.stringify(payload)) }
  const readJson = async (req, maxBytes) => {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'application/json') { req.resume(); throw miniHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json') }
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > maxBytes) throw miniHttpError(413, 'PAYLOAD_TOO_LARGE', 'request body exceeds limit')
      chunks.push(chunk)
    }
    let parsed
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw miniHttpError(400, 'INVALID_JSON', 'invalid JSON body') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw miniHttpError(400, 'INVALID_JSON', 'JSON object required')
    return parsed
  }
  const logger = { warnings: [], warn(message) { this.warnings.push(String(message)) } }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://shelldock.test')
    const route = url.pathname.slice(PREFIX.length)
    try {
      const handled = await handleStorageApi({ req, res, route, url, method: req.method, send, readJson, logger, ...ctxOptions, store: state.store })
      if (!handled) send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'not handled' } })
    } catch (error) {
      const status = Number.isInteger(error && error.status) ? error.status : 500
      const payload = { ok: false, error: { code: (error && error.code) || 'INTERNAL_ERROR', message: String((error && error.message) || error) } }
      if (error && error.details !== undefined) payload.error.details = error.details
      if (!res.headersSent) send(res, status, payload)
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + PREFIX
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    for (const candidate of [real, state.store]) {
      try { if (candidate && candidate.closed !== true && typeof candidate.close === 'function') candidate.close() } catch { /* ignore cleanup errors */ }
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const request = async (route, init = {}) => {
    const headers = { ...(init.headers || {}) }
    let body
    const method = init.method || ((init.body !== undefined || init.raw !== undefined) ? 'POST' : 'GET')
    if (init.raw !== undefined) {
      body = String(init.raw)
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = JSON_TYPE
    } else if (init.body !== undefined) {
      body = JSON.stringify(init.body)
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = JSON_TYPE
    }
    const response = await fetch(base + route, { method, headers, ...(body !== undefined ? { body } : {}) })
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* non-JSON response */ }
    return { status: response.status, body: json, text }
  }
  const get = route => request(route, { method: 'GET' })
  const post = (route, body, init = {}) => request(route, { ...init, method: 'POST', body })
  const direct = async (route, method = 'GET') => {
    const out = { called: false, status: null, payload: null }
    try {
      const handled = await handleStorageApi({ req: {}, res: {}, route, method, send: (res, status, payload) => { out.called = true; out.status = status; out.payload = payload }, readJson: async () => ({}), logger, ...ctxOptions, store: state.store })
      return { handled: handled === true, error: null, ...out }
    } catch (error) { return { handled: false, error, ...out } }
  }
  return { dir, real, state, ctxOptions, logger, base, request, get, post, direct, get store() { return state.store } }
}

test('GET /storage/status reports safe usage, quotas, capabilities and backup summaries', async t => {
  const h = await harness(t)
  const before = await h.get('/storage/status')
  assert.equal(before.status, 200)
  assert.equal(before.body.ok, true)
  const status = before.body.status
  assert.deepEqual(status.quota, { maxBytes: null, pruneBackups: true })
  assert.equal(status.closed, false)
  assert.equal(status.schemaVersion, SCHEMA_VERSION)
  assert.deepEqual(status.capabilities, {
    quota: true, backups: true, verify: true, restore: true,
    enforceQuota: true, auditExport: true, syncEncrypt: true,
  })
  assert.deepEqual(status.integrity, { checkable: true, backupFiles: true })
  assert.equal(status.restore.supported, true)
  assert.equal(status.sync.format, 'shelldock-sync')
  assert.equal(status.sync.version, 1)
  assert.equal(status.sync.algorithm, 'aes-256-gcm')
  assert.equal(status.sync.keyBytes, 32)
  assert.equal(status.sync.encryptable, true)
  assert.ok(status.usage && typeof status.usage.accountedBytes === 'number')
  for (const key of ['dir', 'dataDir', 'dbPath', 'file', 'archiveDir']) assert.equal(Object.hasOwn(status, key), false, 'must not expose ' + key)
  assertNoLeak(before.body, h.dir)
  const created = await h.post('/storage/backup', {})
  assert.equal(created.status, 201)
  assert.equal(created.body.ok, true)
  assert.equal(created.body.backup.verified, true)
  assert.equal(created.body.backup.schemaVersion, SCHEMA_VERSION)
  assert.equal(Object.hasOwn(created.body.backup, 'file'), false)
  assertNoLeak(created.body, h.dir)
  const after = await h.get('/storage/status')
  assert.equal(after.status, 200)
  assert.equal(after.body.status.backups.length, 1)
  assert.equal(after.body.status.backups[0].verified, true)
  assert.equal(Object.hasOwn(after.body.status.backups[0], 'file'), false)
  assertNoLeak(after.body, h.dir)
})

test('POST /storage/quota validates input and persists each field independently', async t => {
  const h = await harness(t)
  const invalid = [{}, { maxBytes: -1 }, { maxBytes: 1.5 }, { maxBytes: '10' }, { maxBytes: Number.MAX_SAFE_INTEGER + 1 }, { pruneBackups: 'yes' }, { pruneBackups: 1 }, { maxBytes: 4096, pruneBackups: null }]
  for (const body of invalid) {
    const r = await h.post('/storage/quota', body)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.equal(r.body.ok, false)
    assert.equal(r.body.error.code, 'INVALID_QUOTA')
  }
  assert.deepEqual(h.store.getQuota(), { maxBytes: null, pruneBackups: true })
  const saved = await h.post('/storage/quota', { maxBytes: 8192, pruneBackups: false })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.deepEqual(saved.body.quota, { maxBytes: 8192, pruneBackups: false })
  assert.equal(saved.body.usage.quota.maxBytes, 8192)
  assert.deepEqual(h.store.getQuota(), { maxBytes: 8192, pruneBackups: false })
  const partial = await h.post('/storage/quota', { pruneBackups: true })
  assert.equal(partial.status, 200)
  assert.deepEqual(partial.body.quota, { maxBytes: 8192, pruneBackups: true })
  const reset = await h.post('/storage/quota', { maxBytes: null })
  assert.equal(reset.status, 200)
  assert.deepEqual(reset.body.quota, { maxBytes: null, pruneBackups: true })
  assert.equal(h.store.closed, false)
})

test('POST /storage/backup and /storage/verify surface tampered backups as failed results without leaking paths', async t => {
  const h = await harness(t)
  const created = await h.post('/storage/backup', {})
  assert.equal(created.status, 201)
  const backup = created.body.backup
  assert.equal(backup.verified, true)
  assert.equal(Object.hasOwn(backup, 'file'), false)
  const good = await h.post('/storage/verify', { backupId: backup.id })
  assert.equal(good.status, 200)
  assert.equal(good.body.ok, true)
  assert.equal(good.body.target, 'backup')
  assert.equal(good.body.result.ok, true)
  assert.equal(good.body.result.matchesRecord, true)
  assert.equal(good.body.result.backupId, backup.id)
  assert.equal(good.body.result.fileName, backup.fileName)
  assert.equal(good.body.result.expectedSha256, backup.sha256)
  assertNoLeak(good.body, h.dir)
  const whole = await h.post('/storage/verify', {})
  assert.equal(whole.status, 200)
  assert.equal(whole.body.target, 'store')
  assert.equal(whole.body.result.ok, true)
  assert.equal(whole.body.result.errors.length, 0)
  const missing = await h.post('/storage/verify', { backupId: 'no-such-backup' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'BACKUP_NOT_FOUND')
  for (const badId of ['', '   ', 42, 'x'.repeat(201)]) {
    const bad = await h.post('/storage/verify', { backupId: badId })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'INVALID_VERIFY_REQUEST')
  }
  const record = h.store.listBackups().find(row => row.id === backup.id)
  assert.ok(record && typeof record.file === 'string')
  const original = fs.readFileSync(record.file)
  fs.writeFileSync(record.file, Buffer.concat([original, Buffer.from('tamper')]))
  const tampered = await h.post('/storage/verify', { backupId: backup.id })
  assert.equal(tampered.status, 200)
  assert.equal(tampered.body.ok, true)
  assert.equal(tampered.body.target, 'backup')
  assert.equal(tampered.body.result.ok, false)
  assert.equal(tampered.body.result.matchesRecord, false)
  assert.ok(tampered.body.result.reason)
  assertNoLeak(tampered.body, h.dir)
  const all = await h.post('/storage/verify', {})
  assert.equal(all.status, 200)
  assert.equal(all.body.ok, true)
  assert.equal(all.body.result.ok, false)
  assert.ok(all.body.result.errors.some(entry => entry.scope === 'backup-file'))
  assertNoLeak(all.body, h.dir)
  const status = await h.get('/storage/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.status.backups[0].verified, false)
  assertNoLeak(status.body, h.dir)
})

test('POST /storage/restore validates targets and refuses with 423 when the host cannot reopen the store', async t => {
  const h = await harness(t)
  const created = await h.post('/storage/backup', {})
  const id = created.body.backup.id
  const sha = created.body.backup.sha256
  const cases = [
    [{}, 400, 'RESTORE_TARGET_REQUIRED'],
    [{ latest: false }, 400, 'RESTORE_TARGET_REQUIRED'],
    [{ backupId: id, latest: true }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ latest: 'yes' }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ backupId: '' }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ backupId: 42 }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ backupId: 'x'.repeat(201) }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ latest: true, expectedSha256: 'abc' }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ latest: true, expectedSha256: 'A'.repeat(64) }, 400, 'INVALID_RESTORE_REQUEST'],
    [{ backupId: 'missing-backup' }, 404, 'BACKUP_NOT_FOUND'],
    [{ backupId: id, expectedSha256: '0'.repeat(64) }, 409, 'BACKUP_HASH_MISMATCH'],
  ]
  for (const [body, expectedStatus, expectedCode] of cases) {
    const r = await h.post('/storage/restore', body)
    assert.equal(r.status, expectedStatus, JSON.stringify(body) + ' -> ' + r.text)
    assert.equal(r.body.ok, false)
    assert.equal(r.body.error.code, expectedCode)
    assert.equal(h.store.closed, false, 'store must stay open after ' + expectedCode)
  }
  const mismatch = await h.post('/storage/restore', { backupId: id, expectedSha256: '0'.repeat(64) })
  assert.equal(mismatch.body.error.details.primaryUntouched, true)
  const stillOpen = await h.get('/storage/status')
  assert.equal(stillOpen.status, 200)
  assert.equal(stillOpen.body.status.quota.maxBytes, null)
  const shaStillListed = h.store.listBackups().some(row => row.id === id && row.sha256 === sha)
  assert.equal(shaStillListed, true)
  const h2 = await harness(t, { ctx: { openStore: null } })
  const b2 = await h2.post('/storage/backup', {})
  assert.equal(b2.status, 201)
  const st = await h2.get('/storage/status')
  assert.equal(st.status, 200)
  assert.equal(st.body.status.restore.supported, false)
  assert.equal(st.body.status.restore.reason, 'REOPEN_UNAVAILABLE')
  assert.equal(st.body.status.capabilities.restore, false)
  const refused = await h2.post('/storage/restore', { latest: true })
  assert.equal(refused.status, 423)
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.error.code, 'RESTORE_UNAVAILABLE')
  assert.equal(refused.body.error.details.reason, 'REOPEN_UNAVAILABLE')
  assert.equal(refused.body.error.details.retryable, false)
  assert.equal(refused.body.error.details.primaryUntouched, true)
  assert.equal(h2.store.closed, false)
  assert.equal(h2.store.listBackups().length, 1)
  const after = await h2.get('/storage/status')
  assert.equal(after.status, 200)
  assert.equal(after.body.status.backups.length, 1)
  assert.equal(after.body.status.backups[0].id, b2.body.backup.id)
})
test('POST /storage/restore restores the selected backup and revives the same live store object', async t => {
  let hookCalls = 0
  let hookedStore = null
  const h = await harness(t, { ctx: { onStoreReopened: async store => { hookCalls += 1; hookedStore = store } } })
  await h.post('/storage/quota', { maxBytes: null, pruneBackups: true })
  const created = await h.post('/storage/backup', {})
  assert.equal(created.status, 201)
  const { id, sha256: sha, fileName } = created.body.backup
  assert.equal(h.store.recordAudit('restore.marker', { note: 'after backup' }).ok, true)
  const set = await h.post('/storage/quota', { maxBytes: 999999, pruneBackups: false })
  assert.equal(set.status, 200)
  assert.equal(h.store.listAudit({ action: 'restore.marker' }).length, 1)
  assert.equal(h.store.getQuota().maxBytes, 999999)
  const beforeRef = h.store
  const restored = await h.post('/storage/restore', { backupId: id, expectedSha256: sha })
  assert.equal(restored.status, 200, restored.text)
  assert.equal(restored.body.ok, true)
  assert.equal(restored.body.restored.restoredFrom, fileName)
  assert.equal(restored.body.restored.sha256, sha)
  assert.equal(restored.body.restored.reopened, true)
  assert.equal(restored.body.restored.rolledBack, false)
  assert.equal(restored.body.restored.previousQuarantine, true)
  assert.equal(restored.body.quota.maxBytes, null)
  assertNoLeak(restored.body, h.dir)
  // Same reference: closures in api.js (connections/terminal/transfers/monitor) stay valid.
  assert.equal(h.store, beforeRef)
  assert.equal(beforeRef.closed, false)
  assert.equal(beforeRef.getQuota().maxBytes, null)
  assert.equal(beforeRef.listAudit({ action: 'restore.marker' }).length, 0)
  assert.equal(hookCalls, 1)
  assert.equal(hookedStore, beforeRef)
  // The server keeps working on the same store after the restore.
  const status = await h.get('/storage/status')
  assert.equal(status.status, 200, status.text)
  assert.equal(status.body.status.closed, false)
  assert.equal(status.body.status.quota.maxBytes, null)
  const audit = await h.post('/storage/audit/export', { action: 'restore.marker' })
  assert.equal(audit.status, 200, audit.text)
  assert.equal(audit.body.audit.count, 0)
  assert.equal(status.body.status.backups.length, restored.body.backups.length)
  // The backup file stays on disk and the replaced primary is quarantined.
  assert.equal(fs.existsSync(path.join(h.dir, 'backups', fileName)), true)
  assert.ok(fs.readdirSync(path.join(h.dir, 'quarantine')).length > 0)
})

test('POST /storage/restore failure reopens the original primary and keeps data intact', async t => {
  let hookCalls = 0
  const h = await harness(t, { ctx: { onStoreReopened: async () => { hookCalls += 1 } } })
  const created = await h.post('/storage/backup', {})
  const { id } = created.body.backup
  const set = await h.post('/storage/quota', { maxBytes: 4321, pruneBackups: false })
  assert.equal(set.status, 200)
  assert.equal(h.store.recordAudit('restore.marker', { note: 'keep' }).ok, true)
  const beforeRef = h.store
  const record = h.store.listBackups().find(row => row.id === id)
  const original = fs.readFileSync(record.file)
  fs.writeFileSync(record.file, Buffer.concat([original, Buffer.from('corrupt')]))
  const failed = await h.post('/storage/restore', { backupId: id })
  assert.equal(failed.status, 409, failed.text)
  assert.equal(failed.body.ok, false)
  assert.equal(failed.body.error.code, 'BACKUP_HASH_MISMATCH')
  assert.equal(failed.body.error.details.primaryUntouched, true)
  assertNoLeak(failed.body, h.dir)
  // The store must be reopened on the untouched primary, same object reference, no fake success.
  assert.equal(h.store, beforeRef)
  assert.equal(beforeRef.closed, false)
  assert.equal(beforeRef.getQuota().maxBytes, 4321)
  assert.equal(beforeRef.listAudit({ action: 'restore.marker' })[0].detail.note, 'keep')
  assert.equal(hookCalls, 1)
  const status = await h.get('/storage/status')
  assert.equal(status.status, 200, status.text)
  assert.equal(status.body.status.quota.maxBytes, 4321)
  const audit = await h.post('/storage/audit/export', { action: 'restore.marker' })
  assert.equal(audit.status, 200, audit.text)
  assert.equal(audit.body.audit.count, 1)
})

test('POST /storage/restore reports 500 RESTORE_REOPEN_FAILED and stays closed when reopening fails', async t => {
  let reopenAttempts = 0
  const h = await harness(t, { ctx: { openStore: async () => { reopenAttempts += 1; throw Object.assign(new Error('reopen boom'), { code: 'OPEN_FAILED' }) } } })
  const created = await h.post('/storage/backup', {})
  assert.equal(created.status, 201)
  const reopen = await h.post('/storage/restore', { latest: true })
  assert.equal(reopen.status, 500, reopen.text)
  assert.equal(reopen.body.ok, false)
  assert.equal(reopen.body.error.code, 'RESTORE_REOPEN_FAILED')
  assert.equal(reopen.body.error.details.state, 'RESTORE_REOPEN_FAILED')
  assert.equal(reopen.body.error.details.retryable, true)
  assert.equal(reopen.body.error.details.restoredFrom, created.body.backup.fileName)
  assert.equal(reopen.body.error.details.sha256, created.body.backup.sha256)
  assert.equal(reopenAttempts, 1)
  assert.equal(h.real.closed, true)
  assertNoLeak(reopen.body, h.dir)
  const status = await h.get('/storage/status')
  assert.equal(status.status, 503)
  assert.equal(status.body.ok, false)
  assert.equal(status.body.error.code, 'STORE_CLOSED')
})

test('POST /storage/enforce-quota returns 409 when unreachable and 200 only when quotas are actually met', async t => {
  const h = await harness(t)
  const backup = await h.post('/storage/backup', {})
  assert.equal(backup.status, 201)
  const quota = await h.post('/storage/quota', { maxBytes: 1024, pruneBackups: false })
  assert.equal(quota.status, 200)
  const blocked = await h.post('/storage/enforce-quota', {})
  assert.equal(blocked.status, 409, blocked.text)
  assert.equal(blocked.body.ok, false)
  assert.equal(blocked.body.error.code, 'QUOTA_NOT_ENFORCED')
  assert.equal(blocked.body.error.details.retryable, true)
  assert.equal(blocked.body.error.details.result.ok, false)
  assert.ok(blocked.body.error.details.usage && typeof blocked.body.error.details.usage === 'object')
  assertNoLeak(blocked.body, h.dir)
  assert.equal(h.store.closed, false)
  const reset = await h.post('/storage/quota', { maxBytes: null, pruneBackups: true })
  assert.equal(reset.status, 200)
  const enforced = await h.post('/storage/enforce-quota', {})
  assert.equal(enforced.status, 200, enforced.text)
  assert.equal(enforced.body.ok, true)
  assert.equal(enforced.body.enforced.ok, true)
  assertNoLeak(enforced.body, h.dir)
  const h2 = await harness(t)
  const noop = await h2.post('/storage/enforce-quota', {})
  assert.equal(noop.status, 200, noop.text)
  assert.equal(noop.body.enforced.ok, true)
  assert.ok(Array.isArray(noop.body.enforced.evicted.archiveRevisions))
  assert.ok(Array.isArray(noop.body.enforced.evicted.archives))
  assert.ok(Array.isArray(noop.body.enforced.evicted.backups))
})

test('POST /storage/audit/export validates options and maps SECRET_DETECTED to 409 without echoing secrets', async t => {
  const h = await harness(t)
  const quota = await h.post('/storage/quota', { maxBytes: 100000, pruneBackups: true })
  assert.equal(quota.status, 200)
  const json = await h.post('/storage/audit/export', { format: 'json', limit: 5 })
  assert.equal(json.status, 200, json.text)
  assert.equal(json.body.ok, true)
  assert.equal(json.body.audit.format, 'json')
  assert.ok(json.body.audit.count >= 1)
  assert.equal(typeof json.body.audit.redactions, 'number')
  assert.equal(json.body.audit.clean, true)
  const parsed = JSON.parse(json.body.audit.content)
  assert.ok(Array.isArray(parsed))
  assert.equal(parsed.length, json.body.audit.count)
  assertNoLeak(json.body, h.dir)
  const text = await h.post('/storage/audit/export', { format: 'text', limit: 2 })
  assert.equal(text.status, 200, text.text)
  assert.equal(text.body.audit.format, 'text')
  assert.equal(typeof text.body.audit.content, 'string')
  assert.ok(text.body.audit.count <= 2)
  assertNoLeak(text.body, h.dir)
  const defaults = await h.post('/storage/audit/export', {})
  assert.equal(defaults.status, 200)
  assert.equal(defaults.body.audit.format, 'json')
  const invalid = [{ format: 'xml' }, { limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { limit: '5' }, { reject: 'yes' }, { action: 123 }, { action: 'x'.repeat(201) }]
  for (const body of invalid) {
    const r = await h.post('/storage/audit/export', body)
    assert.equal(r.status, 400, JSON.stringify(body) + ' -> ' + r.text)
    assert.equal(r.body.error.code, 'INVALID_AUDIT')
  }
  const fakeSecret = 'fake-secret-XYZ'
  const h2 = await harness(t, { wrapStore: real => ({ ...real, exportAudit() { throw Object.assign(new Error('secret leaked ' + fakeSecret), { code: 'SECRET_DETECTED', counts: { authorization: 1 }, total: 1 }) } }) })
  const leaked = await h2.post('/storage/audit/export', { format: 'json', reject: true })
  assert.equal(leaked.status, 409, leaked.text)
  assert.equal(leaked.body.ok, false)
  assert.equal(leaked.body.error.code, 'SECRET_DETECTED')
  assert.equal(leaked.body.error.details.total, 1)
  assert.equal(leaked.body.error.details.counts.authorization, 1)
  assert.equal(leaked.text.includes(fakeSecret), false)
})

test('POST /storage/sync/encrypt returns a decryptable envelope, validates key/payload/AAD and never echoes the key', async t => {
  const h = await harness(t)
  const payload = 'TOP-SECRET-PAYLOAD-同步'
  const key = Buffer.alloc(32, 7)
  const keyBase64 = key.toString('base64')
  const encrypted = await h.post('/storage/sync/encrypt', { payload, keyBase64, aad: 'ctx' })
  assert.equal(encrypted.status, 200, encrypted.text)
  assert.equal(encrypted.body.ok, true)
  const info = encrypted.body.encryption
  assert.equal(info.format, 'shelldock-sync')
  assert.equal(info.version, 1)
  assert.equal(info.algorithm, 'aes-256-gcm')
  assert.equal(info.aadBound, true)
  assert.equal(info.bytes, Buffer.byteLength(payload, 'utf8'))
  assert.equal(typeof info.envelope, 'string')
  assert.equal(info.envelope.includes(payload), false)
  assert.equal(encrypted.text.includes(payload), false)
  assert.equal(encrypted.text.includes(keyBase64), false)
  assertNoLeak(encrypted.body, h.dir)
  assert.equal(Buffer.from(h.store.decryptSyncPayload(info.envelope, key, { aad: 'ctx' })).toString('utf8'), payload)
  assert.throws(() => h.store.decryptSyncPayload(info.envelope, key, { aad: 'other' }))
  assert.throws(() => h.store.decryptSyncPayload(info.envelope, Buffer.alloc(32, 9), { aad: 'ctx' }))
  const noAad = await h.post('/storage/sync/encrypt', { payload: 'abc', keyBase64 })
  assert.equal(noAad.status, 200, noAad.text)
  assert.equal(noAad.body.encryption.aadBound, false)
  assert.equal(Buffer.from(h.store.decryptSyncPayload(noAad.body.encryption.envelope, key, {})).toString('utf8'), 'abc')
  const invalid = [
    [{ keyBase64 }, 400, 'SYNC_INVALID_PAYLOAD'],
    [{ payload: 42, keyBase64 }, 400, 'SYNC_INVALID_PAYLOAD'],
    [{ payload: 'abc' }, 400, 'SYNC_INVALID_KEY'],
    [{ payload: 'abc', keyBase64: Buffer.alloc(16, 1).toString('base64') }, 400, 'SYNC_INVALID_KEY'],
    [{ payload: 'abc', keyBase64: 'not base64!!' }, 400, 'SYNC_INVALID_KEY'],
    [{ payload: 'abc', keyBase64: 'A'.repeat(41) + '=' }, 400, 'SYNC_INVALID_KEY'],
    [{ payload: 'abc', keyBase64, aad: 123 }, 400, 'SYNC_INVALID_AAD'],
    [{ payload: 'abc', keyBase64, aad: 'a'.repeat(4097) }, 400, 'SYNC_INVALID_AAD'],
    [{ payload: 'x'.repeat(1024 * 1024 + 1), keyBase64 }, 413, 'SYNC_PAYLOAD_TOO_LARGE'],
  ]
  for (const [body, expectedStatus, expectedCode] of invalid) {
    const r = await h.post('/storage/sync/encrypt', body)
    assert.equal(r.status, expectedStatus, JSON.stringify(body).slice(0, 100) + ' -> ' + r.text)
    assert.equal(r.body.ok, false)
    assert.equal(r.body.error.code, expectedCode)
    assert.equal(r.text.includes(keyBase64), false)
  }
  assert.equal(h.store.closed, false)
})
test('routing rejects wrong methods, closed stores and missing store features with structured errors', async t => {
  const h = await harness(t)
  for (const route of ['/files', '/storage/unknown', '/storage', '/storage/']) {
    const r = await h.direct(route)
    assert.equal(r.handled, false, route)
    assert.equal(r.called, false, route)
    assert.equal(r.error, null, route)
  }
  const wrongPost = await h.get('/storage/backup')
  assert.equal(wrongPost.status, 405)
  assert.equal(wrongPost.body.error.code, 'METHOD_NOT_ALLOWED')
  assert.equal(wrongPost.body.error.details.allow, 'POST')
  const wrongGet = await h.post('/storage/status', {})
  assert.equal(wrongGet.status, 405)
  assert.equal(wrongGet.body.error.code, 'METHOD_NOT_ALLOWED')
  assert.equal(wrongGet.body.error.details.allow, 'GET')
  const put = await h.request('/storage/status', { method: 'PUT' })
  assert.equal(put.status, 405)
  assert.equal(put.body.error.code, 'METHOD_NOT_ALLOWED')
  const directDelete = await h.direct('/storage/status', 'DELETE')
  assert.equal(directDelete.called, false)
  assert.equal(directDelete.error.status, 405)
  assert.equal(directDelete.error.code, 'METHOD_NOT_ALLOWED')
  const arrayBody = await h.post('/storage/quota', [1])
  assert.equal(arrayBody.status, 400)
  assert.equal(arrayBody.body.error.code, 'INVALID_JSON')
  const badJson = await h.request('/storage/quota', { method: 'POST', raw: '{bad' })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.error.code, 'INVALID_JSON')
  const plain = await h.request('/storage/quota', { method: 'POST', raw: '{}', headers: { 'Content-Type': 'text/plain' } })
  assert.equal(plain.status, 415)
  assert.equal(plain.body.error.code, 'UNSUPPORTED_MEDIA_TYPE')
  assert.equal(h.store.closed, false)
  h.real.close()
  const closedGet = await h.get('/storage/status')
  assert.equal(closedGet.status, 503)
  assert.equal(closedGet.body.ok, false)
  assert.equal(closedGet.body.error.code, 'STORE_CLOSED')
  const closedPost = await h.post('/storage/quota', { maxBytes: 1 })
  assert.equal(closedPost.status, 503)
  assert.equal(closedPost.body.ok, false)
  assert.equal(closedPost.body.error.code, 'STORE_CLOSED')
  const h2 = await harness(t, { wrapStore: real => ({ ...real, encryptSyncPayload: undefined }) })
  const unsupported = await h2.post('/storage/sync/encrypt', { payload: 'abc', keyBase64: Buffer.alloc(32, 1).toString('base64') })
  assert.equal(unsupported.status, 503)
  assert.equal(unsupported.body.ok, false)
  assert.equal(unsupported.body.error.code, 'STORAGE_FEATURE_UNAVAILABLE')
  assert.equal(unsupported.body.error.details.feature, 'encryptSyncPayload')
})

test('StoragePanel compiles with esbuild and renders every storage section server-side', async () => {
  const source = fs.readFileSync(path.join(CLIENT_DIR, 'storage-view.js'), 'utf8')
  const transformed = await esbuild.transform(source, { loader: 'js', format: 'esm', target: 'es2020' })
  assert.ok(transformed.code.length > 0)
  const bundled = await esbuild.build({ stdin: { contents: source, loader: 'js', resolveDir: CLIENT_DIR, sourcefile: 'storage-view.js' }, bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2020' })
  assert.ok(bundled.outputFiles.length > 0)
  assert.ok(bundled.outputFiles[0].text.includes('StoragePanel'))
  assert.equal(typeof StoragePanel, 'function')
  const api = async () => ({ ok: true })
  const baseProps = { h: React.createElement, R: React, api, notify: () => {}, confirmed: () => false }
  const loadingHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(StoragePanel, baseProps))
  assert.ok(loadingHtml.includes('存储管理'))
  assert.ok(loadingHtml.includes('刷新'))
  assert.ok(loadingHtml.includes('尚未获取到存储状态'))
  assert.ok(loadingHtml.includes('xd-storage'))
  // SSR does not run effects; render the status-driven view with a representative status payload.
  const fakeStatus = {
    schemaVersion: SCHEMA_VERSION, ready: true, closed: false,
    usage: { accountedBytes: 1024, dbFileBytes: 512, archiveBytes: 0, backupBytes: 512, diskBytes: 1536, withinQuota: true, quota: { maxBytes: null, pruneBackups: true } },
    quota: { maxBytes: null, pruneBackups: true },
    backups: [{ id: 'b1', fileName: 'shelldock-1.sqlite', sha256: 'a'.repeat(64), size: 100, schemaVersion: SCHEMA_VERSION, createdAt: '2026-01-01T00:00:00.000Z', verified: true }],
    restore: { supported: true, mode: 'default', reason: null },
    sync: { format: 'shelldock-sync', version: 1, algorithm: 'aes-256-gcm', keyBytes: 32, encryptable: true },
    capabilities: { quota: true, backups: true, verify: true, restore: true, enforceQuota: true, auditExport: true, syncEncrypt: true },
  }
  // Emulate the first successful fetch so useState(status) is populated on the server render.
  const RealReact = React
  const fakeR = seed => {
    let first = true
    return { ...RealReact, useState: initial => { if (first) { first = false; return [seed, () => {}] } return RealReact.useState(initial) } }
  }
  const fakeRForStatus = fakeR(fakeStatus)
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(StoragePanel, { ...baseProps, R: fakeRForStatus }))
  for (const label of ['用量与配额', '保存配额', '立即清理额度', '备份、校验与恢复', '创建备份', '校验所选备份', '校验整体完整性', '恢复所选备份', '恢复最新有效备份', 'shelldock-1.sqlite', '审计导出', '导出审计摘要', '同步载荷加密', '加密载荷']) {
    assert.ok(html.includes(label), 'expected label: ' + label)
  }
  assert.ok(html.includes('sd-btn'))
  assert.ok(html.includes('xd-tool xd-storage'))
  const unavailable = ReactDOMServer.renderToStaticMarkup(React.createElement(StoragePanel, { ...baseProps, R: fakeR({ ...fakeStatus, restore: { supported: false, mode: 'disabled', reason: 'REOPEN_UNAVAILABLE' } }) }))
  assert.ok(unavailable.includes('当前运行方式不支持在线恢复'))
  assert.ok(unavailable.includes('REOPEN_UNAVAILABLE'))
})
