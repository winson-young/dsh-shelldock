import test from 'node:test'
import assert from 'node:assert/strict'
import { MonitorPanel } from '../src/client/monitor-view.js'
import { allVisible } from '../src/client/monitor-visibility.js'

const valid = { available: true, sampledAt: '2026-12-30T04:00:00.000Z', hostname: 'sample-A', cpuPercent: 35, memory: { percent: 67 }, network: { rxBps: null, txBps: null } }
const flush = () => new Promise(resolve => setImmediate(resolve))

// Run effects only when dependencies change, with a real ref lifecycle and synthetic visibility.
function mount(t, { hidden = false, interval = 2000 } = {}) {
  const values = [], pending = [], timers = new Map(), requests = []
  let index, effect, cleanup, deps, observe, serial = 0, mounted = false
  const doc = Object.assign(new EventTarget(), { hidden })
  globalThis.document = doc
  globalThis.IntersectionObserver = class {
    constructor(fn) { observe = fn }
    observe(node) { assert.ok(node); observe([{ isIntersecting: true }]) }
    disconnect() { observe = null }
  }
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => { timers.set(++serial, { fn, delay }); return serial })
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id))
  const h = (type, props, ...children) => ({ type, props, children })
  const R = {
    useState(initial) {
      const id = index++
      if (!mounted) values[id] = initial
      return [values[id], next => { values[id] = typeof next === 'function' ? next(values[id]) : next }]
    },
    useEffect(start, keys) {
      if (!deps || keys.some((v, i) => v !== deps[i])) effect = start
      deps = keys
    },
  }
  const session = { sessionId: 'A', hostId: 'h', screenCache: {}, status: 'connected', execEnabled: true }
  const visibility = { visible: { ...allVisible } }
  const api = (url, { signal }) => new Promise((resolve, reject) => { requests.push({ url, signal }); pending.push({ resolve, reject }) })
  const render = () => {
    index = 0; effect = null
    const tree = MonitorPanel({ h, R, api, visibility, activeSession: session, settings: { 'monitor.refreshMs': interval } })
    mounted = true; tree.props.ref.current = {}
    if (effect) { cleanup?.(); cleanup = effect() }
    const [button, popup] = tree.children
    return { button, tree: popup, popup: JSON.stringify(popup), live: tree.props['data-live'] }
  }
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.IntersectionObserver })
  const advance = () => {
    assert.equal(timers.size, 1)
    const [[id, { fn }]] = timers; timers.delete(id); fn()
  }
  const hide = value => { doc.hidden = value; doc.dispatchEvent(new Event('visibilitychange')) }
  const finish = async sample => { pending.shift().resolve({ sample }); await flush() }
  render().button.props.onClick({ currentTarget: {} })
  return { visibility, render, timers, session, requests, pending, hide, intersect: visible => observe([{ isIntersecting: visible }]), advance, finish }
}

test('10.1: invisible documents and panels do not poll; foreground resumes once without overlapping', async t => {
  const m = mount(t, { hidden: true, interval: 5000 })
  assert.equal(m.requests.length, 0)
  assert.equal(m.timers.size, 0)
  m.hide(false); m.hide(true); m.hide(false)
  assert.equal(m.requests.length, 1)
  assert.equal(m.timers.size, 0)
  await m.finish(valid)
  assert.ok([...m.timers.values()][0].delay > 4000)
  assert.equal(m.render().live, true)
  m.intersect(false); m.hide(true); m.hide(false)
  assert.equal(m.timers.size, 0)
  assert.equal(m.render().live, false)
  m.intersect(true); m.intersect(true)
  assert.equal(m.requests.length, 2)
  m.hide(true)
  await m.finish(valid)
  assert.equal(m.timers.size, 0)
})

test('10.1: stale data is time-stamped and not live, failures break traces and successful polls recover', async t => {
  const m = mount(t)
  await m.finish(valid)
  assert.match(m.render().button.props.title, /↓ —.*↑ —/)
  m.advance(); await m.finish({ available: false, reason: 'denied', sampledAt: '2027-01-01' })
  const stale = m.render()
  assert.equal(stale.live, false)
  assert.doesNotMatch(stale.button.props.title, /35|67/)
  assert.match(stale.popup, /denied/)
  assert.match(stale.popup, /上次有效采样.*2026.*非实时/)
  assert.match(stale.popup, /35.0/)
  m.advance(); await m.finish({ ...valid, cpuPercent: null, memory: { percent: 0 } })
  const fresh = m.render()
  assert.equal(fresh.live, true)
  assert.match(fresh.button.props.title, /CPU —，内存 0.0%/)
  assert.doesNotMatch(fresh.popup, /denied|非实时|35.0/)
})

test('10.1: disconnect, switch and reconnect keep old samples isolated and ignore late completions', async t => {
  const m = mount(t)
  await m.finish(valid)
  m.advance(); m.session.status = 'disconnected'
  assert.match(m.render().button.props.title, /断开.*非实时/)
  assert.equal(m.requests.at(-1).signal.aborted, true)
  const a = { ...m.session }
  Object.assign(m.session, { sessionId: 'B', screenCache: {}, status: 'connected' })
  m.render(); await m.finish(valid)
  assert.doesNotMatch(m.render().popup, /sample-A|35.0/)
  await m.finish({ ...valid, hostname: 'sample-B' })
  Object.assign(m.session, a)
  assert.match(m.render().popup, /sample-A/)
  assert.doesNotMatch(m.render().popup, /sample-B/)
  assert.equal(m.timers.size, 0)
  Object.assign(m.session, { sessionId: 'A2', status: 'connected', screenCache: {} })
  assert.doesNotMatch(m.render().popup, /sample-A|sample-B/)
})

test('10.1: non-Linux response stops automatic retries, even across visibility changes', async t => {
  const m = mount(t)
  await m.finish({ available: false, reason: 'Linux only', retry: false })
  m.hide(true); m.hide(false)
  assert.match(m.render().popup, /Linux only/)
  assert.equal(m.requests.length, 1)
  assert.equal(m.timers.size, 0)
})

test('10.2: hidden network keeps accumulating in the same poll; pause and failure split the trace', async t => {
  const m = mount(t)
  const finish = i => m.finish({ ...valid, sampledAt: new Date(i * 2000).toISOString(), network: { rxBps: 100 * i, txBps: 0 } })
  const trace = () => {
    const path = m.render().tree.children.flatMap(function find(node) {
      if (node?.props?.['data-series'] === 'rx') return [node.children[0].props.d]
      return Array.isArray(node) ? node.flatMap(find) : node?.children?.flatMap(find) || []
    })
    return path[0]?.replace(/[^ML]/g, '')
  }
  await finish(1)
  m.visibility.visible.network = false
  m.advance(); await finish(2); m.advance(); await finish(3)
  assert.equal(trace(), undefined)
  assert.doesNotMatch(m.render().button.props.title, /网络|↓/)
  m.visibility.visible.network = true
  assert.equal(trace(), 'MLL')
  assert.equal(m.requests.length, 3)
  m.hide(true); m.hide(false); await finish(4)
  assert.equal(trace(), 'MLLM')
  m.advance(); await m.finish({ available: false }); m.advance(); await finish(5)
  assert.equal(trace(), 'MLLMM')
  m.session.screenCache = {}; m.session.sessionId = "B"; m.render(); await finish(6)
  assert.equal(trace(), 'M')
})
