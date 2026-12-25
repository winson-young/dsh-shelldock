/** Stage 04.0 external-editor spike primitives. Host-only, not wired into HTTP or the product UI. */
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

export const EXTERNAL_EDITOR_PROBE_VERSION = 'stage04.0-probe-1'
export const DEFAULT_SAVE_TIMEOUT_MS = 45000
export const DEFAULT_POLL_MS = 120
export const DEFAULT_SETTLE_MS = 350
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const delay = ms => new Promise(resolve => setTimeout(resolve, Math.max(1, ms)))
const coded = (code, message, cause) => Object.assign(new Error(message), { code, ...(cause !== undefined ? { cause } : {}) })

/** Describe the bytes on disk, not just mtime: editors may save in place, atomically replace, or keep size unchanged. */
export async function fileFingerprint(filePath) {
  const stat = await fsp.stat(filePath)
  if (!stat.isFile()) throw coded('EDITOR_TARGET_NOT_FILE', '待回传的临时副本不是普通文件')
  const bytes = await fsp.readFile(filePath)
  return { size: stat.size, mtimeMs: stat.mtimeMs, sha256: sha256(bytes), bytesRead: bytes.length }
}

/** Write a private editable copy; source bytes are copied as-is and never moved from the transfer cache. */
export async function createEditableCopy({ sourcePath = null, bytes = null, filename, parentDir = os.tmpdir() }) {
  if (typeof filename !== 'string' || !filename || filename === '.' || filename === '..' || filename !== path.basename(filename) || /[\x00-\x1f<>:"/\\|?*]/.test(filename) || /[ .]$/.test(filename) || Buffer.byteLength(filename, 'utf8') > 255) throw coded('EDITOR_INVALID_FILENAME', '临时副本需要安全的单个文件名（UTF-8 最多 255 字节）')
  const directory = await fsp.mkdtemp(path.join(parentDir, 'shelldock-editor-'))
  const editablePath = path.join(directory, filename)
  try {
    if (sourcePath !== null) {
      if (bytes !== null) throw coded('EDITOR_SOURCE_AMBIGUOUS', '源路径与源字节只能提供一个')
      await fsp.copyFile(sourcePath, editablePath, 1 /* COPYFILE_EXCL */)
    } else {
      const value = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '')
      await fsp.writeFile(editablePath, value, { flag: 'wx', mode: 0o600 })
    }
    const fingerprint = await fileFingerprint(editablePath)
    return { directory, path: editablePath, size: fingerprint.size, sha256: fingerprint.sha256, createdAt: new Date().toISOString() }
  } catch (error) {
    await fsp.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }).catch(() => {})
    throw error
  }
}

/** Use the OS default or an explicitly configured program; arguments are an argv list, never a shell string. */
export function buildEditorInvocation({ editor = null, args = [], filePath, platform = process.platform, env = process.env }) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw coded('EDITOR_INVALID_TARGET', '外部编辑器需要绝对临时副本路径')
  const command = editor || env.SHELLDOCK_EXTERNAL_EDITOR || (platform === 'win32' ? 'notepad.exe' : platform === 'darwin' ? 'open' : 'xdg-open')
  if (typeof command !== 'string' || !command.trim()) throw coded('EDITOR_NOT_CONFIGURED', '未配置外部编辑器程序')
  const template = args.length ? args : ['{file}']
  const mapped = template.map(arg => String(arg).replaceAll('{file}', filePath))
  if (!template.some(arg => String(arg).includes('{file}'))) mapped.push(filePath)
  return { command, args: mapped }
}

/** Start detached with ignored stdio: a saved editor may remain open indefinitely and is not owned by transfer cleanup. */
export function launchExternalEditor(invocation, { spawnImpl = spawn, env = process.env, platform = process.platform } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnImpl(invocation.command, invocation.args, { detached: true, stdio: 'ignore', windowsHide: false, shell: false, env })
    } catch (error) { reject(coded('EDITOR_LAUNCH_FAILED', '无法启动外部编辑器：' + (error?.message || error), error)); return }
    let settled = false
    const timer = setTimeout(() => { if (settled) return; settled = true; reject(coded('EDITOR_LAUNCH_TIMEOUT', '外部编辑器启动确认超时')) }, 10000)
    timer.unref?.()
    child.once('error', error => { if (settled) return; settled = true; clearTimeout(timer); reject(coded('EDITOR_LAUNCH_FAILED', '无法启动外部编辑器：' + (error?.message || error), error)) })
    child.once('spawn', () => { if (settled) return; settled = true; clearTimeout(timer); try { child.unref() } catch {} resolve({ pid: Number.isInteger(child.pid) ? child.pid : null, launchedAt: Date.now(), platform }) })
  })
}

/**
 * Observe content changes until a new non-baseline hash stays stable for settleMs.
 * This is deliberately a file-based save detector: editors expose no portable save IPC.
 */
export async function waitForStableSave({ filePath, baseline, timeoutMs = DEFAULT_SAVE_TIMEOUT_MS, pollMs = DEFAULT_POLL_MS, settleMs = DEFAULT_SETTLE_MS, signal = null, now = Date.now, sleepImpl = delay }) {
  if (!baseline || typeof baseline.sha256 !== 'string') throw coded('EDITOR_BASELINE_REQUIRED', '需要原始副本指纹')
  const startedAt = now(); const deadline = startedAt + timeoutMs
  let observations = 0; let changedObservations = 0; let candidateHash = null; let candidateSince = 0; let candidateFingerprint = null
  let firstChangedAt = null; let lastReadError = null
  for (;;) {
    if (signal?.aborted) return { status: 'cancelled', observations, changedObservations, firstChangedAt, waitedMs: now() - startedAt }
    observations += 1
    let fingerprint = null
    try { fingerprint = await fileFingerprint(filePath); lastReadError = null }
    catch (error) { lastReadError = error?.code || error?.message || String(error) }
    const stamp = now()
    if (fingerprint && fingerprint.sha256 !== baseline.sha256) {
      changedObservations += 1; if (firstChangedAt === null) firstChangedAt = stamp
      if (fingerprint.sha256 === candidateHash) {
        if (stamp - candidateSince >= settleMs) return { status: 'saved', fingerprint, observations, changedObservations, firstChangedAt, settledAt: stamp, waitedMs: stamp - startedAt, settleWaitMs: stamp - candidateSince }
      } else { candidateHash = fingerprint.sha256; candidateSince = stamp; candidateFingerprint = fingerprint }
    } else if (fingerprint) { candidateHash = null; candidateSince = 0; candidateFingerprint = null }
    if (stamp >= deadline) return { status: 'timed-out', observations, changedObservations, firstChangedAt, waitedMs: stamp - startedAt, ...(candidateFingerprint ? { unstableCandidate: { size: candidateFingerprint.size, sha256: candidateFingerprint.sha256 } } : {}), ...(lastReadError ? { lastReadError } : {}) }
    await sleepImpl(Math.min(pollMs, Math.max(1, deadline - stamp)))
  }
}

/** Windows may refuse removal while Notepad still has the copy open; report that instead of claiming cleanup. */
export async function removeEditableDirectory(directory) {
  try { await fsp.rm(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 80 }); return { removed: true } }
  catch (error) { return { removed: false, error: { code: error?.code || 'CLEANUP_FAILED', message: error?.message || String(error) } } }
}

export const probeInternals = { sha256, delay }
