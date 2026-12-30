import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import ssh2 from 'ssh2'
import { MONITOR_MARKERS as M } from '../src/host/monitor.js'

export async function until(check, label, timeoutMs = 3000) {
  const end = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > end) throw Object.assign(new Error(label), { code: 'BENCH_WAIT_TIMEOUT' })
    await delay(5)
  }
}

// The fixture recognizes production read-only commands but never executes them.
function frame(kind, tick) {
  if (kind === 'monitor') {
    const values = { os: 'Linux', statA: `cpu ${100 + tick} 0 20 ${300 + tick * 3}\ncpu0 1 0 1 8`,
      statB: `cpu ${102 + tick} 0 20 ${306 + tick * 3}\ncpu0 1 0 1 8`,
      mem: 'MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\nSwapTotal: 1048576 kB\nSwapFree: 1048576 kB',
      load: '0.1 0.2 0.3', uptime: `${1000 + tick} 50`, host: 'synthetic-linux', ips: '127.0.0.1',
      net: `lo: ${1000 + tick * 1024} 0 0 0 0 0 0 0 ${2000 + tick * 512}\neth0: ${3000 + tick * 4096} 0 0 0 0 0 0 0 ${4000 + tick * 2048}`,
      fs: '10485760 4194304 6291456 40%', disk: `8:0:sda ${100 + tick} ${200 + tick}\nok 1`, top: '4242 2048 worker\nok 1' }
    return Object.entries(values).flatMap(([key, value]) => [M[key], value]).concat(M.end, '').join('\n')
  }
  if (kind === 'processes') return ['__SHELLDOCK_PROCESS_LIST_BEGIN__', `M\t${1000 + tick}\t100\tps`,
    `P\t4242\t100\t${10 + tick}\t0\tfixture\t2048\t2.5\tworker\t/usr/bin/worker\tworker --demo`,
    '__SHELLDOCK_PROCESS_LIST_END__', ''].join('\n')
  return ['__SHELLDOCK_NETWORK_BEGIN__', 'ss',
    'tcp\tLISTEN\t127.0.0.1:2200\t0.0.0.0:*\t4242\tworker\t001\t1001\t\t',
    `tcp\tESTAB\t127.0.0.1:2200\t127.0.0.1:50000\t4242\tworker\t002\t1002\t${1200 + tick * 100}\t${2400 + tick * 200}`,
    '__SHELLDOCK_NETWORK_END__', ''].join('\n')
}

export async function createFixture() {
  const password = randomBytes(32).toString('hex')
  const key = ssh2.utils.generateKeyPairSync('ed25519').private
  const publicKey = ssh2.utils.parseKey(key).getPublicSSH()
  const stats = { logins: 0, activeConnections: 0, activeChannels: 0, peakChannels: 0, activeExec: 0, peakExec: 0,
    openedChannels: 0, closedChannels: 0, shellChannels: 0, ptyRequests: 0, shellReceivedBytes: 0, shellOutputBytes: 0,
    execCommandBytes: 0, execOutputBytes: 0, outputBackpressureTicks: 0, fixtureErrors: 0, expectedDisconnectErrors: 0,
    execCounts: { monitor: 0, processes: 0, network: 0 }, perSession: [] }
  const clients = [], peers = new Set(), sockets = [], serverSockets = new Set(), ptys = [], timers = new Set(), held = new Set()
  const events = new EventEmitter()
  let serial = 0, outputEnabled = true, closing = false
  function error() {
    if (closing) return
    if (this?.benchExpectedClose || this?._client?.benchExpectedClose) stats.expectedDisconnectErrors++
    else stats.fixtureErrors++
  }
  const ssh = new ssh2.Server({ hostKeys: [key] }, peer => {
    peers.add(peer); peer.on('error', error)
    peer.once('close', () => { peers.delete(peer); if (peer.benchReady) stats.activeConnections-- })
    peer.on('authentication', ctx => ctx.method === 'password' && ctx.username === 'fixture' && ctx.password === password ? ctx.accept() : ctx.reject())
    peer.on('ready', () => {
      const index = stats.logins++
      peer.benchIndex = index
      peer.benchReady = true; stats.activeConnections++
      const local = { monitor: 0, processes: 0, network: 0, active: { monitor: 0, processes: 0, network: 0 }, peak: { monitor: 0, processes: 0, network: 0 } }
      stats.perSession[index] = local
      peer.on('session', accept => {
        const session = accept()
        session.on('pty', acceptPty => { stats.ptyRequests++; acceptPty?.() })
        const track = (channel, kind) => {
          stats.openedChannels++; stats.activeChannels++; stats.peakChannels = Math.max(stats.peakChannels, stats.activeChannels)
          if (kind) { stats.activeExec++; stats.peakExec = Math.max(stats.peakExec, stats.activeExec); local.active[kind]++; local.peak[kind] = Math.max(local.peak[kind], local.active[kind]) }
          channel.on('error', error)
          // ssh2 emits server close only after the readable side has drained.
          // Exec has no stdin payload, but still must consume its EOF.
          channel.resume()
          channel.once('close', () => { stats.closedChannels++; stats.activeChannels--; if (kind) { stats.activeExec--; local.active[kind]-- } })
        }
        session.on('shell', acceptShell => {
          const channel = acceptShell(); track(channel); stats.shellChannels++
          let blocked = false, input = ''
          channel.on('drain', () => { blocked = false })
          const timer = setInterval(() => {
            if (!outputEnabled || index !== 0 || channel.destroyed) return
            if (blocked) { stats.outputBackpressureTicks++; return }
            const data = 'synthetic-output '.repeat(64) + '\n'
            stats.shellOutputBytes += Buffer.byteLength(data); blocked = !channel.write(data)
          }, 20)
          timers.add(timer)
          channel.once('close', () => { clearInterval(timer); timers.delete(timer) })
          channel.on('data', chunk => {
            stats.shellReceivedBytes += chunk.length; input += chunk.toString()
            let end
            while ((end = input.indexOf('\n')) >= 0) {
              const line = input.slice(0, end); input = input.slice(end + 1)
              if (/^BENCH:[0-9]+$/.test(line)) channel.write(`ECHO:${line.slice(6)}\n`)
            }
            if (input.length > 4096) input = ''
          })
        })
        session.on('exec', (acceptExec, reject, info) => {
          const kind = info.command.includes(M.os) ? 'monitor' : info.command.includes('__SHELLDOCK_PROCESS_LIST_BEGIN__') ? 'processes' : info.command.includes('__SHELLDOCK_NETWORK_BEGIN__') ? 'network' : null
          if (!kind) { stats.fixtureErrors++; reject(); return }
          const channel = acceptExec(); track(channel, kind)
          stats.execCounts[kind]++; local[kind]++; stats.execCommandBytes += Buffer.byteLength(info.command)
          if (held.has(`${index}:${kind}`)) return
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (channel.destroyed) return
            const output = frame(kind, local[kind]); stats.execOutputBytes += Buffer.byteLength(output)
            channel.write(output); channel.exit(0); channel.end()
          }, kind === 'monitor' ? 80 : 8)
          timers.add(timer)
          channel.once('close', () => { clearTimeout(timer); timers.delete(timer) })
        })
      })
    })
  })
  const server = net.createServer(socket => {
    serverSockets.add(socket); socket.setNoDelay(true); socket.on('error', error)
    socket.once('close', () => serverSockets.delete(socket)); ssh.injectSocket(socket)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const port = server.address().port
  async function connect() {
    const socket = net.connect({ host: '127.0.0.1', port }); socket.setNoDelay(true); socket.on('error', error); sockets.push(socket)
    const client = new ssh2.Client(); clients.push(client); client.on('error', error)
    const ready = once(client, 'ready')
    client.connect({ sock: socket, username: 'fixture', password, hostVerifier: value => value.equals(publicKey), readyTimeout: 5000 })
    await ready; return client
  }
  async function shell(client, sessionIndex) {
    const channel = await new Promise((resolve, reject) => client.shell({ term: 'xterm', cols: 80, rows: 24 }, (e, c) => e ? reject(e) : resolve(c)))
    const pending = new Map(); let text = '', receivedBytes = 0
    channel.on('error', error)
    channel.on('data', chunk => {
      receivedBytes += chunk.length; text += chunk.toString()
      let end
      while ((end = text.indexOf('\n')) >= 0) {
        const line = text.slice(0, end); text = text.slice(end + 1)
        if (line.startsWith('ECHO:')) pending.get(Number(line.slice(5)))?.()
      }
      if (text.length > 8192) text = text.slice(-4096)
    })
    const entry = { channel, sessionIndex, get receivedBytes() { return receivedBytes }, async probe() {
      const id = ++serial, start = performance.now(); let writeMs
      const echoed = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error('echo'), { code: 'BENCH_ECHO_TIMEOUT' })) }, 1500)
        pending.set(id, () => { clearTimeout(timer); pending.delete(id); resolve(performance.now() - start) })
      })
      try { channel.write(`BENCH:${id}\n`); writeMs = performance.now() - start }
      catch (e) { pending.get(id)?.(); await echoed; throw e }
      return { writeMs, echoMs: await echoed }
    } }
    ptys.push(entry); return entry
  }
  const connections = { getSessionClient: id => clients[Number(id.slice(1))]?.benchDisconnected ? null : clients[Number(id.slice(1))], isExecEnabled: () => true,
    onSessionEvent: fn => { events.on('session', fn); return () => events.off('session', fn) } }
  function disconnect(index) {
    clients[index].benchExpectedClose = true; sockets[index].benchExpectedClose = true
    for (const peer of peers) if (peer.benchIndex === index) peer.benchExpectedClose = true
    for (const socket of serverSockets) if (socket.remotePort === sockets[index].localPort) socket.benchExpectedClose = true
    clients[index].benchDisconnected = true
    events.emit('session', { sessionId: `s${index}`, status: 'disconnected', reason: 'disconnected' })
    clients[index].destroy()
  }
  function snapshot() { return { ...JSON.parse(JSON.stringify(stats)), encryptedClientRxBytes: sockets.reduce((n, s) => n + s.bytesRead, 0),
    encryptedClientTxBytes: sockets.reduce((n, s) => n + s.bytesWritten, 0), clientPtyRxBytes: ptys.reduce((n, p) => n + p.receivedBytes, 0),
    perPtyRxBytes: ptys.map(p => p.receivedBytes),
    openClientSockets: sockets.filter(s => !s.destroyed).length, openServerSockets: serverSockets.size, fixtureTimers: timers.size } }
  async function close() {
    closing = true; outputEnabled = false
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const client of clients) client.destroy()
    for (const peer of peers) peer.end()
    for (const socket of sockets) socket.destroy()
    for (const socket of serverSockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    await until(() => stats.activeChannels === 0 && stats.activeConnections === 0 && serverSockets.size === 0, 'cleanup')
  }
  return { connect, shell, clients, ptys, connections, stats, snapshot, disconnect, close,
    hold(index, kind, value = true) { const key = `${index}:${kind}`; if (value) held.add(key); else held.delete(key) } }
}
