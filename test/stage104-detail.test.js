import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { readProcessDetail, redactCommand } from '../src/host/process-detail.js'

const identity = { pid: 42, startTime: '12345678901234567890' }
function frame(extra = [], overrides = {}) {
  const fields = { pid: '42', startTime: identity.startTime, user: 'alice', name: 'demo worker', command: 'node worker.js --name two  spaces', exe: '/usr/bin/node', cwd: '/home/alice/my project', environment: 'available', endStartTime: identity.startTime, ...overrides }
  return ['SDPD1', ...Object.entries(fields).filter(([,v]) => v !== null).flat(), ...extra.flat(), 'END', ''].join('\0')
}
function mock(output, { code = 0, fail = false, hang = false } = {}) {
  const channel = new EventEmitter(); channel.stderr = new EventEmitter(); channel.closed = 0
  channel.close = () => { channel.closed++ }
  const client = { command: null, calls: 0, exec(command, callback) {
    this.command = command; this.calls++
    if (fail) { callback(new Error('synthetic confidential remote error')); return }
    callback(null, channel)
    if (!hang) queueMicrotask(() => { channel.stderr.emit('data', 'synthetic confidential stderr'); channel.emit('data', Buffer.from(output)); channel.emit('close', code) })
  } }
  return { client, channel }
}
const rejected = (promise, code) => assert.rejects(promise, e => e.code === code && !/confidential/.test(e.message))

test('10.4 detail: NUL frames preserve spaces and isolate all process identity fields', async () => {
  const { client, channel } = mock(frame([['env', 'LANG=en_US.UTF-8'], ['env', 'PATH=/usr/bin:/bin'], ['environmentFiltered', '1']]))
  const value = await readProcessDetail(client, identity)
  assert.equal(value.pid, 42); assert.equal(value.startTime, identity.startTime)
  assert.equal(value.command, 'node worker.js --name two  spaces')
  assert.equal(value.cwd, '/home/alice/my project')
  assert.deepEqual(value.environment, [{ name: 'LANG', value: 'en_US.UTF-8' }, { name: 'PATH', value: '/usr/bin:/bin' }])
  assert.equal(value.environmentFiltered, true); assert.equal(value.truncated, false)
  assert.equal(client.calls, 1); assert.equal(channel.closed, 1)
  assert.match(client.command, /set -f/); assert.match(client.command, /shift 19/)
  assert.match(client.command, /-N65537/); assert.doesNotMatch(client.command, /\b(?:eval|sudo|kill|mktemp)\b/)
})

test('10.4 detail: permissions downgrade per field without inventing values', async () => {
  const { client } = mock(frame([['restricted', 'command'], ['restricted', 'exe'], ['restricted', 'environment']], { command: null, exe: null, environment: null }))
  const value = await readProcessDetail(client, identity)
  assert.equal(value.command, null); assert.equal(value.exe, null); assert.equal(value.environment, null)
  assert.equal(value.cwd, '/home/alice/my project')
  assert.deepEqual(value.restricted, ['command', 'exe', 'environment'])
})

test('10.4 detail: environment allowlist is repeated at the host boundary', async () => {
  const { client } = mock(frame([['env', 'AWS_SECRET_ACCESS_KEY=synthetic-value'], ['env', 'LANG=C'], ['env', 'LANG=duplicate'], ['env', 'PATH=https://user:synthetic@host'], ['env', 'TERM=xterm\nforged'], ['env', 'TZ=Asia/Shanghai']]))
  const value = await readProcessDetail(client, identity)
  assert.deepEqual(value.environment, [{ name: 'LANG', value: 'C' }, { name: 'TZ', value: 'Asia/Shanghai' }])
  assert.equal(value.environmentFiltered, true)
  assert.doesNotMatch(JSON.stringify(value), /synthetic|duplicate|forged/)
})

test('10.4 detail: common credential forms and control sequences are never returned', () => {
  for (const command of ['app --password=synthetic', 'app --token synthetic', 'curl -H Authorization:Bearer-synthetic', 'MYSQL_PWD=synthetic app', 'curl https://user:synthetic@host/', 'mysql -psynthetic', 'app --api-key synthetic', 'sshpass -p synthetic ssh host']) assert.equal(redactCommand(command), '[REDACTED]')
  assert.equal(redactCommand(null), null)
  assert.equal(redactCommand('node worker.js --label two  spaces'), 'node worker.js --label two  spaces')
  assert.equal(redactCommand('node \u001b[31mworker.js\u001b[0m'), 'node worker.js')
  for (const command of ['redis-cli -a demo', 'app --auth demo', 'app --cookie demo', 'app ghp_abcdefghijklmnopqrst', 'app sk-abcdefghijklmnopqrst', 'app eyJabcdefgh.eyJabcdefgh.abcdefgh', 'app --pass\u001b[31mword demo']) assert.equal(redactCommand(command), '[REDACTED]')
})

test('10.4 detail: invalid identities are rejected before opening a channel', async () => {
  const { client } = mock(frame())
  for (const input of [{ pid: 0, startTime: '1' }, { pid: 1.5, startTime: '1' }, { pid: '42', startTime: '1' }, { pid: 42, startTime: '1;echo x' }, { pid: 42, startTime: '01' }, { pid: 42, startTime: null }, { pid: Number.MAX_SAFE_INTEGER + 1, startTime: '1' }]) await rejected(readProcessDetail(client, input), 'PROCESS_INVALID_OUTPUT')
  assert.equal(client.calls, 0)
  await rejected(readProcessDetail(client, null), 'PROCESS_INVALID_OUTPUT')
})

test('10.4 detail: exit and PID reuse before or after reading are explicit', async () => {
  for (const output of [frame([], { startTime: '1' }), frame([], { endStartTime: '1' }), ['SDPD1', 'error', 'PROCESS_GONE', 'END', ''].join('\0')]) {
    await rejected(readProcessDetail(mock(output).client, identity), 'PROCESS_GONE')
  }
  for (const code of ['PROCESS_DENIED', 'PROCESS_UNSUPPORTED']) await rejected(readProcessDetail(mock(['SDPD1', 'error', code, 'END', ''].join('\0')).client, identity), code)
})

test('10.4 detail: malformed, forged and clipped frames fail closed', async () => {
  for (const output of [frame().slice(0, -1), frame([['pid', '42']]), frame([], { endStartTime: null }), frame([['unexpected', 'x']]), frame([['restricted', 'unknown']]), 'x'.repeat(140000), frame([], { pid: '43' })]) await rejected(readProcessDetail(mock(output).client, identity), 'PROCESS_INVALID_OUTPUT')
})

test('10.4 detail: upstream failures are sanitized and unsupported exec is distinct', async () => {
  await rejected(readProcessDetail(mock('', { fail: true }).client, identity), 'PROCESS_DENIED')
  await rejected(readProcessDetail(mock('', { code: 126 }).client, identity), 'PROCESS_DENIED')
  await rejected(readProcessDetail({}, identity), 'PROCESS_UNSUPPORTED')
})

test('10.4 detail: deadline and cancellation close only the owned channel', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timed = mock('', { hang: true }); const result = readProcessDetail(timed.client, identity)
  t.mock.timers.tick(10000); await rejected(result, 'MONITOR_TIMEOUT'); assert.equal(timed.channel.closed, 1)
  const stopped = mock('', { hang: true }); const controller = new AbortController()
  const pending = readProcessDetail(stopped.client, identity, controller.signal)
  const reason = new Error('cancelled'); controller.abort(reason)
  await assert.rejects(pending, e => e === reason); assert.equal(stopped.channel.closed, 1)
  assert.equal(stopped.channel.listenerCount('data'), 0)
})

test('10.4 detail: bounded truncation and restricted environment remain explicit', async () => {
  const value = await readProcessDetail(mock(frame([['truncated', '1'], ['environmentFiltered', '1']])).client, identity)
  assert.equal(value.truncated, true); assert.equal(value.environmentFiltered, true)
})

test('10.4 detail: remote decoder filters synthetic NUL data before transport', async t => {
  const { client } = mock(frame()); await readProcessDetail(client, identity)
  const sh = spawnSync('sh', ['-n'], { input: client.command, encoding: 'utf8' })
  if (sh.error?.code === 'ENOENT') { t.skip('POSIX tools are not available'); return }
  assert.equal(sh.status, 0, sh.stderr)
  const decoder = client.command.match(/awk -v mode="\$mode" '([\s\S]*?)'\n/)[1]
  function decode(mode, text) {
    const input = [...Buffer.from(text)].join(' ')
    const result = spawnSync('awk', ['-v', `mode=${mode}`, decoder], { input, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
    assert.equal(result.status, 0, result.stderr); return result.stdout
  }
  const env = decode('environment', 'LANG=C\0AWS_SECRET_ACCESS_KEY=synthetic-value\0PATH=/usr/bin:/bin\0TERM=xterm\nTOKEN=synthetic\0')
  assert.doesNotMatch(env, /AWS_SECRET|synthetic|TOKEN/)
  assert.ok(env.includes('env\0LANG=C\0')); assert.ok(env.includes(['environmentFiltered', '1', ''].join('\0')))
  assert.equal(decode('command', 'node\0worker.js\0two  spaces\0'), 'command\0node worker.js two  spaces\0')
  assert.equal(decode('command', 'app\0--password\0synthetic-value\0'), 'command\0[REDACTED]\0')
  assert.equal(decode('command', 'node\0中文 空格\0'), 'command\0node 中文 空格\0')
  for (const value of ['redis-cli -a demo', 'app --auth demo', 'app --cookie demo', 'app ghp_abcdefghijklmnopqrst', 'app sk-abcdefghijklmnopqrst', 'app eyJabcdefgh.eyJabcdefgh.abcdefgh']) assert.equal(decode('command', value + '\0'), 'command\0[REDACTED]\0')
  const clipped = decode('command', 'x'.repeat(65537))
  assert.ok(clipped.includes('restricted\0command\0')); assert.ok(clipped.includes(['truncated', '1', ''].join('\0')))
  const partial = decode('environment', 'LANG=C\0PATH=unfinished')
  assert.ok(partial.includes('env\0LANG=C\0')); assert.ok(!partial.includes('unfinished'))
  assert.ok(partial.includes(['truncated', '1', ''].join('\0')))
  const unknown = ['SDPD1', 'error', 'constructor', 'END', ''].join('\0')
  await rejected(readProcessDetail(mock(unknown).client, identity), 'PROCESS_INVALID_OUTPUT')
})
