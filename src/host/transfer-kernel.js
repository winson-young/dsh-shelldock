/** Streaming, chunked SFTP transfer primitives. Uploads and downloads never use fastPut/fastGet. */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { TRANSFER_CHUNK_BYTES, createTransferWindow, runBounded, transferChunks } from './transfer-window.js'

export { TRANSFER_CHUNK_BYTES }
export const TRANSFER_POLICIES = Object.freeze(['overwrite', 'skip'])
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

export function kernelError(code, message, details) {
  const error = new Error(message)
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

export function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      sftp[method](...args, (error, value) => error ? reject(error) : resolve(value))
    } catch (error) { reject(error) }
  })
}

export function isMissingSftpError(error) {
  const code = error?.code
  return code === 2 || code === 'ENOENT' || code === 'NO_SUCH_FILE' || code === 'SFTP_NO_SUCH_FILE' || /no such file|does not exist|not found/i.test(String(error?.message || ''))
}

export function kindFromAttrs(attrs) {
  if (!attrs || typeof attrs !== 'object') return 'other'
  if (typeof attrs.isDirectory === 'function') {
    try {
      if (attrs.isDirectory()) return 'directory'
      if (typeof attrs.isFile === 'function' && attrs.isFile()) return 'file'
      if (typeof attrs.isSymbolicLink === 'function' && attrs.isSymbolicLink()) return 'symlink'
    } catch { /* fall back to mode bits */ }
  }
  const kind = (typeof attrs.mode === 'number' ? attrs.mode : 0) & 0o170000
  if (kind === 0o040000) return 'directory'
  if (kind === 0o120000) return 'symlink'
  if (kind === 0o100000 || kind === 0) return 'file'
  return 'other'
}

// General transfers tolerate missing type bits. Editing needs affirmative evidence.
export function strictKindFromAttrs(attrs) {
  const kind = kindFromAttrs(attrs)
  if (kind !== 'file') return kind
  const type = attrs.mode & 0o170000
  if (type) return type === 0o100000 ? 'file' : 'other'
  try { return attrs.isFile?.() === true ? 'file' : 'other' } catch { return 'other' }
}

export function kindLabel(kind) {
  return kind === 'directory' ? '文件夹' : kind === 'file' ? '文件' : kind === 'symlink' ? '符号链接' : '特殊项'
}

export function normalizeRelativePath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) throw kernelError('INVALID_MANIFEST_PATH', '传输项目路径必须是非空文本')
  if (raw.includes('\\') || raw.startsWith('/') || raw.endsWith('/') || raw.includes('//') || CONTROL_CHARS.test(raw)) throw kernelError('INVALID_MANIFEST_PATH', '传输项目路径必须是安全的相对 POSIX 路径：' + raw)
  const parts = raw.split('/')
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw kernelError('INVALID_MANIFEST_PATH', '传输项目路径不能包含 .、.. 或空路径段：' + raw)
    if (Buffer.byteLength(part, 'utf8') > 255) throw kernelError('INVALID_MANIFEST_PATH', '传输项目的单个名称超过 255 字节：' + raw)
  }
  return parts.join('/')
}

function parentRelative(value) {
  const index = value.lastIndexOf('/')
  return index < 0 ? '' : value.slice(0, index)
}

/** Normalize a browser/remote manifest, infer missing parent directories, reject file/dir contradictions. */
export function normalizeManifest(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw kernelError('INVALID_MANIFEST', '传输清单至少需要一个文件或空文件夹')
  if (raw.length > 20000) throw kernelError('INVALID_MANIFEST', '单次传输清单超过 20000 项上限')
  const map = new Map()
  for (const candidate of raw) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw kernelError('INVALID_MANIFEST', '传输清单项目格式无效')
    const rel = normalizeRelativePath(candidate.path)
    const kind = candidate.kind === 'directory' ? 'directory' : candidate.kind === 'file' ? 'file' : null
    if (!kind) throw kernelError('INVALID_MANIFEST', '传输项目类型只能是 file 或 directory：' + rel)
    const size = kind === 'file' ? candidate.size : 0
    if (kind === 'file' && (!Number.isSafeInteger(size) || size < 0)) throw kernelError('INVALID_MANIFEST', '文件大小必须是非负安全整数：' + rel)
    if (map.has(rel)) throw kernelError('INVALID_MANIFEST', '传输清单包含重复路径：' + rel)
    map.set(rel, { path: rel, kind, size })
  }
  for (const original of [...map.keys()]) {
    let parent = parentRelative(original)
    while (parent) {
      const existing = map.get(parent)
      if (existing && existing.kind !== 'directory') throw kernelError('INVALID_MANIFEST', '传输清单把文件当作父目录：' + parent)
      if (!existing) map.set(parent, { path: parent, kind: 'directory', size: 0 })
      parent = parentRelative(parent)
    }
  }
  return [...map.values()].sort((a, b) => {
    const depth = a.path.split('/').length - b.path.split('/').length
    if (depth !== 0) return depth
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
}

export function manifestRoots(manifest) {
  return manifest.filter(item => !item.path.includes('/'))
}

export function manifestSubtree(manifest, rootPath) {
  const prefix = rootPath + '/'
  return manifest.filter(item => item.path === rootPath || item.path.startsWith(prefix))
}

export function manifestBytes(manifest) {
  return manifest.reduce((sum, item) => sum + (item.kind === 'file' ? item.size : 0), 0)
}

export function remoteJoin(base, rel) {
  if (!rel) return base
  if (base === '.' || base === '') return rel
  if (base === '/') return '/' + rel
  return base.replace(/\/+$/, '') + '/' + rel
}

export function localJoin(root, rel) {
  const resolvedRoot = path.resolve(root)
  const full = path.resolve(resolvedRoot, ...rel.split('/'))
  if (full !== resolvedRoot && !full.startsWith(resolvedRoot + path.sep)) throw kernelError('INVALID_MANIFEST_PATH', '本机目标路径越出所选目录：' + rel)
  return full
}

export async function remoteKindOrNull(sftp, target) {
  try { return kindFromAttrs(await sftpCall(sftp, 'lstat', target)) }
  catch (error) {
    if (isMissingSftpError(error)) return null
    // Some servers report SFTP_FAILURE when an ancestor is a regular file.
    const code = error?.code
    if (code === 4 || code === 'ENOTDIR' || /not a directory|no such/i.test(String(error?.message || ''))) return null
    throw error
  }
}

export async function collectRemoteConflicts(sftp, remoteDir, manifest, window, hooks) {
  const map = new Map()
  await runBounded(manifest.length, () => Math.min(4, window?.width || 1), async (index, check) => {
    await hooks?.checkpoint()
    check()
    const item = manifest[index]
    const kind = await remoteKindOrNull(sftp, remoteJoin(remoteDir, item.path))
    if (kind !== null) map.set(item.path, kind)
  })
  return map
}

export function localKindOrNull(destinationDir, rel) {
  let full
  try { full = localJoin(destinationDir, rel) } catch { return null }
  try {
    const stat = fs.lstatSync(full)
    if (stat.isSymbolicLink()) return 'symlink'
    if (stat.isDirectory()) return 'directory'
    if (stat.isFile()) return 'file'
    return 'other'
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw kernelError('LOCAL_TARGET_READ_FAILED', '无法检查本机目标「' + rel + '」：' + (error?.message || error))
  }
}

export function collectLocalConflicts(destinationDir, manifest) {
  const map = new Map()
  for (const item of manifest) {
    const kind = localKindOrNull(destinationDir, item.path)
    if (kind !== null) map.set(item.path, kind)
  }
  return map
}

/** Turn existing target kinds into stable, displayable conflict records. Never mutates either side. */
export function buildConflicts(manifest, targetKinds) {
  const conflicts = []
  for (const item of manifest) {
    if (!targetKinds.has(item.path)) continue
    const targetKind = targetKinds.get(item.path)
    const sameKind = item.kind === targetKind
    const action = sameKind ? item.kind === 'file' ? 'replace' : 'merge' : 'mismatch'
    conflicts.push({
      path: item.path, sourceKind: item.kind, targetKind,
      sourceLabel: kindLabel(item.kind), targetLabel: kindLabel(targetKind), action,
      message: action === 'replace' ? '同名文件：覆盖时替换，跳过时保留目标'
        : action === 'merge' ? '同名文件夹：覆盖与跳过都会合并，目标独有内容保留'
        : '类型不匹配：本次该项将失败，绝不替换目标',
    })
  }
  return conflicts
}

export function validatePolicy(policy, optional = true) {
  if ((policy === undefined || policy === null) && optional) return undefined
  if (!TRANSFER_POLICIES.includes(policy)) throw kernelError('INVALID_CONFLICT_POLICY', '冲突处理方式只能是 overwrite 或 skip')
  return policy
}

export function conflictRequiredError(direction, conflicts) {
  const error = kernelError('CONFLICT_CONFIRMATION_REQUIRED', '目标出现同名项目，需要先确认覆盖或跳过；尚未写入任何目标内容。')
  error.details = { direction, conflicts }
  return error
}

function isUnderAny(value, roots) {
  for (const root of roots) if (value === root || value.startsWith(root + '/')) return true
  return false
}

function normalizeFailure(error, fallback = 'TRANSFER_FAILED') {
  const code = typeof error?.code === 'string' && error.code ? error.code : typeof error?.code === 'number' ? ({ 2: 'SFTP_NO_SUCH_FILE', 3: 'SFTP_PERMISSION_DENIED', 6: 'NOT_CONNECTED', 7: 'SFTP_CONNECTION_LOST' }[error.code] || 'SFTP_ERROR_' + error.code) : fallback
  return { code, message: typeof error?.message === 'string' && error.message ? error.message : String(error || fallback) }
}

function shortTag() { return randomUUID().replace(/-/g, '').slice(0, 12) }

function remoteParent(value) {
  const trimmed = value.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  if (index < 0) return '.'
  if (index === 0) return '/'
  return trimmed.slice(0, index)
}

function remoteChildName(target, tag, suffix) { return '.shelldock-' + tag + '.' + suffix }

async function unlinkQuietly(sftp, target) {
  try { await sftpCall(sftp, 'unlink', target) } catch { /* best-effort cleanup */ }
}

async function closeHandleQuietly(sftp, handle) {
  if (handle === undefined || handle === null) return
  try { await sftpCall(sftp, 'close', handle) } catch { /* the original error is more useful */ }
}

async function writeAllChunks(sftp, handle, buffer, length, position, request = send => send()) {
  let written = 0
  while (written < length) {
    // ssh2 reports offset + length on success. A zero-based view also works
    // with implementations that report just the number of confirmed bytes.
    const view = buffer.subarray(written, length)
    const count = await request(() => sftpCall(sftp, 'write', handle, view, 0, view.length, position + written))
    if (!Number.isInteger(count) || count <= 0 || count > view.length) throw new Error('SFTP WRITE returned no confirmed bytes')
    written += count
  }
}

async function uploadOneFile({ sftp, localPath, size, target, overwrite, tag, hooks, window }) {
  const stat = await fsp.stat(localPath)
  if (!stat.isFile()) throw kernelError('TRANSFER_SOURCE_INVALID', '上传源不是普通文件：' + localPath)
  if (stat.size !== size) throw kernelError('TRANSFER_SOURCE_CHANGED', '上传暂存文件大小已变化：' + localPath)
  const temp = remoteChildName(target, tag, 'part')
  // Every upload is written to a hidden same-directory temp file first. A cancel,
  // disconnect or short write therefore never leaves a partial item at the final
  // name. Publishing a fresh target uses standard SFTP rename (which must not
  // replace an existing target); overwrite uses a backup/rename rollback dance.
  const openingPath = remoteJoin(remoteParent(target), temp)
  const flags = 'wx'
  let handle = null
  let opened = false
  let local = null
  let complete = false
  try {
    handle = await sftpCall(sftp, 'open', openingPath, flags, { mode: 0o644 })
    opened = true
    local = await fsp.open(localPath, 'r')
    const result = await transferChunks(stat.size, window, hooks, async (buffer, length, position, request, checkpoint) => {
      let offset = 0
      while (offset < length) {
        if (offset) await checkpoint()
        const { bytesRead } = await local.read(buffer, offset, length - offset, position + offset)
        if (!bytesRead) throw kernelError('TRANSFER_SOURCE_CHANGED', '上传暂存文件提前结束：' + localPath)
        offset += bytesRead
      }
      await writeAllChunks(sftp, handle, buffer, length, position, request)
    })
    // A cooperative cancel may arrive while the final in-flight WRITE is still
    // completing. Check again before closing and publishing: the write only
    // touched the hidden temp, so it can be removed without publishing a target.
    await hooks.checkpoint()
    const closing = handle
    handle = null
    await sftpCall(sftp, 'close', closing)
    await local.close(); local = null
    await hooks.checkpoint()
    if (overwrite) {
      const backup = remoteJoin(remoteParent(target), temp + '.bak')
      await sftpCall(sftp, 'rename', target, backup)
      try {
        // The original is safely at the backup name. Do not replace the final
        // target if cancellation arrived during that first rename.
        await hooks.checkpoint()
        await sftpCall(sftp, 'rename', openingPath, target)
      }
      catch (error) {
        try { await sftpCall(sftp, 'rename', backup, target) } catch { /* reported below if rollback fails */ }
        throw error
      }
      await unlinkQuietly(sftp, backup)
    } else {
      // Standard SFTP RENAME refuses to replace a target that appeared during the
      // upload. The original target (if any) is never overwritten in this branch.
      await sftpCall(sftp, 'rename', openingPath, target)
    }
    complete = true
    return result
  } catch (error) {
    if (handle !== null) await closeHandleQuietly(sftp, handle)
    if (opened && !complete) await unlinkQuietly(sftp, openingPath)
    throw error
  } finally {
    if (local) { try { await local.close() } catch { /* ignore */ } }
  }
}

/**
 * Publish an in-memory snapshot of text onto one existing remote file.
 *
 * Unlike the general manifest uploader, this transaction is used by the external
 * editor where the uploaded bytes are already validated and frozen. It preserves
 * the target's permission bits and ownership on the replacement, reports every
 * failed cleanup/rollback instead of swallowing it, and attaches a transaction
 * receipt to both successful and failed results so the caller can reconcile an
 * interrupted publish after reconnecting.
 */
/** Hash one already-opened remote file with a caller-supplied byte cap; null means non-file, grew beyond the cap, or an unavailable size. */
export async function hashRemoteFile(sftp, where, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return null
  let handle = null
  try {
    handle = await sftpCall(sftp, 'open', where, 'r')
    const stat = await sftpCall(sftp, 'fstat', handle)
    const size = Number(stat?.size)
    if (kindFromAttrs(stat) !== 'file' || !Number.isFinite(size) || size > maxBytes) return null
    const hash = createHash('sha256')
    let position = 0
    while (position <= maxBytes) {
      const want = Math.min(TRANSFER_CHUNK_BYTES, maxBytes + 1 - position)
      if (want <= 0) break
      const buffer = Buffer.allocUnsafe(want)
      const reading = await sftpCall(sftp, 'read', handle, buffer, 0, want, position)
      const count = typeof reading === 'number' ? reading : Buffer.isBuffer(reading) ? reading.length : Number(reading?.bytesRead ?? 0)
      if (!Number.isInteger(count) || count < 0 || count > want) throw new RangeError('SFTP returned an invalid read length')
      if (count === 0) break
      position += count
      if (position > maxBytes) return null
      hash.update(buffer.subarray(0, count))
    }
    await sftpCall(sftp, 'close', handle)
    handle = null
    return hash.digest('hex')
  } finally {
    if (handle !== null) { try { await sftpCall(sftp, 'close', handle) } catch { /* preserve the read error */ } }
  }
}

async function checkRemoteOriginal(sftp, where, expected) {
  const checkAttrs = async () => {
    const attrs = await sftpCall(sftp, 'lstat', where)
    if (kindFromAttrs(attrs) !== 'file') throw kernelError('TRANSFER_TYPE_MISMATCH', '远端目标已不是普通文件')
    if (Number(attrs.size) !== expected.size) throw kernelError('TRANSFER_BASELINE_CHANGED', '远端文件大小已变化，取消覆盖')
  }
  try {
    await checkAttrs()
    const digest = await hashRemoteFile(sftp, where, expected.size)
    if (!digest || digest !== expected.sha256) throw kernelError('TRANSFER_BASELINE_CHANGED', '远端文件内容已变化，取消覆盖')
    // An opened handle can outlive a path swap, including a swap to a link.
    await checkAttrs()
  } catch (error) {
    if (isMissingSftpError(error)) throw kernelError('TRANSFER_TARGET_MISSING', '远端目标文件已不存在')
    throw error
  }
}

function unsupportedAtomicRename(error) {
  // ssh2 throws synchronously if the server did not advertise posix-rename.
  return [8, 'OP_UNSUPPORTED', 'SFTP_OP_UNSUPPORTED', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)
    || (error?.code == null && /^(?:Server does not support this extended request|Operation (?:not supported|unsupported)|unsupported)$/i.test(error?.message))
}

function requiredFileMetadata(attrs, expected = null) {
  if (!attrs || ![attrs.uid, attrs.gid].every(id => Number.isInteger(id) && id >= 0 && id < 0xffffffff)
    || !Number.isInteger(attrs.mode) || attrs.mode < 0 || attrs.mode > 0o177777) {
    throw kernelError('TRANSFER_METADATA_UNAVAILABLE', '远端未提供完整的权限、属主和属组，取消发布')
  }
  if (strictKindFromAttrs(attrs) !== 'file') {
    throw kernelError('TRANSFER_TYPE_MISMATCH', '远端目标或临时文件已不是普通文件')
  }
  const actual = { uid: attrs.uid, gid: attrs.gid, mode: attrs.mode & 0o7777 }
  if (expected && (actual.uid !== expected.uid || actual.gid !== expected.gid || (expected.mode !== undefined && actual.mode !== expected.mode))) {
    throw kernelError('TRANSFER_METADATA_PRESERVE_FAILED', '远端权限、属主或属组已变化或未能保留，取消发布')
  }
  return actual
}

async function setPartMetadata(sftp, part, attrs) {
  try { await sftpCall(sftp, 'setstat', part, attrs) }
  catch (cause) {
    const error = kernelError('TRANSFER_METADATA_PRESERVE_FAILED', '无法在发布前保留远端原文件的权限或属主，取消覆盖')
    Object.defineProperty(error, 'cause', { value: cause })
    throw error
  }
}

export async function replaceRemoteFile({
  sftp, bytes, target, sha256 = null, hooks = {}, allowCreate = false, expectMissing = false,
  expectedOriginal = null, preferAtomic = false, strictAtomic = false, allowNonAtomic = false,
}) {
  if (!Buffer.isBuffer(bytes)) throw kernelError('TRANSFER_SOURCE_INVALID', '回传内容必须是已读取的字节快照')
  const checkpoint = typeof hooks.checkpoint === 'function' ? hooks.checkpoint : async () => {}
  const onBytes = typeof hooks.onBytes === 'function' ? hooks.onBytes : async () => {}
  const tag = shortTag()
  const part = remoteJoin(remoteParent(target), remoteChildName(target, tag, 'part'))
  const backup = part + '.bak'
  const txn = {
    version: 1, target, part, backup, targetExisted: null,
    writtenSha256: sha256, writtenSize: bytes.length,
    partWritten: false, backupMoved: false, published: false, rolledBack: false,
    originalState: 'untouched', committed: false,
    residualPart: false, residualBackup: false, needsRecovery: false,
  }
  let handle = null
  let handled = false
  let opened = false
  const ambiguous = error => {
    const code = error?.code
    return [6, 7, 8, 'NOT_CONNECTED', 'SFTP_CONNECTION_LOST', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(code)
      || /not connected|no connection|no response from server|connection (?:lost|closed|reset)|sftp session (?:closed|termination)/i.test(String(error?.message || ''))
  }
  try {
    const candidate = strictAtomic ? createHash('sha256') : null
    if (strictAtomic && (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))) {
      throw kernelError('TRANSFER_SOURCE_INVALID', '安全回传需要候选字节的 SHA-256')
    }
    handle = await sftpCall(sftp, 'open', part, 'wx', { mode: 0o600 })
    opened = true
    let position = 0
    while (position < bytes.length) {
      await checkpoint()
      const end = Math.min(bytes.length, position + TRANSFER_CHUNK_BYTES)
      const chunk = bytes.subarray(position, end)
      candidate?.update(chunk)
      await writeAllChunks(sftp, handle, chunk, chunk.length, position)
      position = end
      await onBytes(chunk.length)
    }
    await checkpoint()
    // A failed close must not be reported as a successfully written staging file.
    await sftpCall(sftp, 'close', handle)
    handle = null
    txn.partWritten = true
    if (strictAtomic && candidate.digest('hex') !== sha256) {
      throw kernelError('TRANSFER_SOURCE_CHANGED', '回传字节与已确认候选不一致，取消发布')
    }

    // Verify the closed, private file before chown/chmod could remove read access.
    let stagedMetadata = null
    if (strictAtomic) {
      stagedMetadata = requiredFileMetadata(await sftpCall(sftp, 'lstat', part))
      if (await hashRemoteFile(sftp, part, bytes.length) !== sha256) {
        throw kernelError('TRANSFER_SOURCE_CHANGED', '远端临时文件与已确认候选不一致，取消发布')
      }
    }

    let previous = null
    try { previous = await sftpCall(sftp, 'lstat', target) }
    catch (error) {
      if (isMissingSftpError(error) && allowCreate && !expectedOriginal) previous = null
      else if (isMissingSftpError(error)) throw kernelError('TRANSFER_TARGET_MISSING', '远端目标文件已不存在')
      else throw error
    }
    txn.targetExisted = previous !== null
    let originalMetadata = null
    if (previous !== null) {
      if (expectMissing) throw kernelError('TRANSFER_BASELINE_CHANGED', '远端目标已重新出现，取消创建')
      if (kindFromAttrs(previous) !== 'file') throw kernelError('TRANSFER_TYPE_MISMATCH', '远端目标已不是普通文件')
      if (typeof previous.mode !== 'number' || !Number.isFinite(previous.mode)) throw kernelError('TRANSFER_METADATA_UNAVAILABLE', '远端未提供可保留的文件权限，取消覆盖')
      const attrs = { mode: previous.mode & 0o7777 }
      if (strictAtomic) {
        originalMetadata = requiredFileMetadata(previous)
        const staged = requiredFileMetadata(await sftpCall(sftp, 'lstat', part), stagedMetadata)
        // ssh2 encodes uid and gid as a pair. Apply ownership before mode because
        // chown may clear setuid/setgid; avoid no-op chown on unprivileged servers.
        if (previous.uid !== staged.uid || previous.gid !== staged.gid) {
          const owner = { uid: previous.uid, gid: previous.gid }
          await setPartMetadata(sftp, part, owner)
          requiredFileMetadata(await sftpCall(sftp, 'lstat', part), owner)
        }
        stagedMetadata = originalMetadata
      } else {
        let staged = null
        let stagedKnown = false
        try { staged = await sftpCall(sftp, 'lstat', part); stagedKnown = true } catch { staged = null }
        if (Number.isFinite(previous.uid) && (!stagedKnown || (Number.isFinite(staged?.uid) && previous.uid !== staged.uid))) attrs.uid = previous.uid
        if (Number.isFinite(previous.gid) && (!stagedKnown || (Number.isFinite(staged?.gid) && previous.gid !== staged.gid))) attrs.gid = previous.gid
      }
      await setPartMetadata(sftp, part, attrs)
    }

    const beforePublish = async () => {
      await checkpoint()
      if (expectedOriginal) await checkRemoteOriginal(sftp, target, expectedOriginal)
      await hooks.beforePublish?.()
      if (strictAtomic) {
        requiredFileMetadata(await sftpCall(sftp, 'lstat', part), stagedMetadata)
        if (originalMetadata) requiredFileMetadata(await sftpCall(sftp, 'lstat', target), originalMetadata)
      }
    }
    await beforePublish()
    if (previous !== null) {
      const canDegrade = strictAtomic === true && allowNonAtomic === true
      const unsupported = () => kernelError('TRANSFER_ATOMIC_UNSUPPORTED', '远端不支持 posix-rename 原子替换，未覆盖原文件')
      if ((strictAtomic || preferAtomic) && typeof sftp.ext_openssh_rename === 'function') {
        try {
          await sftpCall(sftp, 'ext_openssh_rename', part, target)
          txn.published = true; txn.committed = true; txn.originalState = 'replaced'
          return { bytes: bytes.length, chunks: Math.ceil(bytes.length / TRANSFER_CHUNK_BYTES), transaction: snapshotTransaction(txn) }
        } catch (error) {
          // Never issue a second publish if the first might have succeeded.
          if (!unsupportedAtomicRename(error)) {
            if (ambiguous(error)) { txn.originalState = 'unknown'; txn.residualPart = true; txn.needsRecovery = true; handled = true }
            throw error
          }
          if (strictAtomic && !canDegrade) throw unsupported()
          await beforePublish()
        }
      } else if (strictAtomic && !canDegrade) throw unsupported()
      try { await sftpCall(sftp, 'rename', target, backup) }
      catch (error) {
        if (isMissingSftpError(error) && !txn.backupMoved) throw kernelError('TRANSFER_TARGET_MISSING', '远端目标文件已不存在')
        if (ambiguous(error)) {
          // The server may have performed the rename before the transport died.
          // Keep both hidden files tracked; reconcile by inspecting them on reconnect.
          txn.backupMoved = true; txn.originalState = 'unknown'; txn.residualBackup = true; txn.residualPart = true; txn.needsRecovery = true; handled = true
        }
        throw error
      }
      txn.backupMoved = true
      txn.originalState = 'unknown'
    }

    try {
      if (previous !== null) await checkpoint()
      // The live baseline read and the publish are separate SFTP operations. Once
      // the old target is moved aside, verify those exact backup bytes in bounded
      // chunks before replacing it. A writer racing that window is restored, not lost.
      if (previous !== null && expectedOriginal) await checkRemoteOriginal(sftp, backup, expectedOriginal)
      if (originalMetadata) {
        requiredFileMetadata(await sftpCall(sftp, 'lstat', backup), originalMetadata)
        requiredFileMetadata(await sftpCall(sftp, 'lstat', part), stagedMetadata)
      }
      // Standard SFTP rename must refuse a concurrent creation at the final name.
      await sftpCall(sftp, 'rename', part, target)
      txn.published = true; txn.committed = true; txn.originalState = previous === null ? 'created' : 'replaced'
    } catch (publishError) {
      if (previous === null) {
        // A missing target was explicitly recreated with no backup. On an
        // ambiguous rename keep the part name for reconciliation; otherwise
        // the outer catch removes it and leaves the target absent.
        if (ambiguous(publishError)) { txn.originalState = 'unknown'; txn.residualPart = true; txn.needsRecovery = true; handled = true }
        else if (expectMissing && [4, 11, 'EEXIST', 'FILE_ALREADY_EXISTS'].includes(publishError?.code)) {
          // SFTP v3 can return generic FAILURE rather than FILE_ALREADY_EXISTS.
          const appeared = await sftpCall(sftp, 'lstat', target).catch(() => null)
          if (appeared) throw kernelError('TRANSFER_BASELINE_CHANGED', '远端目标已重新出现，取消创建')
        }
        throw publishError
      }
      let restored = false
      try {
        await sftpCall(sftp, 'rename', backup, target)
        restored = true; txn.rolledBack = true; txn.backupMoved = false; txn.originalState = 'restored'
      } catch (rollbackError) {
        publishError.rollbackFailure = normalizeFailure(rollbackError)
        txn.originalState = 'unknown'; txn.residualBackup = true; txn.residualPart = true; txn.needsRecovery = true
      }
      if (restored) {
        try { await sftpCall(sftp, 'unlink', part); txn.residualPart = false }
        catch (cleanupError) { publishError.partCleanupFailure = normalizeFailure(cleanupError); txn.residualPart = true; txn.needsRecovery = true }
      }
      handled = true
      publishError.transaction = snapshotTransaction(txn)
      throw publishError
    }

    // The new file is already published. Failure to remove the old backup does
    // not undo the save, but it is recorded and retried rather than hidden.
    if (previous !== null) {
      try { await sftpCall(sftp, 'unlink', backup); txn.residualBackup = false }
      catch (cleanupError) { txn.residualBackup = true; txn.needsRecovery = true; txn.cleanupFailure = normalizeFailure(cleanupError) }
    }
    return {
      bytes: bytes.length, chunks: Math.ceil(bytes.length / TRANSFER_CHUNK_BYTES), transaction: snapshotTransaction(txn),
      ...(strictAtomic && previous !== null ? { nonAtomic: true } : {}),
    }
  } catch (error) {
    if (handle !== null) {
      try { await sftpCall(sftp, 'close', handle) }
      catch (closeError) { txn.closeFailure = normalizeFailure(closeError) }
    }
    // An SFTP open response can be lost after the server created our exclusive
    // staging name. With no handle and no writes yet, keep that exact name in a
    // recovery receipt; reconciliation removes it if present. The original is untouched.
    if (handle === null && !opened && ambiguous(error) && !txn.committed && !txn.published) {
      txn.residualPart = true; txn.needsRecovery = true
    }
    if (!handled && !txn.committed && !txn.published && txn.originalState !== 'unknown') {
      if (opened) {
        try { await sftpCall(sftp, 'unlink', part); txn.residualPart = false }
        catch (cleanupError) { txn.residualPart = true; txn.needsRecovery = true; txn.cleanupFailure = normalizeFailure(cleanupError) }
      }
    }
    if (error && typeof error === 'object' && !error.transaction) error.transaction = snapshotTransaction(txn)
    throw error
  }
}

function snapshotTransaction(txn) {
  const { target, part, backup, targetExisted, writtenSha256, writtenSize, partWritten, backupMoved, published, rolledBack, originalState, committed, residualPart, residualBackup, needsRecovery, closeFailure, cleanupFailure } = txn
  return { version: 1, target, part, backup, targetExisted, writtenSha256, writtenSize, partWritten, backupMoved, published, rolledBack, originalState, committed, residualPart, residualBackup, needsRecovery, ...(closeFailure ? { closeFailure } : {}), ...(cleanupFailure ? { cleanupFailure } : {}) }
}

const STOP_FILES = Symbol('recorded stream failure')

async function transferFiles(manifest, targetKinds, window, hooks, items, transfer) {
  let acknowledged = 0
  const tracked = { ...hooks, async onBytes(count) { await hooks.onBytes(count); acknowledged += count } }
  try {
    await scheduleFiles(manifest, targetKinds, window, tracked, transfer)
  } catch (error) {
    // A file-level I/O error already has a failure receipt. Stop admission, drain
    // workers and preserve those receipts. Cancellation and conflicts still throw.
    if (error !== STOP_FILES) throw error
  }
  const order = new Map(manifest.map((item, index) => [item.path, index]))
  // Live receipts follow publication; the final snapshot follows manifest order
  // within each phase (directories first, then files), regardless of latency.
  items.sort((a, b) => a.kind === b.kind ? order.get(a.path) - order.get(b.path) : a.kind === 'directory' ? -1 : 1)
  return acknowledged
}

// Large files own the entire request window. Only consecutive, fresh, single-
// chunk siblings may overlap; known conflicts and potential aliases serialize.
async function scheduleFiles(manifest, targetKinds, window, hooks, transfer) {
  const files = manifest.filter(item => item.kind === 'file')
  for (let start = 0; start < files.length;) {
    const parent = parentRelative(files[start].path)
    const names = new Set()
    let end = start
    while (end < files.length) {
      const item = files[end]
      if (item.size > TRANSFER_CHUNK_BYTES || targetKinds.has(item.path) || parentRelative(item.path) !== parent) break
      const key = item.path.normalize('NFC').toLowerCase().replace(/[. ]+$/, '')
      if (names.has(key)) break
      names.add(key)
      end++
    }
    if (end <= start + 1) {
      await transfer(files[start++], hooks)
      continue
    }
    await runBounded(end - start, () => Math.min(4, window.width), async (index, check, signal) => {
      await transfer(files[start + index], {
        ...hooks,
        async checkpoint() { check(); await hooks.checkpoint(); check() },
        throttle: hooks.throttle && ((n, fileSignal) => hooks.throttle(n, AbortSignal.any([signal, fileSignal]))),
      })
    })
    start = end
  }
}

/** Upload one normalized manifest to an SFTP destination through the single chunked kernel. */
export async function uploadManifest({ sftp, manifest: rawManifest, stageRoot, remoteDir, policy: rawPolicy, hooks }) {
  const manifest = normalizeManifest(rawManifest)
  const policy = validatePolicy(rawPolicy)
  const window = createTransferWindow('upload', hooks)
  const targetKinds = await collectRemoteConflicts(sftp, remoteDir, manifest, window, hooks)
  const conflicts = buildConflicts(manifest, targetKinds)
  if (conflicts.length && !policy) throw conflictRequiredError('upload', conflicts)
  const skipPaths = new Set(policy === 'skip' ? conflicts.filter(c => c.action === 'replace').map(c => c.path) : [])
  const mismatchRoots = conflicts.filter(c => c.action === 'mismatch').map(c => c.path)
  const excluded = rel => skipPaths.has(rel) || isUnderAny(rel, mismatchRoots)
  const planned = manifest.filter(item => item.kind === 'file' && !excluded(item.path))
  const totalBytes = planned.reduce((sum, item) => sum + item.size, 0)
  const skippedPaths = [...skipPaths]
  if (hooks.onPlan) hooks.onPlan({ totalBytes, skippedPaths: skippedPaths.slice(), conflictCount: conflicts.length, plannedFiles: planned.length })
  const failedItems = []
  const items = []
  const recordItem = item => { items.push(item); hooks.onItem?.(item) }
  for (const root of mismatchRoots) failedItems.push({ path: root, code: 'TRANSFER_TYPE_MISMATCH', message: '源' + kindLabel(manifest.find(e => e.path === root).kind) + '与目标' + kindLabel(targetKinds.get(root)) + '类型不匹配，未替换目标「' + root + '」' })
  for (const item of manifest) {
    if (item.kind !== 'directory') continue
    if (excluded(item.path)) { if (!skipPaths.has(item.path)) recordItem({ path: item.path, kind: 'directory', status: 'failed' }); continue }
    await hooks.checkpoint()
    const target = remoteJoin(remoteDir, item.path)
    try {
      let kind = await remoteKindOrNull(sftp, target)
      let createdNew = false
      if (kind === null) {
        try { await sftpCall(sftp, 'mkdir', target, { mode: 0o755 }); createdNew = true }
        catch (error) { kind = await remoteKindOrNull(sftp, target); if (kind !== 'directory') throw error }
      } else if (kind !== 'directory') {
        mismatchRoots.push(item.path)
        failedItems.push({ path: item.path, code: 'TRANSFER_TYPE_MISMATCH', message: '需要创建文件夹「' + item.path + '」，但目标同名项是' + kindLabel(kind) + '；未替换目标' })
        recordItem({ path: item.path, kind: 'directory', status: 'failed' })
        continue
      }
      recordItem({ path: item.path, kind: 'directory', status: createdNew ? 'created' : 'merged' })
    } catch (error) {
      mismatchRoots.push(item.path)
      const failure = normalizeFailure(error)
      failedItems.push({ path: item.path, code: failure.code, message: failure.message })
      recordItem({ path: item.path, kind: 'directory', status: 'failed' })
    }
  }
  const transferred = await transferFiles(manifest, targetKinds, window, hooks, items, async (item, hooks) => {
    if (skipPaths.has(item.path)) return recordItem({ path: item.path, kind: 'file', status: 'skipped' })
    if (isUnderAny(item.path, mismatchRoots)) return recordItem({ path: item.path, kind: 'file', status: 'failed' })
    await hooks.checkpoint()
    const target = remoteJoin(remoteDir, item.path)
    try {
      let overwrite = false
      let targetKind = await remoteKindOrNull(sftp, target)
      if (targetKind !== null) {
        if (targetKind !== 'file') {
          failedItems.push({ path: item.path, code: 'TRANSFER_TYPE_MISMATCH', message: '源文件「' + item.path + '」遇到目标' + kindLabel(targetKind) + '；未替换目标' })
          return recordItem({ path: item.path, kind: 'file', status: 'failed' })
        }
        if (!policy) throw conflictRequiredError('upload', buildConflicts([item], new Map([[item.path, 'file']])))
        if (policy === 'skip') {
          skippedPaths.push(item.path)
          hooks.onLateSkip?.(item.path, item.size)
          return recordItem({ path: item.path, kind: 'file', status: 'skipped' })
        }
        overwrite = true
      }
      await hooks.checkpoint()
      await uploadOneFile({ sftp, localPath: localJoin(stageRoot, item.path), size: item.size, target, overwrite, tag: shortTag(), hooks, window })
      recordItem({ path: item.path, kind: 'file', status: 'done' })
    } catch (error) {
      if (error === STOP_FILES || error?.code === 'TRANSFER_CANCELLED' || error?.code === 'CONFLICT_CONFIRMATION_REQUIRED') throw error
      const failure = normalizeFailure(error)
      failedItems.push({ path: item.path, code: failure.code, message: failure.message })
      recordItem({ path: item.path, kind: 'file', status: 'failed' })
      throw STOP_FILES
    }
  })
  return { totalBytes, transferred, skippedPaths, failedItems, items, conflicts, plannedFiles: planned.length }
}

/** Walk an ordinary remote file or directory tree for a fresh download/check. Links and special files are rejected, never followed. */
export async function walkRemoteManifest(sftp, remotePath) {
  const trimmed = remotePath.replace(/\/+$/, '')
  const rootName = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  if (!rootName || rootName === '.' || rootName === '..') throw kernelError('INVALID_REMOTE_PATH', '无法从远端路径推导下载名称：' + remotePath)
  const manifest = []
  async function visit(remote, rel) {
    const attrs = await sftpCall(sftp, 'lstat', remote)
    const kind = kindFromAttrs(attrs)
    if (kind === 'file') { manifest.push({ path: rel, kind: 'file', size: Math.max(0, Number(attrs.size) || 0) }); return }
    if (kind !== 'directory') throw kernelError('TRANSFER_UNSUPPORTED_TYPE', '普通下载不支持远端' + kindLabel(kind) + '「' + rel + '」；未写入本机目标')
    manifest.push({ path: rel, kind: 'directory', size: 0 })
    const children = await sftpCall(sftp, 'readdir', remote)
    children.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0)
    for (const child of children) {
      if (!child.filename || child.filename === '.' || child.filename === '..') continue
      if (child.filename.includes('/') || child.filename.includes('\\') || child.filename.includes('\0')) throw kernelError('TRANSFER_UNSAFE_NAME', '远端目录包含不安全的名称，已停止下载')
      await visit(remote.replace(/\/+$/, '') + '/' + child.filename, rel + '/' + child.filename)
    }
  }
  await visit(trimmed, rootName)
  return normalizeManifest(manifest)
}

async function copyIntoFreshFile(source, target) {
  // COPYFILE_EXCL may fail because a competing publisher owns the target.
  // Never unlink that path on failure; Node cleans up its own failed copy.
  await fsp.copyFile(source, target, fs.constants.COPYFILE_EXCL)
}

async function publishLocalFile({ source, target, overwrite, tag, index, hooks }) {
  const checkpoint = () => hooks?.checkpoint?.()
  if (!overwrite) { await checkpoint(); await copyIntoFreshFile(source, target); return }
  const parent = path.dirname(target)
  const publishTemp = path.join(parent, '.shelldock-' + tag + '-' + index + '.part')
  const backup = path.join(parent, '.shelldock-' + tag + '-' + index + '.bak')
  try {
    // A local full-disk/permission failure may leave a partial publish temp; clean it up on every path.
    await fsp.copyFile(source, publishTemp, fs.constants.COPYFILE_EXCL)
    await checkpoint()
    await fsp.rename(target, backup)
    try { await checkpoint(); await fsp.rename(publishTemp, target) }
    catch (error) {
      try { await fsp.rename(backup, target) } catch { /* keep original failure */ }
      try { await fsp.unlink(publishTemp) } catch { /* ignore */ }
      throw error
    }
    try { await fsp.unlink(backup) } catch { /* backup cleanup is best-effort */ }
  } catch (error) {
    // If target was never moved, publishTemp is the only partial item.
    try { await fsp.lstat(backup) } catch { try { await fsp.unlink(publishTemp) } catch { /* ignore */ } }
    throw error
  }
}

async function downloadOneFile({ sftp, remotePath, size, tempPath, hooks, window }) {
  let handle = null
  let local = null
  let complete = false
  try {
    handle = await sftpCall(sftp, 'open', remotePath, 'r')
    local = await fsp.open(tempPath, 'wx', 0o600)
    const result = await transferChunks(size, window, hooks, async (buffer, length, position, request, checkpoint) => {
      let offset = 0
      while (offset < length) {
        const view = buffer.subarray(offset, length)
        const count = await request(() => sftpCall(sftp, 'read', handle, view, 0, view.length, position + offset))
        if (!Number.isInteger(count) || count < 0 || count > view.length) throw kernelError('SFTP_READ_FAILED', 'SFTP READ 未返回有效字节数')
        if (!count) throw kernelError('TRANSFER_SIZE_MISMATCH', '远端文件提前结束，期望 ' + size + ' 字节，读取到偏移 ' + (position + offset))
        offset += count
      }
      let written = 0
      while (written < length) {
        await checkpoint()
        const { bytesWritten } = await local.write(buffer, written, length - written, position + written)
        if (!bytesWritten) throw kernelError('LOCAL_TARGET_WRITE_FAILED', '写入本机临时文件未取得进展')
        written += bytesWritten
      }
    })
    // The final remote READ/local write can be in flight when cancel arrives.
    // Never let its completed hidden copy become a visible download afterward.
    await hooks.checkpoint()
    const closing = handle
    handle = null
    await sftpCall(sftp, 'close', closing)
    await local.close(); local = null
    complete = true
    return result
  } finally {
    if (handle !== null) await closeHandleQuietly(sftp, handle)
    if (local) { try { await local.close() } catch { /* ignore */ } }
    if (local && !complete) { try { await fsp.unlink(tempPath) } catch { /* ignore */ } }
  }
}

/** Download one remote tree using the same chunked kernel and conflict policy as uploads. */
export async function downloadManifest({ sftp, manifest: rawManifest, remotePath, workRoot, destinationDir = null, policy: rawPolicy, hooks, beforePublish }) {
  const manifest = normalizeManifest(rawManifest)
  const policy = validatePolicy(rawPolicy)
  const targetKinds = destinationDir ? collectLocalConflicts(destinationDir, manifest) : new Map()
  const conflicts = buildConflicts(manifest, targetKinds)
  if (conflicts.length && !policy) throw conflictRequiredError('download', conflicts)
  const skipPaths = new Set(policy === 'skip' ? conflicts.filter(c => c.action === 'replace').map(c => c.path) : [])
  const mismatchRoots = conflicts.filter(c => c.action === 'mismatch').map(c => c.path)
  const excluded = rel => skipPaths.has(rel) || isUnderAny(rel, mismatchRoots)
  const planned = manifest.filter(item => item.kind === 'file' && !excluded(item.path))
  const totalBytes = planned.reduce((sum, item) => sum + item.size, 0)
  const skippedPaths = [...skipPaths]
  if (hooks.onPlan) hooks.onPlan({ totalBytes, skippedPaths: skippedPaths.slice(), conflictCount: conflicts.length, plannedFiles: planned.length })
  const failedItems = []
  const items = []
  const tag = shortTag()
  const window = createTransferWindow('download', hooks)
  for (const root of mismatchRoots) failedItems.push({ path: root, code: 'TRANSFER_TYPE_MISMATCH', message: '源' + kindLabel(manifest.find(e => e.path === root).kind) + '与目标' + kindLabel(targetKinds.get(root)) + '类型不匹配，未替换目标「' + root + '」' })
  await fsp.mkdir(workRoot, { recursive: true, mode: 0o700 })
  let localIndex = 0
  for (const item of manifest) {
    if (item.kind !== 'directory') continue
    if (excluded(item.path)) { if (!skipPaths.has(item.path)) items.push({ path: item.path, kind: 'directory', status: 'failed' }); continue }
    if (!destinationDir) { items.push({ path: item.path, kind: 'directory', status: 'created' }); continue }
    await hooks.checkpoint()
    const target = localJoin(destinationDir, item.path)
    try {
      try { await fsp.mkdir(target, { recursive: true, mode: 0o755 }) } catch (error) { if (error?.code !== 'EEXIST') throw error }
      const stat = await fsp.lstat(target)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        mismatchRoots.push(item.path)
        failedItems.push({ path: item.path, code: 'TRANSFER_TYPE_MISMATCH', message: '需要创建文件夹「' + item.path + '」，但本机同名项是' + (stat.isSymbolicLink() ? '符号链接' : '文件') + '；未替换目标' })
        items.push({ path: item.path, kind: 'directory', status: 'failed' }); continue
      }
      items.push({ path: item.path, kind: 'directory', status: 'created' })
    } catch (error) {
      mismatchRoots.push(item.path)
      const failure = normalizeFailure(error, 'LOCAL_TARGET_WRITE_FAILED')
      failedItems.push({ path: item.path, code: failure.code, message: failure.message })
      items.push({ path: item.path, kind: 'directory', status: 'failed' })
    }
  }
  const transferred = await transferFiles(manifest, targetKinds, window, hooks, items, async (item, hooks) => {
    if (skipPaths.has(item.path)) return items.push({ path: item.path, kind: 'file', status: 'skipped' })
    if (isUnderAny(item.path, mismatchRoots)) return items.push({ path: item.path, kind: 'file', status: 'failed' })
    await hooks.checkpoint()
    const remote = remoteJoin(remotePath.replace(/\/+$/, ''), item.path.split('/').slice(1).join('/'))
    const index = ++localIndex
    const workFile = path.join(workRoot, 'part-' + index)
    let staged = false
    try {
      let overwrite = false
      let target
      if (destinationDir) {
        target = localJoin(destinationDir, item.path)
        const kind = localKindOrNull(destinationDir, item.path)
        if (kind !== null) {
          if (kind !== 'file') {
            failedItems.push({ path: item.path, code: 'TRANSFER_TYPE_MISMATCH', message: '源文件「' + item.path + '」遇到本机' + kindLabel(kind) + '；未替换目标' })
            return items.push({ path: item.path, kind: 'file', status: 'failed' })
          }
          if (!policy) throw conflictRequiredError('download', buildConflicts([item], new Map([[item.path, 'file']])))
          if (policy === 'skip') {
            skippedPaths.push(item.path); hooks.onLateSkip?.(item.path, item.size)
            return items.push({ path: item.path, kind: 'file', status: 'skipped' })
          }
          overwrite = true
        }
      }
      await downloadOneFile({ sftp, remotePath: remote, size: item.size, tempPath: workFile, hooks, window })
      staged = true
      await hooks.checkpoint()
      await beforePublish?.(workFile)
      await hooks.checkpoint()
      if (destinationDir) {
        await publishLocalFile({ source: workFile, target, overwrite, tag, index, hooks })
        try { await fsp.unlink(workFile) } catch { /* ignore */ }
      }
      items.push({ path: item.path, kind: 'file', status: 'done' })
    } catch (error) {
      if (staged) { try { await fsp.unlink(workFile) } catch { /* ignore */ } }
      if (error === STOP_FILES || error?.code === 'TRANSFER_CANCELLED' || error?.code === 'CONFLICT_CONFIRMATION_REQUIRED') throw error
      const failure = normalizeFailure(error)
      failedItems.push({ path: item.path, code: failure.code, message: failure.message })
      items.push({ path: item.path, kind: 'file', status: 'failed' })
      throw STOP_FILES
    }
  })
  return { totalBytes, transferred, skippedPaths, failedItems, items, conflicts, plannedFiles: planned.length, manifest }
}
