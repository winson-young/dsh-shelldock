import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import ssh2 from 'ssh2'
import { createMonitorService, MONITOR_DEFAULTS } from '../src/host/monitor.js'
import { readSystemInfo } from '../src/host/monitor-system.js'
import { readProcessList } from '../src/host/process-list.js'
import { readProcessDetail } from '../src/host/process-detail.js'
import { readNetworkSockets } from '../src/host/network-sockets.js'
import { networkSnapshot } from '../src/host/network-aggregate.js'

// Opt in: SHELLDOCK_LINUX_MONITOR_TEST=1 node --test test/stage101-linux.test.js
// Fixture-only preflight: add --test-name-pattern=preflight before the file path.
// Reuses stage092's installed Ubuntu/OpenSSH tools. Never installs packages, reads
// user keys/config, changes accounts, or contacts anything except loopback.
const enabled = process.env.SHELLDOCK_LINUX_MONITOR_TEST === '1'
const LINUX_FIXTURE = [
  'import os, sys, json, tempfile, subprocess, socket, time, pwd, select',
  'assert os.getuid() == 0, "isolated sshd fixture requires root (no sudo is used)"',
  'assert os.path.isfile("/usr/sbin/sshd") and os.path.isdir("/run/sshd"), "existing OpenSSH server and /run/sshd required"',
  'username = pwd.getpwuid(1000).pw_name',
  'with tempfile.TemporaryDirectory(prefix="shelldock-monitor-") as root:',
  '    os.chmod(root, 0o755)',
  '    key = root + "/key"; host = root + "/host"; config = root + "/sshd_config"',
  '    for path in (key, host): subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)',
  '    with socket.socket() as sock: sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]',
  '    with open(config, "w") as out: out.write("\\n".join(["ListenAddress 127.0.0.1", "Port " + str(port), "HostKey " + host, "PidFile " + root + "/pid", "AuthorizedKeysFile " + key + ".pub", "StrictModes no", "PermitRootLogin no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "AllowUsers " + username, "AllowTcpForwarding no", "X11Forwarding no", "PermitUserEnvironment no", "PermitUserRC no", "LogLevel VERBOSE"]))',
  '    with open(root + "/log", "w+") as log:',
  '        server = subprocess.Popen(["/usr/sbin/sshd", "-D", "-e", "-f", config], stdout=subprocess.DEVNULL, stderr=log, start_new_session=True)',
  '        try:',
  '            for _ in range(100):',
  '                if server.poll() is not None: raise RuntimeError("temporary sshd failed to start")',
  '                try:',
  '                    probe = socket.create_connection(("127.0.0.1", port), .1); probe.close(); break',
  '                except OSError: time.sleep(.05)',
  '            else: raise RuntimeError("temporary sshd readiness timeout")',
  '            print(json.dumps({"port":port, "username":username, "privateKey":open(key).read(), "hostKey":open(host + ".pub").read().split()[1]}), flush=True)',
  '            deadline = time.monotonic() + 90',
  '            while time.monotonic() < deadline:',
  '                ready, _, _ = select.select([sys.stdin], [], [], min(1, deadline - time.monotonic()))',
  '                if not ready: continue',
  '                line = sys.stdin.readline()',
  '                if not line or line.strip() == "stop": break',
  '                if line.strip() == "stats":',
  '                    log.flush(); log.seek(0); text = log.read(); log.seek(0, 2)',
  '                    print(json.dumps({"acceptedLogins":text.count("Accepted publickey for "), "startedSessions":text.count("Starting session:"), "closedSessions":text.count("Close session:")}), flush=True)',
  '        finally:',
  '            import signal',
  '            try: os.killpg(server.pid, signal.SIGTERM)',
  '            except ProcessLookupError: pass',
  '            try: server.wait(timeout=3)',
  '            except subprocess.TimeoutExpired: os.killpg(server.pid, signal.SIGKILL); server.wait(timeout=3)',
].join('\n')

const WSL_RELAY = [
  "import os, sys, socket, select, time",
  "with socket.create_connection((\"127.0.0.1\", int(sys.argv[1])), 5) as sock:",
  "    deadline = time.monotonic() + 90",
  "    while time.monotonic() < deadline:",
  "        ready, _, _ = select.select([0, sock], [], [], 1)",
  "        if 0 in ready:",
  "            data = os.read(0, 65536)",
  "            if not data: break",
  "            sock.sendall(data)",
  "        if sock in ready:",
  "            data = sock.recv(65536)",
  "            if not data: break",
  "            sys.stdout.buffer.write(data); sys.stdout.buffer.flush()",
].join('\n')

async function eventually(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  do { if (check()) return; await delay(25) } while (Date.now() < deadline)
  assert.fail(label)
}

async function fixture(t) {
  // -c leaves stdin free for our cleanup/stats protocol. All credentials are ephemeral.
  const args = process.platform === 'win32'
    ? ['-d', 'Ubuntu', '--', '/usr/bin/python3', '-I', '-S', '-B', '-c', LINUX_FIXTURE]
    : ['-I', '-S', '-B', '-c', LINUX_FIXTURE]
  const child = spawn(process.platform === 'win32' ? 'wsl.exe' : '/usr/bin/python3', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stderr = '', ended = false, childError
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096) })
  child.on('error', error => { childError = error })
  const exited = new Promise(resolve => child.once('close', (code, signal) => { ended = true; resolve({ code, signal }) }))
  const reader = createInterface({ input: child.stdout })
  const messages = []
  reader.on('line', line => { try { messages.push(JSON.parse(line)) } catch { childError = new Error('Invalid fixture protocol') } })
  const client = new ssh2.Client()
  const active = new Set()
  let shell, connected = false, connects = 0, execs = 0, fault = null, maxExecs = 0, execActive = 0
  const services = []
  let relay, relayExited, sock
  t.after(async () => {
    for (const service of services) service.dispose()
    shell?.destroy()
    client.destroy()
    sock?.destroy()
    relay?.stdin.end()
    child.stdin.end('stop\n')
    const result = await Promise.race([exited, delay(8000, null, { ref: false })])
    reader.close()
    if (!result) { child.kill(); assert.fail('Linux fixture did not confirm cleanup') }
    assert.equal(result.code, 0, 'Linux fixture cleanup failed: ' + stderr)
    if (relayExited) {
      const code = await Promise.race([relayExited, delay(4000, null, { ref: false })])
      if (code === null) relay.kill()
      assert.equal(code, 0, 'WSL loopback relay did not exit cleanly')
    }
  })
  await eventually(() => messages.length || ended || childError, 'Ubuntu/OpenSSH fixture unavailable; install nothing, use an existing local fixture', 12000)
  if (childError) throw childError
  assert.ok(messages.length, 'Existing Ubuntu/OpenSSH fixture unavailable: ' + stderr)
  const config = messages.shift()
  const pinned = createHash('sha256').update(Buffer.from(config.hostKey, 'base64')).digest('hex')
  if (process.platform === 'win32') {
    // A byte stream avoids depending on WSL's optional Windows localhost forwarding.
    // The relay opens exactly one Linux loopback TCP connection and exits on EOF.
    relay = spawn('wsl.exe', ['-d', 'Ubuntu', '--', '/usr/bin/python3', '-I', '-S', '-B', '-c', WSL_RELAY, String(config.port)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    relay.stderr.resume()
    relayExited = new Promise(resolve => relay.once('close', resolve))
    sock = Duplex.from({ readable: relay.stdout, writable: relay.stdin })
    relay.on('error', error => sock.destroy(error))
    sock.on('error', () => {})
  }
  client.on('error', () => {})
  await new Promise((resolve, reject) => {
    client.once('ready', () => { connected = true; resolve() })
    client.once('error', reject)
    connects++
    client.connect({ sock, host: '127.0.0.1', port: config.port, username: config.username, privateKey: config.privateKey, readyTimeout: 8000, hostHash: 'sha256', hostVerifier: value => value === pinned, agentForward: false, tryKeyboard: false })
  })
  delete config.privateKey
  function track(stream, isExec) {
    active.add(stream)
    if (isExec) { execActive++; maxExecs = Math.max(maxExecs, execActive) }
    stream.once('close', () => { active.delete(stream); if (isExec) execActive-- })
    return stream
  }
  const originalExec = client.exec.bind(client)
  client.exec = (command, callback) => {
    execs++
    const actual = fault === 'timeout' ? 'exec sleep 12' : fault === 'exit' ? 'exit 23' : fault === 'proc' ? command.replace('command -v ss', 'false') : command
    fault = null
    return originalExec(actual, (error, stream) => callback(error, stream && track(stream, true)))
  }
  shell = await new Promise((resolve, reject) => originalExec('exec /bin/bash --noprofile --norc', { pty: { term: 'xterm', cols: 80, rows: 24 } }, (error, stream) => error ? reject(error) : resolve(track(stream, false))))
  let terminalOutput = ''
  shell.on('data', chunk => { terminalOutput = (terminalOutput + chunk.toString()).slice(-16384) })
  shell.stderr.on('data', () => {})
  shell.on('error', () => {})
  async function terminalPing(label) {
    const marker = 'SD_MON_' + label + '_' + Date.now()
    // Split the token so PTY echo alone cannot satisfy this assertion.
    const split = Math.floor(marker.length / 2)
    shell.write("printf '%s%s\n' '" + marker.slice(0, split) + "' '" + marker.slice(split) + "'\n")
    await eventually(() => terminalOutput.includes(marker), 'PTY did not respond during ' + label)
    assert.equal(shell.destroyed, false)
  }
  const connections = { getSessionClient: id => id === 'isolated' && connected ? client : null, getSessionHostId: () => 'fixture-host', isExecEnabled: () => true }
  return {
    client, shell, active, connections, terminalPing,
    monitor(options = {}) { const service = createMonitorService({ connections, ...options }); services.push(service); return service },
    inject(value) { fault = value },
    counts() { return { connects, execs, execActive, maxExecs } },
    async idle() { await eventually(() => active.size === 1 && execActive === 0, 'exec channel leaked alongside PTY') },
    async stats() { child.stdin.write('stats\n'); await eventually(() => messages.length, 'fixture statistics timeout'); return messages.shift() },
  }
}

function numeric(value, label) {
  assert.ok(value === null || (Number.isFinite(value) && value >= 0), label + ' must be a finite nonnegative number or null')
}
function sampleShape(value) {
  assert.equal(value.available, true, value.reason)
  assert.equal(value.platform, 'linux')
  assert.ok(value.cpuCount > 0)
  numeric(value.cpuPercent, 'cpuPercent')
  assert.ok(value.cpuPercent === null || value.cpuPercent <= 100)
  assert.ok(value.memory.totalBytes > 0)
  assert.ok(value.uptimeSeconds > 0)
  assert.ok(Number.isFinite(Date.parse(value.sampledAt)))
  assert.equal(typeof value.hostname, 'string')
  assert.ok(Array.isArray(value.ips))
  for (const part of ['memory', 'swap', 'disk']) {
    assert.ok(value[part], part + ' is present')
    for (const key of ['totalBytes', 'usedBytes', 'availableBytes', 'percent']) numeric(value[part][key], part + '.' + key)
  }
  assert.ok(value.disk.totalBytes > 0, 'root filesystem capacity is measurable')
  for (const key of ['readBps', 'writeBps']) numeric(value.disk[key], 'disk.' + key)
  for (const key of ['rxBytes', 'txBytes', 'rxBps', 'txBps']) numeric(value.network[key], 'network.' + key)
  assert.equal(value.loadavg.length, 3)
  value.loadavg.forEach((n, i) => numeric(n, 'loadavg.' + i))
  numeric(value.latencyMs, 'latencyMs')
  assert.notEqual(value.latencyMs, null)
  assert.ok(Array.isArray(value.topMemory) && value.topMemory.length > 0 && value.topMemory.length <= 5)
  for (const row of value.topMemory) {
    assert.deepEqual(Object.keys(row).sort(), ['name', 'pid', 'rssBytes', ...(row.startTime == null ? [] : ['startTime'])])
    if (row.startTime != null) assert.match(row.startTime, /^\d+$/)
    assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0)
    assert.equal(typeof row.name, 'string')
    assert.ok(Number.isSafeInteger(row.rssBytes) && row.rssBytes >= 0)
  }
}

test('10.1 Linux OpenSSH fixture preflight: one ordinary-user login, PTY and exec', { skip: !enabled, timeout: 35000 }, async t => {
  const f = await fixture(t)
  await f.terminalPing('preflight')
  const result = await new Promise((resolve, reject) => {
    f.client.exec('uname -s; id -u', (error, stream) => {
      if (error) { reject(error); return }
      let output = ''; stream.on('data', chunk => { output += chunk }); stream.on('error', reject)
      stream.on('close', code => code === 0 ? resolve(output) : reject(new Error('preflight exec failed')))
      stream.stderr.resume()
    })
  })
  assert.match(result, /^Linux\r?\n1000\r?\n$/)
  await f.idle()
  await f.terminalPing('after_exec')
  const stats = await f.stats()
  assert.equal(stats.acceptedLogins, 1)
  assert.equal(f.counts().connects, 1)
  t.diagnostic(JSON.stringify({ realOpenSSH: true, ordinaryUser: true, acceptedLogins: stats.acceptedLogins, liveChannels: f.active.size }))
})

test('10.3 Linux system information: one exec per request with and without common tools', { skip: !enabled, timeout: 35000 }, async t => {
  const f = await fixture(t)
  const info = await readSystemInfo(f.client)
  await f.idle()
  assert.ok(info.hostname && info.os && info.kernel && info.arch)
  assert.ok(info.cpuCount > 0 && info.memoryBytes > 0 && info.uptimeSeconds > 0)
  assert.ok(info.disk?.totalBytes > 0)
  assert.ok(Array.isArray(info.ips))
  assert.equal(f.counts().execs, 1)
  const restricted = {
    exec(command, callback) {
      // Simulate a minimal account in this one shell only, without changing PATH or any files.
      const prefix = ['hostname', 'ip', 'nproc', 'lscpu'].map(name => `${name}() { return 127; }`).join('\n')
      return f.client.exec(prefix + '\n' + command, callback)
    },
  }
  const limited = await readSystemInfo(restricted)
  await f.idle()
  assert.equal(limited.hostname, info.hostname)
  assert.equal(limited.cpuCount, info.cpuCount)
  assert.equal(limited.os, info.os)
  assert.deepEqual(limited.ips, [])
  assert.equal(f.counts().execs, 2)
  assert.equal((await f.stats()).acceptedLogins, 1)
  await f.terminalPing('after_system_info')
})


test('10.4 Linux process table: changing CPU baselines, PTY-owned detail and PID mismatch', { skip: !enabled, timeout: 35000 }, async t => {
  const f = await fixture(t)
  await f.terminalPing('start')
  // This unique ordinary-user process belongs to the disposable PTY. Never inspect another environment.
  const tag = 'sd-proc-' + Date.now()
  f.shell.write(`LANG=C TZ=UTC bash -c 'exec -a "${tag} with space" sleep 35' &\n`)
  await f.terminalPing('child')
  const a = await readProcessList(f.client)
  await f.idle()
  const mine = a.entries.find(row => row.command?.includes(tag))
  assert.ok(mine?.startTime, 'controlled process visible with a start tick')
  assert.match(mine.exe || '', /[/]sleep$/)
  assert.equal(mine.name, 'sleep')
  assert.equal(mine.cpuSource, 'ps')
  await delay(260)
  const b = await readProcessList(f.client)
  await f.idle()
  assert.equal(b.entries.find(row => row.pid === mine.pid)?.cpuSource, 'delta')
  const detail = await readProcessDetail(f.client, mine)
  await f.idle()
  assert.equal(detail.command, tag + ' with space 35')
  assert.ok(detail.environment?.some(item => item.name === 'TZ' && item.value === 'UTC'))
  assert.equal(detail.environmentFiltered, true)
  await assert.rejects(readProcessDetail(f.client, { ...mine, startTime: String(BigInt(mine.startTime) + 1n) }), { code: 'PROCESS_GONE' })
  await f.idle()
  await f.terminalPing('after')
  assert.equal(f.counts().execs, 4)
  assert.equal((await f.stats()).acceptedLogins, 1)
})

test('10.1 Linux monitor: two samples, shared exec, PTY coexistence, timeout and failure recovery', { skip: !enabled, timeout: 60000 }, async t => {
  const f = await fixture(t)
  assert.equal(MONITOR_DEFAULTS.timeoutMs, 10000)
  const monitor = f.monitor()
  await f.terminalPing('before_sample')
  const first = monitor.sample('isolated')
  const coalesced = monitor.sample('isolated')
  const [a, same] = await Promise.all([first, coalesced])
  assert.deepEqual(a, same)
  assert.equal(f.counts().execs, 1, 'one exec per coalesced sample')
  sampleShape(a)
  assert.ok(a.interfaces.some(item => item.name === 'lo'))
  assert.ok(a.interfaces.every(item => item.rxBps === null && item.txBps === null))
  assert.equal(a.disk.readBps, null, 'first disk sample has no rate baseline')
  assert.equal(a.disk.writeBps, null)
  await f.idle()
  await f.terminalPing('between_samples')
  await delay(2100)
  const b = await monitor.sample('isolated')
  sampleShape(b)
  assert.ok(b.interfaces.some(item => item.name === 'lo' && item.rxBps > 0 && item.txBps > 0))
  assert.ok(Date.parse(b.sampledAt) > Date.parse(a.sampledAt))
  assert.equal(f.counts().execs, 2)
  await f.idle()
  await f.terminalPing('after_samples')

  f.inject('timeout')
  const started = Date.now()
  const timedOut = monitor.sample('isolated')
  await f.terminalPing('during_timeout')
  assert.equal(monitor.sample('isolated'), timedOut, 'the slow exec remains shared')
  const timeoutResult = await timedOut
  assert.equal(timeoutResult.available, false)
  assert.match(timeoutResult.reason, /10000ms/)
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 9800 && elapsed < 12000, 'the default deadline fires before the 12s command exits')
  await f.idle()
  await f.terminalPing('after_timeout')

  await delay(2100)
  const recovered = await monitor.sample('isolated')
  sampleShape(recovered)
  await f.idle()
  await delay(2100)
  f.inject('exit')
  assert.equal((await monitor.sample('isolated')).available, false, 'nonzero exec exit is unavailable')
  await f.idle()
  await f.terminalPing('after_failure')
  await delay(2100)
  sampleShape(await monitor.sample('isolated'))
  await f.idle()
  // The server can log channel cleanup just after ssh2 receives CHANNEL_CLOSE.
  let stats = await f.stats()
  for (let attempt = 0; stats.closedSessions < 6 && attempt < 40; attempt++) {
    await delay(50)
    stats = await f.stats()
  }
  assert.equal(stats.acceptedLogins, 1, 'sampling never opens a new authenticated connection')
  assert.equal(f.counts().connects, 1)
  assert.equal(f.counts().execs, 6)
  assert.equal(f.counts().maxExecs, 1)
  assert.equal(stats.startedSessions, 7, 'one PTY plus six sampling exec channels')
  assert.equal(stats.closedSessions, 6, 'every sampling channel has closed server-side')
  t.diagnostic(JSON.stringify({ realOpenSSH: true, ordinaryUser: true, samples: 2, timeoutMs: elapsed, timeoutRecovery: true, failureRecovery: true, acceptedLogins: stats.acceptedLogins, startedSessions: stats.startedSessions, closedSessions: stats.closedSessions, liveChannels: f.active.size, ...f.counts() }))
})

test('10.5 Linux sockets: controlled loopback sends, receives, UDP and forced proc fallback', { skip: !enabled, timeout: 45000 }, async t => {
  const f = await fixture(t)
  // A separate unprivileged fixture channel owns both ends. No data leaves loopback.
  const script = [
    "import socket, os, sys, json",
    "tcp=socket.socket(); tcp.bind((\"127.0.0.1\",0)); tcp.listen()",
    "udp=socket.socket(type=socket.SOCK_DGRAM); udp.bind((\"127.0.0.1\",0))",
    "peer=socket.create_connection(tcp.getsockname()); server,_=tcp.accept()",
    "for s in (peer,server): s.settimeout(10)",
    "def exchange(sender,receiver,n):",
    "    for _ in range(n):",
    "        sender.sendall(b\"s\"*16384)",
    "        assert len(receiver.recv(16384,socket.MSG_WAITALL))==16384",
    "exchange(server,peer,1); exchange(peer,server,1)",
    "print(json.dumps([os.getpid(),tcp.getsockname()[1],udp.getsockname()[1]]),flush=True)",
    "for cmd in sys.stdin:",
    "    if cmd.strip()==\"send\": exchange(server,peer,128)",
    "    elif cmd.strip()==\"receive\": exchange(peer,server,64)",
    "    else: break",
    "    print(\"ok\",flush=True)",
  ].join('\n')
  const stream = await new Promise((resolve, reject) => f.client.exec(`exec python3 -I -B -c '${script}'`, (err, ch) => err ? reject(err) : resolve(ch)))
  stream.on('error', () => {}); stream.stderr.resume()
  const reader = createInterface({ input:stream })
  const lines = reader[Symbol.asyncIterator]()
  const [pid, port, udp] = JSON.parse((await lines.next()).value)
  const process = (await readProcessList(f.client)).entries.find(row => row.pid === pid)
  assert.match(process?.startTime, /^\d+$/)
  async function sample(source, reset = false) {
    if (source === 'proc') f.inject('proc')
    const frame = await readNetworkSockets(f.client)
    assert.equal(frame.source, source)
    const { entries } = networkSnapshot(f.client, frame, { reset })
    const tcp = entries.find(r => r.proto === 'tcp' && r.localPort === port)
    const datagram = entries.find(r => r.proto === 'udp' && r.localPort === udp)
    assert.equal(tcp?.pid, pid, source + ': TCP listener owner')
    assert.equal(tcp.connectionCount, 1); assert.equal(tcp.remoteCount, 1)
    assert.equal(tcp.connections[0].remoteIp, '127.0.0.1')
    assert.equal(datagram?.pid, pid, source + ': UDP owner')
    assert.equal(tcp.startTime, process.startTime, source + ': TCP and process identities agree')
    assert.equal(datagram.startTime, process.startTime, source + ': UDP and process identities agree')
    assert.equal(datagram.connectionCount, null); assert.equal(datagram.upBytes, null)
    return tcp
  }
  async function send(cmd) {
    stream.write(cmd + '\n')
    assert.equal((await lines.next()).value, 'ok')
    await delay(120) // delayed ACKs
    return sample('ss')
  }
  try {
    await delay(120)
    const a = await sample('ss')
    assert.equal(a.upBps, 0); assert.equal(a.downBps, 0)
    const b = await send('send')
    assert.equal(b.upBytes - a.upBytes, 2097152); assert.equal(b.downBytes, a.downBytes)
    assert.ok(b.upBps > 0); assert.equal(b.downBps, 0)
    const c = await send('receive')
    assert.equal(c.downBytes - b.downBytes, 1048576); assert.equal(c.upBytes, b.upBytes)
    assert.ok(c.downBps > 0); assert.equal(c.upBps, 0)
    const reset = await sample('ss', true)
    assert.equal(reset.upBps, 0); assert.equal(reset.downBps, 0)
    const d = await sample('proc')
    assert.equal(d.upBps, null); assert.equal(d.downBytes, null)
    await f.terminalPing('SOCKETS')
    t.diagnostic(JSON.stringify({ sent:b.upBytes-a.upBytes, received:c.downBytes-b.downBytes, procOwner:d.pid === pid, udpChecked:true }))
  } finally { stream.end('stop\n'); reader.close(); stream.resume() }
  await f.idle()
  assert.equal(f.counts().connects, 1)
})
