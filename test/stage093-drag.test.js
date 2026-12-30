import test from 'node:test'
import assert from 'node:assert/strict'
import { beginPathDrag, takePathDrop, takeMoveDrop } from '../src/client/terminal-path.js'
import { planDrop } from '../src/client/file-browser.js'

const source = { dir: '/dir', visit: 1, data: {}, names: ['a', '.b'] }
const snapshot = { ...source, path: source.dir, status: 'ready', visibleEntries: source.names.map(name => ({ name })) }

test('the same drag can be consumed once, as either an in-pane move or a quoted draft', () => {
  const map = new Map()
  const event = { preventDefault() {}, stopPropagation() {}, dataTransfer: { clearData: () => map.clear(),
    setData: (key, value) => map.set(key, value), getData: key => map.get(key), get types() { return [...map.keys()] } } }
  const start = () => beginPathDrag(event, 's', 'p', ['/dir/a', '/dir/.b'], source)
  assert.ok(start()); assert.equal(event.dataTransfer.effectAllowed, 'copyMove')
  assert.equal(takeMoveDrop(event, 'other', 'p'), null); assert.equal(takeMoveDrop(event, 's', 'other'), null)
  assert.equal(takeMoveDrop(event, 's', 'p'), source); assert.equal(takePathDrop(event, 's', 'p'), null)
  assert.ok(start()); assert.equal(takePathDrop(event, 's', 'p'), "'/dir/a' '/dir/.b'")
  assert.equal(takeMoveDrop(event, 's', 'p'), null)
  assert.ok(start()); map.set(event.dataTransfer.types[0], 'forged'); assert.equal(takeMoveDrop(event, 's', 'p'), null)
})

test('a move requires every source to remain visible, ready and in the original listing', () => {
  assert.deepEqual(planDrop(source, snapshot, '/dst'), { kind: 'move', names: source.names, dir: source.dir, destination: '/dst' })
  for (const change of [{ data: {} }, { path: '/' }, { visit: 2 }, { partial: true }, { refreshing: true }, { disconnected: true },
    { visibleEntries: [{ name: 'a' }] }, { visibleEntries: [{ name: 'a' }, { name: '.b', pending: true }] }]) {
    assert.equal(planDrop(source, { ...snapshot, ...change }, '/dst'), null)
  }
})
