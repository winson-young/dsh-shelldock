/** Minimal outbound TCP tunnels over unauthenticated HTTP CONNECT and SOCKS5 proxies. */
import net from 'node:net'

export class ProxyTunnelError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'ProxyTunnelError'; this.code = code; Object.assign(this, details) }
}
const SOCKS_REASONS = Object.freeze({ 1:'general failure', 2:'connection not allowed', 3:'network unreachable', 4:'host unreachable', 5:'connection refused', 6:'TTL expired', 7:'command not supported', 8:'address type not supported' })

function ipv6Bytes(value) {
  const host = value.replace(/%.*$/, '')
  const sides = host.split('::'); if (sides.length > 2) return null
  const parse = side => {
    if (!side) return []
    const out = []; const tokens = side.split(':')
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (i === tokens.length - 1 && token.includes('.')) { const nums = token.split('.').map(Number); if (nums.length !== 4 || nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null; out.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]) }
      else { if (!/^[0-9a-f]{1,4}$/i.test(token)) return null; out.push(parseInt(token, 16)) }
    }
    return out
  }
  const left = parse(sides[0]), right = parse(sides[1] ?? '')
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (sides.length === 1 ? missing !== 0 : missing < 1) return null
  const words = [...left, ...new Array(missing).fill(0), ...right]
  return Buffer.from(words.flatMap(word => [word >> 8, word & 255]))
}
function socksAddress(host) {
  const raw = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (net.isIP(raw) === 4) return Buffer.from([1, ...raw.split('.').map(Number)])
  if (net.isIP(raw) === 6) { const bytes = ipv6Bytes(raw); if (bytes) return Buffer.concat([Buffer.from([4]), bytes]) }
  const name = Buffer.from(raw, 'utf8'); if (name.length < 1 || name.length > 255) throw new ProxyTunnelError('PROXY_INVALID_TARGET', 'SOCKS5 target hostname length is invalid')
  return Buffer.concat([Buffer.from([3, name.length]), name])
}
function connectSocket(proxy, createSocket, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let socket; let done = false; const timer = setTimeout(() => finish(new ProxyTunnelError('PROXY_TIMEOUT', 'Timed out connecting to proxy')), timeoutMs)
    const onAbort = () => finish(new ProxyTunnelError('PROXY_ABORTED', 'Proxy connection was cancelled'))
    const finish = (error, result) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); if (error) { try { socket?.destroy() } catch {} reject(error) } else resolve(result) }
    if (signal?.aborted) return finish(new ProxyTunnelError('PROXY_ABORTED', 'Proxy connection was cancelled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    try { socket = createSocket({ host: proxy.host, port: proxy.port }) } catch { return finish(new ProxyTunnelError('PROXY_SOCKET_ERROR', 'Could not open proxy socket')) }
    socket.once('connect', () => finish(null, socket)); socket.once('error', () => finish(new ProxyTunnelError('PROXY_SOCKET_ERROR', 'Could not connect to proxy'))); socket.once('close', () => finish(new ProxyTunnelError('PROXY_SOCKET_ERROR', 'Proxy connection closed before connect')))
  })
}

async function handshake(socket, timeoutMs, signal, start) {
  return new Promise((resolve, reject) => {
    let done = false; let step;
    const succeed = rest => { if (done) return; done = true; cleanup(); socket.pause(); if (rest?.length) socket.unshift(rest); resolve(socket) }
    const fail = error => { if (done) return; done = true; cleanup(); try { socket.destroy() } catch {} reject(error) }
    const onAbort = () => fail(new ProxyTunnelError('PROXY_ABORTED', 'Proxy connection was cancelled'))
    const timer = setTimeout(() => fail(new ProxyTunnelError('PROXY_TIMEOUT', 'Timed out negotiating with proxy')), timeoutMs)
    const onError = () => fail(new ProxyTunnelError('PROXY_SOCKET_ERROR', 'Proxy connection failed during handshake'))
    const onClose = () => fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Proxy closed the connection during handshake'))
    const onEnd = () => fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Proxy ended the connection during handshake'))
    const onData = chunk => { if (done) return; state.buffer = Buffer.concat([state.buffer, chunk]); try { step() } catch { fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Proxy returned an invalid handshake')) } }
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); socket.removeListener('data', onData); socket.removeListener('error', onError); socket.removeListener('close', onClose); socket.removeListener('end', onEnd) }
    if (signal?.aborted) return onAbort()
    const state = { succeed, fail, write: data => socket.write(data), buffer: Buffer.alloc(0) }
    try { step = start(state) } catch { return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Proxy returned an invalid handshake')) }
    signal?.addEventListener('abort', onAbort, { once: true }); socket.on('data', onData); socket.on('error', onError); socket.on('close', onClose); socket.on('end', onEnd)
    socket.setTimeout?.(0); socket.resume(); try { step() } catch { fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Proxy returned an invalid handshake')) }
  })
}

/** Open a raw stream to targetHost:targetPort. The returned socket is paused; the caller resumes it by consuming it. */
export async function openProxyTunnel({ proxy, targetHost, targetPort, createSocket = options => net.connect(options), upstreamSocket = null, timeoutMs = 10000, signal = null }) {
  if (!proxy || !['http', 'socks5'].includes(proxy.mode)) throw new ProxyTunnelError('PROXY_INVALID_CONFIG', 'A supported proxy configuration is required')
  const timeout = Math.max(1, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 10000, 120000))
  if (signal?.aborted) throw new ProxyTunnelError('PROXY_ABORTED', 'Proxy connection was cancelled')
  const socket = upstreamSocket || await connectSocket(proxy, createSocket, timeout, signal)
  if (proxy.mode === 'http') return handshake(socket, timeout, signal, state => {
    const { succeed, fail, write } = state;
    const host = targetHost.startsWith('[') && targetHost.endsWith(']') ? targetHost : (net.isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost)
    write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\nProxy-Connection: Keep-Alive\r\n\r\n`)
    return () => {
      if (state.buffer.length > 16384) return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Proxy response headers are too large'))
      const end = state.buffer.indexOf('\r\n\r\n'); if (end < 0) return
      const lines = state.buffer.subarray(0, end).toString('latin1').split('\r\n'); const match = /^HTTP\/1\.[01] ([0-9]{3})(?: |$)/.exec(lines[0]); if (!match) return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Invalid HTTP proxy response'))
      const status = Number(match[1]); if (status === 407) return fail(new ProxyTunnelError('PROXY_AUTH_UNSUPPORTED', 'Proxy requires authentication', { httpStatus: status }))
      if (status !== 200) return fail(new ProxyTunnelError('PROXY_REJECTED', 'HTTP proxy refused the tunnel', { httpStatus: status }))
      succeed(state.buffer.subarray(end + 4))
    }
  })
  return handshake(socket, timeout, signal, state => {
    const { succeed, fail, write } = state;
    let stage = 'method'; let methodSent = false; let replySent = false
    write(Buffer.from([5, 1, 0])); methodSent = true
    return () => {
      if (stage === 'method') {
        if (state.buffer.length < 2) return
        const version = state.buffer[0], method = state.buffer[1]; state.buffer = state.buffer.subarray(2); if (version !== 5) return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Invalid SOCKS5 greeting'))
        if (method === 255) return fail(new ProxyTunnelError('PROXY_AUTH_UNSUPPORTED', 'SOCKS5 proxy requires authentication', { methods: [...state.buffer] }))
        if (method !== 0) return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'SOCKS5 proxy selected an unsupported authentication method'))
        let address; try { address = socksAddress(targetHost) } catch (error) { return fail(error) }
        if (!replySent) { const port = Buffer.alloc(2); port.writeUInt16BE(targetPort); write(Buffer.concat([Buffer.from([5, 1, 0]), address, port])); replySent = true }
        stage = 'reply'; if (!methodSent) methodSent = true
      }
      if (stage === 'reply') {
        if (state.buffer.length < 4) return
        if (state.buffer[0] !== 5) return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'Invalid SOCKS5 reply'))
        const code = state.buffer[1]; if (code !== 0) return fail(new ProxyTunnelError('PROXY_REJECTED', 'SOCKS5 proxy refused the connection', { socksCode: code, reason: SOCKS_REASONS[code] || 'unknown failure' }))
        const atyp = state.buffer[3]; let length
        if (atyp === 1) length = 4 + 4 + 2; else if (atyp === 4) length = 4 + 16 + 2; else if (atyp === 3) { if (state.buffer.length < 5) return; length = 4 + 1 + state.buffer[4] + 2 } else return fail(new ProxyTunnelError('PROXY_PROTOCOL_ERROR', 'SOCKS5 proxy returned an invalid address type'))
        if (state.buffer.length < length) return; succeed(state.buffer.subarray(length))
      }
    }
  }).catch(error => { if (error.code === 'PROXY_TIMEOUT') error.code = 'PROXY_TIMEOUT'; throw error })
}
