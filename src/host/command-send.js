// A send is a single hand-off to existing SSH shells, never an exec or a queued startup input.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
const REQUEST_TTL = 5 * 60 * 1000
const MAX_REQUESTS = 4096

function fail(status, code, message) { throw Object.assign(new Error(message), { status, code }) }

function validate(body) {
  const { requestId, targets, command, appendReturn, recordHistory } = body
  if (typeof requestId !== 'string' || !UUID.test(requestId) || typeof appendReturn !== 'boolean' ||
    typeof recordHistory !== 'boolean' || Object.keys(body).length !== 5) {
    fail(400, 'INVALID_COMMAND_SEND', '命令发送请求无效')
  }
  // Match inspectInput before converting line breaks to PTY returns. Never trim indentation.
  const text = typeof command === 'string' && command.length <= 16384 &&
    command.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/(?<!\n)\n+$/, '')
  if (!text || !text.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\p{Cs}]/u.test(text)) {
    fail(400, 'INVALID_COMMAND', '命令为空、超过 16,384 个字符或包含不安全的控制符')
  }
  const invalidTargets = () => fail(400, 'INVALID_COMMAND_TARGETS', '请选择 1 至 64 个不重复的终端分屏')
  if (!Array.isArray(targets) || !targets.length || targets.length > 64) invalidTargets()
  const sessions = new Set(), terminals = new Set()
  for (const target of targets) {
    if (!validId(target?.sessionId) || !validId(target.terminalId) || Object.keys(target).length !== 2 ||
      sessions.has(target.sessionId) || terminals.has(target.terminalId)) invalidTargets()
    sessions.add(target.sessionId)
    terminals.add(target.terminalId)
  }
  return text
}

export function createCommandSender({ connections, terminal, history, now = () => performance.now() }) {
  // Keep only IDs and monotonic expiry times, never command text. Fail closed at capacity.
  const requests = new Map()
  function reserve(id) {
    const time = now()
    for (const [key, expiry] of requests) {
      if (expiry > time) break
      requests.delete(key)
    }
    if (requests.has(id)) fail(409, 'COMMAND_REPLAY', '该发送请求已处理，请勿重复发送')
    if (requests.size >= MAX_REQUESTS) fail(429, 'COMMAND_SEND_BUSY', '命令发送请求过于频繁，本次未发送')
    requests.set(id, time + REQUEST_TTL)
  }

  function ready({ sessionId, terminalId }) {
    const client = connections.getSessionClient(sessionId)
    if (!client) fail(409, 'NOT_CONNECTED', '该会话尚未连接或连接已断开')
    if (connections.isExecEnabled?.(sessionId) !== true) fail(403, 'EXEC_DISABLED', '该主机的 exec 通道已关闭；可在连接编辑器启用“exec 通道（服务器监控）”并重新连接')
    if (!terminal?.commandReady?.(sessionId, terminalId, client)) {
      fail(409, 'TERMINAL_NOT_READY', '目标终端不属于当前连接或尚未就绪，整批命令未发送')
    }
  }

  return body => {
    const text = validate(body)
    const payload = text.replaceAll('\n', '\r') + (body.appendReturn ? '\r' : '')
    reserve(body.requestId.toLowerCase())
    // No await between preflight and the final write. A synchronous stream event may still
    // close a later target: recheck it and report the failure, never retry the batch.
    body.targets.forEach(ready)
    const results = body.targets.map(target => {
      try {
        ready(target)
        if (terminal.input(target.terminalId, payload) === true) return { ...target, ok: true }
      } catch { /* transport errors can contain the original input */ }
      return { ...target, ok: false, error: '终端写入失败，请核对终端状态，勿重复发送' }
    })
    if (body.recordHistory) {
      const sessions = new Set(results.filter(row => row.ok).map(row => row.sessionId))
      let failed
      try { failed = history.recordSent(sessions, text, body.appendReturn) } catch { failed = sessions }
      for (const row of results) if (row.ok && failed.has(row.sessionId)) row.historyFailed = true
    }
    return { ok: true, results }
  }
}
