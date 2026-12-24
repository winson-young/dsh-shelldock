import crypto from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import ssh2 from 'ssh2'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { openProxyTunnel } from '../src/host/proxy.js'
const { Server, utils } = ssh2
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)) })
const closed = server => new Promise(resolve => server.close(() => resolve()))
function track(sockets, socket) { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); return socket }
async function startHttpProxy({ status = 200, stall = false } = {}) {
  const sockets = new Set(); const requests = [];
  const server = net.createServer(client => {
    track(sockets, client); let buffer = Buffer.alloc(0); let upgraded = false
    const onData = chunk => {
      if (upgraded) return; buffer = Buffer.concat([buffer, chunk]); const end = buffer.indexOf('\r\n\r\n'); if (end < 0) return
      const match = /^CONNECT ([^ ]+) HTTP\/1\.[01]\r\n/.exec(buffer.subarray(0, end).toString('latin1')); if (!match) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return }
      const at = match[1].lastIndexOf(':'); const host = match[1].slice(0, at).replace(/^\[|\]$/g, ''); const port = Number(match[1].slice(at + 1)); requests.push({ host, port }); client.removeListener('data', onData); if (stall) return
      if (status !== 200) { client.end(`HTTP/1.1 ${status} Test\r\nContent-Length: 0\r\n\r\n`); return }
      const upstream = track(sockets, net.connect({ host, port })); upstream.once('connect', () => { upgraded = true; client.write('HTTP/1.1 200 Connection Established\r\nProxy-Header: yes\r\n\r\n'); const rest = buffer.subarray(end + 4); if (rest.length) upstream.write(rest); upstream.pipe(client); client.pipe(upstream) }); upstream.once('error', () => client.destroy())
    }
    client.on('data', onData); client.once('close', () => {})
  }); const port = await listen(server); return { port, requests, sockets, close: async () => { for (const s of sockets) s.destroy(); await closed(server) } }
}
async function startSocksProxy({ method = 0, reply = 0, stall = false } = {}) {
  const sockets = new Set(); const requests = []
  const server = net.createServer(client => {
    track(sockets, client); let buffer = Buffer.alloc(0); let stage = 'greeting'; let upstream = null
    const onData = chunk => {
      if (stage === 'relay') return; buffer = Buffer.concat([buffer, chunk]); let progressed = true
      while (progressed && stage !== 'relay' && stage !== 'closed') {
        progressed = false
        if (stage === 'greeting') { if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return; const n = buffer[1]; assert.equal(buffer[0], 5); assert.equal(buffer[2], 0); buffer = buffer.subarray(2 + n); client.write(Buffer.from([5, method])); if (method === 255) { stage = 'closed'; client.end(); return } stage = 'request'; progressed = true; continue }
        if (buffer.length < 4) return; const atyp = buffer[3]; let need; if (atyp === 1) need = 10; else if (atyp === 4) need = 22; else if (atyp === 3) { if (buffer.length < 5) return; need = 7 + buffer[4] } else { client.destroy(); return } if (buffer.length < need) return
        let host; if (atyp === 1) host = [...buffer.subarray(4, 8)].join('.'); else if (atyp === 3) host = buffer.subarray(5, 5 + buffer[4]).toString('utf8'); else host = 'ipv6-test'; const port = buffer.readUInt16BE(need - 2); requests.push({ atyp, host, port }); buffer = buffer.subarray(need); client.removeListener('data', onData); if (stall) return; if (reply !== 0) { client.write(Buffer.from([5, reply, 0, 1, 127, 0, 0, 1, 0, 0])); return }
        upstream = track(sockets, net.connect({ host, port })); upstream.once('connect', () => { stage = 'relay'; client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); if (buffer.length) upstream.write(buffer); upstream.pipe(client); client.pipe(upstream) }); upstream.once('error', () => client.destroy()); return
      }
    }
    client.on('data', onData)
  }); const port = await listen(server); return { port, requests, sockets, close: async () => { for (const s of sockets) s.destroy(); await closed(server) } }
}
async function startBannerTarget() { const sockets = new Set(); const server = net.createServer(s => { track(sockets, s); s.write('SSH-BANNER-TEST\r\n') }); const port = await listen(server); return { port, close: async () => { for (const s of sockets) s.destroy(); await closed(server) } } }
async function firstData(socket) { return new Promise((resolve, reject) => { let buffer = Buffer.alloc(0); socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); if (buffer.includes('SSH-BANNER-TEST\r\n')) resolve(buffer.toString('latin1')) }); socket.once('error', reject); socket.resume() }) }

test('raw HTTP CONNECT and SOCKS5 tunnels deliver coalesced target banner, including an IPv6 literal target request', async t => {
  const target = await startBannerTarget(); const http = await startHttpProxy(); const socks = await startSocksProxy(); let socksV6
  t.after(async () => { await http.close(); await socks.close(); await socksV6?.close(); await target.close() })
  for (const [proxy, host, expectedHost] of [[{ mode:'http', host:'127.0.0.1', port:http.port }, '127.0.0.1', '127.0.0.1'], [{ mode:'socks5', host:'127.0.0.1', port:socks.port }, '127.0.0.1', '127.0.0.1']]) {
    const socket = await openProxyTunnel({ proxy, targetHost:host, targetPort:target.port, timeoutMs:1000 }); t.after(() => socket.destroy()); const data = await firstData(socket); assert.match(data, /^SSH-BANNER-TEST/); assert.equal(socket.destroyed, false)
  }
  assert.deepEqual(http.requests, [{ host:'127.0.0.1', port:target.port }]); assert.deepEqual(socks.requests, [{ atyp:1, host:'127.0.0.1', port:target.port }])
  // A capture proxy accepts the SOCKS request and immediately supplies application bytes in the same write as the reply.
  socksV6 = net.createServer(client => { track(new Set(), client); let b = Buffer.alloc(0); let greeted = false; client.on('data', chunk => { b = Buffer.concat([b, chunk]); if (!greeted && b.length >= 3) { greeted = true; b = b.subarray(3); client.write(Buffer.from([5, 0])) } else if (greeted && b.length >= 22) { assert.equal(b[3], 4); assert.deepEqual([...b.subarray(4, 20)], new Array(14).fill(0).concat([0, 1])); client.write(Buffer.concat([Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]), Buffer.from('SSH-BANNER-TEST\r\n')])); client.pause() } }) }); const v6port = await listen(socksV6); const v6 = await openProxyTunnel({ proxy:{ mode:'socks5', host:'127.0.0.1', port:v6port }, targetHost:'::1', targetPort:2222, timeoutMs:1000 }); t.after(() => v6.destroy()); t.after(() => closed(socksV6)); assert.match(await firstData(v6), /^SSH-BANNER-TEST/)
})

test('proxy handshake errors are classified: authentication required, HTTP refusal, SOCKS refusal, timeout and cancellation', async t => {
  const servers = []; const rawServer = async options => { const s = options.http ? await startHttpProxy({ status:options.status, stall:options.stall }) : await startSocksProxy(options); servers.push(s); return s }; t.after(async () => { for (const s of servers) await s.close() })
  const call = (proxy, extra={}) => openProxyTunnel({ proxy, targetHost:'127.0.0.1', targetPort:22, timeoutMs:extra.timeout || 1000, signal:extra.signal })
  const h407 = await rawServer({ http:true, status:407 }); await assert.rejects(call({ mode:'http', host:'127.0.0.1', port:h407.port }), error => error.code === 'PROXY_AUTH_UNSUPPORTED' && error.httpStatus === 407)
  const sAuth = await rawServer({ method:255 }); await assert.rejects(call({ mode:'socks5', host:'127.0.0.1', port:sAuth.port }), error => error.code === 'PROXY_AUTH_UNSUPPORTED')
  const h403 = await rawServer({ http:true, status:403 }); await assert.rejects(call({ mode:'http', host:'127.0.0.1', port:h403.port }), error => error.code === 'PROXY_REJECTED' && error.httpStatus === 403)
  const s5 = await rawServer({ reply:5 }); await assert.rejects(call({ mode:'socks5', host:'127.0.0.1', port:s5.port }), error => error.code === 'PROXY_REJECTED' && error.socksCode === 5)
  const stalled = await rawServer({ http:true, stall:true }); await assert.rejects(call({ mode:'http', host:'127.0.0.1', port:stalled.port }, { timeout:40 }), error => error.code === 'PROXY_TIMEOUT')
  const abort = new AbortController(); const abortedServer = await rawServer({ http:true, stall:true }); const pending = call({ mode:'http', host:'127.0.0.1', port:abortedServer.port }, { signal:abort.signal }); setTimeout(() => abort.abort(), 25); await assert.rejects(pending, error => error.code === 'PROXY_ABORTED'); const pre = new AbortController(); pre.abort(); await assert.rejects(call({ mode:'http', host:'127.0.0.1', port:abortedServer.port }, { signal:pre.signal }), error => error.code === 'PROXY_ABORTED')
})

function startSsh(hostKey) { const stats = { connections:0, accepted:0, clients:new Set() }; const server = new Server({ hostKeys:[hostKey] }, client => { stats.connections++; stats.clients.add(client); client.on('error', () => {}); client.on('close', () => stats.clients.delete(client)); client.on('authentication', ctx => { if (ctx.method === 'password' && ctx.username === 'alice' && ctx.password === 'correct-horse-7') { stats.accepted++; return ctx.accept() } ctx.reject(['password']) }) }); return { server, stats } }
const hostDraft = (port, options) => ({ name:'Proxy SSH', address:'127.0.0.1', port, username:'alice', note:'real ssh via proxy', folderId:null, authType:'password', credential:{ mode:'none' }, options })
test('real SSH completes through HTTP and SOCKS5 proxies; closing proxy cannot inherit an old address and new connections freeze their own proxy settings', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-proxy-')); const store = openShellDockStore({ dataDir:dir }); const service = createConnectionService({ store, readyTimeout:2500 }); const hostKey = utils.generateKeyPairSync('rsa', { bits:2048 }).private; const ssh = startSsh(hostKey); const sshPort = await listen(ssh.server); const http = await startHttpProxy(); const socks = await startSocksProxy();
  t.after(async () => { await service.dispose(); await http.close(); await socks.close(); for (const c of ssh.stats.clients) { c.end?.(); c.destroy?.() } await closed(ssh.server); store.close(); fs.rmSync(dir, { recursive:true, force:true }) })
  const h = await service.saveHost(hostDraft(sshPort, { proxy:{ mode:'http', host:'127.0.0.1', port:http.port } })); let challenge; await assert.rejects(service.connect({ id:h.id, password:'correct-horse-7' }), error => { challenge = error; return error.code === 'HOST_KEY_UNKNOWN' }); assert.equal(http.requests.length, 1); assert.equal(ssh.stats.accepted, 0); await service.trustHostKey({ challengeId:challenge.details.challengeId })
  const viaHttp = await service.connect({ id:h.id, password:'correct-horse-7' }); assert.equal(viaHttp.sessionId.length > 0, true); assert.deepEqual(viaHttp.proxy, { mode:'http', host:'127.0.0.1', port:http.port }); assert.equal(http.requests.length, 2); assert.deepEqual(http.requests.at(-1), { host:'127.0.0.1', port:sshPort }); assert.equal(ssh.stats.accepted, 1); assert.ok(!JSON.stringify(viaHttp).includes('correct-horse-7'))
  let rev = (await service.bootstrap()).hosts[0].revision; await service.saveHost({ ...hostDraft(sshPort, { proxy:{ mode:'socks5', host:'127.0.0.1', port:socks.port } }), id:h.id, baseRevision:rev }); const viaSocks = await service.connect({ id:h.id, password:'correct-horse-7' }); assert.deepEqual(viaSocks.proxy, { mode:'socks5', host:'127.0.0.1', port:socks.port }); assert.deepEqual(socks.requests, [{ atyp:1, host:'127.0.0.1', port:sshPort }]); assert.equal(ssh.stats.accepted, 2); assert.deepEqual(service.getSessions().find(s => s.sessionId === viaHttp.sessionId).proxy, { mode:'http', host:'127.0.0.1', port:http.port }); const httpCalls = http.requests.length
  rev = (await service.bootstrap()).hosts[0].revision; await service.saveHost({ ...hostDraft(sshPort, { proxy:{ mode:'direct' } }), id:h.id, baseRevision:rev }); const direct = await service.connect({ id:h.id, password:'correct-horse-7' }); assert.deepEqual(direct.proxy, { mode:'direct' }); assert.equal(http.requests.length, httpCalls); assert.equal(socks.requests.length, 1); assert.equal(ssh.stats.accepted, 3); assert.deepEqual(service.getSessions().find(s => s.sessionId === viaSocks.sessionId).proxy, { mode:'socks5', host:'127.0.0.1', port:socks.port })
})

test('proxy authentication requirements and timeouts surface as actionable connection errors before SSH credentials or a session are created', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-proxy-errors-')); const store = openShellDockStore({ dataDir:dir }); let clients = 0; const service = createConnectionService({ store, readyTimeout:180, sshClientFactory: config => { clients++; return new ssh2.Client() } }); const authProxy = await startHttpProxy({ status:407 }); const stall = await startSocksProxy({ stall:true });
  t.after(async () => { await service.dispose(); await authProxy.close(); await stall.close(); store.close(); fs.rmSync(dir, { recursive:true, force:true }) })
  let h = await service.saveHost(hostDraft(22, { proxy:{ mode:'http', host:'127.0.0.1', port:authProxy.port } })); let error; await assert.rejects(service.connect({ id:h.id, password:'correct-horse-7' }), e => { error = e; return e.code === 'PROXY_AUTH_UNSUPPORTED' && e.status === 502 && e.details.stage === 'proxy' && e.details.reason === 'PROXY_AUTH_UNSUPPORTED' && /通过 HTTP 代理.*当前版本尚未支持代理认证/.test(e.message) }); assert.equal(clients, 0); assert.equal(service.getSessions().length, 0); assert.ok(!JSON.stringify(error).includes('correct-horse-7')); assert.equal((await service.bootstrap()).hosts[0].lastConnectAt, null)
  h = await service.saveHost({ ...hostDraft(22, { proxy:{ mode:'socks5', host:'127.0.0.1', port:stall.port } }), id:h.id, baseRevision:h.revision }); await assert.rejects(service.connect({ id:h.id, password:'correct-horse-7' }), e => e.code === 'PROXY_TIMEOUT' && e.status === 504 && /SOCKS5 代理/.test(e.message)); assert.equal(clients, 0); assert.equal(service.getSessions().length, 0)
  clients = 0; h = await service.saveHost({ ...hostDraft(22, { proxy:{ mode:'http', host:'127.0.0.1', port:authProxy.port } }), id:h.id, baseRevision:h.revision }); const attemptId = crypto.randomUUID(); await service.cancel({ attemptId }); await assert.rejects(service.connect({ id:h.id, password:'correct-horse-7', attemptId }), { code:'CONNECT_CANCELLED' }); assert.equal(clients, 0); assert.equal(authProxy.requests.length, 1, 'cancelled attempt must not open another proxy tunnel')
})
test('an unusable upstream immediately rejects and clears the handshake timer/listeners instead of leaking an uncaught timeout', async () => {
  const upstream = new EventEmitter()
  await assert.rejects(openProxyTunnel({ proxy:{ mode:'http', host:'127.0.0.1', port:1 }, targetHost:'example.test', targetPort:22, upstreamSocket:upstream, timeoutMs:25 }), error => error.code === 'PROXY_PROTOCOL_ERROR')
  await new Promise(resolve => setTimeout(resolve,60))
  assert.equal(upstream.listenerCount('data'),0); assert.equal(upstream.listenerCount('error'),0); assert.equal(upstream.listenerCount('close'),0)
})
