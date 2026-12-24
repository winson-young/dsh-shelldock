/** SSH file-transfer queue backend. Wraps ssh2 SFTP fastPut/fastGet with bounded concurrency, cancellation and retry. */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_CONCURRENCY = 2
const MIN_CONCURRENCY = 1
const MAX_CONCURRENCY = 4
const PROGRESS_NOTIFY_INTERVAL_MS = 100
const PROGRESS_NOTIFY_BYTES = 256 * 1024
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const SFTP_STATUS_NAMES = {
  1: 'SFTP_EOF',
  2: 'SFTP_NO_SUCH_FILE',
  3: 'SFTP_PERMISSION_DENIED',
  4: 'SFTP_FAILURE',
  5: 'SFTP_BAD_MESSAGE',
  6: 'SFTP_NO_CONNECTION',
  7: 'SFTP_CONNECTION_LOST',
  8: 'SFTP_OP_UNSUPPORTED',
}

/** Error carrying an HTTP-ish status plus a stable machine code. */
export function transferError(status, code, message) {
  const err = new Error(message)
  err.name = 'TransferError'
  err.status = status
  err.code = code
  return err
}

function normalizeFailure(err, fallbackCode = 'TRANSFER_FAILED') {
  if (err && typeof err === 'object') {
    let code
    if (typeof err.code === 'string' && err.code) code = err.code
    else if (typeof err.code === 'number') code = SFTP_STATUS_NAMES[err.code] || `SFTP_ERROR_${err.code}`
    if (!code) code = fallbackCode
    const message = typeof err.message === 'string' && err.message ? err.message : String(err)
    return { code, message }
  }
  return { code: fallbackCode, message: String(err ?? 'Transfer failed') }
}

function isArgsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw transferError(400, 'INVALID_SESSION', 'sessionId must be a non-empty string')
  }
  return sessionId
}

function validateName(name) {
  if (typeof name !== 'string') throw transferError(400, 'INVALID_NAME', 'name must be a string')
  if (name.length === 0 || name.trim().length === 0) throw transferError(400, 'INVALID_NAME', 'name must not be empty')
  if (name === '.' || name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw transferError(400, 'INVALID_NAME', 'name must not contain path separators or ".."')
  }
  if (CONTROL_CHARS.test(name)) throw transferError(400, 'INVALID_NAME', 'name must not contain control characters')
  return name
}

function validateRemoteDir(remoteDir) {
  if (typeof remoteDir !== 'string' || remoteDir.length === 0) {
    throw transferError(400, 'INVALID_REMOTE_DIR', 'remoteDir must be a non-empty string')
  }
  if (CONTROL_CHARS.test(remoteDir)) throw transferError(400, 'INVALID_REMOTE_DIR', 'remoteDir must not contain control characters')
  if (remoteDir !== '.' && !remoteDir.startsWith('/')) {
    throw transferError(400, 'INVALID_REMOTE_DIR', 'remoteDir must be "." or an absolute POSIX path starting with "/"')
  }
  if (remoteDir.split('/').includes('..')) {
    throw transferError(400, 'INVALID_REMOTE_DIR', 'remoteDir must not contain ".." segments')
  }
  return remoteDir
}

function validateRemotePath(remotePath) {
  if (typeof remotePath !== 'string' || remotePath.trim().length === 0) {
    throw transferError(400, 'INVALID_REMOTE_PATH', 'remotePath must be a non-empty string')
  }
  if (CONTROL_CHARS.test(remotePath)) {
    throw transferError(400, 'INVALID_REMOTE_PATH', 'remotePath must not contain NUL or control characters')
  }
  return remotePath
}

/** Last path segment of a POSIX remote path (trailing slashes ignored). */
function basenameOf(remotePath) {
  const trimmed = remotePath.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

/** Name derived from remotePath; allows ".." inside a real file name but rejects unsafe whole names. */
function deriveDownloadName(remotePath) {
  const base = basenameOf(remotePath)
  if (!base || base === '.' || base === '..' || base.includes('/') || base.includes('\\') || CONTROL_CHARS.test(base)) {
    throw transferError(400, 'INVALID_NAME', 'Cannot derive a file name from remotePath; pass name explicitly')
  }
  return base
}

function isClientAlive(client) {
  if (!client || typeof client.sftp !== 'function') return false
  if (client.destroyed === true) return false
  if (client._sock && client._sock.destroyed === true) return false
  return true
}

export function createTransferService({ connections, logger = null, tempDir = null, clock = () => new Date() } = {}) {
  if (!connections || typeof connections.getSessionClient !== 'function') {
    throw new TypeError('createTransferService requires connections.getSessionClient(sessionId)')
  }

  // Each service instance owns one private sub-directory under the configured base (or os.tmpdir()).
  const baseDir = tempDir ? path.resolve(String(tempDir)) : os.tmpdir()
  fs.mkdirSync(baseDir, { recursive: true })
  const rootDir = fs.mkdtempSync(path.join(baseDir, 'shelldock-transfers-'))
  try { fs.chmodSync(rootDir, 0o700) } catch { /* best effort (no-op on Windows) */ }

  const records = []
  const listeners = new Set()
  let concurrency = DEFAULT_CONCURRENCY
  let disposed = false
  let disposePromise = null
  let pumping = false
  let repump = false
  let seqCounter = 0
  let orderCounter = 0

  function nowIso() {
    let value
    try { value = clock() } catch { value = null }
    const date = value instanceof Date ? value : new Date(value ?? Date.now())
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  }

  function log(level, message, data) {
    if (!logger) return
    try {
      const fn = logger[level] || logger.log || logger.info
      if (typeof fn === 'function') fn.call(logger, message, data)
    } catch { /* a broken logger must never break scheduling */ }
  }

  function snapshot(rec) {
    const out = {
      id: rec.id,
      sessionId: rec.sessionId,
      direction: rec.direction,
      name: rec.name,
      remotePath: rec.remotePath,
      size: rec.size,
      transferred: rec.transferred,
      state: rec.state,
      createdAt: rec.createdAt,
    }
    if (rec.startedAt !== undefined) out.startedAt = rec.startedAt
    if (rec.finishedAt !== undefined) out.finishedAt = rec.finishedAt
    if (rec.error !== undefined) out.error = { code: rec.error.code, message: rec.error.message }
    return out
  }

  function notify(rec) {
    if (listeners.size === 0) return
    for (const listener of [...listeners]) {
      try {
        const result = listener(snapshot(rec))
        if (result && typeof result.then === 'function') result.then(undefined, () => {})
      } catch { /* one bad listener must never break scheduling or other listeners */ }
    }
  }

  function findRecord(id) {
    return records.find(rec => rec.id === id) || null
  }

  function countRunning() {
    let count = 0
    for (const rec of records) if (rec.state === 'running') count += 1
    return count
  }

  function pickNextQueued() {
    let best = null
    for (const rec of records) {
      if (rec.state === 'queued' && (best === null || rec._seq < best._seq)) best = rec
    }
    return best
  }

  function closeSftp(sftp, abort) {
    if (!sftp) return
    try {
      if (abort) {
        if (typeof sftp.destroy === 'function') sftp.destroy()
        else if (typeof sftp.end === 'function') sftp.end()
      } else if (typeof sftp.end === 'function') sftp.end()
      else if (typeof sftp.destroy === 'function') sftp.destroy()
    } catch { /* closing a dead channel is not an error for the queue */ }
  }

  function removeFileQuietly(filePath) {
    if (!filePath) return
    try { fs.rmSync(filePath, { force: true }) } catch { /* dispose retries the whole directory */ }
  }

  function pump() {
    if (disposed) return
    if (pumping) { repump = true; return }
    pumping = true
    try {
      do {
        repump = false
        while (!disposed && countRunning() < concurrency) {
          const next = pickNextQueued()
          if (!next) break
          try {
            startTask(next)
          } catch (err) {
            if (!next.settled) {
              const failure = normalizeFailure(err)
              failRecord(next, failure.code, failure.message)
            }
          }
        }
      } while (repump && !disposed)
    } finally {
      pumping = false
    }
  }

  function failRecord(rec, code, message) {
    if (rec.settled) return
    rec.settled = true
    rec.state = 'failed'
    rec.error = { code: code || 'TRANSFER_FAILED', message: message || 'Transfer failed' }
    rec.finishedAt = nowIso()
    const sftp = rec.sftp
    rec.sftp = null
    closeSftp(sftp, true)
    if (rec.direction === 'download') removeFileQuietly(rec.localPath)
    log('warn', 'transfer failed', { id: rec.id, sessionId: rec.sessionId, direction: rec.direction, code: rec.error.code, message: rec.error.message })
    notify(rec)
    pump()
  }

  function succeedRecord(rec) {
    if (rec.settled) return
    rec.settled = true
    if (rec.direction === 'download') {
      rec.size = Math.max(rec.size || 0, rec.transferred || 0)
      rec.transferred = rec.size
    } else {
      rec.transferred = rec.size
    }
    rec.state = 'done'
    rec.finishedAt = nowIso()
    rec.error = undefined
    const sftp = rec.sftp
    rec.sftp = null
    closeSftp(sftp, false)
    if (rec.direction === 'upload') removeFileQuietly(rec.localPath)
    notify(rec)
    pump()
  }

  function cancelRecord(rec) {
    if (!rec || rec.settled) return false
    if (rec.state !== 'queued' && rec.state !== 'running') return false
    rec.settled = true
    rec.state = 'cancelled'
    rec.error = undefined
    rec.finishedAt = nowIso()
    const sftp = rec.sftp
    rec.sftp = null
    closeSftp(sftp, true)
    // Downloads are partial garbage after cancellation. Staged uploads are kept for retry() until dispose().
    if (rec.direction === 'download') removeFileQuietly(rec.localPath)
    notify(rec)
    return true
  }

  function onProgress(rec, total) {
    if (rec.settled || rec.state !== 'running') return
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return
    let next = Math.floor(total)
    if (next <= rec.transferred) return
    if (rec.size > 0) next = Math.min(next, rec.size)
    rec.transferred = next
    const nowMs = Date.now()
    const due = nowMs - rec.lastNotifyAt >= PROGRESS_NOTIFY_INTERVAL_MS
      || rec.transferred - rec.lastNotifiedTransferred >= PROGRESS_NOTIFY_BYTES
      || (rec.size > 0 && rec.transferred >= rec.size)
    if (!due) return
    rec.lastNotifyAt = nowMs
    rec.lastNotifiedTransferred = rec.transferred
    notify(rec)
  }

  function startXfer(rec, sftp) {
    if (rec.settled) return
    const step = (total) => {
      try { onProgress(rec, total) } catch { /* progress can never break the transfer */ }
    }
    const onDone = (err) => {
      try {
        if (rec.settled) return
        if (err) {
          const failure = normalizeFailure(err)
          failRecord(rec, failure.code, failure.message)
        } else {
          succeedRecord(rec)
        }
      } catch (thrown) {
        if (!rec.settled) {
          const failure = normalizeFailure(thrown)
          failRecord(rec, failure.code, failure.message)
        }
      }
    }
    try {
      if (rec.direction === 'upload') sftp.fastPut(rec.localPath, rec.remotePath, { step }, onDone)
      else sftp.fastGet(rec.remotePath, rec.localPath, { step }, onDone)
    } catch (err) {
      if (!rec.settled) {
        const failure = normalizeFailure(err)
        failRecord(rec, failure.code, failure.message)
      }
    }
  }

  function handleSftp(rec, err, sftp) {
    if (rec.settled) { if (sftp) closeSftp(sftp, true); return }
    if (err || !sftp) {
      // Do not call getSessionClient again: a task acquires its client exactly once when it starts.
      if (err) {
        const failure = normalizeFailure(err, 'SFTP_ERROR')
        failRecord(rec, failure.code, failure.message)
      } else {
        failRecord(rec, 'SFTP_ERROR', 'Unable to open SFTP channel')
      }
      return
    }
    rec.sftp = sftp
    if (typeof sftp.on === 'function') {
      // A per-task SFTP channel: closing or erroring while we still own it means the transfer failed.
      sftp.on('error', (cause) => {
        try {
          if (rec.settled || rec.sftp !== sftp) return
          const failure = normalizeFailure(cause, 'SFTP_ERROR')
          failRecord(rec, failure.code, failure.message)
        } catch { /* never throw from an event handler */ }
      })
      sftp.on('close', () => {
        try {
          if (rec.settled || rec.sftp !== sftp) return
          failRecord(rec, 'SFTP_CLOSED', 'SFTP channel closed before the transfer completed')
        } catch { /* never throw from an event handler */ }
      })
    }
    if (rec.direction === 'download' && typeof sftp.stat === 'function') {
      // stat is only a size hint: any failure still proceeds to fastGet.
      let replied = false
      const onStat = (statErr, attrs) => {
        try {
          if (replied) return
          replied = true
          if (rec.settled) return
          if (!statErr && attrs && Number.isFinite(attrs.size) && attrs.size >= 0) {
            rec.size = attrs.size
            notify(rec)
            if (rec.settled) return
          }
          startXfer(rec, sftp)
        } catch (thrown) {
          if (!rec.settled) {
            const failure = normalizeFailure(thrown)
            failRecord(rec, failure.code, failure.message)
          }
        }
      }
      try { sftp.stat(rec.remotePath, onStat) } catch { onStat(new Error('stat failed')) }
    } else {
      startXfer(rec, sftp)
    }
  }

  function startTask(rec) {
    rec.state = 'running'
    rec.startedAt = nowIso()
    rec.finishedAt = undefined
    rec.error = undefined
    rec.transferred = 0
    rec.lastNotifyAt = 0
    rec.lastNotifiedTransferred = 0
    rec.settled = false
    rec.sftp = null
    notify(rec)
    if (rec.settled || rec.state !== 'running') return

    let client = null
    try { client = connections.getSessionClient(rec.sessionId) } catch (cause) {
      client = null
      log('warn', 'getSessionClient threw', { sessionId: rec.sessionId, error: cause?.message || String(cause) })
    }
    if (!isClientAlive(client)) {
      failRecord(rec, 'NOT_CONNECTED', 'Session is not connected')
      return
    }
    const onSftp = (err, sftp) => {
      try { handleSftp(rec, err, sftp) } catch (thrown) {
        if (!rec.settled) {
          const failure = normalizeFailure(thrown)
          failRecord(rec, failure.code, failure.message)
        }
      }
    }
    try {
      client.sftp(onSftp)
    } catch (err) {
      if (!rec.settled) {
        const failure = normalizeFailure(err, 'SFTP_ERROR')
        failRecord(rec, failure.code, failure.message)
      }
    }
  }

  function makeRecord(fields) {
    return {
      id: fields.id,
      sessionId: fields.sessionId,
      direction: fields.direction,
      name: fields.name,
      remotePath: fields.remotePath,
      size: fields.size,
      transferred: 0,
      state: 'queued',
      createdAt: nowIso(),
      startedAt: undefined,
      finishedAt: undefined,
      error: undefined,
      localPath: fields.localPath,
      _seq: ++seqCounter,
      _order: ++orderCounter,
      settled: false,
      sftp: null,
      lastNotifyAt: 0,
      lastNotifiedTransferred: 0,
    }
  }

  function enqueueUpload(args) {
    if (disposed) throw transferError(503, 'SERVICE_DISPOSED', 'Transfer service has been disposed')
    if (!isArgsObject(args)) throw transferError(400, 'INVALID_TRANSFER', 'enqueueUpload expects an object argument')
    const { sessionId, name, data, remoteDir = '.' } = args
    validateSessionId(sessionId)
    validateName(name)
    validateRemoteDir(remoteDir)
    if (!(data instanceof Uint8Array)) throw transferError(400, 'INVALID_DATA', 'data must be a Buffer or Uint8Array')
    const remotePath = remoteDir === '.' ? name : `${remoteDir.replace(/\/+$/, '')}/${name}`
    const id = randomUUID()
    const localPath = path.join(rootDir, `upload-${id}.part`)
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    try {
      fs.writeFileSync(localPath, bytes, { mode: 0o600, flag: 'wx' })
      try { fs.chmodSync(localPath, 0o600) } catch { /* best effort */ }
    } catch (err) {
      removeFileQuietly(localPath)
      throw transferError(500, 'TEMP_FILE_WRITE_FAILED', `Unable to stage upload data: ${err?.message || err}`)
    }
    const rec = makeRecord({ id, sessionId, direction: 'upload', name, remotePath, size: bytes.byteLength, localPath })
    records.push(rec)
    notify(rec)
    pump()
    return snapshot(rec)
  }

  function enqueueDownload(args) {
    if (disposed) throw transferError(503, 'SERVICE_DISPOSED', 'Transfer service has been disposed')
    if (!isArgsObject(args)) throw transferError(400, 'INVALID_TRANSFER', 'enqueueDownload expects an object argument')
    const { sessionId, remotePath, name } = args
    validateSessionId(sessionId)
    validateRemotePath(remotePath)
    let finalName
    if (name === undefined || name === null) {
      finalName = deriveDownloadName(remotePath)
    } else {
      validateName(name)
      finalName = name
    }
    const id = randomUUID()
    const localPath = path.join(rootDir, `download-${id}.part`)
    const rec = makeRecord({ id, sessionId, direction: 'download', name: finalName, remotePath, size: 0, localPath })
    records.push(rec)
    notify(rec)
    pump()
    return snapshot(rec)
  }

  function downloadPath(transferId) {
    const rec = findRecord(transferId)
    if (!rec || rec.direction !== 'download') throw transferError(404, 'TRANSFER_NOT_FOUND', 'Download transfer not found')
    if (rec.state !== 'done') throw transferError(409, 'TRANSFER_NOT_READY', `Transfer is not ready (state: ${rec.state})`)
    return { path: rec.localPath, name: rec.name, size: rec.size }
  }

  function list() {
    return records.slice().sort((a, b) => {
      if (a.createdAt < b.createdAt) return -1
      if (a.createdAt > b.createdAt) return 1
      return a._order - b._order
    }).map(snapshot)
  }

  function get(transferId) {
    const rec = findRecord(transferId)
    return rec ? snapshot(rec) : null
  }

  function setConcurrency(n) {
    if (!Number.isInteger(n) || n < MIN_CONCURRENCY || n > MAX_CONCURRENCY) {
      throw transferError(400, 'INVALID_CONCURRENCY', `concurrency must be an integer between ${MIN_CONCURRENCY} and ${MAX_CONCURRENCY}`)
    }
    concurrency = n
    pump()
    return concurrency
  }

  function cancel(transferId) {
    const rec = findRecord(transferId)
    if (!rec) return { cancelled: false }
    const cancelled = cancelRecord(rec)
    if (cancelled) pump()
    return { cancelled }
  }

  function cancelSession(sessionId, reason = 'session-cancelled') {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { cancelled: 0 }
    const targets = records.filter(rec => rec.sessionId === sessionId && (rec.state === 'queued' || rec.state === 'running') && !rec.settled)
    let cancelled = 0
    for (const rec of targets) {
      if (cancelRecord(rec)) cancelled += 1
    }
    if (cancelled > 0) {
      log('info', 'session transfers cancelled', { sessionId, reason, cancelled })
      pump()
    }
    return { cancelled }
  }

  /** Re-queue a failed/cancelled transfer. Staged upload bytes are kept until dispose(); downloads restart from scratch. */
  function retry(transferId) {
    if (disposed) throw transferError(503, 'SERVICE_DISPOSED', 'Transfer service has been disposed')
    const rec = findRecord(transferId)
    if (!rec) throw transferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found')
    if (rec.state !== 'failed' && rec.state !== 'cancelled') {
      throw transferError(409, 'TRANSFER_NOT_RETRYABLE', `Transfer in state "${rec.state}" cannot be retried`)
    }
    if (rec.direction === 'upload' && !fs.existsSync(rec.localPath)) {
      throw transferError(409, 'TRANSFER_SOURCE_MISSING', 'The staged upload data is no longer available')
    }
    if (rec.direction === 'download') removeFileQuietly(rec.localPath)
    rec.settled = false
    rec.state = 'queued'
    rec.transferred = 0
    rec.startedAt = undefined
    rec.finishedAt = undefined
    rec.error = undefined
    rec.sftp = null
    rec.lastNotifyAt = 0
    rec.lastNotifiedTransferred = 0
    if (rec.direction === 'download') rec.size = 0
    rec._seq = ++seqCounter
    notify(rec)
    pump()
    return snapshot(rec)
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function dispose() {
    if (disposePromise) return disposePromise
    disposed = true
    for (const rec of records) {
      if (rec.state === 'queued' || rec.state === 'running') cancelRecord(rec)
    }
    listeners.clear()
    disposePromise = (async () => {
      try {
        await fsp.rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      } catch (err) {
        log('warn', 'failed to remove transfer temp directory', { error: err?.message || String(err) })
      }
    })()
    return disposePromise
  }

  return {
    enqueueUpload,
    enqueueDownload,
    downloadPath,
    list,
    get,
    setConcurrency,
    getConcurrency: () => concurrency,
    cancel,
    cancelSession,
    retry,
    subscribe,
    dispose,
  }
}
