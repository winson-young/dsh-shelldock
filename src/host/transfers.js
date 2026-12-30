import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { openFreshSftp } from './directory-channel.js'
import { createBandwidthGate } from './transfer-bandwidth.js'
import {
  TRANSFER_CHUNK_BYTES, TRANSFER_POLICIES, sftpCall, normalizeRelativePath, normalizeManifest,
  manifestRoots, manifestSubtree, manifestBytes, remoteJoin, localJoin, collectRemoteConflicts,
  collectLocalConflicts, buildConflicts, validatePolicy, uploadManifest, downloadManifest, walkRemoteManifest,
} from './transfer-kernel.js'

export const TRANSFER_CONCURRENCY_MAX = 4
export const TRANSFER_CONCURRENCY_DEFAULT = 2

export function transferError(status, code, message, details) {
  const error = new Error(message)
  error.status = status
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const now = clock => { try { return new Date(clock()).toISOString() } catch { return new Date().toISOString() } }

function validateSession(args) {
  if (!isObject(args)) throw transferError(400, 'INVALID_TRANSFER', 'Invalid transfer request')
  if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) throw transferError(400, 'INVALID_SESSION', 'Invalid sessionId')
  return args.sessionId
}

function validateName(value, field = 'name') {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' || /[\\/\0\x00-\x1f]/.test(value) || Buffer.byteLength(value) > 255) {
    throw transferError(400, 'INVALID_NAME', 'Invalid ' + field)
  }
  return value
}

function cleanseRemoteDir(value) {
  if (value === undefined || value === null) return '.'
  if (typeof value !== 'string' || !value.trim() || value.includes('\\') || value.includes('\0') || /[\x00-\x1f]/.test(value)) {
    throw transferError(400, 'INVALID_REMOTE_DIR', 'Invalid remoteDir')
  }
  const slash = value.replace(/\/+$/, '')
  const out = slash || (value.startsWith('/') ? '/' : '.')
  if (out.split('/').includes('..')) throw transferError(400, 'INVALID_REMOTE_DIR', 'remoteDir must not contain ..')
  return out
}

function cleanseRemotePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\\') || /[\x00-\x1f]/.test(value)) {
    throw transferError(400, 'INVALID_REMOTE_PATH', 'Invalid remotePath')
  }
  const out = value.replace(/\/+$/, '')
  if (!out) return '/'
  if (out.split('/').includes('..')) throw transferError(400, 'INVALID_REMOTE_PATH', 'remotePath must not contain ..')
  return out
}

function cleanseLocalDestination(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !path.isAbsolute(value)) {
    throw transferError(400, 'INVALID_DESTINATION', 'destinationDir must be an absolute local directory')
  }
  let real
  try { real = fs.realpathSync(value) } catch (error) { if (error?.code === 'ENOENT') return path.resolve(value); throw transferError(400, 'INVALID_DESTINATION', '本机下载目录不可用：' + (error?.message || '无法访问')) }
  if (!fs.statSync(real).isDirectory()) throw transferError(400, 'INVALID_DESTINATION', 'The local destination is not a directory')
  return real
}

function configuredDownloadDirectory(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return path.join(os.homedir(), 'Downloads')
  const expanded = text === '~' ? os.homedir() : text.startsWith('~/') || text.startsWith('~\\') ? path.join(os.homedir(), text.slice(2)) : text
  return path.resolve(expanded)
}

function normalizeKernelError(error, fallbackMessage = 'Transfer failed') {
  if (error && Number.isInteger(error.status)) return error
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') return transferError(507, 'LOCAL_DISK_FULL', '本机磁盘空间不足，下载未完成：' + (error.message || fallbackMessage))
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return transferError(403, 'LOCAL_PERMISSION_DENIED', '没有权限在本机目标保存：' + (error.message || fallbackMessage))
  if (typeof error?.code === 'number') {
    const mapped = { 2: 'SFTP_NOT_FOUND', 3: 'SFTP_PERMISSION_DENIED', 4: 'SFTP_FILE_OPERATION_FAILED', 6: 'SFTP_CONNECTION_LOST', 7: 'SFTP_CONNECTION_LOST' }[error.code] || 'SFTP_FAILED'
    return transferError(mapped === 'SFTP_NOT_FOUND' ? 404 : ['SFTP_PERMISSION_DENIED', 'SFTP_CONNECTION_LOST'].includes(mapped) ? 403 : 502, mapped, error.message || fallbackMessage)
  }
  const code = error && typeof error.code === 'string' ? error.code : 'TRANSFER_FAILED'
  const message = error && error.message ? error.message : fallbackMessage
  if (/^INVALID_|^CONFLICT_|^TRANSFER_(UNSUPPORTED_TYPE|SIZE_MISMATCH|CANCELLED|TYPE_MISMATCH|PATH|MANIFEST)/.test(code) || code === 'STAGE_ALREADY_COMMITTED') {
    return transferError(/CONFLICT/.test(code) ? 409 : code === 'TRANSFER_UNSUPPORTED_TYPE' ? 422 : 400, code, message, error.details)
  }
  if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
    if (error.level === 'server' || /SFTP/i.test(code) || /No such file/i.test(message)) return transferError(404, 'REMOTE_NOT_FOUND', message, error.details)
  }
  if (/^SFTP_PERMISSION_DENIED$/i.test(code)) return transferError(403, 'SFTP_PERMISSION_DENIED', message)
  if (/SFTP_NO_SUCH_FILE|SFTP_NOT_FOUND/.test(code)) return transferError(404, 'REMOTE_NOT_FOUND', message)
  if (code === 'NOT_CONNECTED') return transferError(409, 'NOT_CONNECTED', message)
  if (code === 'TRANSFER_BUSY') return transferError(409, code, message)
  return error instanceof Error ? error : transferError(502, 'TRANSFER_FAILED', message)
}

function appendReason(reason, detail) {
  const current = reason && typeof reason === 'object' ? reason : {}
  return { ...current, details: [detail, current.details].filter(Boolean).join('; ') }
}

function unlinkQuiet(file) { try { fs.unlinkSync(file) } catch { /* best effort */ } }
function removeTreeQuiet(dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 }) } catch { /* best effort */ } }

export function createTransferService({ connections, logger = null, tempDir, clock = Date.now } = {}) {
  if (!connections || typeof connections.getSessionClient !== 'function') throw new TypeError('connections is required')
  const base = tempDir || os.tmpdir()
  fs.mkdirSync(base, { recursive: true })
  const rootDir = fs.mkdtempSync(path.join(base, 'shelldock-transfers-'))
  // Insertion order is the display order; a retry moves the same id to the tail.
  const records = new Map()
  const queued = new Set()
  const stages = new Map()
  const listeners = new Set()
  let concurrency = TRANSFER_CONCURRENCY_DEFAULT
  const gates = { download: createBandwidthGate(TRANSFER_CHUNK_BYTES), upload: createBandwidthGate(TRANSFER_CHUNK_BYTES) }
  let performance = { mode: 'auto' }
  function setPerformance(values) {
    performance = { mode: values['transfer.mode'] || 'auto', download: values['transfer.downloadWindow'], upload: values['transfer.uploadWindow'] }
    gates.download.setLimit(values['transfer.downloadKiB'])
    gates.upload.setLimit(values['transfer.uploadKiB'])
  }
  let active = 0
  let disposed = false
  let downloadPreferences = { directory: '', askDownloadLocation: false }

  function resolveConnection(rec) {
    if (rec.ownerKey && typeof connections.getTransferConnection === 'function') {
      const current = connections.getTransferConnection(rec.ownerKey)
      if (current?.client && !current.client.destroyed) return current
      return null
    }
    const client = connections.getSessionClient(rec.sessionId)
    return client && !client.destroyed ? { sessionId: rec.sessionId, client } : null
  }
  function ownerOf(sessionId) { try { return typeof connections.getTransferOwner === 'function' ? connections.getTransferOwner(sessionId) : null } catch { return null } }
  function noteRate(rec, final = false) {
    const at = Number(clock())
    if (!Number.isFinite(at)) return
    if (!rec.rate) rec.rate = { at, bytes: rec.transferred }
    const dt = at - rec.rate.at
    if (dt < 0) { rec.rate = { at, bytes: rec.transferred }; return }
    if (dt === 0 || dt < 200 && !final) return
    const delta = Math.max(0, rec.transferred - rec.rate.bytes)
    const instantaneous = delta * 1000 / dt
    rec.bytesPerSecond = rec.bytesPerSecond == null ? instantaneous : rec.bytesPerSecond * 0.55 + instantaneous * 0.45
    rec.rate = { at, bytes: rec.transferred }
    if (final && rec.transferred === 0) rec.bytesPerSecond = 0
    rec.etaSeconds = rec.bytesPerSecond > 0 && rec.size > rec.transferred ? Math.ceil((rec.size - rec.transferred) / rec.bytesPerSecond) : final ? 0 : null
  }

  function snapshot(rec) {
    const out = {
      id: rec.id, sessionId: rec.sessionId, direction: rec.direction, name: rec.name,
      remotePath: rec.remotePath, size: rec.size, transferred: rec.transferred,
      state: rec.state, createdAt: rec.createdAt, startedAt: rec.startedAt, finishedAt: rec.finishedAt,
      conflictPolicy: rec.conflictPolicy || null,
      chunks: rec.chunks || 0, chunkBytes: TRANSFER_CHUNK_BYTES,
      ...(rec.window ? { requestWindow: rec.window, acceleration: rec.mode } : {}),
      skippedPaths: [...(rec.skippedPaths || [])],
      skippedCount: (rec.skippedPaths || []).length,
      failedItems: clone(rec.failedItems || []), failedCount: (rec.failedItems || []).length,
      items: clone(rec.items || []),
      connected: Boolean(resolveConnection(rec)),
      progress: rec.size > 0 ? Math.min(1, rec.transferred / rec.size) : null,
      bytesPerSecond: rec.state === 'running' || rec.state === 'done' ? rec.bytesPerSecond ?? null : null,
      etaSeconds: rec.state === 'running' || rec.state === 'done' ? rec.etaSeconds ?? null : null,
    }
    if ((rec.state === 'failed' || rec.state === 'cancelled') && !out.connected) out.retryBlockedReason = '所属连接已断开，请先在原标签重新连接再重试。'
    if (rec.direction === 'download' && rec.state === 'done' && rec.localPath) out.localPath = rec.localPath
    if (rec.error) out.error = { code: rec.error.code, message: rec.error.message, ...(rec.error.details !== undefined ? { details: clone(rec.error.details) } : {}) }
    if (rec.direction === 'download' && rec.destinationDir) out.destinationDir = rec.destinationDir
    if (rec.itemKind) out.itemKind = rec.itemKind
    if (rec.plan) out.plan = clone(rec.plan)
    return out
  }
  function progress(rec) {
    const at = Number(clock())
    if (at >= rec.lastProgress && at - rec.lastProgress < 250) return
    rec.lastProgress = at
    emit(rec)
  }
  function emit(rec) {
    if (rec.settled) gates[rec.direction].cancel(rec)
    if (!listeners.size) return
    const copy = snapshot(rec)
    for (const listener of [...listeners]) {
      try { listener(copy) } catch (error) { try { logger?.warn?.({ err: error }, 'transfer listener failed') } catch { /* ignore */ } }
    }
  }
  function findRecord(id) {
    if (typeof id !== 'string') return null
    return records.get(id) || null
  }
  function attachSftp(rec, sftp) {
    rec.sftp = sftp
    const abort = () => {
      if (rec.settled || rec.sftp !== sftp) return
      const code = 'SFTP_CONNECTION_LOST'
      finishFailure(rec, Object.assign(new Error('Remote SFTP channel closed during transfer'), { code }))
      pump()
    }
    rec.onSftpError = abort
    rec.onSftpClose = abort
    if (typeof sftp.on === 'function') { sftp.on('error', abort); sftp.on('close', abort) }
  }
  function detachSftp(rec, abort) {
    const sftp = rec.sftp
    rec.sftp = null
    if (!sftp) return
    if (typeof sftp.removeListener === 'function') {
      try { sftp.removeListener('error', rec.onSftpError); sftp.removeListener('close', rec.onSftpClose) } catch { /* ignore */ }
    }
    try { if (abort && typeof sftp.destroy === 'function') sftp.destroy() ; else if (typeof sftp.end === 'function') sftp.end() } catch { /* ignore */ }
  }
  function cleanupDownload(rec) {
    if (rec.direction !== 'download' || !rec.workRoot) return
    removeTreeQuiet(rec.workRoot)
    if (rec.destinationDir) rec.localPath = null
    rec.workRoot = null
  }
  function finishSuccess(rec, outcome) {
    if (rec.settled) return
    rec.settled = true
    rec.state = 'done'
    rec.finishedAt = now(clock)
    rec.items = outcome.items || []
    rec.failedItems = outcome.failedItems || []
    rec.skippedPaths = outcome.skippedPaths || []
    if (!rec.size) rec.size = outcome.totalBytes || rec.transferred
    rec.transferred = rec.size
    noteRate(rec, true)
    rec.etaSeconds = 0
    if (rec.direction === 'download' && rec.destinationDir && rec.manifest) {
      const roots = manifestRoots(rec.manifest)
      rec.localPath = roots.length === 1 ? localJoin(rec.destinationDir, roots[0].path) : rec.destinationDir
    }
    rec.plan = { plannedFiles: outcome.plannedFiles || 0, totalBytes: rec.size, skippedCount: rec.skippedPaths.length, conflictCount: (outcome.conflicts || []).length }
    detachSftp(rec, false)
    if (rec.direction === 'download' && rec.destinationDir && rec.workRoot) { removeTreeQuiet(rec.workRoot); rec.workRoot = null }
    emit(rec)
  }
  function finishFailure(rec, raw) {
    if (rec.settled) return
    rec.settled = true
    rec.state = 'failed'
    rec.finishedAt = now(clock)
    rec.etaSeconds = null
    const normalized = normalizeKernelError(raw)
    rec.error = { code: typeof normalized.code === 'string' ? normalized.code : 'TRANSFER_FAILED', message: normalized.message || 'Transfer failed', ...(normalized.details !== undefined ? { details: normalized.details } : {}) }
    detachSftp(rec, true)
    cleanupDownload(rec)
    emit(rec)
  }

  function createRecord(fields) {
    const ownerKey = fields.sessionId ? ownerOf(fields.sessionId) : null
    const rec = { id: crypto.randomUUID(), createdAt: now(clock), state: 'queued', size: 0, transferred: 0, chunks: 0, settled: false, ownerKey, bytesPerSecond: null, etaSeconds: null, ...fields }
    records.set(rec.id, rec)
    queued.add(rec)
    return rec
  }
  function pump() {
    if (disposed) return
    while (active < concurrency) {
      const next = queued.values().next().value
      if (!next) break
      queued.delete(next)
      next.state = 'running'
      next.startedAt = now(clock)
      next.settled = false
      next.rate = { at: Number(clock()), bytes: 0 }; next.bytesPerSecond = null; next.etaSeconds = null
      active += 1
      emit(next)
      next.running = runRecord(next).catch(error => {
        try { logger?.error?.({ err: error, taskId: next.id }, 'transfer runner rejected') } catch { /* ignore */ }
        finishFailure(next, error)
      }).finally(() => { next.running = null; active -= 1; pump() })
    }
  }

  async function acquireSftp(rec) {
    const live = resolveConnection(rec)
    if (!live) throw transferError(409, 'NOT_CONNECTED', rec.ownerKey ? '所属标签的连接已断开；请重新连接后再试' : 'Session is not connected')
    const { client } = live
    rec.sessionId = live.sessionId
    const sftp = await new Promise((resolve, reject) => {
      try { openFreshSftp(client, (error, channel) => error ? reject(error) : resolve(channel)) } catch (error) { reject(error) }
    })
    if (rec.settled) { try { sftp.end?.() } catch { /* ignore */ } throw transferError(409, 'TRANSFER_CANCELLED', 'Transfer was cancelled') }
    attachSftp(rec, sftp)
    return sftp
  }

  async function runRecord(rec) {
    let sftp
    try {
      if (rec.cancelled) return
      if (rec.direction === 'upload' && !fs.existsSync(rec.stageRoot)) throw transferError(409, 'TRANSFER_STAGE_MISSING', 'Staged upload bytes are no longer available')
      sftp = await acquireSftp(rec)
      if (rec.settled) return
      const gate = gates[rec.direction]
      rec.mode = performance.mode
      const hooks = {
        performance: { ...performance, limited: gate.limited },
        onWindow(n) { rec.window = n },
        throttle(bytes, signal) {
          hooks.checkpoint()
          return gate.acquire(rec, bytes, signal)
        },
        checkpoint() {
          if (rec.settled || rec.cancelled || disposed) throw Object.assign(new Error('Transfer was cancelled before the next chunk'), { code: 'TRANSFER_CANCELLED' })
        },
        onPlan(plan) {
          if (rec.settled) return
          rec.size = plan.totalBytes
          rec.skippedPaths = [...plan.skippedPaths]
          rec.plan = { plannedFiles: plan.plannedFiles, totalBytes: plan.totalBytes, skippedCount: plan.skippedPaths.length, conflictCount: plan.conflictCount }
          emit(rec)
        },
        onLateSkip(skippedPath, size) {
          if (rec.settled) return
          rec.size = Math.max(0, rec.size - Math.max(0, size || 0))
          if (!rec.skippedPaths.includes(skippedPath)) rec.skippedPaths.push(skippedPath)
        },
        onItem(item) {
          if (rec.settled) return
          rec.items.push({ ...item })
          emit(rec)
        },
        onBytes(count) {
          if (rec.settled || !Number.isFinite(count) || count <= 0) return
          rec.transferred += count
          rec.chunks = (rec.chunks || 0) + 1
          noteRate(rec)
          progress(rec)
        },
      }
      let outcome
      if (rec.direction === 'upload') {
        outcome = await uploadManifest({ sftp, manifest: rec.manifest, stageRoot: rec.stageRoot, remoteDir: rec.remoteDir, policy: rec.conflictPolicy, hooks })
      } else {
        let manifest = rec.manifest
        if (!manifest) {
          manifest = await walkRemoteManifest(sftp, rec.remotePath)
          if (!rec.destinationDir && (manifest.length !== 1 || manifest[0].kind !== 'file')) throw transferError(422, 'TRANSFER_UNSUPPORTED_TYPE', 'Select a local destination directory to download a folder or special item')
          rec.manifest = manifest
          hooks.checkpoint()
        }
        const workRoot = path.join(rootDir, 'download-' + rec.id + (rec.destinationDir ? '-stage' : ''))
        rec.workRoot = workRoot
        fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 })
        if (rec.destinationDir) {
          try {
            fs.mkdirSync(rec.destinationDir, { recursive: true, mode: 0o700 })
            const real = fs.realpathSync(rec.destinationDir)
            if (!fs.statSync(real).isDirectory()) throw Object.assign(new Error('本机下载目标不是目录'), { code: 'ENOTDIR' })
            rec.destinationDir = real
          } catch (error) { throw transferError(403, 'LOCAL_DESTINATION_FAILED', '无法创建或访问本机下载目录「' + rec.destinationDir + '」：' + (error?.message || error)) }
        }
        outcome = await downloadManifest({
          sftp, manifest, remotePath: rec.remotePath, workRoot,
          destinationDir: rec.destinationDir, policy: rec.conflictPolicy, hooks,
        })
        if (!rec.destinationDir) rec.localPath = path.join(workRoot, 'part-1')
      }
      if (rec.settled) return
      rec.items = outcome.items || []
      // Surface the same localized failure codes in per-item details as in the task error.
      rec.failedItems = (outcome.failedItems || []).map(item => {
        const mapped = normalizeKernelError(Object.assign(new Error(item.message || 'Transfer failed'), { code: item.code || 'TRANSFER_FAILED' }))
        return { path: item.path, code: typeof mapped.code === 'string' ? mapped.code : 'TRANSFER_FAILED', message: mapped.message || item.message || 'Transfer failed' }
      })
      if (rec.failedItems.length) {
        const first = rec.failedItems[0]
        finishFailure(rec, Object.assign(new Error(first.message || 'Transfer failed'), { code: first.code || 'TRANSFER_FAILED', details: { failedItems: rec.failedItems } }))
      } else finishSuccess(rec, outcome)
    } catch (error) {
      if (!rec.settled) finishFailure(rec, error)
    } finally {
      // Normally finishSuccess/finishFailure already detached it. A cooperatively
      // cancelled upload still owns its channel while the in-flight write and temp
      // cleanup finish; close it gracefully only after the runner has unwound.
      if (rec.sftp) detachSftp(rec, false)
      if (rec.cancelled) cleanupDownload(rec)
    }
  }

  // ---- Transfer history / queue controls ---------------------------------
  // No manifest cloning or remote calls for the workspace status line.
  function activity() {
    const summary = { active: 0, failed: 0, rate: 0, progress: null }
    for (const rec of records.values()) {
      if (rec.state === 'failed') summary.failed++
      if (rec.state !== 'running' && rec.state !== 'queued') continue
      summary.active++
      if (rec.state === 'running') summary.rate += rec.bytesPerSecond || 0
      summary.progress = summary.active === 1 && rec.size > 0 ? Math.min(1, rec.transferred / rec.size) : null
    }
    return summary
  }
  function list() { return [...records.values()].filter(rec => !rec.historyCleared).map(snapshot) }
  function clearCompleted(args) {
    const sessionId = validateSession(args)
    let cleared = 0
    for (const rec of records.values()) {
      if (rec.sessionId !== sessionId || rec.state !== 'done' || rec.historyCleared) continue
      // History visibility is independent of delivery: a consumer may still be
      // polling get() or about to fetch downloadPath(). Keep these private records
      // and temporary bytes until dispose; never remove a published local file.
      rec.historyCleared = true
      cleared++
    }
    return { cleared }
  }
  function get(id) {
    const rec = findRecord(id)
    if (!rec) throw transferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found')
    return snapshot(rec)
  }
  function downloadPath(id) {
    const rec = findRecord(id)
    if (!rec || rec.direction !== 'download' || (rec.state === 'done' && rec.destinationDir)) throw transferError(404, 'TRANSFER_NOT_FOUND', 'Transfer download not found')
    if (rec.state === 'done' && !rec.destinationDir && (!rec.localPath || !fs.existsSync(rec.localPath))) throw transferError(404, 'TRANSFER_NOT_FOUND', 'Transfer download not found')
    if (rec.state === 'failed' || rec.state === 'cancelled') throw transferError(409, 'TRANSFER_NOT_READY', 'Transfer is not ready for download')
    if (rec.state !== 'done' || !rec.localPath || !fs.existsSync(rec.localPath)) throw transferError(409, 'TRANSFER_NOT_READY', 'Transfer is not ready for download')
    return { path: rec.localPath, name: rec.name, size: rec.size }
  }
  function setConcurrency(value) {
    if (!Number.isInteger(value) || value < 1 || value > TRANSFER_CONCURRENCY_MAX) throw transferError(400, 'INVALID_CONCURRENCY', 'Concurrency must be an integer from 1 to 4')
    concurrency = value
    pump()
    return concurrency
  }
  function getConcurrency() { return concurrency }
  function setDownloadPreferences(input = {}) {
    if (input.directory !== undefined) { if (typeof input.directory !== 'string' || input.directory.length > 1024 || input.directory.includes('\0')) throw transferError(400, 'INVALID_DOWNLOAD_DIRECTORY', '默认下载目录必须是文本路径'); downloadPreferences.directory = input.directory }
    if (input.askDownloadLocation !== undefined) { if (typeof input.askDownloadLocation !== 'boolean') throw transferError(400, 'INVALID_DOWNLOAD_PREFERENCE', '每次询问保存位置必须是布尔值'); downloadPreferences.askDownloadLocation = input.askDownloadLocation }
    return getDownloadPreferences()
  }
  function getDownloadPreferences() { return { directory: configuredDownloadDirectory(downloadPreferences.directory), configured: downloadPreferences.directory, askDownloadLocation: downloadPreferences.askDownloadLocation } }
  function localTarget(id) {
    const rec = findRecord(id)
    if (!rec || rec.direction !== 'download') throw transferError(404, 'LOCAL_TARGET_NOT_FOUND', '下载项目不存在')
    if (rec.state !== 'done' || !rec.localPath) throw transferError(409, 'LOCAL_TARGET_NOT_READY', '下载尚未完成，没有可打开或定位的本机项目')
    try { const target = fs.realpathSync(rec.localPath); return { path: target, kind: fs.statSync(target).isDirectory() ? 'directory' : 'file', name: rec.name } } catch { throw transferError(404, 'LOCAL_TARGET_MISSING', '本机下载项目已被移动或删除：' + rec.localPath) }
  }
  function cancel(id) {
    const rec = findRecord(id)
    if (!rec || rec.state !== 'queued' && rec.state !== 'running') return { cancelled: false }
    queued.delete(rec)
    rec.cancelled = true
    rec.settled = true
    rec.state = 'cancelled'
    rec.finishedAt = now(clock)
    rec.etaSeconds = null
    // An active upload stops cooperatively after the SFTP WRITE already in flight.
    // Keeping that channel open until the runner unwinds lets the kernel checkpoint
    // before the next chunk, close its handle and unlink the private temp part.
    // Destroying it here would strand that hidden part on the server. Downloads and
    // queued jobs have no upload handle to clean and keep the immediate detach.
    if (rec.sftp && rec.direction !== 'upload') detachSftp(rec, true)
    cleanupDownload(rec)
    emit(rec)
    pump()
    return { cancelled: true }
  }
  function cancelSession(sessionId, reason) {
    let cancelled = 0
    for (const rec of records.values()) {
      if (rec.sessionId !== sessionId || rec.state !== 'queued' && rec.state !== 'running') continue
      queued.delete(rec)
      rec.cancelled = true
      rec.settled = true
      rec.state = 'cancelled'
      rec.reason = reason || 'cancelled'
      rec.finishedAt = now(clock)
      rec.etaSeconds = null
      if (rec.sftp) detachSftp(rec, true)
      cleanupDownload(rec)
      emit(rec)
      cancelled += 1
    }
    pump()
    return { cancelled }
  }
  function subscribe(listener) { if (typeof listener !== 'function') return () => {}; listeners.add(listener); return () => listeners.delete(listener) }

  // ---- Staged streaming upload API ---------------------------------------
  function stageSnapshot(stage) {
    return {
      id: stage.id, sessionId: stage.sessionId, remoteDir: stage.remoteDir,
      manifest: clone(stage.manifest), uploaded: [...stage.uploaded], complete: stage.committed,
      fileCount: stage.manifest.filter(entry => entry.kind === 'file').length,
      bytes: manifestBytes(stage.manifest), createdAt: stage.createdAt,
    }
  }
  function requireStageOpen(stageId) {
    const stage = stages.get(stageId)
    if (!stage) throw transferError(404, 'UPLOAD_STAGE_NOT_FOUND', 'Upload stage not found or expired')
    if (stage.committed) throw transferError(409, 'STAGE_ALREADY_COMMITTED', 'Upload stage was already committed')
    return stage
  }
  function createUploadStage(args) {
    validateSession(args)
    if (!isObject(args)) throw transferError(400, 'INVALID_STAGE', 'Invalid upload stage')
    let remoteDir, manifest, policy
    try { remoteDir = cleanseRemoteDir(args.remoteDir); manifest = normalizeManifest(args.manifest); policy = validatePolicy(args.conflictPolicy ?? args.policy) } catch (error) { throw normalizeKernelError(error) }
  if (manifest.some(entry => entry.kind !== 'file' && entry.kind !== 'directory')) throw transferError(400, 'INVALID_MANIFEST', 'Only regular files and directories can be staged')
    const id = crypto.randomUUID()
    const stageRoot = path.join(rootDir, 'stage-' + id)
    fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 })
    const stage = { id, sessionId: args.sessionId, remoteDir, manifest, policy, stageRoot, root: stageRoot, uploaded: new Set(), committed: false, createdAt: now(clock) }
    stages.set(id, stage)
    return stageSnapshot(stage)
  }
  function getUploadStage(id) { const stage = stages.get(id); if (!stage) throw transferError(404, 'UPLOAD_STAGE_NOT_FOUND', 'Upload stage not found or expired'); return stageSnapshot(stage) }
  async function writeStageFile(stageId, relativePath, stream) {
    const stage = requireStageOpen(stageId)
    let rel
    try { rel = normalizeRelativePath(relativePath) } catch (error) { throw normalizeKernelError(error) }
    const entry = stage.manifest.find(item => item.path === rel && item.kind === 'file')
    if (!entry) throw transferError(400, 'INVALID_STAGE_PATH', 'Path is not a file in the upload manifest')
    if (stage.uploaded.has(rel)) throw transferError(409, 'STAGE_DUPLICATE_FILE', 'This file was already uploaded to the stage')
    const filePath = localJoin(stage.stageRoot, rel)
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    let handle
    let written = 0
    try {
      handle = await fsp.open(filePath, 'wx', 0o600)
      for await (const raw of stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        if (written + chunk.length > entry.size) throw transferError(400, 'STAGE_SIZE_MISMATCH', 'Uploaded bytes exceed the declared file size')
        let offset = 0
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
          if (!bytesWritten) throw new Error('Staging write made no progress')
          offset += bytesWritten
          written += bytesWritten
        }
      }
      if (written !== entry.size) throw transferError(400, 'STAGE_SIZE_MISMATCH', 'Uploaded bytes do not match the declared file size')
      await handle.close(); handle = null
    } catch (error) {
      try { await handle?.close() } catch { /* ignore */ }
      unlinkQuiet(filePath)
      throw error
    }
    if (stage.committed) { unlinkQuiet(filePath); throw transferError(409, 'STAGE_ALREADY_COMMITTED', 'Upload stage was already committed') }
    stage.uploaded.add(rel)
    return { stage: stageSnapshot(stage), path: rel, size: entry.size }
  }
  function abortUploadStage(stageId) {
    const stage = requireStageOpen(stageId)
    removeTreeQuiet(stage.stageRoot)
    stages.delete(stageId)
    return { aborted: true, id: stageId }
  }
  function commitUploadStage(stageId, options = {}) {
    const stage = requireStageOpen(stageId)
    const policy = validatePolicy(options && typeof options === 'object' && options.conflictPolicy !== undefined ? options.conflictPolicy : stage.policy)
    for (const entry of stage.manifest) {
      if (entry.kind === 'file' && !stage.uploaded.has(entry.path)) throw transferError(409, 'STAGE_INCOMPLETE', 'Not all declared files were uploaded to the stage', { missing: entry.path })
    }
    stage.committed = true
    const roots = manifestRoots(stage.manifest)
    const label = roots.length === 1 ? roots[0].path : roots[0].path + ' 等 ' + roots.length + ' 项'
    const rec = createRecord({
      sessionId: stage.sessionId, direction: 'upload', name: label, remotePath: stage.remoteDir,
      itemKind: stage.manifest.length > 1 || roots[0].kind === 'directory' ? 'tree' : 'file', size: manifestBytes(stage.manifest),
      manifest: stage.manifest, stageRoot: stage.stageRoot, remoteDir: stage.remoteDir, conflictPolicy: policy,
      skippedPaths: [], failedItems: [], items: [], chunks: 0, plan: null,
    })
    emit(rec)
    const created = [snapshot(rec)]
    pump()
    return created
  }

  // ---- Old API adapters: same kernel, never fastPut/fastGet --------------
  function enqueueUpload(args) {
    const sessionId = validateSession(args)
    if (!args || !['string', 'object'].includes(typeof args.data)) throw transferError(400, 'INVALID_DATA', 'Upload data must be provided')
    let name, data, remoteDir, policy
    try {
      name = validateName(args.name); data = Buffer.isBuffer(args.data) ? args.data : ArrayBuffer.isView(args.data) ? Buffer.from(args.data.buffer, args.data.byteOffset, args.data.byteLength) : Buffer.from(args.data)
      remoteDir = cleanseRemoteDir(args.remoteDir); policy = validatePolicy(args.conflictPolicy ?? args.policy)
    } catch (error) { throw normalizeKernelError(error) }
    const manifest = normalizeManifest([{ path: name, kind: 'file', size: data.length }])
    const stage = createUploadStage({ sessionId, remoteDir, manifest, conflictPolicy: policy })
    const filePath = localJoin(stages.get(stage.id).stageRoot, name)
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    fs.writeFileSync(filePath, data, { flag: 'wx', mode: 0o600 })
    stages.get(stage.id).uploaded.add(name)
    const snapshots = commitUploadStage(stage.id, { conflictPolicy: policy })
    // remove committed staging directory after the final task references the original stage files?
    // adapter files are private copies and may be removed only once every task ends; keep until dispose.
    return snapshots[0]
  }
  function enqueueDownload(args) {
    const sessionId = validateSession(args)
    if (!args || typeof args.remotePath !== 'string') throw transferError(400, 'INVALID_REMOTE_PATH', 'remotePath is required')
    let remotePath, destinationDir = null, policy
    try { remotePath = cleanseRemotePath(args.remotePath); if (args.destinationDir !== undefined) destinationDir = cleanseLocalDestination(args.destinationDir); policy = validatePolicy(args.conflictPolicy ?? args.policy) } catch (error) { throw normalizeKernelError(error) }
    if (destinationDir && policy === undefined && args.requiresPolicy !== false) {
      // Conflict discovery is asynchronous; callers must preflight conflicts and retry with an explicit policy.
      throw transferError(409, 'CONFLICT_CHECK_REQUIRED', 'Preview conflicts against the local destination before starting a download')
    }
    const explicitName = args.name !== undefined ? args.name : null
    let name
    if (explicitName !== null) name = validateName(explicitName, 'destination name')
    else { name = remotePath.split('/').filter(Boolean).pop() || 'download'; name = validateName(name, 'remote file name') }
    const rec = createRecord({
      sessionId, direction: 'download', name, remotePath,
      destinationDir, conflictPolicy: policy, itemKind: destinationDir ? 'tree' : 'file',
      size: destinationDir ? 0 : 0, manifest: null, workRoot: null, localPath: null,
      skippedPaths: [], failedItems: [], items: [], chunks: 0, plan: null,
    })
    emit(rec)
    pump()
    return snapshot(rec)
  }

  // ---- Conflicts are always discovered against the live target -----------
  async function openPreviewSftp(rec) {
    const live = resolveConnection(rec)
    if (!live) throw transferError(409, 'NOT_CONNECTED', 'Session is not connected')
    rec.sessionId = live.sessionId
    const client = live.client
    return new Promise((resolve, reject) => {
      try { openFreshSftp(client, (error, channel) => error ? reject(normalizeKernelError(error)) : resolve(channel)) } catch (error) { reject(normalizeKernelError(error)) }
    })
  }
  async function previewConflicts(args) {
    validateSession(args)
    if (!isObject(args) || !['upload', 'download'].includes(args.direction)) throw transferError(400, 'INVALID_DIRECTION', 'direction must be upload or download')
    let sftp
    try {
      if (args.direction === 'upload') {
        const remoteDir = cleanseRemoteDir(args.remoteDir); const manifest = normalizeManifest(args.manifest)
        sftp = await openPreviewSftp(args)
        const conflicts = buildConflicts(manifest, await collectRemoteConflicts(sftp, remoteDir, manifest))
        return { direction: 'upload', remoteDir, manifest, conflicts, hasConflicts: conflicts.length > 0 }
      }
      const remotePath = cleanseRemotePath(args.remotePath); const destinationDir = cleanseLocalDestination(args.destinationDir)
      sftp = await openPreviewSftp(args)
      const manifest = await walkRemoteManifest(sftp, remotePath)
      const kinds = collectLocalConflicts(destinationDir, manifest)
      const conflicts = buildConflicts(manifest, kinds)
      return { direction: 'download', remotePath, destinationDir, manifest, conflicts, hasConflicts: conflicts.length > 0 }
    } catch (error) { throw normalizeKernelError(error) } finally { try { sftp?.end?.() } catch { /* ignore */ } }
  }
  async function previewForRecord(rec) {
    const sftp = await openPreviewSftp(rec)
    try {
      if (rec.direction === 'upload') {
        const kinds = await collectRemoteConflicts(sftp, rec.remoteDir, rec.manifest)
        const conflicts = buildConflicts(rec.manifest, kinds)
        return { direction: 'upload', conflicts }
      }
      if (!rec.destinationDir) return { direction: 'download', conflicts: [] }
      const manifest = await walkRemoteManifest(sftp, rec.remotePath)
      const kinds = collectLocalConflicts(rec.destinationDir, manifest)
      return { direction: 'download', conflicts: buildConflicts(manifest, kinds) }
    } finally { try { sftp.end?.() } catch { /* ignore */ } }
  }
  async function retry(id, options = {}) {
    if (disposed) throw transferError(409, 'TRANSFER_DISPOSED', 'Transfer service was disposed')
    const rec = findRecord(id)
    if (!rec) throw transferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found')
    if (rec.state !== 'failed' && rec.state !== 'cancelled') throw transferError(409, 'TRANSFER_NOT_RETRYABLE', 'Only failed or cancelled transfers can be retried')
    if (!resolveConnection(rec)) throw transferError(409, 'NOT_CONNECTED', rec.ownerKey ? '所属标签的连接已断开；请重新连接后再重试' : 'Session is not connected')
    // A cancelled upload can still be draining writes against its private part.
    if (rec.running) await rec.running
    let policy
    try { policy = validatePolicy(options && typeof options === 'object' ? (options.conflictPolicy ?? options.policy) : undefined) } catch (error) { throw normalizeKernelError(error) }
    try {
      if (policy === undefined) {
        let preview = { conflicts: [] }
        if (rec.direction === 'upload' || rec.destinationDir) preview = await previewForRecord(rec)
        if (preview.conflicts.length) throw transferError(409, 'CONFLICT_CONFIRMATION_REQUIRED', 'Resolve the current target conflicts before retrying', { sessionId: rec.sessionId, direction: rec.direction, conflicts: preview.conflicts })
      }
    } catch (error) { throw normalizeKernelError(error) }
    if (disposed) throw transferError(409, 'TRANSFER_DISPOSED', 'Transfer service was disposed')
    if (rec.state !== 'failed' && rec.state !== 'cancelled') throw transferError(409, 'TRANSFER_NOT_RETRYABLE', 'Transfer state changed before retry')
    if (rec.direction === 'upload' && !fs.existsSync(rec.stageRoot)) throw transferError(409, 'TRANSFER_STAGE_MISSING', 'Staged upload bytes are no longer available')
    if (rec.direction === 'download') {
      cleanupDownload(rec)
      rec.localPath = null
      rec.workRoot = null
      rec.manifest = null
    }
    rec.state = 'queued'; rec.settled = false; rec.cancelled = false; rec.startedAt = undefined; rec.finishedAt = undefined; rec.error = undefined
    rec.window = null; rec.lastProgress = undefined
    rec.transferred = 0; rec.chunks = 0; rec.size = rec.direction === 'upload' ? manifestBytes(rec.manifest) : 0
    rec.bytesPerSecond = null; rec.etaSeconds = null; rec.rate = null
    rec.skippedPaths = []; rec.failedItems = []; rec.items = []; rec.plan = null
    // A retry is a fresh decision: never carry an older overwrite/skip policy into it.
    rec.conflictPolicy = policy
    records.delete(rec.id)
    records.set(rec.id, rec)
    queued.add(rec)
    emit(rec)
    pump()
    return snapshot(rec)
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    queued.clear()
    for (const rec of records.values()) {
      if (rec.state === 'queued' || rec.state === 'running') { rec.settled = true; gates[rec.direction].cancel(rec); rec.state = 'cancelled'; rec.finishedAt = now(clock); if (rec.sftp) detachSftp(rec, true); cleanupDownload(rec) }
      else if (rec.direction === 'download' && rec.workRoot) cleanupDownload(rec)
    }
    stages.clear(); listeners.clear()
    await fsp.rm(rootDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 })
  }

  return {
    list, activity, get, downloadPath, localTarget, clearCompleted, setPerformance, setConcurrency, getConcurrency, setDownloadPreferences, getDownloadPreferences, cancel, cancelSession, subscribe,
    retry, dispose, createUploadStage, getUploadStage, writeStageFile, abortUploadStage, commitUploadStage,
    previewConflicts, enqueueUpload, enqueueDownload,
  }
}
