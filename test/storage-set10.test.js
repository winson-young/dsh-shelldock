import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openShellDockStore, SchemaTooNewError, DB_FILE, SCHEMA_VERSION } from '../src/host/storage.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MODULE_URL = pathToFileURL(path.resolve(HERE, '../src/host/storage.js')).href
const sha = value => crypto.createHash('sha256').update(value).digest('hex')
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-set10-'))
const clocks = () => { let tick = 0; return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)) }
const dbFile = dir => path.join(dir, DB_FILE)
// On Windows a just-closed SQLite handle can stay locked for a moment inside the test process. Do not turn that OS cleanup race into a product-test failure: let a detached helper finish cleanup after this process exits.
function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
    const code = `setTimeout(() => { try { require('fs').rmSync(${JSON.stringify(dir)}, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) } catch {} }, 2000).unref()`
    const helper = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore' }); helper.unref()
  }
}
const walBytes = dir => { try { return fs.statSync(dbFile(dir) + '-wal').size } catch { return 0 } }

test('SET-10/1 killed writer: committed WAL survives, multi-page uncommitted transaction disappears, copy also recovers', async () => {
  const dir = temp(); const copyDir = temp(); let child
  try {
    const childSource = [
      "(async () => {",
      "  const crypto = await import('node:crypto');",
      "  const { openShellDockStore } = await import(" + JSON.stringify(MODULE_URL) + ");",
      "  const store = openShellDockStore({ dataDir: process.env.SHELLDOCK_SET10_DIR });",
      "  store.db.exec('PRAGMA cache_size=16; PRAGMA cache_spill=ON; PRAGMA wal_autocheckpoint=0;');",
      "  store.saveSettings({ 'layout.showGrid': false }, 0);",
      "  store.storeArchive({ id: 'durable', kind: 'theme', title: 'committed before kill', data: Buffer.alloc(140000, 0x51), state: 'synced' });",
      "  store.db.exec('BEGIN IMMEDIATE');",
      "  store.db.prepare('UPDATE settings SET value_json=? WHERE key=?').run('true', 'layout.showGrid');",
      "  store.db.prepare('UPDATE meta SET value=? WHERE key=?').run('999', 'settings_revision');",
      "  store.db.prepare('INSERT INTO archives(id,kind,title,created_at) VALUES(?,?,?,?)').run('killed', 'theme', 'must roll back', new Date().toISOString());",
      "  const big = Buffer.alloc(3 * 1024 * 1024, 0x6b);",
      "  store.db.prepare('INSERT INTO blobs(hash,size_bytes,data,created_at) VALUES(?,?,?,?)').run(crypto.createHash('sha256').update(big).digest('hex'), big.length, big, new Date().toISOString());",
      "  process.stdout.write('READY' + String.fromCharCode(10));",
      "  setInterval(() => {}, 1000);",
      "})().catch(e => { console.error(e && e.stack || e); process.exit(2); });",
    ].join('\n')
    child = spawn(process.execPath, ['-e', childSource], { env: { ...process.env, SHELLDOCK_SET10_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
    await new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('child did not reach READY; stderr=' + stderr)), 20000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.stdout.on('data', chunk => { buf += chunk; if (buf.includes('READY')) { clearTimeout(timer); resolve() } })
      child.once('exit', (code, signal) => { if (!buf.includes('READY')) { clearTimeout(timer); reject(new Error('child exited before READY: ' + code + '/' + signal + ' ' + stderr)) } })
    })
    assert.equal(child.kill('SIGKILL'), true)
    const status = await exited
    assert.ok(status.signal === 'SIGKILL' || status.code !== 0, JSON.stringify(status))
    const walPath = dbFile(dir) + '-wal'
    assert.ok(fs.existsSync(walPath), 'WAL must contain the killed connection frames')
    const walSize = fs.statSync(walPath).size
    assert.ok(walSize > 2 * 1024 * 1024, 'uncommitted spill should leave a large WAL, got ' + walSize)
    for (const suffix of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) if (fs.existsSync(path.join(dir, suffix))) fs.copyFileSync(path.join(dir, suffix), path.join(copyDir, suffix))

    const check = (location, label) => {
      const store = openShellDockStore({ dataDir: location })
      try {
        assert.equal(store.settingsSnapshot().values['layout.showGrid'], false, label + ': WAL committed setting')
        assert.equal(store.settingsSnapshot().revision, 1, label + ': uncommitted revision discarded')
        const durable = store.readArchive('durable')
        assert.equal(durable.data.equals(Buffer.alloc(140000, 0x51)), true, label + ': committed archive')
        assert.throws(() => store.readArchive('killed'), e => e.code === 'ARCHIVE_NOT_FOUND')
        const uncommitted = crypto.createHash('sha256').update(Buffer.alloc(3 * 1024 * 1024, 0x6b)).digest('hex')
        assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM blobs WHERE hash=?').get(uncommitted).n, 0)
        assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE detail_json LIKE '%killed%'").get().n, 0)
        assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        assert.equal(store.verifyIntegrity().ok, true, label + ': current data verifies')
        store.close()
        assert.equal(walBytes(location), 0, label + ': checkpoint is truncated')
        const reopened = openShellDockStore({ dataDir: location })
        assert.equal(reopened.readArchive('durable').data.equals(Buffer.alloc(140000, 0x51)), true)
        assert.equal(reopened.settingsSnapshot().values['layout.showGrid'], false)
        assert.equal(reopened.verifyIntegrity().ok, true)
        reopened.close()
      } finally { if (!store.closed) store.close() }
    }
    check(dir, 'original')
    check(copyDir, 'WAL copy')
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    removeDir(dir); fs.rmSync(copyDir, { recursive: true, force: true })
  }
})

test('SET-10/1 busy, constraint, SQLITE_FULL and filesystem write failures are visible and do not report a save', () => {
  const dir = temp(); let store; let blocker
  try {
    const clock = clocks()
    store = openShellDockStore({ dataDir: dir, clock, busyTimeoutMs: 25, maxRetries: 0 })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const baselineAudit = store.listAudit().length
    blocker = new DatabaseSync(dbFile(dir))
    blocker.exec('BEGIN IMMEDIATE')
    for (const attempt of [
      () => store.saveSettings({ 'layout.showGrid': true }, 1),
      () => store.storeArchive({ id: 'busy-archive', kind: 'theme', title: 'must not appear', data: Buffer.alloc(99000, 0x42) }),
    ]) assert.throws(attempt, e => /busy|locked/i.test(String(e.message)) && e.code !== 'undefined')
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    assert.equal(store.settingsSnapshot().revision, 1)
    assert.equal(store.listAudit().length, baselineAudit)
    assert.equal(store.listArchives().some(a => a.id === 'busy-archive'), false)
    blocker.exec('ROLLBACK'); blocker.close(); blocker = null
    assert.equal(store.saveSettings({ 'layout.showGrid': true }, 1).revision, 2)

    // A real SQLite CHECK/trigger abort midway through writing all SETTINGS must roll back earlier rows/audit.
    store.db.exec("CREATE TRIGGER set10_abort BEFORE UPDATE OF value_json ON settings WHEN OLD.key='layout.showGrid' AND NEW.value_json='false' BEGIN SELECT RAISE(ABORT, 'injected check constraint'); END;")
    const auditBeforeConstraint = store.listAudit().length
    assert.throws(() => store.saveSettings({ 'layout.showGrid': false, 'terminal.copyOnSelect': true }, 2), /injected check constraint/)
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], true)
    assert.equal(store.settingsSnapshot().values['terminal.copyOnSelect'], false)
    assert.equal(store.settingsSnapshot().revision, 2)
    assert.equal(store.listAudit().length, auditBeforeConstraint)
    store.db.exec('DROP TRIGGER set10_abort')

    // Real SQLITE_FULL from SQLite's page limit, not a mocked store method.
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const pages = Number(store.db.prepare('PRAGMA page_count').get().page_count)
    const originalLimit = Number(store.db.prepare('PRAGMA max_page_count').get().max_page_count)
    assert.ok(originalLimit > pages)
    store.db.exec('PRAGMA max_page_count = ' + pages)
    const archivesBeforeFull = store.listArchives().length
    assert.throws(() => store.storeArchive({ id: 'too-big', kind: 'background', title: 'cannot fit', data: Buffer.alloc(1100000, 0x37) }), e => /database or disk is full/i.test(String(e.message)))
    assert.equal(store.listArchives().length, archivesBeforeFull)
    assert.equal(store.listArchives().some(a => a.id === 'too-big'), false)
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], true)
    assert.equal(store.settingsSnapshot().revision, 2)
    assert.equal(store.verifyIntegrity({ verifyBackupFiles: false }).ok, true)
    store.db.exec('PRAGMA max_page_count = ' + originalLimit)
    assert.equal(store.storeArchive({ id: 'fits-again', kind: 'background', title: 'after limit reset', data: Buffer.alloc(1100000, 0x38), state: 'pending' }).version, 1)

    // Filesystem rename permission error while publishing a snapshot: no partial file/record/audit is left.
    const backupsDir = path.join(dir, 'backups')
    const originalRename = fs.renameSync
    const beforeFiles = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).sort() : []
    const usageBefore = store.storageUsage()
    const auditFilesBefore = store.listAudit().length
    let denied = 0
    fs.renameSync = function (from, to) {
      if (typeof from === 'string' && from.includes('.partial-') && String(to).endsWith('.sqlite') && denied === 0) {
        denied++
        const error = new Error('EPERM: injected rename refusal after VACUUM INTO'); error.code = 'EPERM'; throw error
      }
      return originalRename.call(fs, from, to)
    }
    try {
      assert.throws(() => store.backup(), e => e.code === 'BACKUP_WRITE_FAILED' && /未留下半成品|文件系统错误/.test(e.message))
    } finally { fs.renameSync = originalRename }
    assert.equal(denied, 1)
    assert.deepEqual(fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).sort() : [], beforeFiles)
    assert.equal(store.storageUsage().backupRecords, usageBefore.backupRecords)
    assert.equal(store.listAudit().length, auditFilesBefore)
    assert.equal(store.verifyIntegrity().ok, true)
    store.close(); store = null
  } finally {
    try { blocker?.close() } catch {}
    try { store?.close() } catch {}
    removeDir(dir)
  }
})

test('SET-10/2 non-current databases are refused without changing data or creating recovery files', () => {
  for (const version of [0, 1, 2, 3, SCHEMA_VERSION + 1]) {
    const dir = temp()
    try {
      const store = openShellDockStore({ dataDir: dir })
      try { store.saveSettings({ 'layout.showGrid': false }, 0) } finally { store.close() }
      const file = dbFile(dir)
      const db = new DatabaseSync(file)
      try {
        db.exec(`PRAGMA user_version = ${version}`)
        db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(String(version))
      } finally { db.close() }

      const before = sha(fs.readFileSync(file))
      const open = () => openShellDockStore({ dataDir: dir })
      if (version > SCHEMA_VERSION) {
        assert.throws(open, e => e instanceof SchemaTooNewError && e.code === 'SCHEMA_TOO_NEW' && e.found === version)
      } else {
        assert.throws(open, { code: 'SCHEMA_UNSUPPORTED' })
      }
      assert.equal(sha(fs.readFileSync(file)), before, `schema ${version} was rewritten`)
      // SQLite may create a shared-memory index and an empty WAL during a read-only probe.
      assert.equal(walBytes(dir), 0)
      assert.deepEqual(fs.readdirSync(dir).filter(name => name !== DB_FILE + '-shm' && name !== DB_FILE + '-wal'), [DB_FILE])
    } finally { removeDir(dir) }
  }
})
