/** Authenticated remote-session endpoints: terminals, SFTP transfers, monitoring, files and quick remote exec. */
import fs from 'node:fs'
import path from 'node:path'

export const MAX_TRANSFER_BYTES = 32 * 1024 * 1024
const MAX_TRANSFER_BODY = Math.ceil(MAX_TRANSFER_BYTES * 4 / 3) + 65536
const MAX_COMMAND = 16 * 1024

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

function withSftp(client, fn) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error); else resolve(value)
    }
    try {
      client.sftp((err, sftp) => {
        if (err) { finish(err); return }
        Promise.resolve().then(() => fn(sftp)).then(
          value => { try { sftp.end() } catch {}; finish(null, value) },
          error => { try { sftp.end() } catch {}; finish(error) },
        )
      })
    } catch (error) { finish(error) }
  })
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

function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      sftp[method](...args, (err, value) => err ? reject(err) : resolve(value))
    } catch (error) { reject(error) }
  })
}

function entryType(mode) {
  const kind = (typeof mode === 'number' ? mode : 0) & 0o170000
  if (kind === 0o040000) return 'directory'
  if (kind === 0o120000) return 'symlink'
  return 'file'
}

async function listFiles(connections, url) {
  const sessionId = url.searchParams.get('sessionId')
  const client = requireClient(connections, sessionId)
  const requested = normalizeRemotePath(url.searchParams.get('path'), '.')
  try {
    const raw = await withSftp(client, async sftp => {
      let canonical = await sftpCall(sftp, 'realpath', requested)
      if (typeof canonical !== 'string' || !canonical) throw fail(502, 'SFTP_UNAVAILABLE', '远端 SFTP 未能解析当前目录路径')
      if (!canonical.startsWith('/')) canonical = '/' + canonical.replace(/^\.\//, '')
      const entries = await sftpCall(sftp, 'readdir', canonical)
      const out = []
      for (const entry of entries) {
        if (!entry || entry.filename === '.' || entry.filename === '..') continue
        const attrs = entry.attrs || {}
        const type = entryType(attrs.mode)
        const item = {
          name: entry.filename,
          type,
          size: Number.isFinite(attrs.size) ? attrs.size : 0,
          mtime: Number.isFinite(attrs.mtime) ? new Date(attrs.mtime * 1000).toISOString() : null,
          permissions: (Number(attrs.mode) & 0o777).toString(8).padStart(3, '0'),
        }
        if (type === 'symlink') {
          try { item.linkTarget = await sftpCall(sftp, 'readlink', canonical.replace(/\/+$/, '') + '/' + entry.filename) } catch {}
        }
        out.push(item)
      }
      return { path: canonical, entries: out }
    })
    raw.entries.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name))
    return { ok: true, path: raw.path, parent: parentRemotePath(raw.path), entries: raw.entries }
  } catch (error) {
    throw fileListError(error, requested)
  }
}

function execRemote(client, command, { sessionId, pendingExec, timeoutMs = 30000, maxBytes = 2 * 1024 * 1024 }) {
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

const PROCESS_COMMAND = 'LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,args= 2>/dev/null || ps -eo pid=,user=,pcpu=,pmem=,args= 2>/dev/null || true'
const NETWORK_COMMAND = 'ss -tunapH 2>/dev/null || ss -tunap 2>/dev/null || netstat -tunap 2>/dev/null || netstat -an 2>/dev/null || true'

export function parseProcessList(text) {
  const entries = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)\s+([\d.,]+)\s+([\d.,]+)\s+(.+)$/.exec(line)
    if (!match) continue
    entries.push({ pid: Number(match[1]), user: match[2], cpu: Number(match[3].replace(',', '.')) || 0, mem: Number(match[4].replace(',', '.')) || 0, command: match[5].trim() })
  }
  entries.sort((a, b) => b.cpu - a.cpu || b.mem - a.mem || a.pid - b.pid)
  return entries.slice(0, 80)
}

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

export async function handleRemoteApi({ req, res, route, url, method, send, readJson, logger, connections, terminal, transfers, monitor, pendingExec }) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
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
      }, { replay: true })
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
      return send(res, 200, { ok: true, ...terminal.snapshot(id) }), true
    }
    if (route === '/files/list') return send(res, 200, await listFiles(connections, url)), true
    if (route === '/transfers/list') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      return send(res, 200, { ok: true, transfers: transfers.list() }), true
    }
    if (route === '/transfers/download') {
      if (!transfers) throw fail(503, 'TRANSFERS_UNAVAILABLE', '传输服务不可用')
      await readDownload(transfers, url.searchParams.get('id'), res)
      return true
    }
    if (route === '/monitor/sample') {
      const sessionId = url.searchParams.get('sessionId')
      requireExecClient(connections, sessionId)
      if (!monitor) throw fail(503, 'MONITOR_UNAVAILABLE', '监控服务不可用')
      const sample = await monitor.sample(sessionId)
      return send(res, 200, { ok: true, sample }), true
    }
    if (route === '/processes' || route === '/network') {
      const sessionId = url.searchParams.get('sessionId')
      const client = requireExecClient(connections, sessionId)
      const result = await execRemote(client, route === '/processes' ? PROCESS_COMMAND : NETWORK_COMMAND, { sessionId, pendingExec, timeoutMs: 15000 })
      if (result.timedOut) throw fail(504, 'REMOTE_EXEC_TIMEOUT', '远端命令执行超时')
      const entries = route === '/processes' ? parseProcessList(result.stdout) : parseNetworkList(result.stdout)
      return send(res, 200, { ok: true, entries, sampledAt: new Date().toISOString() }), true
    }
    return false
  }
  if (method === 'POST') {
    if (route === '/terminal/create') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const body = await readJson(req, 16 * 1024)
      const sessionId = body.sessionId
      if (typeof sessionId !== 'string' || !sessionId) throw fail(400, 'INVALID_SESSION', '缺少有效的 sessionId')
      const options = {}
      for (const key of ['cols', 'rows', 'encoding', 'term', 'backspace']) if (body[key] !== undefined) options[key] = body[key]
      return send(res, 200, { ok: true, terminal: terminal.create(sessionId, options) }), true
    }
    if (route === '/terminal/input') {
      if (!terminal) throw fail(503, 'TERMINAL_UNAVAILABLE', '终端服务不可用')
      const body = await readJson(req, 64 * 1024)
      const id = body.terminalId || body.id
      if (typeof id !== 'string' || !id) throw fail(400, 'INVALID_TERMINAL_ID', '缺少终端 id')
      if (typeof body.data !== 'string') throw fail(400, 'INVALID_TERMINAL_INPUT', '终端输入必须是字符串')
      terminal.input(id, body.data)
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
      const transfer = transfers.enqueueDownload(args)
      return send(res, 200, { ok: true, transfer }), true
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
      return send(res, 200, { ok: true, transfer: transfers.retry(id) }), true
    }
    if (route === '/commands/run') {
      const body = await readJson(req, MAX_COMMAND + 1024)
      if (typeof body.command !== 'string' || !body.command.trim()) throw fail(400, 'INVALID_COMMAND', '命令不能为空')
      const client = requireExecClient(connections, body.sessionId)
      if (body.command.length > MAX_COMMAND) throw fail(400, 'INVALID_COMMAND', '命令超过 16 KiB 上限')
      const result = await execRemote(client, body.command, { sessionId: body.sessionId, pendingExec })
      return send(res, 200, { ok: true, ...result }), true
    }
    return false
  }
  return false
}
