import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openShellDockStore, resolveDataDir, restoreLatestValidBackup, verifyBackupFile, DB_FILE, SCHEMA_VERSION, DEFAULT_LAYOUT, validateLayout } from '../src/host/storage.js'

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-storage-'))
const clocks = () => { let n = 0; return () => new Date(Date.UTC(2026, 10, 1, 0, 0, n++)) }

test('default store is isolated under DSH home; an explicit data directory is used verbatim', () => {
  const home = path.resolve('profile')
  const custom = path.resolve('custom')
  assert.equal(resolveDataDir({ DSH_HOME: home }), path.join(home, 'data', 'shelldock', 'store'))
  assert.equal(resolveDataDir({ DSH_HOME: home, SHELLDOCK_DATA_DIR: custom }), custom)
})

test('layout accepts only current tools, panel dimensions and visibility flags', () => {
  assert.deepEqual(validateLayout({}), { leftWidth: 224, dockWidth: 380, terminalHeight: 360, activeTool: 'files', dockHidden: false, leftHidden: false })
  for (const activeTool of ['files', 'transfers', 'processes', 'network', 'commands']) {
    assert.deepEqual(validateLayout({ activeTool }), { ...DEFAULT_LAYOUT, activeTool })
  }
  for (const [key, min, max] of [['leftWidth', 180, 360], ['dockWidth', 280, 640], ['terminalHeight', 180, 1600]]) {
    for (const value of [min, max]) assert.equal(validateLayout({ [key]: value })[key], value)
    for (const bad of [min - 1, max + 1, min + 0.5, null, String(min)]) assert.throws(() => validateLayout({ [key]: bad }), { code: 'INVALID_LAYOUT' })
  }
  for (const bad of [{ leftHidden: 0 }, { dockHidden: 'true' }, { activeTool: 'tunnels' }, { activeTool: ['files'] }, { toolsCollapsed: true }, { slots: {} }, { rightWidth: 400 }]) {
    assert.throws(() => validateLayout(bad), { code: 'INVALID_LAYOUT' })
  }
})

test('unsupported layout is reset once on reopen without changing other data or breaking backups', () => {
  const dir = temp()
  let store
  try {
    store = openShellDockStore({ dataDir: dir })
    const settings = store.saveSettings({ 'layout.showGrid': false }, 0)
    store.db.prepare('UPDATE layout SET value_json=?,revision=5 WHERE id=1').run(JSON.stringify({ leftWidth: 330, rightWidth: 590, slots: {} }))
    store.close()
    store = openShellDockStore({ dataDir: dir })
    assert.deepEqual(store.layoutSnapshot(), { revision: 6, value: DEFAULT_LAYOUT, warnings: [] })
    assert.deepEqual(store.settingsSnapshot().values, settings.values)
    assert.equal(verifyBackupFile(store.backup().file).ok, true)
    store.close()
    store = openShellDockStore({ dataDir: dir })
    assert.equal(store.layoutSnapshot().revision, 6)
  } finally { store?.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a refused layout reset does not quarantine the rest of the store', () => {
  const dir = temp()
  let store
  try {
    store = openShellDockStore({ dataDir: dir })
    store.db.prepare('UPDATE layout SET value_json=? WHERE id=1').run(JSON.stringify({ slots: {} }))
    store.db.exec("CREATE TRIGGER deny_reset BEFORE UPDATE ON layout BEGIN SELECT RAISE(ABORT, 'read only'); END")
    store.close()
    store = null
    assert.throws(() => openShellDockStore({ dataDir: dir }), { code: 'LAYOUT_RESET_FAILED' })
    assert.equal(fs.existsSync(path.join(dir, DB_FILE)), true)
    assert.equal(fs.existsSync(path.join(dir, 'quarantine')), false)
  } finally { store?.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Quiet Harbor preserves saved panel dimensions, visibility and revisions across restarts', () => {
  const dir = temp()
  let store
  try {
    store = openShellDockStore({ dataDir: dir })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const layout = { ...DEFAULT_LAYOUT, dockHidden: true, leftHidden: true, leftWidth: 317, dockWidth: 400, terminalHeight: 630 }
    store.saveLayout(layout, 0)
    store.close()
    store = openShellDockStore({ dataDir: dir })
    assert.deepEqual(store.layoutSnapshot(), { revision: 1, value: layout, warnings: [] })
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    assert.throws(() => store.saveLayout(DEFAULT_LAYOUT, 0), { code: 'REVISION_CONFLICT' })
    const saved = store.saveLayout({ ...DEFAULT_LAYOUT, leftWidth: 312 }, 1)
    store.close()
    store = openShellDockStore({ dataDir: dir })
    assert.deepEqual(store.layoutSnapshot(), { ...saved, warnings: [] })
  } finally { store?.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('fresh SQLite store seeds defaults, persists settings/layout and keeps CAS revisions', () => {
  const dir = temp()
  try {
    let store = openShellDockStore({ dataDir: dir, clock: clocks() })
    assert.equal(SCHEMA_VERSION, 4)
    assert.equal(DB_FILE, 'shelldock.db')
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
    assert.equal(store.meta('schema_version'), String(SCHEMA_VERSION))
    const tables = new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    for (const table of ['folders', 'hosts', 'known_hosts', 'audit_log', 'workspace_mappings', 'workspace_pending', 'workspace_sync', 'workspace_backups', 'workspace_backup_parts']) assert.ok(tables.has(table), table)
    assert.ok(store.db.prepare('PRAGMA table_info(hosts)').all().some(row => row.name === 'options_json'))
    assert.deepEqual(store.listBackups(), [])
    assert.equal(store.settingsSnapshot().revision, 0)
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], true)
    assert.deepEqual(store.layoutSnapshot().value, DEFAULT_LAYOUT)
    const saved = store.saveSettings({ 'layout.showGrid': false, 'monitor.refreshMs': 1000 }, 0)
    assert.equal(saved.revision, 1)
    assert.throws(() => store.saveSettings({ 'layout.showGrid': true }, 0), e => e.code === 'REVISION_CONFLICT')
    const layout = store.saveLayout({ ...DEFAULT_LAYOUT, leftWidth: 340, activeTool: 'network' }, 0)
    assert.equal(layout.revision, 1)
    assert.throws(() => store.saveLayout({ ...DEFAULT_LAYOUT, leftWidth: 9999 }, 1), e => e.code === 'INVALID_LAYOUT')
    assert.equal(store.layoutSnapshot().value.leftWidth, 340)
    store.close()
    store = openShellDockStore({ dataDir: dir, clock: clocks() })
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    assert.equal(store.settingsSnapshot().revision, 1)
    assert.equal(store.layoutSnapshot().value.activeTool, 'network')
    assert.equal(store.layoutSnapshot().revision, 1)
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('injected transaction failure rolls back values, blobs and revisions', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir, clock: clocks() })
    store.failNext('settings-save')
    assert.throws(() => store.saveSettings({ 'layout.showGrid': false }, 0), e => e.code === 'INJECTED_FAILURE')
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], true)
    assert.equal(store.settingsSnapshot().revision, 0)
    store.failNext('archive-save')
    assert.throws(() => store.storeArchive({ id: 'rollback.bin', kind: 'theme', data: Buffer.alloc(70000, 7) }), e => e.code === 'INJECTED_FAILURE')
    assert.deepEqual(store.listArchives(), [])
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('content archives roundtrip across chunks, detect tampering and prune only old synced revisions', () => {
  const dir = temp()
  try {
    const store = openShellDockStore({ dataDir: dir, clock: clocks(), chunkSize: 65536 })
    const data = crypto.randomBytes(160000)
    const a = store.storeArchive({ id: 'theme.one', kind: 'theme', title: 'Theme', data, state: 'synced' })
    assert.equal(a.version, 1)
    assert.equal(a.sha256, sha(data))
    const blobCount = store.db.prepare('SELECT count(*) AS n FROM blobs').get().n
    assert.equal(blobCount, 3)
    assert.deepEqual(store.readArchive('theme.one').data, data)
    const v2 = store.storeArchive({ id: 'theme.one', kind: 'theme', data, state: 'synced' })
    assert.equal(v2.version, 2)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM blobs').get().n, blobCount)
    assert.equal(store.storeArchive({ id: 'theme.one', kind: 'theme', data: Buffer.alloc(0), state: 'conflict' }).version, 3)
    assert.deepEqual(store.readArchive('theme.one', 3).data, Buffer.alloc(0))
    assert.throws(() => store.storeArchive({ id: 'theme.one', kind: 'role', data: Buffer.from('x') }), e => e.code === 'ARCHIVE_KIND_CONFLICT')
    const pruned = store.pruneSyncedArchives('theme.one')
    assert.equal(pruned.removedRevisions, 1)
    assert.throws(() => store.readArchive('theme.one', 1), e => e.code === 'ARCHIVE_NOT_FOUND')
    assert.equal(store.readArchive('theme.one', 2).data.length, data.length)
    assert.equal(store.readArchive('theme.one', 3).data.length, 0)
    store.db.prepare('UPDATE blobs SET data=? WHERE hash=?').run(Buffer.from('tampered'), sha(data.subarray(0, 65536)))
    assert.throws(() => store.readArchive('theme.one', 2), e => e.code === 'ARCHIVE_CORRUPT')
    const removed = store.deleteArchive('theme.one')
    assert.equal(removed.deletedArchives, 1)
    assert.equal(removed.reclaimedBlobs, 4)
    const before = store.db.prepare('PRAGMA freelist_count').get().freelist_count
    assert.ok(before > 0)
    assert.equal(store.compact().after, 0)
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('backup verifies, corrupt primary is quarantined and restore uses a verified snapshot', () => {
  const dir = temp()
  try {
    let store = openShellDockStore({ dataDir: dir, clock: clocks() })
    store.saveSettings({ 'layout.showGrid': false, 'terminal.copyOnSelect': true }, 0)
    const backup = store.backup()
    assert.equal(backup.sha256, sha(fs.readFileSync(backup.file)))
    assert.equal(verifyBackupFile(backup.file).ok, true)
    assert.equal(store.readBackup(backup.id).data.equals(fs.readFileSync(backup.file)), true)
    assert.equal(store.listBackups()[0].verified, true)
    store.close()
    const main = path.join(dir, DB_FILE)
    const original = fs.readFileSync(main)
    const corruptBytes = Buffer.from('definitely not a SQLite database')
    fs.writeFileSync(main, corruptBytes)
    let quarantineDir
    assert.throws(() => openShellDockStore({ dataDir: dir }), e => e.code === 'STORE_CORRUPT' && (quarantineDir = e.quarantineDir) && fs.existsSync(e.quarantineDir))
    assert.ok(fs.existsSync(path.join(dir, 'recovery-required.json')))
    assert.ok(!fs.existsSync(main))
    const corruptHash = sha(fs.readFileSync(path.join(quarantineDir, DB_FILE)))
    assert.equal(corruptHash, sha(corruptBytes))
    assert.throws(() => openShellDockStore({ dataDir: dir }), e => e.code === 'RECOVERY_REQUIRED')
    assert.ok(!fs.existsSync(main))
    assert.equal(sha(fs.readFileSync(path.join(quarantineDir, DB_FILE))), corruptHash)
    const restored = restoreLatestValidBackup({ dataDir: dir })
    assert.equal(restored.sha256, backup.sha256)
    assert.ok(!fs.existsSync(path.join(dir, 'recovery-required.json')))
    assert.ok(original.length > 0)
    assert.equal(sha(fs.readFileSync(main)), backup.sha256)
    store = openShellDockStore({ dataDir: dir, clock: clocks() })
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    assert.equal(store.settingsSnapshot().values['terminal.copyOnSelect'], true)
    store.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('invalid recovery candidates leave the primary untouched and the newest valid matches', () => {
  const dir = temp()
  try {
    let store = openShellDockStore({ dataDir: dir, clock: clocks(), retryBaseMs: 1 })
    store.saveSettings({ 'layout.showGrid': false }, 0)
    const first = store.backup()
    store.saveSettings({ 'layout.showGrid': true }, 1)
    const second = store.backup()
    store.close()
    fs.writeFileSync(second.file, 'truncated backup')
    const main = path.join(dir, DB_FILE)
    const primaryHash = sha(fs.readFileSync(main))
    const restored = restoreLatestValidBackup({ dataDir: dir })
    assert.equal(restored.sha256, first.sha256)
    store = openShellDockStore({ dataDir: dir })
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    store.close()
    fs.rmSync(first.file)
    fs.rmSync(main)
    const old = fs.readFileSync(path.join(dir, 'backups', path.basename(second.file)))
    fs.rmSync(path.join(dir, 'backups'), { recursive: true, force: true })
    fs.writeFileSync(main, old)
    assert.throws(() => restoreLatestValidBackup({ dataDir: dir }), e => e.code === 'BACKUP_NOT_FOUND')
    assert.equal(sha(fs.readFileSync(main)), sha(old))
    assert.notEqual(primaryHash, sha(old))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('newer schema is rejected without editing its bytes', () => {
  const dir = temp()
  try {
    const db = new DatabaseSync(path.join(dir, DB_FILE))
    db.exec("PRAGMA user_version = 99; CREATE TABLE future_data (x TEXT); INSERT INTO future_data VALUES ('keep');")
    db.close()
    const file = path.join(dir, DB_FILE)
    const before = sha(fs.readFileSync(file))
    assert.throws(() => openShellDockStore({ dataDir: dir }), e => e.code === 'SCHEMA_TOO_NEW' && e.found === 99)
    assert.equal(sha(fs.readFileSync(file)), before)
    assert.ok(!fs.existsSync(path.join(dir, 'quarantine')))
    assert.ok(!fs.existsSync(path.join(dir, 'recovery-required.json')))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('two handles see committed revisions and a busy writer yields STORE_BUSY-compatible error', () => {
  const dir = temp()
  try {
    const a = openShellDockStore({ dataDir: dir, busyTimeoutMs: 20, maxRetries: 0, retryBaseMs: 1 })
    const b = openShellDockStore({ dataDir: dir, busyTimeoutMs: 20, maxRetries: 0, retryBaseMs: 1 })
    a.saveSettings({ 'terminal.copyOnSelect': true }, 0)
    assert.equal(b.settingsSnapshot().revision, 1)
    const blocker = new DatabaseSync(path.join(dir, DB_FILE))
    blocker.exec('BEGIN IMMEDIATE')
    assert.throws(() => b.saveSettings({ 'terminal.copyOnSelect': false }, 1), e => [5, 6].includes(e.errcode & 0xff) || /locked|busy/i.test(e.message))
    blocker.exec('ROLLBACK'); blocker.close()
    assert.equal(a.settingsSnapshot().values['terminal.copyOnSelect'], true)
    assert.equal(b.saveSettings({ 'terminal.copyOnSelect': false }, 1).revision, 2)
    assert.equal(a.settingsSnapshot().revision, 2)
    a.close(); b.close()
    assert.ok(fs.existsSync(path.join(dir, DB_FILE)))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
