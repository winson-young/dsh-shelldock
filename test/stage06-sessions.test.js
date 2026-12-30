import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import ssh2 from 'ssh2'
import { createEmulator } from '../src/client/terminal-core.js'
import { applyTerminalOutput, terminalChannel } from '../src/client/terminal-view.js'
import { validSnapshot } from '../src/client/command-targets.js'
import { createTerminalService } from '../src/host/terminal.js'
import { createApiHandler } from '../src/host/api.js'

const CR = String.fromCharCode(13); const LF = String.fromCharCode(10); const CSI = String.fromCharCode(27) + '[';

function browserModule() {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const window = { navigator: { language: 'zh-CN' }, localStorage: undefined, __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(source, { window })
  const React = { createElement() {}, useState() {}, useEffect() {}, useRef() {}, useMemo() {}, useCallback() {} }
  return registration.factory(() => React)
}
const t = browserModule().__test

test('Quiet Harbor: execution is restricted to the exact previewed pane and channel', () => {
  const one = { status:'connected', sessionId:'a', title:'same', username:'ops', address:'::1', port:2222, execEnabled:true }
  const two = { ...one, sessionId:'b', hostId:'hostB', address:'example.test', paneLayout:t.splitPaneLayout(t.normalizePaneLayout(null), 'primary', 'other'), activePaneId:'other' }
  const noExec = { ...one, sessionId:'c', execEnabled:false }
  const offline = { ...one, sessionId:'d', status:'disconnected' }
  const list = [one, two, noExec, offline]
  const preview = t.commandRoster(list)
  assert.equal(preview.length, 4)
  assert.ok(preview.every(target => target.blocked))
  assert.equal(t.endpoint(one), 'ops@[::1]:2222')
  assert.equal(preview[1].blocked, true)
  assert.equal(validSnapshot(preview, t.commandRoster(list)), false)
  two.paneCaches = { other: { channel: { sessionId:'b', terminalId:'pty2', shellReady:true } } }
  const selected = t.commandRoster(list).slice(1, 2)
  const accepts = (tabs, chosen = selected, marks) => validSnapshot(chosen, t.commandRoster(tabs, marks))
  assert.equal(selected[0].blocked, false)
  assert.ok(accepts([...list, { ...one, sessionId:'new' }]))
  assert.ok(!accepts(list, selected.concat(selected)))
  assert.ok(!accepts([one]))
  assert.ok(!accepts([{ ...two, activePaneId:'primary' }]))
  assert.ok(!accepts(list, selected, { hostB:{ env:'prod' } }))
  for (const change of [{ hostId:'other' }, { address:'other' }, { username:'guest' }, { customName:'new' }]) {
    assert.ok(!accepts([{ ...two, ...change }]))
  }
  two.paneCaches.other.channel.terminalId = 'replacement'
  assert.ok(!accepts(list))
})

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, timeout = 5000) { const started = Date.now(); for (;;) { let value; try { value = predicate(); } catch { value = undefined; } if (value) return value; if (Date.now() - started > timeout) throw new Error('等待条件超时'); await delay(10); } }
async function request(handler, route, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.url = '/shelldock/api' + route; req.method = body ? 'POST' : 'GET'; req.headers = { 'content-type': 'application/json' }
  const result = {}
  await handler(req, { writeHead(status) { result.status = status }, end(data) { result.data = data ? JSON.parse(data) : undefined } })
  return result
}

test('SES-10/11: 分屏布局在任意目标上拆分、移除后折叠、平均分配与比例夹取', () => {
  assert.equal(t.countPaneLeaves(t.normalizePaneLayout(undefined)), 1)
  assert.equal(t.normalizePaneLayout(null).id, 'primary')
  const one = t.normalizePaneLayout(undefined, 'primary')
  const two = t.splitPaneLayout(one, 'primary', 'pane-a', 'row')
  assert.equal(two.type, 'split'); assert.equal(two.dir, 'row'); assert.equal(two.ratio, 0.5)
  assert.deepEqual(Array.from(t.paneNodeIds(two)), ['primary', 'pane-a'])
  assert.equal(t.countPaneLeaves(two), 2)
  const nested = t.splitPaneLayout(two, 'pane-a', 'pane-b', 'col')
  assert.equal(t.countPaneLeaves(nested), 3)
  assert.deepEqual(Array.from(t.paneNodeIds(nested)), ['primary', 'pane-a', 'pane-b'])
  assert.deepEqual(t.splitPaneLayout(one, 'missing', 'pane-x', 'row'), one, 'unknown target leaves layout unchanged')
  assert.equal(t.countPaneLeaves(t.splitPaneLayout(nested, 'nope', 'pane-x', 'row')), 3)
  const leftOnly = t.splitPaneLayout(one, 'primary', 'pane-z', 'row', 0.5, true)
  assert.deepEqual(Array.from(t.paneNodeIds(leftOnly)), ['pane-z', 'primary'])
  assert.equal(t.splitPaneLayout(one, 'primary', 'pane-c', 'row', 5).ratio, 0.95)
  assert.equal(t.splitPaneLayout(one, 'primary', 'pane-c', 'col', -3).ratio, 0.05)
  assert.equal(t.splitPaneLayout(one, 'primary', 'pane-c', 'weird').dir, 'row')
  const afterRemove = t.removePaneLeaf(nested, 'primary')
  assert.equal(afterRemove.type, 'split'); assert.equal(afterRemove.dir, 'col'); assert.deepEqual(Array.from(t.paneNodeIds(afterRemove)), ['pane-a', 'pane-b'])
  assert.equal(t.removePaneLeaf(two, 'pane-a').id, 'primary')
  assert.equal(t.removePaneLeaf(one, 'primary'), null)
  const equal = t.equalizePaneLayout({ ...nested, ratio: 0.8, b: { ...nested.b, ratio: 0.2 } })
  assert.equal(equal.ratio, 0.5); assert.equal(equal.b.ratio, 0.5)
  assert.equal(t.equalizePaneLayout(one), one)
  const ratioUpdated = t.updateSplitLayout(equal, equal.b.id, node => ({ ...node, ratio: 0.7 }))
  assert.equal(ratioUpdated.b.ratio, 0.7); assert.equal(ratioUpdated.ratio, 0.5)
  assert.deepEqual(JSON.parse(JSON.stringify(t.updateSplitLayout(equal, 'unknown', node => node))), JSON.parse(JSON.stringify(equal)))
  assert.equal(JSON.stringify(t.normalizePaneLayout({ type: 'split', dir: 'bogus', a: null, b: null })), JSON.stringify({ type: 'leaf', id: 'primary' }))
  assert.equal(t.activePaneOf({ paneLayout: nested, activePaneId: 'pane-b' }), 'pane-b')
  assert.equal(t.activePaneOf({ paneLayout: nested, activePaneId: 'gone' }), 'primary')
  assert.equal(t.activePaneOf({}), 'primary')
})

test('SES-11: 拖动重排四方位、最小尺寸与就近方向', () => {
  const one = { type: 'leaf', id: 'primary' }
  const two = t.splitPaneLayout(one, 'primary', 'pane-b', 'row')
  const three = t.splitPaneLayout(two, 'pane-b', 'pane-c', 'col')
  const commonSplit = (node, firstId, secondId) => { if (!node || node.type === 'leaf') return null; const a = Array.from(t.paneNodeIds(node.a)); const b = Array.from(t.paneNodeIds(node.b)); if ((a.includes(firstId) && b.includes(secondId)) || (a.includes(secondId) && b.includes(firstId))) return { dir: node.dir, firstInA: a.includes(firstId) }; return commonSplit(node.a, firstId, secondId) || commonSplit(node.b, firstId, secondId) }
  const movedLeft = t.movePaneLayout(three, 'pane-c', 'primary', 'left')
  assert.deepEqual(Array.from(t.paneNodeIds(movedLeft)), ['pane-c', 'primary', 'pane-b']); assert.deepEqual(commonSplit(movedLeft, 'pane-c', 'primary'), { dir: 'row', firstInA: true })
  const movedRight = t.movePaneLayout(three, 'pane-c', 'primary', 'right')
  assert.deepEqual(Array.from(t.paneNodeIds(movedRight)), ['primary', 'pane-c', 'pane-b']); assert.deepEqual(commonSplit(movedRight, 'pane-c', 'primary'), { dir: 'row', firstInA: false })
  const movedTop = t.movePaneLayout(three, 'pane-c', 'primary', 'top')
  assert.deepEqual(Array.from(t.paneNodeIds(movedTop)), ['pane-c', 'primary', 'pane-b']); assert.deepEqual(commonSplit(movedTop, 'pane-c', 'primary'), { dir: 'col', firstInA: true })
  const movedBottom = t.movePaneLayout(three, 'primary', 'pane-b', 'bottom')
  assert.deepEqual(Array.from(t.paneNodeIds(movedBottom)), ['pane-b', 'primary', 'pane-c']); assert.deepEqual(commonSplit(movedBottom, 'primary', 'pane-b'), { dir: 'col', firstInA: false })
  assert.equal(t.movePaneLayout(three, 'pane-c', 'pane-c', 'left'), three)
  assert.equal(t.movePaneLayout(three, 'missing', 'primary', 'left'), three)
  assert.equal(t.movePaneLayout(three, 'primary', 'missing', 'left'), three)
  assert.equal(t.movePaneLayout(one, 'primary', 'other', 'left').id, 'primary')
  assert.equal(t.paneMinimumExtent(one, 'row'), 120); assert.equal(t.paneMinimumExtent(one, 'col'), 60)
  assert.equal(t.paneMinimumExtent(two, 'row'), 246)
  assert.equal(t.paneMinimumExtent(three, 'col'), 126)
  assert.equal(t.paneMinimumExtent(three, 'row'), 246)
  const rects = [
    { id: 'a', left: 0, top: 0, width: 100, height: 100 }, { id: 'b', left: 106, top: 0, width: 100, height: 100 },
    { id: 'c', left: 0, top: 106, width: 100, height: 100 }, { id: 'd', left: 106, top: 106, width: 100, height: 100 },
  ]
  assert.equal(t.nearestPaneInDirection(rects, 'a', 'right'), 'b')
  assert.equal(t.nearestPaneInDirection(rects, 'a', 'down'), 'c')
  assert.equal(t.nearestPaneInDirection(rects, 'b', 'bottom'), 'd')
  assert.equal(t.nearestPaneInDirection(rects, 'd', 'left'), 'c')
  assert.equal(t.nearestPaneInDirection(rects, 'd', 'up'), 'b')
  assert.equal(t.nearestPaneInDirection(rects, 'a', 'left'), null)
  assert.equal(t.nearestPaneInDirection(rects, 'a', 'up'), null)
  assert.equal(t.nearestPaneInDirection(rects, 'missing', 'right'), null)
})

test('SES-04: 重命名标签与快捷连接会话搜索', () => {
  assert.equal(t.tabLabel({ title: 'box-one' }), 'box-one')
  assert.equal(t.tabLabel({ title: 'box-one', customName: '生产机' }), '生产机')
  assert.equal(t.tabLabel({}), '会话')
  assert.equal(t.tabLabel({ title: 'x', customName: '' }), 'x')
  const tabs = [
    { key: 'k1', status: 'connected', title: 'web-01', customName: '生产 Web' },
    { key: 'k2', status: 'disconnected', title: 'db-02' },
    { key: 'k3', status: 'empty', title: 'web-03' },
  ]
  assert.deepEqual(Array.from(t.sessionSearchMatches(tabs, '')).map(x => x.key), [])
  assert.deepEqual(Array.from(t.sessionSearchMatches(tabs, 'web')).map(x => x.key), ['k1'])
  assert.deepEqual(Array.from(t.sessionSearchMatches(tabs, 'db-02')).map(x => x.key), ['k2'])
  assert.deepEqual(Array.from(t.sessionSearchMatches(tabs, '生产 web')).map(x => x.key), ['k1'])
  assert.deepEqual(Array.from(t.sessionSearchMatches(tabs, 'web-01 生产')).map(x => x.key), ['k1'])
  assert.deepEqual(Array.from(t.sessionSearchMatches(tabs, 'WEB-03')).map(x => x.key), [], 'empty rows are not searchable sessions')
  assert.deepEqual(Array.from(t.sessionSearchMatches(null, 'web')), [])
})

test('SES-09: 主屏历史导出不包含备用屏，导入后保留历史且新输出使用新主屏', () => {
  const em = createEmulator({ cols: 24, rows: 4, scrollback: 100 })
  for (let i = 0; i < 8; i++) em.write('line' + i + CR + LF)
  em.write(CSI + '?1049h' + CSI + '2J' + 'ALT-SECRET' + CR + LF)
  const snap = em.exportMain()
  assert.equal(snap.cols, 24); assert.equal(snap.rows, 4)
  assert.ok(snap.scrollback.length > 0, 'main scrollback is exported')
  const text = [...snap.scrollback, ...snap.screen].map(row => row.map(cell => cell.text || '').join('')).join(' ')
  assert.match(text, /line0/); assert.doesNotMatch(text, /ALT-SECRET/)
  assert.ok(snap.screen.every(row => row.length === 24), 'exported rows are padded to the terminal width')
  const fresh = createEmulator({ cols: 24, rows: 4, scrollback: 100 })
  fresh.importHistory(snap)
  fresh.write('new$ ')
  const history = fresh.mainHistoryRows()
  assert.ok(history.some(row => row.includes('line0')), 'old scrollback remains visible')
  assert.equal(history[history.length - 1].trim(), 'new$')
  assert.ok(history.every(row => !row.includes('ALT-SECRET')), 'alternate screen is never imported')
  fresh.importHistory(null); fresh.importHistory({ scrollback: [], screen: [] })
  const limited = createEmulator({ cols: 24, rows: 4, scrollback: 3 })
  limited.importHistory(snap)
  assert.equal(limited.exportMain().scrollback.length, 3, 'import respects the scrollback limit')
})

test('SES-09: 重连失败与再次失败都保留 carry，首帧回放把旧历史接到新通道', async () => {
  const cache = {}
  let attempts = 0
  const factory = async () => ({ terminal: { terminalId: 'term-' + (++attempts) } })
  const first = terminalChannel(cache, 'session-a', factory)
  first.terminalId = (await first.pending).terminal.terminalId
  first.emulator = createEmulator({ cols: 20, rows: 3 })
  applyTerminalOutput(cache, first, { terminalId: first.terminalId, replay: true, seq: 1, data: 'old$ ' + CR + LF + 'old-output' })
  cache.channel.openFailed = true
  const second = terminalChannel(cache, 'session-a', factory)
  assert.notEqual(second, first); assert.ok(second.carry, 'first reconnect carries old main history')
  assert.equal(cache.channel, second)
  second.openFailed = true
  const third = terminalChannel(cache, 'session-a', factory)
  assert.notEqual(third, second); assert.ok(third.carry, 'repeated failure keeps carry')
  const txt = JSON.stringify(third.carry); assert.match(txt, /old/); assert.doesNotMatch(txt, /ALT/)
  third.terminalId = (await third.pending).terminal.terminalId
  third.emulator = createEmulator({ cols: 20, rows: 3 })
  applyTerminalOutput(cache, third, { terminalId: third.terminalId, replay: true, seq: 1, data: 'new$ ' })
  assert.equal(third.historySeeded, true); assert.equal(third.carry, null)
  const lines = cache.screen.historyText().split(LF)
  const oldPrompt = lines.findIndex(line => line.includes('old$'))
  const oldOutput = lines.findIndex(line => line.includes('old-output'))
  const newPrompt = lines.findIndex(line => line.includes('new$'))
  assert.ok(oldPrompt >= 0, 'old prompt restored as history'); assert.ok(oldOutput > oldPrompt); assert.ok(newPrompt > oldOutput, 'new prompt follows old history')
})

test('SES-10: 宿主拒绝新终端通道时只关闭该终端并返回明确原因', async () => {
  let rejectNext = false
  const sockets = []; const clients = []; const received = []
  const server = new ssh2.Server({ hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] }, socket => {
    sockets.push(socket); socket.on('error', () => {})
    socket.on('authentication', ctx => ctx.accept())
    socket.on('ready', () => {
      socket.on('session', (accept, reject) => {
        if (rejectNext) { reject(); return }
        const session = accept()
        session.on('pty', yes => yes && yes())
        session.on('window-change', yes => yes && yes())
        session.on('shell', yes => { const stream = yes(); stream.write('$ '); stream.on('data', d => { received.push(d.toString('utf8')); try { stream.write(d) } catch {} }); stream.on('error', () => {}) })
      })
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  async function connect() { const client = new ssh2.Client(); clients.push(client); client.on('error', () => {}); await new Promise((resolve, reject) => { client.once('ready', resolve); client.once('error', reject); client.connect({ host: '127.0.0.1', port, username: 'tester', password: 'x', readyTimeout: 5000 }) }); return client }
  const sessions = new Map(); const service = createTerminalService({ connections: { getSessionClient: id => sessions.get(id) || null } })
  try {
    const a = await connect(); sessions.set('session-a', a); sessions.set('session-b', await connect())
    const first = service.create('session-a', { cols: 80, rows: 24 })
    await waitFor(() => service.snapshot(first.terminalId).buffer.includes('$ '))
    rejectNext = true
    const rejected = service.create('session-a', { cols: 80, rows: 24 })
    await waitFor(() => service.snapshot(rejected.terminalId).state === 'closed')
    const detail = service.closeDetail(rejected.terminalId)
    assert.equal(detail.reason, 'channel-open-failed'); assert.equal(detail.code, 'CHANNEL_OPEN_FAILED')
    assert.match(detail.message, /无法打开终端通道/)
    let frame; service.subscribe(rejected.terminalId, f => { if (f.type === 'closed') frame = f })
    assert.equal(frame.reason, 'channel-open-failed'); assert.match(frame.message, /无法打开终端通道/)
    assert.equal(service.snapshot(rejected.terminalId).state, 'closed')
    assert.equal(service.snapshot(first.terminalId).state, 'open', 'the existing pane keeps its channel')
    service.input(first.terminalId, 'still-alive' + CR)
    await waitFor(() => received.some(text => text.includes('still-alive')))
    rejectNext = false
    const other = service.create('session-b', { cols: 80, rows: 24 })
    await waitFor(() => service.snapshot(other.terminalId).buffer.includes('$ '))
    const connections = { getSessionClient: id => sessions.get(id) || null, isExecEnabled: () => true }
    const handler = createApiHandler({ connections, terminal: service })
    const routed = await request(handler, '/commands/run', { sessionId: 'session-a', terminalId: first.terminalId, command: 'routed-cmd' })
    assert.equal(routed.status, 200); assert.equal(routed.data.ok, true); assert.equal(routed.data.routed, 'pane'); assert.equal(routed.data.terminalId, first.terminalId)
    await waitFor(() => received.some(text => text.includes('routed-cmd')))
    const noEnter = await request(handler, '/commands/run', { sessionId:'session-a', terminalId:first.terminalId, command:'line-a\r\nline-b', appendReturn:false })
    assert.equal(noEnter.status, 200)
    await waitFor(() => received.join('').includes('line-a' + CR + 'line-b'))
    assert.ok(received.join('').endsWith('line-b'))
    const noPane = await request(handler, '/commands/run', { sessionId:'session-a', command:'not-sent', appendReturn:false })
    assert.equal(noPane.data.error.code, 'TERMINAL_NOT_READY')
    const mark = received.length
    const closedTarget = await request(handler, '/commands/run', { sessionId: 'session-a', terminalId: rejected.terminalId, command: 'x' })
    assert.equal(closedTarget.status, 409); assert.equal(closedTarget.data.error.code, 'TERMINAL_CLOSED')
    const mismatch = await request(handler, '/commands/run', { sessionId: 'session-a', terminalId: other.terminalId, command: 'x' })
    assert.equal(mismatch.status, 409); assert.equal(mismatch.data.error.code, 'TERMINAL_MISMATCH')
    await delay(120); assert.equal(received.length, mark, 'rejected commands were not sent to any shell')
    const snap = await request(handler, '/terminal/snapshot?id=' + rejected.terminalId)
    assert.equal(snap.status, 200); assert.equal(snap.data.state, 'closed'); assert.equal(snap.data.reason, 'channel-open-failed'); assert.equal(snap.data.code, 'CHANNEL_OPEN_FAILED'); assert.match(snap.data.message, /无法打开终端通道/)
    const openSnap = await request(handler, '/terminal/snapshot?id=' + first.terminalId)
    assert.equal(openSnap.data.state, 'open'); assert.equal('reason' in openSnap.data, false, 'open snapshot keeps its original shape')
    handler.dispose(); service.dispose()
  } finally {
    for (const client of clients) { try { client.end() } catch {} }
    for (const socket of sockets) { try { socket.end() } catch {} }
    await Promise.race([new Promise(resolve => server.close(() => resolve())), delay(1000)])
  }
})

test('TERM-03: release only the fullscreen acquired in this window, including late requests', async () => {
  const makeDocument = () => {
    const doc = { fullscreenElement: null, exits: 0,
      documentElement: { requestFullscreen() { doc.fullscreenElement = this } },
      exitFullscreen() { this.exits++; this.fullscreenElement = null },
    }
    return doc
  }
  const first = makeDocument(), second = makeDocument()
  const a = t.browserFullscreen(first), b = t.browserFullscreen(second)
  first.fullscreenElement = first.documentElement
  await a.enter(); await b.enter(); await a.exit()
  assert.equal(first.exits, 0)
  assert.equal(second.fullscreenElement, second.documentElement)
  await b.exit(); assert.equal(second.exits, 1)
  let resolve
  second.documentElement.requestFullscreen = () => new Promise(done => { resolve = done })
  const pending = b.enter()
  await b.exit()
  second.fullscreenElement = second.documentElement; resolve(); await pending
  assert.equal(second.exits, 2)
  second.documentElement.requestFullscreen = async () => { throw Error("not allowed") }
  await b.enter(); second.fullscreenElement = second.documentElement; await b.exit()
  assert.equal(second.exits, 2)
})
