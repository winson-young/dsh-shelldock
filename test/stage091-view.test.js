import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import ssh2 from 'ssh2'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { handleRemoteApi } from '../src/host/api-remote.js'
import { FILE_VIEW_PAGE_BYTES as PAGE, FILE_VIEW_IMAGE_BYTES as IMAGE_MAX, readRemoteFileView } from '../src/host/file-view.js'

const failure = code => Object.assign(new Error('synthetic SFTP failure'), { code })
class Files {
  constructor() { this.nodes = new Map(); this.calls = []; this.channels = []; this.hook = null; this.maxRead = Infinity; this.client = new EventEmitter(); this.client.sftp = cb => { this.calls.push({ method: 'sftp' }); queueMicrotask(() => cb(null, this.channel())) } }
  put(path, bytes, attrs = {}) { this.nodes.set(path, { bytes: Buffer.from(bytes), mode: 0o100644, mtime: 100, uid: 1000, gid: 1000, ...attrs }); return this }
  attrs(node) { const { bytes, ...attrs } = node; return { size: bytes.length, ...attrs } }
  channel() {
    const channel = new EventEmitter(); channel.handles = new Map(); channel.ended = false; this.channels.push(channel)
    const call = (method, args, cb) => {
      const target = method === 'read' || method === 'fstat' || method === 'close' ? channel.handles.get(args[0]) : args[0]
      this.calls.push({ method, path: target, ...(method === 'open' ? { flags: args[1] } : {}), ...(method === 'read' ? { offset: args[2], length: args[3], position: args[4] } : {}) })
      const run = () => {
        const node = this.nodes.get(target)
        if (method === 'close') { channel.handles.delete(args[0]); return cb(null) }
        if (!node) return cb(failure(2))
        if (method === 'lstat' || method === 'fstat') return cb(null, this.attrs(node))
        if (method === 'open') { assert.equal(args[1], 'r'); const handle = Buffer.from(String(channel.handles.size + 1)); channel.handles.set(handle, target); return cb(null, handle) }
        if (method === 'read') {
          const [, buffer, offset, length, position] = args
          const count = Math.max(0, Math.min(length, this.maxRead, (node.size ?? node.bytes.length) - position))
          if (node.size !== undefined && node.size > node.bytes.length) buffer.fill(65, offset, offset + count)
          else node.bytes.copy(buffer, offset, position, position + count)
          return cb(null, count, buffer)
        }
        throw new Error('Unexpected method: ' + method)
      }
      queueMicrotask(() => { if (!this.hook?.({ method, args, target, node: this.nodes.get(target), cb, run, channel })) run() })
    }
    for (const method of ['lstat', 'fstat', 'open', 'read', 'close']) channel[method] = (...args) => { const cb = args.pop(); call(method, args, cb) }
    channel.end = () => { channel.ended = true; channel.handles.clear(); channel.emit('close') }
    return channel
  }
  clean() { assert.ok(this.channels.every(channel => channel.ended && channel.handles.size === 0)); assert.equal(this.client.listenerCount('close'), 0) }
}

async function setup(t, files = new Files().put('/note', 'hello')) {
  let editorCalls = 0
  const connections = { getSessionClient: id => id === 'S1' ? files.client : null }
  const handler = createApiHandler({ connections, editor: { open() { editorCalls++; throw new Error('must not open editor') } } })
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(async () => { await handler.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); files.clean(); assert.equal(editorCalls, 0) })
  const base = 'http://127.0.0.1:' + server.address().port + SHELLDOCK_API_PREFIX + '/files/view'
  const request = async (body = { sessionId: 'S1', path: '/note' }, method = 'POST') => {
    const response = await fetch(base, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, data: await response.json(), headers: response.headers }
  }
  const view = async (path = '/note', extra = {}) => { const response = await request({ sessionId: 'S1', path, ...extra }); assert.equal(response.status, 200, JSON.stringify(response.data)); return response.data }
  return { files, request, view, base }
}
const errorIs = (response, status, code) => { assert.equal(response.status, status, JSON.stringify(response.data)); assert.equal(response.data.ok, false); assert.equal(response.data.error.code, code) }
const png = (width = 1, height = 1) => { const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=', 'base64'); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20); return bytes }
const jpeg = (width = 1, height = 1) => { const bytes = Buffer.from([255,216,255,192,0,11,8,0,0,0,0,1,1,17,0,255,217]); bytes.writeUInt16BE(height, 7); bytes.writeUInt16BE(width, 9); return bytes }
const webp = (kind = 'VP8X', width = 1, height = 1) => { const bytes = Buffer.alloc(30); bytes.write('RIFF'); bytes.writeUInt32LE(22, 4); bytes.write('WEBP', 8); bytes.write(kind, 12); bytes.writeUInt32LE(10, 16); if (kind === 'VP8X') { bytes.writeUIntLE(width - 1, 24, 3); bytes.writeUIntLE(height - 1, 27, 3) } else if (kind === 'VP8 ') { bytes.set([157,1,42],23); bytes.writeUInt16LE(width,26); bytes.writeUInt16LE(height,28) } else { bytes[20] = 47; const bits = (width-1) | ((height-1) << 14); bytes.writeUInt32LE(bits >>> 0,21) } return bytes }

test('09.1 HTTP route: text, empty, literal HTML/SVG, BOM, readonly handles and response headers', async t => {
  const files = new Files().put('/note', '中文😀 <script>alert(1)</script>').put('/empty', '').put('/picture.svg', '<svg onload="alert(1)"></svg>').put('/bom', Buffer.from([239,187,191,65]))
  const { request, view } = await setup(t, files)
  const response = await request(); assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  const value = response.data; assert.equal(value.kind, 'text'); assert.equal(value.text, files.nodes.get('/note').bytes.toString()); assert.equal(value.size, Buffer.byteLength(value.text)); assert.equal(value.end, value.size); assert.equal(value.start, 0); assert.equal(value.pages, 1); assert.match(value.version, /^[a-f0-9]{64}$/)
  assert.deepEqual(await view('/empty'), { ok: true, kind: 'text', size: 0, page: 0, pages: 1, version: (await view('/empty')).version, start: 0, end: 0, text: '' })
  assert.equal((await view('/picture.svg')).kind, 'text'); assert.equal((await view('/bom')).text.charCodeAt(0), 0xfeff)
  assert.ok(files.calls.filter(call => call.method === 'open').every(call => call.flags === 'r')); files.clean()
})

test('09.1 HTTP route validates method, session, path, page, required versions and request size', async t => {
  const { files, request } = await setup(t)
  errorIs(await request(undefined, 'GET'), 405, 'METHOD_NOT_ALLOWED')
  errorIs(await request(undefined, 'PUT'), 405, 'METHOD_NOT_ALLOWED')
  for (const sessionId of ['', null, 0]) errorIs(await request({ sessionId, path: '/note' }), 400, 'INVALID_SESSION')
  errorIs(await request({ sessionId: 'gone', path: '/note' }), 409, 'NOT_CONNECTED')
  for (const path of ['', '/', 'note', '/a/', '/a/../b', '/a/./b', '/a//b', '/a' + String.fromCharCode(0), 4]) errorIs(await request({ sessionId: 'S1', path }), 400, 'INVALID_PATH')
  for (const page of [-1, 0.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) errorIs(await request({ sessionId: 'S1', path: '/note', page }), 400, 'FILE_VIEW_INVALID_PAGE')
  for (const version of ['', ' ', null, 0, 'x'.repeat(257)]) errorIs(await request({ sessionId: 'S1', path: '/note', version }), 400, 'FILE_VIEW_INVALID_VERSION')
  errorIs(await request({ sessionId: 'S1', path: '/note', page: 1 }), 400, 'FILE_VIEW_INVALID_VERSION')
  errorIs(await request({ sessionId: 'S1', path: '/note', extra: 'x'.repeat(17000) }), 413, 'PAYLOAD_TOO_LARGE')
  errorIs(await request(null), 400, 'INVALID_JSON'); assert.equal(files.calls.length, 0)
})

test('09.1 HTTP route joins UTF-8 pages without loss, repetition or an empty final page', async t => {
  const files = new Files(); const { view, request } = await setup(t, files)
  for (const scalar of ['¢', '中', '😀']) for (let split = 1; split < Buffer.byteLength(scalar); split++) {
    const text = 'a'.repeat(PAGE - split) + scalar + '后'.repeat(PAGE / 2)
    files.put('/utf8', text); const first = await view('/utf8'); const results = [first]
    for (let page = 1; page < first.pages; page++) results.push(await view('/utf8', { page, version: first.version }))
    assert.equal(results.map(value => value.text).join(''), text)
    for (let index = 1; index < results.length; index++) assert.equal(results[index].start, results[index - 1].end)
    assert.equal(results.at(-1).end, Buffer.byteLength(text)); assert.ok(results.every(value => value.end - value.start <= PAGE + 3))
    errorIs(await request({ sessionId: 'S1', path: '/utf8', page: first.pages, version: first.version }), 416, 'FILE_VIEW_PAGE_RANGE')
  }
  files.put('/tail', 'x'.repeat(PAGE - 2) + '中'); const first = await view('/tail'); const last = await view('/tail', { page: 1, version: first.version }); assert.equal(first.size, PAGE + 1); assert.equal(last.text, '中'); assert.equal(first.end, last.start)
})

test('09.1 huge files use bounded random reads and handle SFTP partial reads', async t => {
  const files = new Files().put('/huge', '', { size: 2 ** 40 }); files.maxRead = 997
  const { view } = await setup(t, files); const first = await view('/huge'); files.calls.length = 0
  const result = await view('/huge', { page: 1000000, version: first.version }); assert.equal(result.text, 'A'.repeat(PAGE)); assert.equal(result.start, 1000000 * PAGE)
  const reads = files.calls.filter(call => call.method === 'read'); assert.ok(reads.every(call => call.length <= 32768)); assert.ok(reads.length < 100); assert.ok(reads.reduce((sum, call) => sum + Math.min(call.length, 997), 0) <= PAGE + 4096 + 6)
})

test('09.1 HTTP route rejects binary, NUL, invalid UTF-8 and malformed cross-page bytes', async t => {
  const files = new Files(); const { request } = await setup(t, files)
  for (const [index, bytes] of [Buffer.from([65,0,66]), Buffer.from([0xff]), Buffer.from([0xc0,0xaf]), Buffer.from([0xed,0xa0,0x80]), Buffer.from([0xf0,0x9f]), Buffer.concat([Buffer.alloc(PAGE - 1,65), Buffer.from([0xe4,0x41,0x80])])].entries()) {
    files.put('/bad' + index, bytes); errorIs(await request({ sessionId: 'S1', path: '/bad' + index }), 415, 'FILE_VIEW_NOT_TEXT')
  }
})

test('09.1 HTTP route rejects symlinks, directories, sockets, devices and unusable metadata before opening', async t => {
  const files = new Files(); const { request } = await setup(t, files)
  for (const mode of [0o120777,0o040755,0o010600,0o020600,0o060600,0o140600,0]) { files.put('/special', '', { mode }); errorIs(await request({ sessionId: 'S1', path: '/special' }), 415, 'FILE_VIEW_NOT_REGULAR') }
  for (const attrs of [{ size: -1 }, { size: Number.MAX_SAFE_INTEGER + 1 }, { mtime: undefined }, { mtime: NaN }]) { files.put('/meta', '', attrs); errorIs(await request({ sessionId: 'S1', path: '/meta' }), 502, 'FILE_VIEW_INVALID_METADATA') }
  assert.equal(files.calls.some(call => call.method === 'open'), false)
})

test('09.1 HTTP route detects stale versions and changes before/after reads', async t => {
  const files = new Files().put('/note', 'a'.repeat(PAGE + 100)); const { view, request } = await setup(t, files); const first = await view()
  files.nodes.get('/note').mtime++; errorIs(await request({ sessionId: 'S1', path: '/note', page: 1, version: first.version }), 409, 'FILE_VIEW_CHANGED')
  files.put('/other', 'a'.repeat(PAGE + 100)); errorIs(await request({ sessionId: 'S1', path: '/other', version: first.version }), 409, 'FILE_VIEW_CHANGED')
  for (const phase of ['open', 'read', 'final-lstat']) {
    let stats = 0, done = false
    files.hook = ({ method, node }) => { if (method === 'lstat') stats++; if (!done && (method === phase || (phase === 'final-lstat' && stats === 3))) { done = true; node.mtime++ } }
    errorIs(await request({ sessionId: 'S1', path: '/note' }), 409, 'FILE_VIEW_CHANGED'); files.clean()
  }
  files.hook = null
})

test('09.1 HTTP route recognizes PNG/JPEG/WebP by bytes and returns exact bounded image data', async t => {
  const files = new Files(); const { view, request } = await setup(t, files)
  for (const [mime, bytes] of [['image/png',png()], ['image/jpeg',jpeg()], ...['VP8X','VP8 ','VP8L'].map(kind => ['image/webp',webp(kind)])]) {
    files.put('/image.no-extension', bytes); const result = await view('/image.no-extension'); assert.equal(result.kind, 'image'); assert.equal(result.mime, mime); assert.equal(result.pages, 1); assert.equal(result.end, bytes.length); assert.deepEqual(Buffer.from(result.base64,'base64'), bytes)
    errorIs(await request({ sessionId: 'S1', path: '/image.no-extension', page: 1, version: result.version }), 416, 'FILE_VIEW_PAGE_RANGE')
  }
  files.put('/fake.png', 'plain text'); assert.equal((await view('/fake.png')).kind, 'text')
})

test('09.1 HTTP route rejects oversized, high-pixel and malformed images before full reads', async t => {
  const files = new Files(); const { request } = await setup(t, files)
  for (const bytes of [png(5000,4000), jpeg(5000,4000), webp('VP8X',5000,4000)]) { files.put('/pixels',bytes); errorIs(await request({ sessionId:'S1', path:'/pixels' }),413,'FILE_VIEW_IMAGE_DIMENSIONS') }
  for (const bytes of [png().subarray(0,20), jpeg().subarray(0,12), webp().subarray(0,24), png(0,1)]) { files.put('/broken',bytes); errorIs(await request({ sessionId:'S1', path:'/broken' }),415,'FILE_VIEW_INVALID_IMAGE') }
  files.put('/large', Buffer.concat([png(),Buffer.alloc(IMAGE_MAX)])); files.calls.length = 0
  errorIs(await request({ sessionId:'S1', path:'/large' }),413,'FILE_VIEW_IMAGE_TOO_LARGE'); assert.equal(files.calls.filter(call => call.method === 'read').reduce((sum,call) => sum + call.length,0),4096)
})

test('09.1 returned image preserves validated header across same-metadata content changes', async t => {
  const original = Buffer.concat([png(), Buffer.alloc(6000)]); const files = new Files().put('/image',original); const { view } = await setup(t,files)
  let replaced = false
  files.hook = ({ method, args, node, run }) => { if (method === 'read' && args[4] === 0 && !replaced) { replaced = true; run(); const next = Buffer.from(node.bytes); next.writeUInt32BE(100000,16); node.bytes = next; return true } }
  const result = await view('/image'); const returned = Buffer.from(result.base64,'base64'); assert.deepEqual(returned.subarray(0,4096),original.subarray(0,4096)); assert.equal(files.calls.filter(call => call.method === 'read' && call.position === 0).length,1)
})

test('09.1 HTTP route maps missing/denied/disconnected/read failures and closes handles', async t => {
  const files = new Files().put('/note','hello'); const { request } = await setup(t,files)
  errorIs(await request({sessionId:'S1',path:'/missing'}),404,'SFTP_NOT_FOUND')
  for (const [code,status,expected] of [[3,403,'SFTP_PERMISSION_DENIED'],[6,409,'NOT_CONNECTED'],[4,502,'FILE_VIEW_READ_FAILED']]) { files.hook = ({method,cb}) => { if (method === 'read') { cb(failure(code)); return true } }; errorIs(await request(),status,expected); files.clean() }
  files.hook = ({method,cb}) => { if (method === 'read') { cb(null,0); return true } }; errorIs(await request(),409,'FILE_VIEW_CHANGED')
})

test('09.1 request cancellation closes blocked reads and releases route listeners', async () => {
  const files = new Files().put('/note','hello'); const req = new EventEmitter(), res = new EventEmitter(); let reading
  const started = new Promise(resolve => { reading = resolve }); files.hook = ({method}) => { if (method === 'read') { reading(); return true } }
  const pending = handleRemoteApi({ req,res,route:'/files/view',method:'POST',connections:{getSessionClient:()=>files.client},readJson:async()=>({sessionId:'S1',path:'/note'}),send:()=>assert.fail('cancelled request must not send') })
  await started; res.emit('close'); await assert.rejects(pending,error=>error.code==='FILE_VIEW_CANCELLED'); await new Promise(resolve=>setImmediate(resolve)); files.clean(); assert.equal(req.listenerCount('aborted'),0); assert.equal(res.listenerCount('close'),0)
})

test('09.1 cancelled channel acquisition/open, disconnect and timeout settle and clean late resources', async t => {
  const files = new Files().put('/note','hello'); await setup(t,files)
  const controller = new AbortController(); let callback; const lateClient = {sftp:cb=>{callback=cb}}
  const waiting = readRemoteFileView(lateClient,{path:'/note'},{signal:controller.signal}); controller.abort(); await assert.rejects(waiting,error=>error.code==='FILE_VIEW_CANCELLED'); const late = files.channel(); callback(null,late); assert.equal(late.ended,true)
  let opening, release; const opened = new Promise(resolve=>{opening=resolve}); const abortOpen = new AbortController()
  files.hook = ({method,run}) => { if(method==='open'){release=run;opening();return true} }
  const pending = readRemoteFileView(files.client,{path:'/note'},{signal:abortOpen.signal}); await opened; abortOpen.abort(); await assert.rejects(pending,error=>error.code==='FILE_VIEW_CANCELLED'); release(); await new Promise(resolve=>setImmediate(resolve)); files.clean()
  files.hook = ({method}) => method==='read'; await assert.rejects(readRemoteFileView(files.client,{path:'/note'},{timeoutMs:15}),error=>error.code==='FILE_VIEW_TIMEOUT'); files.clean()
  files.hook = ({method}) => { if(method==='read'){files.client.emit('close');return true} }; await assert.rejects(readRemoteFileView(files.client,{path:'/note'}),error=>error.code==='NOT_CONNECTED'); files.clean()
})

test('09.1 source modules contain no NUL bytes', () => {
  for(const file of ['../src/host/file-view.js','../src/host/api-remote.js']) assert.equal(readFileSync(new URL(file,import.meta.url)).includes(0),false)
})

test('09.1 HTTP route over real ssh2 SFTP preserves pages and closes read-only remote handles', { timeout: 10000 }, async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const bytes = Buffer.from('a'.repeat(PAGE - 1) + '😀' + '尾'.repeat(20000))
  const remoteHandles = new Map(), flagsSeen = [], connections = new Set()
  let writes = 0, nextHandle = 1
  const attrs = { mode: 0o100644, uid: 1000, gid: 1000, size: bytes.length, atime: 100, mtime: 100 }
  const server = new ssh2.Server({ hostKeys: [privateKey] }, connection => {
    connections.add(connection); connection.on('close', () => connections.delete(connection)); connection.on('error', () => {})
    connection.on('authentication', context => context.method === 'password' && context.username === 'preview' && context.password === 'isolated-test' ? context.accept() : context.reject())
    connection.on('ready', () => connection.on('session', accept => accept().on('sftp', acceptSftp => {
      const sftp = acceptSftp()
      sftp.on('LSTAT', (id, path) => path === '/remote.log' ? sftp.attrs(id, attrs) : sftp.status(id, 2))
      sftp.on('OPEN', (id, path, flags) => {
        flagsSeen.push(flags)
        if (flags !== 1 || path !== '/remote.log') return sftp.status(id, 3)
        const handle = Buffer.alloc(4); handle.writeUInt32BE(nextHandle++); remoteHandles.set(handle.toString('hex'), true); sftp.handle(id, handle)
      })
      sftp.on('FSTAT', (id, handle) => remoteHandles.has(handle.toString('hex')) ? sftp.attrs(id, attrs) : sftp.status(id, 4))
      sftp.on('READ', (id, handle, offset, length) => {
        if (!remoteHandles.has(handle.toString('hex'))) return sftp.status(id, 4)
        const slice = bytes.subarray(offset, offset + Math.min(length, 8192)); slice.length ? sftp.data(id, slice) : sftp.status(id, 1)
      })
      sftp.on('CLOSE', (id, handle) => { remoteHandles.delete(handle.toString('hex')); sftp.status(id, 0) })
      sftp.on('WRITE', id => { writes++; sftp.status(id, 3) })
    })))
  })
  const client = new ssh2.Client(); client.on('error', () => {})
  let httpServer, handler
  t.after(async () => {
    await handler?.dispose(); if (httpServer) { httpServer.closeAllConnections(); await new Promise(resolve => httpServer.close(resolve)) }
    client.destroy(); for (const connection of connections) connection.end(); await new Promise(resolve => server.close(resolve))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  client.connect({ host: '127.0.0.1', port: server.address().port, username: 'preview', password: 'isolated-test', readyTimeout: 3000, hostVerifier: key => key.equals(ssh2.utils.parseKey(privateKey).getPublicSSH()) })
  await once(client, 'ready')
  handler = createApiHandler({ connections: { getSessionClient: id => id === 'S1' ? client : null }, editor: { open() { assert.fail('editor must not be used') } } })
  httpServer = http.createServer(handler); httpServer.listen(0, '127.0.0.1'); await once(httpServer, 'listening')
  const url = 'http://127.0.0.1:' + httpServer.address().port + SHELLDOCK_API_PREFIX + '/files/view'
  const results = []; let version
  for (let page = 0; page < Math.ceil(bytes.length / PAGE); page++) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'S1', path: '/remote.log', page, version }) })
    const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); version = value.version; results.push(value.text)
  }
  assert.equal(results.join(''), bytes.toString()); assert.deepEqual(flagsSeen, [1, 1]); assert.equal(remoteHandles.size, 0); assert.equal(writes, 0)
})
