import { StringDecoder } from 'node:string_decoder'
import { releaseIdleDirectory } from './directory-channel.js'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MAX_BYTES = 1024 * 1024

function failure(code, message, status) {
  return Object.assign(new Error(message), { code, status })
}

function positive(value, fallback) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

/** One bounded exec on an existing SSH client; never owns the client itself. */
export function executeMonitor(client, command, { timeoutMs, maxOutputBytes, signal, execFactory } = {}) {
  const timeout = Math.min(positive(timeoutMs, DEFAULT_TIMEOUT_MS), 2_147_483_647)
  const limit = positive(maxOutputBytes, DEFAULT_MAX_BYTES)
  return new Promise((resolve, reject) => {
    let settled = false
    let channel = null
    let timer = null
    let bytes = 0
    let truncated = false
    let exitCode
    let exitSignal = false
    const chunks = []
    const listeners = []
    const closed = new WeakSet()
    const controller = new AbortController()

    function listen(target, event, listener) {
      target.on(event, listener)
      listeners.push([target, event, listener])
    }

    function close(stream) {
      if (!stream || (typeof stream !== 'object' && typeof stream !== 'function') || stream === client || closed.has(stream)) return
      closed.add(stream)
      try { stream.close?.() } catch {}
      try { if (!stream.destroyed) stream.destroy?.() } catch {}
    }

    function finish(error, value, failed = error !== undefined) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // Keep handlers during synchronous close/destroy emissions, then remove only ours.
      close(channel)
      for (const [target, event, listener] of listeners) {
        if (typeof target.off === 'function') target.off(event, listener)
        else target.removeListener?.(event, listener)
      }
      listeners.length = 0
      chunks.length = 0
      channel = null
      if (failed && !controller.signal.aborted) controller.abort(error)
      if (failed) reject(error)
      else resolve(value)
    }

    function onAbort() { finish(signal.reason, undefined, true) }

    function timedOut() {
      finish(failure('MONITOR_TIMEOUT', `远端采样超时（${timeout}ms）`, 504))
    }

    function fail(error) {
      if (error?.code === 'MONITOR_TIMEOUT') return timedOut()
      finish(failure('MONITOR_EXEC_FAILED', '远端采样执行失败', 502))
    }

    function result() {
      const decoder = new StringDecoder('utf8')
      const text = decoder.write(Buffer.concat(chunks, bytes)) + (truncated ? '' : decoder.end())
      // Replacement characters can expand invalid UTF-8; bound returned bytes too.
      const size = Buffer.byteLength(text)
      let stdout = text
      if (size > limit) {
        const bounded = Buffer.alloc(limit)
        const written = bounded.write(text)
        stdout = bounded.subarray(0, written).toString('utf8')
        truncated = true
      }
      return { stdout, truncated, ...(exitCode === undefined ? {} : { code: exitCode }) }
    }

    function succeed() {
      if (settled) return
      if (exitSignal || (exitCode !== undefined && exitCode !== 0)) {
        const error = failure('MONITOR_EXEC_FAILED', '远端采样命令未正常退出', 502)
        if (exitCode !== undefined) error.exitCode = exitCode
        finish(error)
        return
      }
      finish(undefined, result())
    }

    function data(chunk) {
      if (settled) return
      const remaining = limit - bytes
      let buffer
      let length
      if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
        length = chunk.byteLength
        buffer = Buffer.from(chunk.subarray(0, remaining))
      } else {
        const text = typeof chunk === 'string' ? chunk : String(chunk)
        length = Buffer.byteLength(text)
        buffer = Buffer.alloc(Math.min(length, remaining))
        const written = buffer.write(text)
        buffer = buffer.subarray(0, written)
      }
      if (buffer.length) { chunks.push(buffer); bytes += buffer.length }
      if (length > remaining) {
        truncated = true
        succeed()
      }
    }

    function onExit(code, remoteSignal) {
      if (Number.isInteger(code)) exitCode = code
      if (typeof code === 'string' || remoteSignal) exitSignal = true
    }

    function attach(stream) {
      if (!stream || stream === client || typeof stream.on !== 'function') { fail(); return }
      if (settled || (channel && channel !== stream)) { close(stream); return }
      if (channel) return
      channel = stream
      const stdout = stream.stdout || stream
      if (typeof stdout.on !== 'function') { fail(); return }
      listen(stream, 'error', fail)
      listen(stream, 'exit', onExit)
      listen(stream, 'close', (code, remoteSignal) => { onExit(code, remoteSignal); succeed() })
      if (stdout !== stream) listen(stdout, 'error', fail)
      listen(stdout, 'data', data)
      const stderr = stream.stderr
      if (stderr && stderr !== stream && stderr !== stdout && typeof stderr.on === 'function') {
        // Drain without storing or exposing remote stderr in errors.
        listen(stderr, 'data', () => {})
        listen(stderr, 'error', fail)
      }
    }

    function receive(value) {
      if (value && typeof value.on === 'function' && value !== client) { attach(value); return }
      if (settled) return
      if (value === client && client != null) { fail(); return }
      const output = typeof value === 'string' || Buffer.isBuffer(value) || value instanceof Uint8Array ? value : value?.stdout
      onExit(value?.code, value?.signal)
      truncated = value?.truncated === true
      if (output !== undefined && output !== null) data(output)
      succeed()
    }

    if (signal?.aborted) { finish(signal.reason, undefined, true); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(timedOut, timeout)

    if (typeof execFactory === 'function') {
      // Late resolutions are observed; late channels are closed, not attached.
      Promise.resolve().then(() => {
        if (settled) return
        return execFactory(client, command, { signal: controller.signal })
      }).then(receive, fail).catch(fail)
      return
    }
    if (!client || typeof client.exec !== 'function') {
      finish(failure('MONITOR_UNSUPPORTED', '当前连接不支持远程命令执行', 501))
      return
    }

    function open(canRetry) {
      try {
        // ssh2 returns Client. Only its callback grants channel ownership.
        client.exec(command, (error, stream) => {
          if (settled) { close(stream); return }
          if (error) {
            close(stream)
            // No command has started when an open fails. Retry at most once.
            if (canRetry && Number.isInteger(error.reason) && releaseIdleDirectory(client)) open(false)
            else fail()
            return
          }
          attach(stream)
        })
      } catch { fail() }
    }
    open(true)
  })
}
