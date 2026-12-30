import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EXTRA_MARKERS, extraSampleLines, parseExtras } from '../src/host/monitor-extra.js'
import { createMonitorService, MONITOR_MARKERS as M } from '../src/host/monitor.js'

test('10.6: one monitor exec carries exact boot ticks without interpreting legacy numeric names', async t => {
  const client = {}
  let calls = 0
  const monitor = createMonitorService({
    connections: { getSessionClient: () => client },
    execFactory() {
      calls++
      return [M.os, 'Linux', M.top, '1 2 10@33 legacy', '3 4@0 init', '2 4@18446744073709551615 db (a) b', 'ok 3', M.end].join('\n')
    },
  })
  t.after(() => monitor.dispose())
  const sample = await monitor.sample('test')
  assert.equal(calls, 1)
  assert.deepEqual(sample.topMemory, [
    { pid: 2, rssBytes: 4096, name: 'db (a) b', startTime: '18446744073709551615' },
    { pid: 3, rssBytes: 4096, name: 'init', startTime: '0' },
    { pid: 1, rssBytes: 2048, name: '10@33 legacy' },
  ])
})

test('10.6: malformed ticks are omitted, not exposed as part of the process name', () => {
  for (const tick of ['', '00', '-1', '+12', '1.2', '1e8', '18446744073709551616', '123456789012345678901', 'PRIVATE', '1@2']) {
    const { topMemory } = parseExtras({ top: [`7 30@${tick} worker`, 'ok 1'] })
    assert.deepEqual(topMemory, [{ pid: 7, rssBytes: 30720, name: 'worker' }])
  }
  for (const pid of ['007', '4194305']) {
    const { topMemory } = parseExtras({ top: [`${pid} 30@12 worker`, 'ok 1'] })
    assert.equal(Object.hasOwn(topMemory[0], 'startTime'), false)
  }
  for (const top of [['7 42@1 worker'], ['7 42@1 worker', '7 32@2 another', 'ok 2']]) {
    assert.equal(parseExtras({ top }).topMemory, null)
  }
})

const hasShell = spawnSync('sh', ['-c', 'command -v awk']).status === 0
function stat(pid, name, tick) {
  return `${pid} (${name}) S ${Array(18).fill('1').join(' ')} ${tick} 4096 12\n`
}

test('10.6: stat brackets RSS, rejects PID reuse and malformed comm, and emits only public fields', { skip: !hasShell }, t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'shelldock-identity-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  function fixture(pid, first, last = first) {
    const dir = path.join(cwd, String(pid))
    mkdirSync(dir)
    writeFileSync(path.join(dir, 'stat1'), first)
    writeFileSync(path.join(dir, 'stat2'), last)
    writeFileSync(path.join(dir, 'status'), 'Name:\tPRIVATE\nVmRSS:\t131072 kB\n')
  }
  fixture(1, stat(1, 'a ) (x) b', '9007199254740993'))
  fixture(2, stat(2, 'same', '9007199254740992'), stat(2, 'same', '9007199254740993'))
  fixture(3, stat(33, 'wrong', '30'))
  fixture(4, stat(4, 'PRIVATE', '40'))
  fixture(5, stat(5, 'truncated', '50') + 'PRIVATE\n')
  const lines = extraSampleLines()
  const script = lines.slice(lines.findIndex(s => s.includes(EXTRA_MARKERS.top))).join('\n')
  assert.doesNotMatch(script, /cmdline|environ|args=|command=|sudo/)
  // Replay two versions of each stat file without racing a real process.
  const replay = script.replaceAll('/proc/', './').replace('pid "/stat"', 'pid "/stat" (++reads[pid])')
  const input = [
    "ps() { printf '%s\\n' '1 128m a ) (x) b' '2 20 same' '3 30 wrong' '4 40 other' '5 50 truncated' '6 1 PRIVATE'; }",
    replay,
  ].join('\n')
  const run = spawnSync('sh', ['-s'], { cwd, input, encoding: 'utf8', timeout: 5000 })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stderr, '')
  assert.doesNotMatch(run.stdout, /PRIVATE|VmRSS|9007199254740992/)
  const top = run.stdout.trim().split(/\r?\n/).slice(1)
  assert.deepEqual(parseExtras({ top }).topMemory, [
    { pid: 1, name: 'a ) (x) b', rssBytes: 134217728, startTime: '9007199254740993' },
    { pid: 5, name: 'truncated', rssBytes: 51200 },
    { pid: 4, name: 'other', rssBytes: 40960 },
    { pid: 3, name: 'wrong', rssBytes: 30720 },
    { pid: 2, name: 'same', rssBytes: 20480 },
  ])
})
