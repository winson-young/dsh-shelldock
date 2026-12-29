/** ShellDock's local SQLite store. No credentials or working copies; pre-write backups are private. */
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { SETTINGS, PERFORMANCE_KEYS, INPUT_KEYS, DISPLAY_KEYS, validateSettingsPatch, sanitizePersistedSettings } from '../shared/settings.js'
import { scanSecrets, redactSecrets, assertNoSecrets, SecretLeakError, SECRET_REDACTION } from './storage-secrets.js'
import { encryptSyncPayload, decryptSyncPayload, isSyncEnvelope, SyncCryptoError, validateConflictPolicy, resolveSyncConflict, SYNC_ENVELOPE_FORMAT, SYNC_ENVELOPE_VERSION, SYNC_KEY_BYTES, SYNC_ALGORITHM, SYNC_NONCE_BYTES, SYNC_TAG_BYTES, SYNC_CONFLICT_POLICIES } from './sync-crypto.js'

export { scanSecrets, redactSecrets, assertNoSecrets, SecretLeakError, SECRET_REDACTION, encryptSyncPayload, decryptSyncPayload, isSyncEnvelope, SyncCryptoError, validateConflictPolicy, resolveSyncConflict, SYNC_ENVELOPE_FORMAT, SYNC_ENVELOPE_VERSION, SYNC_KEY_BYTES, SYNC_ALGORITHM, SYNC_NONCE_BYTES, SYNC_TAG_BYTES, SYNC_CONFLICT_POLICIES }

export const SCHEMA_VERSION = 4
export const DB_FILE = 'shelldock.db'
export const CHUNK_SIZE = 64 * 1024
const RECOVERY_MARKER = 'recovery-required.json'
const RESTORE_LOCK = 'restore.lock'
const DB_SIDECARS = [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']
const PROTECTED_STATES = ['pending', 'conflict', 'failed_rollback']
const ARCHIVE_STATES = new Set(['pending', 'synced', 'conflict', 'failed_rollback'])
const LAYOUT_TOOLS = Object.freeze(['files', 'transfers', 'processes', 'network', 'commands'])
const LAYOUT_BOUNDS = { leftWidth: [180, 360], dockWidth: [280, 640], terminalHeight: [180, 1600] }
export const DEFAULT_LAYOUT = Object.freeze({ leftWidth: 224, dockWidth: 380, terminalHeight: 360, activeTool: 'files', dockHidden: false, leftHidden: false })

export class ShellDockStorageError extends Error { constructor(code, message, options) { super(message, options); this.name = 'ShellDockStorageError'; this.code = code } }
export class SchemaTooNewError extends ShellDockStorageError { constructor(version) { super('SCHEMA_TOO_NEW', `shelldock.db 的 schema 版本 ${version} 高于本程序支持的 ${SCHEMA_VERSION}；已只读拒绝，不会改写`) ; this.found = version } }
export class CorruptStoreError extends ShellDockStorageError { constructor(quarantineDir, cause) { super('STORE_CORRUPT', 'shelldock.db 损坏或无法读取；已隔离保留现场，请从校验通过的备份恢复', { cause }); this.quarantineDir = quarantineDir } }
export class RecoveryRequiredError extends ShellDockStorageError { constructor(markerPath) { super('RECOVERY_REQUIRED', '检测到待恢复主库标记；ShellDock 不会自动重建空库，请先恢复校验通过的备份'); this.markerPath = markerPath } }

export function resolveDataDir(env = process.env) {
  if (env.SHELLDOCK_DATA_DIR && env.SHELLDOCK_DATA_DIR.trim()) return path.resolve(env.SHELLDOCK_DATA_DIR.trim())
  const configured = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh')
  const expanded = configured === '~' ? os.homedir() : configured.startsWith('~/') || configured.startsWith('~\\') ? path.join(os.homedir(), configured.slice(2)) : configured
  return path.resolve(path.join(expanded, 'data', 'shelldock', 'store'))
}
const now = clock => clock().toISOString()
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
function ignoreCode(fn, codes) { try { return fn() } catch (error) { if (!codes.includes(error?.code)) throw error } }
function secureFile(file, dir = false) { try { fs.chmodSync(file, dir ? 0o700 : 0o600) } catch (error) { if (!['ENOENT', 'EPERM', 'EINVAL', 'ENOTSUP'].includes(error?.code)) throw error } }
function ensurePrivateDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); secureFile(dir, true) }
function atomicWriteJson(file, value) { const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`; fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); secureFile(temp); fs.renameSync(temp, file) }
function isBusy(error) { return ([5, 6].includes(error?.errcode & 0xff) || /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(error?.message))) }
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
// Windows applies a private ACL to the data directory during managed-workspace initialization.
function assertPrivateBackupStore(dir) {
  if (process.platform === 'win32') return
  for (const name of ['', ...DB_SIDECARS]) {
    const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
    if (!st && name && name !== DB_FILE) continue // WAL/SHM may not exist yet.
    if (!st || st.uid !== process.geteuid() || (st.mode & 0o077) || (name ? !st.isFile() || st.nlink !== 1 : !st.isDirectory())) {
      throw new ShellDockStorageError('WORKSPACE_PRIVATE_FAILED', '无法确认受管备份仅当前宿主用户可读写，已停止备份')
    }
  }
}
function normalizeQuota(input, base = { maxBytes: null, pruneBackups: true }) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new ShellDockStorageError('INVALID_QUOTA', '配额必须是对象')
  const out = { maxBytes: base.maxBytes ?? null, pruneBackups: base.pruneBackups !== false }
  if (Object.hasOwn(input, 'maxBytes')) { const v = input.maxBytes; if (v !== null && !(Number.isSafeInteger(v) && v >= 0)) throw new ShellDockStorageError('INVALID_QUOTA', '配额 maxBytes 必须是非负安全整数或 null'); out.maxBytes = v }
  if (Object.hasOwn(input, 'pruneBackups')) { if (typeof input.pruneBackups !== 'boolean') throw new ShellDockStorageError('INVALID_QUOTA', 'pruneBackups 必须是布尔值'); out.pruneBackups = input.pruneBackups }
  return out
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE layout (id INTEGER PRIMARY KEY CHECK(id = 1), value_json TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE blobs (hash TEXT PRIMARY KEY CHECK(length(hash) = 64), size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), data BLOB NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE archives (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE archive_revisions (archive_id TEXT NOT NULL REFERENCES archives(id) ON DELETE CASCADE, version INTEGER NOT NULL, whole_sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','synced','conflict','failed_rollback')), created_at TEXT NOT NULL, PRIMARY KEY(archive_id, version));
CREATE TABLE archive_parts (archive_id TEXT NOT NULL, version INTEGER NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(archive_id, version, seq), FOREIGN KEY(archive_id, version) REFERENCES archive_revisions(archive_id, version) ON DELETE CASCADE);
CREATE TABLE backup_records (id TEXT PRIMARY KEY, file_name TEXT NOT NULL, whole_sha256 TEXT NOT NULL UNIQUE, size_bytes INTEGER NOT NULL, schema_version INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE backup_parts (backup_id TEXT NOT NULL REFERENCES backup_records(id) ON DELETE CASCADE, seq INTEGER NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(backup_id, seq));
CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, parent_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE hosts (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), username TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', folder_id TEXT REFERENCES folders(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL DEFAULT 0, auth_type TEXT NOT NULL CHECK(auth_type IN ('password','privateKey')), private_key_path TEXT, last_connect_at TEXT, options_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE known_hosts (address TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535), algorithm TEXT NOT NULL, fingerprint TEXT NOT NULL, first_seen_at TEXT NOT NULL, PRIMARY KEY(address,port));
CREATE INDEX hosts_folder_order ON hosts(folder_id, deleted_at, sort_order, created_at, id);
CREATE INDEX folders_parent_order ON folders(parent_id, deleted_at, sort_order, created_at, id);
CREATE TABLE audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL, detail_json TEXT NOT NULL DEFAULT '{}');
CREATE INDEX audit_log_action ON audit_log(action, seq);
CREATE TABLE workspace_mappings (
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, original_path TEXT NOT NULL, canonical_path TEXT NOT NULL, path_hash TEXT NOT NULL,
  remote_kind TEXT NOT NULL CHECK(remote_kind IN ('file','directory','symlink')), link_target TEXT, resolved_link_target TEXT,
  local_rel_path TEXT NOT NULL UNIQUE, local_filename TEXT NOT NULL, baseline_sha256 TEXT, baseline_size INTEGER, remote_mtime TEXT,
  copy_state TEXT NOT NULL CHECK(copy_state IN ('copy_present','copy_removed')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(connection_id, canonical_path)
);
CREATE INDEX workspace_mappings_connection ON workspace_mappings(connection_id, canonical_path);
CREATE TABLE workspace_pending (
  mapping_id TEXT PRIMARY KEY NOT NULL REFERENCES workspace_mappings(id),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK(size >= 0), generation INTEGER NOT NULL CHECK(generation >= 0),
  state TEXT NOT NULL CHECK(state IN ('saved','queued','uploading','offline','error','conflict')),
  code TEXT CHECK(code GLOB 'EDITOR_[A-Z]*' AND code NOT GLOB '*[^A-Z0-9_]*' AND length(code) <= 96),
  updated_at TEXT NOT NULL
);
CREATE TABLE workspace_sync (
  mapping_id TEXT PRIMARY KEY REFERENCES workspace_mappings(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, attempt_sha TEXT, state TEXT NOT NULL
);
CREATE TABLE workspace_backups (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, mapping_id TEXT NOT NULL REFERENCES workspace_mappings(id),
  generation INTEGER NOT NULL CHECK(generation >= 0), whole_sha256 TEXT NOT NULL CHECK(length(whole_sha256)=64),
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), protected INTEGER NOT NULL DEFAULT 1 CHECK(protected IN (0,1))
);
CREATE INDEX workspace_backups_mapping ON workspace_backups(mapping_id, seq);
CREATE TABLE workspace_backup_parts (
  backup_id TEXT NOT NULL REFERENCES workspace_backups(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
  hash TEXT NOT NULL REFERENCES blobs(hash) ON DELETE RESTRICT, size_bytes INTEGER NOT NULL, PRIMARY KEY(backup_id, seq)
);
CREATE INDEX workspace_backup_parts_hash ON workspace_backup_parts(hash);
`

export function validateLayout(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new ShellDockStorageError('INVALID_LAYOUT', '布局必须是对象')
  if (Object.keys(input).some(key => !Object.hasOwn(DEFAULT_LAYOUT, key))) throw new ShellDockStorageError('INVALID_LAYOUT', '布局包含未知字段')
  const out = { ...DEFAULT_LAYOUT, ...input }
  for (const [key, [min, max]] of Object.entries(LAYOUT_BOUNDS)) {
    if (!Number.isInteger(out[key]) || out[key] < min || out[key] > max) throw new ShellDockStorageError('INVALID_LAYOUT', `${key} 必须在 ${min}..${max} 之间`)
  }
  if (!LAYOUT_TOOLS.includes(out.activeTool)) throw new ShellDockStorageError('INVALID_LAYOUT', 'activeTool 必须是有效工具页')
  if (typeof out.leftHidden !== 'boolean' || typeof out.dockHidden !== 'boolean') throw new ShellDockStorageError('INVALID_LAYOUT', 'leftHidden 与 dockHidden 必须是布尔值')
  return out
}

function assertCurrentSchema(db) {
  const version = Number(db.prepare('PRAGMA user_version').get().user_version)
  if (version > SCHEMA_VERSION) throw new SchemaTooNewError(version)
  if (version !== SCHEMA_VERSION) throw new ShellDockStorageError('SCHEMA_UNSUPPORTED', '不支持此存档版本，请使用空目录初始化远港')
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
      // Reject incompatible databases before opening a writable handle.
      let probe
      try {
        probe = new DatabaseSync(dbPath, { readOnly: true })
        probe.exec(`PRAGMA busy_timeout = ${Number(options.busyTimeoutMs ?? 5000)};`)
        assertCurrentSchema(probe)
      } finally { probe?.close() }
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
    this.quota = normalizeQuota({ maxBytes: options.quotaBytes ?? options.maxTotalBytes ?? null, pruneBackups: options.pruneBackups ?? true })
    this.db.exec(`PRAGMA busy_timeout = ${Number(this.busyTimeoutMs)}; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;`)
    if (existed) assertCurrentSchema(this.db)
    else this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;')
    this.db.exec('PRAGMA journal_mode = WAL')
    if (existed) { const check = this.db.prepare('PRAGMA quick_check').all(); if (check.length !== 1 || check[0].quick_check !== 'ok') throw new Error('SQLite quick_check failed: ' + JSON.stringify(check)) }
    else this._initialize()
    // Persist the fallback before backup validation sees an obsolete layout.
    if (existed) {
      const layout = this.layoutSnapshot()
      if (layout.warnings.length) {
        try { this.saveLayout(DEFAULT_LAYOUT, layout.revision) } catch (error) {
          // A second window may already have reset or replaced this revision.
          // A failed write must not quarantine an otherwise healthy database.
          if (error.code !== 'REVISION_CONFLICT') throw new ShellDockStorageError('LAYOUT_RESET_FAILED', '无法重置无效布局', { cause: error })
        }
      }
    }
    const savedQuota = this.meta('storage_quota'); if (savedQuota) { try { this.quota = normalizeQuota(JSON.parse(savedQuota), this.quota) } catch {} }
    for (const suffix of DB_SIDECARS) secureFile(path.join(dir, suffix))
    this.ready = true
  }

  _initialize() {
    this._tx(() => {
      this.db.exec(SCHEMA)
      const stamp = now(this.clock)
      this._setMeta('application', 'shelldock')
      this._setMeta('schema_version', SCHEMA_VERSION)
      this._setMeta('created_at', stamp)
      this._setMeta('settings_revision', 0)
      this.db.prepare('INSERT INTO layout(id,value_json,revision) VALUES(1,?,0)').run(JSON.stringify(DEFAULT_LAYOUT))
      const stmt = this.db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)')
      for (const item of SETTINGS) stmt.run(item.key, JSON.stringify(item.defaultValue), stamp)
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    }, 'initialize')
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
      this.db.prepare("DELETE FROM settings WHERE key='terminal.rightClickPaste'").run()
      for (const item of SETTINGS) stmt.run(item.key, JSON.stringify(effective[item.key]), stamp)
      const next = inside.revision + 1; this._setMeta('settings_revision', next)
      this._audit('settings.save', { revision: next })
      return { values: effective, revision: next, warnings: [] }
    }, 'settings-save')
  }
  layoutSnapshot() {
    this.assertOpen()
    const row = this.db.prepare('SELECT value_json,revision FROM layout WHERE id=1').get()
    const warnings = []
    let value
    try {
      value = validateLayout(JSON.parse(row.value_json))
    } catch {
      value = validateLayout(DEFAULT_LAYOUT)
      warnings.push('布局存档无效，已回退默认布局')
    }
    return { value, revision: row.revision, warnings }
  }
  saveLayout(layout, baseRevision) {
    this.assertOpen(); const value = validateLayout(layout); const current = this.layoutSnapshot(); if (baseRevision !== undefined && baseRevision !== current.revision) throw new ShellDockStorageError('REVISION_CONFLICT', '布局已在其他窗口更新')
    return this._tx(() => { const inside = this.layoutSnapshot(); if (baseRevision !== undefined && baseRevision !== inside.revision) throw new ShellDockStorageError('REVISION_CONFLICT', '布局已在其他窗口更新'); const next = inside.revision + 1; this.db.prepare('UPDATE layout SET value_json=?,revision=? WHERE id=1').run(JSON.stringify(value), next); this._audit('layout.save', { revision: next }); return { value, revision: next } }, 'layout-save')
  }

  _storeChunks(data) {
    const parts = []; const insert = this.db.prepare('INSERT OR IGNORE INTO blobs(hash,size_bytes,data,created_at) VALUES(?,?,?,?)')
    for (let seq = 0, offset = 0; offset < data.length; seq++, offset += this.chunkSize) { const part = data.subarray(offset, offset + this.chunkSize); const hash = sha256(part); insert.run(hash, part.length, part, now(this.clock)); parts.push({ seq, hash, size: part.length }) }
    if (data.length === 0) { const empty = Buffer.alloc(0); const hash = sha256(empty); insert.run(hash, 0, empty, now(this.clock)); parts.push({ seq: 0, hash, size: 0 }) } // empty archives are still ordinary revisions
    return parts
  }
  storeArchive({ id = this.random(), kind, title = '', data, state = 'pending' }) {
    this.assertOpen(); if (typeof kind !== 'string' || !kind.trim() || kind.length > 40) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档类型无效'); if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档正文必须是二进制'); if (!ARCHIVE_STATES.has(state)) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档状态无效'); if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档 id 无效'); if (typeof title !== 'string' || title.length > 200) throw new ShellDockStorageError('INVALID_ARCHIVE', '存档标题过长')
    // Archive kinds are extensible (themes, backgrounds, custom user content), so this boundary
    // cannot rely on prior sanitising having seen the value. Reject known plaintext
    // credential patterns before a transaction or WAL frame can persist them. The thrown error
    // carries counts only, never the matched text. Ordinary files are never passed to this API.
    assertNoSecrets(kind, '存档类型'); assertNoSecrets(title, '存档标题'); assertNoSecrets(Buffer.from(data.buffer, data.byteOffset, data.byteLength), '存档正文')
    const bytes = Buffer.from(data); const whole = sha256(bytes)
    return this._tx(() => {
      const exists = this.db.prepare('SELECT id FROM archives WHERE id=?').get(id)
      if (!exists) this.db.prepare('INSERT INTO archives(id,kind,title,created_at) VALUES(?,?,?,?)').run(id, kind, title, now(this.clock))
      else { const row = this.db.prepare('SELECT kind FROM archives WHERE id=?').get(id); if (row.kind !== kind) throw new ShellDockStorageError('ARCHIVE_KIND_CONFLICT', '同一存档 id 不能更改类型') }
      const version = (this.db.prepare('SELECT COALESCE(MAX(version),0)+1 AS v FROM archive_revisions WHERE archive_id=?').get(id).v)
      const parts = this._storeChunks(bytes)
      this.db.prepare('INSERT INTO archive_revisions(archive_id,version,whole_sha256,size_bytes,state,created_at) VALUES(?,?,?,?,?,?)').run(id, version, whole, bytes.length, state, now(this.clock))
      const put = this.db.prepare('INSERT INTO archive_parts(archive_id,version,seq,hash,size_bytes) VALUES(?,?,?,?,?)'); for (const p of parts) put.run(id, version, p.seq, p.hash, p.size)
      const createdAt = now(this.clock)
      this._audit('archive.save', { id, version, size: bytes.length, state, sha256: whole })
      return { id, version, sha256: whole, size: bytes.length, state, createdAt }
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
  // Keep pre-write snapshots out of public archive and database-backup routes. Only the BLOB pool is shared.
  saveWorkspaceBackup({ mappingId, generation, bytes, sha256: expected } = {}) {
    this.assertOpen()
    if (typeof mappingId !== 'string' || !mappingId || !Number.isSafeInteger(generation) || generation < 0 || !(bytes instanceof Uint8Array)) {
      throw new ShellDockStorageError('WORKSPACE_BACKUP_INVALID', '受管备份的映射、代次或数据无效')
    }
    const data = Buffer.from(bytes)
    if (sha256(data) !== expected) throw new ShellDockStorageError('WORKSPACE_BACKUP_MISMATCH', '远端备份与预期 SHA-256 不符')
    assertNoSecrets(data, '远端备份')
    assertPrivateBackupStore(this.dir)
    return this._tx(() => {
      const last = this.db.prepare('SELECT id, generation, whole_sha256, protected FROM workspace_backups WHERE mapping_id=? ORDER BY seq DESC LIMIT 1').get(mappingId)
      // A retry may reuse a protected snapshot, but must still verify its contents before publishing.
      const retry = last?.protected && last.generation === generation && last.whole_sha256 === expected
      const id = retry ? last.id : this.random()
      if (!retry) {
        this.db.prepare('INSERT INTO workspace_backups(id,mapping_id,generation,whole_sha256,size_bytes) VALUES(?,?,?,?,?)').run(id, mappingId, generation, expected, data.length)
        const put = this.db.prepare('INSERT INTO workspace_backup_parts(backup_id,seq,hash,size_bytes) VALUES(?,?,?,?)')
        for (const p of this._storeChunks(data)) put.run(id, p.seq, p.hash, p.size)
      }
      // Re-read even deduplicated chunks. A corrupt existing BLOB must abort the whole transaction.
      if (!this.readWorkspaceBackup(mappingId, id).equals(data)) throw new ShellDockStorageError('WORKSPACE_BACKUP_MISMATCH', '备份读回内容不符')
      return { id, sha256: expected, size: data.length, generation }
    }, 'workspace-backup-save')
  }
  latestWorkspaceBackup(mappingId) {
    this.assertOpen()
    const row = this.db.prepare(`SELECT id, whole_sha256 AS sha256, size_bytes AS size, generation
      FROM workspace_backups WHERE mapping_id=? ORDER BY seq DESC LIMIT 1`).get(mappingId)
    return row ? { ...row } : null
  }
  readWorkspaceBackup(mappingId, id) {
    this.assertOpen()
    const row = this.db.prepare('SELECT size_bytes,whole_sha256 FROM workspace_backups WHERE mapping_id=? AND id=?').get(mappingId, id)
    if (!row) throw new ShellDockStorageError('WORKSPACE_BACKUP_NOT_FOUND', '该受管副本的备份不存在')
    const parts = this.db.prepare('SELECT seq,hash,size_bytes FROM workspace_backup_parts WHERE backup_id=? ORDER BY seq').all(id)
    if (!parts.length || parts.some((p, i) => p.seq !== i)) throw new ShellDockStorageError('ARCHIVE_CORRUPT', '备份分块缺失或顺序错误')
    return this._readChunks(parts, row.size_bytes, row.whole_sha256)
  }
  // Both operations participate in the caller's mapping transaction. Only a confirmed sync releases protection.
  finishWorkspaceBackups(mappingId) {
    this.assertOpen()
    if (this.db.prepare('SELECT 1 FROM workspace_pending WHERE mapping_id=?').get(mappingId)) return
    this.db.prepare('UPDATE workspace_backups SET protected=0 WHERE mapping_id=? AND protected=1').run(mappingId)
    const removed = this.db.prepare(`DELETE FROM workspace_backups WHERE mapping_id=? AND protected=0
      AND seq < (SELECT MAX(seq) FROM workspace_backups WHERE mapping_id=?)`).run(mappingId, mappingId).changes
    if (removed) this._collectGarbage()
  }
  clearWorkspaceBackups(mappingId) {
    this.assertOpen()
    const removed = this.db.prepare('DELETE FROM workspace_backups WHERE mapping_id=? AND protected=0').run(mappingId).changes
    if (removed) this._collectGarbage()
  }
  _collectGarbage() {
    return this.db.prepare(`DELETE FROM blobs WHERE NOT EXISTS (SELECT 1 FROM archive_parts p WHERE p.hash=blobs.hash)
      AND NOT EXISTS (SELECT 1 FROM backup_parts b WHERE b.hash=blobs.hash)
      AND NOT EXISTS (SELECT 1 FROM workspace_backup_parts w WHERE w.hash=blobs.hash)`).run().changes
  }
  deleteArchive(id) { this.assertOpen(); return this._tx(() => { const changes = this.db.prepare('DELETE FROM archives WHERE id=?').run(id).changes; if (!changes) throw new ShellDockStorageError('ARCHIVE_NOT_FOUND', '存档不存在'); const reclaimedBlobs = this._collectGarbage(); this._audit('archive.delete', { id, reclaimedBlobs }); return { deletedArchives: changes, reclaimedBlobs } }, 'archive-delete') }
  /** Only older revisions already marked synced are eligible; pending, conflict and rollback editions are kept. */
  pruneSyncedArchives(id) { this.assertOpen(); return this._tx(() => {
    const areas = id ? [id] : this.db.prepare('SELECT DISTINCT archive_id AS id FROM archive_revisions').all().map(r => r.id); let removed = 0
    for (const archiveId of areas) { const keep = this.db.prepare("SELECT MAX(version) AS v FROM archive_revisions WHERE archive_id=? AND state='synced'").get(archiveId).v; if (keep === null || keep === undefined) continue; removed += this.db.prepare("DELETE FROM archive_revisions WHERE archive_id=? AND state='synced' AND version < ?").run(archiveId, keep).changes }
    const reclaimedBlobs = this._collectGarbage(); this._audit('archive.prune', { removedRevisions: removed, reclaimedBlobs }); return { removedRevisions: removed, reclaimedBlobs }
  }, 'archive-prune') }
  compact() { this.assertOpen(); const before = this.db.prepare('PRAGMA freelist_count').get().freelist_count; this.db.exec('PRAGMA incremental_vacuum;'); this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); const after = this.db.prepare('PRAGMA freelist_count').get().freelist_count; return { checkpoint: 'truncate', before, after } }

  /**
   * Consistent snapshot through an independent read-only connection + VACUUM INTO a temp file, then atomic rename.
   * This does not open a write transaction on the live connection, so it can run while this handle (or another) writes.
   */
  snapshotFile(label = 'snapshot', options = {}) {
    this.assertOpen()
    const backups = path.join(this.dir, 'backups')
    let file; let temp
    const safe = String(label || 'snapshot').replace(/[^a-z0-9-]/gi, '-').slice(0, 40) || 'snapshot'
    try {
      ensurePrivateDir(backups)
      const fileName = `shelldock-${safe}-${this.clock().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.sqlite`
      file = path.join(backups, fileName)
      if (fs.existsSync(file)) throw new ShellDockStorageError('BACKUP_EXISTS', '备份文件名冲突')
      temp = file + '.partial-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
      const attempts = options.retries ?? Math.max(this.maxRetries, 2)
      let last
      for (let attempt = 0; attempt <= attempts; attempt++) {
        let reader
        try {
          reader = new DatabaseSync(this.dbPath, { readOnly: true })
          reader.exec(`PRAGMA busy_timeout = ${Number(this.busyTimeoutMs)};`)
          reader.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`)
          last = null
          break
        } catch (error) {
          last = error
          ignoreCode(() => fs.rmSync(temp, { force: true }), ['ENOENT'])
          if (isBusy(error) && attempt < attempts) { sleepSync(this.retryBaseMs * (attempt + 1)); continue }
          throw error
        } finally { try { reader?.close() } catch {} }
      }
      if (last) throw last
      secureFile(temp)
      if (options.verify !== false) {
        const check = verifyBackupFile(temp)
        if (!check.ok) throw new ShellDockStorageError('BACKUP_INVALID', '备份快照校验失败：' + check.reason)
      }
      if (fs.existsSync(file)) throw new ShellDockStorageError('BACKUP_EXISTS', '备份文件名冲突')
      fs.renameSync(temp, file)
      temp = null
      return file
    } catch (error) {
      if (temp) ignoreCode(() => fs.rmSync(temp, { force: true }), ['ENOENT'])
      if (error instanceof ShellDockStorageError) throw error
      if (isBusy(error)) throw new ShellDockStorageError('BACKUP_BUSY', '数据库繁忙，无法取得一致性快照 (SQLITE_BUSY)；未留下半成品', { cause: error })
      throw new ShellDockStorageError('BACKUP_WRITE_FAILED', '写入备份失败（磁盘空间、权限或文件系统错误）；未留下半成品：' + String(error?.message || error), { cause: error })
    }
  }
  verifyFile(file) { return verifyBackupFile(file) }
  backup() {
    this.assertOpen()
    const file = this.snapshotFile('backup')
    try {
      const verified = this.verifyFile(file)
      if (!verified.ok) throw new ShellDockStorageError('BACKUP_INVALID', '备份快照校验失败：' + verified.reason)
      const bytes = fs.readFileSync(file); const fileName = path.basename(file)
      if (sha256(bytes) !== verified.sha256 || verified.size !== bytes.length) throw new ShellDockStorageError('BACKUP_INVALID', '备份快照在读取期间发生变化')
      const result = this._tx(() => {
        const existing = this.db.prepare('SELECT id,file_name,whole_sha256,size_bytes,schema_version,created_at FROM backup_records WHERE whole_sha256=?').get(verified.sha256)
        if (existing) {
          this._audit('backup.dedupe', { id: existing.id, fileName: existing.file_name, sha256: existing.whole_sha256 })
          return { id: existing.id, fileName: existing.file_name, file: path.join(this.dir, 'backups', existing.file_name), sha256: existing.whole_sha256, size: existing.size_bytes, schemaVersion: existing.schema_version, createdAt: existing.created_at, deduplicated: true }
        }
        const id = this.random(); const createdAt = now(this.clock)
        this.db.prepare('INSERT INTO backup_records(id,file_name,whole_sha256,size_bytes,schema_version,created_at) VALUES(?,?,?,?,?,?)').run(id, fileName, verified.sha256, bytes.length, verified.schemaVersion, createdAt)
        const parts = this._storeChunks(bytes); const put = this.db.prepare('INSERT INTO backup_parts(backup_id,seq,hash,size_bytes) VALUES(?,?,?,?)'); for (const p of parts) put.run(id, p.seq, p.hash, p.size)
        this._audit('backup.save', { id, fileName, size: bytes.length, schemaVersion: verified.schemaVersion, sha256: verified.sha256 })
        return { id, fileName, file, sha256: verified.sha256, size: bytes.length, schemaVersion: verified.schemaVersion, createdAt }
      }, 'backup-save')
      if (result.deduplicated) ignoreCode(() => fs.rmSync(file, { force: true }), ['ENOENT'])
      return result
    } catch (error) {
      ignoreCode(() => fs.rmSync(file, { force: true }), ['ENOENT'])
      if (error instanceof ShellDockStorageError) throw error
      if (isBusy(error)) throw new ShellDockStorageError('BACKUP_BUSY', '数据库繁忙，备份记录未写入（外部写事务占用）；未留下半成品，可稍后重试', { cause: error })
      throw new ShellDockStorageError('BACKUP_WRITE_FAILED', '写入备份记录失败（磁盘空间、权限或文件系统错误）；未留下半成品：' + String(error?.message || error), { cause: error })
    }
  }
  setQuota(input = {}) {
    this.assertOpen(); const next = normalizeQuota(input, this.quota)
    return this._tx(() => { this._setMeta('storage_quota', JSON.stringify(next)); this.quota = next; this._audit('quota.set', next); return { quota: { ...next } } }, 'quota-set')
  }
  getQuota() { this.assertOpen(); return { ...this.quota } }
  storageUsage() {
    this.assertOpen()
    const one = sql => Number(this.db.prepare(sql).get().v || 0)
    const archiveBytes = one('SELECT COALESCE(SUM(size_bytes),0) AS v FROM archive_revisions')
    // A mapping keeps its latest synced snapshot plus all unresolved attempts, even above the byte quota.
    const workspaceBytes = one('SELECT COALESCE(SUM(size_bytes),0) AS v FROM workspace_backups')
    const backupBytes = workspaceBytes + one('SELECT COALESCE(SUM(size_bytes),0) AS v FROM backup_records')
    const blobBytes = one('SELECT COALESCE(SUM(size_bytes),0) AS v FROM blobs')
    const backupRecords = one('SELECT COUNT(*) AS v FROM backup_records')
    const states = {}; let protectedRevisions = one('SELECT COUNT(*) AS v FROM workspace_backups WHERE protected=1')
    for (const row of this.db.prepare('SELECT state, COUNT(*) AS c, COALESCE(SUM(size_bytes),0) AS b FROM archive_revisions GROUP BY state').all()) { states[row.state] = { count: Number(row.c), bytes: Number(row.b) }; if (PROTECTED_STATES.includes(row.state)) protectedRevisions += Number(row.c) }
    const backupsDir = path.join(this.dir, 'backups'); let backupFiles = 0, backupFileBytes = 0
    if (fs.existsSync(backupsDir)) for (const name of fs.readdirSync(backupsDir)) { if (!/^shelldock-.*\.sqlite$/.test(name)) continue; const st = fs.statSync(path.join(backupsDir, name)); if (!st.isFile()) continue; backupFiles++; backupFileBytes += st.size }
    const fileSize = f => { try { return fs.statSync(f).size } catch { return 0 } }
    const dbFileBytes = fileSize(this.dbPath) + fileSize(this.dbPath + '-wal') + fileSize(this.dbPath + '-shm')
    const accountedBytes = archiveBytes + backupBytes
    const withinQuota = this.quota.maxBytes === null || this.quota.maxBytes === undefined || accountedBytes <= this.quota.maxBytes
    return { accountedBytes, archiveBytes, backupBytes, blobBytes, dbFileBytes, backupFileBytes, diskBytes: dbFileBytes + backupFileBytes, backupRecords, backupFiles, states, protectedRevisions, quota: { ...this.quota }, withinQuota }
  }
  /**
   * Evict only reclaimable data until accounted bytes fit the quota:
   *  1) older synced revisions that have a newer synced revision in the same archive;
   *  2) whole archives only when every revision is synced and phase 1 did not touch them;
   *  3) (when pruneBackups is on) oldest verified backups, always retaining the newest valid one.
   * pending / conflict / failed_rollback revisions are never evicted.
   */
  enforceQuota() {
    this.assertOpen()
    const before = this.storageUsage()
    const evicted = { archiveRevisions: [], archives: [], backups: [] }
    if (before.withinQuota) return { ok: true, quota: { ...this.quota }, before, after: before, evicted, reclaimedBlobs: 0, kept: { protectedRevisions: before.protectedRevisions, retainedBackups: before.backupRecords, protectedStates: [...PROTECTED_STATES] }, failures: [] }
    const max = this.quota.maxBytes
    const backupsDir = path.join(this.dir, 'backups')
    const backupFileValid = rec => { const f = path.join(backupsDir, rec.file_name); if (!fs.existsSync(f)) return false; const v = verifyBackupFile(f); return v.ok && v.sha256 === rec.whole_sha256 }
    let reclaimedBlobs = 0
    this._tx(() => {
      let total = before.accountedBytes
      // Phase 1: obsolete synced revisions with a newer synced edition.
      const touched = new Set()
      const stale = this.db.prepare("SELECT r.archive_id, r.version, r.size_bytes FROM archive_revisions r WHERE r.state='synced' AND EXISTS (SELECT 1 FROM archive_revisions r2 WHERE r2.archive_id=r.archive_id AND r2.state='synced' AND r2.version > r.version) ORDER BY r.created_at ASC, r.archive_id ASC, r.version ASC").all()
      for (const row of stale) {
        if (total <= max) break
        const changes = this.db.prepare("DELETE FROM archive_revisions WHERE archive_id=? AND version=? AND state='synced'").run(row.archive_id, row.version).changes
        if (changes) { evicted.archiveRevisions.push({ archiveId: row.archive_id, version: row.version, bytes: row.size_bytes }); total -= row.size_bytes; touched.add(row.archive_id) }
      }
      // Phase 2: whole archives whose every revision is synced and which phase 1 did not touch.
      const whole = this.db.prepare("SELECT a.id AS id, SUM(r.size_bytes) AS bytes, MAX(r.created_at) AS latest, GROUP_CONCAT(r.version) AS versions FROM archives a JOIN archive_revisions r ON r.archive_id=a.id GROUP BY a.id HAVING SUM(CASE WHEN r.state='synced' THEN 0 ELSE 1 END)=0 ORDER BY latest ASC, a.id ASC").all()
      for (const row of whole) {
        if (total <= max) break
        if (touched.has(row.id)) continue
        const versions = String(row.versions).split(',').map(Number)
        const changes = this.db.prepare('DELETE FROM archives WHERE id=?').run(row.id).changes
        if (changes) { evicted.archives.push({ id: row.id, versions, bytes: row.bytes }); total -= row.bytes }
      }
      // Phase 3: oldest verified backups, keeping the newest valid one.
      if (this.quota.pruneBackups) {
        const recs = this.db.prepare('SELECT * FROM backup_records ORDER BY created_at ASC, id ASC').all()
        const valid = recs.filter(backupFileValid)
        const keepId = valid.length ? valid[valid.length - 1].id : null
        for (const rec of valid) {
          if (total <= max) break
          if (rec.id === keepId) continue
          const changes = this.db.prepare('DELETE FROM backup_records WHERE id=?').run(rec.id).changes
          if (changes) { evicted.backups.push({ id: rec.id, fileName: rec.file_name, bytes: rec.size_bytes, fileRemoved: false }); total -= rec.size_bytes }
        }
      }
      reclaimedBlobs = this._collectGarbage()
      this._audit('quota.evict', { before: before.accountedBytes, after: total, archiveRevisions: evicted.archiveRevisions.map(e => ({ archiveId: e.archiveId, version: e.version })), archives: evicted.archives.map(e => e.id), backups: evicted.backups.map(e => e.id), reclaimedBlobs })
    }, 'quota-evict')
    const failures = []
    for (const b of evicted.backups) {
      const f = path.join(backupsDir, b.fileName)
      try { if (fs.existsSync(f)) fs.rmSync(f); b.fileRemoved = true } catch (error) { failures.push({ kind: 'backup-file', id: b.id, fileName: b.fileName, error: String(error?.message || error) }) }
    }
    const after = this.storageUsage()
    return { ok: after.withinQuota, quota: { ...this.quota }, before, after, evicted, reclaimedBlobs, kept: { protectedRevisions: after.protectedRevisions, retainedBackups: after.backupRecords, protectedStates: [...PROTECTED_STATES] }, failures }
  }
  pruneBackups(options = {}) {
    this.assertOpen(); const keep = options.keep ?? 1
    if (!Number.isInteger(keep) || keep < 1) throw new ShellDockStorageError('INVALID_PRUNE_OPTIONS', 'keep 必须是 >= 1 的整数')
    const removeInvalid = options.removeInvalid !== false
    const backupsDir = path.join(this.dir, 'backups')
    const rows = this.db.prepare('SELECT * FROM backup_records ORDER BY created_at DESC, id DESC').all()
    const keepIds = []; const invalidKept = []; const removals = []
    for (const rec of rows) {
      const file = path.join(backupsDir, rec.file_name); let valid = false
      if (fs.existsSync(file)) { const v = verifyBackupFile(file); valid = v.ok && v.sha256 === rec.whole_sha256 }
      if (valid) { if (keepIds.length < keep) keepIds.push(rec.id); else removals.push({ id: rec.id, fileName: rec.file_name, bytes: rec.size_bytes, reason: 'retention', fileRemoved: false }) }
      else if (removeInvalid) removals.push({ id: rec.id, fileName: rec.file_name, bytes: rec.size_bytes, reason: 'invalid', fileRemoved: false })
      else invalidKept.push(rec.id)
    }
    if (!removals.length) return { removed: [], kept: keepIds, invalidKept, reclaimedBlobs: 0 }
    const reclaimedBlobs = this._tx(() => {
      const del = this.db.prepare('DELETE FROM backup_records WHERE id=?'); for (const r of removals) del.run(r.id)
      const reclaimed = this._collectGarbage()
      this._audit('backup.prune', { removed: removals.map(r => ({ id: r.id, reason: r.reason })), kept: keepIds, reclaimedBlobs: reclaimed })
      return reclaimed
    }, 'backup-prune')
    for (const r of removals) { const f = path.join(backupsDir, r.fileName); try { if (fs.existsSync(f)) { fs.rmSync(f); r.fileRemoved = true } } catch (error) { r.error = String(error?.message || error) } }
    return { removed: removals, kept: keepIds, invalidKept, reclaimedBlobs }
  }
  removeBackup(id) {
    this.assertOpen(); const rec = this.db.prepare('SELECT * FROM backup_records WHERE id=?').get(id)
    if (!rec) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '备份不存在')
    const file = path.join(this.dir, 'backups', rec.file_name)
    if (fs.existsSync(file)) { try { fs.rmSync(file) } catch (error) { throw new ShellDockStorageError('BACKUP_REMOVE_FAILED', '无法删除备份文件（权限或占用）；记录保持不变：' + String(error?.message || error), { cause: error }) } }
    const reclaimedBlobs = this._tx(() => { this.db.prepare('DELETE FROM backup_records WHERE id=?').run(id); const reclaimed = this._collectGarbage(); this._audit('backup.remove', { id, fileName: rec.file_name, reclaimedBlobs: reclaimed }); return reclaimed }, 'backup-remove')
    return { id, fileName: rec.file_name, deletedFile: true, reclaimedBlobs }
  }
  readBackup(id) { this.assertOpen(); const rec = this.db.prepare('SELECT * FROM backup_records WHERE id=?').get(id); if (!rec) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '备份不存在'); const rows = this.db.prepare('SELECT hash,size_bytes FROM backup_parts WHERE backup_id=? ORDER BY seq').all(id); return { ...rec, data: this._readChunks(rows, rec.size_bytes, rec.whole_sha256) } }
  // A restored database only remembers backups made *before* its own snapshot.
  // Include other physical snapshots for inspection, never for pruning by record id.
  _untrackedBackups(registered) {
    const dir = path.join(this.dir, 'backups')
    if (!fs.existsSync(dir)) return []
    const rows = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fileName = entry.name
      if (!entry.isFile() || !/^shelldock-.*[.]sqlite$/.test(fileName) || registered.has(fileName)) continue
      const file = path.join(dir, fileName)
      const stat = fs.statSync(file)
      const check = this.verifyFile(file)
      rows.push({ id: 'untracked:' + sha256(fileName), fileName, file, registered: false,
        createdAt: stat.mtime.toISOString(), size: stat.size, sha256: check.sha256 ?? null,
        schemaVersion: check.schemaVersion ?? null, verified: check.ok,
        issue: check.ok ? null : check.code || 'BACKUP_INVALID' })
    }
    return rows
  }
  listBackups({ includeUntracked = false } = {}) {
    this.assertOpen()
    const records = this.db.prepare(`SELECT id,file_name AS fileName,whole_sha256 AS sha256,size_bytes AS size,
      schema_version AS schemaVersion,created_at AS createdAt FROM backup_records ORDER BY created_at DESC,rowid DESC`).all()
    const rows = records.map(record => {
      const file = path.join(this.dir, 'backups', record.fileName)
      const check = fs.existsSync(file) ? this.verifyFile(file) : { ok: false, code: 'BACKUP_NOT_FOUND' }
      const issue = !check.ok ? check.code || 'BACKUP_INVALID'
        : check.sha256 !== record.sha256 || check.size !== record.size ? 'BACKUP_HASH_MISMATCH' : null
      return { ...record, file, verified: !issue, issue, registered: true }
    })
    if (!includeUntracked) return rows
    return rows.concat(this._untrackedBackups(new Set(records.map(row => row.fileName))))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  /** Re-hash every blob and every archive / backup revision part (and optionally backup files on disk). Read-only. */
  verifyIntegrity(options = {}) {
    this.assertOpen()
    const errors = []; const checked = { blobs: 0, archiveRevisions: 0, archives: 0, backups: 0, backupFiles: 0, workspaceBackups: 0 }
    const blobs = new Map()
    for (const row of this.db.prepare('SELECT hash,size_bytes,data FROM blobs').all()) {
      checked.blobs++; const bytes = Buffer.from(row.data); const ok = bytes.length === row.size_bytes && sha256(bytes) === row.hash
      if (!ok) errors.push({ scope: 'blob', id: row.hash, reason: 'blob 长度或 SHA-256 不符' })
      blobs.set(row.hash, { bytes, ok })
    }
    const blobMeta = new Map(); for (const row of this.db.prepare('SELECT hash,size_bytes FROM blobs').all()) blobMeta.set(row.hash, row.size_bytes)
    const checkParts = (parts, sizeBytes, wholeSha, scope, id, version) => {
      const chunks = []; let total = 0; let bad = false
      for (const part of parts) {
        const blob = blobs.get(part.hash)
        const good = Boolean(blob && blob.ok && blob.bytes.length === part.size_bytes && blobMeta.get(part.hash) === part.size_bytes && sha256(blob.bytes) === part.hash)
        if (!good) { bad = true; errors.push({ scope, id, version: version === undefined ? null : version, seq: part.seq === undefined ? null : part.seq, reason: '分块缺失、长度不符或哈希不符' }); continue }
        chunks.push(blob.bytes); total += blob.bytes.length
      }
      const out = Buffer.concat(chunks)
      if (total !== sizeBytes) { bad = true; errors.push({ scope, id, version: version === undefined ? null : version, reason: '总长度不符' }) }
      if (sha256(out) !== wholeSha) { bad = true; errors.push({ scope, id, version: version === undefined ? null : version, reason: '整份 SHA-256 不符' }) }
      return !bad
    }
    for (const archive of this.db.prepare('SELECT id FROM archives ORDER BY id').all()) {
      checked.archives++
      for (const rev of this.db.prepare('SELECT * FROM archive_revisions WHERE archive_id=? ORDER BY version').all(archive.id)) {
        checked.archiveRevisions++
        const parts = this.db.prepare('SELECT seq,hash,size_bytes FROM archive_parts WHERE archive_id=? AND version=? ORDER BY seq').all(archive.id, rev.version)
        if (!parts.length) errors.push({ scope: 'archive', id: archive.id, version: rev.version, reason: '修订没有分块记录' })
        else checkParts(parts, rev.size_bytes, rev.whole_sha256, 'archive', archive.id, rev.version)
      }
    }
    for (const rec of this.db.prepare('SELECT id,size_bytes,whole_sha256 FROM workspace_backups').all()) {
      checked.workspaceBackups++
      const parts = this.db.prepare('SELECT seq,hash,size_bytes FROM workspace_backup_parts WHERE backup_id=? ORDER BY seq').all(rec.id)
      if (!parts.length || parts.some((p, i) => p.seq !== i)) errors.push({ scope: 'workspace-backup', id: rec.id, reason: '备份分块缺失或顺序错误' })
      else checkParts(parts, rec.size_bytes, rec.whole_sha256, 'workspace-backup', rec.id, undefined)
    }
    const backupsDir = path.join(this.dir, 'backups')
    for (const rec of this.db.prepare('SELECT * FROM backup_records ORDER BY id').all()) {
      checked.backups++
      const parts = this.db.prepare('SELECT seq,hash,size_bytes FROM backup_parts WHERE backup_id=? ORDER BY seq').all(rec.id)
      if (!parts.length) errors.push({ scope: 'backup', id: rec.id, reason: '备份没有分块记录' })
      else checkParts(parts, rec.size_bytes, rec.whole_sha256, 'backup', rec.id, undefined)
      if (options.verifyBackupFiles !== false) {
        checked.backupFiles++; const file = path.join(backupsDir, rec.file_name)
        if (!fs.existsSync(file)) errors.push({ scope: 'backup-file', id: rec.id, fileName: rec.file_name, reason: '备份文件缺失' })
        else { const v = verifyBackupFile(file); if (!v.ok) errors.push({ scope: 'backup-file', id: rec.id, fileName: rec.file_name, reason: v.reason }); else if (v.sha256 !== rec.whole_sha256) errors.push({ scope: 'backup-file', id: rec.id, fileName: rec.file_name, reason: '备份文件 SHA-256 与记录不符' }) }
      }
    }
    // The default result describes the live store. A full on-disk scan also checks
    // physical snapshots outside this database's historical registry.
    if (options.verifyBackupFiles === true) {
      const names = this.db.prepare('SELECT file_name FROM backup_records').all()
      const extra = this._untrackedBackups(new Set(names.map(row => row.file_name)))
      checked.untrackedBackups = extra.length
      for (const row of extra) if (!row.verified) {
        errors.push({ scope: 'untracked-backup', id: row.id, fileName: row.fileName, reason: row.issue })
      }
    }
    return { ok: errors.length === 0, errors, checked }
  }

  /** Internal audit writer; always inside the caller's transaction. Secrets are redacted before persisting. */
  _audit(action, detail = {}) {
    if (typeof action !== 'string' || !/^[a-z][a-z0-9.-]{1,60}$/.test(action)) throw new ShellDockStorageError('INVALID_AUDIT', '审计动作名无效')
    let text = JSON.stringify(detail === undefined ? {} : detail)
    const scan = scanSecrets(text)
    if (scan.total > 0) {
      let parsed; try { parsed = JSON.parse(scan.redacted) } catch { parsed = { redacted: true } }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsed._redactions = scan.total; else parsed = { value: parsed, _redactions: scan.total }
      text = JSON.stringify(parsed)
    }
    this.db.prepare('INSERT INTO audit_log(at,action,detail_json) VALUES(?,?,?)').run(now(this.clock), action, text)
    return scan.total
  }
  recordAudit(action, detail = {}) { this.assertOpen(); return this._tx(() => ({ ok: true, redactions: this._audit(action, detail) }), 'audit-record') }
  listAudit(options = {}) {
    this.assertOpen()
    const limit = typeof options === 'number' ? options : (options?.limit ?? 100)
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ShellDockStorageError('INVALID_AUDIT', 'limit 必须是 1..1000 的整数')
    const action = options && typeof options === 'object' ? options.action : undefined
    let rows
    if (action !== undefined) { if (typeof action !== 'string') throw new ShellDockStorageError('INVALID_AUDIT', 'action 必须是字符串'); rows = this.db.prepare('SELECT seq,at,action,detail_json FROM audit_log WHERE action=? ORDER BY seq DESC LIMIT ?').all(action, limit) }
    else rows = this.db.prepare('SELECT seq,at,action,detail_json FROM audit_log ORDER BY seq DESC LIMIT ?').all(limit)
    return rows.map(row => ({ seq: row.seq, at: row.at, action: row.action, detail: JSON.parse(row.detail_json) }))
  }
  exportAudit(options = {}) {
    this.assertOpen(); const format = options.format ?? 'json'
    if (format !== 'json' && format !== 'text') throw new ShellDockStorageError('INVALID_AUDIT', 'format 必须是 json 或 text')
    const entries = this.listAudit({ limit: options.limit ?? 1000, action: options.action })
    let content = format === 'json' ? JSON.stringify(entries, null, 2) : entries.map(e => e.at + ' ' + e.action + ' ' + JSON.stringify(e.detail)).join('\n') + (entries.length ? '\n' : '')
    const scan = scanSecrets(content)
    if (options.reject && !scan.clean) throw new SecretLeakError(scan.counts, scan.total, '审计导出')
    return { format, clean: scan.clean, redactions: scan.total, counts: scan.counts, count: entries.length, content: scan.redacted }
  }
  /** Whole-payload sync encryption helpers. The key is supplied by the caller and never persisted. */
  encryptSyncPayload(payload, key, options = {}) { this.assertOpen(); return encryptSyncPayload(payload, key, options) }
  decryptSyncPayload(envelope, key, options = {}) { this.assertOpen(); return decryptSyncPayload(envelope, key, options) }
  close() { if (this.closed) return; this.closed = true; try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {} this.db.close(); for (const suffix of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) secureFile(path.join(this.dir, suffix)) }
}

/** Validate candidates in newest-first order; a failed verification never touches the primary. */
export function restoreLatestValidBackup(options = {}) {
  const dir = options.dataDir || resolveDataDir(); const backups = path.join(dir, 'backups'); const main = path.join(dir, DB_FILE); const marker = path.join(dir, RECOVERY_MARKER)
  if (!fs.existsSync(backups)) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '没有可用于恢复的备份')
  const lockPath = path.join(dir, RESTORE_LOCK); const token = crypto.randomBytes(8).toString('hex'); const staleMs = Number.isFinite(options.lockStaleMs) && options.lockStaleMs >= 0 ? options.lockStaleMs : 10 * 60 * 1000
  const acquire = () => fs.openSync(lockPath, 'wx', 0o600)
  let lockFd; try { lockFd = acquire() } catch (error) {
    if (error?.code === 'EEXIST') { let stale = false; try { stale = Date.now() - fs.statSync(lockPath).mtimeMs > staleMs } catch {} if (stale) { try { fs.rmSync(lockPath, { force: true }) } catch {} try { lockFd = acquire() } catch (retryError) { if (retryError?.code === 'EEXIST') throw new ShellDockStorageError('RESTORE_IN_PROGRESS', '已有恢复操作正在进行'); throw new ShellDockStorageError('RESTORE_WRITE_FAILED', '无法创建恢复锁（权限或磁盘写入失败）：' + String(retryError?.message || retryError), { cause: retryError }) } } else throw new ShellDockStorageError('RESTORE_IN_PROGRESS', '已有恢复操作正在进行') } else throw new ShellDockStorageError('RESTORE_WRITE_FAILED', '无法创建恢复锁（权限或磁盘写入失败）：' + String(error?.message || error), { cause: error })
  }
  if (lockFd !== undefined) { try { fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token })) } catch {} }
  let temp = null
  try {
    const names = fs.readdirSync(backups).filter(n => /^shelldock-.*\.sqlite$/.test(n))
    let candidates = names.map(n => { const file = path.join(backups, n); const s = fs.statSync(file); return { file, n, mtime: s.mtimeMs, mtimeNs: s.mtimeNs ?? BigInt(Math.trunc(s.mtimeMs * 1e6)) } }).sort((a, b) => a.mtimeNs > b.mtimeNs ? -1 : a.mtimeNs < b.mtimeNs ? 1 : 0)
    if (options.backupFileName !== undefined && options.backupFileName !== null) { const wanted = path.basename(String(options.backupFileName)); candidates = candidates.filter(c => c.n === wanted); if (!candidates.length) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '指定的备份文件不存在：' + wanted) } else if (!candidates.length) throw new ShellDockStorageError('BACKUP_NOT_FOUND', '没有可用于恢复的备份')
    const expectedSha256 = options.expectedSha256 ?? null; let chosen = null; const rejected = []
    for (const c of candidates) {
      const v = verifyBackupFile(c.file);
      if (!v.ok) { rejected.push({ file: c.n, code: v.code || 'BACKUP_INVALID', reason: v.reason || 'schema incompatible' }); continue }
      if (expectedSha256 && String(expectedSha256).toLowerCase() !== v.sha256) { rejected.push({ file: c.n, code: 'BACKUP_HASH_MISMATCH', reason: 'sha256 与预期不一致' }); continue }
      chosen = { ...c, ...v }; break
    }
    if (!chosen) {
      if (expectedSha256 && rejected.some(item => item.code === 'BACKUP_HASH_MISMATCH')) {
        throw Object.assign(new ShellDockStorageError('BACKUP_HASH_MISMATCH', '备份哈希与预期不一致；主库未改动'), { rejected, expectedSha256 })
      }
      if (expectedSha256 && rejected.length === 1) {
        const incompatible = rejected[0].code === 'BACKUP_INCOMPATIBLE'
        throw Object.assign(new ShellDockStorageError(incompatible ? 'BACKUP_INCOMPATIBLE' : 'BACKUP_INVALID',
          incompatible ? '备份版本不兼容；主库未改动' : '备份损坏或不可读；主库未改动'), { rejected })
      }
      throw Object.assign(new ShellDockStorageError('NO_VALID_BACKUP', '没有校验通过的兼容备份；主库未改动'), { rejected })
    }
    const rand = crypto.randomBytes(4).toString('hex'); temp = path.join(dir, `${DB_FILE}.restore-${process.pid}-${rand}`)
    try { fs.copyFileSync(chosen.file, temp); secureFile(temp) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {} temp = null; throw new ShellDockStorageError('RESTORE_WRITE_FAILED', '无法写入恢复临时副本（权限或磁盘空间不足）：' + String(error?.message || error), { cause: error }) }
    const copyCheck = verifyBackupFile(temp); if (!copyCheck.ok || copyCheck.sha256 !== chosen.sha256) { try { fs.rmSync(temp, { force: true }) } catch {} temp = null; throw new ShellDockStorageError('RESTORE_COPY_INVALID', '恢复临时副本校验失败；主库未改动') }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + rand; const quarantine = path.join(dir, 'quarantine', 'restore-previous-' + stamp)
    const haveOld = DB_SIDECARS.some(suffix => fs.existsSync(path.join(dir, suffix))); const moved = []
    const rollback = () => { const failed = []; for (const suffix of moved) { try { fs.renameSync(path.join(quarantine, suffix), path.join(dir, suffix)) } catch (e) { failed.push({ suffix, error: String(e?.message || e) }) } } try { fs.rmSync(quarantine, { recursive: true, force: true }) } catch {} return failed }
    if (haveOld) {
      try { ensurePrivateDir(quarantine); for (const suffix of DB_SIDECARS) { const current = path.join(dir, suffix); if (fs.existsSync(current)) { fs.renameSync(current, path.join(quarantine, suffix)); moved.push(suffix) } } } catch (error) { const failed = rollback(); throw Object.assign(new ShellDockStorageError('RESTORE_WRITE_FAILED', '无法移走旧主库（可能被占用或无权限）；' + (failed.length ? '回滚失败：' + JSON.stringify(failed) : '已回滚'), { cause: error }), { rollbackFailed: failed }) }
    }
    try { fs.renameSync(temp, main); temp = null } catch (error) { const failed = rollback(); throw Object.assign(new ShellDockStorageError('RESTORE_WRITE_FAILED', '无法替换主库（权限或占用）；' + (failed.length ? '回滚失败：' + JSON.stringify(failed) : '已回滚旧主库'), { cause: error }), { rollbackFailed: failed }) }
    if (options.fault === 'restore-commit' || options.fault === 'after-swap') { try { fs.rmSync(main, { force: true }) } catch {} const failed = rollback(); throw Object.assign(new ShellDockStorageError('RESTORE_FAILED', '已注入恢复提交故障；旧主库已回滚保持不变' + (failed.length ? '（部分回滚失败：' + JSON.stringify(failed) + '）' : '')), { rolledBack: failed.length === 0, rollbackFailed: failed }) }
    ignoreCode(() => fs.rmSync(marker, { force: true }), ['ENOENT']); secureFile(main)
    let bytes = chosen.size; try { bytes = fs.statSync(main).size } catch {}
    const warnings = rejected.length ? [{ code: 'RESTORE_FALLBACK_OLDER', skipped: rejected }] : []
    return { restoredFrom: chosen.n, sha256: chosen.sha256, schemaVersion: chosen.schemaVersion, bytes, previousQuarantine: haveOld ? quarantine : null, rolledBack: false, warnings }
  } finally {
    if (temp) { try { fs.rmSync(temp, { force: true }) } catch {} }
    if (lockFd !== undefined) { try { fs.closeSync(lockFd) } catch {}; try { const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')); if (cur && cur.token === token) fs.rmSync(lockPath, { force: true }) } catch {} }
  }
}
export function verifyBackupFile(file) {
  let db; try {
    db = new DatabaseSync(file, { readOnly: true }); const rows = db.prepare('PRAGMA integrity_check').all(); if (rows.length !== 1 || rows[0].integrity_check !== 'ok') return { ok: false, reason: 'integrity_check failed' }; const schemaVersion = Number(db.prepare('PRAGMA user_version').get().user_version)
    if (schemaVersion !== SCHEMA_VERSION) return { ok: false, code: 'BACKUP_INCOMPATIBLE', schemaVersion, reason: `schema ${schemaVersion} 与当前支持 ${SCHEMA_VERSION} 不兼容` }
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    const required = [
      'meta', 'settings', 'layout', 'blobs', 'archives', 'archive_revisions', 'archive_parts', 'backup_records', 'backup_parts',
      'folders', 'hosts', 'known_hosts', 'audit_log', 'workspace_mappings', 'workspace_pending', 'workspace_sync',
      'workspace_backups', 'workspace_backup_parts',
    ]
    if (!required.every(name => tables.has(name))) return { ok: false, reason: '缺少 ShellDock 数据表' }
    if (!db.prepare('PRAGMA table_info(hosts)').all().some(column => column.name === 'options_json')) return { ok: false, reason: '主机表缺少高级选项列' }
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(row => [row.key, row.value])); if (meta.application !== 'shelldock' || meta.schema_version !== String(schemaVersion)) return { ok: false, reason: 'ShellDock schema 标识不匹配' }
    const layout = db.prepare('SELECT value_json FROM layout WHERE id=1').get(); if (!layout) return { ok: false, reason: '缺少布局记录' }; let parsed; try { parsed = JSON.parse(layout.value_json) } catch { return { ok: false, reason: '布局 JSON 无效' } } validateLayout(parsed)
    const settingKeys = new Set(db.prepare('SELECT key FROM settings').all().map(row => row.key))
    // Only accept exact older v4 inventories, never an incomplete feature group.
    const missing = SETTINGS.filter(item => !settingKeys.has(item.key)).map(item => item.key)
    const beforeInput = [...PERFORMANCE_KEYS, ...INPUT_KEYS]
    const beforeDisplay = [...beforeInput, ...DISPLAY_KEYS]
    const beforeHistory = [...beforeDisplay, 'terminal.commandBar', 'terminal.showHistory']
    const inventories = settingKeys.has('terminal.rightClickPaste')
      ? [beforeInput, beforeDisplay, beforeHistory] : [PERFORMANCE_KEYS]
    const legacy = inventories.some(keys => keys.length === missing.length && keys.every(key => missing.includes(key)))
    if (missing.length && !legacy) return { ok: false, reason: '设置记录不完整' }
    const blobStmt = db.prepare('SELECT data, size_bytes FROM blobs WHERE hash=?'); let checkedBlobs = 0
    for (const row of db.prepare('SELECT hash, size_bytes, data FROM blobs').all()) { const data = row.data; if (!(data instanceof Uint8Array)) return { ok: false, reason: `blob ${row.hash} 数据无效` }; const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength); if (Number(row.size_bytes) !== buf.length || sha256(buf) !== row.hash) return { ok: false, reason: `blob ${row.hash} 哈希或大小不符` }; checkedBlobs++ }
    const verifyParts = (label, parts, sizeBytes, wholeSha) => { if (parts.length !== 1 || parts[0].integrity_check !== 'ok') return { ok: false, reason: `${label} 无法读取分块` }; const list = parts[0].parts; const chunks = []; let total = 0; for (let i = 0; i < list.length; i++) { const part = list[i]; if (Number(part.seq) !== i) return { ok: false, reason: `${label} 分块序号不连续` }; const blob = blobStmt.get(part.hash); if (!blob) return { ok: false, reason: `${label} 第 ${i} 块缺少 blob` }; const bdata = blob.data; const buf = Buffer.from(bdata.buffer, bdata.byteOffset, bdata.byteLength); if (Number(part.size_bytes) !== buf.length || Number(blob.size_bytes) !== buf.length || sha256(buf) !== part.hash) return { ok: false, reason: `${label} 第 ${i} 块哈希或大小不符` }; chunks.push(buf); total += buf.length } if (total !== Number(sizeBytes)) return { ok: false, reason: `${label} 总大小不符` }; if (sha256(Buffer.concat(chunks)) !== wholeSha) return { ok: false, reason: `${label} 整份 sha256 不符` }; return { ok: true } }
    const partsFor = (sql, ...args) => db.prepare(sql).all(...args)
    let archiveRevisions = 0
    for (const row of db.prepare('SELECT archive_id,version,whole_sha256,size_bytes FROM archive_revisions ORDER BY archive_id,version').all()) {
      if (!/^[a-f0-9]{64}$/.test(row.whole_sha256)) return { ok: false, reason: '归档修订记录不一致' }
      const parts = partsFor('SELECT seq,hash,size_bytes FROM archive_parts WHERE archive_id=? AND version=? ORDER BY seq', row.archive_id, row.version)
      const res = verifyParts(`归档 ${row.archive_id} v${row.version}`, [{ integrity_check: 'ok', parts }], row.size_bytes, row.whole_sha256); if (!res.ok) return res; archiveRevisions++
    }
    let backups = 0
    for (const row of db.prepare('SELECT id,whole_sha256,size_bytes FROM backup_records ORDER BY id').all()) {
      if (!/^[a-f0-9]{64}$/.test(row.whole_sha256)) return { ok: false, reason: '备份记录不一致' }
      const parts = partsFor('SELECT seq,hash,size_bytes FROM backup_parts WHERE backup_id=? ORDER BY seq', row.id)
      const res = verifyParts(`备份 ${row.id}`, [{ integrity_check: 'ok', parts }], row.size_bytes, row.whole_sha256); if (!res.ok) return res; backups++
    }
    let workspaceBackups = 0
    for (const row of db.prepare('SELECT id,whole_sha256,size_bytes FROM workspace_backups').all()) {
      const parts = partsFor('SELECT seq,hash,size_bytes FROM workspace_backup_parts WHERE backup_id=? ORDER BY seq', row.id)
      if (!parts.length) return { ok: false, reason: '受管备份没有分块记录' }
      const res = verifyParts('受管备份', [{ integrity_check: 'ok', parts }], row.size_bytes, row.whole_sha256)
      if (!res.ok) return res
      workspaceBackups++
    }
    const bytes = fs.readFileSync(file)
    return { ok: true, schemaVersion, sha256: sha256(bytes), size: bytes.length, checked: { blobs: checkedBlobs, archiveRevisions, backups, workspaceBackups } }
  } catch (error) { return { ok: false, reason: String(error.message || error) } } finally { try { db?.close() } catch {} }
}

export const SHELLDOCK_STORAGE_INFO = Object.freeze({ dbFile: DB_FILE, schemaVersion: SCHEMA_VERSION, chunkSize: CHUNK_SIZE, tools: LAYOUT_TOOLS })
