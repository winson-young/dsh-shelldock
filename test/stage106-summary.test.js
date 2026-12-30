import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createDiagnosticSnapshot, diagnosticText, DiagnosticSummary } from '../src/client/diagnostic-summary.js'
import { EN_DIAGNOSTIC_SUMMARY } from '../src/client/en-diagnostic-summary.js'

const at = '2026-12-30T08:00:00.000Z'
const secret = 'PRIVATE_NEVER_COPY'
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
const walk = node => node?.type ? [node, ...node.children.flatMap(walk)] : []
const text = node => typeof node === 'string' ? node : node?.children?.map(text).join('') || ''
const button = (tree, label = '复制摘要') => walk(tree).find(node => node.type === 'button' && text(node) === label).props
const preview = tree => walk(tree).find(node => node.type === 'textarea')?.props.value
const select = (tree, key, checked = true) => walk(tree).find(node => node.props['data-summary-section'] === key).props.onChange({ currentTarget: { checked } })
const summary = (source, keys, stale) => diagnosticText(createDiagnosticSnapshot(source), keys, stale)
const processSource = () => ({ kind: 'process', sampledAt: at, row: { pid: 42, cpu: 123.5, rssBytes: 4096, cpuSource: 'delta' } })

function mount(t, props) {
  let cursor, effects, closed = false, restores = 0, opens = 0, closes = 0
  const hooks = []
  const previous = { isConnected: true, focus() { restores++ } }
  const element = { ownerDocument: { activeElement: previous }, showModal() { opens++ }, close() { closes++ } }
  const R = {
    useState(initial) {
      const slot = hooks[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [slot.value, value => { slot.value = typeof value === 'function' ? value(slot.value) : value }]
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial } },
    useLayoutEffect(start, deps) {
      const slot = hooks[cursor++] ??= {}
      if (slot.deps && deps.every((item, i) => Object.is(item, slot.deps[i]))) return
      effects.push(() => { slot.cleanup?.(); slot.deps = deps; slot.cleanup = start() })
    },
  }
  const close = () => { if (!closed) { closed = true; hooks.forEach(slot => slot.cleanup?.()) } }
  t.after(close)
  return { close, element, previous, counts: () => ({ restores, opens, closes }),
    render(changes) {
      props = { ...props, ...changes }; cursor = 0; effects = []
      const tree = DiagnosticSummary({ h, R, onClose() {}, ...props })
      tree.props.ref.current = element; effects.forEach(run => run()); return tree
    } }
}
function clipboard(t, writeText) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } })
  t.after(() => { if (original) Object.defineProperty(globalThis, 'navigator', original); else delete globalThis.navigator })
}

test('10.6 monitor selects only requested visible sections and projected interface rates', () => {
  const source = { kind: 'monitor', visible: { disk: false }, point: { cpu: 0, memory: 33, rx: 999, tx: 888 },
    networkPoint: { rx: 17, tx: null }, sample: { sampledAt: at, cpuCount: 8, memory: { usedBytes: 1024, totalBytes: 3072 },
      hostname: secret, sessionId: secret, interfaces: [{ name: secret }], interfacesTruncated: true } }
  const snapshot = createDiagnosticSnapshot(source)
  assert.equal(diagnosticText(snapshot, []), '')
  const value = diagnosticText(snapshot, ['cpu', 'network', 'disk', secret])
  assert.ok(value.includes('CPU 使用率 (%): 0'))
  assert.ok(value.includes('接收 (B/s): 17'))
  assert.ok(value.includes('发送 (B/s): —'))
  assert.ok(value.includes('所选网卡'))
  assert.ok(value.includes('网卡列表不完整'))
  assert.ok(value.includes('固定快照，非实时'))
  for (const omitted of [secret, '999', '[内存]', '[磁盘]']) assert.ok(!value.includes(omitted), omitted)
})

test('10.6 summary drops all identity and hostile fields including names and provenance', () => {
  const source = { ...processSource(), sessionId: secret, hostId: secret, origin: secret, limited: true, truncated: true }
  Object.assign(source.row, { name: secret, user: secret, command: secret, exe: secret, cwd: secret, environment: [{ name: secret, value: secret }], startTime: secret })
  const value = summary(source, ['process'], true)
  assert.ok(value.includes('PID: 42'))
  assert.ok(value.includes('CPU 使用率（单核 %）: 123.5'))
  assert.ok(value.includes('CPU 读数口径: delta'))
  assert.ok(value.includes('旧快照，非实时'))
  assert.ok(value.includes('权限受限'))
  assert.ok(value.includes('已截断'))
  assert.ok(!value.includes(secret))
  for (const cpuSource of ['delta', 'ps', 'fallback']) assert.ok(summary({ ...source, row: { cpuSource } }, ['process']).includes('CPU 读数口径: ' + cpuSource))
})

test('10.6 missing and invalid numbers never become zero or interpolate objects', () => {
  const hostile = { toString() { throw new Error('must not stringify') } }
  for (const value of [null, undefined, '0', -1, NaN, Infinity, hostile]) {
    const result = summary({ kind: 'process', sampledAt: secret, row: { pid: value, cpu: value, rssBytes: value, cpuSource: secret } }, ['process'])
    for (const expected of ['PID: —', 'RSS (B): —', 'CPU 使用率（单核 %）: —', '采样时间：—', 'CPU 读数口径: —']) assert.ok(result.includes(expected), expected)
    assert.ok(!result.includes(secret))
  }
  const result = summary({ kind: 'process', sampledAt: '2026-12-30T16:00:00+08:00', row: { pid: 1, cpu: 0, rssBytes: 0 } }, ['process'])
  assert.ok(result.includes(at)); assert.ok(result.includes('RSS (B): 0'))
})

test('10.6 top RSS is bounded and strips every process name', () => {
  const sample = { sampledAt: at, topMemory: Array.from({ length: 600 }, (_, i) => ({ pid: i + 1, name: secret, rssBytes: 1024 })) }
  const snapshot = createDiagnosticSnapshot({ kind: 'monitor', sample })
  assert.equal(snapshot.sections.find(section => section.key === 'processes').rows.length, 5)
  const value = diagnosticText(snapshot, ['processes'])
  assert.ok(!value.includes(secret)); assert.ok(!value.includes('6 / 1024'))
  assert.ok(Object.isFrozen(snapshot.sections[0].rows[0]))
  sample.topMemory[0].pid = 98765
  assert.equal(diagnosticText(snapshot, ['processes']), value)
})

test('10.6 network exposes numeric metrics and enum counts without endpoint or group identities', () => {
  const source = { kind: 'network', sampledAt: at, origin: 'ss', row: { id: secret, name: secret, localIp: secret, localPort: 443, pid: 12, proto: 'tcp', kind: 'listen',
    remoteCount: 2, connectionCount: 3, upBps: 0, downBps: null, upBytes: 99, downBytes: 333, extraPeers: [secret],
    connections: [{ state: 'ESTAB', localIp: secret, remoteIp: secret }, { state: 'ESTAB' }, { state: secret }] } }
  const value = summary(source, ['connection'])
  for (const expected of ['网络连接采样 · ss', '本地端口: 443', '连接数: 3', 'ESTAB: 2', '接收 (B/s): —']) assert.ok(value.includes(expected), expected)
  assert.ok(!value.includes(secret))
  const invalid = summary({ ...source, origin: secret, row: { proto: secret, kind: secret, localPort: 65536 } }, ['connection'])
  assert.ok(!invalid.includes(secret)); assert.ok(invalid.includes('协议: —')); assert.ok(invalid.includes('本地端口: —'))
  const long = { ...source, row: { connections: Array.from({ length: 5001 }, () => ({ state: 'LISTEN' })) } }
  const bounded = summary(long, ['connection'])
  assert.ok(bounded.includes('LISTEN: 5000')); assert.ok(bounded.includes('已截断'))
})


test('10.6 summary avoids noisy fractions without rounding tiny rates to zero or changing byte counts', () => {
  const text = summary({ kind:'network', row:{ upBps:2040.8570004982562, downBps:0.00001, upBytes:9007199254740991 } }, ['connection'])
  assert.match(text, /发送 \(B\/s\): 2040\.857\n/)
  assert.ok(text.includes('接收 (B/s): <0.001'))
  assert.ok(text.includes('9007199254740991'))
})
test('10.6 unavailable monitor values stay unknown despite leftover point data', () => {
  const value = summary({ kind: 'monitor', sample: { available: false, cpuCount: 8 }, point: { cpu: 99 }, networkPoint: { rx: 55 } }, ['cpu', 'network'])
  assert.ok(value.includes('CPU 使用率 (%): —')); assert.ok(value.includes('接收 (B/s): —'))
})

test('10.6 component starts unselected, freezes data, copies exactly preview and clears selection', async t => {
  const writes = [], notices = [], source = processSource()
  clipboard(t, value => { writes.push(value) })
  const mounted = mount(t, { source, notify: (...args) => notices.push(args) })
  let tree = mounted.render()
  assert.equal(preview(tree), undefined); assert.equal(button(tree).disabled, true)
  await button(tree).onClick(); assert.equal(writes.length, 0)
  select(tree, 'process'); tree = mounted.render()
  const expected = preview(tree)
  source.row.cpu = 999; source.row.pid = 999
  tree = mounted.render({ source: { ...processSource(), row: { pid: 777 } } })
  assert.equal(preview(tree), expected)
  await button(tree).onClick()
  assert.deepEqual(writes, [expected]); assert.equal(notices.length, 1)
  assert.ok(writes[0].split(String.fromCharCode(10)).length > 8)
  select(mounted.render(), 'process', false); tree = mounted.render()
  assert.equal(preview(tree), undefined); assert.equal(button(tree).disabled, true)
  assert.equal(mounted.counts().opens, 1)
})

test('10.6 clipboard failure keeps preview for manual copy without exposing errors', async t => {
  clipboard(t, () => { throw new Error(secret) })
  const notices = [], mounted = mount(t, { source: processSource(), notify: message => notices.push(message) })
  select(mounted.render(), 'process')
  const before = preview(mounted.render())
  await button(mounted.render()).onClick()
  const tree = mounted.render()
  assert.equal(preview(tree), before)
  assert.ok(text(tree).includes('手动复制')); assert.ok(!text(tree).includes(secret)); assert.ok(!notices.join('').includes(secret))
})

test('10.6 repeated copy is deduplicated and completion after unmount is silent', async t => {
  let resolve, writes = 0
  clipboard(t, () => { writes++; return new Promise(done => { resolve = done }) })
  const notices = [], mounted = mount(t, { source: processSource(), notify: message => notices.push(message) })
  select(mounted.render(), 'process')
  const click = button(mounted.render()).onClick
  const pending = click(); await click()
  assert.equal(writes, 1); assert.equal(button(mounted.render(), '正在复制…').disabled, true)
  mounted.close(); resolve(); await pending
  assert.deepEqual(notices, []); assert.deepEqual(mounted.counts(), { opens: 1, closes: 1, restores: 1 })
})

test('10.6 Escape cancellation, keyboard containment and removed-trigger focus are safe', t => {
  let closes = 0, prevented = 0, stopped = 0
  const mounted = mount(t, { source: processSource(), onClose: () => { closes++ } })
  const tree = mounted.render()
  tree.props.onKeyDown({ stopPropagation() { stopped++ } })
  tree.props.onCancel({ preventDefault() { prevented++ } })
  assert.equal(closes, 1); assert.equal(prevented, 1); assert.equal(stopped, 1)
  tree.props.onClick({ target: {} }); assert.equal(closes, 1)
  tree.props.onClick({ target: mounted.element }); assert.equal(closes, 2)
  mounted.previous.isConnected = false; mounted.close(); assert.equal(mounted.counts().restores, 0)
})

test('10.6 empty monitor selection disables copying and stale flag updates only metadata', t => {
  const mounted = mount(t, { source: processSource() })
  select(mounted.render(), 'process')
  const fresh = preview(mounted.render())
  const stale = preview(mounted.render({ stale: true }))
  assert.equal(stale, fresh.replace('状态：打开时的固定快照，非实时', '状态：旧快照，非实时'))
  const empty = mount(t, { source: { kind: 'monitor', visible: Object.fromEntries(['load', 'cpu', 'memory', 'swap', 'processes', 'network', 'latency', 'disk'].map(key => [key, false])) } }).render()
  assert.ok(text(empty).includes('没有可选')); assert.equal(button(empty).disabled, true)
})

test('10.6 component has no transport, persistence or tools cycle and exports English messages', async () => {
  const code = await readFile(new URL('../src/client/diagnostic-summary.js', import.meta.url), 'utf8')
  for (const token of ['fetch(', 'localStorage', 'sessionStorage', 'tools.js', 'dangerouslySetInnerHTML', 'JSON.stringify']) assert.ok(!code.includes(token), token)
  for (const key of ['复制诊断摘要', '选择摘要内容', '摘要预览', '复制摘要', '状态：旧快照，非实时']) assert.ok(EN_DIAGNOSTIC_SUMMARY[key])
})
