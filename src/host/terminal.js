/** SSH interactive terminals: one independent shell channel per terminal with a bounded replay buffer. */
import crypto from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { releaseIdleDirectory } from './directory-channel.js'

export const MAX_TERMINAL_BUFFER_BYTES = 1024 * 1024
const MIN_SIZE = 2
const MAX_SIZE = 500
const MAX_TERM_NAME = 64
const ENCODINGS = new Set(['utf-8', 'gb18030'])
const CLOSE_REASONS = new Set(['closed', 'session-closed', 'connection-lost', 'keepalive-timeout', 'disposed', 'channel-open-failed'])

export class TerminalError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message)
    this.name = 'TerminalError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

const invalidOptions = message => new TerminalError('INVALID_TERMINAL_OPTIONS', message, 400)
const invalidInput = message => new TerminalError('INVALID_TERMINAL_INPUT', message, 400)

function checkDimension(name, value) {
  if (!Number.isInteger(value) || value < MIN_SIZE || value > MAX_SIZE) throw invalidOptions(`${name} 必须是 ${MIN_SIZE}..${MAX_SIZE} 之间的整数`)
  return value
}

function normalizeOptions(options) {
  if (options === undefined || options === null) options = {}
  if (typeof options !== 'object' || Array.isArray(options)) throw invalidOptions('终端选项必须是对象')
  const cols = options.cols === undefined ? 80 : checkDimension('cols', options.cols)
  const rows = options.rows === undefined ? 24 : checkDimension('rows', options.rows)
  const encoding = options.encoding === undefined ? 'utf-8' : options.encoding
  if (!ENCODINGS.has(encoding)) throw invalidOptions('encoding 只支持 utf-8 或 gb18030')
  const term = options.term === undefined ? 'xterm-256color' : options.term
  if (typeof term !== 'string' || term.length < 1 || term.length > MAX_TERM_NAME || !/^[\x20-\x7e]+$/.test(term)) throw invalidOptions(`term 必须是 1..${MAX_TERM_NAME} 个可打印 ASCII 字符`)
  // 'ascii' sends VERASE=0x08 (BS); 'del' keeps the PTY default (0x7f). Unknown values fall back to 'del'.
  const backspace = options.backspace === 'ascii' ? 'ascii' : 'del'
  return { cols, rows, encoding, term, backspace }
}

// Only real ssh2 clients carry the private `_sock`; a fake client without that field is trusted to answer shell() itself.
function isClientOpen(client) {
  if (!client || typeof client.shell !== 'function') return false
  const sock = client._sock
  if (sock === undefined || sock === null) return !('_sock' in client)
  return sock.destroyed !== true && (sock.readyState === undefined || sock.readyState === 'open')
}

function createDecoder(encoding) {
  if (encoding === 'gb18030') {
    let textDecoder = null
    try { textDecoder = new TextDecoder('gb18030', { fatal: false }) } catch { textDecoder = null }
    if (!textDecoder) return { write: chunk => chunk.toString('utf8'), end: () => '' }
    return {
      write: chunk => textDecoder.decode(chunk, { stream: true }),
      end: () => { try { return textDecoder.decode() } catch { return '' } },
    }
  }
  const decoder = new StringDecoder('utf8')
  return { write: chunk => decoder.write(chunk), end: () => decoder.end() }
}

function encodeInput(term, data) {
  if (term.encoding === 'utf-8') return Buffer.from(data, 'utf8')
  // gb18030 is ASCII-compatible, so control sequences and ASCII pass through byte-for-byte. Without an iconv
  // dependency other code points cannot be encoded; replace each with '?' instead of sending UTF-8 bytes that would garble the PTY.
  const ascii = data.replace(/[^\x00-\x7f]+/gu, match => '?'.repeat(Array.from(match).length))
  return Buffer.from(ascii, 'latin1')
}

export function createTerminalService({ connections, logger = null } = {}) {
  const terminals = new Map()
  const clientWatchers = new Map()
  let disposed = false
  const debug = message => {
    if (!logger) return
    try { if (typeof logger === 'function') logger(message); else if (typeof logger.debug === 'function') logger.debug(message) } catch {}
  }

  function publicTerminal(term) {
    return { terminalId: term.terminalId, sessionId: term.sessionId, cols: term.cols, rows: term.rows, state: term.state, encoding: term.encoding, createdAt: term.createdAt, seq: term.seq }
  }

  function requireTerminal(terminalId) {
    const term = typeof terminalId === 'string' ? terminals.get(terminalId) : undefined
    if (!term) throw new TerminalError('TERMINAL_NOT_FOUND', '终端不存在或已释放', 404)
    return term
  }

  function watchClient(client) {
    let watcher = clientWatchers.get(client)
    if (watcher) return watcher
    watcher = { terminals: new Set(), onClose: null, onError: null }
    watcher.onClose = () => lostClient(client, watcher)
    watcher.onError = () => lostClient(client, watcher)
    client.on('close', watcher.onClose)
    client.on('error', watcher.onError)
    clientWatchers.set(client, watcher)
    return watcher
  }

  function unwatchTerminal(client, watcher, terminalId) {
    watcher.terminals.delete(terminalId)
    if (watcher.terminals.size > 0) return
    try { client.removeListener?.('close', watcher.onClose) } catch {}
    try { client.removeListener?.('error', watcher.onError) } catch {}
    if (clientWatchers.get(client) === watcher) clientWatchers.delete(client)
  }

  function lostClient(client, watcher) {
    for (const terminalId of [...watcher.terminals]) {
      const term = terminals.get(terminalId)
      if (term && term.state === 'open') closeTerminal(term, 'connection-lost')
    }
    watcher.terminals.clear()
    try { client.removeListener?.('close', watcher.onClose) } catch {}
    try { client.removeListener?.('error', watcher.onError) } catch {}
    if (clientWatchers.get(client) === watcher) clientWatchers.delete(client)
  }

  function compressChunks(term) {
    if (term.chunks.length <= 1) return
    term.chunks = [{ text: term.chunks.map(part => part.text).join(''), bytes: term.bufferedBytes }]
  }

  // Trim exactly `excess` bytes from the oldest chunk, skipping partial multi-byte characters left at the cut.
  function trimHead(term, excess) {
    const head = term.chunks[0]
    if (head.bytes <= excess) {
      term.chunks.shift()
      term.bufferedBytes -= head.bytes
      return
    }
    const raw = Buffer.from(head.text, 'utf8')
    const kept = raw.subarray(excess).toString('utf8').replace(/^\uFFFD+/, '')
    const keptBytes = Buffer.byteLength(kept, 'utf8')
    term.bufferedBytes -= head.bytes - keptBytes
    if (kept) term.chunks[0] = { text: kept, bytes: keptBytes }
    else term.chunks.shift()
  }

  function appendOutput(term, text) {
    if (!text) return
    let bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > MAX_TERMINAL_BUFFER_BYTES) {
      // Keep the tail; drop a partial leading multi-byte character produced by the cut.
      const raw = Buffer.from(text, 'utf8')
      text = raw.subarray(raw.length - MAX_TERMINAL_BUFFER_BYTES).toString('utf8').replace(/^\uFFFD+/, '')
      bytes = Buffer.byteLength(text, 'utf8')
    }
    term.chunks.push({ text, bytes })
    term.bufferedBytes += bytes
    // Drop the oldest bytes only: whole leading chunks, or a byte-level trim of the head chunk.
    while (term.bufferedBytes > MAX_TERMINAL_BUFFER_BYTES && term.chunks.length > 1) trimHead(term, term.bufferedBytes - MAX_TERMINAL_BUFFER_BYTES)
    if (term.chunks.length > 512) compressChunks(term)
  }

  function bufferText(term) {
    if (term.chunks.length === 0) return ''
    if (term.chunks.length > 1) compressChunks(term)
    return term.chunks[0].text
  }

  function emitFrame(term, frame) {
    for (const listener of [...term.listeners]) {
      if (!term.listeners.has(listener)) continue
      try { listener(frame) } catch { debug('终端订阅回调抛出异常，已忽略') }
    }
  }

  function decodeChunk(term, chunk) {
    if (typeof chunk === 'string') return chunk
    let buffer
    try { buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk) } catch { return '' }
    const decoder = term.decoder
    if (!decoder) return buffer.toString('utf8')
    try { return decoder.write(buffer) } catch (error) {
      debug(`终端输出解码失败：${error?.message || '未知错误'}`)
      try { return buffer.toString('utf8') } catch { return '' }
    }
  }

  function flushDecoder(term) {
    const decoder = term.decoder
    term.decoder = null
    if (!decoder) return ''
    try { const rest = decoder.end(); return typeof rest === 'string' ? rest : '' } catch { return '' }
  }

  function closeTerminal(term, reason, detail = null) {
    if (term.state === 'closed') return false
    term.state = 'closed'
    term.closedReason = CLOSE_REASONS.has(reason) ? reason : 'closed'
    term.closeCode = detail && detail.code ? String(detail.code) : null
    term.closeMessage = detail && detail.message ? String(detail.message) : null
    const stream = term.stream
    const handlers = term.channelHandlers
    term.stream = null
    term.channelHandlers = null
    term.queue.length = 0
    const watcher = clientWatchers.get(term.client)
    if (watcher) unwatchTerminal(term.client, watcher, term.terminalId)
    if (stream) {
      if (handlers) {
        try { stream.removeListener('data', handlers.data) } catch {}
        try { stream.removeListener('exit', handlers.exit) } catch {}
        try { stream.removeListener('close', handlers.close) } catch {}
        try { stream.removeListener('error', handlers.error) } catch {}
      }
      try { stream.end() } catch {}
      try { stream.destroy?.() } catch {}
    }
    term.decoder = null
    emitFrame(term, { type: 'closed', terminalId: term.terminalId, reason: term.closedReason, ...(term.closeCode ? { code: term.closeCode } : {}), ...(term.closeMessage ? { message: term.closeMessage } : {}) })
    term.listeners.clear()
    return true
  }

  function attachStream(term, stream) {
    if (term.state !== 'open') {
      try { stream.end() } catch {}
      try { stream.destroy?.() } catch {}
      return
    }
    term.stream = stream
    const handlers = {
      data: chunk => {
        if (term.state !== 'open' || term.stream !== stream) return
        const text = decodeChunk(term, chunk)
        if (!text) return
        appendOutput(term, text)
        term.seq += 1
        emitFrame(term, { type: 'output', terminalId: term.terminalId, seq: term.seq, data: text, replay: false })
      },
      exit: (code, signal) => {
        if (term.state !== 'open' || term.stream !== stream || term.exitSent) return
        term.exitSent = true
        emitFrame(term, { type: 'exit', terminalId: term.terminalId, code: code ?? null, signal: signal ?? null })
      },
      close: () => {
        if (term.stream !== stream || term.state !== 'open') return
        const rest = flushDecoder(term)
        if (rest) {
          appendOutput(term, rest)
          term.seq += 1
          emitFrame(term, { type: 'output', terminalId: term.terminalId, seq: term.seq, data: rest, replay: false })
        }
        closeTerminal(term, 'closed')
      },
      error: error => {
        if (term.stream !== stream || term.state !== 'open') return
        debug(`终端通道出错：${error?.message || '未知错误'}`)
        closeTerminal(term, 'closed')
      },
    }
    term.channelHandlers = handlers
    stream.on('data', handlers.data)
    stream.on('exit', handlers.exit)
    stream.on('close', handlers.close)
    stream.on('error', handlers.error)
    if (term.cols !== term.initialCols || term.rows !== term.initialRows) { try { stream.setWindow?.(term.rows, term.cols, 0, 0) } catch {} }
    for (const chunk of term.queue.splice(0, term.queue.length)) {
      try { stream.write(chunk) } catch (error) {
        debug(`终端输入写入失败：${error?.message || '未知错误'}`)
        closeTerminal(term, 'closed')
        break
      }
    }
  }

  function startChannel(term, client) {
    const pty = { term: term.term, cols: term.cols, rows: term.rows, width: term.cols * 8, height: term.rows * 17 }
    if (term.backspace === 'ascii') pty.modes = { VERASE: 0x08 }
    let settled = false
    const onOpen = (error, stream) => {
      if (settled) return
      settled = true
      if (term.state !== 'open') {
        if (stream) { try { stream.end() } catch {}; try { stream.destroy?.() } catch {} }
        return
      }
      if (error || !stream) {
        const detail = typeof error === 'string' ? error : (error?.message || error?.reason || 'SSH 服务器未返回通道')
        debug(`无法打开终端通道：${detail}`)
        closeTerminal(term, 'channel-open-failed', { code: 'CHANNEL_OPEN_FAILED', message: `无法打开终端通道：${detail}` })
        return
      }
      attachStream(term, stream)
    }
    releaseIdleDirectory(client)
    try { client.shell(pty, onOpen) } catch {
      settled = true
      throw new TerminalError('NOT_CONNECTED', 'SSH 连接不可用，无法打开终端', 409)
    }
  }

  function create(sessionId, options = {}) {
    if (disposed) throw new TerminalError('TERMINAL_SERVICE_DISPOSED', '终端服务已释放', 503)
    const config = normalizeOptions(options)
    const client = typeof sessionId === 'string' && connections && typeof connections.getSessionClient === 'function' ? connections.getSessionClient(sessionId) : null
    if (!client || !isClientOpen(client)) throw new TerminalError('NOT_CONNECTED', '该会话尚未连接或连接已断开，无法打开终端', 409)
    const term = {
      terminalId: crypto.randomUUID(), sessionId, cols: config.cols, rows: config.rows, initialCols: config.cols, initialRows: config.rows,
      term: config.term, encoding: config.encoding, backspace: config.backspace, createdAt: new Date().toISOString(),
      state: 'open', seq: 0, chunks: [], bufferedBytes: 0, listeners: new Set(), client, stream: null, channelHandlers: null,
      queue: [], decoder: createDecoder(config.encoding), exitSent: false, closedReason: null, closeCode: null, closeMessage: null,
    }
    const watcher = watchClient(client)
    watcher.terminals.add(term.terminalId)
    terminals.set(term.terminalId, term)
    try { startChannel(term, client) } catch (error) {
      terminals.delete(term.terminalId)
      const current = clientWatchers.get(client)
      if (current) unwatchTerminal(client, current, term.terminalId)
      throw error
    }
    return publicTerminal(term)
  }

  function list(sessionId) {
    const all = [...terminals.values()]
    return (sessionId === undefined ? all : all.filter(term => term.sessionId === sessionId)).map(publicTerminal)
  }

  function snapshot(terminalId) {
    const term = requireTerminal(terminalId)
    return { terminalId: term.terminalId, sessionId: term.sessionId, cols: term.cols, rows: term.rows, state: term.state, buffer: bufferText(term), seq: term.seq }
  }

  function subscribe(terminalId, listener, options = {}) {
    const term = requireTerminal(terminalId)
    if (typeof listener !== 'function') throw new TerminalError('INVALID_TERMINAL_LISTENER', '订阅回调必须是函数', 400)
    const replay = options?.replay !== false
    if (term.state === 'closed') {
      if (replay) { try { listener({ type: 'output', terminalId, seq: term.seq, data: bufferText(term), replay: true }) } catch { debug('终端订阅回调抛出异常，已忽略') } }
      try { listener({ type: 'closed', terminalId, reason: term.closedReason || 'closed', ...(term.closeCode ? { code: term.closeCode } : {}), ...(term.closeMessage ? { message: term.closeMessage } : {}) }) } catch { debug('终端订阅回调抛出异常，已忽略') }
      return () => {}
    }
    term.listeners.add(listener)
    let active = true
    const unsubscribe = () => {
      if (!active) return
      active = false
      term.listeners.delete(listener)
    }
    if (replay) {
      // Even if the callback throws, or closes the terminal mid-replay, the subscription above stays consistent.
      try { listener({ type: 'output', terminalId, seq: term.seq, data: bufferText(term), replay: true }) } catch { debug('终端订阅回调抛出异常，已忽略') }
    }
    return unsubscribe
  }

  function input(terminalId, data) {
    const term = requireTerminal(terminalId)
    if (term.state !== 'open') throw new TerminalError('TERMINAL_CLOSED', '终端已关闭，无法继续输入', 409)
    if (typeof data !== 'string') throw invalidInput('终端输入必须是字符串')
    if (!data.length) return true
    const buffer = encodeInput(term, data)
    const stream = term.stream
    if (!stream) { term.queue.push(buffer); return true }
    try { stream.write(buffer) } catch (error) {
      debug(`终端输入写入失败：${error?.message || '未知错误'}`)
      closeTerminal(term, 'closed')
      throw new TerminalError('TERMINAL_CLOSED', '终端通道已关闭，无法继续输入', 409)
    }
    return true
  }

  function resize(terminalId, cols, rows) {
    const term = requireTerminal(terminalId)
    if (term.state !== 'open') throw new TerminalError('TERMINAL_CLOSED', '终端已关闭，无法调整大小', 409)
    const nextCols = checkDimension('cols', cols)
    const nextRows = checkDimension('rows', rows)
    term.cols = nextCols
    term.rows = nextRows
    if (term.stream) {
      try { term.stream.setWindow(nextRows, nextCols, 0, 0) } catch (error) { debug(`调整终端窗口失败：${error?.message || '未知错误'}`) }
    }
    return publicTerminal(term)
  }

  function close(terminalId, reason = 'closed') {
    const term = requireTerminal(terminalId)
    closeTerminal(term, reason)
    return publicTerminal(term)
  }

  function closeSession(sessionId, reason = 'session-closed') {
    for (const term of [...terminals.values()]) if (term.sessionId === sessionId && term.state === 'open') closeTerminal(term, reason)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const term of [...terminals.values()]) if (term.state === 'open') closeTerminal(term, 'disposed')
    for (const [client, watcher] of [...clientWatchers]) {
      try { client.removeListener?.('close', watcher.onClose) } catch {}
      try { client.removeListener?.('error', watcher.onError) } catch {}
    }
    clientWatchers.clear()
    terminals.clear()
  }

  function describe(terminalId) {
    const term = terminals.get(terminalId)
    if (!term) return null
    return { terminalId: term.terminalId, sessionId: term.sessionId, state: term.state }
  }

  function closeDetail(terminalId) {
    const term = terminals.get(terminalId)
    if (!term) return null
    return { reason: term.closedReason || 'closed', ...(term.closeCode ? { code: term.closeCode } : {}), ...(term.closeMessage ? { message: term.closeMessage } : {}) }
  }

  return { create, list, snapshot, subscribe, input, resize, close, closeSession, dispose, describe, closeDetail }
}
