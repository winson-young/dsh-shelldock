import test from 'node:test'
import assert from 'node:assert/strict'
import { createCompletionService } from '../src/host/completion.js'
import { paneDraft } from '../src/client/command-bar.js'
import { isSafeHistoryCommand } from '../src/shared/history.js'
import { completionBody, completionWord, displayName, insertCompletion, parentCompletion,
  stepCompletion, useCompletion } from '../src/client/completion.js'

const file = (filename, mode = 0o100644) => ({ filename, attrs: { mode } })
const pathQuery = { sessionId: 'sid-1', kind: 'path', directory: '/work/', prefix: '' }
const cmdQuery = { ...pathQuery, kind: 'command', directory: '' }
function fixture(entries, enabled = false, exec) {
  const paths = []
  const client = { sftp(open) {
    if (!entries) return open(new Error('remote detail'))
    open(null, { end() {}, readdir(path, callback) { paths.push(path); callback(null, entries) } })
  } }
  const connections = { getSessionClient: () => client, isExecEnabled: () => enabled }
  return { paths, connections, complete: createCompletionService(connections, exec) }
}

test('Tab uses the current word, quotes and the pane directory', () => {
  assert.equal(completionWord('one\n  gr', 8).kind, 'command')
  assert.equal(completionWord('ls|gr', 5).kind, 'command')
  assert.equal(completionWord('.env', 4).kind, 'path')
  assert.equal(completionWord('~', 1).directory, '~/')
  assert.equal(completionWord('echo "a\nb', 9), null)
  const text = 'echo "子 目/草稿" next'
  const word = completionWord(text, text.indexOf('稿'))
  assert.equal(word.prefix, '草')
  assert.equal(completionBody('id', word, '/osc', '/panel').directory, '/osc/子 目/')
  assert.equal(completionBody('id', word, '', '/panel').directory, '/panel/子 目/')
  const next = insertCompletion(text, word, { name: '草 稿', type: 'file' })
  assert.equal(next.text, 'echo 子\\ 目/草\\ 稿 next')
  assert.equal(next.caret, next.text.indexOf('next'))
  assert.equal(completionWord(next.text, next.caret - 1).directory, '子 目/')
  const dir = insertCompletion('cd /a', completionWord('cd /a', 5), { name: 'a b', type: 'directory' })
  assert.equal(dir.text, 'cd /a\\ b/')
  assert.equal(parentCompletion(dir.text, completionWord(dir.text, dir.caret)).text, 'cd /')
})

test('control characters never enter a draft or history, even from a forged enabled result', async () => {
  const word = completionWord('cat ', 4)
  const bad = ['a\nsecond', 'a\r', 'a\x1b[2J', 'a\u009b', 'a\u2028', 'a\u202e']
  const { complete } = fixture(bad.map(name => file(name)))
  const { items } = await complete(pathQuery)
  assert.equal(items.length, bad.length)
  assert.equal(stepCompletion(items, -1, 1), -1)
  for (const item of items) {
    assert.ok(item.disabled)
    assert.match(displayName(item.name), /\\u[0-9a-f]{4}/)
    assert.equal(insertCompletion('cat ', word, { ...item, disabled: false }), null)
    assert.equal(isSafeHistoryCommand('cat ' + item.name), false)
  }
  assert.equal(insertCompletion('cat ', word, { name: '-x' }).text, 'cat ./-x ')
  assert.equal(insertCompletion('cat ', word, { name: 'a $(echo);&*' }).text, 'cat a\\ \\$\\(echo\\)\\;\\&\\* ')
  await assert.rejects(complete({ ...pathQuery, directory: '/a\n' }), { code: 'INVALID_COMPLETION' })
})

test('readdir order, case insensitive filter, 2000 limit and remainder', async () => {
  const { complete, paths } = fixture([file('.hidden'), file('.dir', 0o040700), file('a'), file('z', 0o040700), file('.'), file('..')])
  assert.deepEqual((await complete(pathQuery)).items.map(x => x.name), ['z', 'a', '.dir', '.hidden'])
  assert.deepEqual(paths, ['/work/'])
  await complete({ ...pathQuery, directory: '~/文 字/' })
  assert.equal(paths[1], './文 字/')
  const large = fixture([file('extra'), ...Array.from({ length: 2008 }, (_, i) => file('Test' + i))])
  const { items, remaining } = await large.complete({ ...pathQuery, prefix: 'test' })
  assert.equal(remaining, 8)
  assert.equal(items.length, 2000)
  assert.equal(items[1999].name, 'Test1999')
})

test('exec probes once per SSH client, never with a draft; NUL framing protects newlines', async () => {
  const calls = []
  const { complete, connections } = fixture(null, true, async (client, command) => {
    calls.push(command)
    return { stdout: 'cd\0ls\0ls\0bad\nname\0', code: 0 }
  })
  const [data] = await Promise.all([complete(cmdQuery), complete({ ...cmdQuery, prefix: 'UNTRUSTED;' })])
  assert.deepEqual(data.items.map(x => x.name), ['bad\nname', 'cd', 'ls'])
  assert.equal(data.items[0].disabled, true)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /compgen/)
  assert.match(calls[0], /PATH/)
  assert.doesNotMatch(calls[0], /UNTRUSTED/)
  const other = {}
  connections.getSessionClient = () => other
  await complete({ ...cmdQuery, prefix: 'UNTRUSTED;' })
  assert.equal(calls.length, 2)
  assert.equal(calls[0], calls[1])
})

test('disabled exec only reads bin directories; unavailable SFTP and lost sessions fail safely', async () => {
  let runs = 0
  const { complete, paths, connections } = fixture([file('readme'), file('ls', 0o100755)], false, () => runs++)
  assert.deepEqual((await complete(cmdQuery)).items.map(x => x.name), ['ls'])
  assert.equal(runs, 0)
  assert.ok(paths.includes('/bin') && paths.includes('/usr/bin'))
  await assert.rejects(fixture(null).complete(pathQuery), { code: 'COMPLETION_UNAVAILABLE' })
  const pending = complete(pathQuery)
  connections.getSessionClient = () => null
  await assert.rejects(pending, { code: 'NOT_CONNECTED' })
})

// Exercise the hook without a DOM or a second React runtime. Commit after each interaction.
function composer(api) {
  const slots = []
  let cursor = 0
  const R = {
    useRef(current) { return slots[cursor++] ??= { current } },
    useState(initial) { const ref = this.useRef(initial); return [ref.current, value => { ref.current = value }] },
    useLayoutEffect(effect, deps) {
      const ref = this.useRef(null)
      if (ref.current && deps.every((d, i) => d === ref.current.deps[i])) return
      ref.current?.cleanup?.()
      ref.current = { deps, cleanup: effect() }
    },
  }
  const cache = { cwd: '/here', channel: {} }, store = paneDraft(cache)
  const target = {}
  function insert(text, position) {
    store.edit({ text })
    target.selectionStart = target.selectionEnd = position
  }
  insert('cat ', 4)
  const props = { R, cache, store, api, insert, commandRef: { current: target }, sessionId: 'a', active: true, h: () => ({}) }
  function render() { cursor = 0; return useCompletion({ ...props, draft: store.read() }) }
  function press(key) {
    const handled = render().onKeyDown({ key, target, preventDefault() {}, stopPropagation() {} })
    render()
    return handled
  }
  return { props, store, render, press }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
test('only Tab opens completion, arrows skip unsafe names, Enter continues a directory, Tab inserts only', async () => {
  const paths = []
  const { press, store } = composer(async (_, { body }) => {
    paths.push(body.directory)
    return { items: [{ name: 'one' }, { name: 'bad\n' }, { name: '文 档', type: 'directory' }] }
  })
  assert.equal(press('ArrowUp'), false)
  assert.equal(press('Tab'), true)
  await tick()
  press('ArrowDown')
  assert.equal(press('Enter'), true)
  assert.equal(store.read().text, 'cat 文\\ 档/')
  await tick()
  assert.deepEqual(paths, ['/here/', '/here/文 档/'])
  press('Tab')
  assert.equal(store.read().text, 'cat 文\\ 档/one ')
  assert.equal(press('Enter'), false)
})

test('late completion cannot re-open after a session switch, draft change or Escape', async () => {
  for (const change of ['session', 'draft', 'escape']) {
    let finish
    const { props, store, render, press } = composer(() => new Promise(resolve => { finish = resolve }))
    press('Tab')
    await tick()
    if (change === 'session') props.sessionId = 'new'
    if (change === 'draft') store.edit({ text: 'other' })
    if (change === 'escape') press('Escape')
    render()
    finish({ items: [{ name: 'late' }] })
    await tick()
    assert.ok(!render().popup)
    assert.equal(press('Enter'), false)
    assert.equal(store.read().text, change === 'draft' ? 'other' : 'cat ')
  }
})
