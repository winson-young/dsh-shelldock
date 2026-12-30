import test from 'node:test'
import assert from 'node:assert/strict'
import { CommandActions } from '../src/client/command-actions.js'
import { queueCommand, selectedTargets, validSnapshot } from '../src/client/command-targets.js'
import { terminalWriter } from '../src/client/terminal-view.js'
import { runLoginOnce } from '../src/client/login-command.js'

const one = { tabKey:'tab-a', sessionId:'a', terminalId:'p', hostId:'one', paneId:'primary', label:'api', detail:'test' }
const two = { ...one, tabKey:'tab-b', sessionId:'b', terminalId:'q', hostId:'two' }
const three = { ...one, tabKey:'tab-c', sessionId:'c', terminalId:'r' }
const cmd = { name:'where', command:'pwd', appendReturn:true }
const flush = () => new Promise(setImmediate)
function fixture() {
  const calls = [], channels = new Map([[one.terminalId, {}], [two.terminalId, {}], [three.terminalId, {}]])
  const state = { roster:[one, two], channels, current:one, calls, focused:0 }
  state.api = async (route, { body }) => {
    calls.push({ route, body })
    return state.response || { results:body.targets?.map(item => ({ ...item, ok:true })) }
  }
  state.send = (overrides = {}) => queueCommand({ api:state.api, source:one, chosen:[one, two],
    selection:{ mode:'all' }, appendReturn:true, command:'pwd', guard:() => true, snapshot:() => state, ...overrides })
  return state
}

test('09.6 one reservation across both writers: old keyboard input, command, new keys', async () => {
  const state = fixture(), old = Promise.withResolvers(), receipt = Promise.withResolvers()
  const order = []
  const write = item => terminalWriter(async (_, { body }) => {
    order.push(body.data); if (body.data === 'old') await old.promise
  }, item.terminalId, () => true, assert.fail, state.channels.get(item.terminalId))
  const a = write(one), b = write(two)
  const head = b('old')
  const send = state.send({ api:async (...args) => { order.push('batch'); await receipt.promise; return state.api(...args) } })
  assert.throws(() => state.send())
  const tail = a('new')
  await flush(); assert.deepEqual(order, ['old'])
  old.resolve(); await head; await flush(); assert.deepEqual(order, ['old','batch'])
  receipt.resolve(); await send; assert.equal(await tail, true)
  assert.deepEqual(order, ['old','batch','new'])
  assert.equal(state.calls.length, 1)
})

test('09.6 recheck the exact focus, channel, environment, sensitivity and all members after waiting', async () => {
  for (const change of [
    s => { s.current = two }, s => { s.roster.push(three) }, s => { s.roster.pop() },
    s => { s.channels.set('q', {}) },
    ...[{ environmentKey:'prod' }, { epoch:2 }, { sensitive:true }, { terminalId:'x' }, { paneId:'next' },
      { blocked:true }, { hostId:'replacement' }, { sessionId:'new' }].map(patch => s => { s.roster[1] = { ...two, ...patch } }),
  ]) {
    const state = fixture(), send = state.send(); change(state)
    await assert.rejects(send); assert.equal(state.calls.length, 0)
  }
})

test('09.6 local, duplicate, disconnected and unready targets never join; a chosen tab excludes late arrivals', async () => {
  const state = fixture()
  const selected = { mode:'selected', keys:['tab-b'] }
  state.roster.push({ ...three, local:true }, { ...one, blocked:true, sessionId:null })
  assert.deepEqual(selectedTargets(state.roster, { mode:'all' }, one), [one,two])
  assert.deepEqual(selectedTargets(state.roster, selected, one), [two])
  assert.equal(validSnapshot([one], [one,one]), false)
  const alias = { ...two, terminalId:one.terminalId }
  assert.equal(validSnapshot([one,alias], [one,alias]), false)
  const send = state.send({ selection:selected, chosen:[two] })
  state.roster = [three,one,two]; await send
  assert.deepEqual(state.calls[0].body.targets, [{ sessionId:'b', terminalId:'q' }])
  assert.equal(state.calls[0].body.recordHistory, true)
})

test('09.6 sensitive targets disable history; malformed acknowledgements never retry or block later typing', async () => {
  const state = fixture(), target = { ...two, sensitive:true }
  state.roster[1] = target; state.response = { results:[{ ...target, ok:true }] }
  await assert.rejects(state.send({ chosen:[one,target] }))
  assert.equal(state.calls.length, 1); assert.equal(state.calls[0].body.recordHistory, false)
  const write = terminalWriter(state.api, 'p', () => true, assert.fail, state.channels.get('p'))
  assert.equal(await write('typed'), true)
  assert.deepEqual(state.calls.map(item => item.route), ['/commands/send','/terminal/input'])
})

// Mount just the controller. Render dialogs as props to drive the same confirm/cancel callbacks.
function page() {
  const state = fixture(), hooks = []
  let index, controls, dialog, select
  const R = {
    useState(value) { const n = index++; if (!(n in hooks)) hooks[n] = value; return [hooks[n], next => { hooks[n] = next }] },
    useRef(current) { return hooks[index++] ??= { current } }, useEffect() {},
  }
  const h = (tag, props) => {
    if (typeof tag === 'function') dialog = props
    if (tag === 'select') select = props
  }
  state.render = () => {
    index = 0; dialog = null
    CommandActions({ h, R, api:state.api, commandSnapshot:() => state, commandTargets:state.roster,
      sessionId:state.current.sessionId, terminalId:state.current.terminalId, onEscape:() => state.focused++,
      render:actions => { controls = actions } })
    return { ...controls, dialog, select:value => select.onChange({ target:{ value } }) }
  }
  return state
}

test('09.6 first group send asks once; membership, production and multi-line commands require fresh review', async () => {
  const ui = page(), { render } = ui
  render().select('all'); render().onUse(cmd, 'run')
  render().dialog.onCancel(); assert.equal(ui.calls.length, 0)
  render().onUse(cmd, 'run'); const first = render().dialog
  first.onAccept(first.request.targets); first.onAccept(first.request.targets); await flush()
  render().onUse(cmd, 'run'); assert.equal(render().dialog, null); await flush()
  assert.equal(ui.calls.length, 2); assert.equal(ui.focused, 2)
  render().onUse({ ...cmd, command:'pwd\nls' }, 'run'); render().dialog.onCancel()
  ui.roster.push(three); render().onUse(cmd, 'run'); const added = render().dialog
  assert.equal(added.request.chosen.length, 3); added.onCancel()
  ui.roster[1] = { ...two, environmentKey:'prod' }; render().onUse(cmd, 'run')
  const production = render().dialog; production.onAccept(production.request.targets); await flush()
  render().onUse(cmd, 'run'); assert.ok(render().dialog); assert.equal(ui.calls.length, 3)
})

test('09.6 cards and draft share selection; stale, cancelled, partial or uncertain deliveries preserve draft', async () => {
  const ui = page(), { render } = ui
  render().select('selected'); render().dialog.onAccept([two])
  const draft = render().onSend(cmd); const preview = render().dialog
  assert.deepEqual(preview.request.targets, [two]); preview.onAccept([two])
  assert.equal(await draft, true); assert.equal(ui.focused, 1)
  render().onUse(cmd, 'run'); await flush()
  assert.deepEqual(ui.calls[0].body.targets, ui.calls[1].body.targets)
  render().select('all'); const cancelled = render().onSend(cmd); ui.roster.pop()
  const stale = render().dialog; assert.equal(stale.stale, true); stale.onAccept([one]); stale.onCancel()
  assert.equal(await cancelled, false); assert.equal(ui.calls.length, 2); ui.roster.push(two)
  for (const response of [{ results:[{ ...one, ok:true }, { ...two, ok:false }] }, { results:[] }]) {
    ui.response = response; const attempt = render().onSend(cmd); render().dialog.onAccept([one,two])
    assert.equal(await attempt, false)
  }
  assert.equal(ui.focused, 2); assert.equal(ui.calls.length, 4)
})

test('09.6 a delayed login lookup cannot append an automatic command after a manual send', async () => {
  const state = fixture(), lookup = Promise.withResolvers()
  const write = terminalWriter(state.api, 'p', () => true, assert.fail, state.channels.get('p'))
  const login = runLoginOnce({ state:{}, sessionId:'a', paneId:'primary', commandId:'late', write,
    api:() => lookup.promise, isCurrent:() => true })
  await state.send()
  lookup.resolve({ ok:true, library:{ revision:1, groups:[], commands:[{ ...cmd, id:'late' }] } })
  assert.equal(await login, false)
  assert.deepEqual(state.calls.map(item => item.route), ['/commands/send'])
})
