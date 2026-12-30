import test from 'node:test'
import assert from 'node:assert/strict'
import { expandTemplate, templateNames } from '../src/client/command-template.js'
import { readLibrary, saveLibrary, COMMANDS_KEY, RETURN_KEY } from '../src/client/command-store.js'
import { runLoginOnce } from '../src/client/login-command.js'
import { terminalWriter } from '../src/client/terminal-view.js'
import { CommandActions } from '../src/client/tools.js'

const command = { id:'old', name:'check', command:'pwd', groupId:null, appendReturn:false, favorite:false, template:false }
const win = entries => ({ localStorage: { getItem:key => entries[key] ?? null, setItem:(key,value) => { entries[key] = value } } })
const snapshot = (commands = [command], revision = 1) => ({ ok:true, library:{ revision, groups:[], commands } })

test('09.5 migrate stable login IDs and old Return setting only at revision zero; clearing stays empty', async () => {
  const legacy = win({ [COMMANDS_KEY]:JSON.stringify([{ id:'old', name:'check', command:'pwd' }]), [RETURN_KEY]:'false' })
  let current = snapshot([], 0), writes = 0
  const api = async (route, options) => {
    assert.equal(route, '/commands/library')
    if (options) {
      assert.equal(options.body.baseRevision, current.library.revision)
      current = snapshot(options.body.commands, ++writes)
    }
    return current
  }
  assert.deepEqual(await readLibrary(api, legacy), snapshot().library)
  await saveLibrary(api, 1, { commands:[], groups:[] })
  assert.deepEqual(await readLibrary(api, legacy), snapshot([], 2).library)
  assert.equal(writes, 2)
})

test('09.5 no silent partial migration, fallback after failure, or overwrite of simultaneous first save', async () => {
  const malformed = win({ [COMMANDS_KEY]:'[null]' })
  await assert.rejects(readLibrary(async (_, opts) => { assert.equal(opts, undefined); return snapshot([], 0) }, malformed), { uninitialized:true })
  await assert.rejects(readLibrary(async () => { throw Error('offline') }, win({})), /offline/)
  let i = 0
  const api = async (_, opts) => { if (opts) throw Error('stale'); return i++ ? snapshot() : snapshot([], 0) }
  assert.deepEqual(await readLibrary(api, win({})), snapshot().library)
  await assert.rejects(saveLibrary(async () => snapshot(), 1, snapshot().library))
})

test('09.5 deduplicate names, quote each value as one argument, never expand recursively', () => {
  const source = 'grep {{词}} {{path}}\necho {{词}}'
  assert.deepEqual(templateNames(source), ['词','path'])
  const values = new Map([['词',"it's $1 ; {{path}}"],['path','a b']])
  const quoted = `'it'"'"'s $1 ; {{path}}'`
  assert.equal(expandTemplate(source, values), `grep ${quoted} 'a b'\necho ${quoted}`)
  assert.equal(expandTemplate('echo {{constructor}}', new Map([['constructor','x']])), "echo 'x'")
  assert.deepEqual(templateNames('ls -l'), [])
})

test('09.5 reject ambiguous interpolation contexts, missing values, invisible controls and expansion overflows', () => {
  for (const source of ['echo {{bad', 'echo {{x}}tail', 'echo {{x y}}', 'echo {{}}', 'echo {{a}} | cat', 'cat <<EOF\n{{a}}\nEOF', 'echo "{{q}}"', '{{cmd}}', 'echo \u001b{{x}}']) assert.throws(() => templateNames(source))
  assert.throws(() => templateNames('echo ' + Array.from({length:17}, (_,i) => '{{a'+i+'}}').join(' ')))
  for (const value of ['', ' ', '1\n2', '\t', '\u2066', 'x'.repeat(4097)]) assert.throws(() => expandTemplate('echo {{x}}', new Map([['x',value]])))
  assert.throws(() => expandTemplate('echo {{x}}', new Map()))
  assert.throws(() => expandTemplate('echo ' + '{{x}} '.repeat(4), new Map([['x','x'.repeat(4096)]])))
})

function login(api) {
  const sent = []
  const write = terminalWriter(async (_, request) => sent.push(request.body.data), 'terminal', () => true, assert.fail)
  const options = { write, api, isCurrent:() => true, sessionId:'s', paneId:'primary', commandId:'old', state:{} }
  return { sent, write, start:() => runLoginOnce(options) }
}

test('09.5 SQLite login resolves exact ID and per-command Return, never templates or edits during queue', async () => {
  for (const changed of [[], [{ ...command, template:true }], [{ ...command, appendReturn:true }], [{ ...command, command:"new" }]]) {
    let reads = 0
    const run = login(async () => reads++ ? snapshot(changed, 2) : snapshot())
    assert.equal(await run.start(), false); assert.deepEqual(run.sent, [])
  }
  const plain = login(async () => snapshot())
  assert.equal(await plain.start(), true); assert.equal(await plain.start(), false)
  assert.deepEqual(plain.sent, ['pwd'])
  const template = login(async () => snapshot([{ ...command, template:true }]))
  assert.equal(await template.start(), false); assert.deepEqual(template.sent, [])
})

test('09.5 failed login recheck does not poison the input queue; a late response never joins typed input', async () => {
  let reads = 0
  const run = login(async () => { if (reads++) throw Error('lost'); return snapshot() })
  assert.equal(await run.start(), false); assert.equal(await run.write('manual'), true); assert.deepEqual(run.sent, ['manual'])
  const gate = Promise.withResolvers(), late = login(() => gate.promise)
  const pending = late.start()
  await late.write('typed'); gate.resolve(snapshot()); assert.equal(await pending, false); assert.deepEqual(late.sent, ['typed'])
})

// Mount only the command controller: no server, browser, or active terminal is needed.
function panel() {
  const slots = [], calls = [], inserted = [], appended = []
  let i, controls, dialog
  const R = {
    useState(initial) { const k = i++; if (!(k in slots)) slots[k] = initial; return [slots[k], value => { slots[k] = value }] },
    useRef(current) { return slots[i++] ??= { current } }, useEffect() {},
  }
  const h = (tag,props) => { if (typeof tag === 'function') dialog = props }
  const draw = (terminalId = 'one') => {
    i = 0; dialog = null
    const target = { sessionId:'s', paneId:'primary', terminalId, label:'target' }, channels = new Map([[terminalId, {}]])
    CommandActions({ h, R, sessionId:'s', paneKey:'primary', terminalId, onDraft:text => appended.push(text), onInsert:text => inserted.push(text),
      commandTargets:[{ sessionId:'s', paneId:'primary', terminalId, label:'target' }], render:props => { controls = props },
      commandSnapshot:() => ({ roster:[target], current:target, channels }),
      api:async (_, { body }) => { calls.push(body); return { results:body.targets.map(item => ({ ...item, ok:true })) } } })
    return { controls, dialog }
  }
  return { draw, calls, inserted, appended }
}

test('09.5 template actions require a value and never send on fill, draft, or cancellation', () => {
  const ui = panel()
  const cmd = { ...command, template:true, command:'echo {{x}}' }
  for (const action of ['insert','draft','run']) {
    ui.draw().controls.onUse(cmd, action)
    const params = ui.draw().dialog
    assert.deepEqual(params.request.names, ['x']); params.onAccept("echo 'test'")
    if (action === 'run') ui.draw().dialog.onCancel()
  }
  assert.deepEqual(ui.inserted, ["echo 'test'"]); assert.deepEqual(ui.appended, ui.inserted); assert.deepEqual(ui.calls, [])
})

test('09.5 draft target change, cancellation and double confirmation cannot misroute or resend', async () => {
  const ui = panel()
  const a = ui.draw().controls.onSend(command)
  const changed = ui.draw('two').dialog; assert.equal(changed.stale, true); changed.onAccept(); changed.onCancel()
  assert.equal(await a, false); assert.deepEqual(ui.calls, [])
  const b = ui.draw().controls.onSend({ command:'a\nb', appendReturn:false })
  const confirm = ui.draw().dialog; confirm.onAccept(); confirm.onAccept()
  assert.equal(await b, true)
  assert.equal(ui.calls.length, 1)
  assert.deepEqual(ui.calls[0], { requestId:ui.calls[0].requestId, recordHistory:true, targets:[{ sessionId:'s', terminalId:'one' }], command:'a\nb', appendReturn:false })
})
