/** SET-10: whole-payload sync encryption, secret scanning and audit export. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  openShellDockStore, DB_FILE, encryptSyncPayload, decryptSyncPayload, isSyncEnvelope, SyncCryptoError, validateConflictPolicy, resolveSyncConflict,
  SYNC_ENVELOPE_FORMAT, SYNC_ENVELOPE_VERSION, SYNC_KEY_BYTES, scanSecrets, redactSecrets, assertNoSecrets, SecretLeakError, ShellDockStorageError,
} from '../src/host/storage.js'

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-security-'))
const KEY = Buffer.alloc(32, 7)
function keyError(code) { return error => error instanceof SyncCryptoError && error.code === code }

test('AES-256-GCM envelope: versioned format, random nonce, AAD binding, binary roundtrip', () => {
  const first = encryptSyncPayload('secret payload', KEY, { aad: 'workspace:demo' })
  const second = encryptSyncPayload('secret payload', KEY, { aad: 'workspace:demo' })
  assert.notEqual(first, second)
  const env = JSON.parse(first)
  assert.equal(env.format, SYNC_ENVELOPE_FORMAT)
  assert.equal(env.version, SYNC_ENVELOPE_VERSION)
  assert.equal(env.algorithm, 'aes-256-gcm')
  assert.equal(Buffer.from(env.nonce, 'base64').length, 12)
  assert.equal(Buffer.from(env.tag, 'base64').length, 16)
  assert.notEqual(env.nonce, JSON.parse(second).nonce)
  assert.equal(first.includes('secret payload'), false)
  assert.equal(first.includes(KEY.toString('hex')), false)
  assert.equal(first.includes(KEY.toString('base64')), false)
  assert.equal(decryptSyncPayload(first, KEY, { aad: 'workspace:demo' }).toString('utf8'), 'secret payload')
  const binary = crypto.randomBytes(70000)
  const enc = encryptSyncPayload(binary, KEY)
  assert.equal(isSyncEnvelope(enc), true)
  assert.equal(isSyncEnvelope({ format: 'other' }), false)
  assert.equal(isSyncEnvelope('not json'), false)
  assert.ok(decryptSyncPayload(enc, KEY).equals(binary))
  assert.equal(decryptSyncPayload(encryptSyncPayload('', KEY), KEY).length, 0)
})

test('decryption rejects tampering, wrong key, wrong AAD and malformed envelopes with explicit codes', () => {
  const good = encryptSyncPayload('top secret', KEY, { aad: 'aad-1' })
  const env = JSON.parse(good)
  const flip = value => { const buf = Buffer.from(value, 'base64'); buf[0] ^= 1; return buf.toString('base64') }
  assert.throws(() => decryptSyncPayload(good, Buffer.alloc(32, 8), { aad: 'aad-1' }), keyError('SYNC_AUTH_FAILED'))
  assert.throws(() => decryptSyncPayload(good, KEY, { aad: 'aad-2' }), keyError('SYNC_AUTH_FAILED'))
  assert.throws(() => decryptSyncPayload(good, KEY), keyError('SYNC_AUTH_FAILED'))
  assert.throws(() => decryptSyncPayload({ ...env, ciphertext: flip(env.ciphertext) }, KEY, { aad: 'aad-1' }), keyError('SYNC_AUTH_FAILED'))
  assert.throws(() => decryptSyncPayload({ ...env, tag: flip(env.tag) }, KEY, { aad: 'aad-1' }), keyError('SYNC_AUTH_FAILED'))
  assert.throws(() => decryptSyncPayload({ ...env, nonce: flip(env.nonce) }, KEY, { aad: 'aad-1' }), e => e.code === 'SYNC_AUTH_FAILED' || e.code === 'SYNC_FORMAT_INVALID')
  assert.throws(() => decryptSyncPayload({ ...env, version: 2 }, KEY, { aad: 'aad-1' }), keyError('SYNC_UNSUPPORTED_VERSION'))
  assert.throws(() => decryptSyncPayload({ ...env, algorithm: 'aes-256-cbc' }, KEY, { aad: 'aad-1' }), keyError('SYNC_FORMAT_INVALID'))
  assert.throws(() => decryptSyncPayload({ ...env, format: 'plain' }, KEY, { aad: 'aad-1' }), keyError('SYNC_FORMAT_INVALID'))
  assert.throws(() => decryptSyncPayload('{bad json', KEY), keyError('SYNC_FORMAT_INVALID'))
  assert.throws(() => decryptSyncPayload({ ...env, nonce: 'not-base64!!' }, KEY, { aad: 'aad-1' }), keyError('SYNC_FORMAT_INVALID'))
  assert.throws(() => encryptSyncPayload('x', Buffer.alloc(16)), keyError('SYNC_INVALID_KEY'))
  assert.throws(() => encryptSyncPayload('x', KEY.toString('hex')), keyError('SYNC_INVALID_KEY'))
  assert.throws(() => encryptSyncPayload(42, KEY), keyError('SYNC_INVALID_PAYLOAD'))
  assert.throws(() => encryptSyncPayload('x', KEY, { aad: 5 }), keyError('SYNC_INVALID_AAD'))
  // The store wrapper never leaks the plaintext inside thrown errors.
  try { decryptSyncPayload(good, Buffer.alloc(32, 9), { aad: 'aad-1' }); assert.fail('should throw') } catch (error) { assert.equal(String(error.message).includes('top secret'), false); assert.equal(error.code, 'SYNC_AUTH_FAILED') }
})

test('conflict policy validation and resolution', () => {
  assert.equal(validateConflictPolicy('ask'), 'ask')
  assert.equal(validateConflictPolicy('local'), 'local')
  assert.equal(validateConflictPolicy('remote'), 'remote')
  for (const bad of ['newest', '', null, undefined, 1]) assert.throws(() => validateConflictPolicy(bad), keyError('INVALID_CONFLICT_POLICY'))
  const a = 'a'.repeat(64), b = 'b'.repeat(64)
  assert.deepEqual(resolveSyncConflict({ localSha256: a, remoteSha256: a }), { conflict: false, policy: 'ask', action: 'none' })
  assert.deepEqual(resolveSyncConflict({ policy: 'local', localSha256: a, remoteSha256: b }), { conflict: true, policy: 'local', action: 'keep-local' })
  assert.deepEqual(resolveSyncConflict({ policy: 'remote', localSha256: a, remoteSha256: b }), { conflict: true, policy: 'remote', action: 'take-remote' })
  assert.deepEqual(resolveSyncConflict({ policy: 'ask', localSha256: a, remoteSha256: b }), { conflict: true, policy: 'ask', action: 'ask' })
  assert.throws(() => resolveSyncConflict({ policy: 'local', localSha256: a }), keyError('SYNC_CONFLICT_INPUT_INVALID'))
  assert.throws(() => resolveSyncConflict({ policy: 'bogus', localSha256: a, remoteSha256: b }), keyError('INVALID_CONFLICT_POLICY'))
})

test('store helpers encrypt/decrypt without persisting key or plaintext; closed store rejects', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir })
    assert.equal(SYNC_KEY_BYTES, 32)
    const payload = Buffer.from('PAYLOAD-MARKER-' + 'x'.repeat(200))
    const envelope = store.encryptSyncPayload(payload, KEY, { aad: 'device:1' })
    assert.equal(isSyncEnvelope(envelope), true)
    assert.equal(envelope.includes('PAYLOAD-MARKER'), false)
    assert.equal(store.decryptSyncPayload(envelope, KEY, { aad: 'device:1' }).equals(payload), true)
    assert.throws(() => store.decryptSyncPayload(envelope, Buffer.alloc(32, 1), { aad: 'device:1' }), keyError('SYNC_AUTH_FAILED'))
    store.backup()
    store.close()
    const rawDb = fs.readFileSync(path.join(dir, DB_FILE))
    assert.equal(rawDb.includes(Buffer.from('PAYLOAD-MARKER')), false)
    assert.equal(rawDb.includes(KEY), false)
    assert.equal(rawDb.includes(Buffer.from(KEY.toString('hex'))), false)
    assert.equal(rawDb.includes(Buffer.from(KEY.toString('base64'))), false)
    for (const name of fs.readdirSync(path.join(dir, 'backups'))) { const bytes = fs.readFileSync(path.join(dir, 'backups', name)); assert.equal(bytes.includes(KEY), false); assert.equal(bytes.includes(Buffer.from('PAYLOAD-MARKER')), false) }
    assert.throws(() => store.encryptSyncPayload('x', KEY), e => e instanceof ShellDockStorageError && e.code === 'STORE_CLOSED')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('secret scanner detects credentials, never echoes them, and ignores placeholders/hashes', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----'
  const sk = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2'
  const ghp = 'ghp_' + 'a'.repeat(24)
  const pat = 'github_pat_' + 'b'.repeat(24)
  const aws = 'AKIA' + 'ABCDEFGHIJKLMNOP'
  const slack = 'xoxb-' + '1234567890-abcdef'
  const jwt = 'eyJ' + 'a'.repeat(12) + '.eyJ' + 'b'.repeat(12) + '.' + 'c'.repeat(12)
  const bearer = 'Bearer ' + 'z'.repeat(24)
  const basic = 'Authorization: Basic dXNlcjpwYXNzd29yZA=='
  const url = 'postgres://admin:' + 'p4ssw0rd' + '@db.example.com/app'
  const generic = 'password=Sup3rSecretValue'
  const sample = [pem, sk, ghp, pat, aws, slack, jwt, bearer, basic, url, generic].join('\n')
  const result = scanSecrets(sample)
  assert.equal(result.clean, false)
  assert.ok(result.total >= 11)
  assert.equal(result.counts.private_key, 1)
  for (const secret of [pem.split('\n')[1], sk, ghp, pat, aws, slack, 'z'.repeat(24), 'dXNlcjpwYXNzd29yZA==', 'p4ssw0rd', 'Sup3rSecretValue']) assert.equal(result.redacted.includes(secret), false, 'leaked ' + secret)
  assert.ok(result.redacted.includes('[REDACTED'))
  assert.equal(redactSecrets(generic), 'password=[REDACTED]')
  assert.throws(() => assertNoSecrets(sample, '审计导出'), e => e instanceof SecretLeakError && e.code === 'SECRET_DETECTED' && e.total === result.total && !e.message.includes(sk))
  assert.equal(assertNoSecrets('clean log line'), 'clean log line')
  const clean = ['password: [REDACTED]', 'token: <hidden>', 'secret = ${SECRET}', 'password=********', 'api_key=omitted', 'sha256=' + 'a'.repeat(64), 'layout.showGrid=false', 'host: 10.0.0.1 port 22'].join('\n')
  const ok = scanSecrets(clean)
  assert.equal(ok.clean, true, JSON.stringify(ok.counts))
  assert.equal(ok.total, 0)
  assert.equal(ok.redacted, clean)
  assert.equal(scanSecrets(Buffer.from(generic)).clean, false)
  const prefix = 'q'.repeat(200000) + ' 42.+ssh://user:'
  assert.equal(redactSecrets(prefix + 'value@example.com'), prefix + '[REDACTED]@example.com')
})

test('audit trail records redacted actions; exportAudit redacts or rejects credentials injected into the table', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir })
    const ghp = 'ghp_' + 'q'.repeat(24)
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const recorded = store.recordAudit('audit.custom', { password: ghp, note: 'visible' })
    assert.equal(recorded.ok, true)
    assert.ok(recorded.redactions >= 1)
    const rows = store.listAudit({ action: 'audit.custom' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].detail.note, 'visible')
    assert.equal(JSON.stringify(rows[0].detail).includes(ghp), false)
    assert.equal(rows[0].detail._redactions, recorded.redactions)
    const actions = store.listAudit(50).map(r => r.action)
    assert.ok(actions.includes('settings.save'))
    assert.ok(actions.includes('audit.custom'))
    assert.throws(() => store.recordAudit('Bad Action!', {}), e => e.code === 'INVALID_AUDIT')
    assert.throws(() => store.listAudit({ limit: 0 }), e => e.code === 'INVALID_AUDIT')
    assert.throws(() => store.listAudit({ limit: 1001 }), e => e.code === 'INVALID_AUDIT')
    assert.throws(() => store.exportAudit({ format: 'xml' }), e => e.code === 'INVALID_AUDIT')
    // Simulate a row written outside the auditing writer (e.g. an older build) and prove the export still never leaks it.
    const rawToken = 'ghp_' + 'r'.repeat(24)
    store.db.prepare('INSERT INTO audit_log(at,action,detail_json) VALUES(?,?,?)').run('2026-01-01T00:00:00.000Z', 'legacy.raw', JSON.stringify({ token: rawToken, message: 'keep' }))
    const exported = store.exportAudit({ format: 'json' })
    assert.equal(exported.clean, false)
    assert.ok(exported.redactions >= 1)
    assert.equal(exported.content.includes(rawToken), false)
    assert.equal(exported.content.includes(ghp), false)
    assert.ok(exported.content.includes('[REDACTED'))
    assert.ok(exported.count >= 3)
    assert.throws(() => store.exportAudit({ format: 'json', reject: true }), e => e instanceof SecretLeakError && e.code === 'SECRET_DETECTED' && !e.message.includes(ghp) && !e.message.includes(rawToken))
    const text = store.exportAudit({ format: 'text', action: 'legacy.raw' })
    assert.equal(text.count, 1)
    assert.equal(text.format, 'text')
    assert.equal(text.content.includes(rawToken), false)
    assert.ok(text.content.includes('legacy.raw'))
    store.close()
    const raw = fs.readFileSync(path.join(dir, DB_FILE))
    assert.equal(raw.includes(Buffer.from(ghp)), false)
    const check = new DatabaseSync(path.join(dir, DB_FILE), { readOnly: true })
    try {
      const rawRows = check.prepare('SELECT action, detail_json FROM audit_log').all()
      assert.ok(rawRows.length >= 3)
      for (const row of rawRows) assert.equal(String(row.detail_json).includes(ghp), false)
    } finally { check.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})