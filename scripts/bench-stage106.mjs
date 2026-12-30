import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import { createApiHandler } from '../src/host/api.js'
import { createMonitorService } from '../src/host/monitor.js'
import { createFixture, until } from './stage106-fixture.mjs'

// Run: node scripts/bench-stage106.mjs [--samples=120] [--interval-ms=40]
// stdout is exactly one redacted JSON document, including on failure.
const config = { samples: 120, intervalMs: 40, sessions: 10, ptys: 13, outputPtys: 4, outputIntervalMs: 20, outputBytesPerTick: 1089 }
const report = { schemaVersion: 1, stage: '10.6', status: 'running', startedAt: new Date().toISOString(), config,
  scope: { transport: 'real ssh2 encrypted IPv4 loopback, ephemeral in-memory host key and password',
    api: 'production createApiHandler with in-memory request/response objects; no HTTP transport',
    remote: 'synthetic Linux frames; production command builders, exec transport, parsers, aggregation and cancellation',
    ptys: '13 real SSH shell channels with accepted PTY requests; synthetic server output, no remote OS PTY',
    samplingCadence: 'ten sessions concurrently per route; monitor, processes, network batches in order, then 20ms gap; accelerated stress load, not UI polling cadence',
    fixtureResponseDelayMs: { monitor: 80, processes: 8, network: 8 },
    localResources: 'one Node process includes both SSH client and fixture server; no forced GC',
    phaseOrder: ['idle', 'sampling'], phaseControl: 'same 10 connections, 13 PTYs, first session has four continuously emitting PTYs in both phases',
    idleMeaning: 'sampling disabled; terminal output remains enabled',
    latency: { write: 'synchronous ssh2 PTY write call duration; excludes browser and remote round trip', echo: 'PTY write to matching loopback echo received', eventLoop: 'setImmediate scheduling latency during each probe', api: 'mock HTTP dispatch through production API until parsed JSON response' },
    percentile: 'nearest rank: sorted sample at ceil(p*N), 1-based; failures and timeouts counted separately',
    notMeasured: ['real Linux command execution cost', 'browser input/render/search/switch latency', 'real desktop', 'external RTT', '8-hour stability', 'OS handle count', 'real user configuration'] },
  phases: [], lifecycle: {}, warnings: 0 }
const round = value => Math.round(value * 1000) / 1000
const requireCheck = (condition, label) => { if (!condition) throw Object.assign(new Error(label), { code: 'BENCH_ASSERTION', check: label }) }
function summary(values, failures = 0, timeouts = 0) {
  const sorted = [...values].sort((a, b) => a - b), at = p => sorted.length ? round(sorted[Math.ceil(sorted.length * p) - 1]) : null
  return { attempted: values.length + failures, samples: values.length, failures, timeouts, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) }
}
function resources(fixture, start) {
  const memory = process.memoryUsage()
  return { elapsedMs: round(performance.now() - start), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, externalBytes: memory.external, arrayBuffersBytes: memory.arrayBuffers,
    activeChannels: fixture.stats.activeChannels, activeExec: fixture.stats.activeExec, activeConnections: fixture.stats.activeConnections }
}
function difference(after, before) {
  return Object.fromEntries(['openedChannels', 'closedChannels', 'execCommandBytes', 'execOutputBytes', 'shellReceivedBytes', 'shellOutputBytes', 'encryptedClientRxBytes', 'encryptedClientTxBytes', 'clientPtyRxBytes', 'outputBackpressureTicks'].map(key => [key, after[key] - before[key]]))
}
let fixture, handler, monitor, deadline, stopSampling = false
let activeSampling = Promise.resolve()
const started = performance.now()
try {
  for (const arg of process.argv.slice(2)) {
    const match = /^--(samples|interval-ms)=(\d+)$/.exec(arg)
    requireCheck(match, 'valid_arguments')
    config[match[1] === 'samples' ? 'samples' : 'intervalMs'] = Number(match[2])
  }
  requireCheck(config.samples >= 100 && config.samples <= 500 && config.intervalMs >= 10 && config.intervalMs <= 100, 'bounded_arguments')
  let revision = null, dirty = null
  try {
    const root = new URL('..', import.meta.url)
    revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    dirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
  } catch {}
  report.environment = { node: process.version, platform: process.platform, release: os.release(), arch: process.arch, cpuModel: os.cpus()[0]?.model ?? null,
    logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem(), revision, dirty, build: 'source modules; no client build', dshVersion: null, browserVersion: null }
  fixture = await createFixture()
  deadline = setTimeout(() => { report.deadlineExceeded = true; stopSampling = true; monitor?.dispose(); for (const client of fixture.clients) client.destroy() }, 55000)
  monitor = createMonitorService({ connections: fixture.connections })
  handler = createApiHandler({ connections: fixture.connections, monitor, editor: { dispose() {} }, logger: { warn() { report.warnings++ } } })
  function call(route, sessionIndex, req = new EventEmitter()) {
    Object.assign(req, { url: `/shelldock/api${route}?sessionId=s${sessionIndex}`, method: 'GET', headers: {} })
    const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status }, end(raw) { this.body = JSON.parse(raw) } })
    return handler(req, res).then(() => res)
  }
  for (let i = 0; i < config.sessions; i++) {
    const client = await fixture.connect()
    for (let n = 0; n < (i === 0 ? 4 : 1); n++) await fixture.shell(client, i)
  }
  await until(() => fixture.stats.activeChannels === 13, 'all_ptys_ready')
  requireCheck(fixture.stats.logins === 10 && fixture.stats.ptyRequests === 13, 'ten_logins_thirteen_ptys')
  for (const pty of fixture.ptys) await pty.probe()
  for (const route of ['/monitor/sample', '/processes', '/network']) {
    const results = await Promise.all(fixture.clients.map((_, i) => call(route, i)))
    requireCheck(results.every(r => r.status === 200 && (route !== '/monitor/sample' || r.body.sample.available)), 'production_parsers_warmup')
  }
  await until(() => fixture.stats.activeExec === 0, 'warmup_channels_closed')
  const warmupReceived = fixture.ptys.map(p => p.receivedBytes)
  await delay(60)
  requireCheck(fixture.ptys.slice(0, 4).every((p, i) => p.receivedBytes > warmupReceived[i]), 'four_output_ptys_active')
  report.warmup = { probes: 13, apiRequests: 30, excludedFromLatencySamples: true }
  async function phase(name) {
    fixture.stats.peakChannels = fixture.stats.activeChannels; fixture.stats.peakExec = fixture.stats.activeExec
    const begin = performance.now(), cpu = process.cpuUsage(), before = fixture.snapshot()
    const series = [resources(fixture, begin)], write = [], echo = [], eventLoop = []
    const api = Object.fromEntries(['monitor', 'processes', 'network'].map(k => [k, { values: [], failures: 0, timeouts: 0 }]))
    let failures = 0, timeouts = 0
    const sampleResources = () => { series.push(resources(fixture, begin)) }
    const resourceTimer = setInterval(sampleResources, 200)
    const histogram = monitorEventLoopDelay({ resolution: 10 }); histogram.enable()
    stopSampling = false
    if (name === 'sampling') activeSampling = (async () => {
      while (!stopSampling) {
        for (const [kind, route] of [['monitor', '/monitor/sample'], ['processes', '/processes'], ['network', '/network']]) {
          if (stopSampling) break
          await Promise.all(fixture.clients.map(async (_, i) => {
            const t = performance.now(), res = await call(route, i), metric = api[kind]
            if (res.status === 200 && (kind !== 'monitor' || res.body.sample?.available)) metric.values.push(performance.now() - t)
            else { metric.failures++; if (res.body?.error?.code === 'MONITOR_TIMEOUT') metric.timeouts++ }
          }))
        }
        if (!stopSampling) await delay(20)
      }
    })()
    try {
      for (let n = 0; n < config.samples; n++) {
        const tick = performance.now()
        const eventStart = performance.now(); await new Promise(resolve => setImmediate(resolve)); eventLoop.push(performance.now() - eventStart)
        try { const result = await fixture.ptys[n % fixture.ptys.length].probe(); write.push(result.writeMs); echo.push(result.echoMs) }
        catch (e) { failures++; if (e.code === 'BENCH_ECHO_TIMEOUT') timeouts++ }
        await delay(Math.max(0, config.intervalMs - (performance.now() - tick)))
      }
    } finally { stopSampling = true; await activeSampling; clearInterval(resourceTimer); histogram.disable() }
    await until(() => fixture.stats.activeExec === 0, 'phase_exec_reclaimed')
    sampleResources()
    const elapsedMs = performance.now() - begin, used = process.cpuUsage(cpu), after = fixture.snapshot()
    const result = { name, elapsedMs: round(elapsedMs), ptyWrite: summary(write, failures, timeouts), ptyEcho: summary(echo, failures, timeouts),
      eventLoop: summary(eventLoop), api: Object.fromEntries(Object.entries(api).map(([k, v]) => [k, summary(v.values, v.failures, v.timeouts)])),
      cpu: { userMs: round(used.user / 1000), systemMs: round(used.system / 1000), percentOfOneCore: round((used.user + used.system) / (elapsedMs * 10)) },
      eventLoopHistogram: { resolutionMs: 10, p50Ms: round(histogram.percentile(50) / 1e6), p95Ms: round(histogram.percentile(95) / 1e6), maxMs: round(histogram.max / 1e6) },
      traffic: { ...difference(after, before), perPtyRxBytes: after.perPtyRxBytes.map((n, i) => n - before.perPtyRxBytes[i]),
        clientRxBytesPerSecond: round((after.encryptedClientRxBytes - before.encryptedClientRxBytes) * 1000 / elapsedMs),
        clientTxBytesPerSecond: round((after.encryptedClientTxBytes - before.encryptedClientTxBytes) * 1000 / elapsedMs) },
      perSessionExecs: after.perSession.map((s, i) => Object.fromEntries(['monitor', 'processes', 'network'].map(k => [k, s[k] - before.perSession[i][k]]))),
      channels: { peak: after.peakChannels, execPeak: after.peakExec, after: after.activeChannels, execAfter: after.activeExec },
      memory: { start: series[0], end: series.at(-1), peakRssBytes: Math.max(...series.map(s => s.rssBytes)), peakHeapUsedBytes: Math.max(...series.map(s => s.heapUsedBytes)), series } }
    report.phases.push(result)
    requireCheck(failures === 0 && Object.values(api).every(m => m.failures === 0), `${name}_requests_successful`)
    requireCheck(write.length >= 100 && echo.length >= 100 && eventLoop.length >= 100, `${name}_sample_count`)
    requireCheck(result.traffic.perPtyRxBytes.slice(0, 4).every(n => n > config.outputBytesPerTick), `${name}_four_output_streams`)
    if (name === 'sampling') requireCheck(result.perSessionExecs.every(s => s.monitor > 0 && s.processes > 0 && s.network > 0), 'all_sessions_sampled')
  }
  await phase('idle'); await phase('sampling')
  report.comparison = Object.fromEntries(['ptyWrite', 'ptyEcho', 'eventLoop'].map(k => [k, { p95DeltaMs: round(report.phases[1][k].p95Ms - report.phases[0][k].p95Ms) }]))
  requireCheck(fixture.stats.logins === 10, 'sampling_reuses_logins')
  report.lifecycle.singleLoginReuse = { expected: 10, observed: fixture.stats.logins, pass: true }
  fixture.hold(0, 'monitor')
  const monitorBefore = fixture.stats.execCounts.monitor
  const ma = call('/monitor/sample', 0), mb = call('/monitor/sample', 0)
  await until(() => fixture.stats.activeExec === 1, 'monitor_coalesced')
  requireCheck(fixture.stats.execCounts.monitor === monitorBefore + 1, 'monitor_single_exec')
  monitor.clearSession('s0')
  requireCheck((await ma).status === 409 && (await mb).status === 409, 'monitor_clear_rejects_both')
  fixture.hold(0, 'monitor', false)
  await until(() => fixture.stats.activeExec === 0, 'monitor_clear_reclaims')
  report.lifecycle.monitorCoalescingAndClear = { calls: 2, execs: 1, execAfter: 0, pass: true }
  for (const [kind, route, index, code] of [['processes', '/processes', 1, 'PROCESS_BUSY'], ['network', '/network', 2, 'NETWORK_BUSY']]) {
    fixture.hold(index, kind)
    const req = new EventEmitter(), first = call(route, index, req)
    await until(() => fixture.stats.activeExec === 1, `${kind}_held`)
    const duplicate = await call(route, index)
    requireCheck(duplicate.status === 409 && duplicate.body.error.code === code, `${kind}_same_session_exclusion`)
    req.emit('aborted'); requireCheck((await first).status === 499, `${kind}_abort_status`)
    await until(() => fixture.stats.activeExec === 0, `${kind}_abort_reclaims`)
    fixture.hold(index, kind, false)
    requireCheck((await call(route, index)).status === 200, `${kind}_retry_after_cancel`)
    await until(() => fixture.stats.activeExec === 0, `${kind}_recovery_reclaims`)
    report.lifecycle[kind] = { duplicateStatus: 409, cancelStatus: 499, recoveredStatus: 200, execAfter: 0, pass: true }
  }
  requireCheck(fixture.stats.fixtureErrors === 0, 'measurement_no_transport_errors')
  fixture.hold(9, 'network'); fixture.hold(9, 'monitor')
  const da = call('/network', 9), db = call('/monitor/sample', 9)
  await until(() => fixture.stats.activeExec === 2, 'disconnect_pending_reads')
  fixture.disconnect(9)
  requireCheck((await da).status === 409 && (await db).status === 409, 'disconnect_cancels_reads')
  await until(() => fixture.stats.activeExec === 0 && fixture.stats.activeChannels === 12 && fixture.stats.activeConnections === 9, 'disconnect_reclaims')
  report.lifecycle.disconnect = { cancelledReads: 2, channelsAfter: 12, connectionsAfter: 9, pass: true }
  fixture.hold(3, 'processes'); fixture.hold(4, 'monitor')
  const ha = call('/processes', 3), hm = call('/monitor/sample', 4)
  await until(() => fixture.stats.activeExec === 2, 'dispose_pending_reads')
  await handler.dispose(); monitor.dispose()
  const har = await ha, hmr = await hm
  requireCheck(har.status === 409 && hmr.status >= 400, 'dispose_cancels_reads')
  await until(() => fixture.stats.activeExec === 0, 'dispose_exec_reclaims')
  report.lifecycle.dispose = { apiStatus: har.status, monitorStatus: hmr.status, execAfter: 0, pass: true }
  requireCheck(fixture.stats.fixtureErrors === 0, 'fixture_no_transport_errors')
  report.status = 'passed'
} catch (error) {
  report.status = 'failed'
  report.error = { code: /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'BENCH_FAILURE', check: error?.check || null }
  process.exitCode = 1
} finally {
  stopSampling = true; clearTimeout(deadline)
  try { monitor?.dispose(); await handler?.dispose(); await activeSampling } catch {}
  if (fixture) {
    report.beforeCleanup = fixture.snapshot()
    try {
      await fixture.close(); report.afterCleanup = fixture.snapshot()
      requireCheck(report.afterCleanup.activeChannels === 0 && report.afterCleanup.activeConnections === 0 && report.afterCleanup.fixtureTimers === 0 && report.afterCleanup.openClientSockets === 0 && report.afterCleanup.openServerSockets === 0, 'all_resources_reclaimed')
      report.lifecycle.cleanup = { pass: true, channels: 0, connections: 0, timers: 0, clientSockets: 0, serverSockets: 0 }
    } catch { report.status = 'failed'; report.lifecycle.cleanup = { pass: false }; process.exitCode = 1 }
  }
  report.elapsedMs = round(performance.now() - started)
  report.finalMemory = process.memoryUsage()
  if (report.deadlineExceeded) { report.status = 'failed'; process.exitCode = 1 }
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}
