import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CommandLibrary, commandLabel, commandSummary, visibleCommands, prepareCommand, changeLibrary } from '../src/client/command-library.js'
import { DEFAULT_COMMANDS } from '../src/client/login-command.js'
import { enCommandLibrary } from '../src/client/en-command-library.js'
import { setLanguage } from '../src/client/i18n.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const command = (id, extra = {}) => ({ id, name:id, command:'echo ' + id, groupId:null, favorite:false, appendReturn:true, template:false, ...extra })
const initial = () => ({ revision:2, commands:[command('a', { groupId:'g1' }), command('b', { favorite:true }), command('c', { groupId:'g2', command:'echo first\necho second' })], groups:[{ id:'g1', name:'Alpha' }, { id:'g2', name:'Beta' }] })
const event = extra => ({ preventDefault() {}, stopPropagation() {}, currentTarget:{ getBoundingClientRect:() => ({ left:10, top:10, bottom:40, height:30 }) }, ...extra })
function mount(options = {}) {
  const slots = [], pending = [], calls = [], used = []; let cursor = 0, tree, keyboard = null, consumed = 0
  const document = { activeElement:null, addEventListener(type, listener) { keyboard = listener }, removeEventListener() { keyboard = null } }
  const dom = { ownerDocument:document, querySelectorAll:() => [] }
  const R = {
    useRef(value) { return slots[cursor++] ??= { current:value } },
    useState(value) { const slot = this.useRef(value); return [slot.current, next => { slot.current = typeof next === 'function' ? next(slot.current) : next }] },
    useEffect(fn, deps) { const slot = this.useRef(null); if (!slot.current || deps.some((item, i) => item !== slot.current.deps[i])) pending.push(() => { slot.current?.cleanup?.(); slot.current = { deps, cleanup:fn() } }) },
  }
  const h = (type, attrs, ...children) => { if (attrs?.ref) attrs.ref.current = dom; return { type, ...attrs, children:children.flat(Infinity).filter(item => item != null && typeof item !== 'boolean') } }
  const walk = node => typeof node === 'object' ? [node, ...node.children.flatMap(walk)] : [node]
  const props = { h, R, library:initial(), canRun:true, canBatch:true, canInsert:true, busy:false, seed:null, onSeedUsed:() => { consumed++ }, onUse:(...args) => used.push(args), ...options }
  props.save = async next => { calls.push(next); await options.save?.(next); props.library = { ...next, revision:props.library.revision + 1 } }
  const ui = { props, calls, used, get consumed() { return consumed }, draw() { cursor = 0; tree = CommandLibrary(props); for (const effect of pending.splice(0)) effect(); return ui },
    nodes:() => walk(tree).filter(node => typeof node === 'object'), text:() => walk(tree).filter(node => typeof node !== 'object').join(' '),
    find:label => ui.nodes().find(node => node['aria-label'] === label || node.className?.split(' ').includes(label)),
    button:label => ui.nodes().find(node => node.type === 'button' && node.children.join('') === label),
    input(label, value) { ui.nodes().find(node => node['aria-label'] === label && node.onChange).onChange({ target:{ value } }); return ui.draw() },
    key(key, extra = {}) { keyboard?.(event({ key, ...extra })); return ui.draw() },
  }; return ui.draw()
}

test('CMD-01: label, multiline summary and scoped case-insensitive search preserve order', () => {
  setLanguage('zh-CN'); const library = initial()
  assert.equal(commandLabel(command('blank', { name:' ', command:'\n  echo fallback\nnext' })), 'echo fallback')
  assert.equal(commandSummary(library.commands[2]), '2 行')
  assert.deepEqual(visibleCommands(library, 'all', 'ECHO').map(item => item.id), ['a','b','c'])
  assert.deepEqual(visibleCommands(library, 'g2', 'SECOND').map(item => item.id), ['c'])
  assert.deepEqual(visibleCommands(library, 'ungrouped', '', true).map(item => item.id), ['b'])
  assert.equal(visibleCommands(library, 'g1', '', true).length, 0)
})
test('CMD-02: empty names, LF normalization, limits, explicit templates and builtin translation identity', () => {
  const valid = prepareCommand({ command:'echo x\r\necho y\r', name:' ', appendReturn:false }, [])
  assert.equal(valid.name, ''); assert.equal(valid.command, 'echo x\necho y\n'); assert.equal(valid.appendReturn, false)
  for (const value of [{ command:' ' }, { command:'a'.repeat(16385) }, { command:'x\0y' }, { command:'ok', name:'n'.repeat(121) }, { command:'ok', groupId:'missing' }]) assert.throws(() => prepareCommand(value, []))
  assert.equal(prepareCommand({ command:'echo {{literal}}', template:false }, []).template, false)
  assert.throws(() => prepareCommand({ command:'echo plain', template:true }, []))
  assert.throws(() => prepareCommand({ command:'echo {{bad', template:true }, []))
  assert.equal(prepareCommand({ command:'grep {{关键词}} {{文件}}', template:true }, []).template, true)
  const builtin = command(DEFAULT_COMMANDS[0].id, DEFAULT_COMMANDS[0])
  assert.equal(prepareCommand(builtin, [], builtin).builtin, true)
  assert.equal(prepareCommand({ ...builtin, command:'custom' }, [], builtin).builtin, undefined)
})
test('CMD-01: duplicate follows source, group deletion preserves commands and ordering preserves membership', () => {
  const library = initial(), copy = changeLibrary(library, { type:'copy', id:'a' })
  assert.equal(copy.commands[1].name, 'a（副本）'); assert.notEqual(copy.commands[1].id, 'a'); assert.equal(copy.commands[1].groupId, 'g1')
  assert.deepEqual(copy.commands.filter(item => item.id === 'a').length, 1)
  const deleted = changeLibrary(library, { type:'delete-group', id:'g1' })
  assert.equal(deleted.commands.length, 3); assert.equal(deleted.commands[0].groupId, null); assert.equal(deleted.groups.length, 1)
  const moved = changeLibrary(library, { type:'move-command', id:'a', targetId:'c', after:true })
  assert.deepEqual(moved.commands.map(item => item.id), ['b','c','a']); assert.equal(moved.commands[2].groupId, 'g1')
  assert.equal(changeLibrary(library, { type:'move-command', id:'a', groupId:'g2' }).commands.at(-1).groupId, 'g2')
  assert.deepEqual(changeLibrary(library, { type:'move-group', id:'g1', targetId:'g2', after:true }).groups.map(item => item.id), ['g2','g1'])
  assert.deepEqual(library, initial(), 'operations never mutate the supplied snapshot')
  assert.throws(() => changeLibrary(library, { type:'save-group', name:' ' }))
  assert.throws(() => changeLibrary(library, { type:'save-group', name:'alpha' }))
})
test('CMD-02: failed saves retain editor content and retry succeeds without optimistic loss', async () => {
  let fail = true; const ui = mount({ save:async () => { if (fail) throw Error('disk full') } })
  ui.button('新建命令').onClick(); ui.draw().input('快捷命令名称', '').input('快捷命令内容', 'echo retained')
  ui.find('cl-dialog').onSubmit(event()); await tick(); ui.draw()
  assert.match(ui.text(), /disk full/); assert.equal(ui.find('快捷命令内容').value, 'echo retained'); assert.equal(ui.props.library.commands.length, 3)
  fail = false; ui.find('cl-dialog').onSubmit(event()); await tick(); ui.draw()
  assert.equal(ui.find('cl-dialog'), undefined); assert.equal(ui.props.library.commands.at(-1).command, 'echo retained')
})
test('CMD-02: edits reject stale snapshots, and save lock prevents double submission', async () => {
  let finish; const ui = mount({ save:() => new Promise(resolve => { finish = resolve }) })
  ui.button('新建命令').onClick(); ui.draw().input('快捷命令内容', 'echo wait')
  const submit = ui.find('cl-dialog').onSubmit; submit(event()); submit(event()); ui.draw()
  assert.equal(ui.calls.length, 1); assert.equal(ui.find('cl-submit').disabled, true); ui.key('Escape'); assert.ok(ui.find('cl-dialog'))
  finish(); await tick(); ui.draw(); assert.equal(ui.find('cl-dialog'), undefined)
  ui.button('新建命令').onClick(); ui.draw().input('快捷命令内容', 'echo stale'); ui.props.library = { ...ui.props.library, revision:99 }; ui.draw().find('cl-dialog').onSubmit(event()); await tick(); ui.draw()
  assert.equal(ui.calls.length, 1); assert.match(ui.text(), /已在其他位置更新/); assert.equal(ui.find('快捷命令内容').value, 'echo stale')
})
test('CMD-01/02: inline group validation and deletion confirmation retain the contained command', async () => {
  const ui = mount(); ui.button('新建分组').onClick(); ui.draw().input('分组名称', 'Gamma')
  ui.find('cl-group-form').onSubmit(event()); await tick(); ui.draw(); assert.ok(ui.button('Gamma (0)'))
  ui.button('Alpha (1)').onKeyDown(event({ key:'Delete' })); ui.draw(); assert.match(ui.text(), /1 条命令将保留/); assert.equal(ui.calls.length, 1)
  ui.key('Escape'); assert.equal(ui.find('cl-dialog'), undefined); assert.equal(ui.calls.length, 1)
  ui.button('Alpha (1)').onKeyDown(event({ key:'Delete' })); ui.draw().find('cl-dialog').onSubmit(event()); await tick(); ui.draw()
  assert.equal(ui.props.library.commands.length, 3); assert.equal(ui.props.library.commands[0].groupId, null)
})
test('CMD-01: native internal drag sorts, classifies and cancels; external drag does nothing', async () => {
  const ui = mount(), cards = () => ui.nodes().filter(node => node.role === 'listitem')
  const transfer = { setData() {} }; const start = () => cards()[0].onDragStart(event({ dataTransfer:transfer }))
  cards()[2].onDragOver(event()); cards()[2].onDrop(event()); await tick(); assert.equal(ui.calls.length, 0)
  start(); ui.draw(); cards()[2].onDragOver(event({ dataTransfer:transfer })); ui.draw(); assert.equal(cards()[2]['data-library-drop'], 'before'); cards()[2].onDrop(event()); await tick(); ui.draw()
  assert.deepEqual(ui.props.library.commands.map(item => item.id), ['b','a','c'])
  start(); ui.draw(); const group = () => ui.nodes().find(node => node.className === 'cl-group-wrap' && node.children[0].children[0].children[0] === 'Beta (1)')
  group().onDragOver(event({ dataTransfer:transfer })); ui.draw(); group().onDrop(event()); await tick(); ui.draw(); assert.equal(ui.props.library.commands.find(item => item.id === 'b').groupId, 'g2')
  start(); ui.draw(); ui.find('cl-library').onKeyDown(event({ key:'Escape' })); ui.draw(); cards()[2].onDragOver(event()); cards()[2].onDrop(event()); await tick(); assert.equal(ui.calls.length, 2)
})
test('CMD-01: keyboard ordering and menu grouping provide drag alternatives', async () => {
  const ui = mount(); ui.nodes().find(node => node.role === 'listitem').onKeyDown(event({ key:'ArrowDown', altKey:true })); await tick(); ui.draw()
  assert.deepEqual(ui.props.library.commands.map(item => item.id), ['b','a','c'])
  ui.button('Alpha (1)').onKeyDown(event({ key:'ArrowDown', altKey:true })); await tick(); ui.draw(); assert.deepEqual(ui.props.library.groups.map(item => item.id), ['g2','g1'])
  ui.find('命令菜单 a').onClick(event()); ui.draw().button('移到分组').onClick(); ui.draw().input('命令分组', 'g2'); ui.find('cl-dialog').onSubmit(event()); await tick(); assert.equal(ui.props.library.commands.find(item => item.id === 'a').groupId, 'g2')
})
test('CMD-01: use actions stay delegated; multiline insert is disabled and templates are never expanded here', () => {
  const library = initial(); library.commands[0] = { ...library.commands[0], template:true, command:'echo {{value}}' }; const ui = mount({ library })
  const inserts = ui.nodes().filter(node => node['data-command-insert'] !== undefined); assert.equal(inserts[2].disabled, true); inserts[2].onClick(); assert.equal(ui.used.length, 0)
  ui.find('运行 a').onClick(); assert.equal(ui.used[0][1], 'run'); assert.equal(ui.used[0][0].command, 'echo {{value}}')
  ui.find('命令菜单 c').onClick(event()); ui.draw().button('放入命令编辑器').onClick(); assert.equal(ui.used[1][1], 'draft')
  ui.find('命令菜单 a').onClick(event()); ui.draw().button('放入命令输入框，不会自动发送').onClick(); assert.equal(ui.used[2][1], 'insert')
})
test('CMD-02: draft seed is consumed once and does not replace an open editor', () => {
  const ui = mount(); ui.button('新建命令').onClick(); ui.draw().input('快捷命令内容', 'unsaved')
  ui.props.seed = { nonce:'seed-1', command:'from draft', appendReturn:false }; ui.draw(); assert.equal(ui.consumed, 0); assert.equal(ui.find('快捷命令内容').value, 'unsaved')
  ui.key('Escape'); ui.draw(); assert.equal(ui.consumed, 1); assert.equal(ui.find('快捷命令内容').value, 'from draft')
  ui.key('Escape'); ui.draw(); assert.equal(ui.find('cl-dialog'), undefined); assert.equal(ui.consumed, 1)
})
test('CMD-01: SSR escapes names, exposes button semantics and keeps the legacy action selectors', () => {
  const library = initial(); library.commands[0].name = '<img onerror=x>'; const html = renderToStaticMarkup(React.createElement(CommandLibrary, { h:React.createElement, R:React, library, save:() => assert.fail(), canRun:true, canBatch:true, canInsert:true }))
  assert.match(html, /&lt;img onerror=x&gt;/); assert.doesNotMatch(html, /<img onerror=x>/); assert.match(html, /xd-command-run/); assert.match(html, /data-command-insert/); assert.match(html, /aria-pressed/)
  const css = readFileSync(new URL('../src/client/command-library.css', import.meta.url), 'utf8'); assert.match(css, /max-width:420px/); assert.match(css, /focus-visible/)
})
test('CMD-01/02: new command-library strings have English translations without translating user data', () => {
  const source = readFileSync(new URL('../src/client/command-library.js', import.meta.url), 'utf8')
  for (const match of source.matchAll(/\bt\('([^']+)'/g)) assert.equal(typeof enCommandLibrary[match[1]], 'string', match[1])
  assert.equal(enCommandLibrary['新建命令'], 'New command'); assert.equal(enCommandLibrary['（副本）'], ' (copy)')
  assert.match(enCommandLibrary['仅启用模板时识别独立参数，例如 grep {{关键词}} {{文件}}；填写的值自动按 POSIX 单引号处理。命令保存在本机，请勿填写凭据。'], /POSIX/)
})
