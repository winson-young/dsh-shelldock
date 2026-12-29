import test from 'node:test'
import assert from 'node:assert/strict'
import { BUILTIN_THEMES, fontStack, resolveTerminalTheme, terminalDisplayStyle } from '../src/client/terminal-display.js'

test('TERM-07: accept individual names only and leave a usable monospace fallback', () => {
  const defaults = '"JetBrains Mono", "Cascadia Mono", "Consolas", "Menlo", "DejaVu Sans Mono", monospace'
  assert.equal(fontStack(''), defaults)
  assert.equal(fontStack(null), defaults)
  assert.equal(fontStack('Missing, "思源等宽", missing, monospace'), '"Missing", "思源等宽", ' + defaults)
  assert.equal(fontStack('url(x), Fira Code, var(--a), a;b, Bad"Font, <script>'), '"Fira Code", ' + defaults)
  assert.equal(fontStack("'Menlo', Menlo").match(/Menlo/g).length, 1)
})

test('TERM-07: natural line height, zoom boundaries and invalid drafts', () => {
  const base = terminalDisplayStyle()
  assert.equal(base.fontSize, '13.5px')
  assert.equal(base.fontWeight, 400)
  assert.equal(base.fontVariantLigatures, 'none')
  assert.equal(base.lineHeight, 'normal')
  assert.equal(base['--xd-line-height'], '1lh')
  assert.ok(base['--xd-line-step'].includes('1lh * 1)'))
  assert.deepEqual(terminalDisplayStyle({
    'terminal.fontWeight': 800, 'terminal.fontSize': 49, 'terminal.lineHeight': 0.79, 'terminal.ligatures': 'true',
  }, Infinity), base)
  const prefs = { 'terminal.fontSize': 16, 'terminal.fontWeight': 300, 'terminal.lineHeight': 1.2, 'terminal.ligatures': true }
  const custom = terminalDisplayStyle(prefs, -1)
  assert.equal(custom.fontSize, '15px')
  assert.equal(custom.fontWeight, 300)
  assert.ok(custom['--xd-line-step'].includes('1lh * 1.2)'))
  assert.match(custom.fontVariantLigatures, /contextual/)
  assert.equal(terminalDisplayStyle(prefs, -50).fontSize, '6px')
  assert.equal(terminalDisplayStyle(prefs, 50).fontSize, '48px')
  assert.equal(terminalDisplayStyle({ ...prefs, 'terminal.theme': 'paper' }, -1).fontSize, custom.fontSize)
})

test('TERM-08: following, previewing and returning to a fixed choice are independent', () => {
  const fixed = Object.freeze({ 'terminal.theme': 'midnight', 'terminal.lightTheme': 'paper', 'terminal.darkTheme': 'deep-ocean' })
  const follow = Object.freeze({ ...fixed, 'terminal.followAppearance': true, displayTheme: 'dark' })
  assert.equal(resolveTerminalTheme(follow).id, 'deep-ocean')
  assert.equal(resolveTerminalTheme({ ...follow, displayTheme: 'light' }).id, 'paper')
  assert.equal(resolveTerminalTheme({ ...follow, 'terminal.followAppearance': false }).id, 'midnight')
  assert.equal(resolveTerminalTheme({ displayTheme: 'light' }).id, 'quiet-harbor-dark')
  assert.equal(resolveTerminalTheme({ ...follow, 'terminal.darkTheme': 'removed' }).id, 'quiet-harbor-dark')
})

test('TERM-08: imported colors remain exact; missing and malformed files use appearance defaults', () => {
  const theme = { ...BUILTIN_THEMES[2], name: 'Custom', id: 'user:sample' }
  const settings = { 'terminal.followAppearance': true, displayTheme: 'light', 'terminal.lightTheme': theme.id }
  const style = terminalDisplayStyle({ ...settings, userThemes: [theme] })
  assert.equal(style.colorScheme, 'dark')
  assert.equal(style['--xd-bg-bright-red'], theme.palette[9])
  assert.equal(style['--xd-fg-bright-red'], theme.palette[9])
  for (const userThemes of [[], [null], [{ ...theme, palette: [] }], [{ ...theme, background: 'url(x)' }]]) {
    assert.equal(resolveTerminalTheme({ ...settings, userThemes }).id, 'quiet-harbor-light')
  }
})

function luminance(hex) {
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const value = parseInt(pair, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

test('TERM-08: all six built-ins keep text, ANSI pairs, focus, find and selection legible', () => {
  assert.deepEqual(BUILTIN_THEMES.map(t => t.id), ['quiet-harbor-dark', 'quiet-harbor-light', 'midnight', 'deep-ocean', 'graphite', 'paper'])
  const tones = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
  const names = [...tones, ...tones.map(name => 'bright-' + name)]
  for (const theme of BUILTIN_THEMES) {
    const style = terminalDisplayStyle({ 'terminal.theme': theme.id })
    const contrast = (fg, bg, min = 4.5) => {
      const a = luminance(fg), b = luminance(bg)
      assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= min, `${theme.name}: ${fg} on ${bg}`)
    }
    assert.equal(new Set(theme.palette).size, 16)
    assert.deepEqual(names.map(n => style[`--xd-fg-${n}`]), theme.palette)
    for (const fg of [style.color, ...theme.palette]) {
      for (const bg of [style.background, ...names.map(n => style[`--xd-bg-${n}`])]) contrast(fg, bg)
    }
    contrast(style['--sd-focus'], style.background, 3)
    contrast(style['--xd-cursor'], style.background, 3)
    for (const key of ['selection', 'hit', 'current']) contrast(style[`--xd-${key}-fg`], style[`--xd-${key}-bg`])
  }
})
