import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getLanguage, setLanguage } from '../src/client/i18n.js'
import { useCatalogBatch } from '../src/client/catalog-batch.js'
import translations from '../src/client/en-batch.js'

const folder = (id, parentId = null) => ({ kind:'folder', node:{ id, parentId, revision:3, name:id } })
const host = (id, folderId = null) => ({ kind:'host', node:{ id, folderId, revision:2, name:id, username:'me', address:id + '.example', port:22 } })
const deleted = { ...host('deleted'), deleted:true, node:{ ...host('deleted').node, deletedAt:1 } }
const event = props => ({ preventDefault() {}, stopPropagation() {}, ...props })
const dragEvent = y => event({ clientY:y, currentTarget:{ getBoundingClientRect:() => ({ top:0, height:100 }) }, dataTransfer:{ setData() {} } })

function elements(tree) {
  if (!React.isValidElement(tree)) return []
  return [tree, ...React.Children.toArray(tree.props.children).flatMap(elements)]
}

// Drive the hook's public event handlers without mounting a browser or running modal focus effects.
function manager(rows, marks = {}) {
  const state = [], moves = [], connections = [], changes = []
  let cursor = 0
  const R = {
    createElement:React.createElement, useLayoutEffect() {}, useEffect:fn => fn(),
    useMemo:fn => fn(), useRef:value => state[cursor++] ??= { current:value },
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
  }
  const options = { R, rows, marks, catalog:{
    hosts:rows.filter(row => row.kind === 'host').map(row => row.node),
    folders:rows.filter(row => row.kind === 'folder').map(row => row.node),
  }, onConnectMany:hosts => connections.push(hosts), onMarkMany:async updates => changes.push(updates),
  onMoveMany:async request => { moves.push(request); return { moved:request.items.slice(0, 1), skipped:request.items.slice(1) } } }
  function view() { cursor = 0; return useCatalogBatch(options) }
  const controls = () => { const { dialog, toolbar } = view(); return elements(dialog || toolbar) }
  const button = name => controls().find(el => el.type === 'button' && el.props.children === name)?.props
  const click = name => { const b = button(name); assert.ok(b && !b.disabled, name); return b.onClick() }
  const choose = (name, value) => controls().find(el => el.props['aria-label'] === name && el.props.onChange).props.onChange({ target:{ value } })
  const verify = () => controls().find(el => el.props.type === 'checkbox').props.onChange({ target:{ checked:true } })
  const row = item => view().rowProps(item)
  const toggle = (item, mods = { ctrlKey:true }) => row(item).onClick(event(mods))
  const html = () => { const { dialog, toolbar } = view(); return renderToStaticMarkup(dialog || toolbar) }
  return { options, view, button, click, choose, verify, toggle, html, row, connections, changes, moves }
}

test('CON-08: Ctrl/Cmd and Shift select visible ranges, skip deleted rows and preserve hidden choices', () => {
  const a = host('a'), b = host('b'), c = host('c'), f = folder('a')
  const m = manager([f, a, deleted, b, c])
  m.toggle(f, { metaKey:true })
  m.toggle(a)
  m.toggle(c, { shiftKey:true })
  assert.equal(m.view().count, 4)
  assert.equal(m.view().checkbox(deleted).props.disabled, true)
  m.options.rows = [a, b]
  m.click('反选')
  assert.equal(m.view().count, 2)
  assert.match(m.html(), /隐藏 2 项/)
  m.view().onKey(event({ key:'Enter' }), b)
  assert.equal(m.connections.length, 0)
  assert.match(m.html(), /仅处理 1 台主机，忽略 1 个文件夹/)
  m.click('确认连接')
  assert.deepEqual(m.connections, [[c.node]])
  m.click('清空选择')
  assert.equal(m.view().count, 0)
})

test('CON-08: ten hosts connect directly, eleven require confirmation; cancellation starts none', () => {
  for (const n of [10, 11]) {
    const hosts = Array.from({ length:n }, (_, i) => host(String(i)))
    const m = manager([folder('f'), deleted, ...hosts])
    assert.equal(m.view().onKey(event({ key:'a', ctrlKey:true })), true)
    assert.equal(m.view().hostCount, n)
    assert.equal(m.view().onKey(event({ key:'Enter' }), hosts[0]), true)
    if (n === 11) {
      assert.ok(m.view().dialog)
      m.click('取消')
      assert.deepEqual(m.connections, [])
      m.view().connectSelected()
      m.click('确认连接')
    }
    assert.deepEqual(m.connections, [hosts.map(row => row.node)])
  }
})

test('CON-08: production check, revision change and deletion are respected after selection', () => {
  const a = host('a'), b = host('b'), m = manager([a, b], { a:{ env:'prod' } })
  m.click('全选当前')
  m.click('连接所选')
  assert.ok(m.button('确认连接').disabled)
  m.verify()
  assert.ok(!m.button('确认连接').disabled)
  m.options.catalog = { folders:[], hosts:[{ ...a.node, revision:9 }, b.node] }
  assert.ok(m.button('确认连接').disabled)
  m.click('取消')
  m.view().connectSelected()
  assert.deepEqual(m.connections, [])
  m.options.catalog = { folders:[], hosts:[{ ...a.node, deletedAt:1 }, b.node] }
  assert.equal(m.view().count, 1)
  m.view().connectSelected()
  assert.deepEqual(m.connections, [[b.node]])
})

test('CON-10: drag keeps visible order, folds child selection and checks hidden production descendants', async () => {
  const f = folder('f'), sub = folder('sub', 'f'), prod = host('db', 'sub'), a = host('a'), dest = folder('dest')
  const m = manager([f, sub, prod, a, dest], { db:{ env:'prod' } })
  m.toggle(a); m.toggle(sub); m.toggle(f)
  m.options.rows = [f, sub, a, dest]
  m.row(a).onDragStart(dragEvent(50))
  m.options.catalog = structuredClone(m.options.catalog)
  m.row(dest).onDragOver(dragEvent(50))
  assert.equal(m.row(dest)['data-batch-drop'], 'inside')
  m.row(dest).onDrop(dragEvent(50))
  assert.deepEqual(m.moves, [])
  assert.match(m.html(), /db.example:22/)
  assert.ok(m.button('确认移动').disabled)
  m.verify()
  await m.click('确认移动')
  assert.deepEqual(m.moves, [{ items:[{ kind:'folder', id:'f', baseRevision:3 }, { kind:'host', id:'a', baseRevision:2 }],
    target:{ kind:'folder', id:'dest', baseRevision:3 }, position:'inside' }])
  assert.match(m.html(), /已移动/)
  assert.match(m.html(), /已跳过/)
})

test('CON-10: disallow self, descendants, deleted targets, mixed reorder and drops outside', () => {
  const f = folder('f'), sub = folder('sub', 'f'), a = host('a')
  const m = manager([f, sub, a, deleted])
  for (const dest of [f, sub, a, deleted]) {
    m.row(f).onDragStart(dragEvent(50))
    m.row(dest).onDragOver(dragEvent(50))
    assert.equal(m.row(dest)['data-batch-drop'], 'invalid')
    m.row(dest).onDrop(dragEvent(50))
    assert.equal(m.view().dialog, null)
  }
  m.row(a).onDragStart(dragEvent(50))
  m.row(a).onDragEnd()
  m.row(f).onDrop(dragEvent(50))
  assert.equal(m.view().dialog, null)
  assert.deepEqual(m.moves, [])
})

test('CON-10: distinguish before and after, root via toolbar, and destination revision conflicts', async () => {
  const a = host('a'), b = host('b')
  for (const [y, position] of [[10, 'before'], [90, 'after']]) {
    const m = manager([a, b])
    m.row(a).onDragStart(dragEvent(50))
    m.row(b).onDrop(dragEvent(y))
    await m.click('确认移动')
    assert.equal(m.moves[0].position, position)
  }
  const m = manager([a, b])
  m.row(a).onDragStart(dragEvent(50))
  m.row(b).onDrop(dragEvent(90))
  m.options.catalog = { folders:[], hosts:[a.node, { ...b.node, revision:3 }] }
  assert.ok(m.button('确认移动').disabled)
  m.click('取消')
  m.toggle(a)
  m.click('移动到…')
  await m.click('确认移动')
  assert.equal(m.moves[0].target, null)
  assert.equal(m.moves[0].position, 'inside')
})

test('Bulk marking: only explicit hosts, normalized merged tags, no partial saves on overflow', async () => {
  const a = host('a'), tags = Array.from({ length:12 }, (_, i) => 't' + i)
  const m = manager([folder('f'), host('child', 'f'), a, host('b')], { b:{ tags } })
  m.toggle(a); m.toggle(folder('f')); m.toggle(host('b'))
  m.click('批量标记')
  m.choose('批量标记', 'add')
  m.choose('标签', 'extra')
  assert.ok(m.button('确认标记').disabled)
  assert.match(m.html(), /最多 12 个标签/)
  assert.deepEqual(m.changes, [])
  m.choose('标签', 'ｔ１，T1')
  await m.click('确认标记')
  assert.deepEqual(m.changes, [[{ id:'a', patch:{ tags:['t1'] } }]])
  assert.match(m.html(), /已更新/)
  assert.match(m.html(), /无变化/)
})

test('Bulk marking: production acknowledgement resets on every edit and write errors remain visible', async () => {
  const m = manager([host('a')], { a:{ env:'prod' } })
  m.options.onMarkMany = async changes => { m.changes.push(changes); throw new Error('No storage') }
  m.click('全选当前')
  m.click('批量标记')
  assert.ok(m.button('确认标记').disabled)
  m.verify()
  m.choose('批量标记', 'env')
  m.choose('环境标识', 'test')
  assert.ok(m.button('确认标记').disabled)
  m.verify()
  await m.click('确认标记')
  assert.deepEqual(m.changes, [[{ id:'a', patch:{ env:'test' } }]])
  assert.match(m.html(), /No storage/)
  assert.match(m.html(), /失败/)
})

test('Bulk marking: adding production is guarded, external changes invalidate the preview', () => {
  const m = manager([host('db')])
  m.click('全选当前')
  m.click('批量标记')
  m.choose('批量标记', 'env')
  m.choose('环境标识', 'prod')
  assert.ok(m.button('确认标记').disabled)
  m.verify()
  assert.ok(!m.button('确认标记').disabled)
  m.options.marks = { db:{ env:'test' } }
  assert.ok(m.button('确认标记').disabled)
  assert.deepEqual(m.changes, [])
})

test('Batch controls render English text and keep user data literal', () => {
  const lang = getLanguage()
  try {
    setLanguage('en')
    const m = manager([host('db-$&-{0}')])
    assert.doesNotMatch(m.html(), /\p{Script=Han}/u)
    m.click('Select visible')
    m.click('Edit marks')
    assert.doesNotMatch(m.html(), /\p{Script=Han}/u)
    assert.match(m.html(), /db-\$&amp;-\{0\}/)
  } finally { setLanguage(lang) }
})

test('Batch translations preserve all dynamic placeholders', () => {
  for (const [source, translation] of Object.entries(translations)) {
    assert.deepEqual(translation.match(/\{\d+\}/g), source.match(/\{\d+\}/g))
  }
})
