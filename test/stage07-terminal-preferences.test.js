import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_SETTINGS } from '../src/shared/settings.js'
import { setLanguage } from '../src/client/i18n.js'
import { BUILTIN_THEMES, resolveTerminalTheme } from '../src/client/terminal-display.js'
import { installedMonospaceFonts, TerminalPreferences } from '../src/client/terminal-preferences.js'

// Exercise input handlers with the same controlled draft that SettingsDialog owns.
function dialog(overrides = {}) {
  const settings = { ...DEFAULT_SETTINGS, displayTheme: 'dark', ...overrides }
  const patches = [], states = []
  let cursor, nodes
  const R = { useState(initial) {
    const i = cursor++
    if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
    return [states[i], next => { states[i] = next }]
  } }
  function h(type, props, ...children) {
    if (typeof type === 'function') return type(props)
    const node = { type, ...props, children: children.flat() }
    nodes.push(node)
    return node
  }
  function find(attr, value) {
    cursor = 0; nodes = []
    TerminalPreferences({ h, R, settings, onChange: patch => { patches.push(patch); Object.assign(settings, patch) } })
    const result = nodes.find(node => node[attr] === value)
    assert.ok(result, `${attr}=${value}`)
    return result
  }
  return { settings, patches, find, control: name => find('id', 'sd-control-terminal.' + name) }
}

test('TERM-07: suggest only present, equal-advance faces and support blocked metrics', () => {
  const context = { measureText(text) {
    return { width: this.font.includes('Consolas') ? 64 : text.startsWith('W') ? 90 : 40 }
  } }
  assert.deepEqual(installedMonospaceFonts({ createElement: () => ({ getContext: () => context }) }), ['Consolas'])
  assert.deepEqual(installedMonospaceFonts({ createElement() { throw Error('blocked') } }), [])
  assert.deepEqual(installedMonospaceFonts(undefined), [])
})

test('TERM-07: invalid input reaches the parent; comparison is local; reset only affects typography', () => {
  const { patches, settings, control, find } = dialog({ 'terminal.theme': 'graphite' })
  const change = (key, value) => control(key).onChange({ target: { value } })
  change('fontSize', '')
  assert.deepEqual(patches.at(-1), { 'terminal.fontSize': '' })
  assert.equal(control('fontSize')['aria-invalid'], true)
  change('lineHeight', '2.1')
  assert.equal(control('lineHeight')['aria-invalid'], true)
  change('fontSize', '18.5'); change('lineHeight', '1.15'); change('fontWeight', '600')
  change('fontFamily', 'Fira Code, Menlo')
  control('ligatures').onChange({ target: { checked: true } })
  const before = patches.length, style = find('aria-label', '字体预览').style
  assert.equal(style.fontSize, '18.5px')
  assert.equal(style.fontWeight, 600)
  assert.match(style.fontFamily, /Fira Code.*Menlo/)
  assert.notEqual(style.fontVariantLigatures, 'none')
  find('aria-pressed', false).onClick()
  assert.equal(find('aria-label', '默认排版预览').style.fontSize, '13.5px')
  assert.equal(patches.length, before)
  find('aria-label', '恢复默认字体与排版').onClick()
  assert.deepEqual(settings, { ...DEFAULT_SETTINGS, displayTheme: 'dark', 'terminal.theme': 'graphite' })
})

test('TERM-08: custom search, fixed theme, appearance-only previews and independent reset', () => {
  const custom = { ...BUILTIN_THEMES[1], name: 'Spring Lake', id: 'user:spring.ghostty' }
  const { patches, settings, find, control } = dialog({ userThemes: [custom], 'terminal.fontSize': 16 })
  const pick = id => find('value', id).onChange()
  find('type', 'search').onChange({ target: { value: '  LAke ' } })
  assert.equal(find('role', 'radiogroup').children.length, 1)
  pick(custom.id)
  assert.deepEqual(patches, [{ 'terminal.theme': custom.id }])
  const toggle = checked => control('followAppearance').onChange({ target: { checked } })
  toggle(true)
  pick('midnight')
  control('lightTheme').onClick()
  assert.deepEqual(patches.at(-1), { 'terminal.darkTheme': 'midnight' })
  pick('paper')
  assert.deepEqual(patches.at(-1), { 'terminal.lightTheme': 'paper' })
  assert.equal(resolveTerminalTheme(settings).id, 'midnight')
  const paper = BUILTIN_THEMES.find(item => item.id === 'paper')
  assert.equal(find('aria-label', '配色预览').style.background, paper.background)
  assert.deepEqual(find('className', 'sd-tp-ansi').children.map(s => s.style.backgroundColor), paper.palette)
  toggle(false)
  assert.equal(resolveTerminalTheme(settings).id, custom.id)
  settings.userThemes = []
  assert.equal(find('aria-label', '配色预览').style.background, BUILTIN_THEMES[0].background)
  find('aria-label', '恢复默认配色').onClick()
  assert.deepEqual(settings, { ...DEFAULT_SETTINGS, displayTheme: 'dark', userThemes: [], 'terminal.fontSize': 16 })
})

test('TERM-07/08: English SSR exposes disabled controls during save and localized preview labels', () => {
  setLanguage('en')
  try {
    const h = React.createElement
    const html = renderToStaticMarkup(h(TerminalPreferences, { h, R: React, settings: DEFAULT_SETTINGS, saving: true, onChange() {} }))
    assert.match(html, /<fieldset[^>]*disabled/)
    assert.match(html, /Font preview/)
    assert.match(html, /Search themes/)
    assert.match(html, /Restore color defaults/)
    assert.equal(html.match(/type="radio"/g).length, BUILTIN_THEMES.length)
    assert.equal(html.match(/role="img"/g).length, 16)
  } finally { setLanguage('zh-CN') }
})
