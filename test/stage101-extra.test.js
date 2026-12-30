import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EXTRA_MARKERS, extraSampleLines, parseExtras } from '../src/host/monitor-extra.js'

const sample = (overrides = {}) => ({
  fs: ['100000 60000 35000 64%'],
  disk: ['8:0:sda 100 200', '259:0:nvme0n1 300 400', 'ok 2'],
  top: ['42 4096 worker process', '7 8192 database', 'ok 2'],
  ...overrides,
})
const unknownDisk = { totalBytes: null, usedBytes: null, availableBytes: null, percent: null, readBps: null, writeBps: null }

test('10.1 root capacity preserves df reserved-block percentage and first rates are unknown', () => {
  const result = parseExtras(sample(), null, 1000)
  assert.deepEqual(result.disk, { totalBytes: 102400000, usedBytes: 61440000, availableBytes: 35840000, percent: 64, readBps: null, writeBps: null })
  assert.deepEqual(result.topMemory, [{ pid: 7, name: 'database', rssBytes: 8388608 }, { pid: 42, name: 'worker process', rssBytes: 4194304 }])
  assert.doesNotThrow(() => JSON.stringify(result.baseline))
  assert.equal(parseExtras(sample({ fs: ['100 100 -1 101%'] }), null, 1000).disk.availableBytes, 0)
  assert.equal(parseExtras(sample({ fs: ['100 100 -1 101%'] }), null, 1000).disk.percent, 101)
})

test('10.1 sums 512-byte sector deltas, accepts zero, and tolerates enumeration order changes', () => {
  const previous = parseExtras(sample(), null, 1000).baseline
  const next = parseExtras(sample({ disk: ['259:0:nvme0n1 310 420', '8:0:sda 110 220', 'ok 2'] }), previous, 3000)
  assert.equal(next.disk.readBps, 5120)
  assert.equal(next.disk.writeBps, 10240)
  const steady = parseExtras(sample(), previous, 3000)
  assert.equal(steady.disk.readBps, 0)
  assert.equal(steady.disk.writeBps, 0)
})

test('10.1 counters above JS safe integer retain precise deltas', () => {
  const previous = parseExtras(sample({ disk: ['8:0:sda 9007199254740993 9007199254740995', 'ok 1'] }), null, 1000).baseline
  const result = parseExtras(sample({ disk: ['8:0:sda 9007199254740994 9007199254740997', 'ok 1'] }), previous, 3000)
  assert.equal(result.disk.readBps, 256)
  assert.equal(result.disk.writeBps, 512)
})

test('10.1 topology changes, counter rollback and invalid time reset both rates', () => {
  const previous = parseExtras(sample(), null, 1000).baseline
  for (const disk of [
    ['8:0:sda 110 220', 'ok 1'],
    ['8:0:sda 99 220', '259:0:nvme0n1 310 420', 'ok 2'],
    ['8:0:sda 110 220', '259:0:nvme1n1 310 420', 'ok 2'],
  ]) {
    const result = parseExtras(sample({ disk }), previous, 3000)
    assert.equal(result.disk.readBps, null)
    assert.equal(result.disk.writeBps, null)
  }
  for (const at of [1000, 999, NaN, Infinity]) assert.equal(parseExtras(sample(), previous, at).disk.readBps, null)
  assert.equal(parseExtras(sample(), null, NaN).baseline, null)
})

test('10.1 missing, malformed, partial, duplicate or excessive device records stay unknown', () => {
  assert.deepEqual(parseExtras({}, null, 0), { disk: unknownDisk, topMemory: null, baseline: null })
  for (const disk of [[], ['ok 0'], ['8:0:sda 1 2'], ['8:0:sda 1 2', 'ok 2'], ['8:0:sda -1 2', 'ok 1'],
    ['8:0:sda 1 2', '8:0:sdb 3 4', 'ok 2'], ['7:0:loop0 1 2', 'ok 1'], ['1:0:ram0 1 2', 'ok 1'],
    ['252:0:zram0 1 2', 'ok 1'], ['259:0:nvme0c0n1 1 2', 'ok 1'], ['8:0:sda 18446744073709551616 2', 'ok 1'],
    ...[257].map(n => Array.from({ length: n }, (_, i) => `8:${i}:s${i} 1 2`).concat(`ok ${n}`)),
  ]) {
    const result = parseExtras(sample({ disk }), null, 1000)
    assert.equal(result.baseline, null, JSON.stringify(disk).slice(0, 100))
    assert.equal(result.disk.readBps, null)
    assert.notEqual(result.topMemory, null)
    assert.equal(result.disk.percent, 64)
  }
  for (const fs of [[], ['0 0 0 0%'], ['1 NaN 0 1%'], ['9007199254740991 0 0 0%'], ['1 0 1 0%', 'garbage']]) {
    assert.equal(parseExtras(sample({ fs }), null, 1000).disk.totalBytes, null)
  }
})

test('10.1 only accepts complete top-five records, bounds names and removes controls', () => {
  const result = parseExtras(sample({ top: ['8 0 zero', '7 0 a\u001bb\u202ec', 'ok 2'] }), null, 1)
  assert.deepEqual(result.topMemory, [{ pid: 7, name: 'abc', rssBytes: 0 }, { pid: 8, name: 'zero', rssBytes: 0 }])
  for (const top of [[], ['ok 0'], ['1 1 init'], ['1 1 init', 'ok 2'], ['1 1 init', '1 2 duplicate', 'ok 2'],
    ['0 1 bad', 'ok 1'], ['1 9007199254740991 bad', 'ok 1'], ['1 1 ' + 'a'.repeat(300), 'ok 1'],
    ['1 1 one', '2 2 two', '3 3 three', '4 4 four', '5 5 five', '6 6 six', 'ok 6'],
  ]) assert.equal(parseExtras(sample({ top }), null, 1).topMemory, null)
})

const shellProbe = spawnSync('sh', ['-c', 'command -v awk'], { encoding: 'utf8' })
const hasShell = shellProbe.status === 0
function splitSections(text) {
  const result = {}, markers = new Map(Object.entries(EXTRA_MARKERS).map(([key, value]) => [value, key]))
  let key = null
  for (const line of text.split(/\r?\n/)) {
    if (markers.has(line)) { key = markers.get(line); result[key] = [] }
    else if (key) result[key].push(line)
  }
  return result
}
function shellPath(file) { return file.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`) }
function quote(value) { return "'" + value.replace(/'/g, "'\"'\"'") + "'" }
function runFixture({ psFailure = false, missing = false, brokenStat = false, zeroRss = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'shelldock-monitor-extra-'))
  try {
    const block = path.join(root, 'block fixture'); mkdirSync(block)
    for (const name of ['sda', 'nvme0n1', 'loop0', 'ram0', 'zram0', 'dm-0', 'sda1', 'nvme0c0n1']) {
      const dir = path.join(block, name); mkdirSync(path.join(dir, 'slaves'), { recursive: true })
      writeFileSync(path.join(dir, 'stat'), '1 2 100 4 5 6 200 8 9 10 11\n')
      writeFileSync(path.join(dir, 'dev'), `${name === 'sda' ? '8:0' : '259:0'}\n`)
    }
    writeFileSync(path.join(block, 'sda1', 'partition'), '1\n')
    mkdirSync(path.join(block, 'dm-0', 'slaves', 'sda'))
    if (brokenStat) writeFileSync(path.join(block, 'sda', 'stat'), '')
    const script = extraSampleLines().join('\n').replaceAll('/sys/block', quote(shellPath(block)))
    const prefix = missing ? ['df() { return 127; }', 'ps() { return 127; }'] : [
      "df() { printf '%s\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' 'long source name 100000 60000 35000 64% /'; }",
      "ps() { printf '%s\n' '11 100 alpha' '22 500 beta' '33 300 gamma' '44 200 delta' '55 600 epsilon' '66 400 zeta' '77 0 zero'; " + (psFailure ? 'return 1; ' : '') + '}',
    ]
    if (zeroRss) prefix.push("ps() { printf '%s\n' '9 0 ninth' '2 0 second' '7 0 seventh'; }")
    const run = spawnSync('sh', ['-s'], { input: prefix.concat(script).join('\n'), encoding: 'utf8', timeout: 5000, maxBuffer: 65536 })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stderr, '')
    assert.ok(run.stdout.length < 2048)
    return splitSections(run.stdout)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('10.1 POSIX sample filters partitions and stacked devices and sends only five RSS rows', { skip: !hasShell }, () => {
  const sections = runFixture()
  const result = parseExtras(sections, null, 1000)
  assert.equal(result.disk.totalBytes, 102400000)
  assert.deepEqual(Object.keys(result.baseline.devices).sort(), ['259:0:nvme0n1', '8:0:sda'])
  assert.deepEqual(result.topMemory.map(p => p.pid), [55, 22, 66, 33, 44])
  assert.equal(sections.top.filter(line => /^\d/.test(line)).length, 5)
  assert.equal(Object.values(EXTRA_MARKERS).length, new Set(Object.values(EXTRA_MARKERS)).size)
  assert.doesNotMatch(extraSampleLines().join('\n'), /sudo|cmdline|args=|command=|sleep/)
})

test('10.1 missing commands and a failing ps degrade individual sections', { skip: !hasShell }, () => {
  assert.equal(parseExtras(runFixture({ psFailure: true }), null, 1).topMemory, null)
  const result = parseExtras(runFixture({ missing: true }), null, 1)
  assert.equal(result.disk.totalBytes, null)
  assert.equal(result.topMemory, null)
  assert.ok(result.baseline)
})

test('10.1 unreadable device data invalidates the entire I/O sample without losing other sections', { skip: !hasShell }, () => {
  const result = parseExtras(runFixture({ brokenStat: true }), null, 1)
  assert.equal(result.baseline, null)
  assert.equal(result.disk.readBps, null)
  assert.equal(result.disk.totalBytes, 102400000)
  assert.equal(result.topMemory.length, 5)
})

test('10.1 shell top-five retains zero RSS processes and resolves ties by PID', { skip: !hasShell }, () => {
  const result = parseExtras(runFixture({ zeroRss: true }), null, 1)
  assert.deepEqual(result.topMemory.map(p => p.pid), [2, 7, 9])
  assert.ok(result.topMemory.every(p => p.rssBytes === 0))
})
