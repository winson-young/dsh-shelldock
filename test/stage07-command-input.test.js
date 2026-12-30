import test from 'node:test'
import assert from 'node:assert/strict'
import { paneDraft, deliverDraft } from '../src/client/command-bar.js'
import { inspectInput, sameInputTarget } from '../src/client/input-review.js'
import { terminalWriter } from '../src/client/terminal-view.js'

test('07.2 · drafts survive remounts and delayed replies cannot clear a newer edit', async () => {
  const cache = {}, store = paneDraft(cache), other = paneDraft({})
  let changes = 0
  const off = store.subscribe(() => changes++)
  store.edit({ text: 'echo before', expanded: true })
  const draft = store.read()
  assert.equal(paneDraft(cache).read(), draft)
  assert.equal(other.read().text, '')
  const wrote = Promise.withResolvers(), calls = []
  const send = deliverDraft({ store, draft, text: draft.text, guard: () => true,
    write: () => wrote.promise, sessionId: 's1', api: (url, req) => calls.push([url, req.body]) })
  assert.equal(calls.length, 0)
  store.edit({ text: 'echo after' })
  wrote.resolve(true)
  assert.equal(await send, true)
  assert.equal(store.read().text, 'echo after')
  assert.deepEqual(calls, [['/history/record', { sessionId: 's1', command: 'echo before' }]])
  off(); store.sent(store.read())
  assert.equal(changes, 2)
  assert.equal(store.read().expanded, true)
})

test('07.2 · normalize multiline pastes, keep final newline and reject terminal controls', () => {
  assert.deepEqual(inspectInput('一\r\n二\r三\u2028四\u2029'), { text: '一\n二\n三\n四\n', lines: 5, multiline: true })
  for (const text of [null, '', 'a\x1b[201~', 'b\0', 'test\u202e', '\u009b', 'echo ok\b']) assert.equal(inspectInput(text), null)
  assert.equal(inspectInput('echo 你好').multiline, false)
})

test('07.2 · changing writer, session, host, pane, environment or role cancels confirmation', () => {
  const snap = { writer: () => {}, terminalId: 't', sessionId: 's', hostId: 'h', paneId: 'p', destination: 'dev', role: 'primary' }
  assert.equal(sameInputTarget(snap, { ...snap }), true)
  assert.equal(sameInputTarget(snap, null), false)
  for (const key of Object.keys(snap)) assert.equal(sameInputTarget(snap, { ...snap, [key]: 'other' }), false, key)
})

test('07.2 · queue checks target again after earlier writes and preserves cancelled input', async () => {
  const first = Promise.withResolvers(), seen = []
  let valid = true
  const write = terminalWriter((_, req) => { seen.push(req.body.data); return first.promise }, 't', () => true, assert.fail)
  const pending = write('earlier')
  await Promise.resolve()
  const queued = write('cancelled', () => valid)
  valid = false; first.resolve()
  assert.equal(await pending, true)
  assert.equal(await queued, false)
  assert.deepEqual(seen, ['earlier'])
  const store = paneDraft({})
  store.edit({ text: 'echo retained' })
  const draft = store.read()
  for (const ok of [true, false]) {
    const sent = await deliverDraft({ store, draft, text: draft.text, api: assert.fail, guard: () => ok, write: ok ? async () => false : assert.fail })
    assert.equal(sent, false); assert.equal(store.read(), draft)
  }
})

test('08.1 · temporary terminal delivers the draft without any history request or failure notice', async () => {
  const store = paneDraft({}), writes = [], history = [], notices = []
  store.edit({ text: 'whoami' })
  const draft = store.read()
  assert.equal(await deliverDraft({ store, draft, text: draft.text, sessionId: 'temporary', recordHistory: false,
    guard: () => true, write: data => writes.push(data), api: route => history.push(route), notify: msg => notices.push(msg) }), true)
  assert.deepEqual(writes, ['whoami\r'])
  assert.equal(store.read().text, '')
  assert.deepEqual(history, [])
  assert.deepEqual(notices, [])
})

test('07.2 · multiline commands are sent once; private and ignored commands skip history', async () => {
  for (const [text, sensitive, expected] of [['a\nb', false, 'a\rb\r'], ['a\n', false, 'a\r'],
    ['echo private', true, 'echo private\r'], [' echo skip', false, ' echo skip\r'], ['TOKEN=example', false, 'TOKEN=example\r']]) {
    const store = paneDraft({}), writes = [], records = []
    store.edit({ text, sensitive })
    assert.equal(await deliverDraft({ store, draft: store.read(), text, write: data => writes.push(data),
      guard: () => true, api: url => records.push(url) }), true)
    assert.deepEqual(writes, [expected]); assert.deepEqual(records, [])
    assert.equal(store.read().text, ''); assert.equal(store.read().sensitive, false)
  }
})
