import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  openShellDockStore, restoreLatestValidBackup, verifyBackupFile,
  ShellDockStorageError, SchemaTooNewError, CorruptStoreError,
  DB_FILE, CHUNK_SIZE, SCHEMA_VERSION, DEFAULT_LAYOUT,
} from '../src/host/storage.js'
import { SETTINGS } from '../src/shared/settings.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MODULE_URL = pathToFileURL(path.resolve(HERE, '../src/host/storage.js')).href
const sha = value => crypto.createHash('sha256').update(value).digest('hex')
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-set10-'))
const clocks = () => { let tick = 0; return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)) }
const readBuffer = file => fs.readFileSync(file)
const dbFile = dir => path.join(dir, DB_FILE)
// On Windows a just-closed SQLite handle can stay locked for a moment inside the test process. Do not turn that OS cleanup race into a product-test failure: let a detached helper finish cleanup after this process exits.
function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
    const code = `setTimeout(() => { try { require('fs').rmSync(${JSON.stringify(dir)}, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) } catch {} }, 2000).unref()`
    const helper = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore' }); helper.unref()
  }
}
const hasBytes = (file, marker) => fs.existsSync(file) && readBuffer(file).includes(Buffer.from(marker))
const walBytes = dir => { try { return fs.statSync(dbFile(dir) + '-wal').size } catch { return 0 } }

// Historical on-disk formats used only to construct migration fixtures. They are intentionally
// independent of the current schema so a later schema edit cannot silently rewrite this fixture.
const V1_SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE layout (id INTEGER PRIMARY KEY CHECK(id = 1), value_json TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE blobs (hash TEXT PRIMARY KEY CHECK(length(hash) = 64), size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), data BLOB NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE archives (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE archive_revisions (archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE, version INTEGER NOT NULL, whole_sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','synced','conflict','failed_rollback')), created_at TEXT NOT NULL, PRIMARY KEY(archive_id, version));
CREATE TABLE archive_parts (archive_id TEXT NOT NULL, version INTEGER NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(archive_id, version, seq), FOREIGN KEY(archive_id, version) REFERENCES archive_revisions(archive_id, version) ON DELETE CASCADE);
CREATE TABLE backup_records (id TEXT PRIMARY KEY, file_name TEXT NOT NULL, whole_sha256 TEXT NOT NULL UNIQUE, size_bytes INTEGER NOT NULL, schema_version INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE backup_parts (backup_id TEXT NOT NULL REFERENCES backup_records(id) ON DELETE CASCADE, seq INTEGER NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(backup_id, seq));
`
const V2_ADDITIONS = `
CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, parent_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE hosts (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), username TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', folder_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, auth_type TEXT NOT NULL CHECK(auth_type IN ('password','privateKey')), private_key_path TEXT, last_connect_at TEXT, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE known_hosts (address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), algorithm TEXT NOT NULL, fingerprint TEXT NOT NULL, first_seen_at TEXT NOT NULL, PRIMARY KEY(address,port));
CREATE INDEX hosts_folder_order ON hosts(folder_id, deleted_at, sort_order, created_at, id);
CREATE INDEX folders_parent_order ON folders(parent_id, deleted_at, sort_order, created_at, id);
`
const OLD_THEME = Buffer.concat([Buffer.alloc(CHUNK_SIZE, 0x41), Buffer.from('schema-v1-theme-tail')])
const OLD_LAYOUT = { leftWidth: 360, rightWidth: 640, monitorHeight: 300, terminalHeight: 500, activeTool: 'network' }
const STAMP = '2025-11-02T03:04:05.000Z'

function seedV1(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(dbFile(dir))
  db.exec(V1_SCHEMA)
  const put = db.prepare('INSERT INTO meta(key,value) VALUES(?,?)')
  put.run('application', 'shelldock'); put.run('schema_version', '1'); put.run('created_at', STAMP)
  put.run('settings_revision', '2'); put.run('layout_revision', '2')
  const setting = db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)')
  for (const item of SETTINGS) {
    const value = item.key === 'layout.showGrid' ? false : item.key === 'terminal.copyOnSelect' ? true : item.defaultValue
    setting.run(item.key, JSON.stringify(value), STAMP)
  }
  db.prepare('INSERT INTO layout(id,value_json,revision) VALUES(1,?,2)').run(JSON.stringify(OLD_LAYOUT))
  const addBlob = db.prepare('INSERT INTO blobs(hash,size_bytes,data,created_at) VALUES(?,?,?,?)')
  const addPart = db.prepare('INSERT INTO archive_parts(archive_id,version,seq,hash,size_bytes) VALUES(?,?,?,?,?)')
  db.prepare('INSERT INTO archives(id,kind,title,created_at) VALUES(?,?,?,?)').run('old.theme', 'theme', 'Old theme', STAMP)
  const whole = sha(OLD_THEME)
  db.prepare('INSERT INTO archive_revisions(archive_id,version,whole_sha256,size_bytes,state,created_at) VALUES(?,?,?,?,?,?)').run('old.theme', 1, whole, OLD_THEME.length, 'synced', STAMP)
  let seq = 0
  for (let offset = 0; offset < OLD_THEME.length; offset += CHUNK_SIZE, seq++) {
    const part = OLD_THEME.subarray(offset, offset + CHUNK_SIZE); const hash = sha(part)
    addBlob.run(hash, part.length, part, STAMP); addPart.run('old.theme', 1, seq, hash, part.length)
  }
  db.prepare('PRAGMA user_version = 1').run()
  db.close()
}

function raw(dir, fn) {
  const db = new DatabaseSync(dbFile(dir), { readOnly: true })
  try { return fn(db) } finally { db.close() }
}

function assertV1Intact(dir) {
  raw(dir, db => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
    for (const absent of ['folders', 'hosts', 'known_hosts', 'legacy_imports', 'audit_log']) assert.equal(tables.includes(absent), false, absent + ' must not survive rollback')
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r => [r.key, r.value]))
    assert.equal(meta.application, 'shelldock'); assert.equal(meta.schema_version, '1'); assert.equal(meta.settings_revision, '2')
    assert.equal(meta.connections_created_at, undefined); assert.equal(meta.feature_schema_version, undefined)
    const settings = Object.fromEntries(db.prepare('SELECT key,value_json FROM settings').all().map(r => [r.key, JSON.parse(r.value_json)]))
    for (const item of SETTINGS) {
      const expected = item.key === 'layout.showGrid' ? false : item.key === 'terminal.copyOnSelect' ? true : item.defaultValue
      assert.deepEqual(settings[item.key], expected, item.key)
    }
    assert.equal(Object.keys(settings).length, SETTINGS.length)
    const layout = db.prepare('SELECT value_json,revision FROM layout WHERE id=1').get()
    assert.deepEqual(JSON.parse(layout.value_json), OLD_LAYOUT); assert.equal(layout.revision, 2)
    const rev = db.prepare('SELECT * FROM archive_revisions WHERE archive_id=?').all('old.theme')
    assert.equal(rev.length, 1); assert.equal(rev[0].version, 1); assert.equal(Buffer.compare(Buffer.from(rev[0].whole_sha256), Buffer.from(sha(OLD_THEME))), 0)
    const chunks = db.prepare('SELECT b.data FROM archive_parts p JOIN blobs b ON b.hash=p.hash WHERE p.archive_id=? ORDER BY p.seq').all('old.theme').map(r => Buffer.from(r.data))
    assert.equal(Buffer.concat(chunks).equals(OLD_THEME), true)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM archives').get().n, 1)
  })
}

function sessionArtifacts(dir) {
  return fs.readdirSync(dir).filter(n => /restore-tmp|restore-|legacy-import|partial|\.tmp$/i.test(n) && n !== 'backups')
}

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

test('SET-10/2 previous v1 schema upgrades in place, keeps old data, and legacy cleanup retry imports/cleans once', () => {
  const dir = temp(); const clock = clocks()
  try {
    seedV1(dir)
    let store = openShellDockStore({ dataDir: dir, clock })
    assert.equal(SCHEMA_VERSION, 3)
    raw(dir, db => {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
      for (const name of ['folders', 'hosts', 'known_hosts', 'legacy_imports', 'audit_log']) assert.equal(tables.has(name), true, name)
      assert.equal(db.prepare('PRAGMA table_info(hosts)').all().some(c => c.name === 'options_json'), true)
      const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r => [r.key, r.value]))
      assert.equal(meta.application, 'shelldock'); assert.equal(meta.schema_version, '3'); assert.equal(meta.settings_revision, '2')
      assert.equal(typeof meta.connections_created_at, 'string'); assert.equal(typeof meta.feature_schema_version, 'string')
    })
    assert.equal(store.settingsSnapshot().revision, 2)
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    assert.equal(store.settingsSnapshot().values['terminal.copyOnSelect'], true)
    assert.deepEqual(store.layoutSnapshot(), { value: { ...DEFAULT_LAYOUT, ...OLD_LAYOUT, slots: { ...DEFAULT_LAYOUT.slots, tools: 'bottom' }, toolsDockWidth: 460 }, revision: 2, warnings: [] })
    assert.equal(store.readArchive('old.theme').data.equals(OLD_THEME), true)
    assert.equal(store.listArchives().length, 1)
    const backupsDir = path.join(dir, 'backups')
    const migrationBackups = () => fs.readdirSync(backupsDir).filter(n => n.startsWith('shelldock-pre-migration-v1-')).sort()
    let snapshots = migrationBackups(); assert.equal(snapshots.length, 1)
    const pre = verifyBackupFile(path.join(backupsDir, snapshots[0]))
    assert.equal(pre.ok, true, pre.reason); assert.equal(pre.schemaVersion, 1)
    assert.equal(hasBytes(path.join(backupsDir, snapshots[0]), 'folders'), false, 'migration copy is the historical schema, not a fresh v3 clone')
    const connectionsCreatedAt = store.meta('connections_created_at')

    const legacyDir = path.join(dir, 'legacy')
    fs.mkdirSync(path.join(legacyDir, 'drafts'), { recursive: true })
    const legacyFiles = {
      'settings.json': Buffer.from(JSON.stringify({ settings: { 'layout.showGrid': false, 'terminal.copyOnSelect': false } })),
      'drafts/plan.txt': Buffer.from('旧草稿：离线记录\noffline draft line two\n'),
      'history.txt': Buffer.from('pwd\nls -la\ncat notes.txt\n'),
    }
    for (const [name, bytes] of Object.entries(legacyFiles)) fs.writeFileSync(path.join(legacyDir, name), bytes)

    store.failNext('legacy-cleanup')
    let failure
    assert.throws(() => store.importLegacy({ dir: legacyDir }), e => { failure = e; return e.code === 'INJECTED_FAILURE' && e.committed === true })
    assert.ok(failure.importId); assert.equal(failure.sources.length, 3)
    const batchId = failure.importId
    const importedRows = store.listLegacyImports().filter(r => r.batchId === batchId)
    assert.equal(importedRows.length, 3); assert.equal(importedRows.every(r => r.status === 'imported'), true)
    for (const [name, bytes] of Object.entries(legacyFiles)) {
      assert.equal(fs.existsSync(path.join(legacyDir, name)), true, 'source remains on cleanup fault: ' + name)
      assert.equal(sha(fs.readFileSync(path.join(legacyDir, name))), sha(bytes))
    }
    const archiveRoot = path.join(dir, 'legacy-archive', batchId)
    assert.equal(fs.existsSync(archiveRoot), false, 'cleanup fault happens before moving any source')
    const archivedOnce = store.listArchives()
    assert.equal(archivedOnce.length, 3)
    assert.equal(store.settingsSnapshot().revision, 3)
    assert.equal(store.settingsSnapshot().values['terminal.copyOnSelect'], false)

    const retry = store.cleanupLegacyImport(batchId, { dir: legacyDir })
    assert.deepEqual(retry.cleaned.sort(), Object.keys(legacyFiles).sort())
    assert.equal(retry.importId, batchId); assert.equal(retry.archiveDir, archiveRoot); assert.deepEqual(retry.alreadyCleaned, []); assert.deepEqual(retry.missing, [])
    for (const [name, bytes] of Object.entries(legacyFiles)) {
      assert.equal(fs.existsSync(path.join(legacyDir, name)), false, 'original moved away: ' + name)
      const moved = path.join(archiveRoot, ...name.split('/'))
      assert.equal(fs.existsSync(moved), true); assert.equal(sha(fs.readFileSync(moved)), sha(bytes), 'archived source is the same ordinary file content: ' + name)
    }
    assert.equal(store.listLegacyImports().filter(r => r.batchId === batchId).every(r => r.status === 'cleaned' && r.cleanedAt), true)
    assert.deepEqual(store.listArchives(), archivedOnce, 'cleanup alone neither reimports nor adds revisions')

    const again = store.cleanupLegacyImport(batchId, { dir: legacyDir })
    assert.deepEqual(again.cleaned, []); assert.deepEqual(again.alreadyCleaned.sort(), Object.keys(legacyFiles).sort())
    assert.deepEqual(store.listArchives(), archivedOnce)
    for (const [name, bytes] of Object.entries(legacyFiles)) assert.equal(sha(fs.readFileSync(path.join(archiveRoot, ...name.split('/')))), sha(bytes))
    assert.equal(store.importLegacy({ dir: legacyDir }).status, 'nothing')

    const undo = store.restoreLegacySources(batchId)
    assert.equal(undo.restored.length, 3)
    const repeatImport = store.importLegacy({ dir: legacyDir })
    assert.equal(repeatImport.status, 'skipped'); assert.equal(repeatImport.importId, null)
    assert.equal(repeatImport.skipped.length, 3)
    assert.equal(repeatImport.skipped.every(s => s.reason === 'already-imported'), true)
    assert.deepEqual(store.listArchives(), archivedOnce, 're-import after restore is deduplicated by the ledger')
    assert.equal(store.verifyIntegrity().ok, true)
    store.close()
    snapshots = migrationBackups(); assert.equal(snapshots.length, 1)
    const beforeReopen = fs.readFileSync(dbFile(dir))
    store = openShellDockStore({ dataDir: dir, clock })
    assert.equal(store.meta('connections_created_at'), connectionsCreatedAt)
    assert.deepEqual(migrationBackups(), snapshots, 'already-v3 reopen does not create another migration snapshot')
    assert.equal(store.listArchives().length, 3)
    assert.equal(store.settingsSnapshot().revision, 3)
    assert.equal(store.readArchive('old.theme').data.equals(OLD_THEME), true)
    const legacyRows = store.db.prepare("SELECT kind, state, count(*) AS n FROM archive_revisions r JOIN archives a ON a.id=r.archive_id WHERE a.kind IN ('legacy-draft','legacy-history') GROUP BY kind, state ORDER BY kind").all()
    assert.deepEqual(legacyRows.map(r => [r.kind, r.state, Number(r.n)]), [['legacy-draft', 'pending', 1], ['legacy-history', 'pending', 1]])
    assert.equal(store.verifyIntegrity().ok, true)
    store.close(); store = null
    assert.equal(beforeReopen.length > 0, true)
  } finally {
    try { store?.close() } catch {}
    removeDir(dir)
  }
})

test('SET-10/2 v1/v2 migration and post-migration failures restore exact snapshots; retry succeeds once; newer schema is byte-untouched', () => {
  const dir1 = temp(); const dir2 = temp(); const dir4 = temp(); let store
  try {
    seedV1(dir1)
    const backupNames = d => fs.readdirSync(path.join(d, 'backups')).filter(n => n.endsWith('.sqlite')).sort()
    for (const [stage, count] of [['after-v2', 1], ['after-v3', 2]]) {
      assert.throws(() => openShellDockStore({ dataDir: dir1, clock: clocks(), migrationFault: stage }), e => e.code === 'INJECTED_FAILURE' && e.message.includes(stage))
      assertV1Intact(dir1)
      assert.equal(fs.existsSync(path.join(dir1, '-wal')), false)
      const names = backupNames(dir1); assert.equal(names.length, count)
      const snapshot = verifyBackupFile(path.join(dir1, 'backups', names[0]))
      assert.equal(snapshot.ok, true, snapshot.reason); assert.equal(snapshot.schemaVersion, 1)
      assert.equal(fs.existsSync(path.join(dir1, 'recovery-required.json')), false)
      assert.equal(fs.existsSync(path.join(dir1, 'quarantine')), false)
      assert.deepEqual(sessionArtifacts(dir1), [])
    }
    store = openShellDockStore({ dataDir: dir1, clock: clocks() })
    assert.equal(store.settingsSnapshot().values['terminal.copyOnSelect'], true)
    assert.equal(store.readArchive('old.theme').data.equals(OLD_THEME), true)
    assert.equal(store.verifyIntegrity().ok, true)
    store.close()
    const all = backupNames(dir1); assert.equal(all.length, 3)
    for (const name of all) { const v = verifyBackupFile(path.join(dir1, 'backups', name)); assert.equal(v.ok, true, v.reason); assert.equal(v.schemaVersion, 1) }
    const firstCreated = store = openShellDockStore({ dataDir: dir1, clock: clocks() })
    const created = store.meta('connections_created_at'); store.close(); store = null
    const migratedHash = sha(fs.readFileSync(dbFile(dir1)))
    store = openShellDockStore({ dataDir: dir1, clock: clocks() })
    assert.equal(store.meta('connections_created_at'), created)
    assert.equal(store.settingsSnapshot().revision, 2)
    assert.equal(store.layoutSnapshot().revision, 2)
    assert.equal(store.listArchives().length, 1)
    store.close(); store = null
    assert.equal(backupNames(dir1).length, 3, 'no snapshot on reopening an already migrated primary')
    raw(dir1, db => { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM archive_revisions').get().n, 1) })
    assert.equal(sha(fs.readFileSync(dbFile(dir1))), migratedHash, 'reopen is read-only for logical rows/file bytes')
    void firstCreated

    seedV1(dir2)
    const old = new DatabaseSync(dbFile(dir2))
    try {
      old.exec(V2_ADDITIONS)
      old.prepare('INSERT INTO folders(id,name,name_key,parent_id,sort_order,revision,created_at,updated_at,deleted_at) VALUES(?,?,?,?,?,?,?,?,NULL)').run('folder-old', 'Ops', 'ops', null, 0, 1, STAMP, STAMP)
      old.prepare('INSERT INTO hosts(id,name,name_key,address,port,username,note,folder_id,sort_order,auth_type,private_key_path,last_connect_at,revision,created_at,updated_at,deleted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)').run('host-old', 'Build box', 'build box', '192.0.2.10', 2222, 'ops', 'kept across migrations', 'folder-old', 3, 'privateKey', '~/.ssh/id_ed25519', null, 4, STAMP, STAMP)
      old.prepare("UPDATE meta SET value='2' WHERE key='schema_version'").run()
      old.exec('PRAGMA user_version = 2')
    } finally { old.close() }
    const assertV2 = () => raw(dir2, db => {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
      const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(r => [r.key, r.value]))
      assert.equal(meta.schema_version, '2'); assert.equal(meta.application, 'shelldock')
      assert.equal(db.prepare('PRAGMA table_info(hosts)').all().some(c => c.name === 'options_json'), false)
      const host = db.prepare('SELECT * FROM hosts WHERE id=?').get('host-old')
      assert.equal(host.name, 'Build box'); assert.equal(host.port, 2222); assert.equal(host.folder_id, 'folder-old'); assert.equal(host.note, 'kept across migrations'); assert.equal(host.revision, 4)
      assert.equal(db.prepare('SELECT name FROM folders WHERE id=?').get('folder-old').name, 'Ops')
      const rev = db.prepare('SELECT whole_sha256 FROM archive_revisions WHERE archive_id=?').get('old.theme')
      assert.equal(Buffer.compare(Buffer.from(rev.whole_sha256), Buffer.from(sha(OLD_THEME))), 0)
    })
    assertV2()
    assert.throws(() => openShellDockStore({ dataDir: dir2, clock: clocks(), migrationFault: 'after-v3' }), e => e.code === 'INJECTED_FAILURE' && e.message.includes('after-v3'))
    assertV2()
    assert.equal(fs.existsSync(path.join(dir2, 'quarantine')), false)
    assert.equal(fs.existsSync(path.join(dir2, 'recovery-required.json')), false)
    assert.equal(backupNames(dir2).length, 1)
    const v2pre = verifyBackupFile(path.join(dir2, 'backups', backupNames(dir2)[0])); assert.equal(v2pre.ok, true, v2pre.reason); assert.equal(v2pre.schemaVersion, 2)

    store = openShellDockStore({ dataDir: dir2, clock: clocks() })
    const host = store.db.prepare('SELECT * FROM hosts WHERE id=?').get('host-old')
    assert.equal(host.options_json, '{}'); assert.equal(host.note, 'kept across migrations'); assert.equal(host.port, 2222)
    assert.equal(store.readArchive('old.theme').data.equals(OLD_THEME), true)
    assert.equal(store.verifyIntegrity().ok, true)
    store.close(); store = null
    assert.equal(backupNames(dir2).length, 2)
    store = openShellDockStore({ dataDir: dir2, clock: clocks() })
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 3)
    assert.equal(store.db.prepare('SELECT options_json FROM hosts WHERE id=?').get('host-old').options_json, '{}')
    store.close(); store = null
    assert.equal(backupNames(dir2).length, 2, 'successful v2 migration and reopen leave exactly one new pre-migration snapshot')

    // A complete, valid future-version database (not merely a malformed v99 header file).
    fs.copyFileSync(dbFile(dir2), dbFile(dir4))
    const future = new DatabaseSync(dbFile(dir4))
    try {
      future.exec("CREATE TABLE future_only (id INTEGER PRIMARY KEY, note TEXT NOT NULL); INSERT INTO future_only(note) VALUES('must survive refusal'); PRAGMA user_version = 4; UPDATE meta SET value='4' WHERE key='schema_version';")
    } finally { future.close() }
    const futureHash = sha(fs.readFileSync(dbFile(dir4))); const futureEntries = fs.readdirSync(dir4).sort().filter(n => n !== 'shelldock.db-wal' && n !== 'shelldock.db-shm')
    assert.throws(() => openShellDockStore({ dataDir: dir4 }), e => e instanceof SchemaTooNewError && e.code === 'SCHEMA_TOO_NEW' && e.found === 4 && /4/.test(e.message) && /3/.test(e.message))
    assert.equal(sha(fs.readFileSync(dbFile(dir4))), futureHash, 'the future primary file itself is not rewritten')
    const futureAfter = fs.readdirSync(dir4).sort()
    assert.deepEqual(futureAfter.filter(n => n !== 'shelldock.db-wal' && n !== 'shelldock.db-shm'), futureEntries, 'no migration copy, quarantine or recovery marker was added')
    if (futureAfter.includes('shelldock.db-wal')) assert.equal(fs.statSync(dbFile(dir4) + '-wal').size, 0, 'a read-only probe cannot append WAL frames to the future database')
    // SQLite may leave its shared-memory index (-shm) after readOnly preflight; it is not part of the database and carries no durable rows.
    raw(dir4, db => { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4); assert.equal(db.prepare('SELECT note FROM future_only').get().note, 'must survive refusal') })
  } finally {
    try { store?.close() } catch {}
    for (const d of [dir1, dir2, dir4]) removeDir(d)
  }
})
