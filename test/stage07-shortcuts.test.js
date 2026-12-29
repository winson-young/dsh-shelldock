import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { changeShortcuts, matchesShortcut, shortcutActions, shortcutFor, shortcutIssue, shortcutPlatform, validShortcuts } from '../src/shared/shortcuts.js'
import { ShortcutPreferences } from '../src/client/shortcut-preferences.js'
import { setLanguage } from '../src/client/i18n.js'

test('TERM-12: platform defaults, exact physical chords, composition and unbound actions', () => {
  for (const os of ['mac', 'win', 'linux']) {
    assert.equal(validShortcuts('', os), true)
    assert.equal(shortcutFor('find', '', os), os === 'mac' ? 'Meta+F' : 'Ctrl+Shift+F')
    assert.equal(shortcutFor('fullscreen', '', os), os === 'mac' ? 'Meta+Enter' : 'Ctrl+Shift+Enter')
    for (const id of shortcutActions) {
      const chord = shortcutFor(id, '', os)
      if (chord) assert.equal(shortcutIssue(id, chord, os), '', os + ': ' + id)
    }
  }
  assert.equal(matchesShortcut('find', { metaKey: true, key: 'f' }, '', 'mac'), true)
  assert.equal(matchesShortcut('tab9', { altKey: true, code: 'Digit9', key: 'ª' }, '', 'mac'), true)
  assert.equal(matchesShortcut('paneDown', { ctrlKey: true, altKey: true, key: 'ArrowDown' }, '', 'win'), true)
  assert.equal(matchesShortcut('reconnect', { key: 'Enter' }, ''), false)
  const event = { key: 'c', ctrlKey: true, shiftKey: true }
  assert.equal(matchesShortcut('copy', event, ''), true)
  for (const changes of [{ altKey: true }, { metaKey: true }, { shiftKey: false }, { keyCode: 229 },
    { nativeEvent: { isComposing: true } }, { isComposing: true }, { getModifierState: () => true }]) {
    assert.equal(matchesShortcut('copy', { ...event, ...changes }, ''), false)
  }
})

test('TERM-12: recorder and restored map reject reserved keys, preserve shell and platform exceptions', () => {
  for (const [chord, reason, os = 'linux'] of [
    ['A', 'plain'], ['Shift+1', 'plain'], ['Ctrl+C', 'control'], ['Ctrl+ArrowLeft', 'control'],
    ['Ctrl+Space', 'control'], ['Ctrl+/', 'control'], ['Alt+B', 'meta'], ['Alt+5', 'meta'],
    ['Alt+B', 'option', 'mac'], ['Ctrl+Alt+A', 'altGr', 'win'], ['Alt+F4', 'system', 'win'],
    ['Meta+Q', 'system', 'mac'], ['Meta+L', 'system', 'win'], ['Ctrl+Shift+=', 'fixed'],
    ['F6', 'fixed'], ['Tab', 'fixed'], ['Escape', 'fixed'], ['Ctrl+Shift+F3', 'fixed'],
    ['Ctrl+Ctrl+X', 'unsupported'], ['Shift+Ctrl+A', 'unsupported'], ['Alt+Shift', 'unsupported'],
  ]) {
    assert.equal(shortcutIssue('find', chord, os), reason, chord)
    const raw = JSON.stringify({ find: chord })
    assert.equal(validShortcuts(raw, os), false, chord)
    assert.equal(shortcutFor('find', raw, os), shortcutFor('find', '', os))
  }
  for (const [id, chord] of [['tab1', 'Alt+0'], ['reconnect', 'R'], ['reconnect', 'Ctrl+C'], ['splitRight', 'Alt+D']]) {
    assert.equal(validShortcuts(JSON.stringify({ [id]: chord }), 'linux'), true)
  }
  for (const chord of ['Alt+F4', 'Ctrl+W', 'Ctrl+F4', 'Ctrl+Alt+Delete', 'Escape']) {
    assert.equal(validShortcuts(JSON.stringify({ reconnect: chord }), 'win'), false)
  }
  const portable = JSON.stringify({ find: 'Ctrl+Alt+G' })
  assert.equal(validShortcuts(portable, 'linux'), true)
  assert.equal(matchesShortcut('find', { key: 'g', ctrlKey: true, altKey: true }, portable, 'win'), false)
  assert.equal(shortcutFor('find', portable, 'win'), 'Ctrl+Shift+F')
  assert.equal(shortcutFor('find', portable, 'linux'), 'Ctrl+Alt+G')
})

test('TERM-12: malformed settings and duplicate keys fall back, batch swaps store only differences', () => {
  for (const raw of [undefined, null, [], '[]', 'null', '{', 'x'.repeat(1025), '{"copy":null}',
    '{"bad":""}', '{"__proto__":""}', '{"copy":"Ctrl+Shift+V"}']) {
    assert.equal(validShortcuts(raw), false)
    assert.equal(shortcutFor('copy', raw), 'Ctrl+Shift+C')
  }
  const swap = changeShortcuts('', { copy: 'Ctrl+Shift+V', paste: 'Ctrl+Shift+C', reconnect: '' })
  assert.deepEqual(swap.conflicts, [])
  assert.deepEqual(JSON.parse(swap.raw), { copy: 'Ctrl+Shift+V', paste: 'Ctrl+Shift+C' })
  assert.ok(validShortcuts(swap.raw))
  assert.equal(changeShortcuts(swap.raw, { copy: 'Ctrl+Shift+C', paste: 'Ctrl+Shift+V' }).raw, '')
})

// Simulate the controlled draft owned by SettingsDialog. No DOM or host API required.
function dialog() {
  const state = [], settings = { 'terminal.shortcuts': '' }
  let cursor, nodes
  const R = { useState(initial) {
    const index = cursor++
    if (!(index in state)) state[index] = initial
    return [state[index], value => { state[index] = value }]
  } }
  function h(type, props, ...children) {
    const node = { type, ...props, children: children.flat() }
    nodes.push(node)
    return node
  }
  const find = predicate => {
    nodes = []; cursor = 0
    ShortcutPreferences({ h, R, settings, onChange: patch => Object.assign(settings, patch) })
    const node = nodes.find(predicate)
    assert.ok(node, String(predicate))
    return node
  }
  const button = name => find(node => node.type === 'button' && (node['aria-label'] === name || node.children.includes(name)))
  const record = id => find(node => node['data-shortcut'] === id).children[1].children[0].onClick({ currentTarget: { focus() {} } })
  const press = (key, mods = {}) => find(node => node['data-shortcut-recording']).onKeyDown({ key, ...mods, preventDefault() {}, stopPropagation() {} })
  return { settings, find, button, record, press }
}

test('TERM-12: invalid recordings explain why, Esc and conflict cancellation leave the draft untouched', () => {
  const { settings, find, button, record, press } = dialog()
  record('find')
  press('Shift', { shiftKey: true })
  assert.match(find(node => node.role === 'alert').children[0], /修饰键/)
  press('c', { ctrlKey: true })
  assert.match(find(node => node.role === 'alert').children[0], /Shell/)
  press('Escape')
  record('find'); press('K', { ctrlKey: true, shiftKey: true })
  assert.match(find(node => node.role === 'alert').children[0], /命令面板/)
  button('取消').onClick()
  assert.equal(settings['terminal.shortcuts'], '')
  record('find'); press('K', { ctrlKey: true, shiftKey: true })
  button('确认替换').onClick()
  assert.deepEqual(JSON.parse(settings['terminal.shortcuts']), { palette: '', find: 'Ctrl+Shift+K' })
  assert.ok(validShortcuts(settings['terminal.shortcuts']))
  find(node => node['aria-label'] === '选择：命令面板').onChange()
  button('恢复选中项').onClick()
  button('确认替换').onClick()
  assert.deepEqual(JSON.parse(settings['terminal.shortcuts']), { find: '' })
  button('恢复终端查找默认快捷键').onClick()
  assert.equal(settings['terminal.shortcuts'], '')
  button('清除复制快捷键').onClick()
  assert.deepEqual(JSON.parse(settings['terminal.shortcuts']), { copy: '' })
  button('恢复全部快捷键').onClick()
  assert.equal(settings['terminal.shortcuts'], '')
})

test('TERM-12: Mac-only Option switch, effective times, warnings and translated labels', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    const render = () => renderToStaticMarkup(React.createElement(ShortcutPreferences, { R: React, h: React.createElement, settings: {}, saving: true }))
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'Win32' } })
    assert.equal(shortcutPlatform(), 'win')
    assert.doesNotMatch(render(), /optionAsAlt/)
    const win = dialog()
    win.record('splitDown'); win.press('d', { altKey: true })
    win.find(node => node.className === 'sd-sc-warn' && node.children[0].includes('Meta'))
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'MacIntel' } })
    const { find, settings } = dialog()
    const option = find(node => node.role === 'switch')
    assert.equal(option.checked, false)
    option.onChange({ target: { checked: true } })
    assert.equal(settings['terminal.optionAsAlt'], true)
    assert.match(render(), /立即生效.*新建或重连终端时生效/)
    setLanguage('en')
    const html = render()
    assert.match(html, /Cmd\+F/)
    assert.match(html, /Use Option as Alt/)
    assert.doesNotMatch(html, /[一-龥]/)
  } finally {
    setLanguage('zh-CN')
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete globalThis.navigator
  }
})
