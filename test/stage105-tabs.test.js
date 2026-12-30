import test from 'node:test'
import assert from 'node:assert/strict'
import { NetworkDetails, formatEndpoint, formatNetworkValue } from '../src/client/network-details.js'

const socket = { id: 'c', remoteIp: 'fe80::2%eth0', remotePort: 8080, localIp: '::1', localPort: 80, state: 'ESTAB',
  upBps: 1024, downBps: 0, upBytes: 2 ** 21, downBytes: null }
const a = { id: 'listener', kind: 'listen', proto: 'tcp', localIp: '::', localPort: 80, connections: [socket] }
const b = { id: 'client', kind: 'outbound', proto: 'tcp', pid: 20, name: 'a&b<test>', connections: [] }
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })
const walk = tree => tree?.type ? [tree, ...tree.children.flatMap(walk)] : []
const text = tree => tree?.type ? tree.children.map(text).join('') : typeof tree === 'number' || typeof tree === 'string' ? String(tree) : ''
const rows = tree => walk(tree).filter(n => n.type === 'tr' && n.props.tabIndex === 0)
const tabs = tree => walk(tree).filter(n => n.props.role === 'tab')
const button = (tree, label) => walk(tree).find(n => n.type === 'button' && text(n) === label).props
const event = { preventDefault() {}, stopPropagation() {}, currentTarget: { focus() {} } }

// Keep hook identity across frames. No browser, SSH connection, timer or network API.
function mount(component = NetworkDetails, props = { entries: [a, b], stale: false }) {
  let index, pending
  const hooks = []
  const R = {
    useLayoutEffect() {},
    useRef(current) { return hooks[index++] ??= { current } },
    useState(initial) {
      const slot = hooks[index++] ??= { value: initial }
      return [slot.value, value => { slot.value = typeof value === 'function' ? value(slot.value) : value }]
    },
    useEffect(run, deps) {
      const slot = hooks[index++] ??= {}
      if (slot.deps && deps.every((value, i) => Object.is(value, slot.deps[i]))) return
      slot.deps = deps; pending.push(run)
    },
  }
  return patch => {
    props = { ...props, ...patch }
    for (let pass = 0; pass < 5; pass++) {
      index = 0; pending = []
      const tree = component({ h, R, ...props })
      if (!pending.length) return tree
      pending.forEach(run => run())
    }
    assert.fail('effects did not settle')
  }
}

test('10.5 binary sizes and endpoints distinguish zero, unavailable data and IPv6 zones', () => {
  for (const n of [null, undefined, -1, Infinity, NaN]) assert.equal(formatNetworkValue(n, true), '—')
  assert.equal(formatNetworkValue(0, true), '0 B/s')
  assert.equal(formatNetworkValue(1023), '1023 B')
  assert.equal(formatNetworkValue(1.5 * 2 ** 30, true), '1.5 GiB/s')
  assert.equal(formatEndpoint(null, 80), '—')
  assert.equal(formatEndpoint('*', 0), '*:0')
  assert.equal(formatEndpoint('127.0.0.1', 80), '127.0.0.1:80')
  assert.equal(formatEndpoint('::1', null), '::1')
  assert.equal(formatEndpoint(socket.remoteIp, socket.remotePort), '[fe80::2%eth0]:8080')
})

test('10.5 tabs deduplicate, survive other tabs closing and only match the current entry ID', () => {
  const render = mount()
  assert.equal(render(), null)
  render({ request: a }); render({ request: b })
  const reopened = render({ request: { ...a } })
  assert.deepEqual(tabs(reopened).map(text), ['TCP [::]:80', 'TCP 20-a&b<test>'])
  assert.equal(tabs(reopened)[0].props['aria-selected'], true)
  assert.deepEqual(rows(reopened)[0].children.map(text), ['fe80::2%eth0', '8080', 'ESTAB', '1.0 KiB/s', '0 B/s', '2.0 MiB', '—', '[::1]:80'])
  button(reopened, 'TCP 20-a&b<test>').onClick()
  assert.match(text(render()), /当前没有可显示的连接/)
  tabs(render())[0].props.onClick()
  const refresh = { ...a, connections: [{ ...socket, state: 'CLOSE-WAIT', downBps: 2048 }] }
  assert.ok(text(render({ entries: [b, refresh] })).includes('CLOSE-WAIT1.0 KiB/s2.0 KiB/s'))
  const old = render({ stale: true })
  assert.match(text(old), /旧快照/); assert.equal(rows(old).length, 1)
  const replacement = { ...a, id: 'other' }
  assert.match(text(render({ entries: [b, replacement] })), /未包含此目标/)
  assert.match(text(render({ stale: false, truncated: true })), /采集已截断.*未包含此目标/)
  assert.match(text(render({ truncated: false })), /已找不到/)
  assert.equal(rows(render()).length, 0)
  button(render(), '×').onClick()
  assert.deepEqual(tabs(render()).map(text), ['TCP 20-a&b<test>'])
  assert.equal(tabs(render())[0].props['aria-selected'], true)
  button(render(), '×').onClick()
  assert.equal(render(), null)
})

test('10.5 pages follow a connection across reordering, cap busy listeners and clear lost selection', () => {
  const render = mount()
  const connections = Array.from({ length: 5001 }, (_, i) => ({ ...socket, id: String(i), remotePort: i }))
  const busy = { ...a, connections }
  const first = render({ request: busy, entries: [busy, b] })
  assert.match(text(first), /详情已截断.*5000/); assert.equal(rows(first).length, 100)
  button(first, '›').onClick()
  rows(render())[1].props.onClick()
  render({ request: b }); tabs(render())[0].props.onClick()
  const selected = tree => rows(tree).find(n => n.props['aria-selected'])
  assert.equal(selected(render()).children[1].children[0], 101)
  const reordered = connections.slice()
  reordered.splice(4999, 0, ...reordered.splice(101, 1))
  const last = render({ entries: [{ ...a, connections: reordered }] })
  assert.ok(text(last).includes('50 / 50')); assert.equal(button(last, '›').disabled, true)
  assert.equal(selected(last), rows(last).at(-1)); assert.equal(selected(last).children[1].children[0], 101)
  const short = render({ entries: [{ ...a, detailsTruncated: true }] })
  assert.match(text(short), /详情已截断/)
  assert.equal(rows(short).length, 1); assert.equal(selected(short), undefined)
  assert.equal(selected(render({ entries: [busy] })), undefined)
})

test('10.5 right click and keyboard copy only the remote IP or endpoint; lost targets dismiss the menu', async t => {
  const writes = [], notices = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: text => writes.push(text) } } })
  t.after(() => { if (original) Object.defineProperty(globalThis, 'navigator', original); else delete globalThis.navigator })
  const render = mount()
  const menu = () => walk(render()).find(n => typeof n.type === 'function')
  const popup = () => mount(menu().type, menu().props)()
  const row = rows(render({ request: a, notify: (...args) => notices.push(args) }))[0]
  row.props.onContextMenu({ ...event, type: 'contextmenu', clientX: 10, clientY: 5 })
  assert.deepEqual(walk(popup()).filter(n => n.props.role === 'menuitem').map(text), ['复制 IP', '复制地址'])
  await button(popup(), '复制 IP').onClick()
  assert.equal(menu(), undefined)
  row.props.onKeyDown({ ...event, key: 'Enter', currentTarget: { ...event.currentTarget, getBoundingClientRect: () => ({ left: 1, bottom: 3 }) } })
  await button(popup(), '复制地址').onClick()
  assert.deepEqual(writes, ['fe80::2%eth0', '[fe80::2%eth0]:8080'])
  assert.deepEqual(notices.map(n => n[1]), ['info', 'info'])
  row.props.onContextMenu({ ...event, type: 'contextmenu', clientX: 10, clientY: 5 })
  render({ entries: [b] }); assert.equal(menu(), undefined)
})

test('10.5 splitter respects capture, keyboard and limits', () => {
  const render = mount()
  render({ request: a })
  const resize = () => walk(render()).find(n => n.props.role === 'separator').props
  let capture
  const drag = { ...event, pointerId: 7, clientY: 20, button: 0, currentTarget: {
    parentElement: { parentElement: { getBoundingClientRect: () => ({ height: 200, bottom: 300 }) } },
    setPointerCapture: id => { capture = id }, hasPointerCapture: id => capture === id } }
  resize().onPointerMove(drag)
  assert.equal(render().props.style.flexBasis, '46%')
  resize().onPointerDown(drag); resize().onPointerMove(drag)
  assert.equal(render().props.style.flexBasis, '80%')
  resize().onKeyDown({ ...event, key: 'ArrowDown' })
  assert.equal(render().props.style.flexBasis, '75%')
  resize().onPointerMove({ ...drag, clientY: 299 })
  assert.equal(render().props.style.flexBasis, '20%')
})
