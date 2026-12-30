/** Authenticated remote-session endpoints: terminals, SFTP transfers, monitoring, files and quick remote exec. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readDirectory } from './directory-list.js'
import { openLocalTarget } from './local-open.js'
import { openFreshSftp, releaseIdleDirectory, withDirectorySftp } from './directory-channel.js'
import { readRemoteFileView, validateFileViewRequest } from './file-view.js'
import { scanRemote } from './file-scan.js'
import { readSystemInfo } from './monitor-system.js'
import { readProcessList } from './process-list.js'
import { readProcessDetail } from './process-detail.js'
import { moveRemote } from './file-move.js'
import { normalizeMutationDir, validateMutationName, joinMutationPath, sftpCall, remoteEntryExists, mutationError, chmodRemote, renameMany } from './file-mutations.js'

export const MAX_TRANSFER_BYTES = 32 * 1024 * 1024
export const SFTP_DELETE_CONCURRENCY = 16
const MAX_TRANSFER_BODY = Math.ceil(MAX_TRANSFER_BYTES * 4 / 3) + 65536
const MAX_JSON_TRANSFER = 2 * 1024 * 1024
const MAX_COMMAND = 16 * 1024
const MAX_DELETE_NAMES = 1000
const DELETE_CANCELLED = Symbol('delete-cancelled')
const DELETE_JOBS = new WeakMap()

function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

function requireClient(connections, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
  const client = connections && typeof connections.getSessionClient === 'function' ? connections.getSessionClient(sessionId) : null
  if (!client) throw fail(409, 'NOT_CONNECTED', '该会话尚未连接或连接已断开')
  return client
}

/** A host with exec disabled must never reach Client.exec, even if a browser calls the API directly. */
function requireExecClient(connections, sessionId) {
  const client = requireClient(connections, sessionId)
  if (connections.isExecEnabled?.(sessionId) !== true) throw fail(403, 'EXEC_DISABLED', '该主机的 exec 通道已关闭；可在连接编辑器启用“exec 通道（服务器监控）”并重新连接')
  return client
}

function decodeBase64(raw) {
  if (typeof raw !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)) {
    throw fail(400, 'INVALID_BASE64', 'dataBase64 必须是规范的 Base64 文本')
  }
  return Buffer.from(raw, 'base64')
}

export function parentRemotePath(input) {
  const value = typeof input === 'string' ? input : '.'
  if (value === '' || value === '.' || value === '/' || value === './') return '.'
  const trimmed = value.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  if (index < 0) return '.'
  if (index === 0) return '/'
  return trimmed.slice(0, index)
}

function normalizeRemotePath(input, fallback = '.') {
  if (input === undefined || input === null || input === '') return fallback
  if (typeof input !== 'string' || input.length > 4096 || input.includes('\0')) throw fail(400, 'INVALID_PATH', '远端路径无效')
  return input
}

// A fresh channel per mutation: never retry a write on the directory pool.
const writers = new WeakSet()
async function withSftp(client, fn, { signal, write = true } = {}) {
  if (write && writers.has(client)) throw fail(409, 'FILES_BUSY', '当前会话正在修改远端文件，请稍后再试')
  if (write) writers.add(client)
  try {
    return await new Promise((resolve, reject) => {
      let settled = false, channel
      const finish = (error, value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', cancel)
        try { channel?.end() } catch {}
        if (error) reject(error); else resolve(value)
      }
      const cancel = () => finish(signal.reason)
      if (signal?.aborted) return cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        openFreshSftp(client, (err, sftp) => {
          if (err) return finish(err)
          if (settled) { try { sftp.end() } catch {}; return }
          channel = sftp
          sftp.once?.('error', finish)
          sftp.once?.('close', () => finish(new Error('SFTP session closed')))
          Promise.resolve().then(() => fn(sftp)).then(value => finish(null, value), finish)
        })
      } catch (error) { finish(error) }
    })
  } finally {
    if (write) writers.delete(client)
  }
}

function fileListError(error, requested) {
  if (error?.status) return error
  const code = error?.code
  const message = String(error?.message || '')
  if (code === 3 || code === 'EACCES' || /permission denied/i.test(message)) {
    return fail(403, 'SFTP_PERMISSION_DENIED', `无权限读取远端目录「${requested}」`)
  }
  if (code === 2 || code === 'ENOENT') return fail(404, 'SFTP_NOT_FOUND', `远端目录不存在：「${requested}」`)
  if ([6, 7, 8].includes(code) || /not connected|no connection|connection (?:lost|closed)|sftp session (?:closed|termination)/i.test(message)) {
    return fail(409, 'NOT_CONNECTED', 'SSH 连接已断开，无法读取远端目录；请重新连接后再试')
  }
  if (code === 4 || code === 'ENOTDIR') return fail(400, 'SFTP_NOT_DIRECTORY', `无法打开远端目录「${requested}」：路径不是可读取的目录，或远端 SFTP 操作被拒绝`)
  return fail(502, 'SFTP_UNAVAILABLE', `远端 SFTP 不可用或目录读取失败${message ? '：' + message : ''}`)
}

async function cleanupCreatedFile(sftp, full, name) {
  // The target might have appeared after our preflight, or another client may
  // have raced us. Never write to an existing path; open('wx') is the guard.
  let appeared = false
  try { appeared = await remoteEntryExists(sftp, full) } catch {}
  if (appeared) throw fail(409, 'FILE_EXISTS', `同名项目「${name}」已存在；未覆盖任何内容`)
}

export async function createRemoteEntry(client, { dir, name, kind, dirOwner = dir }) {
  const full = joinMutationPath(dir, name)
  try {
    await withSftp(client, async sftp => {
      if (await remoteEntryExists(sftp, full)) throw fail(409, 'FILE_EXISTS', `同名项目「${name}」已存在；未覆盖任何内容`)
      if (kind === 'directory') {
        try {
          await sftpCall(sftp, 'mkdir', full, { mode: 0o755 })
        } catch (error) {
          if (error?.status) throw error
          await cleanupCreatedFile(sftp, full, name)
          throw error
        }
        return
      }
      let handle
      try {
        handle = await sftpCall(sftp, 'open', full, 'wx', { mode: 0o644 })
      } catch (error) {
        if (error?.status) throw error
        await cleanupCreatedFile(sftp, full, name)
        throw error
      }
      try {
        await sftpCall(sftp, 'close', handle)
      } catch (error) {
        throw fail(502, 'SFTP_FILE_OPERATION_FAILED', `已创建文件「${name}」，但关闭 SFTP 句柄失败：${error?.message || error}`)
      }
    })
  } catch (error) {
    throw mutationError(error, kind === 'directory' ? '创建文件夹' : '创建文件', full)
  }
  return full
}

export async function renameRemoteEntry(client, { dir, oldName, newName }) {
  const from = joinMutationPath(dir, oldName)
  const to = joinMutationPath(dir, newName)
  if (from === to) return { unchanged: true, from, to }
  try {
    await withSftp(client, async sftp => {
      if (!(await remoteEntryExists(sftp, from))) throw fail(404, 'SFTP_NOT_FOUND', `要重命名的远端项目不存在：「${from}」`)
      if (await remoteEntryExists(sftp, to)) throw fail(409, 'FILE_EXISTS', `同一目录已存在「${newName}」；未覆盖任何内容`)
      try {
        // Standard SFTP RENAME only. Do not use OpenSSH's posix-rename extension,
        // which can overwrite an existing destination.
        await sftpCall(sftp, 'rename', from, to)
      } catch (error) {
        if (error?.status) throw error
        let destinationExists = false
        try { destinationExists = await remoteEntryExists(sftp, to) } catch {}
        if (destinationExists) throw fail(409, 'FILE_EXISTS', `同一目录已存在「${newName}」；未覆盖任何内容`)
        throw error
      }
    })
  } catch (error) {
    throw mutationError(error, '重命名', from)
  }
  return { unchanged: false, from, to }
}

function deleteJobsFor(connections, create = false) {
  if (!connections || (typeof connections !== 'object' && typeof connections !== 'function')) return null
  let jobs = DELETE_JOBS.get(connections)
  if (!jobs && create) { jobs = new Map(); DELETE_JOBS.set(connections, jobs) }
  return jobs || null
}

function pruneDeleteJobs(connections) {
  const jobs = deleteJobsFor(connections)
  if (!jobs || jobs.size <= 100) return
  for (const [id, job] of jobs) {
    if (jobs.size <= 100) break
    if (job.status !== 'queued' && job.status !== 'running') jobs.delete(id)
  }
}

export function snapshotDeleteTask(task) {
  const removed = new Set(task.deleted)
  return {
    id: task.id, status: task.status, cancelRequested: task.cancelRequested,
    dir: task.dir, names: task.names.slice(), targets: task.targets.slice(),
    deleted: task.deleted.slice(), failed: task.failed.map(item => ({ ...item })),
    remaining: task.targets.filter(target => !removed.has(target)),
    deletedCount: task.deleted.length, failedCount: task.failed.length,
    stats: { active: task.stats.active, maxActive: task.stats.maxActive, operations: task.stats.operations },
    createdAt: task.createdAt, startedAt: task.startedAt, finishedAt: task.finishedAt,
  }
}

// All recursive-delete SFTP calls share this bounded pool. Unlinking a symlink
// never stats its target; directories use readdir + rmdir only after children.
export function createDeleteScheduler(task, limit = SFTP_DELETE_CONCURRENCY) {
  let sftp = null
  let closed = false
  let cancelled = false
  let active = 0
  const queue = []
  const syncActive = () => { task.stats.active = active }
  const pump = () => {
    if (closed || cancelled) return
    while (active < limit && queue.length) {
      const item = queue.shift()
      active++
      task.stats.operations++
      if (active > task.stats.maxActive) task.stats.maxActive = active
      syncActive()
      let pending
      try {
        if (!sftp) throw new Error('SFTP 通道尚未就绪')
        pending = sftpCall(sftp, item.method, ...item.args)
      } catch (error) { pending = Promise.reject(error) }
      pending.then(item.resolve, item.reject).finally(() => { active--; syncActive(); pump() })
    }
  }
  return {
    setSftp(next) { sftp = next },
    run(method, args = []) {
      if (cancelled || closed) return Promise.reject(DELETE_CANCELLED)
      return new Promise((resolve, reject) => { queue.push({ method, args, resolve, reject }); pump() })
    },
    cancel() {
      if (cancelled) return
      cancelled = true
      for (const item of queue.splice(0)) item.reject(DELETE_CANCELLED)
    },
    isCancelled() { return cancelled || closed },
    close() {
      closed = true
      for (const item of queue.splice(0)) item.reject(DELETE_CANCELLED)
      syncActive()
    },
  }
}

function recordDeleteFailure(task, targetPath, error, action) {
  if (error === DELETE_CANCELLED) return
  if (task.failed.some(item => item.path === targetPath)) return
  const mapped = mutationError(error, action || '删除', targetPath)
  task.failed.push({ path: targetPath, code: mapped.code || 'SFTP_DELETE_FAILED', message: mapped.message || '删除失败' })
}

async function removeRemoteNode(scheduler, task, targetPath) {
  if (scheduler.isCancelled()) return false
  let attrs
  try {
    attrs = await scheduler.run('lstat', [targetPath])
  } catch (error) {
    if (error === DELETE_CANCELLED) return false
    recordDeleteFailure(task, targetPath, error, '读取')
    return false
  }
  const isDirectory = ((typeof attrs?.mode === 'number' ? attrs.mode : 0) & 0o170000) === 0o040000
  if (!isDirectory) {
    if (scheduler.isCancelled()) return false
    try {
      await scheduler.run('unlink', [targetPath])
    } catch (error) {
      if (error === DELETE_CANCELLED) return false
      recordDeleteFailure(task, targetPath, error, '删除')
      return false
    }
    task.deleted.push(targetPath)
    return true
  }
  let entries
  try {
    entries = await scheduler.run('readdir', [targetPath])
  } catch (error) {
    if (error === DELETE_CANCELLED) return false
    recordDeleteFailure(task, targetPath, error, '读取目录')
    return false
  }
  const children = (Array.isArray(entries) ? entries : []).map(entry => typeof entry === 'string' ? entry : entry?.filename)
    .filter(name => typeof name === 'string' && name && name !== '.' && name !== '..')
  const results = await Promise.all(children.map(name => removeRemoteNode(scheduler, task, joinMutationPath(targetPath, name))))
  if (scheduler.isCancelled()) return false
  if (results.some(ok => !ok)) {
    recordDeleteFailure(task, targetPath, Object.assign(new Error('目录内仍有未删除的项目'), { code: 'DIRECTORY_NOT_EMPTY' }), '删除目录')
    return false
  }
  if (scheduler.isCancelled()) return false
  try {
    await scheduler.run('rmdir', [targetPath])
  } catch (error) {
    if (error === DELETE_CANCELLED) return false
    recordDeleteFailure(task, targetPath, error, '删除目录')
    return false
  }
  task.deleted.push(targetPath)
  return true
}

async function runDeleteTask(connections, task) {
  task.status = 'running'
  task.startedAt = new Date().toISOString()
  const scheduler = createDeleteScheduler(task, SFTP_DELETE_CONCURRENCY)
  task.cancel = () => {
    if (task.status !== 'queued' && task.status !== 'running') return
    task.cancelRequested = true
    scheduler.cancel()
  }
  try {
    const client = requireClient(connections, task.sessionId)
    await withSftp(client, async sftp => {
      scheduler.setSftp(sftp)
      await Promise.all(task.targets.map(target => removeRemoteNode(scheduler, task, target)))
    })
  } catch (error) {
    if (error !== DELETE_CANCELLED) {
      for (const target of task.targets) if (!task.deleted.includes(target)) recordDeleteFailure(task, target, error, '删除')
    }
  } finally {
    scheduler.close()
    task.finishedAt = new Date().toISOString()
    task.status = task.cancelRequested ? 'cancelled' : task.failed.length ? 'failed' : 'completed'
    pruneDeleteJobs(connections)
  }
}

async function listFiles(connections, url, onBatch, signal) {
  const sessionId = url.searchParams.get('sessionId')
  const client = requireClient(connections, sessionId)
  const requested = normalizeRemotePath(url.searchParams.get('path'), '.')
  try {
    let published = false
    const emit = onBatch && ((batch, active) => { published = true; return onBatch(batch, active) })
    const raw = await withDirectorySftp(client, (sftp, active) => readDirectory(sftp, requested, emit, active), {
      signal, canRetry: () => !published,
    })
    return { ok: true, path: raw.path, parent: parentRemotePath(raw.path), entries: raw.entries }
  } catch (error) {
    throw fileListError(error, requested)
  }
}

async function streamFiles(connections, url, res, headers) {
  if (res.destroyed || res.writableEnded) return
  const controller = new AbortController()
  const { signal } = controller
  const abort = () => controller.abort()
  res.once('close', abort)
  res.once('error', abort)
  try {
    res.writeHead(200, {
      ...headers, 'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity',
    })
    res.flushHeaders?.()
    const sendBatch = async (batch, active) => {
      active.throwIfAborted()
      if (res.write(JSON.stringify(batch) + '\n') === false) await once(res, 'drain', { signal: active })
    }
    const { path, parent, entries } = await listFiles(connections, url, sendBatch, signal)
    if (!signal.aborted) res.end(JSON.stringify({ type: 'done', path, parent, entries }) + '\n')
  } catch (error) {
    if (!signal.aborted && !res.destroyed && !res.writableEnded) {
      res.end(JSON.stringify({ type: 'error', error: { code: error.code, message: error.message } }) + '\n')
    }
  } finally {
    res.off('close', abort)
    res.off('error', abort)
  }
}

export function execRemote(client, command, { sessionId, pendingExec, timeoutMs = 30000, maxBytes = 2 * 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    let done = false
    let stream
    const finish = (value, error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      pendingExec?.delete(job)
      if (error) reject(error)
      else resolve(value)
      if (error || value.timedOut) { try { stream?.close?.() } catch {} }
    }
    const job = { sessionId, cancel: () => finish(null, fail(409, 'NOT_CONNECTED', '会话已断开，远端执行已取消')) }
    pendingExec?.add(job)
    const timer = setTimeout(() => {
      finish({ stdout: '', stderr: '远端命令执行超时', code: null, timedOut: true, truncated: false })
    }, timeoutMs)
    timer.unref?.()
    try {
      releaseIdleDirectory(client)
      client.exec(command, (err, channel) => {
        if (done) { try { channel?.close?.() } catch {}; return }
        if (err) { finish(null, err); return }
        stream = channel
        const stdout = []
        const stderr = []
        let outBytes = 0
        let errBytes = 0
        let truncated = false
        channel.on('data', chunk => {
          if (outBytes + chunk.length > maxBytes) { truncated = true; const rest = maxBytes - outBytes; if (rest > 0) { stdout.push(chunk.subarray(0, rest)); outBytes += rest } return }
          stdout.push(chunk); outBytes += chunk.length
        })
        channel.stderr.on('data', chunk => {
          if (errBytes >= maxBytes) return
          const rest = maxBytes - errBytes
          stderr.push(chunk.length > rest ? chunk.subarray(0, rest) : chunk); errBytes += Math.min(rest, chunk.length)
        })
        channel.on('close', (code, signal) => {
          if (done) return
          finish({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code: code ?? null, signal: signal || null, timedOut: false, truncated })
        })
        channel.on('error', error => finish(null, error))
      })
    } catch (error) { finish(null, error) }
  })
}

const listing = new WeakSet()
const NETWORK_COMMAND = 'ss -tunapH 2>/dev/null || ss -tunap 2>/dev/null || netstat -tunap 2>/dev/null || netstat -an 2>/dev/null || true'

export function parseNetworkList(text) {
  const entries = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tokens = trimmed.split(/\s+/)
    if (/^(netid|proto|active|prot)/i.test(tokens[0])) continue
    const proto = tokens[0].toLowerCase()
    if (!/^(tcp|udp|raw|icmp)\d*$/.test(proto)) continue
    let local, remote, state, proc
    if (/^\d+$/.test(tokens[1] || '')) {
      // netstat: Proto Recv-Q Send-Q Local Foreign [State] [PID/Program]
      if (tokens.length < 6) continue
      local = tokens[3]; remote = tokens[4]
      if (tokens.length >= 7) { state = tokens[5]; proc = tokens.slice(6).join(' ') } else { state = ''; proc = tokens[5] }
    } else {
      // ss: Netid State Recv-Q Send-Q Local Peer [Process]
      if (tokens.length < 6) continue
      state = tokens[1]; local = tokens[4]; remote = tokens[5]; proc = tokens.slice(6).join(' ')
    }
    entries.push({ proto, local, remote, state: state || '', process: proc && proc !== '-' ? proc : '' })
    if (entries.length >= 200) break
  }
  return entries
}

async function readDownload(transfers, id, res) {
  if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TRANSFER_ID', '缺少传输 id')
  const file = transfers.downloadPath(id)
  const asciiName = String(file.name || 'download').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  await new Promise((resolve, reject) => {
    let started = false
    const stream = fs.createReadStream(file.path)
    stream.on('open', () => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': file.size ?? fs.statSync(file.path).size,
        'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name || 'download')}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      started = true
    })
    stream.on('error', error => { if (!started) reject(fail(500, 'DOWNLOAD_READ_FAILED', '下载文件读取失败：' + (error?.message || error))); else { try { res.destroy() } catch {} ; resolve() } })
    stream.on('end', () => { res.end(); resolve() })
    stream.pipe(res)
  })
}

export async function handleRemoteApi({ req, res, route, url, method, send, readJson, logger, connections, terminal, transfers, monitor, pendingExec, editor = null, openLocal = openLocalTarget }) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  if (route === '/monitor/system' || route === '/processes' || route === '/processes/detail') {
    if (method !== 'GET') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 GET')
    const sessionId = url.searchParams.get('sessionId')
    const client = requireExecClient(connections, sessionId)
    const list = route === '/processes'
    if (list && listing.has(client)) throw fail(409, 'PROCESS_BUSY', '正在读取进程列表，请稍后重试')
    const controller = new AbortController()
    const cancel = () => controller.abort(fail(499, 'REQUEST_ABORTED', '请求已中断'))
    const job = { sessionId, cancel: () => controller.abort(fail(409, 'NOT_CONNECTED', '会话已断开，远端执行已取消')) }
    pendingExec?.add(job)
    req.once?.('aborted', cancel)
    res.once?.('close', cancel)
    if (req.aborted || res.destroyed) cancel()
    try {
      controller.signal.throwIfAborted()
      let payload
      if (list) {
        listing.add(client)
        payload = await readProcessList(client, controller.signal)
      } else if (route === '/processes/detail') {
        const pid = url.searchParams.get('pid'), startTime = url.searchParams.get('startTime')
        if (!/^[1-9][0-9]{0,9}$/.test(pid) || Number(pid) > 2147483647 || !/^(0|[1-9][0-9]{0,19})$/.test(startTime)) {
          throw fail(400, 'INVALID_PROCESS', '进程身份无效，请刷新列表')
        }
        payload = { detail: await readProcessDetail(client, { pid: Number(pid), startTime }, controller.signal) }
      } else {
        payload = { info: await readSystemInfo(client, controller.signal) }
      }
      controller.signal.throwIfAborted()
      return send(res, 200, { ok: true, ...payload }), true
    } finally {
      if (list) listing.delete(client)
      pendingExec?.delete(job)
      req.off?.('aborted', cancel)
      res.off?.('close', cancel)
    }
  }
  if (route === '/terminal/cwd') {
    if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
    const body = await readJson(req, 4096)
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'sessionId' && key !== 'terminalId')) throw fail(400, 'INVALID_TERMINAL_OPTIONS', '终端选项必须是对象')
    if (typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 128) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
    if (typeof body.terminalId !== 'string' || !body.terminalId || body.terminalId.length > 128) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
    if (!terminal?.cwd) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
    requireClient(connections, body.sessionId)
    return send(res, 200, { ok: true, cwd: await terminal.cwd(body.sessionId, body.terminalId) }), true
  }
  if (['/files/scan', '/files/chmod', '/files/rename-many', '/files/move'].includes(route)) {
    if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
    const body = await readJson(req, 256 * 1024)
    const client = requireClient(connections, body.sessionId)
    const scan = route === '/files/scan'
    const write = !scan && (route === '/files/chmod' ? body.mode !== undefined
      : route === '/files/move' ? body.policy !== 'preview' : body.revision !== undefined)
    const action = scan ? scanRemote : route === '/files/chmod' ? chmodRemote
      : route === '/files/move' ? moveRemote : renameMany
    const controller = new AbortController()
    const cancel = () => controller.abort(fail(499, 'REQUEST_ABORTED', '请求已中止，请刷新核对远端状态'))
    const timer = setTimeout(() => controller.abort(fail(504, 'SFTP_TIMEOUT', '远端文件操作超时，请刷新核对远端状态')), scan ? 60000 : 180000)
    req.once?.('aborted', cancel)
    res.once?.('close', cancel)
    if (req.aborted || res.destroyed) cancel()
    const { signal } = controller
    try {
      const result = await withSftp(client, sftp => action(sftp, body, signal), { signal, write })
      return send(res, 200, { ok: true, ...result }), true
    } catch (error) {
      throw mutationError(error, scan ? '扫描' : '操作', body.dir || body.path || '/')
    } finally {
      clearTimeout(timer)
      req.off?.('aborted', cancel)
      res.off?.('close', cancel)
    }
  }
  if (route === '/files/view') {
    if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
    const body = await readJson(req, 16 * 1024)
    const input = validateFileViewRequest(body)
    const client = requireClient(connections, body.sessionId)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    req.once?.('aborted', cancel)
    res.once?.('close', cancel)
    if (req.aborted || res.destroyed) cancel()
    try {
      const result = await readRemoteFileView(client, input, { signal: controller.signal })
      return send(res, 200, { ok: true, ...result }), true
    } finally {
      req.off?.('aborted', cancel)
      res.off?.('close', cancel)
    }
  }
  // Live transfer conflict discovery, raw streaming staging and retry are method-specific operations, not GET reads.
  // Keep this dispatch before the GET/POST branches so PUT /transfers/upload-stage/file reaches the raw-body handler.
    if (route === '/transfers/clear-completed') {
      if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
      if (!transfers || typeof transfers.clearCompleted !== 'function') throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      const body = await readJson(req, 16 * 1024)
      return send(res, 200, { ok: true, ...transfers.clearCompleted(body) }), true
    }
    if (route === '/transfers/conflicts') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
      const body = await readJson(req, MAX_JSON_TRANSFER)
      if (typeof transfers.previewConflicts !== 'function') throw fail(503, 'CONFLICTS_UNAVAILABLE', '冲突预检服务不可用')
      return send(res, 200, { ok: true, ...(await transfers.previewConflicts(body)) }), true
    }
    if (route === '/transfers/upload-stage') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
      const body = await readJson(req, 4 * 1024 * 1024)
      if (typeof transfers.createUploadStage !== 'function') throw fail(503, 'UPLOAD_STAGE_UNAVAILABLE', '流式上传暂存服务不可用')
      return send(res, 201, { ok: true, stage: transfers.createUploadStage(body) }), true
    }
    if (route === '/transfers/upload-stage/file') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      if (method !== 'PUT' && method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 PUT')
      if (!/^application\/octet-stream(?:;|$)/i.test(String(req.headers?.['content-type'] || ''))) throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', '上传分块必须使用 application/octet-stream')
      const stageId = url.searchParams.get('stageId')
      const relativePath = url.searchParams.get('path')
      if (typeof transfers.writeStageFile !== 'function') throw fail(503, 'UPLOAD_STAGE_UNAVAILABLE', '流式上传暂存服务不可用')
      const result = await transfers.writeStageFile(stageId, relativePath, req)
      return send(res, 200, { ok: true, ...result }), true
    }
    if (route === '/transfers/upload-stage/commit') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
      const body = await readJson(req, 16 * 1024)
      const queued = transfers.commitUploadStage(body.stageId, { conflictPolicy: body.conflictPolicy ?? body.policy })
      return send(res, 200, { ok: true, transfer: queued[0], transfers: queued }), true
    }
    if (route === '/transfers/upload-stage/abort') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      if (method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', '请使用 POST')
      const body = await readJson(req, 16 * 1024)
      return send(res, 200, { ok: true, ...transfers.abortUploadStage(body.stageId) }), true
    }
  if (method === 'GET') {
    if (route === '/terminal/stream') {
      const id = url.searchParams.get('id') || url.searchParams.get('terminalId')
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
      terminal.snapshot(id)
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity' })
      res.flushHeaders?.()
      res.write('retry: 1500\n: shelldock terminal stream\n\n')
      let closed = false
      let unsubscribe = () => {}
      const cleanup = () => { if (closed) return; closed = true; clearInterval(heartbeat); try { unsubscribe() } catch {} ; res.removeListener('close', cleanup); req.removeListener('close', cleanup) }
      const heartbeat = setInterval(() => { try { if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n') } catch { cleanup() } }, 15000)
      heartbeat.unref?.()
      res.on('close', cleanup); req.on('close', cleanup); res.on('error', cleanup)
      unsubscribe = terminal.subscribe(id, frame => {
        if (closed) return
        try { res.write(`event: ${frame.type || 'message'}\ndata: ${JSON.stringify(frame)}\n\n`) } catch { cleanup() }
      }, { replay: true, ready: true, submitted: true })
      if (closed) unsubscribe()
      return true
    }
    if (route === '/terminal/list') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const sessionId = url.searchParams.get('sessionId')
      return send(res, 200, { ok: true, terminals: terminal.list(sessionId || undefined) }), true
    }
    if (route === '/terminal/snapshot') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const id = url.searchParams.get('id') || url.searchParams.get('terminalId')
      if (!id) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
      const snapshot = terminal.snapshot(id)
      const detail = snapshot.state === 'closed' && typeof terminal.closeDetail === 'function' ? terminal.closeDetail(id) : null
      return send(res, 200, { ok: true, ...snapshot, ...(detail || {}) }), true
    }
    if (route === '/files/list') {
      if (url.searchParams.get('stream') === '1') await streamFiles(connections, url, res, headers)
      else send(res, 200, await listFiles(connections, url))
      return true
    }
    if (route === '/files/delete-status') {
      const sessionId = url.searchParams.get('sessionId')
      if (typeof sessionId !== 'string' || !sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
      const taskId = url.searchParams.get('taskId')
      if (typeof taskId !== 'string' || !taskId) throw fail(400, 'INVALID_DELETE_TASK_ID', '缺少删除任务 id')
      const task = deleteJobsFor(connections)?.get(taskId)
      if (!task || task.sessionId !== sessionId) throw fail(404, 'DELETE_TASK_NOT_FOUND', '删除任务不存在或不属于该会话')
      return send(res, 200, { ok: true, task: snapshotDeleteTask(task) }), true
    }
    if (route === '/transfers/list') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      return send(res, 200, { ok: true, transfers: transfers.list() }), true
    }
    if (route === '/transfers/preferences') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      return send(res, 200, { ok: true, preferences: transfers.getDownloadPreferences() }), true
    }
    if (route === '/transfers/download') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      await readDownload(transfers, url.searchParams.get('id'), res)
      return true
    }
    if (route === '/editor/list') {
      if (!editor) throw fail(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务不可用')
      const sessionId = url.searchParams.get('sessionId')
      if (typeof sessionId !== 'string' || !sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
      return send(res, 200, { ok: true, sessions: editor.list({ sessionId }) }), true
    }
    if (route === '/monitor/sample') {
      const sessionId = url.searchParams.get('sessionId')
      requireExecClient(connections, sessionId)
      if (!monitor) throw fail(503, 'MONITOR_UNAVAILABLE', '监控服务不可用')
      const sample = await monitor.sample(sessionId)
      return send(res, 200, { ok: true, sample }), true
    }
    if (route === '/network') {
      const sessionId = url.searchParams.get('sessionId')
      const client = requireExecClient(connections, sessionId)
      const result = await execRemote(client, NETWORK_COMMAND, { sessionId, pendingExec, timeoutMs: 15000 })
      if (result.timedOut) throw fail(504, 'REMOTE_EXEC_TIMEOUT', '远端命令执行超时')
      const entries = parseNetworkList(result.stdout)
      return send(res, 200, { ok: true, entries, sampledAt: new Date().toISOString() }), true
    }
    return false
  }
  if (method === 'POST') {
    if (route === '/files/create') {
      const body = await readJson(req, 64 * 1024)
      const client = requireClient(connections, body.sessionId)
      const dir = normalizeMutationDir(body.dir)
      const name = validateMutationName(body.name)
      if (body.kind !== 'file' && body.kind !== 'directory') throw fail(400, 'INVALID_KIND', 'kind 必须是 file 或 directory')
      const full = await createRemoteEntry(client, { dir, name, kind: body.kind })
      return send(res, 200, { ok: true, dir, name, kind: body.kind, path: full }), true
    }
    if (route === '/files/rename') {
      const body = await readJson(req, 64 * 1024)
      const client = requireClient(connections, body.sessionId)
      const dir = normalizeMutationDir(body.dir)
      const oldName = validateMutationName(body.oldName)
      const newName = validateMutationName(body.newName)
      const result = await renameRemoteEntry(client, { dir, oldName, newName })
      return send(res, 200, { ok: true, unchanged: result.unchanged, dir, oldName, newName, from: result.from, to: result.to }), true
    }
    if (route === '/files/delete') {
      const body = await readJson(req, 64 * 1024)
      requireClient(connections, body.sessionId)
      const dir = normalizeMutationDir(body.dir)
      if (!Array.isArray(body.names) || !body.names.length) throw fail(400, 'INVALID_NAMES', '至少需要一个要删除的项目名称')
      if (body.names.length > MAX_DELETE_NAMES) throw fail(400, 'INVALID_NAMES', `一次最多删除 ${MAX_DELETE_NAMES} 个远端项目`)
      const names = []
      const seen = new Set()
      for (const raw of body.names) {
        const name = validateMutationName(raw)
        if (seen.has(name)) continue
        seen.add(name)
        names.push(name)
      }
      const targets = names.map(name => joinMutationPath(dir, name))
      const task = {
        id: randomUUID(), sessionId: body.sessionId, dir, names, targets,
        status: 'queued', cancelRequested: false, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
        deleted: [], failed: [], stats: { active: 0, maxActive: 0, operations: 0 },
      }
      deleteJobsFor(connections, true).set(task.id, task)
      runDeleteTask(connections, task).catch(() => {})
      return send(res, 200, { ok: true, task: snapshotDeleteTask(task) }), true
    }
    if (route === '/files/delete-cancel') {
      const body = await readJson(req, 16 * 1024)
      if (typeof body.sessionId !== 'string' || !body.sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
      if (typeof body.taskId !== 'string' || !body.taskId) throw fail(400, 'INVALID_DELETE_TASK_ID', '缺少删除任务 id')
      const task = deleteJobsFor(connections)?.get(body.taskId)
      if (!task || task.sessionId !== body.sessionId) throw fail(404, 'DELETE_TASK_NOT_FOUND', '删除任务不存在或不属于该会话')
      if (typeof task.cancel === 'function') task.cancel()
      return send(res, 200, { ok: true, task: snapshotDeleteTask(task) }), true
    }
    if (route === '/terminal/create') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const body = await readJson(req, 16 * 1024)
      const sessionId = body.sessionId
      if (typeof sessionId !== 'string' || !sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
      const options = {}
      for (const key of ['cols', 'rows', 'encoding', 'term', 'backspace']) if (body[key] !== undefined) options[key] = body[key]
      const created = terminal.create(sessionId, options)
      const detail = created.state === 'closed' ? terminal.closeDetail(created.terminalId) : null
      return send(res, 200, { ok: true, terminal: detail ? { ...created, ...detail } : created }), true
    }
    if (route === '/terminal/input') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const body = await readJson(req, 64 * 1024)
      const id = body.terminalId || body.id
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
      if (typeof body.data !== 'string') throw fail(400, 'INVALID_TERMINAL_INPUT', '终端输入必须是字符串')
      terminal.input(id, body.data, body.rawMouse === true)
      return send(res, 200, { ok: true }), true
    }
    if (route === '/terminal/resize') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const body = await readJson(req, 16 * 1024)
      const id = body.terminalId || body.id
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
      return send(res, 200, { ok: true, terminal: terminal.resize(id, body.cols, body.rows) }), true
    }
    if (route === '/terminal/close') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const body = await readJson(req, 16 * 1024)
      const id = body.terminalId || body.id
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
      return send(res, 200, { ok: true, terminal: terminal.close(id, 'closed') }), true
    }
    if (route === '/transfers/upload') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      const body = await readJson(req, MAX_TRANSFER_BODY)
      const data = decodeBase64(body.dataBase64)
      if (data.length > MAX_TRANSFER_BYTES) throw fail(413, 'TRANSFER_TOO_LARGE', '上传文件超过 32 MiB 上限')
      const remoteDir = typeof body.remoteDir === 'string' && body.remoteDir ? body.remoteDir : '.'
      const transfer = transfers.enqueueUpload({ sessionId: body.sessionId, name: body.name, data, remoteDir })
      return send(res, 200, { ok: true, transfer }), true
    }
    if (route === '/transfers/download') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      const body = await readJson(req, 16 * 1024)
      const args = { sessionId: body.sessionId, remotePath: body.remotePath }
      if (body.name !== undefined && body.name !== null) args.name = body.name
      if (body.destinationDir !== undefined) args.destinationDir = body.destinationDir
      if (body.conflictPolicy !== undefined) args.conflictPolicy = body.conflictPolicy
      else if (body.policy !== undefined) args.policy = body.policy
      if (body.requiresPolicy === false) args.requiresPolicy = false
      const transfer = transfers.enqueueDownload(args)
      return send(res, 200, { ok: true, transfer }), true
    }
    if (route === '/transfers/local-open') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      const body = await readJson(req, 16 * 1024)
      const id = body.id || body.transferId
      const action = body.action || 'open'
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TRANSFER_ID', '缺少传输 id')
      if (!['open', 'reveal'].includes(action)) throw fail(400, 'INVALID_OPEN_ACTION', '仅支持打开或定位已完成的下载')
      const target = transfers.localTarget(id)
      const launched = await openLocal(target.path, action)
      return send(res, 200, { ok: true, launched: true, action, target }), true
    }
    if (route === '/transfers/cancel') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      const body = await readJson(req, 16 * 1024)
      const id = body.id || body.transferId
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TRANSFER_ID', '缺少传输 id')
      return send(res, 200, { ok: true, ...transfers.cancel(id) }), true
    }
    if (route === '/transfers/retry') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      const body = await readJson(req, 16 * 1024)
      const id = body.id || body.transferId
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TRANSFER_ID', '缺少传输 id')
      if (body.conflictPolicy !== undefined) return send(res, 200, { ok: true, transfer: await transfers.retry(id, { conflictPolicy: body.conflictPolicy }) }), true
      return send(res, 200, { ok: true, transfer: await transfers.retry(id) }), true
    }
    if (route === '/editor/open') {
      if (!editor) throw fail(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务不可用')
      const body = await readJson(req, 16 * 1024)
      if (typeof body.sessionId !== 'string' || !body.sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
      if (typeof body.path !== 'string' || !body.path || body.path.length > 4096 || body.path.includes('\0') || !body.path.startsWith('/') || body.path.endsWith('/')) {
        throw fail(400, 'INVALID_PATH', 'path 必须是以 / 开头且不以 / 结尾的远端普通文件绝对路径')
      }
      const result = await editor.open({ sessionId: body.sessionId, path: body.path, linkTarget: body.linkTarget })
      return send(res, 200, { ok: true, session: result.session, reused: result.reused === true }), true
    }
    if (route === '/editor/action') {
      if (!editor) throw fail(503, 'EDITOR_UNAVAILABLE', '外部编辑器服务不可用')
      const body = await readJson(req, 16 * 1024)
      if (typeof body.id !== 'string' || !body.id) throw fail(400, 'INVALID_EDITOR_SESSION_ID', '缺少外部编辑器会话 id')
      if (typeof body.action !== 'string' || !body.action) throw fail(400, 'INVALID_EDITOR_ACTION', '缺少外部编辑器动作')
      const session = await editor.act({ id: body.id, action: body.action, confirm: body.confirm === true, conflictToken: body.conflictToken, backupId: body.backupId, expectedSha: body.expectedSha, discard: body.discard === true })
      return send(res, 200, { ok: true, session }), true
    }
    if (route === '/commands/run') {
      // The command limit is in UTF-16 units, not in escaped JSON bytes.
      const body = await readJson(req, MAX_COMMAND * 6 + 1024)
      if (typeof body.command !== 'string' || !body.command.trim()) throw fail(400, 'INVALID_COMMAND', '命令不能为空')
      const client = requireExecClient(connections, body.sessionId)
      if (body.command.length > MAX_COMMAND) throw fail(400, 'INVALID_COMMAND', '命令超过 16 KiB 上限')
      if (body.terminalId !== undefined && body.terminalId !== null) {
        if (typeof body.terminalId !== 'string' || !body.terminalId) throw fail(400, 'INVALID_TERMINAL_ID', '缺少有效的终端分屏 id')
        const info = typeof terminal?.describe === 'function' ? terminal.describe(body.terminalId) : null
        if (!info || info.sessionId !== body.sessionId) throw fail(409, 'TERMINAL_MISMATCH', '焦点分屏不属于当前 SSH 会话，命令未发送')
        if (info.state !== 'open') throw fail(409, 'TERMINAL_CLOSED', '焦点分屏已关闭，命令未发送')
        const lines = body.command.replace(/\r\n?|\n/g, '\r')
        terminal.input(info.terminalId, lines + (body.appendReturn === false ? '' : '\r'))
        return send(res, 200, { ok: true, routed: 'pane', terminalId: info.terminalId, code: 0, stdout: '', stderr: '' }), true
      }
      if (body.appendReturn === false) throw fail(409, 'TERMINAL_NOT_READY', '末行不回车需要就绪的交互终端，命令未发送')
      const result = await execRemote(client, body.command, { sessionId: body.sessionId, pendingExec })
      return send(res, 200, { ok: true, ...result }), true
    }
    return false
  }
  return false
}
