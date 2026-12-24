/**
 * ShellDock storage administration API (Stage01/Stage02 acceptance gaps).
 *
 * Integration (done outside this file, in src/host/api.js):
 *   const handled = await handleStorageApi({ req, res, route, url, method, send, readJson, logger, store, ... })
 *   if (handled) return
 * Keep the existing GET/POST fallthrough ordering; `route` is the path after `/shelldock/api`.
 * The handler sends its own JSON response and returns true when it handled the request, false when
 * the route is not under `/storage/`. Errors are thrown with { status, code, message, details } so
 * the existing api.js catch/errorInfo block serializes them as { ok:false, error:{...} }.
 *
 * Routes:
 *   GET  /storage/status           -> { ok:true, status }
 *   POST /storage/quota            { maxBytes?: int>=0|null, pruneBackups?: boolean } -> { ok:true, quota, usage }
 *   POST /storage/backup           {} -> 201 { ok:true, backup, backups, usage }
 *   POST /storage/verify           { backupId? } -> 200 { ok:true, target, result } (result.ok=false is NOT a transport failure)
 *   POST /storage/restore          { backupId } | { latest:true }, optional expectedSha256 -> { ok:true, restored, usage, quota, backups, warnings }
 *   POST /storage/import-legacy    { sources? } | { dir? }, cleanup? -> { ok:true, imported }
 *   POST /storage/cleanup-legacy   { importId|batchId, dir?, undo? } -> { ok:true, cleanup } | { ok:true, undo }
 *   POST /storage/enforce-quota    {} -> { ok:true, enforced } (unmet quota -> 409 QUOTA_NOT_ENFORCED)
 *   POST /storage/audit/export     { format?, limit?, action?, reject? } -> { ok:true, audit }
 *   POST /storage/sync/encrypt     { payload, keyBase64, aad? } -> { ok:true, encryption }
 *
 * Restore lifecycle: this handler owns close -> restoreLatestValidBackup -> reopen. The default
 * opener is openShellDockStore reusing the live store's clock/random/tuning options; the fresh
 * instance's own properties are copied onto the original `store` object so closures held by
 * api.js (connections/terminal/transfers/monitor) keep working. A caller may pass `openStore`
 * (sync or async function ({ dataDir, store, restored, restoredFrom, sha256 }) => freshStore)
 * when it maintains extra per-store resources, or `openStore: null` to declare restart-required.
 * With openStore:null the API returns 423 RESTORE_UNAVAILABLE { reason:'REOPEN_UNAVAILABLE',
 * retryable:false, primaryUntouched:true } and never closes or modifies the primary store.
 * If restore itself fails, the original primary is reopened and the original error is thrown;
 * if reopening fails after a successful restore, 500 RESTORE_REOPEN_FAILED is returned with
 * { state, restoredFrom, sha256, retryable:true } (never a fake success).
 * `onStoreReopened(store)` is awaited on every successful reopen (also after a failed restore);
 * errors thrown by that hook are logged and do not change the response.
 *
 * Security: responses never include dataDir, dbPath, backup absolute paths, quarantine/evidence
 * paths or sync keys. Sync keys are zeroed in finally and never persisted or echoed.
 * POST bodies must be JSON objects (readJson contract); send `{}` for body-less actions.
 */
import path from 'node:path'
import { openShellDockStore, restoreLatestValidBackup, ShellDockStorageError } from './storage.js'
import { LEGACY_SOURCE_KINDS, isValidLegacySourceName, LegacyImportError } from './storage-legacy.js'
import { SyncCryptoError, SYNC_ENVELOPE_FORMAT, SYNC_ENVELOPE_VERSION, SYNC_ALGORITHM, SYNC_KEY_BYTES } from './sync-crypto.js'

const ROUTE_PREFIX = '/storage/'
const MAX_JSON_BYTES = 64 * 1024
const MAX_LEGACY_SOURCES = 64
const MAX_LEGACY_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_LEGACY_BODY_BYTES = 32 * 1024 * 1024
const MAX_SYNC_PAYLOAD_BYTES = 1024 * 1024
const MAX_SYNC_BODY_BYTES = 6 * 1024 * 1024
const MAX_ID_LENGTH = 200
const STORE_OPEN_OPTION_KEYS = ['clock', 'random', 'busyTimeoutMs', 'maxRetries', 'retryBaseMs', 'chunkSize']
const USAGE_KEYS = ['accountedBytes', 'archiveBytes', 'backupBytes', 'blobBytes', 'dbFileBytes', 'backupFileBytes', 'diskBytes', 'backupRecords', 'backupFiles', 'states', 'protectedRevisions', 'withinQuota']
const SHA256_RE = /^[0-9a-f]{64}$/
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const PATH_KEY_RE = /(dir|path|file)/i
const ABSOLUTE_LIKE_RE = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/

function httpError(status, code, message, details) {
  const error = new Error(message)
  error.status = status
  error.code = code
  if (details !== undefined) error.details = details
  return error
}
function isSafeNonNegativeInt(value) { return Number.isSafeInteger(value) && value >= 0 }
function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function scrubText(value) {
  if (typeof value !== 'string') return value
  return value
    .replace(/[A-Za-z]:[\\/][^\s'\"<>|]*/g, '<路径>')
    .replace(/\\\\[^\s'\"<>|]+/g, '<路径>')
    .replace(/(^|[\s'\"(=:])\/(?:[^\s'\"<>|]+)/g, '$1<路径>')
}
/** Drop absolute-path-looking strings and path-like keys from untrusted/verbose nested objects. */
function scrubPaths(value, depth = 0) {
  if (depth > 8) return null
  if (typeof value === 'string') return ABSOLUTE_LIKE_RE.test(value) ? undefined : scrubText(value)
  if (Array.isArray(value)) return value.map(item => scrubPaths(item, depth + 1)).filter(item => item !== undefined)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (PATH_KEY_RE.test(key)) continue
      const cleaned = scrubPaths(item, depth + 1)
      if (cleaned !== undefined) out[key] = cleaned
    }
    return out
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value
  return undefined
}

function requireStore(store) {
  if (!isPlainObject(store)) throw httpError(503, 'STORE_UNAVAILABLE', '本地存储尚未就绪')
  if (store.closed === true) throw httpError(503, 'STORE_CLOSED', '本地存储已关闭，请重启应用后重试')
}
function requireStoreMethods(store, methods) {
  for (const name of methods || []) {
    if (typeof store?.[name] !== 'function') throw httpError(503, 'STORAGE_FEATURE_UNAVAILABLE', '当前存储实现不支持该操作', { feature: name })
  }
}
function pickQuota(quota) {
  const value = isPlainObject(quota) ? quota : {}
  return { maxBytes: isSafeNonNegativeInt(value.maxBytes) ? value.maxBytes : null, pruneBackups: value.pruneBackups !== false }
}
function pickUsage(usage) {
  const value = isPlainObject(usage) ? usage : {}
  const out = {}
  for (const key of USAGE_KEYS) {
    const item = value[key]
    if (key === 'states') { if (isPlainObject(item)) out.states = scrubPaths(item); continue }
    if (key === 'withinQuota') { out.withinQuota = item === true; continue }
    if (typeof item === 'number' && Number.isFinite(item)) out[key] = item
  }
  out.quota = pickQuota(value.quota)
  return out
}
function pickBackup(record) {
  if (!isPlainObject(record)) return null
  const out = {
    id: record.id ?? null,
    fileName: typeof record.fileName === 'string' ? path.basename(record.fileName) : null,
    sha256: record.sha256 ?? null,
    size: Number.isFinite(record.size) ? record.size : 0,
    schemaVersion: record.schemaVersion ?? null,
    createdAt: record.createdAt ?? null,
    verified: record.verified === true,
  }
  if (Object.hasOwn(record, 'deduplicated')) out.deduplicated = record.deduplicated === true
  return out
}
function listBackupsSafe(store) {
  if (typeof store.listBackups !== 'function') return []
  return (store.listBackups() || []).map(pickBackup).filter(Boolean)
}
function pickLegacyRow(row) {
  if (!isPlainObject(row)) return null
  return {
    id: row.id ?? null,
    batchId: row.batchId ?? null,
    name: row.name ?? null,
    kind: row.kind ?? null,
    sha256: row.sha256 ?? null,
    size: Number.isFinite(row.size) ? row.size : 0,
    status: row.status === 'cleaned' ? 'cleaned' : 'imported',
    summary: isPlainObject(row.summary) ? scrubPaths(row.summary) : {},
    createdAt: row.createdAt ?? null,
    cleanedAt: row.cleanedAt ?? null,
  }
}
function listLegacySafe(store) {
  if (typeof store.listLegacyImports !== 'function') return []
  return (store.listLegacyImports() || []).map(pickLegacyRow).filter(Boolean)
}

function resolveDataDir(store, options) {
  if (typeof options.dataDir === 'string' && options.dataDir) return options.dataDir
  if (typeof store?.dir === 'string' && store.dir) return store.dir
  return null
}
function restoreCapability(store, options) {
  const mode = typeof options.openStore === 'function' ? 'custom' : options.openStore === null ? 'disabled' : 'default'
  if (mode === 'disabled') return { supported: false, mode, reason: 'REOPEN_UNAVAILABLE' }
  if (!resolveDataDir(store, options)) return { supported: false, mode, reason: 'DATA_DIR_UNAVAILABLE' }
  if (!store || typeof store.close !== 'function') return { supported: false, mode, reason: 'STORE_NOT_CLOSABLE' }
  if (typeof restoreLatestValidBackup !== 'function') return { supported: false, mode, reason: 'RESTORE_MODULE_UNAVAILABLE' }
  return { supported: true, mode, reason: null }
}
function pickStoreOpenOptions(store) {
  const out = {}
  for (const key of STORE_OPEN_OPTION_KEYS) if (store && store[key] !== undefined) out[key] = store[key]
  return out
}

function buildCapabilities(store, options) {
  const has = name => typeof store?.[name] === 'function'
  const restore = restoreCapability(store, options)
  return {
    quota: has('setQuota') && has('getQuota'),
    backups: has('backup') && has('listBackups'),
    verify: has('verifyIntegrity') && (has('verifyFile') || has('verifyBackupFile')),
    restore: restore.supported,
    legacyImport: has('importLegacy'),
    legacyCleanup: has('cleanupLegacyImport'),
    legacyUndo: has('restoreLegacySources'),
    enforceQuota: has('enforceQuota'),
    auditExport: has('exportAudit'),
    syncEncrypt: has('encryptSyncPayload'),
  }
}
function buildStatus(options) {
  const store = options.store
  requireStore(store)
  requireStoreMethods(store, ['storageUsage'])
  const usage = pickUsage(store.storageUsage())
  const quota = typeof store.getQuota === 'function' ? pickQuota(store.getQuota()) : pickQuota(usage.quota)
  const restore = restoreCapability(store, options)
  return {
    schemaVersion: Number.isFinite(store.schemaVersion) ? store.schemaVersion : null,
    ready: store.ready === true,
    closed: store.closed === true,
    usage,
    quota,
    backups: listBackupsSafe(store),
    legacyImports: listLegacySafe(store),
    integrity: { checkable: typeof store.verifyIntegrity === 'function', backupFiles: typeof store.verifyFile === 'function' || typeof store.verifyBackupFile === 'function' },
    restore: { supported: restore.supported, mode: restore.mode, reason: restore.reason },
    sync: {
      encryptable: typeof store.encryptSyncPayload === 'function',
      format: SYNC_ENVELOPE_FORMAT,
      version: SYNC_ENVELOPE_VERSION,
      algorithm: SYNC_ALGORITHM,
      keyBytes: SYNC_KEY_BYTES,
    },
    capabilities: buildCapabilities(store, options),
  }
}

function quotaAction(body, ctx) {
  const { store } = ctx
  requireStoreMethods(store, ['setQuota', 'getQuota', 'storageUsage'])
  const hasMax = Object.hasOwn(body, 'maxBytes')
  const hasPrune = Object.hasOwn(body, 'pruneBackups')
  if (!hasMax && !hasPrune) throw httpError(400, 'INVALID_QUOTA', '至少需要提供 maxBytes 或 pruneBackups')
  const input = {}
  if (hasMax) {
    if (body.maxBytes !== null && !isSafeNonNegativeInt(body.maxBytes)) throw httpError(400, 'INVALID_QUOTA', 'maxBytes 必须是 null（不限制）或不小于 0 的安全整数')
    input.maxBytes = body.maxBytes
  }
  if (hasPrune) {
    if (typeof body.pruneBackups !== 'boolean') throw httpError(400, 'INVALID_QUOTA', 'pruneBackups 必须是布尔值')
    input.pruneBackups = body.pruneBackups
  }
  store.setQuota(input)
  return { quota: pickQuota(store.getQuota()), usage: pickUsage(store.storageUsage()) }
}

function backupAction(body, ctx) {
  const { store } = ctx
  requireStoreMethods(store, ['backup', 'listBackups', 'storageUsage'])
  const created = store.backup()
  const saved = isPlainObject(created) ? (store.listBackups() || []).find(row => row.id === created.id) : null
  const backup = pickBackup(saved || created)
  if (!backup) throw httpError(500, 'BACKUP_FAILED', '备份未返回有效的备份记录')
  if (!saved) backup.verified = created.verified !== false
  return { backup, backups: listBackupsSafe(store), usage: pickUsage(store.storageUsage()) }
}

function verifyAction(body, ctx) {
  const { store } = ctx
  requireStoreMethods(store, ['verifyIntegrity'])
  if (Object.hasOwn(body, 'backupId')) {
    if (typeof body.backupId !== 'string' || !body.backupId.trim() || body.backupId.length > MAX_ID_LENGTH) throw httpError(400, 'INVALID_VERIFY_REQUEST', 'backupId 必须是非空字符串')
    requireStoreMethods(store, ['listBackups'])
    const verifyFn = typeof store.verifyFile === 'function' ? store.verifyFile : store.verifyBackupFile
    if (typeof verifyFn !== 'function') throw httpError(503, 'STORAGE_FEATURE_UNAVAILABLE', '当前存储实现不支持该操作', { feature: 'verifyFile' })
    const backupId = body.backupId.trim()
    const record = (store.listBackups() || []).find(row => row.id === backupId)
    if (!record || typeof record.file !== 'string') throw httpError(404, 'BACKUP_NOT_FOUND', '备份不存在')
    const checked = verifyFn.call(store, record.file)
    const check = isPlainObject(checked) ? checked : { ok: false, reason: '备份校验无结果' }
    const matchesRecord = check.ok === true && check.sha256 === record.sha256 && Number(check.size) === Number(record.size)
    const result = scrubPaths({ ...check })
    delete result.ok
    result.ok = check.ok === true && matchesRecord
    result.backupId = record.id
    result.fileName = typeof record.fileName === 'string' ? path.basename(record.fileName) : null
    result.expectedSha256 = record.sha256 ?? null
    result.matchesRecord = matchesRecord
    if (!result.ok && !result.reason) result.reason = matchMissingReason(check, matchesRecord)
    return { target: 'backup', result }
  }
  const raw = store.verifyIntegrity({ verifyBackupFiles: true })
  const value = isPlainObject(raw) ? raw : {}
  const errors = Array.isArray(value.errors) ? value.errors.map(entry => {
    const item = isPlainObject(entry) ? entry : {}
    return {
      scope: item.scope ?? null,
      id: item.id ?? null,
      fileName: typeof item.fileName === 'string' ? path.basename(item.fileName) : (typeof item.file === 'string' ? path.basename(item.file) : null),
      reason: scrubText(String(item.reason ?? item.message ?? '校验失败')),
    }
  }) : []
  return { target: 'store', result: { ok: value.ok === true, errors, checked: isPlainObject(value.checked) ? scrubPaths(value.checked) : null } }
}
function matchMissingReason(check, matchesRecord) {
  if (check.ok !== true) return '备份文件校验失败'
  if (!matchesRecord) return '备份文件内容与备份记录不一致'
  return '备份校验失败'
}

async function restoreAction(body, ctx) {
  const { store, logger } = ctx
  requireStoreMethods(store, ['close', 'listBackups', 'storageUsage', 'getQuota', 'backup'])
  const hasId = Object.hasOwn(body, 'backupId')
  const hasLatest = Object.hasOwn(body, 'latest')
  if (hasLatest && typeof body.latest !== 'boolean') throw httpError(400, 'INVALID_RESTORE_REQUEST', 'latest 必须是布尔值')
  const wantLatest = body.latest === true
  if (hasId && wantLatest) throw httpError(400, 'INVALID_RESTORE_REQUEST', 'backupId 与 latest:true 只能二选一')
  if (!hasId && !wantLatest) throw httpError(400, 'RESTORE_TARGET_REQUIRED', '请指定 backupId 或 latest:true')
  let backupId = null
  if (hasId) {
    if (typeof body.backupId !== 'string' || !body.backupId.trim() || body.backupId.length > MAX_ID_LENGTH) throw httpError(400, 'INVALID_RESTORE_REQUEST', 'backupId 必须是非空字符串')
    backupId = body.backupId.trim()
  }
  let expectedSha256
  if (Object.hasOwn(body, 'expectedSha256') && body.expectedSha256 !== null && body.expectedSha256 !== undefined) {
    if (typeof body.expectedSha256 !== 'string' || !SHA256_RE.test(body.expectedSha256)) throw httpError(400, 'INVALID_RESTORE_REQUEST', 'expectedSha256 必须是 64 位小写十六进制 SHA-256')
    expectedSha256 = body.expectedSha256
  }
  const capability = restoreCapability(store, ctx)
  if (!capability.supported) throw httpError(423, 'RESTORE_UNAVAILABLE', '当前运行方式不支持在线关闭并重开存储；请由宿主停止服务后手工恢复，主库未被改动', { reason: capability.reason, retryable: false, primaryUntouched: true })
  let record = null
  if (backupId) {
    record = (store.listBackups() || []).find(row => row.id === backupId)
    if (!record) throw httpError(404, 'BACKUP_NOT_FOUND', '备份不存在')
    if (expectedSha256 && expectedSha256 !== record.sha256) throw httpError(409, 'BACKUP_HASH_MISMATCH', '备份哈希与预期不一致；主库未改动', { expectedSha256, rejected: [], primaryUntouched: true, retryable: false })
    if (!expectedSha256) expectedSha256 = record.sha256
  }
  const dataDir = resolveDataDir(store, ctx)
  const mode = capability.mode
  const targetFileName = record ? path.basename(record.fileName) : undefined

  let closeError = null
  try { store.close() } catch (error) { closeError = error }
  if (closeError) throw mapStorageError(closeError)

  let restored = null
  let restoreError = null
  try {
    restored = restoreLatestValidBackup({ dataDir, ...(targetFileName ? { backupFileName: targetFileName } : {}), ...(expectedSha256 ? { expectedSha256 } : {}) })
  } catch (error) { restoreError = error }

  let fresh = null
  let halfOpen = null
  let reopenError = null
  try {
    if (mode === 'custom') {
      fresh = await ctx.openStore({
        dataDir, store, restored: !restoreError,
        restoredFrom: restoreError ? null : restored?.restoredFrom ?? null,
        sha256: restoreError ? null : restored?.sha256 ?? null,
      })
    } else {
      fresh = openShellDockStore({ dataDir, ...pickStoreOpenOptions(store) })
    }
    if (!fresh || typeof fresh !== 'object' || fresh.closed === true) {
      halfOpen = fresh
      const invalid = new Error('REOPEN_INVALID')
      invalid.code = 'RESTORE_REOPEN_FAILED'
      throw invalid
    }
  } catch (error) { reopenError = error; fresh = null }

  if (reopenError) {
    if (halfOpen && halfOpen !== store && typeof halfOpen.close === 'function') { try { halfOpen.close() } catch { /* ignore cleanup failure */ } }
    logger?.warn?.('[storage] restore reopen failed: ' + (reopenError?.code || reopenError?.message || 'unknown'))
    const original = restoreError ? mapStorageError(restoreError) : null
    throw httpError(500, 'RESTORE_REOPEN_FAILED', restoreError
      ? '恢复失败后重新打开原存储也失败；存储当前不可用，请重启应用或人工检查数据目录'
      : '备份已恢复到磁盘但重新打开存储失败；请重启应用或人工检查数据目录',
      {
        state: restoreError ? 'ROLLBACK_FAILED' : 'RESTORE_REOPEN_FAILED',
        retryable: true,
        restoredFrom: restoreError ? null : (restored?.restoredFrom ?? null),
        sha256: restoreError ? null : (restored?.sha256 ?? null),
        restoreCode: restoreError ? (original?.code || null) : null,
        restoreMessage: restoreError ? (original?.message || null) : null,
      })
  }

  if (fresh !== store) {
    for (const key of Object.keys(store)) if (!Object.hasOwn(fresh, key)) delete store[key]
    for (const key of Object.keys(fresh)) store[key] = fresh[key]
  }
  if (typeof ctx.onStoreReopened === 'function') {
    try { await ctx.onStoreReopened(store) } catch (error) { logger?.warn?.('[storage] onStoreReopened hook failed: ' + (error?.message || error)) }
  }
  if (restoreError) throw mapStorageError(restoreError)

  return {
    restored: {
      restoredFrom: restored?.restoredFrom ?? null,
      sha256: restored?.sha256 ?? null,
      schemaVersion: restored?.schemaVersion ?? null,
      bytes: Number.isFinite(restored?.bytes) ? restored.bytes : null,
      previousQuarantine: Boolean(restored?.previousQuarantine),
      rolledBack: restored?.rolledBack === true,
      reopened: true,
    },
    usage: pickUsage(store.storageUsage()),
    quota: pickQuota(store.getQuota()),
    backups: listBackupsSafe(store),
    warnings: Array.isArray(restored?.warnings) ? scrubPaths(restored.warnings) : [],
  }
}

function validateLegacySources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) throw httpError(400, 'INVALID_LEGACY_SOURCES', 'sources 必须是非空数组')
  if (sources.length > MAX_LEGACY_SOURCES) throw httpError(400, 'INVALID_LEGACY_SOURCES', 'sources 数量不能超过 ' + MAX_LEGACY_SOURCES)
  let total = 0
  sources.forEach((source, index) => {
    if (!isPlainObject(source)) throw httpError(400, 'INVALID_LEGACY_SOURCES', 'sources[' + index + '] 必须是对象')
    if (typeof source.kind !== 'string' || !LEGACY_SOURCE_KINDS.includes(source.kind)) throw httpError(400, 'LEGACY_KIND_UNSUPPORTED', '不支持的旧数据类别：' + String(source.kind).slice(0, 40))
    if (typeof source.text !== 'string') throw httpError(400, 'INVALID_LEGACY_SOURCES', 'sources[' + index + '].text 必须是字符串')
    if (source.name !== undefined && (typeof source.name !== 'string' || !isValidLegacySourceName(source.name))) throw httpError(400, 'LEGACY_SOURCE_NAME_INVALID', '旧数据源名称无效')
    const bytes = Buffer.byteLength(source.text, 'utf8')
    if (bytes > MAX_LEGACY_SOURCE_BYTES) throw httpError(413, 'LEGACY_SOURCE_TOO_LARGE', '旧数据源超过单源 8 MiB 上限')
    total += bytes
    if (total > MAX_LEGACY_BODY_BYTES) throw httpError(413, 'LEGACY_SOURCES_TOO_LARGE', '旧数据源总量超过上限')
  })
}
function validateLegacyDir(dir, options) {
  if (typeof dir !== 'string' || !dir.trim() || dir.length > 4096 || dir.includes('\0')) throw httpError(400, 'INVALID_LEGACY_DIR', '旧数据目录路径无效')
  const resolved = path.resolve(dir.trim())
  if (Array.isArray(options.legacyDirs)) {
    const roots = options.legacyDirs.filter(root => typeof root === 'string' && root.trim()).map(root => path.resolve(root))
    const allowed = roots.some(root => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
    if (!allowed) throw httpError(403, 'LEGACY_DIR_FORBIDDEN', '该旧数据目录不在宿主允许的范围内')
  }
  return resolved
}
function sanitizeCleanupResult(result) {
  if (!isPlainObject(result)) return null
  const out = scrubPaths({
    importId: result.importId, cleaned: result.cleaned, alreadyCleaned: result.alreadyCleaned,
    missing: result.missing, changed: result.changed, failed: result.failed,
    restored: result.restored, remainingCleaned: result.remainingCleaned,
  })
  if (result.archiveDir !== undefined) out.archived = Boolean(result.archiveDir)
  return out
}
function sanitizeImportResult(result) {
  if (!isPlainObject(result)) return null
  const out = scrubPaths({
    importId: result.importId, batchId: result.batchId, status: result.status,
    sources: result.sources, skipped: result.skipped, imported: result.imported, warnings: result.warnings,
  })
  out.cleanup = result.cleanup ? sanitizeCleanupResult(result.cleanup) : null
  out.cleanupError = result.cleanupError ? {
    code: result.cleanupError.code || 'LEGACY_CLEANUP_FAILED',
    message: scrubText(String(result.cleanupError.message || '旧数据源清理失败')),
  } : null
  return out
}
function importLegacyAction(body, ctx) {
  const { store } = ctx
  const options = ctx
  requireStoreMethods(store, ['importLegacy'])
  if (Object.hasOwn(body, 'cleanup') && typeof body.cleanup !== 'boolean') throw httpError(400, 'INVALID_LEGACY_INPUT', 'cleanup 必须是布尔值')
  const hasSources = Object.hasOwn(body, 'sources')
  const hasDir = Object.hasOwn(body, 'dir')
  if (hasSources && hasDir) throw httpError(400, 'INVALID_LEGACY_INPUT', 'sources 与 dir 只能二选一')
  const request = {}
  if (hasSources) {
    validateLegacySources(body.sources)
    request.sources = body.sources.map(source => ({ kind: source.kind, ...(source.name !== undefined ? { name: source.name } : {}), text: source.text }))
  }
  let dir
  if (hasDir) dir = validateLegacyDir(body.dir, options)
  else if (!hasSources && options.legacyDir !== undefined) dir = validateLegacyDir(options.legacyDir, options)
  if (dir !== undefined) request.dir = dir
  if (Object.hasOwn(body, 'cleanup')) request.cleanup = body.cleanup
  return { imported: sanitizeImportResult(store.importLegacy(request)) }
}
function cleanupLegacyAction(body, ctx) {
  const { store } = ctx
  const options = ctx
  const importId = Object.hasOwn(body, 'importId') ? body.importId : body.batchId
  if (typeof importId !== 'string' || !importId.trim() || importId.length > MAX_ID_LENGTH) throw httpError(400, 'INVALID_IMPORT_ID', '缺少有效的 importId（导入批次）')
  if (Object.hasOwn(body, 'undo') && typeof body.undo !== 'boolean') throw httpError(400, 'INVALID_CLEANUP_REQUEST', 'undo 必须是布尔值')
  const id = importId.trim()
  if (body.undo === true) {
    requireStoreMethods(store, ['restoreLegacySources'])
    if (Object.hasOwn(body, 'dir')) throw httpError(400, 'INVALID_CLEANUP_REQUEST', '撤销清理不支持指定 dir')
    return { undo: sanitizeCleanupResult(store.restoreLegacySources(id)) }
  }
  requireStoreMethods(store, ['cleanupLegacyImport'])
  let dir
  if (Object.hasOwn(body, 'dir')) dir = validateLegacyDir(body.dir, options)
  else if (options.legacyDir !== undefined) dir = validateLegacyDir(options.legacyDir, options)
  const result = store.cleanupLegacyImport(id, dir !== undefined ? { dir } : {})
  return { cleanup: sanitizeCleanupResult(result) }
}
function enforceQuotaAction(body, ctx) {
  const { store } = ctx
  requireStoreMethods(store, ['enforceQuota'])
  const result = store.enforceQuota()
  if (!isPlainObject(result) || result.ok !== true) {
    const safe = scrubPaths(result || {})
    throw httpError(409, 'QUOTA_NOT_ENFORCED', '配额清理未能完全达成；受保护的数据与可用备份已保留，可调整配额或释放空间后重试', {
      retryable: true, result: safe, usage: scrubPaths(result?.after ?? null),
    })
  }
  return { enforced: scrubPaths(result) }
}
function auditExportAction(body, ctx) {
  const { store } = ctx
  requireStoreMethods(store, ['exportAudit'])
  const format = Object.hasOwn(body, 'format') ? body.format : 'json'
  if (format !== 'json' && format !== 'text') throw httpError(400, 'INVALID_AUDIT', 'format 必须是 json 或 text')
  const limit = Object.hasOwn(body, 'limit') ? body.limit : 1000
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw httpError(400, 'INVALID_AUDIT', 'limit 必须是 1..1000 的整数')
  let action
  if (Object.hasOwn(body, 'action') && body.action !== null && body.action !== '') {
    if (typeof body.action !== 'string' || body.action.length > MAX_ID_LENGTH) throw httpError(400, 'INVALID_AUDIT', 'action 必须是不超过 200 字符的字符串')
    action = body.action
  } else if (Object.hasOwn(body, 'action') && body.action !== null && body.action !== undefined && typeof body.action !== 'string') throw httpError(400, 'INVALID_AUDIT', 'action 必须是字符串')
  let reject = false
  if (Object.hasOwn(body, 'reject')) {
    if (typeof body.reject !== 'boolean') throw httpError(400, 'INVALID_AUDIT', 'reject 必须是布尔值')
    reject = body.reject
  }
  const audit = store.exportAudit({ format, limit, ...(action ? { action } : {}), reject })
  return { audit: { format: audit.format, clean: audit.clean === true, redactions: audit.redactions ?? 0, counts: isPlainObject(audit.counts) ? audit.counts : {}, count: audit.count ?? 0, content: typeof audit.content === 'string' ? audit.content : '' } }
}
function syncEncryptAction(body, ctx) {
  const { store } = ctx
  requireStoreMethods(store, ['encryptSyncPayload'])
  if (typeof body.payload !== 'string') throw httpError(400, 'SYNC_INVALID_PAYLOAD', 'payload 必须是字符串')
  const payloadBytes = Buffer.byteLength(body.payload, 'utf8')
  if (payloadBytes > MAX_SYNC_PAYLOAD_BYTES) throw httpError(413, 'SYNC_PAYLOAD_TOO_LARGE', '同步载荷超过 1 MiB 上限')
  if (typeof body.keyBase64 !== 'string' || !BASE64_RE.test(body.keyBase64)) throw httpError(400, 'SYNC_INVALID_KEY', 'keyBase64 必须是规范的 Base64 文本（解码后 32 字节）')
  const key = Buffer.from(body.keyBase64, 'base64')
  if (key.length !== SYNC_KEY_BYTES) { key.fill(0); throw httpError(400, 'SYNC_INVALID_KEY', '同步密钥必须是 32 字节（AES-256）原始密钥的 Base64；本服务不会保存密钥') }
  let aad
  if (Object.hasOwn(body, 'aad') && body.aad !== null && body.aad !== undefined) {
    if (typeof body.aad !== 'string' || Buffer.byteLength(body.aad, 'utf8') > 4096) { key.fill(0); throw httpError(400, 'SYNC_INVALID_AAD', 'aad 必须是不超过 4096 字节的字符串') }
    aad = body.aad
  }
  let envelope
  try {
    envelope = store.encryptSyncPayload(body.payload, key, aad === undefined ? {} : { aad })
  } finally { key.fill(0) }
  if (typeof envelope !== 'string' || !envelope) throw httpError(500, 'SYNC_ENCRYPT_FAILED', '同步加密未返回信封')
  let parsed = null
  try { parsed = JSON.parse(envelope) } catch { parsed = null }
  return {
    encryption: {
      format: typeof parsed?.format === 'string' ? parsed.format : SYNC_ENVELOPE_FORMAT,
      version: Number.isInteger(parsed?.version) ? parsed.version : SYNC_ENVELOPE_VERSION,
      algorithm: typeof parsed?.algorithm === 'string' ? parsed.algorithm : SYNC_ALGORITHM,
      envelope,
      aadBound: Boolean(parsed && typeof parsed.aad === 'string' && parsed.aad.length > 0),
      bytes: payloadBytes,
    },
  }
}

const STATUS_BY_CODE = {
  INVALID_QUOTA: 400, INVALID_PRUNE_OPTIONS: 400, INVALID_AUDIT: 400, INVALID_VALUE: 400,
  BACKUP_NOT_FOUND: 404, ARCHIVE_NOT_FOUND: 404,
  RESTORE_IN_PROGRESS: 409, BACKUP_HASH_MISMATCH: 409, QUOTA_NOT_ENFORCED: 409, SECRET_DETECTED: 409, BACKUP_EXISTS: 409,
  INVALID_RESTORE_REQUEST: 400, RESTORE_TARGET_REQUIRED: 400, INVALID_VERIFY_REQUEST: 400,
  NO_VALID_BACKUP: 422, BACKUP_INVALID: 422, ARCHIVE_CORRUPT: 422, STORE_CORRUPT: 422,
  RESTORE_UNAVAILABLE: 423, RECOVERY_REQUIRED: 423,
  STORE_CLOSED: 503, STORE_BUSY: 503, STORE_UNAVAILABLE: 503, STORAGE_FEATURE_UNAVAILABLE: 503,
  RESTORE_REOPEN_FAILED: 500, RESTORE_WRITE_FAILED: 500, RESTORE_COPY_INVALID: 500, RESTORE_FAILED: 500,
}
function pickRejected(list) {
  return (Array.isArray(list) ? list : []).map(entry => {
    const item = isPlainObject(entry) ? entry : {}
    const out = {}
    if (typeof item.fileName === 'string') out.fileName = path.basename(item.fileName)
    else if (typeof item.file === 'string') out.fileName = path.basename(item.file)
    if (typeof item.sha256 === 'string') out.sha256 = item.sha256
    if (typeof item.reason === 'string') out.reason = scrubText(item.reason)
    return out
  })
}
function mapLegacyError(error) {
  const src = isPlainObject(error.details) ? error.details : {}
  const details = {}
  for (const key of ['batchId', 'importId', 'retryable', 'reason', 'restored', 'failures', 'report', 'cleaned', 'alreadyCleaned', 'missing', 'changed', 'failed']) {
    if (src[key] !== undefined) details[key] = src[key]
  }
  if (details.batchId === undefined && error.batchId !== undefined) details.batchId = error.batchId
  if (details.importId === undefined && error.importId !== undefined) details.importId = error.importId
  if (details.retryable === undefined && error.retryable !== undefined) details.retryable = Boolean(error.retryable)
  if (error.committed !== undefined) details.committed = Boolean(error.committed)
  if (error.rolledBack !== undefined) details.rolledBack = Boolean(error.rolledBack)
  if (error.imported !== undefined) details.imported = Boolean(error.imported)
  if (error.evidencePath) details.evidenceFile = path.basename(String(error.evidencePath))
  const resultSource = error.result ?? (isPlainObject(src.result) ? src.result : null)
  if (resultSource) details.result = sanitizeImportResult(resultSource)
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 422
  return httpError(status, typeof error.code === 'string' && error.code ? error.code : 'LEGACY_IMPORT_FAILED', scrubText(String(error.message || '旧数据操作失败')).slice(0, 500), scrubPaths(details))
}
function mapStorageError(error) {
  if (!error || typeof error !== 'object') return error
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 600) {
    if (typeof error.code !== 'string') error.code = 'REQUEST_ERROR'
    return error
  }
  if (error instanceof LegacyImportError || (typeof error.code === 'string' && error.code.startsWith('LEGACY_') && Number.isInteger(error.status))) return mapLegacyError(error)
  if (error.code === 'SECRET_DETECTED') {
    const counts = isPlainObject(error.counts) ? scrubPaths(error.counts) : {}
    return httpError(409, 'SECRET_DETECTED', '审计导出检测到疑似秘密，已按严格模式拒绝导出；请先清理相关审计记录或关闭严格模式后重试', { counts, total: Number.isFinite(error.total) ? error.total : null })
  }
  if (error instanceof SyncCryptoError || (typeof error.code === 'string' && /^SYNC_/.test(error.code))) {
    return httpError(400, error.code || 'SYNC_ENCRYPT_FAILED', scrubText(String(error.message || '同步加密失败')), undefined)
  }
  if (error instanceof ShellDockStorageError || (typeof error.code === 'string' && /^(?:STORE_|BACKUP_|RESTORE_|NO_VALID_|INVALID_|QUOTA_|SECRET_|ARCHIVE_|SCHEMA_|RECOVERY_|INJECTED_)/.test(error.code))) {
    const code = typeof error.code === 'string' ? error.code : 'STORAGE_ERROR'
    const status = STATUS_BY_CODE[code] || 500
    const details = {}
    if (Array.isArray(error.rejected)) details.rejected = pickRejected(error.rejected)
    if (typeof error.expectedSha256 === 'string') details.expectedSha256 = error.expectedSha256
    if (error.retryable !== undefined) details.retryable = Boolean(error.retryable)
    if (code === 'RESTORE_IN_PROGRESS') { details.retryable = true; details.primaryUntouched = true }
    if (code === 'NO_VALID_BACKUP' || code === 'BACKUP_HASH_MISMATCH' || code === 'RESTORE_WRITE_FAILED' || code === 'RESTORE_COPY_INVALID') details.primaryUntouched = true
    if (code === 'BACKUP_HASH_MISMATCH') details.retryable = false
    if (code === 'SCHEMA_TOO_NEW') details.found = Number.isFinite(error.found) ? error.found : null
    const message = scrubText(String(error.message || '本地存储操作失败')).slice(0, 500)
    return httpError(status, code, message, Object.keys(details).length ? details : undefined)
  }
  const sqliteCode = typeof error.errcode === 'number' ? error.errcode & 0xff : null
  if (sqliteCode === 5 || sqliteCode === 6 || /database is locked|SQLITE_BUSY/i.test(String(error.message || ''))) {
    return httpError(503, 'STORE_BUSY', '本地存储正忙，请稍后重试；本次修改未提交', { retryable: true })
  }
  return error
}

const GET_ROUTES = new Map([
  ['status', { run: async (ctx) => buildStatus(ctx) }],
])
const POST_ROUTES = new Map([
  ['quota', { run: async (body, ctx) => quotaAction(body, ctx) }],
  ['backup', { status: 201, run: async (body, ctx) => backupAction(body, ctx) }],
  ['verify', { run: async (body, ctx) => verifyAction(body, ctx) }],
  ['restore', { run: async (body, ctx) => restoreAction(body, ctx) }],
  ['import-legacy', { maxBytes: MAX_LEGACY_BODY_BYTES, run: async (body, ctx) => importLegacyAction(body, ctx) }],
  ['cleanup-legacy', { run: async (body, ctx) => cleanupLegacyAction(body, ctx) }],
  ['enforce-quota', { run: async (body, ctx) => enforceQuotaAction(body, ctx) }],
  ['audit/export', { run: async (body, ctx) => auditExportAction(body, ctx) }],
  ['sync/encrypt', { maxBytes: MAX_SYNC_BODY_BYTES, run: async (body, ctx) => syncEncryptAction(body, ctx) }],
])

/**
 * Handle a `/shelldock/api/storage/*` request. Returns true if handled (response sent), false if the
 * route does not belong to this module. Throws structured errors for the caller's error handler.
 * Options: { store, dataDir?, openStore?, legacyDir?, legacyDirs?, onStoreReopened?, logger? }.
 */
export async function handleStorageApi(input) {
  const ctx = input || {}
  const { req, res, route, method, send, readJson } = ctx
  if (typeof route !== 'string' || !route.startsWith(ROUTE_PREFIX)) return false
  const target = route.slice(ROUTE_PREFIX.length)
  const getSpec = GET_ROUTES.get(target)
  const postSpec = POST_ROUTES.get(target)
  if (!getSpec && !postSpec) return false
  if (typeof send !== 'function') throw httpError(500, 'INTERNAL_ERROR', '存储 API 运行环境不完整')
  const upper = String(method || req?.method || 'GET').toUpperCase()
  try {
    if (upper === 'GET') {
      if (!getSpec) throw httpError(405, 'METHOD_NOT_ALLOWED', '该存储接口仅支持 POST', { allow: 'POST' })
      const payload = await getSpec.run(ctx)
      // The status document is namespaced so the client can read `res.status` (all other routes spread their payload).
      send(res, 200, { ok: true, status: payload })
      return true
    }
    if (upper === 'POST') {
      if (!postSpec) throw httpError(405, 'METHOD_NOT_ALLOWED', '该存储接口仅支持 GET', { allow: 'GET' })
      if (typeof readJson !== 'function') throw httpError(500, 'INTERNAL_ERROR', '存储 API 运行环境不完整')
      requireStore(ctx.store)
      const body = await readJson(req, postSpec.maxBytes || MAX_JSON_BYTES)
      if (!isPlainObject(body)) throw httpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象')
      const payload = await postSpec.run(body, ctx)
      send(res, postSpec.status || 200, { ok: true, ...payload })
      return true
    }
    throw httpError(405, 'METHOD_NOT_ALLOWED', '不支持的 HTTP 方法', { allow: getSpec && !postSpec ? 'GET' : postSpec && !getSpec ? 'POST' : 'GET, POST' })
  } catch (error) {
    throw mapStorageError(error)
  }
}
