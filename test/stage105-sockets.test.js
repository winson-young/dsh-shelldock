import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { readNetworkSockets } from '../src/host/network-sockets.js'

const frame = (...lines) => ['banner', '__SHELLDOCK_NETWORK_BEGIN__', ...lines, '__SHELLDOCK_NETWORK_END__', ''].join('\r\n')
const row = (values = {}) => Object.values({ proto: 'tcp', state: 'ESTAB', local: '127.0.0.1:22', remote: '192.0.2.1:54321',
  pid: '42', name: 'sshd', sk: '0000AB', ino: '1234', ack: '0', recv: '18446744073709551615', ...values }).join('\t')

function fixture() {
  const jobs = []
  const client = { exec(command, cb) {
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), closed: 0, close() { this.closed++ } })
    jobs.push({ command, channel })
    cb(null, channel)
  } }
  function read(stdout, code = 0) {
    const result = readNetworkSockets(client)
    const { channel } = jobs.at(-1)
    channel.stderr.emit('data', 'private diagnostics')
    channel.emit('data', Buffer.from(stdout))
    channel.emit('close', code)
    assert.equal(channel.closed, 1)
    assert.deepEqual(channel.eventNames(), [])
    return result
  }
  return { read, client, jobs }
}

test('10.5 sockets: one read-only exec, exact identity and counters, no protocol mixing', async () => {
  const { jobs, read } = fixture()
  const snapshot = await read(frame('ss', row(),
    row({ proto: 'udp', state: 'UNCONN', local: '*:53', remote: '*:*', sk: '0', ino: '9007199254740993' }),
    row({ state: 'LISTEN', local: '[::]:22', remote: '[::]:*' })))
  assert.deepEqual(snapshot, {
    source: 'ss', limited: false, truncated: false, sockets: [
      { proto: 'tcp', state: 'ESTAB', localIp: '127.0.0.1', localPort: 22, remoteIp: '192.0.2.1', remotePort: 54321,
        pid: 42, name: 'sshd', socketId: 'sk:ab', acked: '0', received: '18446744073709551615' },
      { proto: 'udp', state: 'UNCONN', localIp: '*', localPort: 53, remoteIp: null, remotePort: null,
        pid: 42, name: 'sshd', socketId: 'ino:9007199254740993', acked: null, received: null },
      { proto: 'tcp', state: 'LISTEN', localIp: '::', localPort: 22, remoteIp: null, remotePort: null,
        pid: 42, name: 'sshd', socketId: 'sk:ab', acked: null, received: null },
    ],
  })
  assert.equal(jobs.length, 1)
  const script = jobs[0].command
  assert.match(script, /ss -tunapiHe/)
  assert.doesNotMatch(script, /environ|cmdline|\b(?:sudo|kill|eval|mktemp|curl|wget|ping|nc|ssh|dig|host)\b/)
  await read(frame('proc'))
  assert.equal(script, jobs[1].command)
})

test('10.5 sockets: scoped and mapped IPv6, owner visibility, partial counters and zero cookies', async () => {
  const { read } = fixture()
  const sample = await read(frame('ss', row({ local: '[fe80::1]%eth0:443', remote: '[fe80::2%eth0]:80',
    name: '\x1b[32m进程\u202e\x1b[0m', sk: '0', ino: '0', ack: '', recv: '18446744073709551616' }),
  row({ local: '127.0.0.53%lo:53', remote: '[::ffff:203.0.113.1]:123', pid: '', name: 'hidden' })))
  assert.equal(sample.limited, true)
  assert.deepEqual(sample.sockets[0], {
    proto: 'tcp', state: 'ESTAB', localIp: 'fe80::1%eth0', localPort: 443, remoteIp: 'fe80::2%eth0', remotePort: 80,
    pid: 42, name: '进程', socketId: null, acked: null, received: null,
  })
  assert.equal(sample.sockets[1].pid, null)
  assert.equal(sample.sockets[1].name, null)
  assert.equal(sample.sockets[1].remoteIp, '::ffff:203.0.113.1')
  assert.equal((await read(frame('ss', row({ state: 'TIME-WAIT', pid: '', sk: '', ino: '' })))).limited, false)
})

test('10.5 sockets: proc IPv4 and IPv6 use native 32-bit words, numeric ports, no fabricated counters', async () => {
  const { read } = fixture()
  const local = 'B80D0120000000000000000001000000:01BB'
  const remote = '0000000000000000FFFF0000010200C0:FE01'
  const sample = await read(frame('proc', row({ proto: 'tcp6', state: '01', local, remote }),
    row({ proto: 'udp', state: '07', local: '0100007F:0035', remote: '00000000:0000' }), 'L'))
  assert.equal(sample.limited, true)
  assert.deepEqual(sample.sockets, [
    { proto: 'tcp', state: 'ESTAB', localIp: '2001:db8::1', localPort: 443, remoteIp: '::ffff:c000:201', remotePort: 65025,
      pid: 42, name: 'sshd', socketId: 'ino:1234', acked: null, received: null },
    { proto: 'udp', state: 'UNCONN', localIp: '127.0.0.1', localPort: 53, remoteIp: null, remotePort: null,
      pid: 42, name: 'sshd', socketId: 'ino:1234', acked: null, received: null },
  ])
  const big = await read(frame('proc', 'B', row({ state: '0A', local: '7F000001:0035', remote: '00000000:0000' })))
  assert.equal(big.sockets[0].state, 'LISTEN')
  assert.equal(big.sockets[0].localIp, '127.0.0.1')
})

test('10.5 sockets: cap is above detail limit; malformed, interrupted or oversized frames fail closed', async () => {
  const { read } = fixture()
  const many = Array.from({ length: 12000 }, (_, i) => row({ sk: (i + 1).toString(16) }))
  const snapshot = await read(frame('ss', ...many, 'T'))
  assert.equal(snapshot.sockets.length, 12000)
  assert.equal(snapshot.truncated, true)
  for (const text of ['secret data', frame('INVALID'), frame('ss', row()).slice(0, -10),
    frame('ss', row({ local: 'user@host:22' })), frame('ss', row({ remote: '192.0.2.2:65536' })),
    frame('ss', row({ local: '[::1%bad/zone]:22' })), frame('ss', row({ pid: '5.5' })),
    frame('proc', row({ state: 'FF' })), frame('ss', ...many, row()), frame('ss') + 'x'.repeat(6 * 1024 * 1024)]) {
    await assert.rejects(read(text), e => e.code === 'NETWORK_INVALID_OUTPUT' && e.status === 502 && !/secret|private|user@/.test(e.message))
  }
  await assert.rejects(read(frame('DENIED')), { code: 'NETWORK_DENIED', status: 403 })
  await assert.rejects(read(frame('UNSUPPORTED')), { code: 'NETWORK_UNSUPPORTED', status: 501 })
  await assert.rejects(read('private', 1), { code: 'NETWORK_DENIED', status: 403 })
  await assert.rejects(readNetworkSockets({}), { code: 'NETWORK_UNSUPPORTED', status: 501 })
})

test('10.5 sockets: cancellation and the 10s deadline close only the sample channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, jobs } = fixture()
  const timeout = readNetworkSockets(client)
  t.mock.timers.tick(9999)
  assert.equal(jobs[0].channel.closed, 0)
  t.mock.timers.tick(1)
  await assert.rejects(timeout, { code: 'MONITOR_TIMEOUT', status: 504 })
  assert.equal(jobs[0].channel.closed, 1)
  const ctrl = new AbortController()
  const aborted = readNetworkSockets(client, ctrl.signal)
  ctrl.abort(new Error('ended'))
  await assert.rejects(aborted, /ended/)
  assert.equal(jobs[1].channel.closed, 1)
})

// Replace every source of host data before running the POSIX sampler. Neither
// the test machine nor any SSH host has its processes or sockets inspected.
async function sampler(t) {
  const { jobs, read } = fixture()
  await read(frame('ss'))
  const script = jobs[0].command
  const sh = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' })
  if (sh.error?.code === 'ENOENT') { t.skip('No POSIX shell'); return }
  assert.equal(sh.status, 0, sh.stderr)
  const fake = script
    .replace(/^os=.+$/m, 'os=Linux')
    .replace(/  function owner[(]p,label,.*?^  [}]/gms, '  function owner(p,label) { return p }')
    .replace(/^  flags=.+$/m, '  flags=-ln')
    .replace(/^  endian=.+$/m, '  endian=1')
    .replace('path="/proc/net/" proto', 'if (proto!="tcp") return')
    .replace('r=(getline line < path)', 'r=1; line="local_address"')
    .replace('while ((r=getline line < path)>0) {', 'for (line="0: 0100007F:0016 00000000:0000 0A 0 0 0 0 0 9007199254740993"; r; r=0) {')
    .replace(/path="\/proc\/" p .+\n.+getline s < path.+/, 's="worker-" p')
    .replace(/^    cmd=.+$/m, '    nf=split("/proc/90/fd/:;l 5 -> socket:[9007199254740993];/proc/8/fd:;l 9 -> socket:[9007199254740993];/proc/1/fd/:;l 3 -> /private/path 3 -> socket:[9007199254740993]", fd, ";")')
    .replace('while ((cmd | getline s)>0) {', 'for (j=1; j<=nf; j++) { s=fd[j]')
    .replace('if (close(cmd)!=0) limited=1', '')
    .replaceAll('close(path)', '')
    .replace('} 2>/dev/null', '}')
  assert.doesNotMatch(fake, /getline|\b(?:uname|ls|od) |\/proc\/(?:net|self)|\/comm/)
  return async (records, status = 0) => {
    const input = ["ss() {", "cat <<'FIXTURE'", ...records, "FIXTURE", `return ${status}`, "}", fake].join("\n")
    const result = spawnSync('sh', ['-s'], { input, encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /private|cgroup|diagnostic|fd=|socket:\[/)
    return read(result.stdout)
  }
}

test('10.5 sockets: real awk extracts minimum PID, delimited names and TCP info without cgroup data', async t => {
  const run = await sampler(t)
  if (!run) return
  const result = await run([
    'udp UNCONN 0 0 0.0.0.0:53 0.0.0.0:* users:(("dns",pid=40,fd=5)) ino:100 sk:4 cgroup:/private',
    'tcp ESTAB 0 0 [::1]:22 [::1]:32123 users:(("other",pid=900,fd=7),("a ", b",pid=32,fd=5)) uid:10 ino:123 sk:9a cgroup:/private',
    '\tcubic wscale:7,7 bytes_acked:9007199254740993 bytes_received:18446744073709551615 segs_out:3',
    'tcp TIME-WAIT 0 0 127.0.0.1:80 127.0.0.1:51000 ino:0 sk:0',
  ])
  assert.equal(result.sockets.length, 3)
  assert.equal(result.limited, false)
  assert.deepEqual(result.sockets[1], {
    proto: 'tcp', state: 'ESTAB', localIp: '::1', localPort: 22, remoteIp: '::1', remotePort: 32123,
    pid: 32, name: 'a ", b', socketId: 'sk:9a', acked: '9007199254740993', received: '18446744073709551615',
  })
  assert.equal(result.sockets[2].socketId, null)
  assert.equal(result.sockets[2].received, null)
})

test('10.5 sockets: awk bounds large samples and never takes metadata from cgroup paths', async t => {
  const run = await sampler(t)
  if (!run) return
  const result = await run(Array(12001).fill('tcp LISTEN 0 32 *:443 *:* cgroup:/private ino:22 sk:3'))
  assert.equal(result.sockets.length, 12000)
  assert.equal(result.truncated, true)
  assert.equal(result.limited, true)
  assert.equal(result.sockets[0].socketId, null)
})

test('10.5 sockets: a failed ss discards partial rows; proc joins inode to the lowest owner only', async t => {
  const run = await sampler(t)
  if (!run) return
  const result = await run(['udp UNCONN 0 0 *:53 *:*'], 1)
  assert.deepEqual(result, {
    source: 'proc', limited: false, truncated: false, sockets: [
      { proto: 'tcp', state: 'LISTEN', localIp: '127.0.0.1', localPort: 22, remoteIp: null, remotePort: null,
        pid: 8, name: 'worker-8', socketId: 'ino:9007199254740993', acked: null, received: null },
    ],
  })
})
