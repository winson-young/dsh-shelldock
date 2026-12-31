/**
 * Stage 04.7 (EXT-01 / AC1–AC6) external editor service.
 *
 * Wired into the product: an explicit HTTP route set (see api-remote.js) drives this
 * service, which reuses the Stage 04.0 spike primitives in external-editor-probe.js
 * (private editable copy, argv-only detached launch, content-hash save detection,
 * truthful directory removal) and the Stage 04.4 streaming kernel in transfer-kernel.js
 * (64 KiB chunks + hidden same-directory part file published onto the original path).
 *
 * The probe module is unchanged by 04.7: its CLI, `probeInternals` and the five probe
 * tests keep their 04.0 behaviour. Everything that makes this a product feature rather
 * than a spike lives here: session identity/ownership, remote kind + size + UTF-8/NUL
 * gates, live baseline re-check before every write, conflict/failure states with
 * explicit decisions, connection-owner rebinding and cleanup reporting.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { normalizeRemotePath } from './managed-workspace.js'
import { openFreshSftp } from './directory-channel.js'
import { createHash, randomUUID } from 'node:crypto'
import { conflictDiff } from './editor-conflict.js'
import { openLocalTarget } from './local-open.js'
import { execFile } from 'node:child_process'
import { textIssue, textFormat, formatChange } from './editor-format.js'
import {
  createEditableCopy, buildEditorInvocation, launchExternalEditor, fileFingerprint, openEditorCopy,
  removeEditableDirectory, probeInternals,
} from './external-editor-probe.js'
import {
  createLocalSaveMonitor, EDITOR_DEBOUNCE_MS, EDITOR_FALLBACK_POLL_MS, EDITOR_MAX_WAIT_MS,
  EDITOR_MISSING_GRACE_MS,
} from './local-save-watcher.js'
import { replaceRemoteFile, hashRemoteFile, strictKindFromAttrs, isMissingSftpError, sftpCall, TRANSFER_CHUNK_BYTES } from './transfer-kernel.js'

export const EDITOR_MAX_BYTES = 2 * 1024 * 1024
export const EDITOR_POLL_MS = 120
export const EDITOR_SETTLE_MS = 350
export const EDITOR_TEMP_PREFIX = 'shelldock-editor-'
export const EDITOR_STATES = Object.freeze(['editing', 'uploading', 'uploaded', 'conflict', 'error', 'ended'])
export const EDITOR_ACTIONS = Object.freeze(['overwrite', 'reload', 'retry', 'end', 'cleanup', 'review', 'saveAs', 'revealBackup', 'clear', 'restoreBackup', 'fallback'])
const MAX_REMOTE_PATH = 4096
const sha256 = probeInternals.sha256
const REMOTE_CONTENT_GATES = new Set(['EDITOR_LINK_CHANGED', 'EDITOR_TARGET_DIRECTORY', 'EDITOR_TARGET_SYMLINK', 'EDITOR_TARGET_NOT_FILE', 'EDITOR_TOO_LARGE', 'EDITOR_NOT_TEXT', 'EDITOR_NOT_UTF8', 'EDITOR_INCOMPLETE_READ'])

function editorError(status, code, message, details) {
  const error = new Error(message)
  error.status = status
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

/** Map OS launch failures to safe, actionable text. Never echo spawn errors or local copy paths. */
export function externalEditorLaunchReason(error) {
  const code = error?.cause?.code || error?.code
  if (code === 'ENOENT') return '找不到该程序。请在“选项中心 → 传输 → 外部编辑器程序”点“浏览…”重新选择运行 ShellDock 的宿主机上的可执行程序（例如 .exe），或点“恢复默认”。'
  if (code === 'EACCES' || code === 'EPERM') return '没有权限执行该程序，或系统策略阻止了启动。请在“选项中心 → 传输 → 外部编辑器程序”点“浏览…”重新选择宿主机上的可执行程序，或点“恢复默认”。'
  if (code === 'ENOTDIR' || code === 'EISDIR') return '该路径不是可执行程序。请在“选项中心 → 传输 → 外部编辑器程序”点“浏览…”重新选择宿主机上的可执行程序（例如 .exe），或点“恢复默认”。'
  if (code === 'EDITOR_LAUNCH_TIMEOUT') return '等待程序启动确认超时。请在“选项中心 → 传输 → 外部编辑器程序”点“浏览…”重新选择宿主机上的可执行程序，或点“恢复默认”。'
  return '程序无法执行。请在“选项中心 → 传输 → 外部编辑器程序”点“浏览…”重新选择宿主机上的可执行程序（例如 .exe），或点“恢复默认”。'
}

/** Argument templates are an argv list, never a shell string; quotes group one argument. */
export function parseEditorArguments(template) {
  const text = typeof template === 'string' ? template : ''
  const args = []; let current = ''; let quote = null; let started = false
  for (const ch of text) {
    if (quote) { if (ch === quote) { quote = null; continue } current += ch; continue }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue }
    if (/\s/.test(ch)) { if (started) { args.push(current); current = ''; started = false } continue }
    current += ch; started = true
  }
  if (quote) throw editorError(400, 'EDITOR_ARGUMENTS_INVALID', '外部编辑器参数模板的引号未闭合，无法解析为参数列表')
  if (started) args.push(current)
  return args
}

function withSftp(client, fn) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, value) => { if (settled) return; settled = true; if (error) reject(error); else resolve(value) }
    try {
      openFreshSftp(client, (err, sftp) => {
        if (err) { finish(err); return }
        Promise.resolve().then(() => fn(sftp)).then(
          value => { try { sftp.end() } catch { /* channel close is best effort */ }; finish(null, value) },
          error => { try { sftp.end() } catch { /* channel close is best effort */ }; finish(error) },
        )
      })
    } catch (error) { finish(error) }
  })
}

function adoptBaseline(record, remote) {
  record.baseline = baselineOf(remote)
  record.baselineFormat = textFormat(remote.bytes)
}

// A durable baseline is a digest, not a stored document. After a restart, if
// both sides changed, compare against the actual bytes about to be replaced.
function formatReview(record, local, remote) {
  const baseline = record.baselineFormat
  const formatReference = baseline ? 'baseline' : 'remote'
  const before = baseline ?? (remote?.bytes && !remote.binary ? textFormat(remote.bytes) : null)
  const change = before && !local.binary ? formatChange(before, textFormat(local.bytes)) : null
  return { formatChange: change, formatReference }
}

const FORMAT_MESSAGE = '本地文本格式已变化，自动回传已暂停。请查看差异并确认是否按本地原始字节回传。'

function baselineOf(remote) {
  return { sha256: remote.sha256, size: remote.size, mtime: remote.mtime ?? null }
}

// Only a separately confirmed single-hop link can be edited. Never publish at the link name.
async function checkLink(sftp, mapping) {
  if (!mapping?.linkTarget) return
  const changed = () => editorError(409, 'EDITOR_LINK_CHANGED', '链接或解析目标已变化，未跟随新目标。请另存本地修改并重新核对链接。')
  try {
    const attrs = await sftpCall(sftp, 'lstat', mapping.remotePath)
    if (strictKindFromAttrs(attrs) !== 'symlink' || await sftpCall(sftp, 'readlink', mapping.remotePath) !== mapping.linkTarget) throw changed()
    // Reject chained links and aliases resolving elsewhere, even when the bytes match.
    if (await sftpCall(sftp, 'realpath', mapping.remotePath) !== mapping.resolvedLinkTarget) throw changed()
  } catch (error) {
    if (isMissingSftpError(error)) throw changed()
    throw error
  }
}

/** One bounded remote handle; review can summarize binary data but cannot load it into the editor. */
async function readRemoteText(client, remotePath, maxBytes, mapping = null, review = false) {
  return withSftp(client, async sftp => {
    await checkLink(sftp, mapping)
    if (mapping?.linkTarget) remotePath = mapping.resolvedLinkTarget
    let attrs
    try { attrs = await sftpCall(sftp, 'lstat', remotePath) }
    catch (error) {
      if (isMissingSftpError(error)) {
        const missing = editorError(404, 'EDITOR_REMOTE_MISSING', '远端文件不存在：' + remotePath)
        missing.remoteMissing = true
        throw missing
      }
      throw error
    }
    const kind = strictKindFromAttrs(attrs)
    if (kind === 'directory') throw editorError(400, 'EDITOR_TARGET_DIRECTORY', '文件夹不能用外部编辑器打开：' + remotePath)
    if (kind === 'symlink') throw editorError(400, 'EDITOR_TARGET_SYMLINK', '符号链接不能用外部编辑器打开（不跟随链接）：' + remotePath)
    if (kind !== 'file') throw editorError(400, 'EDITOR_TARGET_NOT_FILE', '只有远端普通文件可以用外部编辑器打开：' + remotePath)
    const declared = Number(attrs?.size)
    if (Number.isFinite(declared) && declared > maxBytes) throw editorError(413, 'EDITOR_TOO_LARGE', '远端文件 ' + declared + ' 字节，超过外部编辑上限 ' + maxBytes + ' 字节：' + remotePath)
    // Read a single opened handle in bounded chunks and fstat that same handle.
    // A path swapped or grown after lstat therefore cannot smuggle an unbounded
    // or non-regular object into memory, and the file is never loaded with readFile.
    let handle = null
    try {
      try { handle = await sftpCall(sftp, 'open', remotePath, 'r') }
      catch (error) {
        if (isMissingSftpError(error)) {
          const missing = editorError(404, 'EDITOR_REMOTE_MISSING', '远端文件不存在：' + remotePath)
          missing.remoteMissing = true
          throw missing
        }
        throw error
      }
      // SFTP v3 has no portable O_NOFOLLOW. Recheck the path after opening and
      // after reading so a symlink left at the name is rejected even though the
      // protocol may already have followed it. (A hostile swap-and-restore by the
      // server owner is outside what SFTP v3 can attest; the same-handle checks
      // still bound exactly which object was read.)
      const rejectLinkAtPath = async () => {
        let current
        try { current = await sftpCall(sftp, 'lstat', remotePath) }
        catch (error) { if (isMissingSftpError(error)) return; throw error }
        const currentKind = strictKindFromAttrs(current)
        if (currentKind === 'symlink') throw editorError(400, 'EDITOR_TARGET_SYMLINK', '符号链接不能用外部编辑器打开（不跟随链接）：' + remotePath)
        if (currentKind === 'directory') throw editorError(400, 'EDITOR_TARGET_DIRECTORY', '文件夹不能用外部编辑器打开：' + remotePath)
        if (currentKind !== 'file') throw editorError(400, 'EDITOR_TARGET_NOT_FILE', '只有远端普通文件可以用外部编辑器打开：' + remotePath)
      }
      await rejectLinkAtPath()
      const opened = await sftpCall(sftp, 'fstat', handle)
      const openedKind = strictKindFromAttrs(opened)
      if (openedKind === 'directory') throw editorError(400, 'EDITOR_TARGET_DIRECTORY', '文件夹不能用外部编辑器打开：' + remotePath)
      if (openedKind !== 'file') throw editorError(400, 'EDITOR_TARGET_NOT_FILE', '只有远端普通文件可以用外部编辑器打开：' + remotePath)
      const openedSize = Number(opened?.size)
      if (Number.isFinite(openedSize) && openedSize > maxBytes) throw editorError(413, 'EDITOR_TOO_LARGE', '远端文件 ' + openedSize + ' 字节，超过外部编辑上限 ' + maxBytes + ' 字节：' + remotePath)
      const chunks = []
      const hash = createHash('sha256')
      let total = 0
      while (total <= maxBytes) {
        const want = Math.min(TRANSFER_CHUNK_BYTES, maxBytes + 1 - total)
        const buffer = Buffer.allocUnsafe(want)
        const reading = await sftpCall(sftp, 'read', handle, buffer, 0, want, total)
        const count = typeof reading === 'number' ? reading : Buffer.isBuffer(reading) ? reading.length : Number(reading?.bytesRead ?? 0)
        if (!Number.isInteger(count) || count < 0 || count > want) throw new RangeError('SFTP returned an invalid read length')
        if (count === 0) break
        total += count
        if (total > maxBytes) throw editorError(413, 'EDITOR_TOO_LARGE', '远端文件读取到超过 ' + maxBytes + ' 字节，超过外部编辑上限，未用外部文本编辑器打开：' + remotePath)
        const chunk = buffer.subarray(0, count)
        hash.update(chunk)
        chunks.push(chunk)
      }
      if (Number.isSafeInteger(opened.size) && total !== openedSize) {
        throw editorError(409, 'EDITOR_INCOMPLETE_READ', '远端文件大小与实际读取不符，未采用不完整内容。请刷新后重试。')
      }
      await rejectLinkAtPath()
      await checkLink(sftp, mapping)
      const bytes = Buffer.concat(chunks, total)
      const issue = textIssue(bytes)
      if (issue && !review) throw editorError(415, 'EDITOR_' + issue, issue === 'NOT_TEXT' ? '远端文件包含 NUL 字节，疑似二进制，未用外部文本编辑器打开。' : '远端文件不能全文解码为 UTF-8 文本，未用外部文本编辑器打开。')
      return { bytes, size: total, sha256: hash.digest('hex'), mtime: Number.isSafeInteger(opened.mtime) ? opened.mtime : null, binary: Boolean(issue) }
    } finally {
      if (handle !== null) { try { await sftpCall(sftp, 'close', handle) } catch { /* channel cleanup still releases an unclosed handle */ } }
    }
  })
}

function remoteParentOf(remotePath) {
  const index = remotePath.lastIndexOf('/')
  if (index <= 0) return '/'
  return remotePath.slice(0, index)
}

function remoteNameOf(remotePath) {
  return remotePath.slice(remotePath.lastIndexOf('/') + 1)
}

/** Read and validate the exact bytes that will be uploaded. The returned bytes are frozen; no path is reread during publishing. */
async function readLocalTextCopy(localPath, maxBytes, review = false) {
  let copy
  try {
    copy = await openEditorCopy(localPath)
  } catch (error) {
    if (error?.code === 'EDITOR_LOCAL_COPY_INVALID') throw editorError(409, error.code, error.message)
    throw editorError(409, 'EDITOR_LOCAL_COPY_MISSING', '本地临时副本不可读或已被删除，未回传任何远端内容。')
  }
  const { handle, stat } = copy
  try {
    if (stat.size > maxBytes) throw editorError(413, 'EDITOR_LOCAL_TOO_LARGE', '本地临时副本为 ' + stat.size + ' 字节，超过外部编辑上限 ' + maxBytes + ' 字节，未回传任何远端内容。')
    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (!bytesRead) break
      total += bytesRead
    }
    if (total > maxBytes) throw editorError(413, 'EDITOR_LOCAL_TOO_LARGE', '本地临时副本超过外部编辑上限 ' + maxBytes + ' 字节，未回传任何远端内容。')
    const after = await handle.stat()
    if (after.nlink !== 1 || stat.size !== total || after.size !== total || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw editorError(409, 'EDITOR_LOCAL_COPY_CHANGED', '本地版本已变化，请重新核对后再确认。')
    }
    const bytes = Buffer.from(buffer.subarray(0, total))
    const issue = textIssue(bytes)
    if (issue && !review) throw editorError(415, 'EDITOR_LOCAL_' + issue, '本地副本不是有效的 UTF-8 文本，未回传任何远端内容。')
    return { bytes, size: bytes.length, sha256: sha256(bytes), binary: Boolean(issue) }
  } catch (error) {
    if (error?.status) throw error
    throw editorError(409, 'EDITOR_LOCAL_COPY_MISSING', '本地临时副本读取失败，未回传任何远端内容。')
  } finally { try { await handle.close() } catch { /* the validated snapshot is already in memory */ } }
}

function invokeExecutable(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(String(stdout || '')))
  })
}

/** Replace inherited Windows temp-directory ACLs with a single full-control ACE for the current user SID. */
export async function securePrivateDirectory(directory, { exec = invokeExecutable, systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows' } = {}) {
  try {
    // Never resolve whoami.exe/icacls.exe through PATH: DSH's MSYS tools put a
    // GNU whoami earlier on PATH, which rejects /user and cannot return a SID.
    const system32 = path.win32.join(systemRoot, 'System32')
    const who = await exec(path.win32.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'])
    const identity = String(who).trim().split(',').map(part => part.replace(/"/g, '').trim())
    const account = identity[0] || ''
    const sid = identity.at(-1)
    if (!account || !/^S-\d-/.test(sid || '')) throw new Error('SID unavailable')
    const icacls = path.win32.join(system32, 'icacls.exe')
    await exec(icacls, [directory, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'])
    // Exit 0 alone does not prove the effective DACL. Read it back and require
    // exactly one full-control container/object ACE, with no inherited markers.
    // icacls also prints the SACL integrity label. Ignore only its exact
    // low-integrity no-write-up form, never an arbitrary principal or grant.
    const lowLabel = /^(?:Mandatory Label\\Low Mandatory Level|强制标签\\低强制级别):(?:\(I\))?\(OI\)\(CI\)\(NW\)$/
    const readAces = async () => String(await exec(icacls, [directory]))
      .split(/\r?\n/).map(line => line.trim())
      .filter(line => line.includes(':(') && !lowLabel.test(line))
    let aces = await readAces()
    if (aces.length > 1) {
      // Server 2025 can retain explicit SYSTEM and Administrators grants.
      // Remove only those grants by SID, never deny entries or the host identity.
      const extra = ['S-1-5-18', 'S-1-5-32-544'].filter(id => id !== sid)
      await exec(icacls, [directory, '/remove:g', ...extra.map(id => '*' + id)])
      aces = await readAces()
    }
    const suffix = ':(OI)(CI)(F)'
    const principal = aces[0]?.endsWith(suffix) ? aces[0].slice(0, -suffix.length).trim() : ''
    if (aces.length !== 1 || !principal.toLowerCase().endsWith(' ' + account.toLowerCase())) throw new Error('unexpected effective DACL')
    return { secured: true }
  } catch {
    return { secured: false, error: { code: 'EDITOR_PRIVATE_COPY_FAILED', message: '无法为临时副本目录设置仅当前用户可访问的 Windows 权限' } }
  }
}

function localFailureReason(code) {
  if (code === 'EDITOR_LOCAL_COPY_MISSING') return '本地临时副本不可读或已被删除'
  if (code === 'EDITOR_LOCAL_COPY_CHANGED' || code === 'EDITOR_LOCAL_COPY_INVALID') return '本地临时副本不是可读取的普通文本文件'
  if (code === 'EDITOR_LOCAL_TOO_LARGE') return '本地临时副本超过大小上限'
  if (code === 'EDITOR_LOCAL_NOT_TEXT') return '本地副本含 NUL，疑似二进制文件'
  if (code === 'EDITOR_LOCAL_NOT_UTF8') return '本地临时副本不是有效的 UTF-8 文本'
  return '本地临时副本校验失败'
}

function failureReason(code, fallback = '传输失败') {
  if (code === 'EDITOR_AUTH_FAILED') return '身份验证失败，请检查凭据后手动重试'
  if (code === 'EDITOR_PERMISSION_DENIED') return '远端权限不足'
  if (code === 'EDITOR_DISCONNECTED') return '连接已断开'
  if (code === 'EDITOR_REMOTE_MISSING') return '远端文件已不存在'
  if (code === 'EDITOR_REMOTE_TYPE_CHANGED') return '远端目标已不是普通文件'
  if (code === 'EDITOR_ATOMIC_UNSUPPORTED') return '服务器不支持原子替换，默认已停止，可检查备份后确认非原子回传'
  if (code === 'EDITOR_METADATA_PRESERVE_FAILED') return '无法保留远端原文件的权限或属主，已取消覆盖'
  if (code === 'EDITOR_LOCAL_COPY_CHANGED' || code === 'EDITOR_LOCAL_COPY_INVALID') return localFailureReason(code)
  if (code === 'EDITOR_UPLOAD_FAILED' || code === 'EDITOR_RELOAD_FAILED') return fallback
  return fallback || '服务器未能完成操作'
}

function classifyFailure(error, fallback = 'EDITOR_UPLOAD_FAILED') {
  if (error?.code === 'TRANSFER_METADATA_PRESERVE_FAILED' && error.cause) {
    const cause = classifyFailure(error.cause)
    if (['EDITOR_DISCONNECTED', 'EDITOR_AUTH_FAILED', 'EDITOR_PERMISSION_DENIED'].includes(cause)) return cause
  }
  const raw = error?.code
  const message = String(error?.message || '')
  if (['AUTH_FAILED', 'SSH_AUTH_FAILED', 'SFTP_AUTH_FAILED', 'AUTHENTICATION_FAILED'].includes(raw) || error?.level === 'client-authentication' || /authentication (?:failed|failure)|all configured authentication methods failed/i.test(message)) return 'EDITOR_AUTH_FAILED'
  if ([3, 12, 'EACCES', 'EPERM', 'EROFS'].includes(raw) || /permission denied|read.only file system/i.test(message)) return 'EDITOR_PERMISSION_DENIED'
  if ([6, 7, 'ECONNRESET', 'ECONNABORTED', 'ENOTCONN', 'EPIPE', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH'].includes(raw) || /not connected|no connection|no response from server|connection (?:lost|closed|reset)|(?:sftp session|channel) (?:closed|termination)/i.test(message)) return 'EDITOR_DISCONNECTED'
  return mapFailureCode(raw, fallback)
}

/** Kernel/SFTP failure codes map onto the external editor's named failure vocabulary. */
function mapFailureCode(code, fallback = 'EDITOR_UPLOAD_FAILED') {
  if (code === 'SFTP_PERMISSION_DENIED') return 'EDITOR_PERMISSION_DENIED'
  if (code === 'SFTP_CONNECTION_LOST' || code === 'NOT_CONNECTED') return 'EDITOR_DISCONNECTED'
  if (code === 'TRANSFER_TYPE_MISMATCH') return 'EDITOR_REMOTE_TYPE_CHANGED'
  if (code === 'TRANSFER_SOURCE_CHANGED' || code === 'TRANSFER_SOURCE_INVALID') return 'EDITOR_LOCAL_COPY_CHANGED'
  if (code === 'TRANSFER_TARGET_MISSING') return 'EDITOR_REMOTE_MISSING'
  if (code === 'TRANSFER_ATOMIC_UNSUPPORTED') return 'EDITOR_ATOMIC_UNSUPPORTED'
  if (code === 'TRANSFER_METADATA_UNAVAILABLE' || code === 'TRANSFER_METADATA_PRESERVE_FAILED') return 'EDITOR_METADATA_PRESERVE_FAILED'
  if (typeof code === 'string' && /^(?:EDITOR_|CONFLICT_)/.test(code)) return code
  return fallback
}

export function createExternalEditorService({
  connections,
  getSettings = () => ({}),
  tempDir = os.tmpdir(),
  spawnImpl,
  platform = process.platform,
  env = process.env,
  debounceMs = null,
  maxWaitMs = EDITOR_MAX_WAIT_MS,
  missingGraceMs = EDITOR_MISSING_GRACE_MS,
  fallbackPollMs = EDITOR_FALLBACK_POLL_MS,
  maxBytes = EDITOR_MAX_BYTES,
  now = Date.now,
  logger = null,
  // Test seams. Production always uses the probe primitives and the streaming kernel.
  createCopy = createEditableCopy,
  fingerprint = fileFingerprint,
  launch = launchExternalEditor,
  watchFactory = null,
  removeDirectory = removeEditableDirectory,
  uploadCopy = replaceRemoteFile,
  reveal = openLocalTarget,
  secureDirectory = null,
  workspace = null,
  exposeLocalPaths = false,
} = {}) {
  if (!connections || typeof connections.getSessionClient !== 'function') throw new TypeError('connections is required')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > EDITOR_MAX_BYTES) throw new RangeError('Invalid external editor byte limit')
  const records = new Map() // editor session id -> shared mapping
  const opening = new Map()
  let disposed = false

  const stamp = () => new Date(now()).toISOString()
  const launchOptions = { env, platform, ...(spawnImpl ? { spawnImpl } : {}) }
  const protectDirectory = secureDirectory || (platform === 'win32' ? securePrivateDirectory : null)

  /** Never expose raw fs errors here: they commonly contain the absolute private copy path. */
  function cleanupReport(result) {
    const removed = result?.removed === true
    const code = typeof result?.error?.code === 'string' && /^[A-Z0-9_]+$/.test(result.error.code) ? result.error.code : 'CLEANUP_FAILED'
    return {
      removed,
      ...(removed ? {} : { error: { code, message: '无法删除本地临时副本，可能仍被外部编辑器占用；请关闭编辑器后重试清理。' } }),
      attemptedAt: stamp(),
    }
  }

  async function removeCopy(directory, { mappingId = null, preserve = false } = {}) {
    // A copy restored from LINK-02 may contain local work. A launch/configuration
    // failure must not delete that pre-existing copy; an explicit end still does.
    if (preserve) return { removed: false, retained: true, error: { code: 'EDITOR_MANAGED_COPY_RETAINED', message: '原有受管副本已保留供后续处理，未删除。' }, attemptedAt: stamp() }
    let report
    try { report = cleanupReport(await removeDirectory(directory)) }
    catch { report = cleanupReport({ removed: false, error: { code: 'CLEANUP_FAILED' } }) }
    if (report.removed && mappingId && typeof workspace?.releaseMapping === 'function') {
      try { await workspace.releaseMapping(mappingId) }
      catch { try { logger?.warn?.('external editor: managed copy removed; mapping release will be reconciled on next open') } catch { /* logging is best effort */ } }
    }
    return report
  }

  function ownerOf(sessionId) {
    let transferOwner = null
    try { transferOwner = typeof connections.getTransferOwner === 'function' ? connections.getTransferOwner(sessionId) : null } catch { transferOwner = null }
    if (typeof transferOwner === 'string' && transferOwner) return { transferOwner, ownerKey: transferOwner }
    return { transferOwner: null, ownerKey: 'session:' + sessionId }
  }

  /** Current connection for a record, following the 04.6 owner key across a same-tab reconnect. */
  function lookupConnection(record) {
    if (record.views) {
      if (record.preferredView && record.views.has(record.preferredView.id)) {
        const preferred = lookupConnection(record.preferredView)
        if (preferred) return preferred
      }
      for (const view of record.views.values()) {
        const current = lookupConnection(view)
        if (current) return current
      }
      return null
    }
    if (record.transferOwner && typeof connections.getTransferConnection === 'function') {
      let current = null
      try { current = connections.getTransferConnection(record.transferOwner) } catch { current = null }
      if (current?.client && !current.client.destroyed && sameHost(record, current.sessionId)) return { sessionId: current.sessionId, client: current.client }
      if (!record.hostId) return null
    }
    if (!sameHost(record, record.sessionId)) return null
    const client = typeof connections.getSessionClient === 'function' ? connections.getSessionClient(record.sessionId) : null
    return client && !client.destroyed ? { sessionId: record.sessionId, client } : null
  }

  // A tab key is a routing hint, never authority to write to a different saved host.
  function sameHost(view, sessionId) {
    return !view.hostId || connections.getSessionHostId?.(sessionId) === view.hostId
  }

  function sessionChanged({ status, sessionId, reason }) {
    // Deliberate close ends this handoff. Transport loss keeps LINK-05 reconnect active.
    if (!disposed && status === 'disconnected' && reason === 'disconnected') {
      for (const [id, record] of records) {
        if (record.views.get(id).sessionId !== sessionId || record.state === 'ended') continue
        void act({ id, action: 'end' }).catch(() => logger?.warn?.('external editor: close failed'))
      }
      return
    }
    if (disposed || status !== 'connected') return
    const hostId = connections.getSessionHostId?.(sessionId)
    if (!hostId || !connections.getSessionClient(sessionId)) return
    const owner = ownerOf(sessionId)
    for (const record of new Set(records.values())) {
      if (record.hostId !== hostId || record.state === 'ended') continue
      const views = [...record.views.values()]
      const view = findView(record, owner.ownerKey) || views.find(item => !lookupConnection(item)) || (record.autoRetry && views[0])
      if (!view) continue
      Object.assign(view, owner, { sessionId })
      record.preferredView = view
      // The connection can come back while the old SFTP request is still unwinding.
      // Wait for that receipt and debounce the file again, not the cached candidate.
      serialize(record, () => {
        if (disposed || record.state !== 'error' || !record.autoRetry || !lookupConnection(record)) return
        record.resume = true
        record.monitor.recheck()
      }).catch(() => logger?.warn?.('external editor: reconnect check failed'))
    }
  }
  const unsubscribe = workspace && connections.onSessionEvent?.(sessionChanged)

  // Keep the durable candidate independent of the short-lived debounce queue. Only
  // a confirmed hash may clear it; a newer save can arrive during any SFTP await.
  function track(record, local) {
    if (!local?.sha256 || local.tooLarge) return
    if (record.candidate?.sha256 !== local.sha256) record.generation++
    record.candidate = { sha256: local.sha256, size: local.size, generation: record.generation }
  }

  function syncState(record) {
    if (record.state === 'error') return record.autoRetry ? 'offline' : 'error'
    if (['conflict', 'ended', 'uploading'].includes(record.state)) return record.state
    if (record.pending || record.writing) return 'queued'
    if (record.candidate || record.settling) return 'saved'
    return record.state
  }

  function journal(record) {
    if (!record.mappingId || !record.candidate || !workspace.setPending) return true
    const state = record.state === 'ended' ? 'saved' : syncState(record)
    try {
      workspace.setPending({ id: record.mappingId, ...record.candidate, state, attemptSha: record.unverifiedSha ?? null, code: record.error?.code ?? record.conflict?.code ?? null })
      return true
    } catch {
      record.state = 'error'; record.autoRetry = false
      record.error = { code: 'EDITOR_PENDING_FAILED', message: '无法记录待上传状态，本地副本已保留。请检查本机存储后手动重试。', at: stamp() }
      logger?.warn?.('external editor: candidate persistence failed')
      return false
    }
  }

  async function persistManagedBaseline(record, confirmed = false, replacedSha256 = null) {
    const received = replacedSha256 ?? record.baseline.sha256
    if (record.mappingId && workspace.recordBaseline) {
      try {
        await workspace.recordBaseline({ id: record.mappingId, ...record.baseline, clearPending: confirmed, replacedSha256 })
      } catch {
        logger?.warn?.('external editor: managed workspace baseline persistence will be reconciled on next open')
        if (confirmed) noteError(record, 'EDITOR_PENDING_FAILED', '远端内容已核对，但保存本地同步记录失败。请检查本机存储后手动重试。')
        return false
      }
    }
    if (confirmed) {
      record.autoRetry = record.resume = false
      record.unverifiedSha = null
      if (record.candidate?.sha256 === received) record.candidate = null
    }
    return true
  }

  function canClear(record) {
    return Boolean(record.mappingId && record.views.size === 1 && !record.writing && !record.pendingRecovery &&
      !record.cleanup?.removed && !record.cleanup?.residual && record.localSha && !record.localMissing &&
      ![...records.values()].some(other => other !== record && other.mappingId === record.mappingId && other.state !== 'ended'))
  }

  function snapshot(record, view = record.views.values().next().value) {
    const connection = lookupConnection(view)
    const disconnected = !connection
    const retryable = record.state === 'error' || ((record.state === 'uploaded' || record.state === 'ended') && Boolean(record.pendingRecovery))
    const recovery = record.pendingRecovery ? {
      ...(record.pendingRecovery.residualPart ? { residualPart: record.pendingRecovery.part } : {}),
      ...(record.pendingRecovery.residualBackup ? { residualBackup: record.pendingRecovery.backup } : {}),
    } : null
    const out = {
      id: view.id,
      sessionId: connection ? connection.sessionId : view.sessionId,
      ownerKey: view.transferOwner,
      managed: Boolean(record.mappingId), hostId: record.hostId ?? null,
      canClear: canClear(record), previousVersion: record.previousVersion ?? null,
      canFallback: !disconnected && record.state === 'error' && record.fallback?.localSha === record.localSha && Boolean(record.fallback) && !record.pendingRecovery,
      remotePath: record.remotePath,
      linkTarget: record.linkTarget, resolvedLinkTarget: record.resolvedLinkTarget,
      remoteDir: record.remoteDir,
      filename: record.filename,
      ...(exposeLocalPaths ? { localPath: record.localPath, directory: record.directory } : {}),
      state: record.state,
      syncState: syncState(record), dirty: Boolean(record.candidate || record.settling),
      autoRetry: record.state === 'error' && record.autoRetry,
      baseline: { ...record.baseline },
      backup: record.backup ? { ...record.backup.info, ...(exposeLocalPaths ? { path: record.backup.path } : {}) } : null,
      local: { sha256: record.localSha, size: record.localSize },
      uploadedSha: record.uploadedSha || null,
      uploadedAt: record.uploadedAt || null,
      reloadedAt: record.reloadedAt || null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      endedAt: record.endedAt || null,
      conflict: record.conflict ? { ...record.conflict } : null,
      recovery,
      error: record.error ? { ...record.error, ...recovery } : null,
      cleanup: record.cleanup ? { ...record.cleanup } : null,
      lastUpload: record.lastUpload ? { ...record.lastUpload } : null,
      editor: { ...view.editor },
      disconnected,
      canRetry: retryable && !disconnected,
      retryBlockedReason: retryable && disconnected ? '所属连接已断开，请先重新连接同一已保存连接再重试。' : null,
      recoveryPending: Boolean(record.pendingRecovery),
      localMissing: Boolean(record.localMissing),
      pendingSave: Boolean(record.pending),
      generation: record.generation || 0,
      debounceMs: record.debounceMs,
    }
    return out
  }

  function serialize(record, task) {
    const next = record.chain.then(task, task)
    record.chain = next.then(() => undefined, () => undefined)
    return next
  }

  function noteConflict(record, code, message, extra = {}) {
    record.state = 'conflict'
    record.fallback = null
    record.unverifiedSha = null
    record.conflict = { code, message, ...extra, at: stamp() }
    record.error = null
    record.updatedAt = stamp()
    if (typeof extra.localSha === 'string') record.watchedSha = extra.localSha
    record.autoRetry = record.resume = false
    journal(record)
  }

  function noteError(record, code, message, cause = code) {
    // Ending an edit is irreversible, including when a later remote-cleanup retry
    // fails. Keep the ended receipt visible; never revive its watcher or save mode.
    if (record.state !== 'ended') record.state = 'error'
    if (code !== 'EDITOR_ATOMIC_UNSUPPORTED') record.fallback = null
    record.error = { code, message, at: stamp() }
    record.updatedAt = stamp()
    record.autoRetry = cause === 'EDITOR_DISCONNECTED' && record.state !== 'ended'
    record.resume = false
    if (record.state !== 'ended') journal(record)
  }

  /** Inspect the remote side of an interrupted transaction after reconnecting. Never overwrite a target whose bytes are not ours. */
  async function reconcilePending(record, connection) {
    const pending = record.pendingRecovery
    // Only a still-acknowledged uploaded save is a cleanup-only pass. Recovering
    // an error/conflict is a recovery receipt even if readback matched earlier.
    const keepSavedReceipt = (record.state === 'uploaded' || record.state === 'ended') && Boolean(record.lastUpload)
    if (!pending) return { resolved: true, committed: false }

    function noteUnresolved(view, cause = null) {
      record.pendingRecovery = view
      const unknown = view.originalState === 'unknown' || (!view.committed && view.originalState !== 'untouched' && view.originalState !== 'restored')
      noteError(record, 'EDITOR_RECOVERY_PENDING', cause === 'EDITOR_DISCONNECTED'
        ? '连接已断开，上次回传的恢复或清理尚未完成；未再次写入远端内容，请保持连接后重试。'
        : unknown
          ? '上次回传中断后，远端原内容尚未确认恢复，可能仍保存在同目录的隐藏备份中；未再次写入。请由管理员检查并恢复原文件，不要手动覆盖或删除隐藏文件。'
          : '上次回传留下的隐藏临时文件尚未清理，未再次写入；请保持连接后重试清理。', cause)
      return { resolved: false, committed: false }
    }

    let view
    try {
      view = await withSftp(connection.client, async sftp => {
        await checkLink(sftp, record)
        const next = { ...pending }
        const statOrNull = async where => {
          try { return await sftpCall(sftp, 'lstat', where) }
          catch (error) { if (isMissingSftpError(error)) return null; throw error }
        }
        const removeResidual = async (where, key) => {
          if (!next[key]) return true
          const attrs = await statOrNull(where)
          if (!attrs) { next[key] = false; return true }
          if (strictKindFromAttrs(attrs) !== 'file') return false
          try { await sftpCall(sftp, 'unlink', where); next[key] = false; return true }
          catch { return false }
        }
        const clearResiduals = async () => {
          let ok = await removeResidual(next.backup, 'residualBackup')
          const partOk = await removeResidual(next.part, 'residualPart')
          return ok && partOk
        }
        const finish = async () => {
          next.resolved = next.committed || next.originalState === 'untouched' || next.originalState === 'restored'
            ? await clearResiduals() : false
          next.needsRecovery = !next.resolved
          return next
        }
        const matches = async (where, expected, maxBytes) => {
          if (!expected || !Number.isSafeInteger(maxBytes) || maxBytes < 0) return false
          try { return await hashRemoteFile(sftp, where, maxBytes) === expected } catch { return false }
        }

        if (!record.unverifiedSha && (next.committed || next.originalState === 'replaced')) {
          const targetAttrs = await statOrNull(next.target)
          if (!targetAttrs || strictKindFromAttrs(targetAttrs) !== 'file') { next.resolved = false; next.needsRecovery = true; return next }
          return finish()
        }
        if (next.originalState === 'untouched' || next.originalState === 'restored') return finish()

        const backupAttrs = await statOrNull(next.backup)
        const targetAttrs = await statOrNull(next.target)
        if (Number.isSafeInteger(targetAttrs?.mtime)) next.mtime = targetAttrs.mtime
        // With an ambiguous publish, compare against the frozen attempt *and* the
        // latest save. A later offline edit may have superseded the lost receipt.
        if (record.mappingId && targetAttrs && strictKindFromAttrs(targetAttrs) === 'file') {
          const hash = await hashRemoteFile(sftp, next.target, maxBytes)
          if (hash && (hash === next.writtenSha256 || hash === record.candidate?.sha256)) {
            if (hash !== next.writtenSha256) next.writtenSize = record.candidate.size
            next.writtenSha256 = hash
            next.committed = next.published = true; next.originalState = 'replaced'
          } else if (hash && hash === next.expectedOriginalSha256) {
            next.originalState = 'restored'
          } else {
            // Preserve any original backup as well as the third-party target.
            return { ...next, diverged: true, remoteSha256: hash }
          }
          next.residualBackup = Boolean(backupAttrs)
          if (backupAttrs && (strictKindFromAttrs(backupAttrs) !== 'file' || !await matches(next.backup, next.expectedOriginalSha256, next.expectedOriginalSize))) return next
          return finish()
        }
        if (backupAttrs && strictKindFromAttrs(backupAttrs) === 'file') {
          if (!targetAttrs) {
            try {
              await sftpCall(sftp, 'rename', next.backup, next.target)
              next.originalState = 'restored'; next.rolledBack = true; next.backupMoved = false; next.residualBackup = false
              return finish()
            } catch { next.resolved = false; next.needsRecovery = true; return next }
          }
          if (strictKindFromAttrs(targetAttrs) !== 'file') { next.resolved = false; next.needsRecovery = true; return next }
          if (await matches(next.target, next.writtenSha256, next.writtenSize)) {
            next.committed = true; next.published = true; next.originalState = 'replaced'; next.backupMoved = false
            // The original is still on disk under the backup name: it must be removed.
            next.residualBackup = true
            return finish()
          }
          // The target is neither absent nor our exact upload, and the original is
          // still in the backup. Never destroy either version automatically.
          next.resolved = false; next.needsRecovery = true; return next
        }
        // No backup is visible. A transport error may have hidden a completed
        // rollback/publish from us, so recognise only exact byte matches.
        if (targetAttrs && strictKindFromAttrs(targetAttrs) === 'file') {
          if (!backupAttrs && await matches(next.target, next.writtenSha256, next.writtenSize)) {
            next.committed = true; next.published = true; next.originalState = 'replaced'; next.backupMoved = false; next.residualBackup = false
            return finish()
          }
          if (!backupAttrs && await matches(next.target, next.expectedOriginalSha256, next.expectedOriginalSize)) {
            next.originalState = next.rolledBack ? 'restored' : 'untouched'; next.backupMoved = false; next.residualBackup = false
            return finish()
          }
        }
        // Explicit overwrite may recreate a file that was absent when the write began.
        // If the target is still absent, a leftover part is our unpublished bytes;
        // discard it and return to the original (absent) state.
        if (!backupAttrs && !targetAttrs && next.targetExisted === false) { next.originalState = 'untouched'; return finish() }
        if (!backupAttrs && next.rolledBack) { next.originalState = 'restored'; return finish() }
        next.resolved = false; next.needsRecovery = true; return next
      })
    } catch (error) {
      const cause = classifyFailure(error)
      if (cause === 'EDITOR_AUTH_FAILED' || cause === 'EDITOR_PERMISSION_DENIED') {
        noteError(record, cause, '无法核对上次回传（' + failureReason(cause) + '），本地副本已保留。')
        return { resolved: false, committed: false }
      }
      return noteUnresolved({ ...pending }, cause)
    }

    if (view.diverged) {
      record.pendingRecovery = null
      if (record.state === 'ended') return { resolved: true, committed: false }
      noteConflict(record, 'EDITOR_REMOTE_CHANGED', '上次回传结果未确认，远端已出现其他版本。未覆盖任一侧，原有隐藏备份（如有）已保留。', { remoteSha256: view.remoteSha256, localSha: record.localSha, localSize: record.localSize })
      return { resolved: false, committed: false }
    }
    if (view.resolved) {
      record.pendingRecovery = null
      if (view.committed && record.lastUpload) record.lastUpload = { ...record.lastUpload, cleanupPending: false }
    } else {
      const result = noteUnresolved(view)
      return result
    }
    if (view.committed) {
      const wasEnded = record.state === 'ended'
      const sha = view.writtenSha256
      if (record.baseline.sha256 !== sha) record.baselineFormat = null
      record.baseline = { sha256: sha, size: view.writtenSize, mtime: view.mtime ?? (record.baseline.sha256 === sha ? record.baseline.mtime : null) }
      record.uploadedSha = sha
      record.uploadedAt = stamp()
      // A cleanup-only retry already has an acknowledged save receipt: keep its
      // mode and other facts while clearing the now-resolved cleanup flag.
      record.lastUpload = { ...(record.lastUpload || {}), at: record.uploadedAt, sha256: sha, size: view.writtenSize, mode: keepSavedReceipt ? record.lastUpload.mode : 'recovery', verified: true, cleanupPending: false, chunks: Math.ceil(view.writtenSize / TRANSFER_CHUNK_BYTES) }
      // Reconciliation may finish after the user ended editing; never revive an ended watcher.
      if (!wasEnded) {
        record.watchedSha = sha
        record.localSha = sha
        record.localSize = view.writtenSize
        record.state = 'uploaded'
      }
      record.error = null; record.conflict = null; record.updatedAt = stamp()
      if (!wasEnded && !await persistManagedBaseline(record, true)) return { resolved: false, committed: false }
    }
    return { resolved: true, committed: view.committed === true }
  }

  async function attemptUpload(record, localHint, mode) {
    record.writing = true
    try { await writeSnapshot(record, localHint, mode) }
    finally { record.writing = false }
  }

  async function writeSnapshot(record, localHint, mode) {
    const connection = lookupConnection(record)
    if (!connection) {
      record.watchedSha = localHint?.sha256 || record.watchedSha
      noteError(record, 'EDITOR_DISCONNECTED', '所属连接已断开，无法回传；本地修改已保留，请重新连接同一已保存连接。')
      return
    }

    // Resolve an interrupted earlier publish/cleanup before allowing another write.
    const recovery = await reconcilePending(record, connection)
    if (!recovery.resolved) return

    // Validate and freeze the exact local bytes. Nothing below rereads this path.
    let local
    try { local = await readLocalTextCopy(record.localPath, maxBytes) }
    catch (error) {
      const code = mapFailureCode(error?.code, 'EDITOR_LOCAL_COPY_MISSING')
      if (localHint?.epoch !== undefined && ['EDITOR_LOCAL_COPY_MISSING', 'EDITOR_LOCAL_COPY_CHANGED'].includes(code)) {
        record.monitor.recheck() // possible delete/recreate during an atomic save
        return
      }
      record.watchedSha = localHint?.sha256 || record.watchedSha
      noteError(record, code, '回传前校验本地临时副本失败（' + localFailureReason(code) + '），未写入任何远端内容，本地副本保留。')
      return
    }
    if (mode === 'fallback' && local.sha256 !== localHint.localSha) throw editorError(409, 'EDITOR_CANDIDATE_CHANGED', '本地版本已变化，请重新核对后再确认。')
    if (localHint?.epoch !== undefined && local.sha256 !== localHint.sha256) {
      // A later edit won the race with the queued save. Never send unvalidated new bytes.
      record.monitor.recheck()
      return
    }
    record.localSha = local.sha256; record.localSize = local.size; record.updatedAt = stamp()
    if (recovery.committed && mode !== 'overwrite' && local.sha256 === record.uploadedSha) return
    if (!record.pending && record.candidate?.sha256 !== local.sha256) {
      track(record, local)
      if (!journal(record)) return
    }

    // Approval never bypasses the gate. It replaces the original baseline with
    // the version the user reviewed, only for this single publish.
    let expectedOriginal = record.baseline
    let previous
    if (mode === 'overwrite' || mode === 'fallback') {
      if (local.sha256 !== localHint.localSha) stale(record, localHint.view)
      const current = await checkDecision(record, localHint.view, localHint)
      expectedOriginal = current.missing ? null : baselineOf(current)
      previous = current
    } else {
      let remote
      try { remote = await readRemoteText(connection.client, record.remotePath, maxBytes, record) }
      catch (error) {
        if (error?.remoteMissing) { noteConflict(record, 'EDITOR_REMOTE_MISSING', '远端文件已不存在，未回传；本地副本保留在临时目录。', { ...formatReview(record, local), remoteMissing: true, localSha: local.sha256, localSize: local.size }); return }
        if (REMOTE_CONTENT_GATES.has(error?.code)) {
          const message = error.code === 'EDITOR_LINK_CHANGED' ? error.message : '远端已不再是可编辑文本，自动回传已暂停。请查看差异或另存本地副本。'
          noteConflict(record, 'EDITOR_REMOTE_CHANGED', message, { ...formatReview(record, local), reasonCode: error.code, localSha: local.sha256, localSize: local.size }); return
        }
        const code = classifyFailure(error, 'EDITOR_BASELINE_CHECK_FAILED')
        record.watchedSha = local.sha256
        noteError(record, code, '回传前无法读取远端当前内容（' + failureReason(code, '读取失败') + '），未写入任何远端内容，本地副本保留。')
        return
      }
      previous = remote
      // A lost acknowledgement (including the post-publish readback) is not a
      // reason to replace identical bytes. Adopt a verified previous attempt before
      // checking a newer offline save against that newly established baseline.
      if (remote.sha256 === local.sha256 || remote.sha256 === record.unverifiedSha) {
        adoptBaseline(record, remote)
        record.uploadedSha = remote.sha256; record.uploadedAt = stamp()
        record.lastUpload = { ...record.baseline, at: record.uploadedAt, mode: 'recovery', verified: true, chunks: 0, cleanupPending: false }
        record.state = 'uploaded'; record.error = record.conflict = null
        if (!await persistManagedBaseline(record, true)) return
        if (remote.sha256 === local.sha256) { record.watchedSha = local.sha256; return }
      }
      if (remote.sha256 !== record.baseline.sha256) {
        noteConflict(record, 'EDITOR_REMOTE_CHANGED', '远端内容在打开或上次回传后已被修改，未回传；本地副本保留在临时目录。', { ...formatReview(record, local, remote), remoteSha256: remote.sha256, remoteSize: remote.size, remoteMtime: remote.mtime, localSha: local.sha256, localSize: local.size })
        return
      }
      // Only compare formats after validating the remote version. A format
      // confirmation uses the same single-use decision, backup and readback as
      // any overwrite. Retries and offline resumes must pass this gate too.
      record.baselineFormat ??= textFormat(remote.bytes)
      const format = formatReview(record, local, remote)
      if (format.formatChange) {
        noteConflict(record, 'EDITOR_FORMAT_CHANGED', FORMAT_MESSAGE, { ...format,
          remoteSha256: remote.sha256, remoteSize: remote.size, remoteMtime: remote.mtime, localSha: local.sha256, localSize: local.size })
        return
      }
      if (remote.mtime !== record.baseline.mtime) {
        record.baseline = baselineOf(remote)
        await persistManagedBaseline(record)
      }
    }

    record.state = 'uploading'
    record.error = null
    record.updatedAt = stamp()
    record.autoRetry = false
    if (!journal(record)) return

    // The rollback source must be the reviewed/current remote bytes, never the
    // new candidate. Refuse to stage anything before the private transaction commits.
    if (record.mappingId && expectedOriginal) {
      try {
        record.previousVersion = workspace.saveBackup({ mappingId: record.mappingId, generation: record.generation,
          bytes: previous.bytes, sha256: expectedOriginal.sha256 })
      } catch (error) {
        noteError(record, 'EDITOR_BACKUP_FAILED', error.code === 'SECRET_DETECTED'
          ? '远端前版含有禁止入库的凭据，无法安全备份，未写入远端。'
          : '无法提交并校验本机前版备份，未写入远端。请检查存储空间与权限。')
        return
      }
    }
    let outcome = null
    try {
      outcome = await withSftp(connection.client, sftp => uploadCopy({
        sftp, bytes: local.bytes, target: record.resolvedLinkTarget || record.remotePath, sha256: local.sha256,
        allowCreate: !expectedOriginal, expectMissing: !expectedOriginal, expectedOriginal,
        preferAtomic: mode === 'overwrite', strictAtomic: Boolean(record.mappingId), allowNonAtomic: mode === 'fallback',
        hooks: { checkpoint: async () => {}, onBytes: async () => {}, beforePublish: async () => {
          if (mode === 'overwrite' || mode === 'fallback') {
            const current = await readLocalTextCopy(record.localPath, maxBytes, true)
            if (current.sha256 !== local.sha256) throw editorError(409, 'EDITOR_CANDIDATE_CHANGED', '本地候选已变化，请重新比较。')
          }
          await checkLink(sftp, record)
          if (record.mappingId) {
            if (disposed || !lookupConnection(record)) throw editorError(409, 'EDITOR_DISCONNECTED', '连接已结束，停止发布。')
            record.unverifiedSha = local.sha256
            if (!journal(record)) throw editorError(503, 'EDITOR_PENDING_FAILED', '无法登记待确认发布。')
          }
        } },
      }))
    } catch (error) {
      const txn = error?.transaction || null
      if (txn?.originalState === 'untouched' || txn?.originalState === 'restored') record.unverifiedSha = null
      if (error.code === 'TRANSFER_ATOMIC_UNSUPPORTED' && record.mappingId && expectedOriginal) {
        record.fallback = { localSha: local.sha256, remoteSha256: expectedOriginal.sha256, remoteMissing: false }
      }
      if (txn?.needsRecovery) record.pendingRecovery = { ...txn, expectedOriginalSha256: expectedOriginal?.sha256 ?? null, expectedOriginalSize: expectedOriginal?.size ?? null }
      record.watchedSha = local.sha256
      if (['EDITOR_LINK_CHANGED', 'EDITOR_CANDIDATE_CHANGED', 'EDITOR_LOCAL_COPY_MISSING', 'EDITOR_LOCAL_COPY_INVALID'].includes(error?.code) && !txn?.needsRecovery) {
        noteConflict(record, 'EDITOR_REMOTE_CHANGED', '本地候选或链接目标已变化，已停止发布，请重新查看差异。', { reasonCode: error.code, localSha: local.sha256, localSize: local.size }); return
      }
      if (error?.code === 'TRANSFER_TARGET_MISSING') {
        noteConflict(record, 'EDITOR_REMOTE_MISSING', '远端目标文件在写入时已不存在，未替换任何内容；本地副本保留。', { remoteMissing: true, localSha: local.sha256, localSize: local.size }); return
      }
      if (error?.code === 'TRANSFER_TYPE_MISMATCH') {
        noteConflict(record, 'EDITOR_REMOTE_CHANGED', '远端目标在写入时已不再是普通文件，未替换目标；本地副本保留。', { reasonCode: error.code, localSha: local.sha256, localSize: local.size }); return
      }
      if (error?.code === 'TRANSFER_BASELINE_CHANGED' && !txn?.needsRecovery) {
        noteConflict(record, 'EDITOR_REMOTE_CHANGED', '远端文件在回传期间被其他程序更新；已取消覆盖并保留远端较新的内容，本地副本保留。', { reasonCode: error.code, localSha: local.sha256, localSize: local.size }); return
      }
      const code = classifyFailure(error, 'EDITOR_UPLOAD_FAILED')
      const why = failureReason(code)
      const originalState = txn?.originalState
      let message
      if (originalState === 'untouched') message = '回传失败（' + why + '），远端原内容未被替换，本地副本保留。'
      else if (originalState === 'restored') message = '回传失败（' + why + '），已恢复远端原内容，本地副本保留。' + (txn.needsRecovery ? '部分隐藏临时文件尚未清理，将在重试时继续清理。' : '')
      else if (originalState === 'unknown') message = '回传中断（' + why + '），远端原内容尚未确认恢复，可能仍保存在同目录的隐藏备份中；未再次写入。请保持连接并重试恢复，不要手动删除隐藏文件；本地副本保留。'
      else message = '回传结果未确认（' + why + '），无法确认远端原内容是否被替换；请保持连接后重试检查，本地副本保留。'
      noteError(record, originalState === 'unknown' ? 'EDITOR_RECOVERY_PENDING' : code, message, code)
      return
    }

    const receipt = outcome?.transaction
    if (!receipt?.committed || receipt.writtenSha256 !== local.sha256 || outcome.bytes !== local.size) {
      record.watchedSha = local.sha256
      if (receipt?.needsRecovery) record.pendingRecovery = { ...receipt, expectedOriginalSha256: expectedOriginal?.sha256 ?? null, expectedOriginalSize: expectedOriginal?.size ?? null }
      noteError(record, receipt?.originalState === 'unknown' ? 'EDITOR_RECOVERY_PENDING' : 'EDITOR_UPLOAD_FAILED', '服务器未返回与本次冻结内容一致的提交回执，无法确认远端原内容是否被替换；未再次写入，请保持连接后重试检查，本地副本保留。')
      return
    }
    if (receipt.needsRecovery) record.pendingRecovery = { ...receipt }

    const writtenSha = local.sha256
    const writtenSize = local.size
    // Advance the baseline only after the published bytes have passed readback.
    record.uploadedSha = writtenSha
    record.uploadedAt = stamp()
    record.lastUpload = { at: record.uploadedAt, sha256: writtenSha, size: writtenSize, mode, nonAtomic: outcome.nonAtomic === true, verified: null, chunks: outcome.chunks, cleanupPending: receipt.needsRecovery }
    record.watchedSha = writtenSha
    let after = null
    try { after = await fingerprint(record.localPath, { maxBytes }) } catch { after = null }
    record.localSha = after && !after.tooLarge ? after.sha256 : null
    record.localSize = after ? after.size : writtenSize
    record.updatedAt = stamp()

    let remoteAfter = null
    let verifyError = null
    try { remoteAfter = await readRemoteText(connection.client, record.remotePath, maxBytes, record) }
    catch (error) { verifyError = error }
    if (remoteAfter && remoteAfter.sha256 === writtenSha) {
      adoptBaseline(record, remoteAfter)
      record.lastUpload.verified = true
      record.state = 'uploaded'; record.conflict = null; record.error = null
      await persistManagedBaseline(record, true)
    } else if (remoteAfter) {
      record.lastUpload.verified = false
      record.state = 'conflict'; record.error = null
      record.conflict = { code: 'EDITOR_VERIFY_MISMATCH', message: '回传已完成但回读的远端字节与本次回传内容不一致，未自动重写；本地副本保留。', remoteSha256: remoteAfter.sha256, remoteSize: remoteAfter.size, localSha: writtenSha, localSize: writtenSize, at: stamp() }
      journal(record)
    } else if (verifyError?.remoteMissing || REMOTE_CONTENT_GATES.has(verifyError?.code)) {
      record.lastUpload.verified = false
      noteConflict(record, 'EDITOR_VERIFY_MISMATCH', '回传已发布，但回读时文件已被删除、目标已变化或无法作为文本读取。请重新核对。', { reasonCode: verifyError.code, remoteMissing: Boolean(verifyError.remoteMissing), localSha: writtenSha, localSize: writtenSize })
    } else {
      record.unverifiedSha = writtenSha
      const cause = classifyFailure(verifyError, 'EDITOR_VERIFY_FAILED')
      noteError(record, cause, '回传写入已完成，但回读远端内容失败（' + failureReason(cause, '读取失败') + '），无法确认字节一致；本地副本保留。')
    }
    record.updatedAt = stamp()
  }

  function resolveDebounceMs(settings) {
    if (Number.isInteger(debounceMs) && debounceMs > 0) return debounceMs
    const value = settings['editor.debounceMs']
    return Number.isInteger(value) && value >= 100 && value <= 5000 ? value : EDITOR_DEBOUNCE_MS
  }

  // A mapping owns one serial chain (including explicit actions). Queue at most one
  // drain behind the running operation, and take the newest generation at execution.
  function observeStable(record, saved, epoch) {
    if (disposed || record.state === 'ended' || epoch !== record.localEpoch) return
    record.localSha = saved.tooLarge ? null : saved.sha256
    record.localSize = saved.size
    record.updatedAt = stamp()
    record.settling = false
    const resume = record.resume && record.autoRetry
    if (!resume && saved.sha256 === record.watchedSha && !record.writing) return
    if (!record.writing && !record.candidate && saved.sha256 === record.baseline.sha256 && !resume) {
      record.watchedSha = saved.sha256; return
    }
    track(record, saved)
    record.pending = { ...saved, epoch }
    if (!journal(record)) { record.pending = null; return }
    if (record.saveQueued) return
    record.saveQueued = true
    serialize(record, async () => {
      record.saveQueued = false
      const candidate = record.pending
      record.pending = null
      if (!candidate || disposed || record.state === 'ended' || candidate.epoch !== record.localEpoch) return
      const retry = record.resume && record.autoRetry
      record.resume = false
      if (!retry && candidate.sha256 === record.watchedSha && !record.candidate) return
      if (record.state === 'conflict' || (record.state === 'error' && !retry)) {
        record.watchedSha = candidate.sha256
        if (record.conflict) Object.assign(record.conflict, { localSha: record.localSha, localSize: record.localSize })
        return
      }
      if (retry) { record.state = 'editing'; record.error = null; record.autoRetry = false }
      if (!retry && candidate.sha256 === record.baseline.sha256) {
        record.watchedSha = candidate.sha256
        await persistManagedBaseline(record, true)
        return
      }
      await attemptUpload(record, candidate, 'save')
    }).catch(() => { logger?.warn?.('external editor: save processing failed') })
  }

  function startWatcher(record) {
    record.monitor = createLocalSaveMonitor({
      filePath: record.localPath, maxBytes, fingerprint, now, initialSha: record.watchedSha,
      debounceMs: record.debounceMs, maxWaitMs, missingGraceMs, fallbackPollMs,
      signal: record.abort.signal, getToken: () => record.localEpoch,
      onObserved: fp => { record.settling = fp.sha256 !== record.watchedSha },
      onInvalidate: () => { record.pending = null; record.settling = false },
      onStable: (saved, epoch) => observeStable(record, saved, epoch),
      onMissingChange: missing => {
        record.localMissing = missing
        if (missing) { record.localSha = null; record.localSize = null }
        record.updatedAt = stamp()
      },
      onError: error => {
        if (error?.code !== 'EDITOR_LOCAL_COPY_INVALID') {
          logger?.warn?.('external editor: monitor unavailable or copy unreadable; polling will retry')
          return
        }
        const epoch = record.localEpoch
        void serialize(record, () => {
          if (disposed || record.state === 'ended' || record.localEpoch !== epoch) return
          record.localSha = record.localSize = null
          noteError(record, error.code, error.message)
        }).catch(() => logger?.warn?.('external editor: unsafe copy handling failed'))
      },
      ...(watchFactory ? { watchFactory } : {}),
    })
  }

  // Tabs retain their own session ids and launch metadata, but share one copy,
  // baseline, monitor and action chain until the last tab ends the mapping.
  function findView(record, ownerKey) {
    return [...record.views.values()].find(view => view.ownerKey === ownerKey)
  }

  function pruneEnded(ownerKey, remotePath) {
    for (const [id, record] of records) {
      if (record.views.get(id).ownerKey !== ownerKey || record.remotePath !== remotePath) continue
      if (record.state !== 'ended') continue
      if (record.cleanup?.removed !== true && !record.cleanup?.preserved) continue // a leftover copy is still tracked so cleanup can be retried
      if (record.pendingRecovery) continue // never forget an unresolved remote transaction just because the local editor ended
      records.delete(id)
    }
  }

  // Reconcile only on a user handoff to the same saved host/path. The disk may
  // be newer than the journal (crash before debounce), or the remote may already
  // contain the preceding in-flight generation (lost acknowledgement).
  async function recoverHandoff(record, copy, remote, local) {
    const pending = copy.pending
    const attempt = copy.sync ? copy.sync.attemptSha : (pending?.state === 'uploading' ? pending.sha256 : null)
    record.unverifiedSha = attempt
    const localChanged = copy.sha256 !== record.baseline.sha256
    const dirty = localChanged || pending || attempt
    if (pending) record.candidate = { sha256: pending.sha256, size: pending.size, generation: pending.generation }
    if (dirty) track(record, copy)
    if (remote.sha256 === copy.sha256) {
      adoptBaseline(record, remote)
      if (dirty) {
        record.state = 'uploaded'
        record.uploadedSha = copy.sha256; record.uploadedAt = stamp()
        record.lastUpload = { ...record.baseline, at: record.uploadedAt, mode: 'recovery', verified: true, chunks: 0, cleanupPending: false }
      }
      if (await persistManagedBaseline(record, true, pending?.sha256)) record.candidate = null
      return
    }
    if (remote.sha256 !== record.baseline.sha256) {
      if (attempt && remote.sha256 === attempt && localChanged) {
        // A newer disk save superseded a successful but unacknowledged write.
        if (!journal(record)) return
        adoptBaseline(record, remote)
        if (!await persistManagedBaseline(record, true)) return
      } else {
        noteConflict(record, remote.missing ? 'EDITOR_REMOTE_MISSING' : 'EDITOR_REMOTE_CHANGED',
          localChanged ? '上次编辑后远端也已变化，请查看差异，未覆盖任一侧。' : '本地未改动，但远端已变化。请查看差异后选择重新加载，未自动覆盖。',
          { ...formatReview(record, local, remote), remoteSha256: remote.sha256, remoteMissing: !!remote.missing, localSha: copy.sha256, localSize: copy.size })
        return
      }
    }
    if (pending?.state === 'conflict') {
      const format = formatReview(record, local, remote)
      if (format.formatChange) {
        noteConflict(record, 'EDITOR_FORMAT_CHANGED', FORMAT_MESSAGE, { ...format, remoteSha256: remote.sha256, localSha: local.sha256, localSize: local.size })
        return
      }
      noteConflict(record, 'EDITOR_REMOTE_CHANGED', '上次冲突尚未解决，请重新查看差异。', { remoteSha256: remote.sha256, localSha: copy.sha256, localSize: copy.size })
      return
    }
    if (pending?.state === 'error' || (!copy.sync && !pending)) {
      noteError(record, pending?.code || 'EDITOR_PENDING_REVIEW', '已保留上次的本地修改，请手动重试以核对远端并继续。', null)
      return
    }
    // Restart with a fresh debounce, never publish a stale cached byte array.
    record.watchedSha = record.baseline.sha256
    if (journal(record)) record.monitor.recheck()
  }

  async function open({ sessionId, path: remotePath, linkTarget = null } = {}) {
    if (disposed) throw editorError(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务已释放')
    if (typeof sessionId !== 'string' || !sessionId) throw editorError(400, 'INVALID_SESSION', '缺少有效的 sessionId')
    if (typeof remotePath !== 'string' || !remotePath || remotePath.length > MAX_REMOTE_PATH || remotePath.includes('\0')) throw editorError(400, 'INVALID_PATH', '远端文件路径无效')
    if (!remotePath.startsWith('/') || remotePath.endsWith('/')) throw editorError(400, 'INVALID_PATH', '外部编辑器只接受以 / 开头的远端普通文件绝对路径')
    const client = connections.getSessionClient(sessionId)
    if (!client || client.destroyed) throw editorError(409, 'NOT_CONNECTED', '该会话尚未连接或连接已断开；请重新连接后再打开外部编辑器')
    const filename = remoteNameOf(remotePath)
    const remoteDir = remoteParentOf(remotePath)
    if (!filename || filename === '.' || filename === '..') throw editorError(400, 'INVALID_PATH', '远端文件路径缺少有效的文件名')

    const owner = ownerOf(sessionId)
    const managedConnectionId = workspace ? connections.getSessionHostId?.(sessionId) : null
    if (workspace && (typeof managedConnectionId !== 'string' || !managedConnectionId)) throw editorError(409, 'WORKSPACE_IDENTITY_UNAVAILABLE', '外部编辑器需要已保存连接分配的稳定内部连接 ID，未创建本地副本或启动编辑器。')
    if (linkTarget !== null && (!workspace || typeof linkTarget !== 'string' || !linkTarget)) throw editorError(400, 'INVALID_LINK_TARGET', '编辑链接必须明确指定受管链接的原始目标。')
    const normalized = workspace && normalizeRemotePath(remotePath, { kind: linkTarget ? 'symlink' : 'file', linkTarget })
    const resolvedLinkTarget = normalized?.resolvedLinkTarget ?? null
    const key = JSON.stringify([workspace ? managedConnectionId.toLowerCase() : owner.ownerKey, normalized?.canonicalPath || remotePath])
    const existing = [...records.values()].find(item => item.key === key && item.state !== 'ended')
    if (existing && existing.linkTarget !== linkTarget) throw editorError(409, 'EDITOR_LINK_CHANGED', '该路径的链接目标与已有编辑会话不同，请先核对已有副本。')
    const view = existing && findView(existing, owner.ownerKey)
    if (view) {
      view.sessionId = sessionId
      existing.updatedAt = stamp()
      return { session: snapshot(existing, view), reused: true }
    }
    // Serialize first launch by mapping, even for different tab owners.
    if (opening.has(key)) {
      await opening.get(key)
      return open({ sessionId, path: remotePath, linkTarget })
    }
    const launchCopy = async () => {
      let remote
      try { remote = await readRemoteText(client, remotePath, maxBytes, { remotePath, linkTarget, resolvedLinkTarget }) }
      catch (error) {
        if (!workspace || !error.remoteMissing || linkTarget) throw error
        const known = await workspace.inspect(managedConnectionId, remotePath)
        if (known?.copyState !== 'copy_present') throw error
        remote = { missing: true, bytes: null }
      }
      if (disposed) throw editorError(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务已释放')

      let copy
      const usingWorkspace = Boolean(workspace)
      try {
        if (usingWorkspace) copy = await workspace.prepareCopy({ connectionId: managedConnectionId, remotePath, linkTarget, recover: true, maxBytes, mtime: remote.mtime, bytes: remote.bytes, sha256: remote.sha256, size: remote.size })
        else copy = await createCopy({ bytes: remote.bytes, filename, parentDir: tempDir, ...(protectDirectory ? { protectDirectory } : {}) })
      } catch (error) {
        if (error?.code?.startsWith('WORKSPACE_')) throw editorError(error.status || 409, error.code, error.message)
        if (usingWorkspace) throw editorError(500, 'WORKSPACE_PREPARE_FAILED', '无法创建或复用私有受管工作副本，未启动编辑器，也未修改远端文件；请检查宿主工作区及应用数据权限。')
        const code = typeof error?.code === 'string' && /^EDITOR_[A-Z0-9_]+$/.test(error.code) ? error.code : 'EDITOR_COPY_FAILED'
        if (code === 'EDITOR_PRIVATE_COPY_FAILED') {
          const cleanup = cleanupReport(error?.cleanup)
          throw editorError(500, code, '无法为临时副本目录设置仅当前用户可访问的 Windows 权限；未写入明文副本，未启动编辑器。' + (cleanup.removed ? '空的临时目录已清理。' : '空的临时目录清理未完成，请联系管理员清理。'), { cleanup })
        }
        const cleanup = cleanupReport(error?.cleanup)
        const failedCleanup = error?.cleanup && cleanup.removed !== true
        throw editorError(400, code, '无法创建本地临时副本，未启动编辑器，也未修改远端内容。' + (failedCleanup ? '临时目录清理未完成，请联系管理员清理。' : ''), failedCleanup ? { cleanup } : undefined)
      }
      const managedCleanup = copy.managed === true ? { mappingId: copy.mappingId, preserve: copy.reusedExisting === true } : {}
      const managedCleanupNote = cleanup => cleanup?.removed === true ? '本次临时副本已清理。' : cleanup?.retained === true ? '原有受管副本已保留，未删除。' : '本次临时副本清理未完成，请联系管理员清理。'
      if (disposed) {
        const cleanup = await removeCopy(copy.directory, managedCleanup)
        throw editorError(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务已释放；' + managedCleanupNote(cleanup), { cleanup })
      }

      // Existing managed copies may have been changed while the app was closed.
      // Never launch a text editor on unvalidated bytes or discard the user’s copy.
      const local = copy.reusedExisting ? await readLocalTextCopy(copy.path, maxBytes) : null
      if (local && local.sha256 !== copy.sha256) throw editorError(409, 'EDITOR_LOCAL_COPY_CHANGED', '本地版本已变化，请重新核对后再确认。')

      const settings = getSettings() || {}
      const program = typeof settings['editor.program'] === 'string' ? settings['editor.program'].trim() : ''
      const template = typeof settings['editor.arguments'] === 'string' ? settings['editor.arguments'] : '{file}'
      const configured = program || (typeof env?.SHELLDOCK_EXTERNAL_EDITOR === 'string' ? env.SHELLDOCK_EXTERNAL_EDITOR.trim() : '')
      if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(configured)) {
        const cleanup = await removeCopy(copy.directory, managedCleanup)
        throw editorError(400, 'EDITOR_UNSAFE_PROGRAM', 'Windows 批处理脚本（.cmd/.bat）不能直接作为外部编辑器启动；请配置可执行程序（例如 .exe），不要通过批处理间接执行。未启动编辑器。' + managedCleanupNote(cleanup), { cleanup })
      }
      let args
      try { args = parseEditorArguments(template) }
      catch (error) {
        const cleanup = await removeCopy(copy.directory, managedCleanup)
        throw editorError(400, 'EDITOR_ARGUMENTS_INVALID', error.message + '；未启动编辑器。' + managedCleanupNote(cleanup), { cleanup })
      }
      let invocation
      try { invocation = buildEditorInvocation({ editor: program || null, args, filePath: copy.path, platform, env }) }
      catch (error) {
        const cleanup = await removeCopy(copy.directory, managedCleanup)
        const code = typeof error?.code === 'string' && /^EDITOR_[A-Z0-9_]+$/.test(error.code) ? error.code : 'EDITOR_NOT_CONFIGURED'
        throw editorError(400, code, (error?.message || '外部编辑器配置无效') + '；未启动编辑器。' + managedCleanupNote(cleanup), { cleanup })
      }
      if (disposed) {
        const cleanup = await removeCopy(copy.directory, managedCleanup)
        throw editorError(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务已释放；' + managedCleanupNote(cleanup), { cleanup })
      }
      let launched
      try { launched = await launch(invocation, launchOptions) }
      catch (error) {
        const cleanup = await removeCopy(copy.directory, managedCleanup)
        const code = typeof error?.code === 'string' && /^EDITOR_[A-Z0-9_]+$/.test(error.code) ? error.code : 'EDITOR_LAUNCH_FAILED'
        const cleanupText = copy.managed === true ? managedCleanupNote(cleanup) : cleanup.removed ? '本次临时目录已清理。' : cleanup.retained ? '原有受管副本已保留，未删除。' : '本次临时目录清理失败：可能仍被外部编辑器占用，请关闭编辑器后重试清理。'
        throw editorError(502, code, '无法启动外部编辑器：' + externalEditorLaunchReason(error) + '未启动编辑器，未修改远端文件；' + cleanupText, { cleanup })
      }
      if (disposed) {
        // launch() already succeeded: the detached editor may have opened the copy.
        // A service shutdown must never delete a file a live process was handed.
        const cleanup = { removed: false, retained: true, error: { code: 'EDITOR_RETAINED_FOR_LAUNCHED_EDITOR', message: '外部编辑器已启动，本地副本保留供其使用；服务已释放，不再自动回传或清理。' }, attemptedAt: stamp() }
        throw editorError(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务已释放，但编辑器已成功启动；本地临时副本保留供该进程使用，不会自动回传，也不会被本次释放删除。请关闭编辑器后由管理员清理该临时副本。', { cleanup, retained: true })
      }

      pruneEnded(owner.ownerKey, remotePath)
      const view = {
        id: 'editor-' + randomUUID(), sessionId, hostId: managedConnectionId, ...owner,
        editor: { kind: program ? 'configured-program' : (env?.SHELLDOCK_EXTERNAL_EDITOR ? 'configured-program-env' : 'os-default'), command: invocation.command, arguments: invocation.args.length, pid: launched?.pid ?? null, launchedAt: launched?.launchedAt ? new Date(launched.launchedAt).toISOString() : stamp() },
      }
      if (existing && existing.state !== 'ended' && existing.mappingId === copy.mappingId) {
        existing.views.set(view.id, view)
        records.set(view.id, existing)
        return { session: snapshot(existing, view), reused: false }
      }
      if (copy.mappingId) {
        try { workspace.markHandedOff(copy.mappingId) }
        catch { throw editorError(503, 'EDITOR_PENDING_FAILED', '外部编辑器已启动，但无法登记交接。已保留副本，未开启回传，请检查本机存储。') }
      }
      const record = {
        key, views: new Map([[view.id, view]]),
        remotePath, linkTarget, resolvedLinkTarget,
        remoteDir,
        filename,
        directory: copy.directory,
        localPath: copy.path,
        mappingId: copy.mappingId || null,
        hostId: managedConnectionId, baseline: baselineOf(copy.baseline ?? remote),
        baselineFormat: remote.bytes && (!copy.baseline || remote.sha256 === copy.baseline.sha256) ? textFormat(remote.bytes) : null,
        previousVersion: copy.mappingId ? workspace.latestBackup(copy.mappingId) : null,
        autoRetry: false, resume: false, candidate: null, settling: false,
        // Recovery compares disk, verified baseline and last in-flight generation below.
        watchedSha: copy.reusedExisting ? copy.sha256 : remote.sha256,
        localSha: copy.reusedExisting ? copy.sha256 : remote.sha256,
        localSize: copy.reusedExisting ? copy.size : remote.size,
        uploadedSha: null,
        uploadedAt: null,
        reloadedAt: null,
        state: 'editing',
        conflict: null,
        error: null,
        cleanup: null,
        lastUpload: null,
        pendingRecovery: null,
        createdAt: stamp(),
        updatedAt: stamp(),
        endedAt: null,
        chain: Promise.resolve(),
        abort: new AbortController(),
        debounceMs: resolveDebounceMs(settings),
        localEpoch: 0, generation: copy.sync?.generation ?? copy.pending?.generation ?? 0, pending: null, saveQueued: false, writing: false,
        localMissing: false, monitor: null,
      }
      startWatcher(record)
      if (copy.mappingId && copy.reusedExisting) await recoverHandoff(record, copy, remote, local)
      records.set(view.id, record)
      return { session: snapshot(record, view), reused: false }
    }
    const run = existing ? serialize(existing, launchCopy) : launchCopy()
    opening.set(key, run)
    try { return await run }
    finally { if (opening.get(key) === run) opening.delete(key) }
  }

  function list({ sessionId } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) throw editorError(400, 'INVALID_SESSION', '缺少有效的 sessionId')
    const owner = ownerOf(sessionId)
    const out = []
    for (const [id, record] of records) {
      const view = record.views.get(id)
      if (view.ownerKey !== owner.ownerKey && view.sessionId !== sessionId) continue
      if (view.sessionId !== sessionId && !sameHost(view, sessionId)) continue
      out.push(snapshot(record, view))
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    return out
  }

  async function actRetry(record, view) {
    const cleanupOnly = (record.state === 'uploaded' || record.state === 'ended') && Boolean(record.pendingRecovery)
    if (record.state !== 'error' && !cleanupOnly) throw editorError(409, 'EDITOR_NOT_FAILED', '只有失败或已提交但待清理的外部编辑会话可以重试；当前状态：' + record.state)
    const connection = lookupConnection(record)
    if (!connection) {
      const message = '所属连接已断开，无法重试回传或清理；请先重新连接同一已保存连接。'
      throw editorError(409, 'EDITOR_DISCONNECTED', message, { session: snapshot(record, view) })
    }
    // A committed save needing only remote cleanup must not automatically upload
    // any newer local bytes. Resolve the leftovers, and nothing else.
    if (cleanupOnly) {
      await reconcilePending(record, connection)
      return snapshot(record, view)
    }
    // attemptUpload validates and freezes the local file itself, resolves any
    // interrupted remote transaction, then re-checks the live remote baseline.
    await attemptUpload(record, { sha256: record.localSha, size: record.localSize }, 'save')
    return snapshot(record, view)
  }

  // A preview binds a single tab to the exact bytes it saw. The document and diff
  // are not kept in the record, emitted in polling responses or written to logs.
  async function inspectRemote(record) {
    const connection = lookupConnection(record)
    if (!connection) return { blocked: 'EDITOR_DISCONNECTED', message: '远端已断开，仍可另存本地副本。' }
    try { return await readRemoteText(connection.client, record.remotePath, maxBytes, record, true) }
    catch (error) {
      if (error.remoteMissing && !record.linkTarget) return { missing: true, message: '远端文件已删除，覆盖将重新创建文件。' }
      if (error.code === 'EDITOR_LINK_CHANGED' || error.code === 'EDITOR_TARGET_SYMLINK') return { blocked: 'EDITOR_LINK_CHANGED', message: '链接或解析目标已改变，不能写入或重载。请另存本地修改。' }
      return { blocked: 'EDITOR_REMOTE_UNAVAILABLE', message: '远端不可读取、不是普通文件或超过大小上限，仍可另存本地副本。' }
    }
  }

  function stale(record, view) {
    const message = '本地副本或远端版本已变化，操作已停止。请重新查看差异并确认。'
    throw editorError(409, 'EDITOR_CONFLICT_STALE', message, { session: snapshot(record, view) })
  }

  async function reviewConflict(record, view) {
    const local = await readLocalTextCopy(record.localPath, maxBytes, true)
    const remote = await inspectRemote(record)
    const token = randomUUID()
    const canOverwrite = !local.binary && !remote.binary && !remote.blocked && !record.pendingRecovery
    const canReload = Boolean(remote.bytes && !remote.binary && !record.pendingRecovery)
    const remoteMissing = remote.missing === true
    const format = formatReview(record, local, remote)
    const formatOnly = format.formatChange && remote.sha256 === record.baseline.sha256
    const report = {
      code: remoteMissing ? 'EDITOR_REMOTE_MISSING' : formatOnly ? 'EDITOR_FORMAT_CHANGED' : 'EDITOR_REMOTE_CHANGED',
      ...format,
      reasonCode: remote.blocked, remoteMissing, remoteSha256: remote.sha256 ?? null,
      remoteSize: remote.size ?? null, remoteMtime: remote.mtime ?? null,
      localSha: local.sha256, localSize: local.size, canOverwrite, canReload,
      message: remote.message || (remote.binary ? '远端文件含 NUL 或不是有效的 UTF-8 文本，不能覆盖或重载。请另存本地修改。'
        : formatOnly ? FORMAT_MESSAGE : '本地和远端版本需要核对，自动回传已暂停。'),
    }
    Object.assign(record.conflict, report)
    record.localSha = local.sha256; record.localSize = local.size
    record.localMissing = false
    view.review = { token, conflict: record.conflict, ...report }
    const result = snapshot(record, view)
    result.conflict = { ...result.conflict, token, diff: conflictDiff(local, remote) }
    return result
  }

  async function preserve(record, kind, source) {
    try {
      let saved
      if (record.mappingId) {
        saved = await workspace.saveConflictCopy({ mappingId: record.mappingId, kind, bytes: source.bytes, sha256: source.sha256 })
      } else {
        // Legacy sessions have no SQLite workspace. Keep this directory independent of end().
        const id = randomUUID()
        const name = `conflict-${kind}-${id}.txt`
        const copy = await createEditableCopy({ bytes: source.bytes, filename: name, parentDir: tempDir, protectDirectory })
        saved = { ...copy, id, kind, name }
      }
      const { id, name, size, sha256: hash } = saved
      if (hash !== source.sha256 || size !== source.size) throw new Error('invalid backup receipt')
      record.backup = { path: saved.path, info: { id, name, kind, size, sha256: hash } }
      record.updatedAt = stamp()
    } catch {
      throw editorError(409, 'EDITOR_BACKUP_FAILED', '无法保存并验证宿主电脑上的独立副本，未覆盖本地或远端文件。请检查空间与权限。')
    }
  }

  async function revealBackup(record, view, backupId) {
    const saved = record.backup
    if (!saved || saved.info.id !== backupId) throw editorError(404, 'EDITOR_BACKUP_NOT_FOUND', '未找到指定备份，请刷新会话。')
    try {
      const file = await fsp.lstat(saved.path)
      if (!file.isFile() || file.isSymbolicLink()) throw new Error('unavailable')
      await reveal(saved.path, 'reveal')
    } catch { throw editorError(409, 'EDITOR_REVEAL_FAILED', '无法在宿主电脑上定位该副本。') }
    return snapshot(record, view)
  }

  async function checkDecision(record, view, decision) {
    const remote = await inspectRemote(record)
    if (remote.blocked || (remote.missing === true) !== decision.remoteMissing || (remote.sha256 ?? null) !== decision.remoteSha256) stale(record, view)
    return remote
  }

  async function resolveConflict(record, view, action, token) {
    if (record.state !== 'conflict') throw editorError(409, 'EDITOR_NOT_CONFLICT', '该会话已不处于冲突状态，请刷新。')
    if (action === 'review') return reviewConflict(record, view)
    const decision = view.review
    if (!decision || decision.token !== token || decision.conflict !== record.conflict) stale(record, view)
    view.review = null
    const local = await readLocalTextCopy(record.localPath, maxBytes, true)
    if (local.sha256 !== decision.localSha) stale(record, view)
    if (action === 'saveAs') {
      await preserve(record, 'saveAs', local)
      return snapshot(record, view)
    }
    if (!(action === 'overwrite' ? decision.canOverwrite : decision.canReload)) {
      throw editorError(409, 'EDITOR_CONFLICT_BLOCKED', '该版本不支持此操作，请另存本地副本或重新查看差异。')
    }
    const remote = await checkDecision(record, view, decision)
    if (action === 'overwrite') {
      if (!remote.missing) await preserve(record, 'remote', remote)
      await attemptUpload(record, { ...decision, view }, 'overwrite')
      return snapshot(record, view)
    }

    await preserve(record, 'local', local)
    // Stage beside the managed file, then check both sides again before replacing it.
    const staged = path.join(record.directory, '.reload-' + randomUUID())
    let owned = false
    try {
      const handle = await fsp.open(staged, 'wx', 0o600)
      owned = true
      try { await handle.writeFile(remote.bytes); await handle.sync() } finally { await handle.close() }
      const checked = await checkDecision(record, view, decision)
      const current = await readLocalTextCopy(record.localPath, maxBytes, true)
      if (current.sha256 !== local.sha256) stale(record, view)
      record.localEpoch += 1
      record.pending = null
      await fsp.rename(staged, record.localPath)
      owned = false
      adoptBaseline(record, checked)
    } catch (error) {
      if (error.status) throw error
      throw editorError(409, 'EDITOR_RELOAD_FAILED', '无法替换本地副本，原本地版本已备份。请检查文件占用后重试。', { session: snapshot(record, view) })
    } finally {
      if (owned) await fsp.unlink(staged).catch(() => logger?.warn?.('external editor: reload staging cleanup failed'))
    }
    record.watchedSha = remote.sha256
    record.localSha = remote.sha256
    record.localSize = remote.size
    record.localMissing = false
    record.reloadedAt = stamp()
    record.conflict = null
    record.error = null
    record.state = 'editing'
    record.updatedAt = stamp()
    await persistManagedBaseline(record, true, local.sha256)
    return snapshot(record, view)
  }

  // A close can race the debounce timer. Snapshot only this handed-off leaf and
  // retain it on any doubt (missing, invalid, too large, or journal unavailable).
  async function retainPending(record) {
    if (!record.mappingId) return false
    let local
    try { local = await readLocalTextCopy(record.localPath, maxBytes, true) }
    catch { return true }
    if (!record.candidate && local.sha256 === record.baseline.sha256) {
      try { return Boolean(workspace.getPending?.(record.mappingId)) } catch { return true }
    }
    track(record, local)
    record.localSha = local.sha256; record.localSize = local.size
    journal(record)
    return true
  }

  async function attemptCleanup(record) {
    if (record.mappingId) {
      record.cleanup ??= { removed: false, preserved: true }
      return snapshot(record)
    }
    record.cleanup = await removeCopy(record.directory, { mappingId: record.mappingId })
    record.cleanupAttempts = (record.cleanupAttempts || 0) + 1
    record.updatedAt = stamp()
    return snapshot(record)
  }

  async function actEnd(record) {
    if (record.state === 'ended') return snapshot(record)
    record.abort.abort()
    record.pending = null
    await retainPending(record)
    record.state = 'ended'
    record.endedAt = stamp()
    record.updatedAt = stamp()
    return attemptCleanup(record)
  }

  async function actCleanup(record) {
    if (record.state !== 'ended') throw editorError(409, 'EDITOR_NOT_ENDED', '请先结束编辑，再清理临时副本；不会删除仍在编辑中的副本。')
    if (record.cleanup?.removed === true) return snapshot(record)
    return attemptCleanup(record)
  }

  async function actClear(record, view, expectedSha, discard) {
    if (!canClear(record) || opening.has(record.key)) throw editorError(409, 'EDITOR_CLEAR_BLOCKED', '副本正在使用、缺失或仍有远端恢复任务，请先处理后再清除。')
    const current = await readLocalTextCopy(record.localPath, maxBytes, true)
    if (current.sha256 !== expectedSha || current.sha256 !== record.localSha) {
      record.localSha = current.sha256; record.localSize = current.size
      if (record.state === 'ended') await retainPending(record)
      throw editorError(409, 'EDITOR_CANDIDATE_CHANGED', '本地副本又有修改，请刷新后重新确认。', { session: snapshot(record, view) })
    }
    if (discard !== true && (record.candidate || record.settling || expectedSha !== record.baseline.sha256 || workspace.getPending(record.mappingId))) {
      throw editorError(409, 'EDITOR_DISCARD_REQUIRED', '本地副本仍有未同步内容。只有明确放弃这些修改才能清除。')
    }
    await actEnd(record)
    try {
      record.cleanup = await workspace.clearCopy({ id: record.mappingId, expectedSha, discard })
    } catch (error) {
      throw editorError(409, 'EDITOR_CLEAR_FAILED', error.code?.startsWith('WORKSPACE_') ? error.message : '未能清除副本，请检查文件占用与存储权限。', { session: snapshot(record, view) })
    }
    record.localSha = record.localSize = record.candidate = record.previousVersion = null
    record.settling = false
    record.error = record.conflict = null
    return snapshot(record, view)
  }

  async function restoreBackup(record, view, backupId) {
    const version = record.previousVersion
    if (!version || version.id !== backupId) throw editorError(409, 'EDITOR_BACKUP_STALE', '备份版本已变化，请刷新后重试。')
    let bytes
    try { bytes = workspace.readBackup(record.mappingId, backupId) }
    catch { throw editorError(409, 'EDITOR_BACKUP_FAILED', '前版不存在或校验未通过，没有导出任何内容。') }
    await preserve(record, 'remote', { ...version, bytes })
    return snapshot(record, view)
  }

  async function act({ id, action, confirm = false, conflictToken, backupId, expectedSha, discard = false } = {}) {
    if (typeof id !== 'string' || !id) throw editorError(400, 'INVALID_EDITOR_SESSION_ID', '缺少外部编辑器会话 id')
    if (!EDITOR_ACTIONS.includes(action)) throw editorError(400, 'INVALID_EDITOR_ACTION', '外部编辑器动作只能是 ' + EDITOR_ACTIONS.join(' / '))
    const record = records.get(id)
    if (!record) throw editorError(404, 'EDITOR_SESSION_NOT_FOUND', '外部编辑器会话不存在或已释放')
    if (['clear', 'fallback'].includes(action) && confirm !== true) throw editorError(409, 'EDITOR_CONFIRMATION_REQUIRED', '请先确认本次操作及风险。')
    if (['overwrite', 'reload', 'saveAs'].includes(action) && confirm !== true) {
      throw editorError(409, 'EDITOR_CONFIRMATION_REQUIRED', '请查看差异并确认本次冲突处理方式，未修改任何文件。')
    }
    return serialize(record, async () => {
      const view = record.views.get(id)
      if (!view) throw editorError(404, 'EDITOR_SESSION_NOT_FOUND', '外部编辑器会话已释放')
      if (action === 'end' && record.views.size > 1) {
        record.views.delete(id)
        records.delete(id)
        return { ...snapshot(record, view), state: 'ended', syncState: 'ended', autoRetry: false, endedAt: stamp(), pendingSave: false, recoveryPending: false, cleanup: { shared: true } }
      }
      if (action === 'clear') {
        if (opening.has(record.key)) throw editorError(409, 'EDITOR_CLEAR_BLOCKED', '副本正在重新打开，请稍后再试。')
        const task = actClear(record, view, expectedSha, discard)
        opening.set(record.key, task)
        try { return await task } finally { opening.delete(record.key) }
      }
      if (action === 'restoreBackup') return restoreBackup(record, view, backupId)
      if (action === 'fallback') {
        const decision = record.fallback
        if (!decision || decision.localSha !== expectedSha || !snapshot(record, view).canFallback) stale(record, view)
        record.fallback = null
        await attemptUpload(record, { ...decision, view }, 'fallback')
        return snapshot(record, view)
      }
      if (action === 'retry') return actRetry(record, view)
      if (action === 'revealBackup') return revealBackup(record, view, backupId)
      if (['review', 'overwrite', 'reload', 'saveAs'].includes(action)) return resolveConflict(record, view, action, conflictToken)
      if (action === 'end') return actEnd(record)
      return actCleanup(record)
    })
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    unsubscribe?.()
    for (const record of new Set(records.values())) record.abort.abort()
    // Let every already-registered open settle before taking the final inventory;
    // a late open may clean its own copy and reject with EDITOR_UNAVAILABLE.
    await Promise.allSettled([...opening.values()])
    for (const record of new Set(records.values())) {
      await record.chain
      if (record.pendingRecovery && !record.mappingId) {
        const connection = lookupConnection(record)
        if (connection) {
          try { await reconcilePending(record, connection) }
          catch { try { logger?.warn?.('external editor: remote recovery could not be completed during dispose') } catch { /* logging is best effort */ } }
        }
        if (record.pendingRecovery) { try { logger?.warn?.('external editor: unresolved remote recovery remains; local hidden backup may require administrator inspection') } catch { /* logging is best effort */ } }
      }
      // Only retry removal for sessions the user already ended; an open editor keeps its copy.
      if (record.state !== 'ended') await retainPending(record)
      if (record.state === 'ended' && record.cleanup && record.cleanup.removed !== true) await attemptCleanup(record).catch(() => {})
    }
    records.clear()
  }

  function attention() {
    const ids = new Set()
    for (const [id, record] of records) {
      if (!['conflict', 'error'].includes(syncState(record)) && !record.pendingRecovery) continue
      const view = record.views.get(id)
      if (view) ids.add(lookupConnection(view)?.sessionId ?? view.sessionId)
    }
    return ids
  }
  return { open, list, act, attention, dispose }
}
