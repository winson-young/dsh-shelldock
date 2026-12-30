import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import { performance } from 'node:perf_hooks'
import ssh2 from 'ssh2'

const { STATUS_CODE, OPEN_MODE } = ssh2.utils.sftp
const host = '127.0.0.1'

// Minimal, memory-only remote filesystem: one file per channel, fixed-size
// buffers for offset writes. No incoming path is ever passed to a host API.
function serve(sftp, files, bytesPerFile, counters) {
  let file
  const status = (id, code = STATUS_CODE.OK) => sftp.status(id, code)
  sftp.on('LSTAT', (id, path) => {
    if (!files.has(path)) return status(id, STATUS_CODE.NO_SUCH_FILE)
    sftp.attrs(id, { mode: 0o100600, size: files.get(path).length })
  })
  sftp.on('OPEN', (id, path, flags) => {
    if (flags & OPEN_MODE.WRITE) {
      if (files.has(path)) return status(id, STATUS_CODE.FAILURE)
      files.set(path, Buffer.alloc(bytesPerFile))
    }
    file = files.get(path)
    if (!file) return status(id, STATUS_CODE.NO_SUCH_FILE)
    sftp.handle(id, Buffer.from([1]))
  })
  sftp.on('WRITE', (id, handle, offset, data) => {
    if (!file || offset + data.length > file.length) return status(id, STATUS_CODE.FAILURE)
    counters.writeBytes += data.copy(file, offset)
    status(id)
  })
  sftp.on('READ', (id, handle, offset, length) => {
    if (!file || offset >= file.length) return status(id, STATUS_CODE.EOF)
    const data = file.subarray(offset, offset + length)
    counters.readBytes += data.length
    sftp.data(id, data)
  })
  sftp.on('CLOSE', id => { file = null; status(id) })
  sftp.on('RENAME', (id, from, to) => {
    if (!files.has(from) || files.has(to)) return status(id, STATUS_CODE.FAILURE)
    files.set(to, files.get(from))
    files.delete(from)
    status(id)
  })
  sftp.on('REMOVE', (id, path) => status(id, files.delete(path) ? STATUS_CODE.OK : STATUS_CODE.NO_SUCH_FILE))
}

// FIFO delivery of encrypted TCP bytes. Propagation overlaps across chunks;
// serialization time is charged independently on each full-duplex direction.
function forward(source, target, { oneWayMs, bytesPerSecond }) {
  let freeAt = 0
  const pending = []
  let timer
  function flush() {
    while (pending.length && !target.destroyed) {
      const wait = pending[0].due - performance.now()
      if (wait > 0) { timer = setTimeout(flush, Math.ceil(wait)); return }
      target.write(pending.shift().data)
    }
  }
  source.on('data', data => {
    const now = performance.now()
    freeAt = Math.max(now, freeAt) + data.length * 1000 / bytesPerSecond
    pending.push({ data, due: freeAt + oneWayMs })
    if (pending.length === 1) flush()
  })
  source.once('close', () => {
    clearTimeout(timer)
    target.destroy()
  })
}

// Count client operations until their callbacks, not individual wire fragments:
// ssh2 may split one 64 KiB read/write over multiple SFTP requests.
function observe(client, counters) {
  return {
    sftp(callback) {
      client.sftp((error, channel) => {
        if (error) return callback(error)
        callback(null, new Proxy(channel, {
          get(target, key) {
            const value = target[key]
            if (typeof value !== 'function') return value
            const send = value.bind(target)
            if (key !== 'read' && key !== 'write') return send
            return (...args) => {
              const done = args.pop()
              counters.peakInFlight = Math.max(counters.peakInFlight, ++counters.inFlight)
              return send(...args, (...result) => { counters.inFlight--; done(...result) })
            }
          },
        }))
      })
    },
  }
}

export async function withLoopback(bytesPerFile, link, run) {
  const password = randomBytes(32).toString('hex')
  const key = ssh2.utils.generateKeyPairSync('ed25519').private
  const publicKey = ssh2.utils.parseKey(key).getPublicSSH()
  const files = new Map()
  const counters = { readBytes: 0, writeBytes: 0, inFlight: 0, peakInFlight: 0 }
  const client = new ssh2.Client()
  const sockets = new Set()
  const servers = []
  const errors = []
  const onError = error => errors.push(error)
  function track(socket) {
    sockets.add(socket)
    socket.on('error', onError).setNoDelay(true)
    socket.once('close', () => sockets.delete(socket))
    return socket
  }
  async function listen(accept) {
    const server = net.createServer(socket => accept(track(socket)))
    server.listen(0, host)
    await once(server, 'listening')
    servers.push(server)
    return server.address().port
  }
  const ssh = new ssh2.Server({ hostKeys: [key] }, peer => {
    peer.on('error', onError)
    peer.on('authentication', ctx => ctx.method === 'password' && ctx.password === password ? ctx.accept() : ctx.reject())
    peer.on('ready', () => peer.on('session', accept => {
      accept().on('sftp', open => {
        const channel = open()
        channel.on('error', onError)
        serve(channel, files, bytesPerFile, counters)
      })
    }))
  })
  try {
    const port = await listen(socket => ssh.injectSocket(socket))
    const entry = link ? await listen(front => {
      const back = track(net.connect({ host, port }))
      forward(front, back, link)
      forward(back, front, link)
    }) : port
    let cipher
    client.on('handshake', negotiated => { cipher = negotiated.cs.cipher })
    client.on('error', onError)
    const ready = once(client, 'ready')
    client.connect({ host, port: entry, username: 'fixture', password, hostVerifier: value => value.equals(publicKey) })
    client.setNoDelay(true)
    await ready
    await run({ files, counters, cipher, client: observe(client, counters) })
    if (errors.length) throw errors[0]
  } finally {
    client.destroy()
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  }
}
