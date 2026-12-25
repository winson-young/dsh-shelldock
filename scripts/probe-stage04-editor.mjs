// Stage 04.0 technical probe entry. This is an offline CLI spike, not an HTTP route or a user-facing feature.
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { parseArgs } from 'node:util'
import ssh2 from 'ssh2'
import { createTransferService } from '../src/host/transfers.js'
import {
  EXTERNAL_EDITOR_PROBE_VERSION, DEFAULT_SAVE_TIMEOUT_MS, DEFAULT_POLL_MS, DEFAULT_SETTLE_MS,
  fileFingerprint, createEditableCopy, buildEditorInvocation, launchExternalEditor, waitForStableSave, removeEditableDirectory,
} from '../src/host/external-editor-probe.js'

const { Server: SshServer, Client: SshClient, utils: sshUtils } = ssh2
const { OPEN_MODE, STATUS_CODE } = sshUtils.sftp
const USERNAME = 'tester'
const PASSWORD = 'probe-loopback-only-04'
const SESSION_ID = 'stage040-probe-session'
const REMOTE_DIR = '/home/tester/notes'
const REMOTE_NAME = '发布说明 04.0.txt'
const REMOTE_PATH = REMOTE_DIR + '/' + REMOTE_NAME
const INITIAL_TEXT = 'ShellDock Stage 04.0 外置编辑器探针\n原始远端内容 v1。\n'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
const coded = (code, message) => Object.assign(new Error(message), { code })

function parsePositive(value, fallback, label) {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number <= 0) throw coded('PROBE_INVALID_ARGUMENT', label + ' 必须是正整数')
  return number
}

function insideDirectory(filePath, directory) {
  const relative = path.relative(path.resolve(directory), path.resolve(filePath))
  return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)
}

/** A real loopback SSH/SFTP endpoint with an in-memory remote tree. It is a fixture, not a production host. */
async function startLoopbackSftp(initialPath, initialBytes) {
  const files = new Map([[initialPath, Buffer.from(initialBytes)]])
  const dirs = new Set(['/'])
  for (let at = path.posix.dirname(initialPath); at !== '/'; at = path.posix.dirname(at)) dirs.add(at)
  const handles = new Map(); let nextHandle = 1; const clients = new Set()
  const state = { sftpSessions: 0, opens: 0, reads: 0, readBytes: 0, maxReadLength: 0, writes: 0, writeBytes: 0, maxWriteLength: 0, renames: 0, removes: 0 }
  const resolvePath = raw => { const value = String(raw); return path.posix.resolve(value.startsWith('/') ? value : path.posix.join('/home/tester', value)) }
  const attrs = filePath => files.has(filePath) ? { mode: 0o100644, uid: 1000, gid: 1000, size: files.get(filePath).length, atime: 1700000000, mtime: 1700000000 }
    : dirs.has(filePath) ? { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 } : null
  const mkHandle = value => { const handle = Buffer.alloc(4); handle.writeUInt32BE(nextHandle++, 0); handles.set(handle.toString('hex'), value); return handle }
  function attachSftp(sftp) {
    state.sftpSessions += 1
    const get = handle => handles.get(Buffer.from(handle).toString('hex'))
    const absent = reqid => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    const sendAttrs = (reqid, filePath) => { const value = attrs(filePath); if (value) sftp.attrs(reqid, value); else absent(reqid) }
    sftp.on('OPEN', (reqid, raw, flags) => {
      const remote = resolvePath(raw); state.opens += 1
      const writing = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC | OPEN_MODE.EXCL))
      if (writing) {
        if (dirs.has(remote)) return sftp.status(reqid, STATUS_CODE.FAILURE)
        if ((flags & OPEN_MODE.EXCL) && files.has(remote)) return sftp.status(reqid, STATUS_CODE.FAILURE)
        if (!dirs.has(path.posix.dirname(remote))) return absent(reqid)
        if (!files.has(remote)) { if (!(flags & OPEN_MODE.CREAT)) return absent(reqid); files.set(remote, Buffer.alloc(0)) }
        else if (flags & (OPEN_MODE.TRUNC | OPEN_MODE.CREAT)) files.set(remote, Buffer.alloc(0))
        return sftp.handle(reqid, mkHandle({ path: remote, readable: false, writable: true }))
      }
      if (!files.has(remote)) return absent(reqid)
      sftp.handle(reqid, mkHandle({ path: remote, readable: true, writable: false }))
    })
    sftp.on('READ', (reqid, handle, offset, length) => {
      const h = get(handle); const data = h && h.readable ? files.get(h.path) : null
      if (!data) return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (offset >= data.length) return sftp.status(reqid, STATUS_CODE.EOF)
      const piece = data.subarray(offset, offset + length)
      state.reads += 1; state.readBytes += piece.length; state.maxReadLength = Math.max(state.maxReadLength, piece.length)
      sftp.data(reqid, piece)
    })
    sftp.on('WRITE', (reqid, handle, offset, data) => {
      const h = get(handle); if (!h || !h.writable) return sftp.status(reqid, STATUS_CODE.FAILURE)
      const old = files.get(h.path) || Buffer.alloc(0); const end = offset + data.length; const next = Buffer.alloc(Math.max(old.length, end)); old.copy(next); data.copy(next, offset); files.set(h.path, next)
      state.writes += 1; state.writeBytes += data.length; state.maxWriteLength = Math.max(state.maxWriteLength, data.length)
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('CLOSE', (reqid, handle) => { handles.delete(Buffer.from(handle).toString('hex')); sftp.status(reqid, STATUS_CODE.OK) })
    sftp.on('LSTAT', (reqid, raw) => sendAttrs(reqid, resolvePath(raw)))
    sftp.on('STAT', (reqid, raw) => sendAttrs(reqid, resolvePath(raw)))
    sftp.on('FSTAT', (reqid, handle) => { const h = get(handle); if (h) sendAttrs(reqid, h.path); else sftp.status(reqid, STATUS_CODE.FAILURE) })
    sftp.on('REALPATH', (reqid, raw) => { const remote = resolvePath(raw); sftp.name(reqid, [{ filename: remote, longname: remote, attrs: attrs(remote) || undefined }]) })
    sftp.on('RENAME', (reqid, rawFrom, rawTo) => {
      const from = resolvePath(rawFrom), to = resolvePath(rawTo)
      if (!files.has(from) || files.has(to) || dirs.has(to) || !dirs.has(path.posix.dirname(to))) return sftp.status(reqid, STATUS_CODE.FAILURE)
      files.set(to, files.get(from)); files.delete(from); state.renames += 1; sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('REMOVE', (reqid, raw) => { const target = resolvePath(raw); if (!files.has(target)) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE); files.delete(target); state.removes += 1; sftp.status(reqid, STATUS_CODE.OK) })
    sftp.on('SETSTAT', reqid => sftp.status(reqid, STATUS_CODE.OK))
    sftp.on('OPENDIR', (reqid, raw) => { const remote = resolvePath(raw); if (!dirs.has(remote)) return absent(reqid); sftp.handle(reqid, mkHandle({ path: remote, dir: true, done: false })) })
    sftp.on('READDIR', (reqid, handle) => {
      const h = get(handle); if (!h || !h.dir) return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.done) return sftp.status(reqid, STATUS_CODE.EOF); h.done = true
      const names = new Set(['.', '..'])
      for (const item of [...dirs, ...files.keys()]) if (item !== h.path && path.posix.dirname(item) === h.path) names.add(path.posix.basename(item))
      sftp.name(reqid, [...names].map(name => { const full = name === '.' ? h.path : name === '..' ? path.posix.dirname(h.path) : path.posix.join(h.path, name); return { filename: name, longname: name, attrs: attrs(full) || undefined } }))
    })
    sftp.on('error', () => {})
  }
  const hostKey = sshUtils.generateKeyPairSync('rsa', { bits: 2048 }).private
  const sshServer = new SshServer({ hostKeys: [hostKey] }, client => {
    clients.add(client); client.on('close', () => clients.delete(client)); client.on('error', () => {})
    client.on('authentication', ctx => { if (ctx.method === 'password' && ctx.username === USERNAME && ctx.password === PASSWORD) ctx.accept(); else ctx.reject(['password']) })
    client.on('ready', () => { client.on('session', accept => { const session = accept(); session.on('sftp', acceptSftp => attachSftp(acceptSftp())) }) })
  })
  sshServer.on('error', () => {})
  await new Promise((resolve, reject) => { sshServer.once('error', reject); sshServer.listen(0, '127.0.0.1', resolve) })
  return {
    port: sshServer.address().port, state,
    async close() { for (const client of clients) { try { client.end() } catch {} } await new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } }) },
  }
}

function connectSsh(port) {
  return new Promise((resolve, reject) => {
    const client = new SshClient(); let settled = false
    client.on('error', error => { if (!settled) { settled = true; reject(error) } })
    client.once('ready', () => { settled = true; resolve(client) })
    try { client.connect({ host: '127.0.0.1', port, username: USERNAME, password: PASSWORD, readyTimeout: 5000 }) }
    catch (error) { reject(error) }
  })
}

function openSftp(client) { return new Promise((resolve, reject) => client.sftp((error, channel) => error ? reject(error) : resolve(channel))) }
async function readRemoteText(client, remotePath) {
  const sftp = await openSftp(client)
  let handle = null
  try {
    handle = await new Promise((resolve, reject) => sftp.open(remotePath, 'r', (error, value) => error ? reject(error) : resolve(value)))
    const chunks = []; let offset = 0
    for (;;) {
      const result = await new Promise((resolve, reject) => sftp.read(handle, Buffer.alloc(64 * 1024), 0, 64 * 1024, offset, (error, bytesRead, buffer) => error ? reject(error) : resolve({ bytesRead, buffer })))
      if (!result.bytesRead) break
      chunks.push(Buffer.from(result.buffer.subarray(0, result.bytesRead))); offset += result.bytesRead
    }
    const value = Buffer.concat(chunks)
    return { size: value.length, sha256: sha256(value), bytes: value }
  } finally {
    if (handle !== null) await new Promise(resolve => sftp.close(handle, () => resolve()))
    try { sftp.end() } catch {}
  }
}

async function waitForTransfer(service, id, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const task = service.get(id)
    if (['done', 'failed', 'cancelled'].includes(task.state)) return task
    if (Date.now() >= deadline) throw coded('PROBE_TRANSFER_TIMEOUT', label + ' 未在期限内结束')
    await sleep(15)
  }
}

function event(name, details) { console.log('STAGE040_EVENT ' + JSON.stringify({ event: name, at: new Date().toISOString(), ...details })) }

let values
try {
  ({ values } = parseArgs({ options: {
    editor: { type: 'string' }, 'editor-arg': { type: 'string', multiple: true }, timeout: { type: 'string' }, poll: { type: 'string' }, settle: { type: 'string' }, report: { type: 'string' },
  }, allowPositionals: false }))
  values.timeout = parsePositive(values.timeout, DEFAULT_SAVE_TIMEOUT_MS, '--timeout')
  values.poll = parsePositive(values.poll, DEFAULT_POLL_MS, '--poll')
  values.settle = parsePositive(values.settle, DEFAULT_SETTLE_MS, '--settle')
  if (values.editor !== undefined && !values.editor.trim()) throw coded('PROBE_INVALID_ARGUMENT', '--editor 不能为空')
  if (values.report !== undefined && !values.report.trim()) throw coded('PROBE_INVALID_ARGUMENT', '--report 不能为空')
} catch (error) { console.error('STAGE040_ARGUMENT_ERROR ' + (error?.message || error)); process.exitCode = 2; values = null }

if (values) {
  const startedAt = new Date().toISOString(); const beginMs = Date.now()
  const reportPath = values.report ? path.resolve(values.report) : null
  const report = {
    probe: EXTERNAL_EDITOR_PROBE_VERSION, ok: false, startedAt, finishedAt: null,
    host: {
      platform: process.platform, arch: process.arch, release: os.release(), node: process.versions.node, electron: process.versions.electron || null, chrome: process.versions.chrome || null,
      runtime: process.versions.electron ? 'installed-dsh-electron-as-node' : 'standalone-node', executable: path.basename(process.execPath),
    },
    scope: { loopbackSftpOnly: true, wiredIntoLiveDshOrUi: false, originalEditAcClaimed: false, tempCopyRetained: false },
    editor: null, remote: null, steps: {}, cleanup: null, error: null,
  }
  let fixture = null, sshClient = null, transfers = null, editable = null, root = null, launch = null, saved = null; let ok = false
  try {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'shelldock-editor-probe-'))
    const serviceTemp = path.join(root, 'transfer-service'); await fsp.mkdir(serviceTemp, { recursive: true, mode: 0o700 })
    fixture = await startLoopbackSftp(REMOTE_PATH, INITIAL_TEXT)
    report.remote = { mode: 'ssh2-loopback-sftp-fixture', path: REMOTE_PATH, baseline: { size: Buffer.byteLength(INITIAL_TEXT), sha256: sha256(Buffer.from(INITIAL_TEXT)) } }
    event('loopback-ready', { port: fixture.port, remotePath: REMOTE_PATH, fixtureOnly: true })
    sshClient = await connectSsh(fixture.port)
    const connections = { getSessionClient(sessionId) { if (sessionId !== SESSION_ID) return null; return { destroyed: false, sftp(callback) { try { sshClient.sftp(callback) } catch (error) { callback(error) } } } } }
    transfers = createTransferService({ connections, tempDir: serviceTemp }); transfers.setConcurrency(1)
    const remoteBefore = await readRemoteText(sshClient, REMOTE_PATH)
    if (remoteBefore.sha256 !== report.remote.baseline.sha256) throw coded('PROBE_BASELINE_MISMATCH', '下载前远端内容与预定基线不符')
    const downloadStarted = Date.now()
    const queuedDownload = transfers.enqueueDownload({ sessionId: SESSION_ID, remotePath: REMOTE_PATH })
    const downloaded = await waitForTransfer(transfers, queuedDownload.id, '下载原远端文本')
    if (downloaded.state !== 'done') throw coded('PROBE_DOWNLOAD_FAILED', '流式下载未完成：' + (downloaded.error?.message || downloaded.state))
    const privateCopy = transfers.downloadPath(downloaded.id).path
    const downloadFingerprint = await fileFingerprint(privateCopy)
    if (downloadFingerprint.sha256 !== report.remote.baseline.sha256) throw coded('PROBE_DOWNLOAD_MISMATCH', '下载副本哈希与原远端不符')
    report.steps.streamDownload = { state: downloaded.state, transferred: downloaded.transferred, chunks: downloaded.chunks, chunkBytes: downloaded.chunkBytes, elapsedMs: Date.now() - downloadStarted }
    editable = await createEditableCopy({ sourcePath: privateCopy, filename: REMOTE_NAME, parentDir: root })
    if (!insideDirectory(editable.path, root)) throw coded('PROBE_TEMP_OUTSIDE_ROOT', '临时副本没有落在探针临时根目录')
    const baseline = await fileFingerprint(editable.path)
    if (baseline.sha256 !== downloadFingerprint.sha256) throw coded('PROBE_COPY_MISMATCH', '可编辑副本与下载内容不一致')
    report.steps.editableCopy = { filename: REMOTE_NAME, size: baseline.size, sha256: baseline.sha256, underProbeTempRoot: true, sourceContentsPreserved: true }
    const invocation = buildEditorInvocation({ editor: values.editor ?? null, args: values['editor-arg'] ?? [], filePath: editable.path, env: process.env })
    report.editor = { kind: values.editor ? 'configured-program' : process.env.SHELLDOCK_EXTERNAL_EDITOR ? 'configured-program-env' : 'os-default-notepad', command: invocation.command, argumentCount: invocation.args.length, placeholderExpanded: invocation.args.some(arg => arg === editable.path), pid: null, launchedAt: null }
    launch = await launchExternalEditor(invocation, { env: process.env })
    report.editor.pid = launch.pid; report.editor.launchedAt = new Date(launch.launchedAt).toISOString()
    event('editor-launched', { editorKind: report.editor.kind, command: invocation.command, pid: launch.pid, timeoutMs: values.timeout, pollMs: values.poll, settleMs: values.settle, editableName: REMOTE_NAME })
    event('waiting-for-save', { timeoutMs: values.timeout })
    const waitStarted = Date.now()
    saved = await waitForStableSave({ filePath: editable.path, baseline, timeoutMs: values.timeout, pollMs: values.poll, settleMs: values.settle })
    report.steps.saveDetection = { status: saved.status, observations: saved.observations, changedObservations: saved.changedObservations, waitedMs: saved.waitedMs, settleWaitMs: saved.settleWaitMs ?? null, firstChangedAt: saved.firstChangedAt ? new Date(saved.firstChangedAt).toISOString() : null, savedSize: saved.fingerprint?.size ?? null, savedSha256: saved.fingerprint?.sha256 ?? null }
    if (saved.status !== 'saved') throw coded(saved.status === 'timed-out' ? 'PROBE_SAVE_TIMEOUT' : 'PROBE_SAVE_CANCELLED', saved.status === 'timed-out' ? '等待外部编辑器保存超时；未回传任何内容' : '保存观测已取消；未回传任何内容')
    event('save-detected', { savedSize: saved.fingerprint.size, savedSha256: saved.fingerprint.sha256, waitedMs: Date.now() - waitStarted })
    const beforeUpload = await readRemoteText(sshClient, REMOTE_PATH)
    if (beforeUpload.sha256 !== report.remote.baseline.sha256) {
      report.steps.writeback = { status: 'conflict-skipped', reason: '远端在编辑期间已变；未提交上传', remoteSha256: beforeUpload.sha256 }; throw coded('PROBE_REMOTE_CONFLICT', '远端在原副本打开后发生变化；探针未回传，保留远端内容')
    }
    report.steps.writeback = { status: 'uploading', policy: 'overwrite-after-unchanged-check', baselineUnchangedBeforeStage: true, atomicCompareAndSwap: false }
    const manifest = [{ path: REMOTE_NAME, kind: 'file', size: saved.fingerprint.size }]
    const stage = transfers.createUploadStage({ sessionId: SESSION_ID, remoteDir: REMOTE_DIR, manifest })
    await transfers.writeStageFile(stage.id, REMOTE_NAME, fs.createReadStream(editable.path))
    const [queuedUpload] = transfers.commitUploadStage(stage.id, { conflictPolicy: 'overwrite' })
    const uploaded = await waitForTransfer(transfers, queuedUpload.id, '回传保存后的临时副本')
    if (uploaded.state !== 'done') throw coded('PROBE_UPLOAD_FAILED', '流式回传未完成：' + (uploaded.error?.message || uploaded.state))
    const remoteAfter = await readRemoteText(sshClient, REMOTE_PATH)
    const matchesSaved = remoteAfter.sha256 === saved.fingerprint.sha256 && remoteAfter.size === saved.fingerprint.size
    report.steps.writeback = { ...report.steps.writeback, status: matchesSaved ? 'done-verified' : 'verification-failed', taskState: uploaded.state, transferred: uploaded.transferred, chunks: uploaded.chunks, chunkBytes: uploaded.chunkBytes, serverReportedWrites: fixture.state.writes, serverReportedMaxWriteLength: fixture.state.maxWriteLength, remoteSize: remoteAfter.size, remoteSha256: remoteAfter.sha256, matchesSavedCopy: matchesSaved }
    if (!matchesSaved) throw coded('PROBE_REMOTE_MISMATCH', '回传结束后重新读取的远端内容与保存副本不一致')
    report.steps.remoteReadback = { changedFromBaseline: remoteAfter.sha256 !== report.remote.baseline.sha256, matchesSavedCopy: true }
    report.ok = true; ok = true
    event('writeback-verified', { remoteSha256: remoteAfter.sha256, remoteSize: remoteAfter.size, chunks: uploaded.chunks, sftpSessions: fixture.state.sftpSessions })
  } catch (error) {
    report.error = { name: error?.name || 'Error', code: error?.code || 'PROBE_FAILED', message: error?.message || String(error) }
    event('probe-error', report.error)
  } finally {
    let serviceDisposed = false
    try { if (transfers) { await transfers.dispose(); serviceDisposed = true } } catch (error) { report.error = report.error || { code: 'PROBE_SERVICE_CLEANUP_FAILED', message: error?.message || String(error) }; ok = false }
    try { if (sshClient) sshClient.end() } catch {}
    try { if (fixture) await fixture.close() } catch {}
    const cleanup = { serviceDisposed, editableDirectoryRemoved: null, probeRootRemoved: null, editorProcessStillOpenMayLockCopy: false }
    if (root) {
      const removal = await removeEditableDirectory(root); cleanup.probeRootRemoved = removal.removed; cleanup.editableDirectoryRemoved = removal.removed
      if (!removal.removed) { cleanup.editorProcessStillOpenMayLockCopy = true; cleanup.cleanupError = removal.error }
    }
    report.cleanup = cleanup; report.finishedAt = new Date().toISOString(); report.elapsedMs = Date.now() - beginMs; report.ok = ok && report.error === null
    if (reportPath) { try { await fsp.writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8') } catch (error) { console.error('STAGE040_REPORT_ERROR ' + (error?.message || error)); report.ok = false } }
    console.log('STAGE040_RESULT ' + JSON.stringify({ ok: report.ok, reportPath, editor: report.editor?.kind, save: report.steps.saveDetection?.status || null, writeback: report.steps.writeback?.status || null, cleanup: report.cleanup, elapsedMs: report.elapsedMs, error: report.error }))
    process.exitCode = report.ok ? 0 : 1
  }
}
