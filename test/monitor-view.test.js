import test from 'node:test'
import assert from 'node:assert/strict'
import { MonitorPanel } from '../src/client/monitor-view.js'

// Render only the monitor entry. It owns the poll; the optional popup must never own it.
function entry(t, sample) {
  const values = []
  const calls = []
  const jumps = []
  let index, started = false, cleanup
  const R = {
    useState(initial) {
      const i = index++
      return [values[i] ?? initial, next => { values[i] = next }]
    },
    useEffect(start) { if (!started) { started = true; cleanup = start() } },
  }
  globalThis.document = { hidden: false }
  t.after(() => { cleanup?.(); delete globalThis.document })
  const activeSession = { status: 'connected', sessionId: '1', hostId: 'alpha', execEnabled: true }
  const h = (type, props, ...children) => ({ type, props, children })
  const api = async route => { calls.push(route); return { sample } }
  const render = () => {
    index = 0
    const view = MonitorPanel({ h, R, api, activeSession, settings: {}, onJump: id => jumps.push(id) })
    const [button, popup] = view.children
    return { button, popup }
  }
  render()
  return { render, calls, jumps, activeSession }
}

test('monitor: live summary survives popup toggles and resets before another host renders', async t => {
  const { render, calls, jumps, activeSession } = entry(t, {
    available: true, cpuPercent: 23.1, memory: { percent: 45, totalBytes: 2048 },
    network: { rxBps: 512, txBps: 128 }, hostname: 'alpha.local',
  })
  await Promise.resolve()
  const { button, popup } = render()
  assert.equal(button.props['aria-expanded'], false)
  assert.equal(popup, false)
  assert.match(button.props.title, /23.1%.*45.0%.*↓ 512.*↑ 128/)
  let focused = false
  button.props.onClick({ currentTarget: { focus: () => { focused = true } } })
  const expanded = render()
  assert.equal(expanded.button.props['aria-expanded'], true)
  assert.match(JSON.stringify(expanded.popup.children), /alpha.local/)
  const links = expanded.popup.children.find(n => n?.props?.className === 'xd-monitor-jumps')
  assert.deepEqual(links.children.map(b => b.props['data-monitor-jump']), ['processes', 'network'])
  links.children[1].props.onClick()
  assert.equal(render().popup, false)
  assert.ok(focused)
  assert.deepEqual(jumps, ['network'])
  assert.deepEqual(calls, ['/monitor/sample?sessionId=1'])
  activeSession.hostId = 'beta'
  assert.doesNotMatch(render().button.props.title, /23.1|45.0/)
})

test('monitor: errors stay compact and expose their reason only inside the popup', async t => {
  const { render } = entry(t, { available: false, reason: 'example failure', cpuPercent: 0 })
  await Promise.resolve()
  const { button } = render()
  assert.equal(button.props['data-error'], true)
  assert.doesNotMatch(JSON.stringify(button), /example failure|0.0%/)
  button.props.onClick({ currentTarget: {} })
  assert.match(JSON.stringify(render().popup.children), /example failure/)
})
