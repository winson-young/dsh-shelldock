import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
const LINUX_HARNESS = [
  "import os, sys, json, tempfile, subprocess, socket, time, shlex, shutil, pwd",
  "command = json.loads(sys.argv[1])",
  "assert os.getuid() == 0, \"isolated sshd fixture requires root\"",
  "assert os.path.exists(\"/usr/sbin/sshd\") and os.path.exists(\"/usr/bin/python3\")",
  "children = []",
  "with tempfile.TemporaryDirectory(prefix=\"shelldock-cwd-\") as root:",
  "    key = root + \"/key\"; host = root + \"/host\"; control = root + \"/control\"",
  "    for name in (key, host): subprocess.run([\"ssh-keygen\", \"-q\", \"-t\", \"ed25519\", \"-N\", \"\", \"-f\", name], check=True)",
  "    with socket.socket() as s: s.bind((\"127.0.0.1\", 0)); port = s.getsockname()[1]",
  "    config = root + \"/sshd_config\"",
  "    with open(config, \"w\") as f: f.write(\"\\n\".join([\"ListenAddress 127.0.0.1\", \"Port \" + str(port), \"HostKey \" + host, \"PidFile \" + root + \"/pid\", \"AuthorizedKeysFile \" + key + \".pub\", \"StrictModes no\", \"PermitRootLogin yes\", \"PasswordAuthentication no\", \"KbdInteractiveAuthentication no\", \"UsePAM no\", \"LogLevel ERROR\"]))",
  "    server = subprocess.Popen([\"/usr/sbin/sshd\", \"-D\", \"-e\", \"-f\", config], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE); children.append(server)",
  "    with open(root + \"/known_hosts\", \"w\") as f: f.write(\"[127.0.0.1]:%d \" % port + open(host + \".pub\").read())",
  "    base = [\"ssh\", \"-F\", \"/dev/null\", \"-i\", key, \"-p\", str(port), \"-o\", \"StrictHostKeyChecking=yes\", \"-o\", \"UserKnownHostsFile=\" + root + \"/known_hosts\", \"-o\", \"LogLevel=ERROR\", \"-o\", \"BatchMode=yes\", \"-S\", control]",
  "    try:",
  "        for _ in range(50):",
  "            try:",
  "                s = socket.create_connection((\"127.0.0.1\",port), .1); s.close(); break",
  "            except OSError: time.sleep(.05)",
  "        master = subprocess.Popen(base + [\"-M\", \"-N\", \"root@127.0.0.1\"], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE); children.append(master)",
  "        for _ in range(60):",
  "            if os.path.exists(control): break",
  "            if master.poll() is not None: raise AssertionError(master.stderr.read().decode())",
  "            time.sleep(.05)",
  "        assert os.path.exists(control)",
  "        folders = [root + \"/first space 中文\", root + \"/second\"]",
  "        shells = []",
  "        for folder in folders:",
  "            os.mkdir(folder)",
  "            shell = subprocess.Popen(base + [\"-tt\", \"root@127.0.0.1\", \"/bin/bash --noprofile --norc\"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); shells.append(shell); children.append(shell)",
  "            shell.stdin.write((\"cd -- \" + shlex.quote(folder) + \"\\n\").encode()); shell.stdin.flush(); time.sleep(.15)",
  "        def sample():",
  "            result = subprocess.run(base + [\"root@127.0.0.1\", command], capture_output=True, text=True, timeout=4)",
  "            assert result.returncode == 0, result.stderr",
  "            return json.loads(result.stdout) if result.stdout.strip() else None",
  "        def wait_sample(expected):",
  "            deadline = time.monotonic() + 5",
  "            while time.monotonic() < deadline:",
  "                value = sample()",
  "                if value is not None:",
  "                    rows = sorted(value[\"rows\"], key=lambda r:r[\"start\"])",
  "                    if [r[\"cwd\"] for r in rows] == expected: return value",
  "                time.sleep(.05)",
  "            raise AssertionError(\"unexpected snapshot: \" + repr(value))",
  "        initial = wait_sample(folders); identities = [(r[\"pid\"],r[\"start\"],r[\"tty\"]) for r in initial[\"rows\"]]",
  "        start = time.monotonic(); wait_sample(folders); elapsed = time.monotonic() - start",
  "        shells[0].stdin.write(b\"(cd /var; exec sleep 4)\\n\"); shells[0].stdin.flush()",
  "        foreground = wait_sample([\"/var\", folders[1]])",
  "        assert identities == [(r[\"pid\"],r[\"start\"],r[\"tty\"]) for r in foreground[\"rows\"]]",
  "        shells[0].stdin.write(b\"\\x03\"); shells[0].stdin.flush(); wait_sample(folders)",
  "        nested = base.copy(); nested[nested.index(\"-S\")+1] = \"none\"",
  "        shells[0].stdin.write((shlex.join(nested + [\"root@127.0.0.1\", \"sleep 4\"]) + \"\\n\").encode()); shells[0].stdin.flush()",
  "        wait_sample([\"\", folders[1]])",
  "        shells[0].stdin.write(b\"\\x03\"); shells[0].stdin.flush(); wait_sample(folders)",
  "        shells[0].stdin.write(b\"su -s /bin/sh -c 'sleep 4' root\\n\"); shells[0].stdin.flush(); wait_sample([\"\", folders[1]])",
  "        shells[0].stdin.write(b\"\\x03\"); shells[0].stdin.flush(); wait_sample(folders)",
  "        shells[0].stdin.write(b\"exit\\n\"); shells[0].stdin.flush(); shells[0].wait(timeout=3)",
  "        remaining = wait_sample([folders[1]])",
  "        assert [(r[\"pid\"],r[\"start\"],r[\"tty\"]) for r in remaining[\"rows\"]] == [identities[1]]",
  "        outside = subprocess.run([\"sh\", \"-c\", command], capture_output=True, text=True, timeout=3); assert outside.stdout == \"\"",
  "        ordinary = pwd.getpwuid(1000).pw_name",
  "        os.chmod(root, 0o755)",
  "        ordinary_base = base.copy(); ordinary_base[ordinary_base.index(\"-S\")+1] = root + \"/ordinary-control\"",
  "        ordinary_target = ordinary + \"@127.0.0.1\"",
  "        ordinary_master = subprocess.Popen(ordinary_base + [\"-M\", \"-N\", ordinary_target], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE); children.append(ordinary_master)",
  "        for _ in range(60):",
  "            if os.path.exists(root + \"/ordinary-control\"): break",
  "            if ordinary_master.poll() is not None: raise AssertionError(ordinary_master.stderr.read().decode())",
  "            time.sleep(.05)",
  "        ordinary_shell = subprocess.Popen(ordinary_base + [\"-tt\", ordinary_target, \"/bin/bash --noprofile --norc\"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); children.append(ordinary_shell)",
  "        ordinary_shell.stdin.write(b\"cd /var\\n\"); ordinary_shell.stdin.flush(); time.sleep(.15)",
  "        ordinary_result = subprocess.run(ordinary_base + [ordinary_target, command], capture_output=True, text=True, timeout=4)",
  "        assert ordinary_result.returncode == 0, ordinary_result.stderr",
  "        ordinary_snapshot = json.loads(ordinary_result.stdout)",
  "        assert [r[\"cwd\"] for r in ordinary_snapshot[\"rows\"]] == [\"/var\"], ordinary_snapshot",
  "        print(json.dumps({\"realOpenSSH\":True,\"twoPtys\":True,\"foregroundCwd\":True,\"nestedSshRefused\":True,\"suRefused\":True,\"closeIdentityPreserved\":True,\"outsideSshRefused\":True,\"ordinaryUser\":True,\"sampleSeconds\":round(elapsed,3)}))",
  "    finally:",
  "        for child in reversed(children):",
  "            if child.poll() is None: child.terminate()",
  "        for child in reversed(children):",
  "            try: child.wait(timeout=2)",
  "            except subprocess.TimeoutExpired: child.kill(); child.wait(timeout=2)",
].join('\n')

test('09.2 real Linux OpenSSH: exact transport PTYs, foreground, nested ssh, su and closing panes', { skip: process.env.SHELLDOCK_LINUX_CWD_TEST !== '1' }, () => {
  const args = process.platform === 'win32' ? ['-d', 'Ubuntu', '--', '/usr/bin/python3', '-I', '-S', '-B', '-', JSON.stringify(LINUX_CWD_COMMAND)] : ['-I', '-S', '-B', '-', JSON.stringify(LINUX_CWD_COMMAND)]
  const result = spawnSync(process.platform === 'win32' ? 'wsl.exe' : '/usr/bin/python3', args, { input: LINUX_HARNESS, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 })
  assert.equal(result.status, 0, result.stderr || result.error?.message || result.stdout)
  const evidence = JSON.parse(result.stdout); assert.equal(evidence.realOpenSSH, true); assert.ok(evidence.sampleSeconds < 2); process.stdout.write(JSON.stringify(evidence) + '\n')
})

import { createCwdProbe, parseCwdProbe, LINUX_CWD_COMMAND, CWD_LIMITS } from '../src/host/terminal-cwd.js'
import { createTerminalService } from '../src/host/terminal.js'
import { handleRemoteApi } from '../src/host/api-remote.js'

const row = (pid = 100, start = 1000, tty = 34816, cwd = '/home/中文 a') => ({ pid, start, tty, cwd })
const payload = (rows = [row()], anchor = [50, 500]) => JSON.stringify({ version: 1, anchor, rows })
const terms = (...ids) => ids.map(terminalId => ({ terminalId, ready: true }))
function clientMock() {
  const client = new EventEmitter(); client.calls = []; client.shells = []
  client.exec = (command, callback) => { const stream = new EventEmitter(); stream.stderr = new EventEmitter(); stream.closed = false; stream.close = () => { stream.closed = true }; stream.destroy = () => { stream.closed = true }; client.calls.push({ command, callback, stream }); callback(null, stream) }
  client.answer = (text = payload(), code = 0, index = client.calls.length - 1) => { const { stream } = client.calls[index]; stream.emit('data', Buffer.from(text)); stream.emit('close', code) }
  client.shell = (options, callback) => { const stream = new EventEmitter(); stream.writes = []; stream.write = data => stream.writes.push(data); stream.end = () => {}; stream.destroy = () => {}; client.shells.push(stream); callback(null, stream) }
  return client
}
test('09.2 parser validates exact identities, paths, cardinality and unambiguous creation order', () => {
  assert.equal(parseCwdProbe(payload()).rows[0].cwd, '/home/中文 a')
  assert.deepEqual(parseCwdProbe(payload([row(101, 1001, 34817), row()])).rows.map(x => x.pid), [100, 101])
  for (const value of [null, '', '{', payload([row(), row()]), payload([row(), row(101, 1000, 34817)]), payload([row(101, 1001, 34816), row()]), payload([row(-1)]), payload([], [0, 2]), payload(Array.from({ length: 33 }, (_, i) => row(i+1, i+1, i+1)))]) assert.equal(parseCwdProbe(value), null)
  for (const cwd of ['relative', '/bad' + String.fromCharCode(0), '/bad\nname', '/bad' + String.fromCharCode(0x202e), '/gone (deleted)', '/' + 'x'.repeat(4096)]) assert.equal(parseCwdProbe(payload([row(100,1000,34816,cwd)])), null)
  assert.equal(parseCwdProbe(payload([row(100,1000,34816,'')])).rows[0].cwd, '')
})

test('09.2 probe coalesces per connection, throttles, pins identities and rejects count/order drift', async () => {
  let now = 0; const client = clientMock(); const probe = createCwdProbe({ clock: () => now })
  const first = probe.read(client, terms('a', 'b'), () => true); const second = probe.read(client, terms('a', 'b'), () => true)
  assert.equal(client.calls.length, 1); assert.equal(client.calls[0].command, LINUX_CWD_COMMAND)
  client.answer(payload([row(), row(101, 1001, 34817, '/b')]))
  assert.equal((await first).get('b'), '/b'); assert.equal((await second).get('a'), '/home/中文 a')
  assert.equal((await probe.read(client, terms('a'), () => true)).size, 0); assert.equal(client.calls.length, 1)
  now += 1001; const mismatch = probe.read(client, terms('a', 'b'), () => true); client.answer(payload()); assert.equal((await mismatch).size, 0)
  now += 1001; const replaced = probe.read(client, terms('a', 'b'), () => true); client.answer(payload([row(102, 1002), row(103,1003,34817)])); assert.equal((await replaced).size, 0)
  now += 1001; const closed = probe.read(client, terms('b'), () => true); client.answer(payload([row(101,1001,34817,'/b')])); assert.equal((await closed).get('b'), '/b')
  now += 1001; const stale = probe.read(client, terms('a-new', 'b'), () => true); client.answer(payload([row(),row(101,1001,34817,'/b')])); assert.equal((await stale).size, 0)
  now += 1001; const added = probe.read(client, terms('b','c'), () => true); client.answer(payload([row(101,1001,34817,'/b'),row(102,1002,34818,'/c')])); assert.equal((await added).get('c'), '/c')
  probe.dispose()
})

test('09.2 caps open terminals and concurrent connections, aborts lifecycle/late callbacks and output', async () => {
  const probe = createCwdProbe(); const clients = Array.from({ length: 5 }, clientMock)
  const calls = clients.map(client => probe.read(client, terms('a'), () => true))
  assert.equal(clients.filter(client => client.calls.length).length, CWD_LIMITS.concurrent)
  assert.equal((await calls[4]).size, 0)
  clients[0].calls[0].stream.emit('data', Buffer.alloc(CWD_LIMITS.bytes + 1)); assert.equal((await calls[0]).size, 0); assert.equal(clients[0].calls[0].stream.closed, true)
  probe.invalidate(clients[1]); assert.equal((await calls[1]).size, 0)
  clients[2].answer(payload()); assert.equal((await calls[2]).size, 1)
  probe.dispose(); assert.equal((await calls[3]).size, 0)
  const other = createCwdProbe(); const client = clientMock()
  assert.equal((await other.read(client, terms(...Array.from({length:33}, (_,i) => String(i))), () => true)).size, 0)
  assert.equal((await other.read(client, [{terminalId:'a',ready:false}], () => true)).size, 0); assert.equal(client.calls.length, 0)
  let callback; client.exec = (_, cb) => { callback = cb }; const late = other.read(client, terms('a'), () => true); other.dispose(); assert.equal((await late).size, 0)
  let closed = 0; callback(null, { close() { closed++ }, destroy() { closed++ } }); assert.equal(closed, 2)
})

test('09.2 unsupported capability is not retried; timeouts and invalid snapshots back off', async () => {
  let now = 0; const probe = createCwdProbe({ clock: () => now, timeoutMs: 15 }); const client = clientMock()
  const pending = probe.read(client, terms('a'), () => true); client.answer('', 127); assert.equal((await pending).size, 0)
  now = 100000; assert.equal((await probe.read(client, terms('a'), () => true)).size, 0); assert.equal(client.calls.length, 1)
  const timeoutClient = clientMock(); assert.equal((await probe.read(timeoutClient, terms('b'), () => true)).size, 0); assert.equal(timeoutClient.calls[0].stream.closed, true)
  now += 1001; await probe.read(timeoutClient, terms('b'), () => true); assert.equal(timeoutClient.calls.length, 1)
  now += 1001; const failed = probe.read(timeoutClient, terms('b'), () => false); timeoutClient.answer(payload()); assert.equal((await failed).size, 0)
  probe.dispose()
})

test('09.2 terminal service gates exec and temporary sessions, validates ownership and never writes shell', async () => {
  const client = clientMock(); let enabled = true; let host = 'saved'; let current = client
  const connections = { getSessionClient: id => id === 'S' ? current : null, isExecEnabled: () => enabled, getSessionHostId: () => host }
  const terminal = createTerminalService({ connections }); const a = terminal.create('S')
  enabled = false; assert.equal(await terminal.cwd('S', a.terminalId), ''); enabled = true; host = null; assert.equal(await terminal.cwd('S', a.terminalId), ''); host = 'saved'
  await assert.rejects(terminal.cwd('other', a.terminalId), { code: 'TERMINAL_NOT_FOUND' }); assert.equal(client.calls.length, 0)
  const pending = terminal.cwd('S', a.terminalId); client.answer(); assert.equal(await pending, '/home/中文 a')
  assert.deepEqual(client.shells[0].writes, [])
  current = null; assert.equal(await terminal.cwd('S', a.terminalId), ''); current = client
  terminal.close(a.terminalId); assert.equal(await terminal.cwd('S', a.terminalId), ''); terminal.dispose()
})

test('09.2 terminal lifecycle change discards pending mapping', async () => {
  const client = clientMock(); const connections = { getSessionClient: () => client, isExecEnabled: () => true, getSessionHostId: () => 'saved' }; const terminal = createTerminalService({ connections })
  const a = terminal.create('S'); const pending = terminal.cwd('S', a.terminalId); terminal.create('S'); client.answer(); assert.equal(await pending, ''); assert.equal(client.calls[0].stream.closed, true); terminal.dispose()
})

test('09.2 route accepts only bounded POST request and validates connection and terminal scope', async () => {
  let calls = 0; const connections = { getSessionClient: id => id === 'S' ? {} : null }; const terminal = { cwd: async (s,t) => { calls++; assert.equal(s,'S'); assert.equal(t,'T'); return '/safe' } }
  const request = async (body, method = 'POST') => { let result; await handleRemoteApi({ req:{}, res:{}, route:'/terminal/cwd', method, readJson: async (_, limit) => { assert.equal(limit, 4096); return body }, send:(_,status,data) => { result = {status,data} }, connections, terminal }); return result }
  assert.deepEqual(await request({sessionId:'S',terminalId:'T'}), {status:200,data:{ok:true,cwd:'/safe'}})
  for (const body of [null, [], {}, {sessionId:'S'}, {sessionId:'S',terminalId:'T',command:'pwd'}, {sessionId:'S',terminalId:'x'.repeat(129)}]) await assert.rejects(request(body), error => error.status === 400)
  await assert.rejects(request({sessionId:'S',terminalId:'T'}, 'GET'), {code:'METHOD_NOT_ALLOWED'})
  await assert.rejects(request({sessionId:'gone',terminalId:'T'}), {code:'NOT_CONNECTED'}); assert.equal(calls,1)
})

test('09.2 application submits prompt a new sample without echo or disclosure of typed input', () => {
  const client = clientMock()
  const terminal = createTerminalService({ connections: { getSessionClient: () => client } })
  const { terminalId } = terminal.create('S')
  const metadata = [], output = []
  terminal.subscribe(terminalId, frame => metadata.push(frame), { submitted: true, replay: false })
  terminal.subscribe(terminalId, frame => output.push(frame), { replay: false })
  terminal.input(terminalId, 'cd /secret')
  assert.deepEqual(metadata, [])
  terminal.input(terminalId, '\r')
  assert.deepEqual(metadata, [{ type: 'submitted', terminalId }])
  assert.deepEqual(output, [])
  terminal.dispose()
})

test('09.2 creating a pane on an unrelated transport cannot discard the current probe', async () => {
  const a = clientMock(), b = clientMock()
  const terminal = createTerminalService({ connections: { getSessionClient: id => id === 'S' ? a : b, isExecEnabled: () => true, getSessionHostId: () => 'saved' } })
  const { terminalId } = terminal.create('S')
  const pending = terminal.cwd('S', terminalId)
  terminal.create('T')
  a.answer()
  assert.equal(await pending, '/home/中文 a')
  terminal.dispose()
})
