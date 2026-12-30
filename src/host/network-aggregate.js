const DETAIL_LIMIT = 5000
const MAX_INTERVAL_MS = 30_000
const baselines = new WeakMap()

export function clearNetworkBaseline(client) {
  baselines.delete(client)
}

// proc may spell ::ffff:192.0.2.1 as ::ffff:c000:201. Keep the original
// spelling for display and copying; normalize only keys, preserving scope IDs.
function addressKey(ip) {
  if (!ip.includes(':')) return ip
  const [host, zone] = ip.split('%')
  let value = host.toLowerCase()
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice(7)
    if (mapped.includes('.')) value = mapped
    else if (/^[a-f0-9]{1,4}:[a-f0-9]{1,4}$/.test(mapped)) {
      const [a, b] = mapped.split(':').map(word => parseInt(word, 16))
      value = `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`
    }
  }
  return zone ? `${value}%${zone}` : value
}

function hasIdentity(socketId) {
  return socketId && !/^(?:(?:sk|ino):)?0+$/.test(socketId)
}

function uniqueSockets(sockets) {
  const unique = new Map()
  for (const socket of sockets) {
    const { proto, state, localIp, localPort, remoteIp, remotePort, pid, socketId } = socket
    if (/^TIME[-_]?WAIT$/.test(state)) continue
    // Equal endpoints alone do not prove two PIDs share one listener.
    const identity = hasIdentity(socketId) ? socketId : pid
    const key = JSON.stringify([proto, localIp, localPort, remoteIp, remotePort, identity])
    const other = unique.get(key)
    if (!other || (pid != null && (other.pid == null || pid < other.pid))) unique.set(key, socket)
  }
  return unique
}

function makeGroup(id, kind, { proto, pid, name, startTime, localIp, localPort }) {
  const listen = kind === 'listen'
  const entry = {
    id, kind, proto, pid, name: pid == null ? null : name,
    startTime: pid == null ? null : startTime ?? null,
    localIp: listen ? localIp : null, localPort: listen ? localPort : null,
    remoteCount: proto === 'tcp' ? 0 : null, connectionCount: proto === 'tcp' ? 0 : null,
    connections: [], detailsTruncated: false,
  }
  return { entry, peers: new Set(), totals: null }
}

function counter(value) {
  return /^\d{1,20}$/.test(value) ? BigInt(value) : null
}

function changes(socket, id, owner, previous, samples) {
  const up = counter(socket.acked), down = counter(socket.received)
  if (!hasIdentity(socket.socketId)) {
    return { up, down, sent: null, received: null }
  }
  const last = previous?.get(id)
  samples.set(id, { owner, name: socket.name, up, down })
  // A decrease invalidates the pair (counter reset or a reused inode). Never
  // subtract row totals: peers can disappear or arrive with large counters.
  const same = last?.owner === owner && last.name === socket.name &&
    !(up != null && last.up != null && up < last.up) &&
    !(down != null && last.down != null && down < last.down)
  const delta = (value, before) => value == null ? null : same && before != null ? value - before : 0n
  return { up, down, sent: delta(up, last?.up), received: delta(down, last?.down) }
}

function metrics(values, elapsed) {
  const rate = delta => delta == null ? null : delta === 0n ? 0 : Number(delta) * 1000 / elapsed
  return {
    upBps: rate(values?.sent), downBps: rate(values?.received),
    upBytes: values?.up == null ? null : Number(values.up),
    downBytes: values?.down == null ? null : Number(values.down),
  }
}

function addConnection(group, socket, id, values, elapsed) {
  const { remoteIp, remotePort, localIp, localPort, state } = socket
  const { entry, peers } = group
  if (entry.proto === 'tcp') {
    peers.add(addressKey(remoteIp))
    entry.remoteCount = peers.size
    entry.connectionCount++
  }
  if (values) {
    if (!group.totals) group.totals = { ...values }
    else for (const key of Object.keys(values)) {
      const total = group.totals[key], value = values[key]
      group.totals[key] = total == null || value == null ? null : total + value
    }
  }
  if (entry.connections.length < DETAIL_LIMIT) {
    entry.connections.push({ id, remoteIp, remotePort, localIp, localPort, state, ...metrics(values, elapsed) })
  } else {
    entry.detailsTruncated = true
    const host = remoteIp.includes(':') ? `[${remoteIp}]` : remoteIp
    entry.extraPeers ??= []
    entry.extraPeers.push(remotePort == null ? remoteIp : `${host}:${remotePort}`)
  }
}

function listenerIndex(groups) {
  const index = new Map()
  for (const group of groups.values()) {
    const { proto, localIp, localPort, pid } = group.entry
    if (proto !== 'tcp') continue
    const key = `${localPort}/${addressKey(localIp)}`
    const match = index.get(key)
    if (!match) index.set(key, { first: group })
    else {
      // Independent SO_REUSEPORT listeners are not one shared socket. Only
      // a unique matching PID resolves ambiguity, never a process name.
      match.byPid ??= new Map([[match.first.entry.pid, match.first]])
      match.byPid.set(pid, match.byPid.has(pid) ? null : group)
    }
  }
  return index
}

// undefined: no listening endpoint. null: listeners exist but no safe owner.
function findListener(index, { proto, state, localIp, localPort, pid }) {
  if (proto !== 'tcp' || /^SYN[-_]?SENT$/.test(state)) return undefined
  const address = addressKey(localIp)
  const [ip, zone] = address.split('%')
  const wildcards = ip.includes(':') ? ['::', '*'] : ['0.0.0.0', '*', '::']
  for (const host of [ip, ...wildcards]) {
    const scoped = zone && index.get(`${localPort}/${host}%${zone}`)
    const match = scoped || index.get(`${localPort}/${host}`)
    if (!match) continue
    if (!match.byPid) return match.first
    return pid == null ? null : match.byPid.get(pid) ?? null
  }
}

export function networkSnapshot(client, frame, { reset = false, now = Date.now() } = {}) {
  const { source, sockets, truncated } = frame
  const sampledAt = new Date(now).toISOString()
  const baseline = reset ? null : baselines.get(client)
  const elapsed = now - baseline?.now
  const previous = elapsed > 0 && elapsed <= MAX_INTERVAL_MS ? baseline.samples : null
  const samples = new Map(), groups = new Map()
  const unique = uniqueSockets(sockets)
  let limited = frame.limited
  for (const [key, socket] of unique) {
    if (socket.pid == null) limited = true
    if (socket.state !== (socket.proto === 'tcp' ? 'LISTEN' : 'UNCONN')) continue
    const id = `${key}/${socket.pid}/${socket.startTime ?? ""}`
    groups.set(id, makeGroup(id, 'listen', socket))
  }
  const listeners = listenerIndex(groups)
  for (const [key, socket] of unique) {
    if (socket.remoteIp == null) continue
    let group = findListener(listeners, socket)
    if (!group) {
      const pid = group === null ? null : socket.pid
      const kind = pid == null ? 'unknown' : 'outbound'
      const id = JSON.stringify([kind, socket.proto, pid, pid == null ? null : socket.name, pid == null ? null : socket.startTime])
      if (!groups.has(id)) groups.set(id, makeGroup(id, kind, { ...socket, pid }))
      group = groups.get(id)
    }
    const id = `${key}/${socket.pid}/${socket.startTime ?? ""}`
    const values = source === 'ss' && socket.proto === 'tcp'
      ? changes(socket, id, group.entry.id, previous, samples) : null
    addConnection(group, socket, id, values, elapsed)
  }
  const entries = Array.from(groups.values(), ({ entry, totals }) => ({ ...entry, ...metrics(totals, elapsed) }))
  if (!baseline || elapsed > 0) {
    if (source === 'ss') baselines.set(client, { now, samples })
    else clearNetworkBaseline(client)
  }
  return { entries, sampledAt, source, limited, truncated }
}
