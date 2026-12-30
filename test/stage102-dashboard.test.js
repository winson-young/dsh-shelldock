import test from 'node:test'
import assert from 'node:assert/strict'
import { dashboard, sectionPicker, systemInfo } from '../src/client/monitor-dashboard.js'
import { createVisibilityStore, allVisible } from '../src/client/monitor-visibility.js'
import { appendSample } from '../src/client/monitor-series.js'
import { MONITOR_SECTIONS } from '../src/shared/monitor-sections.js'

const h = (type, props, ...children) => ({ type, props, children: children.flat() })
const walk = node => node && typeof node === 'object' ? [node, ...node.children.flatMap(walk)] : []
const sections = view => walk(view).map(n => n.props?.['data-section']).filter(Boolean)
const hidden = Object.fromEntries(MONITOR_SECTIONS.map(k => [k, false]))

test('10.2: the same eight switches control placeholders, live and stale readings; identity and system info are separate', () => {
  const sample = { cpuPercent: 0, memory: { percent: 25 }, swap: { totalBytes: 0 }, network: { rxBps: 4096, txBps: 0 } }
  const history = appendSample([], sample)
  for (const key of MONITOR_SECTIONS) {
    const visible = { ...hidden, [key]: true }
    for (const [data, points, stale] of [[null, [], false], [sample, history, false], [sample, history, true]]) {
      assert.deepEqual(sections(dashboard(h, data, points, visible, stale)), [key])
    }
  }
  const empty = dashboard(h, sample, history, hidden, true)
  assert.deepEqual(sections(empty), [])
  assert.match(JSON.stringify(empty), /右键选择显示哪些内容/)
  assert.match(JSON.stringify(empty), /非实时/)
  assert.doesNotMatch(JSON.stringify(empty), /部分指标|速率需|交换空间|KB|25\.0%/)
  assert.match(JSON.stringify(systemInfo(h, null, '192.0.2.2')), /192\.0\.2\.2.*系统信息/)
})

test('10.2: native checkbox state is named and changes only its own section', () => {
  const edits = []
  const tree = sectionPicker(h, { visible: { ...allVisible, network: false }, change: (...args) => edits.push(args) }, {})
  const labels = walk(tree).filter(n => n.type === 'label')
  assert.equal(labels.length, 8)
  labels.forEach(({ children: [input, text] }, i) => {
    const key = MONITOR_SECTIONS[i]
    assert.equal(input.props.type, 'checkbox')
    assert.equal(input.props.checked, key !== 'network')
    assert.ok(text)
    input.props.onChange({ currentTarget: { checked: !input.props.checked } })
    assert.deepEqual(edits[i], [key, key === 'network'])
  })
})

test('10.2: chart legends distinguish zero from gaps and a stale timestamp is explicit', () => {
  const sample = { network: { rxBps: 0, txBps: null }, memory: { percent: null }, swap: { totalBytes: 0 }, topMemory: [] }
  const view = dashboard(h, sample, appendSample([], sample), allVisible, true)
  const text = JSON.stringify(view)
  assert.match(text, /↓ 0 B\/s.*↑ —/)
  assert.match(text, /未配置交换空间/)
  assert.match(text, /非实时/)
  assert.doesNotMatch(text, /NaN|undefined|Infinity/)
  const lines = walk(view).filter(n => n.props?.['data-series'])
  assert.deepEqual(lines.map(n => n.props['data-series']), ['rx', 'tx'])
  assert.match(lines[0].children[0].props.d, /^M238,50$/)
  assert.equal(lines[1].children[0].props.d, '')
})

test('10.2: delayed reads and saves never stomp later optimistic choices; writes coalesce and re-read on notification', async () => {
  const calls = [], updates = []
  let notifications = 0
  const api = (path, opts) => new Promise(resolve => {
    assert.equal(path, '/monitor/preferences')
    calls.push({ body: opts.body, reply: patch => resolve({ preferences: { visible: { ...allVisible, ...patch } } }) })
  })
  const store = createVisibilityStore(api, s => updates.push(s), () => notifications++)
  const flushed = store.refresh()
  store.change('cpu', false)
  assert.equal(updates.at(-1).visible.cpu, false)
  assert.equal(calls.length, 1)
  calls[0].reply({ memory: false })
  await Promise.resolve()
  assert.deepEqual(calls[1].body, { section: 'cpu', visible: false })
  store.change('network', false); store.change('network', true); store.change('network', false)
  store.change('cpu', true); store.refresh()
  calls[1].reply({ cpu: false, memory: false })
  await Promise.resolve()
  assert.equal(updates.at(-1).visible.cpu, true)
  assert.equal(updates.at(-1).visible.network, false)
  assert.equal(updates.at(-1).visible.memory, false)
  assert.deepEqual(calls[2].body, { section: 'cpu', visible: true })
  calls[2].reply({ memory: false })
  await Promise.resolve()
  assert.deepEqual(calls[3].body, { section: 'network', visible: false })
  calls[3].reply({ memory: false, network: false })
  await Promise.resolve()
  assert.equal(calls[4].body, undefined)
  calls[4].reply({ network: false, disk: false })
  await flushed
  assert.equal(notifications, 3)
  assert.deepEqual(updates.at(-1), { visible: { ...allVisible, network: false, disk: false }, error: null, saving: false })
})

test('10.2: invalid read and failed save keep last good choices; explicit refresh reconciles', async () => {
  let result, state
  const store = createVisibilityStore(async (_, opts) => {
    if (opts.body) throw Error('disk full')
    return result
  }, next => { state = next })
  await store.refresh()
  assert.equal(state.error, 'read')
  result = { preferences: { visible: { ...allVisible, load: false } } }
  await store.refresh()
  await store.change('network', false)
  assert.equal(state.error, 'save')
  assert.equal(state.visible.load, false)
  assert.equal(state.visible.network, true)
  await store.refresh()
  assert.equal(state.error, null)
})
