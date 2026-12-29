import test from 'node:test'
import assert from 'node:assert/strict'
import { filterHistory, historyFields, historyPrefix, historyRows, insertHistory, stepHistory } from '../src/client/command-history.js'

const data = {
  local: ['git status', 'ls -la', 'git log'], favorites: ['git status'],
  remote: ['git log', 'echo 你好', 'git diff'], remoteEnabled: false,
}
const commands = rows => rows.map(row => row.command)

test('TERM-06: local order, explicit remote opt-in, deduplication and host-local clear', () => {
  assert.deepEqual(commands(historyRows(data)), data.local)
  const mixed = historyRows({ ...data, remoteEnabled: true })
  assert.deepEqual(commands(mixed), [...data.local, 'echo 你好', 'git diff'])
  assert.equal(mixed[2].remote, false)
  assert.equal(mixed[3].remote, true)
  assert.deepEqual(commands(filterHistory(mixed, '', false, true)), data.favorites)
  const cleared = historyRows({ ...data, remoteEnabled: true, local: [], favorites: [] })
  assert.deepEqual(commands(cleared), data.remote)
  assert.equal(cleared.some(row => row.favorite), false)
  assert.deepEqual(commands(historyRows({ ...data, remoteEnabled: true, remoteError: true, remote: [] })), data.local)
})

test('TERM-06: prefix and fuzzy matching preserve order and treat punctuation literally', () => {
  const rows = historyRows({ ...data, remoteEnabled: true })
  assert.deepEqual(commands(filterHistory(rows, 'GiT ', false)), ['git status', 'git log', 'git diff'])
  assert.deepEqual(commands(filterHistory(rows, 'glo', false)), [])
  assert.deepEqual(commands(filterHistory(rows, 'glo', true)), ['git log'])
  assert.deepEqual(commands(filterHistory(rows, 'gts', true, true)), ['git status'])
  assert.deepEqual(commands(filterHistory(rows, 'e好', true)), ['echo 你好'])
  assert.deepEqual(commands(filterHistory(rows, '.*[', true)), [])
})

test('TERM-06: cycle from newest in both directions, including whole-command field', () => {
  assert.equal(stepHistory(2, 3, -1), 1)
  assert.equal(stepHistory(0, 3, -1), 2)
  assert.equal(stepHistory(2, 3, 1), 0)
  assert.equal(stepHistory(0, 1, 1), 0)
  assert.equal(stepHistory(-1, 0, -1), -1)
  const count = historyFields('git log -1').length
  const next = (index, delta) => stepHistory(index + 1, count + 1, delta) - 1
  assert.equal(next(-1, -1), 2)
  assert.equal(next(-1, 1), 0)
  assert.equal(next(2, 1), -1)
})

test('TERM-06: reusable fields preserve quotes, escaped spaces and UTF-16 caret offsets', () => {
  const command = `cp '目录 名/🌿' a\\ b --dest="two words"`
  assert.deepEqual(historyFields(command).map(f => command.slice(f.start, f.end)),
    ['cp', `'目录 名/🌿'`, 'a\\ b', '--dest="two words"'])
  const draft = `pwd\ncat "old name" -n\nls`
  const result = insertHistory(draft, draft.indexOf('old') + 1, command, 1)
  assert.deepEqual(result, { text: `pwd\ncat '目录 名/🌿' -n\nls`, caret: `pwd\ncat '目录 名/🌿'`.length })
  assert.deepEqual(insertHistory('cat ', 4, command, 2), { text: 'cat a\\ b', caret: 8 })
  assert.equal(insertHistory('cat ', 4, command, 4), null)
})

test('TERM-06: insert at caret, completing only a matching prefix on this line', () => {
  const draft = 'whoami\nGi -p\npwd'
  const caret = draft.indexOf(' -p')
  assert.equal(historyPrefix(draft, caret), 'Gi')
  assert.equal(historyPrefix(draft, caret, true), '')
  assert.deepEqual(insertHistory(draft, caret, 'git log'), { text: 'whoami\ngit log -p\npwd', caret: 14 })
  assert.deepEqual(insertHistory('cd / && ', 8, 'ls'), { text: 'cd / && ls', caret: 10 })
  assert.deepEqual(insertHistory('🐚', 0, 'echo '), { text: 'echo 🐚', caret: 5 })
})

test('TERM-06: do not expose or insert unsafe history, even when selecting one harmless field', () => {
  const bad = ['', ' leading', 'echo x\nssh', 'echo \r', 'echo \x1b[2J', 'echo \0', 'echo \u202e', 'a'.repeat(4097), 'echo password=example']
  const rows = historyRows({ local: bad, remote: bad, favorites: bad, remoteEnabled: true })
  assert.deepEqual(rows, [])
  for (const line of bad) {
    if (!line.includes('\n')) assert.equal(historyPrefix(line, 2), '')
    assert.equal(insertHistory('pwd', 0, line), null)
    assert.equal(insertHistory('pwd', 0, line, 0), null)
  }
})
