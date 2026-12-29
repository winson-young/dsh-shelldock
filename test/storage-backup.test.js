/** SET-10: backup verification (per-block hashes), concurrent snapshots, retention and atomic restore. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { openShellDockStore, DB_FILE, SCHEMA_VERSION, DEFAULT_LAYOUT, CHUNK_SIZE, verifyBackupFile, restoreLatestValidBackup, ShellDockStorageError } from '../src/host/storage.js'

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-backup-'))
const sha = value => crypto.createHash('sha256').update(value).digest('hex')
function makeClock(start = Date.UTC(2026, 0, 1)) { let n = 0; return () => new Date(start + (++n) * 1000) }

test('verifyBackupFile recomputes per-block and whole hashes for archives and backups', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const big = crypto.randomBytes(CHUNK_SIZE + 1234)
    store.storeArchive({ id: 'big', kind: 'file', title: 'big', data: big })
    const first = store.backup()
    assert.equal(verifyBackupFile(first.file).ok, true)
    store.saveSettings({ 'layout.showGrid': true }, 1)
    const backup = store.backup()
    const ok = verifyBackupFile(backup.file)
    assert.equal(ok.ok, true, ok.reason)
    assert.equal(ok.schemaVersion, SCHEMA_VERSION)
    assert.equal(ok.sha256, backup.sha256)
    assert.equal(ok.size, backup.size)
    assert.ok(ok.checked.blobs >= 5, 'expected archive + backup chunks, got ' + ok.checked.blobs)
    assert.equal(ok.checked.archiveRevisions, 1)
    assert.ok(ok.checked.backups >= 1, 'expected the earlier backup record inside the snapshot')
    const copy = name => { const target = path.join(dir, name); fs.copyFileSync(backup.file, target); return target }
    const mutate = (file, sql) => { const db = new DatabaseSync(file); try { db.exec(sql) } finally { db.close() } }
    const blobTamper = copy('tamper-blob.sqlite'); mutate(blobTamper, 'UPDATE blobs SET data = randomblob(length(data))')
    let v = verifyBackupFile(blobTamper); assert.equal(v.ok, false); assert.match(v.reason, /哈希|大小/)
    const archiveTamper = copy('tamper-archive.sqlite'); mutate(archiveTamper, "UPDATE archive_revisions SET whole_sha256='0000000000000000000000000000000000000000000000000000000000000000'")
    v = verifyBackupFile(archiveTamper); assert.equal(v.ok, false); assert.match(v.reason, /整份 sha256/)
    const partTamper = copy('tamper-parts.sqlite'); mutate(partTamper, 'DELETE FROM archive_parts WHERE seq=1')
    v = verifyBackupFile(partTamper); assert.equal(v.ok, false); assert.match(v.reason, /总大小不符|缺少/)
    const backupTamper = copy('tamper-backup.sqlite'); mutate(backupTamper, "UPDATE backup_records SET whole_sha256='ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'")
    v = verifyBackupFile(backupTamper); assert.equal(v.ok, false); assert.match(v.reason, /^备份 .* 整份 sha256 不符$/)
    const garbage = path.join(dir, 'garbage.sqlite'); fs.writeFileSync(garbage, 'not sqlite')
    assert.equal(verifyBackupFile(garbage).ok, false)
    assert.equal(store.verifyIntegrity().ok, true)
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('verification and restore reject non-current backup schemas without replacing the primary', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir })
    let backup
    try { backup = store.backup() } finally { store.close() }
    const main = path.join(dir, DB_FILE)
    const before = sha(fs.readFileSync(main))
    for (const version of [0, 1, 2, 3, SCHEMA_VERSION + 1]) {
      const db = new DatabaseSync(backup.file)
      try {
        db.exec(`PRAGMA user_version = ${version}`)
        db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(String(version))
      } finally { db.close() }
      assert.equal(verifyBackupFile(backup.file).ok, false, `schema ${version}`)
      assert.throws(() => restoreLatestValidBackup({ dataDir: dir, backupFileName: backup.fileName }), { code: 'NO_VALID_BACKUP' })
      assert.equal(sha(fs.readFileSync(main)), before)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('restore checks expected hash, restores the chosen snapshot atomically and quarantines the old primary', () => {
  const dir = temp()
  try {
    let store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const b1 = store.backup()
    store.saveSettings({ 'layout.showGrid': true }, 1)
    const b2 = store.backup()
    assert.notEqual(b1.sha256, b2.sha256)
    store.close()
    const main = path.join(dir, DB_FILE)
    const primaryHash = sha(fs.readFileSync(main))
    assert.notEqual(primaryHash, b1.sha256)
    assert.throws(() => restoreLatestValidBackup({ dataDir: dir, expectedSha256: '0'.repeat(64) }), e => e.code === 'BACKUP_HASH_MISMATCH' && e.expectedSha256 === '0'.repeat(64))
    assert.equal(sha(fs.readFileSync(main)), primaryHash)
    assert.equal(fs.existsSync(path.join(dir, 'restore.lock')), false)
    assert.throws(() => restoreLatestValidBackup({ dataDir: dir, backupFileName: b2.fileName, expectedSha256: b1.sha256 }), e => e.code === 'BACKUP_HASH_MISMATCH')
    assert.equal(sha(fs.readFileSync(main)), primaryHash)
    assert.throws(() => restoreLatestValidBackup({ dataDir: dir, backupFileName: 'shelldock-missing.sqlite' }), e => e.code === 'BACKUP_NOT_FOUND')
    // Simulate a pending recovery marker: a successful restore clears it.
    fs.writeFileSync(path.join(dir, 'recovery-required.json'), '{}')
    const restored = restoreLatestValidBackup({ dataDir: dir, backupFileName: b1.fileName, expectedSha256: b1.sha256 })
    assert.equal(restored.restoredFrom, b1.fileName)
    assert.equal(restored.sha256, b1.sha256)
    assert.equal(restored.schemaVersion, SCHEMA_VERSION)
    assert.equal(restored.rolledBack, false)
    assert.equal(restored.bytes, b1.size)
    assert.equal(sha(fs.readFileSync(main)), b1.sha256)
    assert.equal(fs.existsSync(path.join(dir, 'recovery-required.json')), false)
    assert.equal(fs.existsSync(path.join(dir, 'restore.lock')), false)
    assert.ok(restored.previousQuarantine && fs.existsSync(restored.previousQuarantine))
    assert.equal(sha(fs.readFileSync(path.join(restored.previousQuarantine, DB_FILE))), primaryHash)
    store = openShellDockStore({ dataDir: dir })
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    assert.ok(store.listAudit(10).some(row => row.action === 'settings.save'))
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('restore fault injection rolls back to the original primary and releases the lock', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const backup = store.backup()
    store.close()
    const main = path.join(dir, DB_FILE)
    const primaryHash = sha(fs.readFileSync(main))
    const marker = path.join(dir, 'recovery-required.json')
    fs.writeFileSync(marker, JSON.stringify({ code: 'RECOVERY_REQUIRED' }))
    assert.throws(() => restoreLatestValidBackup({ dataDir: dir, fault: 'restore-commit' }), e => e instanceof ShellDockStorageError && e.code === 'RESTORE_FAILED' && e.rolledBack === true)
    assert.equal(sha(fs.readFileSync(main)), primaryHash)
    assert.equal(fs.existsSync(marker), true)
    assert.equal(fs.existsSync(path.join(dir, 'restore.lock')), false)
    const leftovers = fs.readdirSync(dir).filter(name => name.startsWith(DB_FILE + '.restore-'))
    assert.deepEqual(leftovers, [])
    assert.equal(verifyBackupFile(backup.file).ok, true)
    const restored = restoreLatestValidBackup({ dataDir: dir })
    assert.equal(restored.sha256, backup.sha256)
    assert.equal(sha(fs.readFileSync(main)), backup.sha256)
    assert.equal(fs.existsSync(marker), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('restore lock rejects a concurrent restore and clears only a stale foreign lock', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    store.saveSettings({ 'layout.showGrid': true }, 0)
    const backup = store.backup()
    store.close()
    const main = path.join(dir, DB_FILE)
    const primaryHash = sha(fs.readFileSync(main))
    const lockPath = path.join(dir, 'restore.lock')
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString(), token: 'foreign' }))
    assert.throws(() => restoreLatestValidBackup({ dataDir: dir }), e => e.code === 'RESTORE_IN_PROGRESS')
    assert.equal(sha(fs.readFileSync(main)), primaryHash)
    assert.equal(fs.existsSync(lockPath), true)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'foreign')
    const old = new Date(Date.now() - 60000)
    fs.utimesSync(lockPath, old, old)
    const restored = restoreLatestValidBackup({ dataDir: dir, lockStaleMs: 1000 })
    assert.equal(restored.sha256, backup.sha256)
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(sha(fs.readFileSync(main)), backup.sha256)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('backup survives an external write transaction or reports BACKUP_BUSY cleanly, and write failures leave no partial files', async () => {
  const dir = temp(); const dir2 = temp()
  let store; let store2
  try {
    store = openShellDockStore({ dataDir: dir, clock: makeClock(), retryBaseMs: 5, maxRetries: 1, busyTimeoutMs: 150 })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const dbPath = path.join(dir, DB_FILE)
    const external = new DatabaseSync(dbPath)
    try {
      external.exec('PRAGMA busy_timeout = 3000;')
      external.exec('BEGIN IMMEDIATE')
      external.prepare("UPDATE meta SET value=value WHERE key='application'").run()
      // The read snapshot itself is consistent under WAL, but registering the backup record needs the write lock.
      assert.throws(() => store.backup(), e => e instanceof ShellDockStorageError && e.code === 'BACKUP_BUSY' && /繁忙/.test(e.message))
      assert.equal(external.isTransaction, true)
      assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter(name => name.startsWith('shelldock-') || name.includes('.partial-')).length, 0)
      external.exec('ROLLBACK')
    } finally { external.close() }
    const afterTx = store.backup()
    assert.equal(verifyBackupFile(afterTx.file).ok, true)
    assert.equal(store.verifyIntegrity().ok, true)
    assert.equal(store.listBackups().length, 1)
    assert.equal(store.listBackups()[0].verified, true)
    // A writer that releases its lock shortly after backup starts is waited out (separate thread).
    const dbPath2 = dbPath
    const holdMs = 250
    const releaseScript = "const { DatabaseSync } = require('node:sqlite'); const { workerData, parentPort } = require('node:worker_threads'); const db = new DatabaseSync(workerData); db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE'); db.prepare(\"UPDATE meta SET value=value WHERE key='application'\").run(); parentPort.postMessage('locked'); setTimeout(() => { try { db.exec('ROLLBACK'); } finally { db.close(); } }, " + holdMs + ");"
    const releaser = new Worker(releaseScript, { eval: true, workerData: dbPath2 })
    const locked = new Promise((resolve, reject) => { releaser.once('message', resolve); releaser.once('error', reject) })
    const releaseDone = new Promise((resolve, reject) => { releaser.once('error', reject); releaser.once('exit', code => code === 0 ? resolve() : reject(new Error('releaser exited ' + code))) })
    assert.equal(await locked, 'locked')
    const startedAt = Date.now()
    const waited = store.backup()
    const waitedMs = Date.now() - startedAt
    await releaseDone
    assert.ok(waitedMs >= 150, 'backup should have waited for the writer to release, waited ' + waitedMs + 'ms')
    assert.equal(verifyBackupFile(waited.file).ok, true)
    assert.equal(store.verifyIntegrity().ok, true)
    for (const row of store.listBackups()) assert.equal(row.verified, true)
    store.close(); store = null
    store2 = openShellDockStore({ dataDir: dir2, clock: makeClock() })
    fs.writeFileSync(path.join(dir2, 'backups'), 'not a directory')
    assert.throws(() => store2.backup(), e => e instanceof ShellDockStorageError && e.code === 'BACKUP_WRITE_FAILED' && /磁盘|权限/.test(e.message))
    assert.deepEqual(fs.readdirSync(dir2).filter(name => name.includes('.partial-') || name.startsWith('shelldock-')), [])
    fs.rmSync(path.join(dir2, 'backups'), { force: true })
    const ok = store2.backup()
    assert.equal(verifyBackupFile(ok.file).ok, true)
    store2.close(); store2 = null
  } finally {
    try { store?.close() } catch {}
    try { store2?.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir2, { recursive: true, force: true })
  }
})

test('parallel backups from independent worker threads do not collide or corrupt', async () => {
  const dir = temp()
  try {
    const seed = openShellDockStore({ dataDir: dir, clock: makeClock() })
    seed.saveSettings({ 'layout.showGrid': false }, 0)
    seed.storeArchive({ id: 'seed', kind: 'file', title: 'seed', data: crypto.randomBytes(CHUNK_SIZE * 2 + 10) })
    seed.close()
    const workerScript = [
      "const { parentPort, workerData } = require('node:worker_threads');",
      '(async () => {',
      '  try {',
      '    const storage = await import(workerData.moduleUrl);',
      '    const store = storage.openShellDockStore({ dataDir: workerData.dir, retryBaseMs: 15, maxRetries: 15, busyTimeoutMs: 8000 });',
      '    const out = store.backup();',
      '    const check = store.verifyFile(out.file);',
      '    store.close();',
      '    parentPort.postMessage({ ok: true, sha256: out.sha256, verified: check.ok });',
      '  } catch (error) { parentPort.postMessage({ ok: false, code: error && error.code, message: String(error && error.message) }); }',
      '})();',
    ].join('\n')
    const moduleUrl = new URL('../src/host/storage.js', import.meta.url).href
    const runWorker = () => new Promise((resolve, reject) => { const w = new Worker(workerScript, { eval: true, workerData: { moduleUrl, dir } }); w.once('message', resolve); w.once('error', reject) })
    const results = await Promise.all([runWorker(), runWorker(), runWorker()])
    for (const r of results) assert.equal(r.ok, true, JSON.stringify(r))
    for (const r of results) assert.equal(r.verified, true)
    const store = openShellDockStore({ dataDir: dir })
    const backups = store.listBackups()
    assert.ok(backups.length >= 1)
    assert.ok(backups.length <= 3)
    for (const row of backups) assert.equal(row.verified, true)
    for (const r of results) assert.ok(backups.some(row => row.sha256 === r.sha256))
    assert.equal(store.verifyIntegrity().ok, true)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter(name => !name.endsWith('.sqlite')), [])
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('pruneBackups and removeBackup honour retention, invalid files and missing ids', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const b1 = store.backup()
    store.saveSettings({ 'layout.showGrid': true }, 1)
    const b2 = store.backup()
    store.saveLayout({ ...DEFAULT_LAYOUT, leftWidth: 300, rightWidth: 600, monitorHeight: 200, terminalHeight: 400 }, 0)
    const b3 = store.backup()
    assert.equal(new Set([b1.id, b2.id, b3.id]).size, 3)
    assert.throws(() => store.pruneBackups({ keep: 0 }), e => e.code === 'INVALID_PRUNE_OPTIONS')
    assert.throws(() => store.pruneBackups({ keep: 1.5 }), e => e.code === 'INVALID_PRUNE_OPTIONS')
    const first = store.pruneBackups({ keep: 2 })
    assert.deepEqual(first.removed.map(r => r.id), [b1.id])
    assert.equal(first.removed[0].reason, 'retention')
    assert.equal(first.removed[0].fileRemoved, true)
    assert.equal(fs.existsSync(b1.file), false)
    assert.deepEqual(first.kept, [b3.id, b2.id])
    assert.ok(first.reclaimedBlobs > 0)
    assert.equal(store.listBackups().length, 2)
    fs.writeFileSync(b2.file, 'corrupted backup')
    const keepInvalid = store.pruneBackups({ keep: 1, removeInvalid: false })
    assert.deepEqual(keepInvalid.removed, [])
    assert.deepEqual(keepInvalid.kept, [b3.id])
    assert.deepEqual(keepInvalid.invalidKept, [b2.id])
    assert.equal(fs.existsSync(b2.file), true)
    const second = store.pruneBackups({ keep: 1 })
    assert.deepEqual(second.removed.map(r => [r.id, r.reason, r.fileRemoved]), [[b2.id, 'invalid', true]])
    assert.equal(fs.existsSync(b2.file), false)
    assert.deepEqual(store.listBackups().map(r => r.id), [b3.id])
    const removed = store.removeBackup(b3.id)
    assert.equal(removed.deletedFile, true)
    assert.ok(removed.reclaimedBlobs > 0)
    assert.equal(fs.existsSync(b3.file), false)
    assert.equal(store.listBackups().length, 0)
    assert.throws(() => store.removeBackup(b3.id), e => e.code === 'BACKUP_NOT_FOUND')
    assert.throws(() => store.readBackup(b3.id), e => e.code === 'BACKUP_NOT_FOUND')
    assert.equal(store.verifyIntegrity().ok, true)
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
