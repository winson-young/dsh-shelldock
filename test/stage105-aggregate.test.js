import test from 'node:test'
import assert from 'node:assert/strict'
import { clearNetworkBaseline, networkSnapshot } from '../src/host/network-aggregate.js'

const tcp = (fields = {}) => ({
  proto: 'tcp', state: 'ESTAB', localIp: '192.0.2.1', localPort: 443, remoteIp: '198.51.100.5', remotePort: 56000,
  pid: 120, name: 'worker', socketId: 'sk:10', acked: '200', received: '100', ...fields,
})
const listen = (fields = {}) => tcp({
  state: 'LISTEN', localIp: '0.0.0.0', remoteIp: null, remotePort: null, pid: 42, name: 'server',
  socketId: 'ino:1', acked: null, received: null, ...fields,
})
const frame = (sockets, options = {}) => ({ sockets, source: 'ss', limited: false, truncated: false, ...options })
const rows = (...sockets) => networkSnapshot({}, frame(sockets)).entries
const metrics = row => [row.upBps, row.downBps, row.upBytes, row.downBytes]
const missing = [null, null, null, null]

test('10.5 aggregate: shared listener and accepted sockets use lowest PID; workers follow the listener', () => {
  const sockets = [
    tcp({ pid: 250 }), tcp(), tcp({ remotePort: 56001, socketId: 'sk:11', state: 'CLOSE-WAIT' }),
    tcp({ state: 'TIME-WAIT', pid: null, socketId: null }), tcp({ state: 'TIME_WAIT', pid: null }),
    listen({ pid: 100, name: 'child' }), listen(),
  ]
  const { entries, limited } = networkSnapshot({}, frame(sockets))
  assert.equal(limited, false)
  assert.equal(entries.length, 1)
  const [row] = entries
  assert.deepEqual([row.kind, row.pid, row.name, row.localIp, row.localPort], ['listen', 42, 'server', '0.0.0.0', 443])
  assert.deepEqual([row.connectionCount, row.remoteCount], [2, 1])
  assert.deepEqual(metrics(row), [0, 0, 400, 200])
  assert.deepEqual(row.connections.map(c => c.state), ['ESTAB', 'CLOSE-WAIT'])
  const [again] = rows(...sockets.reverse())
  assert.equal(again.id, row.id)
  assert.deepEqual(again.connections.reverse(), row.connections)
})

test('10.5 aggregate: separate listeners sharing a port require unambiguous PID, not name', () => {
  const [a, b, unknown] = rows(listen(), listen({ pid: 88, socketId: 'ino:2' }),
    tcp({ pid: 88 }), tcp({ name: 'server', socketId: 'sk:11', remotePort: 56001 }))
  assert.equal(a.connectionCount, 0)
  assert.deepEqual(metrics(a), missing)
  assert.equal(b.connectionCount, 1)
  assert.deepEqual([unknown.kind, unknown.pid, unknown.name, unknown.connectionCount], ['unknown', null, null, 1])
  const weak = rows(listen({ socketId: null }), listen({ pid: 88, socketId: null }), tcp())
  assert.deepEqual(weak.map(r => r.kind), ['listen', 'listen', 'unknown'])
})

test('10.5 aggregate: exact addresses, scopes, mapped IPv4 and family wildcards', () => {
  const bind = (localIp, pid) => listen({ localIp, pid, socketId: `ino:${pid}` })
  const peer = (localIp, n) => tcp({ localIp, socketId: `sk:${n}`, remotePort: n })
  const sockets = [bind('::', 1), bind('0.0.0.0', 2), bind('192.0.2.1', 3), bind('fe80::1%eth0', 4),
    bind('::%eth1', 5), peer('::ffff:192.0.2.1', 1), peer('::ffff:c000:201', 2), peer('192.0.2.2', 3),
    peer('fe80::1%eth0', 4), peer('fe80::1%eth1', 5), peer('2001:db8::1', 6)]
  const table = rows(...sockets)
  assert.deepEqual(table.map(row => row.connections.map(c => c.remotePort)), [[6], [3], [1, 2], [4], [5]])
  assert.equal(table[2].connections[1].localIp, '::ffff:c000:201')
  assert.equal(rows(bind('::', 1), tcp())[0].connectionCount, 1)
  assert.equal(rows(bind('*', 1), tcp())[0].connectionCount, 1)
  assert.equal(rows(listen(), peer('2001:db8::1', 7))[1].kind, 'outbound')
})

test('10.5 aggregate: outbound by process, no invented PID or protocol crossover', () => {
  const hidden = { pid: null, name: 'unconfirmed' }
  const sockets = [listen({ ...hidden, localPort: 22 }), tcp({ ...hidden, localPort: 22 }),
    tcp(hidden), tcp({ ...hidden, localPort: 1234 }), tcp({ localPort: 40000 }), tcp({ localPort: 40001 }),
    listen({ state: 'UNCONN', proto: 'udp' }), tcp({ proto: 'udp' })]
  const { entries, limited } = networkSnapshot({}, frame(sockets))
  assert.equal(limited, true)
  assert.deepEqual(entries.map(r => [r.kind, r.proto, r.pid, r.name, r.connectionCount]), [
    ['listen', 'tcp', null, null, 1], ['listen', 'udp', 42, 'server', null], ['unknown', 'tcp', null, null, 2],
    ['outbound', 'tcp', 120, 'worker', 2], ['outbound', 'udp', 120, 'worker', null],
  ])
  assert.equal(entries[3].localPort, null)
  for (const row of entries.filter(r => r.proto === 'udp')) {
    assert.equal(row.remoteCount, null)
    assert.deepEqual(metrics(row), missing)
    for (const c of row.connections) assert.deepEqual(metrics(c), missing)
  }
  assert.equal(rows(listen(), tcp({ state: 'SYN-SENT' }))[1].kind, 'outbound')
})

test('10.5 aggregate: /proc fallback preserves ownership but never supplies byte metrics', () => {
  const client = {}
  networkSnapshot(client, frame([listen(), tcp()]), { now: 1000 })
  const result = networkSnapshot(client, frame([tcp(), listen()], { source: 'proc', limited: true }), { now: 2000 })
  assert.equal(result.source, 'proc')
  assert.equal(result.limited, true)
  assert.equal(result.sampledAt, new Date(2000).toISOString())
  assert.equal(result.entries[0].pid, 42)
  assert.deepEqual(metrics(result.entries[0]), missing)
  assert.deepEqual(metrics(result.entries[0].connections[0]), missing)
  const next = networkSnapshot(client, frame([listen(), tcp({ acked: '700' })]), { now: 3000 })
  assert.equal(next.entries[0].upBps, 0)
})

test('10.5 aggregate: direction and exact per-socket deltas survive reordering, loss and late arrivals', () => {
  const client = {}
  const sample = (now, ...sockets) => networkSnapshot(client, frame([listen(), ...sockets]), { now }).entries[0]
  const a = acked => tcp({ acked, socketId: 'ino:9007199254740992' })
  const b = received => tcp({ received, remotePort: 1000, socketId: 'ino:9007199254740993' })
  const first = sample(1000, a('9007199254740992'), b('60'))
  assert.deepEqual(metrics(first).slice(0, 2), [0, 0])
  const next = sample(1500, b('90'), a('9007199254740993'))
  assert.deepEqual(metrics(next).slice(0, 2), [2, 60])
  assert.deepEqual(metrics(next.connections[0]), [0, 60, 200, 90])
  assert.equal(next.connections[1].upBps, 2)
  assert.doesNotThrow(() => JSON.stringify(next))
  assert.deepEqual(metrics(sample(3500, b('96'))), [0, 3, 200, 96])
  const joined = sample(4500, a('9007199254742992'), b('98'))
  assert.deepEqual(metrics(joined).slice(0, 2), [0, 2])
})

test('10.5 aggregate: missing directions propagate; no false zero or guessed weak-identity rate', () => {
  const client = {}
  const sample = (now, ...sockets) => networkSnapshot(client, frame(sockets), { now }).entries[0]
  assert.deepEqual(metrics(sample(1000, tcp({ acked: null }))), [null, 0, null, 100])
  const other = tcp({ socketId: 'sk:11', remotePort: 1234, received: null })
  const partial = sample(2000, tcp({ received: '105' }), other)
  assert.deepEqual(metrics(partial), [0, null, 400, null])
  assert.deepEqual(metrics(partial.connections[0]), [0, 5, 200, 105])
  assert.deepEqual(metrics(sample(3000, tcp({ acked: '190', received: '140' }))), [0, 0, 190, 140])
  assert.deepEqual(metrics(sample(4000, tcp({ acked: null, received: null }))), missing)
  for (const socketId of [null, '0', 'ino:0', 'sk:000']) {
    assert.deepEqual(metrics(rows(tcp({ socketId }))[0]), [null, null, 200, 100])
  }
})

test('10.5 aggregate: changed identity, owner, peer or session cannot inherit another rate', () => {
  const a = {}, b = {}
  const rate = (client, now, fields = {}, reset = false) => networkSnapshot(client,
    frame([listen(), tcp({ acked: String(now), ...fields })]), { now, reset }).entries[0].upBps
  assert.equal(rate(a, 1000), 0)
  assert.equal(rate(b, 1500), 0)
  assert.equal(rate(a, 2000), 1000)
  assert.equal(rate(a, 3000, { socketId: 'sk:11' }), 0)
  assert.equal(rate(a, 4000), 0)
  assert.equal(rate(a, 5000, { pid: 400 }), 0)
  assert.equal(rate(a, 6000, { pid: 400, remoteIp: '192.0.2.31' }), 0)
  assert.equal(rate(a, 7000), 0)
  assert.equal(rate(a, 7500, { name: 'new worker' }), 0)
  assert.equal(rate(a, 8000, {}, true), 0)
  clearNetworkBaseline(a)
  assert.equal(rate(a, 9000), 0)
  assert.equal(rate(b, 9500), 1000)
  assert.equal(rate(b, 50000), 0)
})

test('10.5 aggregate: older frames cannot overwrite the latest baseline; truncated frames drop missing peers', () => {
  const client = {}
  const sample = (now, acked) => networkSnapshot(client, frame([tcp({ acked })]), { now }).entries[0]
  sample(4000, '300')
  assert.equal(sample(2000, '20').upBps, 0)
  assert.equal(sample(4000, '30').upBps, 0)
  networkSnapshot(client, frame([], { source: 'proc' }), { now: 3000 })
  assert.equal(sample(5000, '305').upBps, 5)
  const empty = networkSnapshot(client, frame([], { truncated: true }), { now: 6000 })
  assert.equal(empty.truncated, true)
  assert.deepEqual(empty.entries, [])
  assert.equal(sample(7000, '900').upBps, 0)
})

test('10.5 aggregate: first 5000 details only; counts, rates and search still cover all peers', () => {
  const client = {}
  const sockets = Array.from({ length: 5000 }, (_, i) => tcp({ socketId: `ino:${i + 1}`, remotePort: i + 1 }))
  const sample = (now, list) => networkSnapshot(client, frame([listen(), ...list]), { now }).entries[0]
  const first = sample(1000, sockets)
  assert.equal(first.detailsTruncated, false)
  assert.equal(first.extraPeers, undefined)
  const tail = [tcp({ remoteIp: 'fe80::1%en0' }), tcp({ remoteIp: '203.0.113.9', remotePort: null })]
  const full = sample(2000, [...sockets, ...tail])
  assert.equal(full.connectionCount, 5002)
  assert.equal(full.remoteCount, 3)
  assert.deepEqual(metrics(full), [0, 0, 5002 * 200, 5002 * 100])
  assert.equal(full.detailsTruncated, true)
  assert.equal(full.connections.length, 5000)
  assert.deepEqual(full.extraPeers, ['[fe80::1%en0]:56000', '203.0.113.9'])
  const changed = sample(3000, [...sockets, ...tail.map(s => ({ ...s, acked: '250' }))])
  assert.equal(changed.upBps, 100)
})
