import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import ssh2 from 'ssh2'
import { createApiHandler } from '../src/host/api.js'
import { createConnectionService } from '../src/host/connections.js'
import { openShellDockStore } from '../src/host/storage.js'
import { createMonitorService, MONITOR_MARKERS as M } from '../src/host/monitor.js'
import { MonitorPanel } from '../src/client/monitor-view.js'
import { ToolsPane } from '../src/client/tools.js'

async function request(handler, route, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.url = '/shelldock/api' + route
  req.method = body ? 'POST' : 'GET'
  req.headers = { 'content-type': 'application/json' }
  const result = {}
  await handler(req, { writeHead(status) { result.status = status }, end(data) { result.data = JSON.parse(data) } })
  return result
}

test('SES-08: exec 默认开启，显式关闭后重连无 exec 且 shell 和 SFTP 可用，修改只影响新会话', { timeout: 15000 }, async t => {
  const channels = []
  const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, client => {
    client.on('error', () => {})
    client.on('authentication', ctx => ctx.method === 'password' && ctx.password === 'test-only' ? ctx.accept() : ctx.reject(['password']))
    client.on('session', accept => {
      const session = accept()
      session.on('pty', yes => yes())
      session.on('shell', yes => {
        channels.push('shell')
        const stream = yes()
        stream.on('data', data => stream.write(data))
      })
      session.on('sftp', yes => {
        channels.push('sftp')
        const sftp = yes()
        sftp.on('REALPATH', (id, remote) => sftp.name(id, [{ filename: '/', longname: '/', attrs: { mode: 0o040755 } }]))
        sftp.on('OPENDIR', id => sftp.handle(id, Buffer.from('dir')))
        sftp.on('READDIR', id => sftp.status(id, ssh2.utils.sftp.STATUS_CODE.EOF))
        sftp.on('CLOSE', id => sftp.status(id, ssh2.utils.sftp.STATUS_CODE.OK))
      })
      session.on('exec', (yes, no, { command }) => {
        channels.push('exec')
        const stream = yes()
        const reply = command.includes(M.statA) ? [M.statA, 'cpu 1 0 0 1', M.end].join('\n')
          : command.includes('__SHELLDOCK_PROCESS_LIST_BEGIN__') ? "__SHELLDOCK_PROCESS_LIST_BEGIN__\nM\t120.00\t100\tps\nP\t42\t300\t50\t7\tuser\t2048\t1\tdemo\t/bin/demo\tdemo\n__SHELLDOCK_PROCESS_LIST_END__\n"
          : command.includes('__SHELLDOCK_NETWORK_BEGIN__') ? '__SHELLDOCK_NETWORK_BEGIN__\nss\ntcp\tESTAB\t127.0.0.1:1\t127.0.0.1:2\t42\tdemo\t12\t12\t10\t20\n__SHELLDOCK_NETWORK_END__\n' : 'ok'
        stream.write(reply); stream.exit(0); stream.end()
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-exec-'))
  const store = openShellDockStore({ dataDir: dir })
  const connections = createConnectionService({ store, getCredentials: () => undefined })
  const monitor = createMonitorService({ connections })
  const handler = createApiHandler({ store, connections, monitor })
  t.after(async () => {
    handler.dispose(); monitor.dispose(); await connections.dispose(); server.close()
    store.close(); fs.rmSync(dir, { recursive: true, force: true })
  })
  const draft = { name: 'Loopback', address: '127.0.0.1', port: server.address().port, username: 'user', authType: 'password', credential: { mode: 'none' } }
  const host = await connections.saveHost(draft)
  const connect = () => connections.connect({ id: host.id, password: 'test-only' })
  await assert.rejects(connect(), error => {
    assert.equal(error.code, 'HOST_KEY_UNKNOWN')
    connections.trustHostKey({ challengeId: error.details.challengeId })
    return true
  })
  const initial = await connect()
  assert.equal(initial.execEnabled, true)
  const disabled = await connections.saveHost({ ...draft, id: host.id, baseRevision: host.revision, options: { exec: { enabled: false } } })
  assert.equal(connections.isExecEnabled(initial.sessionId), true)
  await connections.disconnect({ sessionId: initial.sessionId })
  const first = await connect()
  assert.equal(first.execEnabled, false)
  const client = connections.getSessionClient(first.sessionId)
  const shell = await new Promise((resolve, reject) => client.shell((err, stream) => err ? reject(err) : resolve(stream)))
  shell.write('hello')
  assert.equal((await once(shell, 'data'))[0].toString(), 'hello')
  shell.close()
  assert.deepEqual((await request(handler, '/files/list?sessionId=' + first.sessionId)).data.entries, [])
  await request(handler, '/hosts/disconnect', { sessionId: first.sessionId })
  const off = await connect()
  assert.equal(off.execEnabled, false)
  await connections.saveHost({ ...draft, id: host.id, baseRevision: disabled.revision, options: { exec: { enabled: true } } })
  const on = await connect()
  assert.equal(on.execEnabled, true)
  assert.equal(connections.isExecEnabled(off.sessionId), false)
  assert.match((await monitor.sample(off.sessionId)).reason, /exec 通道已关闭/)
  const query = (route, sessionId) => route === '/commands/run'
    ? request(handler, route, { sessionId, command: 'echo ok', execEnabled: true })
    : request(handler, route + '?sessionId=' + sessionId + '&execEnabled=true')
  const routes = ['/monitor/sample', '/processes', '/network', '/commands/run']
  for (const route of routes) {
    const { status, data } = await query(route, off.sessionId)
    assert.equal(status, 403)
    assert.equal(data.error.code, 'EXEC_DISABLED')
    assert.match(data.error.message, /已关闭/)
  }
  assert.deepEqual(channels, ['shell', 'sftp'])
  const replies = await Promise.all(routes.map(route => query(route, on.sessionId)))
  assert.deepEqual(replies.map(r => r.status), [200, 200, 200, 200])
  assert.equal(replies[0].data.sample.available, true)
  assert.equal(replies[1].data.entries[0].pid, 42)
  assert.equal(replies[2].data.entries[0].proto, 'tcp')
  assert.equal(replies[3].data.stdout, 'ok')
  assert.deepEqual(channels.slice(2), ['exec', 'exec', 'exec', 'exec'])
})

test('SES-08: 禁用时监控、进程、网络、命令明确占位且不轮询；启用时采样并在卸载时中止', async t => {
  const requests = []
  const statuses = []
  let cleanup
  const h = (type, props, ...children) => ({ type, props, children })
  const R = { useState: value => [value, () => {}], useEffect: effect => { cleanup = effect() } }
  const api = async (route, options) => { requests.push({ route, options }); return { sample: { available: true } } }
  const activeSession = { status: 'connected', sessionId: 'A', execEnabled: false }
  const props = { h, R, api, activeSession, settings: {}, onStatus: status => statuses.push(status) }
  globalThis.document = { hidden: false }
  t.after(() => { delete globalThis.document })
  const timer = t.mock.method(globalThis, 'setTimeout', () => 1)
  const clear = t.mock.method(globalThis, 'clearTimeout', () => {})
  const monitor = MonitorPanel(props)
  assert.match(JSON.stringify(monitor), /exec 通道已关闭/)
  assert.equal(statuses.at(-1).active, false)
  assert.match(statuses.at(-1).label, /已关闭/)
  const tool = id => ToolsPane({ ...props, tool: { id, label: id } })
  for (const id of ['processes', 'network', 'commands']) {
    const element = tool(id)
    assert.equal(element.type, 'div')
    assert.match(JSON.stringify(element.children), /exec 通道已关闭/)
  }
  assert.equal(typeof tool('files').type, 'function')
  await Promise.resolve()
  assert.deepEqual(requests, [])
  assert.equal(timer.mock.callCount(), 0)
  cleanup?.()
  activeSession.execEnabled = true
  MonitorPanel(props)
  await Promise.resolve()
  assert.deepEqual(requests.map(r => r.route), ['/monitor/sample?sessionId=A'])
  assert.equal(timer.mock.callCount(), 1)
  for (const id of ['processes', 'network', 'commands']) assert.equal(typeof tool(id).type, 'function')
  cleanup()
  assert.equal(requests[0].options.signal.aborted, true)
  assert.equal(clear.mock.callCount(), 1)
  // A stale tab can still receive the server-side denial before the catalog event arrives.
  for (const code of ['EXEC_DISABLED', 'NOT_CONNECTED']) {
    MonitorPanel({ ...props, api: async () => { throw Object.assign(new Error(code), { code }) } })
    await Promise.resolve()
    assert.equal(statuses.at(-1).active, false)
    assert.equal(timer.mock.callCount(), 1)
    cleanup()
  }
})

test('SES-03: 失联、主动断开只清理目标会话的终端、传输、监控、执行任务和迟到通道', async t => {
  const jobs = []
  const closed = []
  const cleanup = []
  let emitSession
  const connections = {
    getSessionClient: id => ({ exec(command, cb) {
      const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close() { closed.push(id) } })
      jobs.push({ channel, attach: () => cb(null, channel) })
      if (jobs.length !== 3) cb(null, channel)
    } }),
    isExecEnabled: () => true,
    onSessionEvent(fn) { emitSession = fn; return () => { emitSession = null } },
    disconnect({ sessionId }) {
      emitSession({ sessionId, status: 'disconnected', reason: 'disconnected' })
      return { disconnected: true }
    },
  }
  const monitor = createMonitorService({ connections })
  const handler = createApiHandler({ connections, monitor,
    terminal: { closeSession: (id, reason) => cleanup.push(['terminal', id, reason]) },
    transfers: { cancelSession: id => cleanup.push(['transfers', id]) },
  })
  t.after(() => { handler.dispose(); monitor.dispose() })
  const monitorA = request(handler, '/monitor/sample?sessionId=A')
  const processes = request(handler, '/processes?sessionId=A')
  const network = request(handler, '/network?sessionId=A')
  const monitorB = request(handler, '/monitor/sample?sessionId=B')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(jobs.length, 4)
  emitSession({ sessionId: 'A', status: 'disconnected', reason: 'keepalive-timeout' })
  const replies = await Promise.all([monitorA, processes, network])
  for (const { status, data } of replies) { assert.equal(status, 409); assert.equal(data.error.code, 'NOT_CONNECTED') }
  jobs[2].attach()
  assert.deepEqual(closed, ['A', 'A', 'A'])
  assert.deepEqual(cleanup, [['terminal', 'A', 'keepalive-timeout'], ['transfers', 'A']])
  await request(handler, '/hosts/disconnect', { sessionId: 'B' })
  assert.equal((await monitorB).status, 409)
  assert.deepEqual(closed, ['A', 'A', 'A', 'B'])
  assert.deepEqual(cleanup.slice(2), [['terminal', 'B', 'session-closed'], ['transfers', 'B']])
  handler.dispose()
  assert.equal(emitSession, null)
})

test('SES-03: 会话清理后不沿用旧 CPU 基线，未连接不是关闭开关', async t => {
  let counter = 10
  let time = 0
  const monitor = createMonitorService({
    clock: () => ++time,
    connections: { getSessionClient: id => id === 'active' ? {} : null, isExecEnabled: id => id === 'active' },
    execFactory: () => [M.statA, `cpu ${counter++} 0 0 1`, M.end].join('\n'),
  })
  t.after(() => monitor.dispose())
  await assert.rejects(monitor.sample('closed'), { code: 'NOT_CONNECTED' })
  assert.equal((await monitor.sample('active')).cpuPercent, null)
  assert.equal((await monitor.sample('active')).cpuPercent, 100)
  monitor.clearSession('active')
  assert.equal((await monitor.sample('active')).cpuPercent, null)
})
