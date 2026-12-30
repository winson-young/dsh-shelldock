import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { readProcessList } from '../src/host/process-list.js'

const frame = (...lines) => ['banner', '__SHELLDOCK_PROCESS_LIST_BEGIN__', ...lines, '__SHELLDOCK_PROCESS_LIST_END__', ''].join('\r\n')
const meta = (uptime, hz = 100, mode = 'ps') => ['M', uptime, hz, mode].join('\t')
const row = ({ pid = 42, start = '310', u = 100, s = 50, user = 'alice', rss = 123, cpu = 3.2,
  name = 'a ) b', exe = '/opt/bin/a ) b', command = 'a ) b --file 国测  文件.txt' } = {}) =>
  ['P', pid, start, u, s, user, rss, cpu, name, exe, command].join('\t')

function fixture() {
  const jobs = []
  const client = { exec(command, callback) {
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), closed: 0, close() { this.closed++ } })
    jobs.push({ command, channel })
    callback(null, channel)
  } }
  function read(data, code = 0) {
    const result = readProcessList(client)
    const { channel } = jobs.at(-1)
    channel.stderr.emit('data', 'private diagnostics')
    channel.emit('data', Buffer.from(data))
    channel.emit('close', code)
    assert.equal(channel.closed, 1)
    assert.deepEqual(channel.eventNames(), [])
    return result
  }
  async function sample(time, fields, hz, mode) {
    return (await read(frame(meta(time, hz, mode), row(fields)))).entries[0]
  }
  return { client, read, jobs, sample }
}

test('10.4 list: one static bounded exec; no environment or signals; preserve spaces and units', async () => {
  const { jobs, read } = fixture()
  const snapshot = await read(frame(meta(120), row()))
  assert.deepEqual(snapshot, {
    sampledAt: new Date(snapshot.sampledAt).toISOString(), limited: false, truncated: false,
    entries: [{ pid: 42, startTime: '310', user: 'alice', name: 'a ) b', command: 'a ) b --file 国测  文件.txt',
      exe: '/opt/bin/a ) b', rssBytes: 125952, cpu: 3.2, cpuSource: 'ps' }],
  })
  assert.equal(jobs.length, 1)
  const script = jobs[0].command
  assert.doesNotMatch(script, /environ|\b(?:sudo|kill|eval|source|mktemp|sleep)\b|\bwhile true\b/)
  assert.match(script, /set -- \/proc\/.*\n.*awk -v self="\$\$"/)
  assert.match(script, /pid == self/)
  assert.match(script, /\/stat"/)
  assert.match(script, /getconf CLK_TCK/)
  assert.match(script, /\[REDACTED\]/)
  await read(frame(meta(122), row({ pid: 99 })))
  assert.equal(jobs[1].command, script)
})

test('10.4 list: CPU uses adjacent user + system ticks per core; no cross-client, reused PID or stale baselines', async () => {
  const a = fixture(), b = fixture()
  assert.equal((await a.sample(120)).cpuSource, 'ps')
  const firstB = await b.sample(121, { u: 800 })
  assert.equal(firstB.cpu, 3.2)
  const second = await a.sample(122, { u: 360, s: 90 })
  assert.equal(second.cpu, 150)
  assert.equal(second.cpuSource, 'delta')
  assert.equal((await b.sample(123, { u: 800 })).cpu, 0)
  for (const [time, fields, hz] of [
    [124, { start: '311', u: 900 }], [126, { start: '311', u: 901, s: 49 }],
    [125, { start: '311', u: 923 }], [125, { start: '311', u: 950 }],
    [150, { start: '311', u: 980 }], [152, { start: '311', u: 990 }, 250],
  ]) assert.equal((await a.sample(time, fields, hz)).cpuSource, 'ps')
  assert.equal((await a.sample(154, { start: '311', u: 1240 }, 250)).cpu, 50)
  await a.sample(156, { pid: 99 }, 250)
  assert.equal((await a.sample(158, { start: '311', u: 1500 }, 250)).cpuSource, 'ps')
})

test('10.4 list: BusyBox marks its first-frame zero; missing ps and malformed metrics remain unknown', async () => {
  const { sample, read } = fixture()
  const busy = await sample(120, { cpu: '' }, '', 'busybox')
  assert.equal(busy.cpuSource, 'fallback')
  assert.equal(busy.cpu, 0)
  assert.equal((await sample(122, { u: 250 }, '', 'busybox')).cpu, 75)
  const proc = await sample(124, { pid: 43, cpu: '', command: '', exe: '' }, 100, 'proc')
  assert.equal(proc.cpu, null)
  assert.equal(proc.cpuSource, null)
  const snapshot = await read(frame(meta(125), row({ start: 'x', u: 'x', rss: '-1', cpu: 'n/a', user: '',
    name: '\x1b[31m名称\x1b[0m\u202e', exe: '[unknown]', command: '' }), 'T'))
  assert.equal(snapshot.limited, true)
  assert.equal(snapshot.truncated, true)
  assert.deepEqual(snapshot.entries[0], { pid: 42, startTime: null, user: null, name: '名称', command: null,
    exe: null, rssBytes: null, cpu: null, cpuSource: null })
  const huge = await sample(127, { start: '10000000000000001', rss: '999999999999999', command: 'a'.repeat(1025) })
  assert.equal(huge.startTime, '10000000000000001')
  assert.equal(huge.rssBytes, null)
  assert.equal(huge.command, null)
})

test('10.4 list: discard obvious credentials even if the server did not redact them', async () => {
  const { read } = fixture()
  const commands = ['helper --password=canary', 'curl -H Authorization: Bearer canary',
    'fetch https://alice:canary@example.org/', 'worker --api-key canary with spaces', 'db -pcanary']
  const result = await read(frame(meta(120), ...commands.map((command, i) => row({ command, pid: i + 1 }))))
  assert.doesNotMatch(JSON.stringify(result), /canary|private diagnostics/)
  assert.ok(result.entries.every(e => e.command === '[REDACTED]'))
})

test('10.4 list: reject broken, duplicate, unbounded or unsupported frames without leaking raw text', async () => {
  const { read, sample } = fixture()
  await sample(120)
  for (const invalid of ['private diagnostics', frame('bad'), frame(meta(122), row(), row()),
    frame(meta(122), row({ pid: '1x' })), frame(meta(122), row()).slice(0,-5),
    frame(meta(122), ...Array.from({ length: 2049 }, (_, i) => row({ pid: i + 1 }))),
    frame(meta(122), row()) + 'x'.repeat(4 * 1024 * 1024)]) {
    await assert.rejects(read(invalid), e => e.code === 'PROCESS_INVALID_OUTPUT' && !/private/.test(e.message))
  }
  assert.equal((await sample(124)).cpuSource, 'ps')
  for (const marker of ['UNSUPPORTED', 'NO_AWK']) await assert.rejects(read(frame(marker)), { code: 'PROCESS_UNSUPPORTED', status: 501 })
  await assert.rejects(read(frame(meta(126))), { code: 'PROCESS_DENIED', status: 403 })
  await assert.rejects(read('private diagnostics', 126), { code: 'PROCESS_DENIED', status: 403 })
  await assert.rejects(readProcessList({}), { code: 'PROCESS_UNSUPPORTED', status: 501 })
})

test('10.4 list: deadline and cancellation close only our channel; no delta over a failed read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, jobs, sample } = fixture()
  await sample(120)
  const timeout = readProcessList(client)
  t.mock.timers.tick(9999)
  assert.equal(jobs.at(-1).channel.closed, 0)
  t.mock.timers.tick(1)
  await assert.rejects(timeout, { code: 'MONITOR_TIMEOUT' })
  assert.equal(jobs.at(-1).channel.closed, 1)
  assert.equal((await sample(122)).cpuSource, 'ps')
  const ctrl = new AbortController()
  const cancelled = readProcessList(client, ctrl.signal)
  ctrl.abort(new Error('session closed'))
  await assert.rejects(cancelled, /session closed/)
  assert.equal(jobs.at(-1).channel.closed, 1)
  assert.equal((await sample(124)).cpuSource, 'ps')
})

test('10.4 list: POSIX sampler parses a synthetic stat, ps and ls without inspecting host processes', async t => {
  const { read, jobs } = fixture()
  await read(frame(meta(120), row()))
  const script = jobs[0].command
  const sh = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' })
  if (sh.error?.code === 'ENOENT') return t.skip('No POSIX shell')
  assert.equal(sh.status, 0, sh.stderr)
  const stat = '42 (a ) b) S 1 2 3 4 5 6 7 8 9 10 100 50 0 0 20 0 1 0 310 1234567 30'
  const program = script.match(/awk -v self=.*? '([\s\S]*?)'\n/)[1]
    .replace('n=(getline s < path)', `n=1; s="${stat}"`)
    .replace('if (n == 1 && (getline extra < path) > 0) n=0', '')
    .replace('while ((getline s < path) > 0)', 'while (0)')
    .replaceAll('while ((cmd | getline s) > 0) {', 'for (once=0; once<1; once++) { s=cmd;')
    .replace(/LC_ALL=C.UTF-8 COLUMNS=1536 ps [^"]+/, '42 alice 123 3.2 demo file  name')
    .replace('ps -o pid,user,args', '42 alice demo')
    .replace(/LC_ALL=C.UTF-8 ls [^"]+/, 'lrwxrwxrwx /proc/42/exe -> /opt/app path')
  assert.doesNotMatch(program, /getline|\b(?:ps |ls )/)
  function run(source) {
    const result = spawnSync('awk', ['-v', 'self=100', '-v', 'uptime=120', '-v', 'hz=100', source],
      { input: '/proc/42\n/proc/100\n', encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trimEnd().replaceAll('\r', '')
  }
  assert.equal(run(program), [meta(120), row({ command: 'demo file  name', exe: '/opt/app path' })].join('\n'))
  const masked = run(program.replace('demo file', 'demo --token=canary'))
  assert.doesNotMatch(masked, /canary/)
  assert.match(masked, /\[REDACTED\]/)
})
