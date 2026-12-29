import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createEmulator } from '../src/client/terminal-core.js'
import { TerminalPanel } from '../src/client/terminal-view.js'
import { getLanguage, setLanguage } from '../src/client/i18n.js'

const h = React.createElement
const render = props => renderToStaticMarkup(h(TerminalPanel, { h, R: React, ...props }))
// SSR does not open an SSH stream. Seed just its open state to render the live controls.
function pane(text) {
  const screen = createEmulator({ cols: 80, rows: 3 })
  screen.write(text)
  return {
    R: { ...React, useState: initial => React.useState(initial === 'idle' ? 'open' : initial) },
    activeSession: { sessionId: 's1', status: 'connected' },
    screenCache: { screen, channel: { sessionId: 's1', emulator: screen, cursorShape: 'bar' } },
  }
}

test('SET-03: 终端默认不跟随；开关只改变屏幕属性，保留缓存、光标与显式颜色', () => {
  const props = pane('\x1b[31;44mANSI\x1b[0;7mINV\x1b[0;38;2;17;34;51;48;5;196mRGB')
  const { channel, screen } = props.screenCache
  const before = screen.snapshot({ fixedCells: true })
  const settings = Object.freeze({ 'terminal.themeId': 'custom', 'terminal.colors': Object.freeze({ red: '#aa0011' }) })
  const original = render({ ...props, settings })
  assert.match(original, /data-follow-appearance="false"/)
  assert.match(original, /data-cursor-shape="bar"/)
  assert.match(original, /class="xd-term-cursor"/)
  assert.ok(original.includes('color:var(--xd-fg-red, #ff6b6b);background-color:var(--xd-bg-blue, #79c0ff)'))
  assert.ok(original.includes('color:var(--xd-bg, #06131c);background-color:var(--xd-fg, #cfe3ec)'))
  assert.ok(original.includes('color:#112233;background-color:#ff0000'))
  const following = render({ ...props, settings: Object.freeze({ ...settings, 'terminal.followAppearance': true }) })
  assert.equal(following, original.replace('data-follow-appearance="false"', 'data-follow-appearance="true"'))
  assert.equal(render({ ...props, settings: { ...settings, 'terminal.followAppearance': false } }), original)
  assert.equal(props.screenCache.channel, channel)
  assert.equal(channel.emulator, screen)
  assert.deepEqual(screen.snapshot({ fixedCells: true }), before)
})

// WCAG relative luminance for the #rgb / #rrggbb palette entries.
function luminance(hex) {
  const rgb = hex.slice(1).replace(/^(.)(.)(.)$/, '$1$1$2$2$3$3').match(/../g)
  const [r, g, b] = rgb.map(channel => {
    const value = parseInt(channel, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

test('SET-03: 亮色输出需要浅色外观与终端跟随同时开启，默认、ANSI、选区和光标配色完整', () => {
  const css = readFileSync(new URL('../src/client/terminal-theme.css', import.meta.url), 'utf8')
  const palette = css.match(/\.sd-root\[data-theme="light"\] \.xd-term-screen\[data-follow-appearance="true"\]\s*\{([^}]+)\}/)?.[1]
  assert.ok(palette, 'light terminal palette must be opt-in')
  const colors = Object.fromEntries(Array.from(palette.matchAll(/--xd-([a-z-]+):\s*([^;]+);/g), ([, name, value]) => [name, value]))
  const checkContrast = (fg, bg, minimum = 4.5) => {
    assert.ok(colors[fg] && colors[bg], `${fg} / ${bg}`)
    const a = luminance(colors[fg]), b = luminance(colors[bg])
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    assert.ok(ratio >= minimum, `${fg} / ${bg}: ${ratio}`)
  }
  const tones = ['', '-black', '-red', '-green', '-yellow', '-blue', '-magenta', '-cyan', '-white']
  for (const fg of tones) for (const bg of tones) checkContrast('fg' + fg, 'bg' + bg)
  checkContrast('selection-fg', 'selection-bg')
  checkContrast('cursor', 'bg', 3)
  assert.ok(colors['cursor-block'])
})

test('SET-02: 终端空态、操作和无障碍标签切换语言，保留主机名、输出和服务器错误', ctx => {
  const previous = getLanguage()
  ctx.after(() => setLanguage(previous))
  const props = pane('发送')
  setLanguage('en')
  assert.match(render({}), /aria-label="Terminal status"/)
  const live = render(props)
  assert.match(live, /aria-label="Interactive terminal output"/)
  assert.match(live, /aria-label="Terminal keyboard input[^"]*F6/)
  assert.match(live, /aria-label="Command input"/)
  assert.match(live, />Send<\/button>/)
  assert.ok(live.includes('>发</span>') && live.includes('>送</span>'))
  const failed = render({ activeSession: { status: 'failed', title: '重新连接', hostId: 'h', error: '服务器：拒绝访问 {0}' }, onReconnect() {} })
  assert.match(failed, /class="xd-term-title">重新连接</)
  assert.ok(failed.includes('Connection failed: 服务器：拒绝访问 {0}'))
  assert.match(failed, />Reconnect<\/button>/)
  setLanguage('zh-CN')
  assert.match(render(props), /aria-label="交互式终端输出"/)
  assert.match(render({}), /从服务器列表选择主机，或按 Ctrl\+Shift\+K 搜索。/)
})
