import test from 'node:test'
import assert from 'node:assert/strict'
import { CommandActions } from '../src/client/tools.js'
import { CommandLibrary } from '../src/client/command-library.js'
import { DEFAULT_COMMANDS } from '../src/client/command-store.js'

const first = { sessionId: 'a', paneId: 'primary', terminalId: 'p1', label: 'API', detail: '测试 · dev@api.test · 分屏 1' }
const second = { sessionId: 'b', paneId: 'other', terminalId: 'p2', label: 'API', detail: '生产 · ops@api.test · 分屏 2' }

// Exercise the real preview handlers without a DOM, a live shell or shared window state.
function commands() {
  let index
  const slots = [], calls = []
  const R = {
    useState(initial) {
      const i = index++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    useRef(initial) { return slots[index++] ??= { current: initial } },
    useLayoutEffect() {},
    useEffect() {},
  }
  const channels = new Map([[first.terminalId, {}], [second.terminalId, {}]])
  function render(commandTargets, overrides = {}) {
    index = 0
    const controls = {}
    const h = (type, props, ...children) => {
      if (typeof type === 'function') return type(props)
      for (const name of props?.className?.split(' ') || []) (controls[name] ??= []).push(props)
      if (type === 'input' && props.type === 'checkbox' && !props['data-command-return']) (controls.checks ??= []).push(props)
      return { type, props, children }
    }
    CommandActions({
      h, R, sessionId:first.sessionId,
      render:controls => h(CommandLibrary, { h, R, ...controls, library:{ revision:1, groups:[], commands:DEFAULT_COMMANDS } }),
      commandTargets, paneCount: 2, paneKey: first.paneId, terminalId: first.terminalId,
      commandSnapshot:() => ({ roster:commandTargets, current:first, channels }),
      api:async (route, { body }) => {
        assert.equal(route, '/commands/send')
        calls.push(body.targets.map(target => commandTargets.find(item => item.sessionId === target.sessionId)))
        return { results:body.targets.map(target => ({ ...target, ok:true })) }
      }, ...overrides,
    })
    return { open: controls['xd-command-all'][0], run: controls['xd-command-run'][0],
      confirm: controls['xd-command-confirm']?.[0], cancel: controls['xd-command-cancel']?.[0], checks: controls.checks }
  }
  return { render, calls }
}

test('selected targets cannot silently shrink or change identity before confirmation', () => {
  for (const change of [null, { sessionId: 'reconnected' }, { paneId: 'primary' }, { terminalId: 'new' },
    { blocked: true }, { detail: '测试 · dev@api.test · 分屏 2' }, { label: 'renamed' }]) {
    const { render, calls } = commands()
    render([first, second]).open.onClick()
    assert.equal(render([first, second]).confirm.disabled, false)
    const current = render(change ? [first, { ...second, ...change }] : [first])
    assert.equal(current.confirm.disabled, true, JSON.stringify(change))
    current.confirm.onClick()
    assert.deepEqual(calls, [])
  }
})

test('two independent command panes: a late session never joins a preview and cancel sends nothing', async () => {
  const left = commands(), right = commands()
  left.render([first, second]).open.onClick()
  right.render([first]).open.onClick()
  const preview = left.render([first, second])
  assert.equal(preview.checks.length, 2)
  preview.checks[1].onChange()
  const chosen = left.render([{ ...second, sessionId: 'new' }, first])
  assert.equal(chosen.confirm.disabled, false)
  chosen.confirm.onClick()
  chosen.confirm.onClick()
  right.render([first]).cancel.onClick()
  await new Promise(setImmediate)
  assert.deepEqual(left.calls, [[first]])
  assert.deepEqual(right.calls, [])
})

test('two same-name hosts receive one confirmed batch in preview order, not live tab order', async () => {
  const { render, calls } = commands()
  render([first, second]).open.onClick()
  const { confirm } = render([second, first])
  confirm.onClick()
  confirm.onClick()
  await new Promise(setImmediate)
  assert.deepEqual(calls, [[first, second]])
})

test('an ambiguous duplicate session in the preview cannot dispatch twice', () => {
  const { render, calls } = commands()
  render([first, first]).open.onClick()
  const { confirm } = render([first])
  assert.equal(confirm.disabled, true)
  confirm.onClick()
  assert.deepEqual(calls, [])
})

test('an initially unavailable pane cannot join a batch when it becomes ready', async () => {
  const { render, calls } = commands()
  render([first, { ...second, blocked: true }]).open.onClick()
  const preview = render([first, second])
  assert.equal(preview.checks[1].disabled, true)
  assert.equal(preview.confirm.disabled, false)
  preview.confirm.onClick()
  await new Promise(setImmediate)
  assert.deepEqual(calls, [[first]])
})

test('single command uses only the active split, never another session or a fallback channel', async () => {
  for (const change of [{ terminalId: null }, { terminalId: second.terminalId }, { paneKey: second.paneId }]) {
    const { render, calls } = commands()
    const { run } = render([first, second], change)
    assert.equal(run.disabled, true)
    run.onClick()
    assert.deepEqual(calls, [])
  }
  const { render, calls } = commands()
  render([first, second]).run.onClick()
  await new Promise(setImmediate)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], [first])
})
