import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createMonitorService, buildMonitorSampleCommand, MONITOR_DEFAULTS, MONITOR_MARKERS as M } from '../src/host/monitor.js'

/* ------------------------------ 真实样式的 /proc 假输出 ------------------------------ */

// 聚合行 cpu: user nice system idle iowait irq softirq steal guest guest_nice
// guest/guest_nice 不应重复计入 total。
const STAT_A1 = [
  'cpu  100 0 100 800 20 0 0 0 55 0',
  'cpu0 50 0 50 400 10 0 0 0 27 0',
  'cpu1 50 0 50 400 10 0 0 0 28 0',
  'intr 123456 0 0 0',
  'ctxt 987654',
  'btime 1700000000',
  'processes 1234',
  'procs_running 1',
  'procs_blocked 0',
  'softirq 1000 0 0 0',
].join('\n')
// A1 total = 100+100+800+20 = 1020, idle = 800+20 = 820
const STAT_B1 = [
  'cpu  200 0 200 850 20 0 0 0 55 0',
  'cpu0 100 0 100 425 10 0 0 0 27 0',
  'cpu1 100 0 100 425 10 0 0 0 28 0',
  'intr 123500 0 0 0',
  'ctxt 990000',
  'btime 1700000000',
  'processes 1240',
  'procs_running 2',
  'procs_blocked 0',
  'softirq 1010 0 0 0',
].join('\n')
// B1 total = 200+200+850+20 = 1270, idle = 870 → 首次差分 (250-50)/250 = 80%
const STAT_A2 = [
  'cpu  300 0 250 900 20 0 0 0 55 0',
  'cpu0 150 0 125 450 10 0 0 0 27 0',
  'cpu1 150 0 125 450 10 0 0 0 28 0',
  'intr 123900 0 0 0',
  'ctxt 991000',
].join('\n')
// A2 total = 300+250+900+20 = 1470, idle = 920 → 与 B1 差分 (200-50)/200 = 75%
const STAT_B2 = [
  'cpu  320 0 270 980 20 0 0 0 55 0',
  'cpu0 160 0 135 490 10 0 0 0 27 0',
  'cpu1 160 0 135 490 10 0 0 0 28 0',
].join('\n')
// B2 total = 320+270+980+20 = 1590, idle = 1000 → A2→B2 为 33.33%，用于证明第二次采样用的是缓存差分

const MEM1 = [
  'MemTotal:        8000000 kB',
  'MemFree:         1000000 kB',
  'MemAvailable:    3000000 kB',
  'Buffers:          200000 kB',
  'Cached:          1500000 kB',
  'SwapCached:            0 kB',
  'SwapTotal:             0 kB',
  'SwapFree:              0 kB',
].join('\n')
const MEM2 = [
  'MemTotal:        4000000 kB',
  'MemFree:         1000000 kB',
  'Buffers:          250000 kB',
  'Cached:           750000 kB',
  'SReclaimable:     100000 kB',
].join('\n')
// MEM2 无 MemAvailable：available = 1000000+250000+750000 = 2000000 kB

const LOADAVG = '0.52 0.41 0.35 1/234 5678'
const UPTIME = '12345.67 23456.78'
const IPS = '10.0.0.5 192.168.1.20 2001:db8::1 not-an-ip fe80::1%eth0 10.0.0.5'

const NET1 = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 999999 100 0 0 0 0 0 0 999999 100 0 0 0 0 0 0',
  '  eth0: 1000000 1000 0 0 0 0 0 0 2000000 2000 0 0 0 0 0 0',
  '  eth1:  500000  500 0 0 0 0 0 0 1000000 1000 0 0 0 0 0 0',
].join('\n')
// 排除 lo：rx = 1500000, tx = 3000000
const NET2 = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 12345678 100 0 0 0 0 0 0 12345678 100 0 0 0 0 0 0',
  '  eth0: 2500000 1000 0 0 0 0 0 0 5000000 2000 0 0 0 0 0 0',
  '  eth1:  1000000  500 0 0 0 0 0 0 3000000 1000 0 0 0 0 0 0',
].join('\n')
// 排除 lo：rx = 3500000, tx = 8000000；20 秒后 → rxBps = 100000, txBps = 250000
const NET_REGRESSED = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 12345678 100 0 0 0 0 0 0 12345678 100 0 0 0 0 0 0',
  '  eth0:  100000 10 0 0 0 0 0 0 50 1 0 0 0 0 0 0',
].join('\n')

const NO_MEMORY = { totalBytes: null, availableBytes: null, usedBytes: null, percent: null }
const NO_NETWORK = { rxBytes: null, txBytes: null, rxBps: null, txBps: null }

const T0 = 1700000000000

/* ------------------------------ 测试辅助 ------------------------------ */

function buildOutput(parts) {
  const chunks = []
  for (const [key, body] of Object.entries(parts)) {
    if (body === undefined || body === null) continue
    chunks.push(M[key] + '\n' + body + '\n')
  }
  chunks.push(M.end + '\n')
  return chunks.join('\n')
}

const OUTPUT1 = buildOutput({ statA: STAT_A1, mem: MEM1, load: LOADAVG, uptime: UPTIME, host: 'web-01', ips: IPS, statB: STAT_B1, net: NET1 })
const OUTPUT2 = buildOutput({ statA: STAT_A2, mem: MEM2, load: '0.60 0.55 0.40 2/240 6001', uptime: '12365.67 23476.78', host: 'web-01', ips: '10.0.0.5 2001:db8::1', statB: STAT_B2, net: NET2 })

function createHarness({ outputs = [], client = { name: 'client-1' }, connections, now = { value: T0 }, logger = null, ...options } = {}) {
  const calls = []
  const queue = [...outputs]
  const service = createMonitorService({
    connections: connections || { getSessionClient: () => client },
    logger,
    clock: () => now.value,
    execFactory: async (target, command) => {
      calls.push({ client: target, command })
      if (!queue.length) throw new Error('测试输出已用尽')
      const next = queue.shift()
      if (next instanceof Error) throw next
      return next
    },
    ...options,
  })
  return { service, calls, now, client, queue }
}

function createChannelClient(plans) {
  const client = new EventEmitter()
  const calls = []
  const channels = []
  let index = 0
  client.calls = calls
  client.channels = channels
  client.exec = (command, callback) => {
    calls.push(command)
    const channel = new EventEmitter()
    channel.stdout = new EventEmitter()
    channel.stderr = new EventEmitter()
    channel.closeCount = 0
    channel.close = () => { channel.closeCount += 1 }
    channels.push(channel)
    const plan = Array.isArray(plans) ? plans[Math.min(index, plans.length - 1)] : plans
    index += 1
    callback(null, channel)
    plan(channel, command)
    return channel
  }
  return client
}

/* ------------------------------ 测试 ------------------------------ */

test('采样脚本：一次 exec 批量读取 /proc 与主机信息，间隔不超过 250ms', () => {
  assert.deepEqual(MONITOR_DEFAULTS, { timeoutMs: 10000, maxOutputBytes: 1024 * 1024, statIntervalMs: 80 })
  const command = buildMonitorSampleCommand()
  for (const needle of [
    'cat /proc/stat 2>/dev/null',
    'cat /proc/meminfo 2>/dev/null',
    'cat /proc/loadavg 2>/dev/null',
    'cat /proc/uptime 2>/dev/null',
    'cat /proc/net/dev 2>/dev/null',
    'hostname 2>/dev/null || uname -n 2>/dev/null',
    'hostname -I 2>/dev/null',
    'sleep 0.080',
    'exit 0',
  ]) assert.ok(command.includes(needle), '脚本缺少片段: ' + needle)
  assert.equal(command.split('cat /proc/stat 2>/dev/null').length - 1, 2)
  assert.equal(command.split(M.statA).length - 1, 1)
  assert.equal(command.split(M.statB).length - 1, 1)
  assert.ok(buildMonitorSampleCommand(9999).includes('sleep 0.250'))
  assert.equal(buildMonitorSampleCommand(-5).includes('sleep'), false)
  assert.ok(buildMonitorSampleCommand('bad').includes('sleep 0.080'))
})

test('首次采样：一次 exec 批量采集，CPU 取同脚本两次读数差分，内存/网络/主机信息精确', async () => {
  const { service, calls, now, client } = createHarness({ outputs: [{ stdout: OUTPUT1 }] })
  const result = await service.sample('s1')
  assert.equal(result.latencyMs, 0)
  assert.deepEqual(result, {
    available: true,
    platform: 'linux',
    hostname: 'web-01',
    ips: ['10.0.0.5', '192.168.1.20', '2001:db8::1', 'fe80::1%eth0'],
    cpuCount: 2,
    cpuPercent: 80,
    loadavg: [0.52, 0.41, 0.35],
    memory: { totalBytes: 8192000000, availableBytes: 3072000000, usedBytes: 5120000000, percent: 62.5 },
    network: { rxBytes: 1500000, txBytes: 3000000, rxBps: null, txBps: null },
    interfaces: [
      { name: 'lo', rxBytes: 999999, txBytes: 999999, rxBps: null, txBps: null },
      { name: 'eth0', rxBytes: 1000000, txBytes: 2000000, rxBps: null, txBps: null },
      { name: 'eth1', rxBytes: 500000, txBytes: 1000000, rxBps: null, txBps: null },
    ], interfacesTruncated: false,
    swap: { totalBytes: 0, availableBytes: 0, usedBytes: 0, percent: null },
    disk: { totalBytes: null, usedBytes: null, availableBytes: null, percent: null, readBps: null, writeBps: null },
    topMemory: null, latencyMs: 0,
    uptimeSeconds: 12345.67,
    sampledAt: new Date(now.value).toISOString(),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].client, client)
  assert.equal(calls[0].command, buildMonitorSampleCommand())
})

test('后续采样：CPU 用缓存基线差分，内存回退 MemFree+Buffers+Cached，网络按时间差分', async () => {
  const { service, calls, now } = createHarness({ outputs: [{ stdout: OUTPUT1 }, { stdout: OUTPUT2 }] })
  const first = await service.sample('s1')
  assert.equal(first.cpuPercent, 80)
  now.value += 20000
  const second = await service.sample('s1')
  // 与上次脚本末尾 B1 差分得到 75%，而不是脚本内 A2→B2 的 33.33%
  assert.equal(second.cpuPercent, 75)
  assert.equal(second.cpuCount, 2)
  assert.deepEqual(second.memory, { totalBytes: 4096000000, availableBytes: 2048000000, usedBytes: 2048000000, percent: 50 })
  assert.deepEqual(second.network, { rxBytes: 3500000, txBytes: 8000000, rxBps: 100000, txBps: 250000 })
  assert.equal(second.hostname, 'web-01')
  assert.deepEqual(second.ips, ['10.0.0.5', '2001:db8::1'])
  assert.deepEqual(second.loadavg, [0.6, 0.55, 0.4])
  assert.equal(second.uptimeSeconds, 12365.67)
  assert.equal(second.sampledAt, new Date(now.value).toISOString())
  assert.equal(calls.length, 2)
})

test('并发安全：同一会话共享一次 exec，不同会话各自独立，完成后可再次采样', async () => {
  const clients = { a: { name: 'a' }, b: { name: 'b' } }
  const seen = []
  const execFactory = async client => {
    seen.push(client.name)
    if (client.name === 'a') await new Promise(resolve => setTimeout(resolve, 20))
    return { stdout: OUTPUT1 }
  }
  const service = createMonitorService({ connections: { getSessionClient: id => clients[id] || null }, execFactory, clock: () => T0 })
  const p1 = service.sample('a')
  const p2 = service.sample('a')
  const pb = service.sample('b')
  assert.equal(p1, p2)
  const [r1, r2, rb] = await Promise.all([p1, p2, pb])
  assert.deepEqual(r1, r2)
  assert.equal(r1.cpuPercent, 80)
  assert.equal(rb.cpuPercent, 80)
  assert.deepEqual(seen.slice().sort(), ['a', 'b'])
  await service.sample('a')
  assert.equal(seen.filter(name => name === 'a').length, 2)
  assert.equal(seen.filter(name => name === 'b').length, 1)
})

test('无连接：以 NOT_CONNECTED(409) 拒绝，且不会触发 exec', async () => {
  let execCalls = 0
  const service = createMonitorService({
    connections: { getSessionClient: () => null },
    execFactory: async () => { execCalls += 1; return { stdout: OUTPUT1 } },
  })
  await assert.rejects(service.sample('ghost'), error => {
    assert.ok(error instanceof Error)
    assert.equal(error.code, 'NOT_CONNECTED')
    assert.equal(error.status, 409)
    assert.match(error.message, /尚未连接/)
    return true
  })
  assert.equal(execCalls, 0)
  await assert.rejects(createMonitorService({}).sample('x'), { code: 'NOT_CONNECTED', status: 409 })
})

test('非 Linux 明确停采；损坏或空帧不当作零负载，允许下一周期恢复', async () => {
  const now = { value: T0 }
  const { service } = createHarness({ outputs: [buildOutput({ os: 'Darwin' }), ''], now })
  for (let i = 0; i < 2; i += 1) {
    const result = await service.sample('s1')
    assert.deepEqual(result, {
      available: false,
      reason: i ? '未收到完整的 Linux 监控数据，请检查远端命令执行权限。' : '仅支持 Linux 主机监控。',
      retry: i === 1,
      sampledAt: new Date(now.value).toISOString(),
    })
  }
})

test('远端失败：exec 拒绝、超时错误、输出截断均退化而不抛出，logger 异常也不影响结果', async () => {
  const warnings = []
  const logger = { warn: message => { warnings.push(message) } }
  const now = { value: T0 + 100000 }
  const timeout = Object.assign(new Error('远端采样超时（50ms）'), { code: 'MONITOR_TIMEOUT' })
  const { service } = createHarness({
    outputs: [new Error('ssh 通道中断'), timeout, { stdout: 'x', truncated: true }, '完全无关的输出'],
    logger,
    now,
  })
  const r1 = await service.sample('s1')
  assert.equal(r1.available, false)
  assert.match(r1.reason, /远端采样失败/)
  assert.doesNotMatch(r1.reason, /ssh 通道中断/)
  assert.equal(r1.sampledAt, new Date(now.value).toISOString())
  for (const key of ['memory', 'network', 'cpuPercent', 'loadavg']) assert.equal(Object.hasOwn(r1, key), false)

  const r2 = await service.sample('s1')
  assert.equal(r2.available, false)
  assert.match(r2.reason, /超时/)

  const r3 = await service.sample('s1')
  assert.equal(r3.available, false)
  assert.match(r3.reason, /上限/)

  const r4 = await service.sample('s1')
  assert.equal(r4.available, false)
  assert.match(r4.reason, /Linux/)

  assert.equal(warnings.length, 3)
  assert.ok(warnings.every(message => message.startsWith('shelldock monitor:')))

  const throwingLogger = { warn() { throw new Error('logger down') } }
  const safe = createHarness({ outputs: [new Error('连接抖动')], logger: throwingLogger })
  const r5 = await safe.service.sample('s1')
  assert.equal(r5.available, false)
  assert.match(r5.reason, /远端采样失败/)
})

test('缺失或非法字段及计数器回退返回 null，已知空闲内存不超过总量', async () => {
  const now = { value: T0 }
  const degenerate = buildOutput({
    statA: 'cpu  300 0 250 900 20 0 0 0 0 0\ncpu0 150 0 125 450 10 0 0 0 0 0\ncpu1 150 0 125 450 10 0 0 0 0 0\n',
    statB: 'cpu  300 0 250 900 20 0 0 0 0 0\ncpu0 150 0 125 450 10 0 0 0 0 0\ncpu1 150 0 125 450 10 0 0 0 0 0\n',
    mem: 'MemTotal:        1000000 kB\nMemFree:          200000 kB\nMemAvailable:    2000000 kB\nBuffers:          100000 kB\nCached:           300000 kB\n',
    load: 'abc -1 def 1/2 3\n',
    uptime: '-42.5 0.0\n',
    host: '\n   \n',
    ips: 'not-an-ip 999.1.1.1 fe80::1%eth0\n',
    net: NET_REGRESSED,
  })
  const sparse = buildOutput({
    statA: 'cpu  300 0 250 900 20 0 0 0 0 0\ncpu0 150 0 125 450 10 0 0 0 0 0\ncpu1 150 0 125 450 10 0 0 0 0 0\n',
    mem: '',
    net: '',
  })
  const { service } = createHarness({ outputs: [{ stdout: OUTPUT1 }, { stdout: degenerate }, { stdout: sparse }], now })
  const r1 = await service.sample('s1')
  assert.equal(r1.available, true)
  assert.equal(r1.cpuPercent, 80)
  now.value += 20000
  const r2 = await service.sample('s1')
  assert.equal(r2.available, true)
  assert.equal(r2.cpuPercent, 75)
  // MemAvailable > MemTotal 时钳制到 total，used 为 0
  assert.deepEqual(r2.memory, { totalBytes: 1024000000, availableBytes: 1024000000, usedBytes: 0, percent: 0 })
  assert.deepEqual(r2.loadavg, [null, null, null])
  assert.equal(r2.uptimeSeconds, null)
  assert.equal(r2.hostname, '')
  assert.deepEqual(r2.ips, ['fe80::1%eth0'])
  // 网卡变化和计数器回退都不能当作真实的零流量。
  assert.deepEqual(r2.network, { rxBytes: 100000, txBytes: 50, rxBps: null, txBps: null })
  assert.ok(r2.cpuPercent >= 0 && r2.cpuPercent <= 100)
  assert.ok(r2.memory.percent >= 0 && r2.memory.percent <= 100)
  now.value += 10000
  const r3 = await service.sample('s1')
  assert.equal(r3.available, true)
  assert.equal(r3.cpuPercent, null)
  assert.deepEqual(r3.memory, NO_MEMORY)
  assert.deepEqual(r3.network, NO_NETWORK)
  assert.equal(r3.platform, 'linux')
  assert.equal(r3.cpuCount, 2)
  assert.ok(Number.isFinite(r3.sampledAt ? Date.parse(r3.sampledAt) : NaN))
})

test('首次采样缺少第二次 /proc/stat 读数或两次读数相同时，cpuPercent 为 null 且仍返回其它指标', async () => {
  const noSecond = buildOutput({ statA: STAT_A1, mem: MEM1, load: LOADAVG, uptime: UPTIME, host: 'h1', ips: '10.0.0.5', net: NET1 })
  const same = buildOutput({ statA: STAT_A1, statB: STAT_A1, mem: MEM1, host: 'h1', net: NET1 })
  const { service } = createHarness({ outputs: [{ stdout: noSecond }, { stdout: same }] })
  const r1 = await service.sample('s1')
  assert.equal(r1.available, true)
  assert.equal(r1.cpuPercent, null)
  assert.equal(r1.cpuCount, 2)
  assert.equal(r1.memory.percent, 62.5)
  assert.deepEqual(r1.network, { rxBytes: 1500000, txBytes: 3000000, rxBps: null, txBps: null })
  const r2 = await service.sample('s2')
  assert.equal(r2.available, true)
  assert.equal(r2.cpuPercent, null)
  assert.equal(r2.hostname, 'h1')
})

test('默认 exec 路径：分片收集 stdout、忽略 stderr、close 收尾并关闭通道、不新增 client 监听器', async () => {
  const client = createChannelClient(channel => {
    setImmediate(() => {
      channel.stdout.emit('data', Buffer.from(OUTPUT1.slice(0, 137)))
      channel.stdout.emit('data', OUTPUT1.slice(137))
      channel.stderr.emit('data', Buffer.from('hostname: invalid option -- I\n'))
      channel.stdout.emit('end')
      channel.emit('close')
    })
  })
  client.on('error', () => {})
  const before = { error: client.listenerCount('error'), close: client.listenerCount('close') }
  const service = createMonitorService({ connections: { getSessionClient: () => client }, clock: () => T0 })
  const result = await service.sample('s1')
  assert.equal(result.available, true)
  assert.equal(result.platform, 'linux')
  assert.equal(result.hostname, 'web-01')
  assert.equal(result.cpuPercent, 80)
  assert.equal(result.cpuCount, 2)
  assert.deepEqual(result.ips, ['10.0.0.5', '192.168.1.20', '2001:db8::1', 'fe80::1%eth0'])
  assert.deepEqual(result.memory, { totalBytes: 8192000000, availableBytes: 3072000000, usedBytes: 5120000000, percent: 62.5 })
  assert.deepEqual(result.network, { rxBytes: 1500000, txBytes: 3000000, rxBps: null, txBps: null })
  assert.equal(result.sampledAt, new Date(T0).toISOString())
  assert.equal(client.calls.length, 1)
  assert.equal(client.calls[0], buildMonitorSampleCommand())
  assert.equal(client.listenerCount('error'), before.error)
  assert.equal(client.listenerCount('close'), before.close)
  assert.ok(client.channels[0].closeCount >= 1, '采样结束后应关闭通道')
})

test('默认 exec 路径：忽略 exec 返回的 Client 自身，仅绑定回调中的真实 ssh2 通道', async () => {
  const channel = new EventEmitter()
  channel.stdout = new EventEmitter()
  channel.stderr = new EventEmitter()
  channel.close = () => {}
  // 真实 ssh2 1.x Client.exec 返回 Client 自身（EventEmitter），不能把返回值当 stdout 通道。
  const client = new EventEmitter()
  client.exec = (command, callback) => {
    setImmediate(() => {
      callback(null, channel)
      setImmediate(() => {
        channel.stdout.emit('data', Buffer.from(OUTPUT1))
        channel.stdout.emit('end')
        channel.emit('close')
      })
    })
    return client
  }
  const service = createMonitorService({ connections: { getSessionClient: () => client }, clock: () => T0, timeoutMs: 1000 })
  const result = await service.sample('s-return-boolean')
  assert.equal(result.available, true)
  assert.equal(result.cpuPercent, 80)
  assert.equal(result.hostname, 'web-01')
  service.dispose()
})

test('默认 exec 路径：兼容 exec 直接以单流形式返回 stdout （无独立 channel.stdout）', async () => {
  const calls = []
  const client = {
    exec(command, callback) {
      calls.push(command)
      const stream = new EventEmitter()
      stream.closeCount = 0
      stream.close = () => { stream.closeCount += 1 }
      callback(null, stream)
      setImmediate(() => {
        stream.emit('data', Buffer.from(OUTPUT1))
        stream.emit('close')
      })
      return stream
    },
  }
  const service = createMonitorService({ connections: { getSessionClient: () => client }, clock: () => T0 })
  const result = await service.sample('s1')
  assert.equal(result.available, true)
  assert.equal(result.cpuPercent, 80)
  assert.equal(result.hostname, 'web-01')
  assert.equal(calls.length, 1)
})

test('默认 exec 路径：流或通道 error 事件退化为 available:false 并关闭通道', async () => {
  const client = createChannelClient([
    channel => {
      setImmediate(() => {
        channel.stdout.emit('data', Buffer.from('partial-output'))
        channel.stdout.emit('error', new Error('stdout 损坏'))
      })
    },
    channel => {
      setImmediate(() => { channel.emit('error', new Error('通道中断')) })
    },
  ])
  const service = createMonitorService({ connections: { getSessionClient: () => client }, clock: () => T0 })
  const r1 = await service.sample('s1')
  assert.equal(r1.available, false)
  assert.match(r1.reason, /远端采样失败/)
  assert.ok(client.channels[0].closeCount >= 1)
  const r2 = await service.sample('s1')
  assert.equal(r2.available, false)
  assert.match(r2.reason, /远端采样失败/)
  assert.ok(client.channels[1].closeCount >= 1)
  assert.equal(client.calls.length, 2)
})

test('默认 exec 路径：exec 回调报错或 client 不支持 exec 时退化不抛出', async () => {
  const failing = { exec(command, callback) { callback(new Error('exec 被拒绝')) } }
  const s1 = createMonitorService({ connections: { getSessionClient: () => failing }, clock: () => T0 })
  const r1 = await s1.sample('s1')
  assert.equal(r1.available, false)
  assert.match(r1.reason, /远端采样失败/)
  const s2 = createMonitorService({ connections: { getSessionClient: () => ({}) }, clock: () => T0 })
  const r2 = await s2.sample('s1')
  assert.equal(r2.available, false)
  assert.match(r2.reason, /不支持远程命令执行/)
})

test('默认 exec 路径：通道迟迟不关闭时超时退化并关闭通道', async () => {
  const client = createChannelClient(() => {})
  const service = createMonitorService({ connections: { getSessionClient: () => client }, timeoutMs: 30 })
  const started = Date.now()
  const result = await service.sample('s1')
  assert.equal(result.available, false)
  assert.match(result.reason, /超时/)
  assert.ok(client.channels[0].closeCount >= 1, '超时后应关闭通道')
  assert.ok(Date.now() - started < 2000, '超时后应及时返回')
})

test('默认 exec 路径：stdout 超过上限时截断并退化，通道仍会关闭', async () => {
  const client = createChannelClient(channel => {
    setImmediate(() => {
      channel.stdout.emit('data', Buffer.from(OUTPUT1))
      channel.stdout.emit('data', Buffer.from(OUTPUT1))
      channel.emit('close')
    })
  })
  const service = createMonitorService({ connections: { getSessionClient: () => client }, maxOutputBytes: 256, clock: () => T0 })
  const result = await service.sample('s1')
  assert.equal(result.available, false)
  assert.match(result.reason, /上限/)
  assert.ok(client.channels[0].closeCount >= 1)
})

test('dispose：取消进行中的采样并关闭通道，清空缓存，之后 sample 以 MONITOR_DISPOSED 拒绝', async () => {
  const client = createChannelClient(() => {})
  const service = createMonitorService({ connections: { getSessionClient: () => client }, timeoutMs: 5000 })
  const pending = service.sample('s1')
  assert.equal(client.calls.length, 1)
  service.dispose()
  await assert.rejects(pending, error => {
    assert.ok(error instanceof Error)
    assert.equal(error.code, 'MONITOR_DISPOSED')
    assert.equal(error.status, 503)
    assert.match(error.message, /已释放/)
    return true
  })
  assert.ok(client.channels[0].closeCount >= 1, 'dispose 应关闭进行中的通道')
  await assert.rejects(service.sample('s1'), { code: 'MONITOR_DISPOSED', status: 503 })
  assert.equal(client.calls.length, 1)
  service.dispose()

  // 注入 execFactory 的挂起采样同样会被取消
  const injected = createMonitorService({ connections: { getSessionClient: () => ({}) }, execFactory: () => new Promise(() => {}) })
  const hanging = injected.sample('s1')
  injected.dispose()
  await assert.rejects(hanging, { code: 'MONITOR_DISPOSED' })
})
