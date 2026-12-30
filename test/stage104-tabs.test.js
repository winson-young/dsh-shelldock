import test from 'node:test'
import assert from 'node:assert/strict'
import { ProcessDetails } from '../src/client/process-details.js'

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
const tick = () => new Promise(resolve => setImmediate(resolve))
const a = { pid: 22, startTime: '9007199254740993', name: 'test A' }
const b = { pid: 23, startTime: '140', name: 'test B' }
const base = { sessionId: 'a/b', online: true, entries: [a, b], complete: true }
const walk = node => node?.type ? [node, ...node.children.flatMap(walk)] : []
const text = node => typeof node === 'string' ? node : node?.children?.map(text).join('') || ''
const tabs = tree => walk(tree).filter(node => node.props.role === 'tab')
const panes = tree => walk(tree).filter(node => typeof node.type === 'function' && node.props.tab)
const button = (tree, label) => walk(tree).find(node => node.type === 'button' && text(node) === label).props

// Minimal keyed component instance: exercise effects and cleanups without a browser or SSH.
function mount(t, component, props) {
  let cursor, effects
  const hooks = []
  const R = { Fragment: 'fragment', useLayoutEffect() {},
    useState(initial) {
      const slot = hooks[cursor++] ??= { value: initial }
      return [slot.value, value => { slot.value = typeof value === 'function' ? value(slot.value) : value }]
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial } },
    useEffect(start, deps) {
      const slot = hooks[cursor++] ??= {}
      if (slot.deps && deps.every((x, i) => Object.is(x, slot.deps[i]))) return
      effects.push(() => { slot.cleanup?.(); slot.deps = deps; slot.cleanup = start() })
    },
  }
  const close = () => hooks.forEach(slot => slot.cleanup?.())
  t.after(close)
  function render(changes) {
    props = { ...props, ...changes }; cursor = 0; effects = []
    const tree = component({ ...props, h, R })
    effects.forEach(run => run())
    return tree
  }
  return { render, close }
}

function open(t, props = {}) {
  const { render } = mount(t, ProcessDetails, { ...base, ...props })
  render({ request: a })
  return render
}

test('10.4 tabs retain identity through sorting and partial snapshots, not PID reuse', t => {
  const { render } = mount(t, ProcessDetails, base)
  assert.equal(render(), null)
  render({ request: { ...a, startTime: null } })
  assert.equal(render(), null)
  render({ request: a }); render({ request: b }); render({ request: { ...a } })
  assert.deepEqual(tabs(render()).map(text), ['22-test A', '23-test B'])
  const current = () => panes(render()).find(node => node.props.active).props
  assert.equal(current().tab.pid, a.pid)
  button(render(), '23-test B').onClick()
  assert.equal(current().tab.pid, b.pid)
  button(render(), '×').onClick()
  assert.equal(tabs(render()).length, 1)
  assert.equal(current().tab.pid, b.pid)
  const replacement = { ...b, startTime: '141' }
  render({ entries: [replacement], complete: false })
  assert.equal(current().missing, false)
  render({ entries: [{ ...b, startTime: null }], complete: true })
  assert.equal(current().missing, false)
  render({ entries: [replacement], request: replacement })
  assert.deepEqual(panes(render()).map(node => [node.props.active, node.props.missing]), [[false, true], [true, false]])
  button(render(), '×').onClick(); button(render(), '×').onClick()
  assert.equal(render(), null)
})

test('10.4 each tab reads once, out-of-order replies stay local and closed requests abort', async t => {
  const pending = []
  const api = (path, { signal }) => new Promise(resolve => pending.push({ path, signal, resolve }))
  const render = open(t, { api })
  render({ request: b })
  const [first, second] = panes(render()).map(node => mount(t, node.type, node.props))
  first.render(); second.render(); await tick()
  assert.deepEqual(pending.map(x => x.path), [
    '/processes/detail?sessionId=a%2Fb&pid=22&startTime=9007199254740993',
    '/processes/detail?sessionId=a%2Fb&pid=23&startTime=140',
  ])
  pending[1].resolve({ detail: b }); pending[0].resolve({ detail: a }); await tick()
  assert.equal(first.render(), null)
  assert.match(text(second.render()), /test B/)
  assert.doesNotMatch(text(second.render()), /test A/)
  assert.equal(second.render({ active: false }), null)
  assert.match(text(first.render({ active: true })), /test A/)
  await tick(); assert.equal(pending.length, 2)
  button(first.render(), '重新读取').onClick(); first.render(); await tick()
  assert.equal(pending.length, 3)
  first.close(); assert.equal(pending[2].signal.aborted, true)
  pending[2].resolve({ detail: b }); await tick()
  assert.doesNotMatch(text(first.render()), /test B/)
})

test('10.4 snapshot and clipboard omit denied values, unlisted environment and control characters', async t => {
  const writes = [], notices = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: value => writes.push(value) } } })
  t.after(() => { if (original) Object.defineProperty(globalThis, 'navigator', original); else delete globalThis.navigator })
  const detail = { ...a, command: 'app  --title=two words', exe: 'PRIVATE', cwd: '/tmp/test', restricted: ['exe'],
    environment: [{ name: 'TERM', value: 'abc=123' }, { name: 'LANG', value: 'C' }, { name: 'UNKNOWN', value: 'PRIVATE' },
      { name: 'TERM', value: 'PRIVATE' }, { name: 'HOME', value: 'X'.repeat(2049) },
      { name: 'PATH', value: 'bad\nPRIVATE' }], other: 'PRIVATE', truncated: true }
  const [node] = panes(open(t, { api: async () => ({ detail }), notify: msg => notices.push(msg) })())
  const { render } = mount(t, node.type, node.props)
  render(); await tick()
  const tree = render()
  await button(tree, '复制全部').onClick()
  assert.match(writes[0], /app  --title=two words/)
  assert.match(writes[0], /可执行路径: 需要 root 权限/)
  assert.match(writes[0], /详情已截断/)
  assert.doesNotMatch(writes[0], /PRIVATE/)
  const env = walk(tree).find(n => typeof n.type === 'function' && n.props.data)
  const environment = mount(t, env.type, env.props)
  assert.match(text(environment.render()), /已过滤/)
  button(environment.render(), 'TERM=abc=123').onContextMenu({ preventDefault() {}, stopPropagation() {} })
  const menu = walk(environment.render()).find(n => n.props.menu)
  const popup = mount(t, menu.type, menu.props).render()
  for (const action of ['复制值', '复制一行', '复制全部']) button(popup, action).onClick()
  await tick()
  assert.deepEqual(writes.slice(1), ['abc=123', 'TERM=abc=123', 'TERM=abc=123\nLANG=C'])
  assert.equal(notices.length, 4); assert.doesNotMatch(notices.join(''), /abc=123|PRIVATE/)
  detail.restricted.push('environment')
  button(tree, '重新读取').onClick(); render(); await tick()
  await button(render(), '复制全部').onClick()
  assert.match(writes.at(-1), /环境变量:\n需要 root 权限/)
  assert.doesNotMatch(writes.at(-1), /TERM|PRIVATE/)
})

test('10.4 invalid identity, timeout, denial, offline and exit never expose stale data', async t => {
  let calls = 0
  const api = async () => {
    calls++
    if (calls === 1) return { detail: { ...a, name: 'PRIVATE', startTime: '1' } }
    throw Object.assign(new Error('PRIVATE'), { code: ['MONITOR_TIMEOUT', 'PROCESS_DENIED', 'PROCESS_GONE'][calls - 2] })
  }
  const [node] = panes(open(t, { api })())
  const { render } = mount(t, node.type, node.props)
  render(); await tick()
  assert.match(text(render()), /详情无效/)
  assert.equal(button(render({ online: false }), '重新读取').disabled, true)
  render({ online: true }); await tick(); assert.equal(calls, 1)
  for (const reason of [/超时/, /没有权限/, /进程已退出/]) {
    button(render(), '重新读取').onClick(); render(); await tick()
    const tree = render()
    assert.match(text(tree), reason); assert.doesNotMatch(text(tree), /PRIVATE/)
    assert.equal(button(tree, '复制全部').disabled, true)
  }
})

test('10.4 splitters respect pointer capture, keyboard movement and bounds', async t => {
  const render = open(t, { api: async () => ({ detail: a }) })
  const splitter = tree => walk(tree).find(n => n.props.role === 'separator').props
  const heading = splitter(render())
  assert.equal(heading['aria-orientation'], 'horizontal')
  const box = { bottom: 300, height: 200, left: 100, width: 500 }
  const parent = { getBoundingClientRect: () => box }
  let capture = null
  const currentTarget = { parentElement: { ...parent, parentElement: parent },
    setPointerCapture: id => { capture = id }, hasPointerCapture: id => capture === id }
  const event = { button: 0, pointerId: 5, preventDefault() {}, stopPropagation() {}, currentTarget, clientY: 180, clientX: 2000 }
  heading.onPointerMove(event)
  assert.equal(splitter(render())['aria-valuenow'], heading['aria-valuenow'])
  heading.onPointerDown(event); heading.onPointerMove(event)
  assert.equal(splitter(render())['aria-valuenow'], 60)
  const [node] = panes(render())
  const pane = mount(t, node.type, node.props)
  pane.render(); await tick()
  const column = splitter(pane.render())
  assert.equal(column['aria-orientation'], 'vertical')
  column.onPointerMove(event)
  const refresh = () => splitter(pane.render(panes(render())[0].props))
  assert.equal(refresh()['aria-valuenow'], 80)
  refresh().onKeyDown({ ...event, key: 'ArrowLeft' })
  assert.equal(refresh()['aria-valuenow'], 75)
})
