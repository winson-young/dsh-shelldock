// Reproduce the report: node --max-old-space-size=128 scripts/bench-stage096.mjs --write
// Quick non-writing check: node scripts/bench-stage096.mjs --smoke
// No arguments: full run to stderr (progress) + stdout (JSON), no project writes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setImmediate } from 'node:timers/promises'
import { getHeapStatistics } from 'node:v8'
import { createTransferService, TRANSFER_CONCURRENCY_DEFAULT } from '../src/host/transfers.js'
import { TRANSFER_CHUNK_BYTES } from '../src/host/transfer-window.js'
import { withLoopback } from './stage096-sftp.mjs'

const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && ['--smoke', '--write'].includes(args[0])), 'Use --smoke OR --write')
const smoke = args.includes('--smoke')
const MiB = 1024 ** 2
const small = { count: smoke ? 12 : 2000, size: 1024 }
const large = { count: 1, size: (smoke ? 1 : 32) * MiB }
const weak = { oneWayMs: 5, bytesPerSecond: 8 * MiB }
const slow = { ...weak, oneWayMs: 40 }
const round = n => Number(n.toFixed(3))
const sha256 = data => createHash('sha256').update(data).digest('hex')
const results = []

// Use a real stream for the large upload and the download digest. Only the
// in-memory remote fixture holds a full large file, never the client producer.
async function dataset({ count, size }, root) {
  if (count === 1) {
    const source = join(root, 'source.bin')
    const digest = createHash('sha256')
    function *blocks() {
      for (let offset = 0; offset < size; offset += TRANSFER_CHUNK_BYTES) {
        const data = createHash('shake256', { outputLength: Math.min(TRANSFER_CHUNK_BYTES, size - offset) }).update(String(offset)).digest()
        digest.update(data)
        yield data
      }
    }
    await writeFile(source, blocks())
    return [{ name: 'large.bin', size, source, hash: digest.digest('hex') }]
  }
  return Array.from({ length: count }, (_, index) => {
    const name = `file-${index}.bin`
    const data = createHash('shake256', { outputLength: size }).update(name).digest()
    return { name, size, data, hash: sha256(data) }
  })
}

async function measure(tempDir, endpoint, inputs, link, concurrency, direction, mode = 'auto') {
  const { files, counters, client, cipher } = endpoint
  const upload = direction === 'upload'
  const bytesPerFile = inputs[0].size
  const bytes = inputs.length * bytesPerFile
  const service = createTransferService({ tempDir, connections: { getSessionClient: () => client } })
  const running = new Set()
  const finished = new Map()
  const completed = Promise.withResolvers()
  // A channel can fail while the producer is yielding mid-admission.
  let admissionError
  completed.promise.catch(error => { admissionError = error })
  let peakTasks = 0
  let peakReportedWindow = 0
  service.setConcurrency(concurrency)
  service.setPerformance({ 'transfer.mode': mode })
  service.subscribe(task => {
    if (task.state === 'failed' || task.state === 'cancelled') {
      completed.reject(new Error(JSON.stringify(task.error || task.state)))
    } else if (task.state === 'running') {
      running.add(task.id)
      peakTasks = Math.max(peakTasks, running.size)
      peakReportedWindow = Math.max(peakReportedWindow, task.requestWindow || 0)
    } else if (task.state === 'done') {
      running.delete(task.id)
      finished.set(task.name, task)
      if (finished.size === inputs.length) completed.resolve()
    }
  })
  const timeout = setTimeout(() => completed.reject(new Error('Transfer phase timed out')), 180_000)
  const delay = monitorEventLoopDelay({ resolution: 5 })
  const rssStart = process.memoryUsage.rss()
  let rssPeak = rssStart
  const sample = () => { rssPeak = Math.max(rssPeak, process.memoryUsage.rss()) }
  const monitor = setInterval(sample, 25)
  const key = upload ? 'writeBytes' : 'readBytes'
  const before = counters[key]
  counters.peakInFlight = 0
  try {
    delay.enable()
    await setImmediate()
    const start = performance.now()
    const sessionId = 'stage096'
    for (const [index, { name, data, source }] of inputs.entries()) {
      if (admissionError) throw admissionError
      if (upload && source) {
        const manifest = [{ path: name, kind: 'file', size: bytesPerFile }]
        const stage = service.createUploadStage({ sessionId, remoteDir: '/bench', manifest })
        await service.writeStageFile(stage.id, name, createReadStream(source))
        service.commitUploadStage(stage.id)
      } else if (upload) service.enqueueUpload({ sessionId, name, remoteDir: '/bench', data })
      else service.enqueueDownload({ sessionId, remotePath: '/bench/' + name, destinationDir: tempDir, policy: 'skip' })
      // Yield between admission batches rather than blocking the SSH server on staging.
      if ((index + 1) % 32 === 0) await setImmediate()
    }
    await completed.promise
    const elapsed = performance.now() - start
    delay.disable()
    clearInterval(monitor)
    sample()
    const listStart = performance.now()
    const completedRows = service.list()
    const listMs = performance.now() - listStart
    assert.equal(completedRows.length, inputs.length)
    assert(completedRows.every(task => task.state === 'done' && task.id === finished.get(task.name)?.id))
    assert.equal(counters.inFlight, 0)
    assert.equal(counters[key] - before, bytes)
    assert.equal(files.size, inputs.length)
    assert.equal(peakTasks, Math.min(concurrency, inputs.length))
    if (mode === 'compatible') assert.equal(counters.peakInFlight, 1)
    if (mode === 'conservative') assert(counters.peakInFlight > 0 && counters.peakInFlight <= 4)
    const digest = createHash('sha256')
    for (const { name, size, hash, source } of inputs) {
      const task = finished.get(name)
      assert.equal(task.transferred, size)
      assert.equal(task.skippedCount + task.failedCount, 0)
      const actual = createHash('sha256')
      const local = join(tempDir, name)
      const blocks = upload ? [files.get('/bench/' + name)] : source ? createReadStream(local) : [await readFile(local)]
      for await (const block of blocks) { actual.update(block); digest.update(block) }
      assert.equal(actual.digest('hex'), hash, name)
    }
    const row = {
      link: link ? 'shaped' : 'direct', oneWayMs: link?.oneWayMs ?? 0, cipher, direction, concurrency, mode, files: inputs.length, bytesPerFile,
      verifiedBytes: bytes, sftpPayloadBytes: counters[key] - before, sha256: digest.digest('hex'),
      elapsedMs: round(elapsed), MiBps: round(bytes / MiB * 1000 / elapsed), filesPerSecond: round(inputs.length * 1000 / elapsed),
      peakTasks, peakReportedWindow, peakDataCalls: counters.peakInFlight,
      completedListMs: round(listMs),
      eventLoopP99Ms: delay.count ? round(delay.percentile(99) / 1e6) : null, eventLoopMaxMs: round(delay.max / 1e6),
      rssStartMiB: round(rssStart / MiB), rssPeakMiB: round(rssPeak / MiB),
    }
    results.push(row)
    console.error(`${row.link} ${row.oneWayMs}ms ${direction} c${concurrency} ${mode} ${row.files} files: ${row.elapsedMs} ms, ${row.MiBps} MiB/s, ${row.peakDataCalls} in flight`)
  } finally {
    clearTimeout(timeout)
    clearInterval(monitor)
    delay.disable()
    await service.dispose()
  }
}

async function pair(spec, concurrency, link = null) {
  const root = await mkdtemp(join(tmpdir(), 'sd096-'))
  try {
    const inputs = await dataset(spec, root)
    await withLoopback(spec.size, link, async endpoint => {
      await measure(root, endpoint, inputs, link, concurrency, 'upload')
      const modes = link === weak ? ['auto', 'conservative', 'compatible'] : ['auto']
      for (const mode of modes) {
        await measure(join(root, mode), endpoint, inputs, link, concurrency, 'download', mode)
      }
    })
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
}

const startedAt = new Date().toISOString()
const sourceSha256 = {}
for (const name of ['transfers.js', 'transfer-kernel.js', 'transfer-window.js', 'transfer-bandwidth.js']) {
  sourceSha256[name] = sha256(await readFile(new URL('../src/host/' + name, import.meta.url)))
}
await pair(small, 1)
await pair(small, TRANSFER_CONCURRENCY_DEFAULT)
await pair(large, TRANSFER_CONCURRENCY_DEFAULT)
await pair(large, TRANSFER_CONCURRENCY_DEFAULT, weak)
await pair(large, TRANSFER_CONCURRENCY_DEFAULT, slow)
const report = {
  startedAt, finishedAt: new Date().toISOString(), smoke, node: process.version, platform: process.platform, arch: process.arch,
  ssh2: createRequire(import.meta.url)('ssh2/package.json').version, sourceSha256,
  v8HeapLimitMiB: round(getHeapStatistics().heap_size_limit / MiB),
  oldSpaceFlag: process.execArgv.find(arg => arg.startsWith('--max-old-space-size=')) ?? null,
  defaultConcurrency: TRANSFER_CONCURRENCY_DEFAULT, chunkBytes: TRANSFER_CHUNK_BYTES,
  transport: 'ssh2 encrypted SFTP over 127.0.0.1, disk-backed local transfers and in-memory remote in one process. Not a WAN test.',
  shaped: { oneWayMs: [weak.oneWayMs, slow.oneWayMs], bytesPerSecond: weak.bytesPerSecond, model: 'FIFO TCP proxy per direction on encrypted bytes; target latency and rate, no loss or jitter injection.' },
  timing: 'One trial per row. First upload staging or download enqueue through last done, including local upload staging or download publication. Excludes SSH setup, generation, SHA-256 and cleanup. One task per file; yield every 32 tasks.',
  validation: 'Compare every output SHA-256 to its generated input. Row digest hashes concatenated outputs in ascending numeric order. SFTP payload is counted at server, excluding protocol overhead.',
  instrumentation: 'completedListMs is one final service.list() snapshot outside timed transfer, without JSON or rendering. peakDataCalls counts outstanding client read/write callbacks before ssh2 fragmentation. Window sampled on running events. Process-wide RSS sampled every 25 ms and at phase boundaries. Event loop histogram resolution 5 ms. V8 heap limit is not an RSS cap.',
  results,
}
const json = JSON.stringify(report, null, 2) + '\n'
if (args.includes('--write')) await writeFile(new URL('../docs/evidence/stage096-transfer.json', import.meta.url), json)
else process.stdout.write(json)
