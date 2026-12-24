/** ShellDock's local SQLite store. No credentials or remote file bodies belong here. */
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { SETTINGS, DEFAULT_SETTINGS, validateSettingsPatch, sanitizePersistedSettings } from '../shared/settings.js'

export const SCHEMA_VERSION = 3
export const DB_FILE = 'shelldock.db'
export const CHUNK_SIZE = 64 * 1024
const RECOVERY_MARKER = 'recovery-required.json'
const ARCHIVE_STATES = new Set(['pending', 'synced', 'conflict', 'failed_rollback'])
const TOOL_MIN_WIDTH = Object.freeze({ files: 420, transfers: 360, tunnels: 340, processes: 320, network: 300, commands: 280 })
export const DEFAULT_LAYOUT = Object.freeze({ leftWidth: 280, rightWidth: 560, monitorHeight: 190, terminalHeight: 380, activeTool: 'files' })

export class ShellDockStorageError extends Error { constructor(code, message, options) { super(message, options); this.name = 'ShellDockStorageError'; this.code = code } }
export class SchemaTooNewError extends ShellDockStorageError { constructor(version) { super('SCHEMA_TOO_NEW', `shelldock.db 的 schema 版本 ${version} 高于本程序支持的 ${SCHEMA_VERSION}；已只读拒绝，不会改写`) ; this.found = version } }
export class CorruptStoreError extends ShellDockStorageError { constructor(quarantineDir, cause) { super('STORE_CORRUPT', 'shelldock.db 损坏或无法读取；已隔离保留现场，请从校验通过的备份恢复', { cause }); this.quarantineDir = quarantineDir } }
export class RecoveryRequiredError extends ShellDockStorageError { constructor(markerPath) { super('RECOVERY_REQUIRED', '检测到待恢复主库标记；ShellDock 不会自动重建空库，请先恢复校验通过的备份'); this.markerPath = markerPath } }

export function resolveDataDir(env = process.env) {
  if (env.SHELLDOCK_DATA_DIR && env.SHELLDOCK_DATA_DIR.trim()) return path.resolve(env.SHELLDOCK_DATA_DIR.trim())
  const configured = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh')
  const expanded = configured === '~' ? os.homedir() : configured.startsWith('~/') || configured.startsWith('~\\') ? path.join(os.homedir(), configured.slice(2)) : configured
  return path.resolve(path.join(expanded, 'data', 'shelldock'))
}
const now = clock => clock().toISOString()
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
function ignoreCode(fn, codes) { try { return fn() } catch (error) { if (!codes.includes(error?.code)) throw error } }
function secureFile(file, dir = false) { try { fs.chmodSync(file, dir ? 0o700 : 0o600) } catch (error) { if (!['ENOENT', 'EPERM', 'EINVAL', 'ENOTSUP'].includes(error?.code)) throw error } }
function ensurePrivateDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); secureFile(dir, true) }
function atomicWriteJson(file, value) { const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`; fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); secureFile(temp); fs.renameSync(temp, file) }
function isBusy(error) { return ([5, 6].includes(error?.errcode & 0xff) || /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(error?.message))) }
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS layout (id INTEGER PRIMARY KEY CHECK(id = 1), value_json TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY CHECK(length(hash) = 64), size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), data BLOB NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS archives (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS archive_revisions (archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE, version INTEGER NOT NULL, whole_sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','synced','conflict','failed_rollback')), created_at TEXT NOT NULL, PRIMARY KEY(archive_id, version));
CREATE TABLE IF NOT EXISTS archive_parts (archive_id TEXT NOT NULL, version INTEGER NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(archive_id, version, seq), FOREIGN KEY(archive_id, version) REFERENCES archive_revisions(archive_id, version) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS backup_records (id TEXT PRIMARY KEY, file_name TEXT NOT NULL, whole_sha256 TEXT NOT NULL UNIQUE, size_bytes INTEGER NOT NULL, schema_version INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS backup_parts (backup_id TEXT NOT NULL REFERENCES backup_records(id) ON DELETE CASCADE, seq INTEGER NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(backup_id, seq));
CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, parent_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS hosts (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), username TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', folder_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, auth_type TEXT NOT NULL CHECK(auth_type IN ('password','privateKey')), private_key_path TEXT, last_connect_at TEXT, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS known_hosts (address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), algorithm TEXT NOT NULL, fingerprint TEXT NOT NULL, first_seen_at TEXT NOT NULL, PRIMARY KEY(address,port));
CREATE INDEX IF NOT EXISTS hosts_folder_order ON hosts(folder_id, deleted_at, sort_order, created_at, id);
CREATE INDEX IF NOT EXISTS folders_parent_order ON folders(parent_id, deleted_at, sort_order, created_at, id);
`

// Version 2 adds the structured connection catalogue. Secrets never appear in these tables.
const MIGRATION_V2 = `
CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, parent_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS hosts (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), username TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', folder_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, auth_type TEXT NOT NULL CHECK(auth_type IN ('password','privateKey')), private_key_path TEXT, last_connect_at TEXT, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS known_hosts (address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), algorithm TEXT NOT NULL, fingerprint TEXT NOT NULL, first_seen_at TEXT NOT NULL, PRIMARY KEY(address,port));
CREATE INDEX IF NOT EXISTS hosts_folder_order ON hosts(folder_id, deleted_at, sort_order, created_at, id);
CREATE INDEX IF NOT EXISTS folders_parent_order ON folders(parent_id, deleted_at, sort_order, created_at, id);
`

// Version 3 adds non-secret, optional per-host connection overrides. Existing host rows inherit defaults.
const MIGRATION_V3 = `ALTER TABLE hosts ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}';`

export function validateLayout(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new ShellDockStorageError('INVALID_LAYOUT', '布局必须是对象')
  const bounds = { leftWidth: [240, 420], rightWidth: [280, 960], monitorHeight: [110, 640], terminalHeight: [300, 1600] }
  if (Object.keys(input).some(key => key !== 'activeTool' && !Object.hasOwn(bounds, key))) throw new ShellDockStorageError('INVALID_LAYOUT', '布局包含未知字段')
  const out = { ...DEFAULT_LAYOUT, ...input }
  for (const [key, [min, max]] of Object.entries(bounds)) { if (!Number.isInteger(out[key]) || out[key] < min || out[key] > max) throw new ShellDockStorageError('INVALID_LAYOUT', `${key} 必须在 ${min}..${max} 之间`) }
  if (!Object.hasOwn(TOOL_MIN_WIDTH, out.activeTool)) throw new ShellDockStorageError('INVALID_LAYOUT', 'activeTool 必须是六个工具页之一')
  return { leftWidth: out.leftWidth, rightWidth: out.rightWidth, monitorHeight: out.monitorHeight, terminalHeight: out.terminalHeight, activeTool: out.activeTool }
}

export function openShellDockStore(options = {}) {
  const dir = options.dataDir || resolveDataDir()
  ensurePrivateDir(dir)
  const dbPath = path.join(dir, DB_FILE)
  const marker = path.join(dir, RECOVERY_MARKER)
  if (fs.existsSync(marker)) throw new RecoveryRequiredError(marker)
  const existed = fs.existsSync(dbPath)
  let db
  try {
    if (existed) {
      // Read-only preflight: a database from a newer ShellDock must not be changed, even to set WAL mode.
      let probe
      try { probe = new DatabaseSync(dbPath, { readOnly: true }); probe.exec(`PRAGMA busy_timeout = ${Number(options.busyTimeoutMs ?? 5000)};`); const version = Number(probe.prepare('PRAGMA user_version').get().user_version); if (version > SCHEMA_VERSION) throw new SchemaTooNewError(version) }
      finally { try { probe?.close() } catch {} }
    }
    db = new DatabaseSync(dbPath)
    return new ShellDockStore(db, dir, options, existed)
  } catch (error) {
    try { db?.close() } catch {}
    if (error instanceof ShellDockStorageError) throw error
    if (!existed) { ignoreCode(() => fs.rmSync(dbPath, { force: true }), ['ENOENT']); throw error }
    const quarantineDir = quarantineFiles(dir, error)
    throw new CorruptStoreError(quarantineDir, error)
  }
}

function quarantineFiles(dir, cause) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex')
  const target = path.join(dir, 'quarantine', stamp); ensurePrivateDir(target)
  const moved = []
  try {
    for (const suffix of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) { const from = path.join(dir, suffix); if (fs.existsSync(from)) { fs.renameSync(from, path.join(target, suffix)); moved.push(suffix) } }
    atomicWriteJson(path.join(dir, RECOVERY_MARKER), { code: 'STORE_CORRUPT', quarantinedAt: new Date().toISOString(), quarantine: path.join('quarantine', stamp), files: moved, reason: String(cause?.message || cause) })
    return target
  } catch (error) { for (const suffix of moved) { try { fs.renameSync(path.join(target, suffix), path.join(dir, suffix)) } catch {} } throw error }
}

export class ShellDockStore {
  constructor(db, dir, options, existed) {
    this.db = db; this.dir = dir; this.dbPath = path.join(dir, DB_FILE)
    this.clock = options.clock || (() => new Date()); this.random = options.random || (() => crypto.randomUUID())
    this.busyTimeoutMs = options.busyTimeoutMs ?? 5000; this.maxRetries = options.maxRetries ?? 2; this.retryBaseMs = options.retryBaseMs ?? 25
    this.chunkSize = options.chunkSize ?? CHUNK_SIZE; this.closed = false; this.fault = null
    this.db.exec(`PRAGMA busy_timeout = ${Number(this.busyTimeoutMs)}; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;`)
    const versionRaw = existed ? this.db.prepare('PRAGMA user_version').get().user_version : 0
    const version = Number(versionRaw)
    if (version > SCHEMA_VERSION) throw new SchemaTooNewError(version)
    if (!existed) this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;')
    const mode = this.db.prepare('PRAGMA journal_mode = WAL').get()
    if (existed) { const check = this.db.prepare('PRAGMA quick_check').all(); if (check.length !== 1 || check[0].quick_check !== 'ok') throw new Error('SQLite quick_check failed: ' + JSON.stringify(check)) }
    if (version < SCHEMA_VERSION) this.migrate(version, existed)
    secureFile(this.dbPath)
    this.ready = true
  }

  migrate(from, existed) {
    let backupFile = null
    try {
      if (existed) backupFile = this.snapshotFile(`pre-migration-v${from}`)
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const stamp = now(this.clock)
        let put
        if (from === 0) {
          this.db.exec(SCHEMA)
          this.db.exec(MIGRATION_V3)
          put = this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          put.run('application', 'shelldock'); put.run('schema_version', String(SCHEMA_VERSION)); put.run('created_at', stamp); put.run('settings_revision', '0'); put.run('layout_revision', '0')
          this.db.prepare('INSERT INTO layout(id,value_json,revision) VALUES(1,?,0)').run(JSON.stringify(DEFAULT_LAYOUT))
          const stmt = this.db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)')
          for (const item of SETTINGS) stmt.run(item.key, JSON.stringify(item.defaultValue), stamp)
        } else if (from === 1) {
          // Only additive tables: all version-1 preferences, archives and backup records remain byte-for-byte intact.
          this.db.exec(MIGRATION_V2)
          this.db.exec(MIGRATION_V3)
          put = this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          put.run('schema_version', String(SCHEMA_VERSION))
          put.run('connections_created_at', stamp)
        } else if (from === 2) {
          this.db.exec(MIGRATION_V3)
          put = this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          put.run('schema_version', String(SCHEMA_VERSION))
        } else throw new ShellDockStorageError('MIGRATION_UNSUPPORTED', `没有从 schema ${from} 升级到 ${SCHEMA_VERSION} 的迁移路径`)
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        this.db.exec('COMMIT')
      } catch (error) { try { this.db.exec('ROLLBACK') } catch {} throw error }
    } catch (error) {
      if (backupFile) { try { this.db.close() } catch {}; restoreFilesFromCopy(backupFile, this.dir) }
      // Once the pre-migration copy is restored the original store is sound. Do not quarantine it.
      if (error instanceof ShellDockStorageError) throw error
      throw new ShellDockStorageError('MIGRATION_FAILED', 'schema 迁移失败，已恢复迁移前快照', { cause: error })
    }
  }

  assertOpen() { if (this.closed) throw new ShellDockStorageError('STORE_CLOSED', 'SQLite 存档已关闭') }
  _tx(fn, label = 'transaction') {
    this.assertOpen()
    let last
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (this.fault && label === this.fault.label) { this.fault = null; throw new ShellDockStorageError('INJECTED_FAILURE', '已注入事务故障') }
      let begun = false; const faults = this.fault && label === this.fault.label ? this.fault : null
      try {
        this.db.exec('BEGIN IMMEDIATE'); begun = true
        const result = fn()
        if (faults) { this.fault = null; throw new ShellDockStorageError('INJECTED_FAILURE', '已注入事务故障') }
        this.db.exec('COMMIT'); begun = false; return result
      } catch (error) {
        if (begun) { try { this.db.exec('ROLLBACK') } catch {} }
        last = error
        if (isBusy(error) && attempt < this.maxRetries) { sleepSync(this.retryBaseMs * (attempt + 1)); continue }
        throw error
      }
    }
    throw last
  }
  failNext(label = 'transaction') { this.fault = { label } }

  meta(key) { return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value }
  _setMeta(key, value) { this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value)) }
  settingsSnapshot() {
    this.assertOpen(); const revision = Number(this.meta('settings_revision') || 0); const raw = {}; let malformedRows = false
    for (const row of this.db.prepare('SELECT key,value_json FROM settings ORDER BY key').all()) { try { raw[row.key] = JSON.parse(row.value_json) } catch { raw[row.key] = null; malformedRows = true } }
    const { value, warnings } = sanitizePersistedSettings(raw)
    if (malformedRows) warnings.push({ code: 'SETTINGS_JSON_CORRUPT', message: '部分设置 JSON 已损坏，已按各键默认值回退' })
    return { values: value, revision, warnings }
  }
  saveSettings(patch, baseRevision) {
    this.assertOpen(); const current = this.settingsSnapshot(); const effective = validateSettingsPatch(patch, current.values)
    if (baseRevision !== undefined && baseRevision !== current.revision) throw new ShellDockStorageError('REVISION_CONFLICT', '设置已在其他窗口更新，请重新载入后再保存')
    const stamp = now(this.clock)
    return this._tx(() => {
      const inside = this.settingsSnapshot(); if (baseRevision !== undefined && baseRevision !== inside.revision) throw new ShellDockStorageError('REVISION_CONFLICT', '设置已在其他窗口更新，请重新载入后再保存')
      const stmt = this.db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at')
      for (const item of SETTINGS) stmt.run(item.key, JSON.stringify(effective[item.key]), stamp)
      const next = inside.revision + 1; this._setMeta('settings_revision', next)
      return { values: effective, revision: next, warnings: [] }
    }, 'settings-save')
  }
  layoutSnapshot() { this.assertOpen(); const row = this.db.prepare('SELECT value_json,revision FROM layout WHERE id=1').get(); let raw; try { raw = JSON.parse(row.value_json) } catch { raw = null }; let value, warnings = []; try { value = validateLayout(raw ?? DEFAULT_LAYOUT) } catch { value = { ...DEFAULT_LAYOUT }; warnings.push('布局存档损坏，已回退默认四区尺寸') }; return { value, revision: row.revision, warnings } }
  saveLayout(layout, baseRevision) {
    this.assertOpen(); const value = validateLayout(layout); const current = this.layoutSnapshot(); if (baseRevision !== undefined && baseRevision !== current.revision) throw new ShellDockStorageError('REVISION_CONFLICT', '布局已在其他窗口更新')
    return this._tx(() => { const inside = this.layoutSnapshot(); if (baseRevision !== undefined && baseRevision !== inside.revision) throw new ShellDockStorageError('REVISION_CONFLICT', '布局已在其他窗口更新'); const next = inside.revision + 1; this.db.prepare('UPDATE layout SET value_json=?,revision=? WHERE id=1').run(JSON.stringify(value), next); return { value, revision: next } }, 'layout-save')
  }

  _storeChunks(data) {
    const parts = []; const insert = this.db.prepare('INSERT OR IGNORE INTO blobs(hash,size_bytes,data,created_at) VALUES(?,?,?,?)')
    for (let seq = 0, offset = 0; offset < data.length; seq++, offset += this.chunkSize) { const part = data.subarray(offset, offset + this.chunkSize); const hash = sha256(part); insert.run(hash, part.length, part, now(this.clock)); parts.push({ seq, hash, size: part.length }) }
    if (data.length === 0) { const empty = Buffer.alloc(0); const hash = sha256(empty); insert.run(hash, 0, empty, now(this.clock)); parts.push({ seq: 0, hash, size: 0 }) } // empty archives are still ordinary revisions
    return parts
  }
  storeArchive({ id = this.random(), kind, title = '', data, state = 'pending' }) {
    this.assertOpen(); if (typeof kind !== 'string' || !kind.trim() || kind.length > 40) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档类型无效'); if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档正文必须是二进制'); if (!ARCHIVE_STATES.has(state)) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档状态无效'); if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档 id 无效'); if (typeof title !== 'string' || title.length > 200) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档标题过长')
    const bytes = Buffer.from(data); const whole = sha256(bytes)
    return this._tx(() => {
      const exists = this.db.prepare('SELECT id FROM archives WHERE id=?').get(id)
      if (!exists) this.db.prepare('INSERT INTO archives(id,kind,title,created_at) VALUES(?,?,?,?)').run(id, kind, title, now(this.clock))
      else { const row = this.db.prepare('SELECT kind FROM archives WHERE id=?').get(id); if (row.kind !== kind) throw new ShellDockStorageError('ARCHIVE_KIND_CONFLICT', '同一存档 id 不能更改类型') }
      const version = (this.db.prepare('SELECT COALESCE(MAX(version),0)+1 AS v FROM archive_revisions WHERE archive_id=?').get(id).v)
      const parts = this._storeChunks(bytes)
      this.db.prepare('INSERT INTO archive_revisions(archive_id,version,whole_sha256,size_bytes,state,created_at) VALUES(?,?,?,?,?,?)').run(id, version, whole, bytes.length, state, now(this.clock))
      const put = this.db.prepare('INSERT INTO archive_parts(archive_id,version,seq,hash,size_bytes) VALUES(?,?,?,?,?)'); for (const p of parts) put.run(id, version, p.seq, p.hash, p.size)
      return { id, version, sha256: whole, size: bytes.length, state, createdAt: now(this.clock) }
    }, 'archive-save')
  }
  _readChunks(rows, expectedSize, expectedSha) {
    const get = this.db.prepare('SELECT data,size_bytes FROM blobs WHERE hash=?'); const chunks = []; let total = 0
    for (const row of rows) { const blob = get.get(row.hash); if (!blob || blob.size_bytes !== row.size_bytes) throw new ShellDockStorageError('ARCHIVE_CORRUPT', '存档分块缺失或长度不符'); const bytes = Buffer.from(blob.data); if (bytes.length !== row.size_bytes || sha256(bytes) !== row.hash) throw new ShellDockStorageError('ARCHIVE_CORRUPT', '存档分块校验失败'); chunks.push(bytes); total += bytes.length }
    if (total !== expectedSize) throw new ShellDockStorageError('ARCHIVE_CORRUPT', '存档总长度不符'); const out = Buffer.concat(chunks); if (sha256(out) !== expectedSha) throw new ShellDockStorageError('ARCHIVE_CORRUPT', '存档整份 SHA-256 校验失败'); return out
  }
  readArchive(id, version) {
    this.assertOpen(); const rev = version === undefined ? this.db.prepare('SELECT * FROM archive_revisions WHERE archive_id=? ORDER BY version DESC LIMIT 1').get(id) : this.db.prepare('SELECT * FROM archive_revisions WHERE archive_id=? AND version=?').get(id, version)
    if (!rev) throw new ShellDockStorageError('ARCHIVE_NOT_FOUND', '存档不存在'); const rows = this.db.prepare('SELECT hash,size_bytes FROM archive_parts WHERE archive_id=? AND version=? ORDER BY seq').all(id, rev.version); return { data: this._readChunks(rows, rev.size_bytes, rev.whole_sha256), id, version: rev.version, state: rev.state, sha256: rev.whole_sha256 }
  }
  listArchives() { this.assertOpen(); return this.db.prepare('SELECT a.id,a.kind,a.title,r.version,r.whole_sha256 AS sha256,r.size_bytes AS size,r.state,r.created_at AS createdAt FROM archive_revisions r JOIN archives a ON a.id=r.archive_id ORDER BY a.id,r.version').all() }
  _collectGarbage() { return this.db.prepare("DELETE FROM blobs WHERE NOT EXISTS (SELECT 1 FROM archive_parts p WHERE p.hash=blobs.hash) AND NOT EXISTS (SELECT 1 FROM backup_parts b WHERE b.hash=blobs.hash)").run().changes }
  deleteArchive(id) { this.assertOpen(); return this._tx(() => { const changes = this.db.prepare('DELETE FROM archives WHERE id=?').run(id).changes; if (!changes) throw new ShellDockStorageError('ARCHIVE_NOT_FOUND', '存档不存在'); return { deletedArchives: changes, reclaimedBlobs: this._collectGarbage() } }, 'archive-delete') }
  /** Only older revisions already marked synced are eligible; pending, conflict and rollback editions are kept. */
  pruneSyncedArchives(id) { this.assertOpen(); return this._tx(() => {
    const areas = id ? [id] : this.db.prepare('SELECT DISTINCT archive_id AS id FROM archive_revisions').all().map(r => r.id); let removed = 0
    for (const archiveId of areas) { const keep = this.db.prepare("SELECT MAX(version) AS v FROM archive_revisions WHERE archive_id=? AND state='synced'").get(archiveId).v; if (keep === null || keep === undefined) continue; removed += this.db.prepare("DELETE FROM archive_revisions WHERE archive_id=? AND state='synced' AND version < ?").run(archiveId, keep).changes }
    const reclaimedBlobs = this._collectGarbage(); return { removedRevisions: removed, reclaimedBlobs }
  }, 'archive-prune') }
  compact() { this.assertOpen(); const before = this.db.prepare('PRAGMA freelist_count').get().freelist_count; this.db.exec('PRAGMA incremental_vacuum;'); this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const after = this.db.prepare('PRAGMA freelist_count').get().freelist_count; return { checkpoint: 'truncate', before, after } }

  snapshotFile(label) {
    const backups = path.join(this.dir, 'backups'); ensurePrivateDir(backups)
    const safe = label.replace(/[^a-z0-9-]/gi, '-'); const fileName = `shelldock-${safe}-${this.clock().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.sqlite`; const file = path.join(backups, fileName)
    if (fs.existsSync(file)) throw new ShellDockStorageError('BACKUP_EXISTS', '备份文件名冲突'); this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`); secureFile(file); return file
  }
  verifyFile(file) { return verifyBackupFile(file) }
  backup() {
    this.assertOpen(); const file = this.snapshotFile('backup'); const verified = this.verifyFile(file); if (!verified.ok) { ignoreCode(() => fs.rmSync(file), ['ENOENT']); throw new ShellDockStorageError('BACKUP_INVALID', '备份快照校验失败：' + verified.reason) } const bytes = fs.readFileSync(file); const id = this.random(); const createdAt = now(this.clock); const fileName = path.basename(file)
    return this._tx(() => { this.db.prepare('INSERT INTO backup_records(id,file_name,whole_sha256,size_bytes,schema_version,created_at) VALUES(?,?,?,?,?,?)').run(id, fileName, verified.sha256, bytes.length, verified.schemaVersion, createdAt); const parts = this._storeChunks(bytes); const put = this.db.prepare('INSERT INTO backup_parts(backup_id,seq,hash,size_bytes) VALUES(?,?,?,?)'); for (const p of parts) put.run(id, p.seq, p.hash, p.size); return { id, fileName, file, sha256: verified.sha256, size: bytes.length, schemaVersion: verified.schemaVersion, createdAt } }, 'backup-save')
  }
  readBackup(id) { this.assertOpen(); const rec = this.db.prepare('SELECT * FROM backup_records WHERE id=?').get(id); if (!rec) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '备份不存在'); const rows = this.db.prepare('SELECT hash,size_bytes FROM backup_parts WHERE backup_id=? ORDER BY seq').all(id); return { ...rec, data: this._readChunks(rows, rec.size_bytes, rec.whole_sha256) } }
  listBackups() { this.assertOpen(); return this.db.prepare('SELECT id,file_name AS fileName,whole_sha256 AS sha256,size_bytes AS size,schema_version AS schemaVersion,created_at AS createdAt FROM backup_records ORDER BY created_at DESC').all().map(r => ({ ...r, verified: (() => { const f = path.join(this.dir, 'backups', r.fileName); if (!fs.existsSync(f)) return false; const v = this.verifyFile(f); return v.ok && v.sha256 === r.sha256 })(), file: path.join(this.dir, 'backups', r.fileName) })) }
  close() { if (this.closed) return; this.closed = true; try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {} this.db.close(); for (const suffix of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) secureFile(path.join(this.dir, suffix)) }
}

function restoreFilesFromCopy(backupFile, dir) {
  const temp = path.join(dir, `${DB_FILE}.restore-tmp-${process.pid}`); fs.copyFileSync(backupFile, temp); secureFile(temp); for (const s of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) ignoreCode(() => fs.rmSync(path.join(dir, s), { force: true }), ['ENOENT']); fs.renameSync(temp, path.join(dir, DB_FILE))
}

/** Validate candidates in newest-first order; a failed verification never touches the primary. */
export function restoreLatestValidBackup(options = {}) {
  const dir = options.dataDir || resolveDataDir(); const backups = path.join(dir, 'backups'); const main = path.join(dir, DB_FILE); const marker = path.join(dir, RECOVERY_MARKER)
  if (!fs.existsSync(backups)) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '没有可用于恢复的备份')
  const candidates = fs.readdirSync(backups).filter(n => /^shelldock-.*\.sqlite$/.test(n)).map(n => { const file = path.join(backups, n); const s = fs.statSync(file); return { file, n, mtime: s.mtimeMs, mtimeNs: s.mtimeNs ?? BigInt(Math.trunc(s.mtimeMs * 1e6)) } }).sort((a, b) => a.mtimeNs > b.mtimeNs ? -1 : a.mtimeNs < b.mtimeNs ? 1 : 0)
  let chosen = null; const rejected = []
  for (const c of candidates) { const v = verifyBackupFile(c.file); if (v.ok) { chosen = { ...c, ...v }; break } rejected.push({ file: c.n, reason: v.reason || 'schema incompatible' }) }
  if (!chosen) throw new ShellDockStorageError('NO_VALID_BACKUP', '没有校验通过的兼容备份；主库未改动' + (rejected.length ? `（${rejected.length} 份候选被拒绝）` : ''))
  const temp = path.join(dir, `${DB_FILE}.restore-${process.pid}-${crypto.randomBytes(3).toString('hex')}`); const old = `.restore-old-${process.pid}-${crypto.randomBytes(3).toString('hex')}`; const moved = []
  fs.copyFileSync(chosen.file, temp); secureFile(temp); const copyCheck = verifyBackupFile(temp); if (!copyCheck.ok || copyCheck.sha256 !== chosen.sha256) { ignoreCode(() => fs.rmSync(temp, { force: true }), ['ENOENT']); throw new ShellDockStorageError('RESTORE_COPY_INVALID', '恢复临时副本校验失败；主库未改动') }
  try {
    for (const suffix of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) { const current = path.join(dir, suffix); if (fs.existsSync(current)) { fs.renameSync(current, path.join(dir, suffix + old)); moved.push(suffix) } }
    try { fs.renameSync(temp, main) } catch (error) { for (const suffix of moved) { try { fs.renameSync(path.join(dir, suffix + old), path.join(dir, suffix)) } catch {} } throw error }
    for (const suffix of moved) ignoreCode(() => fs.rmSync(path.join(dir, suffix + old), { force: true }), ['ENOENT']); ignoreCode(() => fs.rmSync(marker, { force: true }), ['ENOENT']); secureFile(main); return { restoredFrom: chosen.n, sha256: chosen.sha256, schemaVersion: chosen.schemaVersion }
  } finally { ignoreCode(() => fs.rmSync(temp, { force: true }), ['ENOENT']) }
}
export function verifyBackupFile(file) {
  let db; try {
    db = new DatabaseSync(file, { readOnly: true }); const rows = db.prepare('PRAGMA integrity_check').all(); if (rows.length !== 1 || rows[0].integrity_check !== 'ok') return { ok: false, reason: 'integrity_check failed' }; const schemaVersion = Number(db.prepare('PRAGMA user_version').get().user_version)
    if (![1, 2, SCHEMA_VERSION].includes(schemaVersion)) return { ok: false, reason: `schema ${schemaVersion} 与当前支持 ${SCHEMA_VERSION} 不兼容` }
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name)); const required = ['meta', 'settings', 'layout', 'blobs', 'archives', 'archive_revisions', 'archive_parts', 'backup_records', 'backup_parts', ...(schemaVersion >= 2 ? ['folders', 'hosts', 'known_hosts'] : [])]; if (!required.every(name => tables.has(name))) return { ok: false, reason: '缺少 ShellDock 数据表' }
    if (schemaVersion >= 3 && !db.prepare('PRAGMA table_info(hosts)').all().some(column => column.name === 'options_json')) return { ok: false, reason: '主机表缺少高级选项列' }
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(row => [row.key, row.value])); if (meta.application !== 'shelldock' || meta.schema_version !== String(schemaVersion)) return { ok: false, reason: 'ShellDock schema 标识不匹配' }
    const layout = db.prepare('SELECT value_json FROM layout WHERE id=1').get(); if (!layout) return { ok: false, reason: '缺少布局记录' }; let parsed; try { parsed = JSON.parse(layout.value_json) } catch { return { ok: false, reason: '布局 JSON 无效' } } validateLayout(parsed)
    const settingKeys = new Set(db.prepare('SELECT key FROM settings').all().map(row => row.key)); if (!SETTINGS.every(item => settingKeys.has(item.key))) return { ok: false, reason: '设置记录不完整' }
    for (const row of db.prepare('SELECT archive_id,version,whole_sha256,size_bytes FROM archive_revisions').all()) { const total = db.prepare('SELECT COALESCE(SUM(size_bytes),0) AS total FROM archive_parts WHERE archive_id=? AND version=?').get(row.archive_id, row.version).total; if (total !== row.size_bytes || !/^[a-f0-9]{64}$/.test(row.whole_sha256)) return { ok: false, reason: '归档修订记录不一致' } }
    return { ok: true, schemaVersion, sha256: sha256(fs.readFileSync(file)) }
  } catch (error) { return { ok: false, reason: String(error.message || error) } } finally { try { db?.close() } catch {} }
}

export const SHELLDOCK_STORAGE_INFO = Object.freeze({ dbFile: DB_FILE, schemaVersion: SCHEMA_VERSION, chunkSize: CHUNK_SIZE, toolMinWidth: TOOL_MIN_WIDTH })
