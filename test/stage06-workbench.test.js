import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { DEFAULT_LAYOUT, validateLayout } from '../src/host/storage.js'

function browserModule(storage) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const window = { localStorage: storage, __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(source, { window })
  const React = { createElement() {}, useState() {}, useEffect() {}, useRef() {}, useMemo() {}, useCallback() {} }
  return registration.factory(() => React)
}

const t = browserModule(undefined).__test
const base = () => ({ ...t.DEFAULT_LAYOUT })

test('Quiet Harbor: client, store and tools share one compact layout contract', () => {
  assert.deepEqual(base(), DEFAULT_LAYOUT)
  assert.deepEqual(validateLayout(base()), base())
  const tools = Array.from(t.TOOLS, item => item.id)
  assert.deepEqual(tools, ['files', 'transfers', 'processes', 'network', 'commands'])
  for (const activeTool of tools) {
    const saved = { ...base(), activeTool, leftHidden:true, dockHidden:true }
    assert.deepEqual({ ...t.sanitizeLayout(saved) }, validateLayout(saved))
  }
  assert.throws(() => validateLayout({ ...base(), slots:{} }))
  assert.deepEqual({ ...t.sanitizeLayout({ slots:{ tools:'bottom' }, activeTool:'tunnels', dockHidden:'false' }) }, base())
})

test('Quiet Harbor: stored preferences are validated independently', () => {
  assert.deepEqual({ ...t.sanitizeLayout(null) }, base())
  assert.deepEqual({ ...t.sanitizeLayout({ leftWidth:123, dockWidth:999, terminalHeight:5000, leftHidden:true }) },
    { ...base(), leftWidth:180, dockWidth:640, terminalHeight:1600, leftHidden:true })
  for (const bad of [NaN, Infinity, '300', null, false, 233.5]) {
    assert.deepEqual({ ...t.sanitizeLayout({ leftWidth:bad, dockWidth:bad, terminalHeight:bad }) }, base())
  }
})

test('Quiet Harbor: breakpoints are measured against the panel, without mutating saved widths', () => {
  const saved = Object.freeze({ ...base(), leftWidth:360, dockWidth:640 })
  for (const [width, mode, left, visible] of [[1280,'wide',true,true], [1279,'regular',true,false], [960,'regular',true,false], [959,'compact',false,false], [640,'compact',false,false], [639,'single',false,false]]) {
    const state = t.solveLayout(saved, width, 800)
    assert.equal(state.mode, mode)
    assert.equal(state.left, left)
    assert.equal(state.showTool, visible)
    assert.equal(state.showTerminal, true)
    assert.equal(state.rail, mode !== 'single')
    const opened = t.solveLayout(saved, width, 800, { peek:true, drawer:true })
    assert.equal(opened.left, true)
    assert.equal(opened.showTool, true)
    assert.equal(opened.bottom, mode === 'compact')
    assert.equal(opened.showTerminal, mode !== 'single')
  }
})

test('Quiet Harbor: preserve usable terminal geometry under extreme preferences', () => {
  for (let w = 960; w <= 2000; w += 5) {
    const s = t.solveLayout({ ...base(), leftWidth:360, dockWidth:640 }, w, 760, { peek:true })
    assert.ok(s.side && !s.bottom)
    assert.ok(w - s.leftWidth - s.dockWidth - 12 - t.DOCK_STRIP_WIDTH >= 350)
  }
  for (let h = 420; h <= 900; h += 30) {
    const s = t.solveLayout({ ...base(), terminalHeight:1600 }, 720, h, { peek:true })
    assert.ok(s.bottom && !s.side && h - s.terminalHeight - 6 >= 210)
  }
  const short = t.solveLayout(base(), 740, 360, { peek:true })
  assert.ok(short.showTool && !short.showTerminal && !short.bottom)
})

test('Quiet Harbor: fullscreen, expanded tools and the two independently hidden bars', () => {
  const hidden = t.solveLayout({ ...base(), dockHidden:true, leftHidden:true }, 1400, 750)
  assert.ok(!hidden.left && !hidden.showTool && hidden.rail && hidden.showTerminal)
  for (const width of [420, 800, 1150, 1800]) {
    const full = t.solveLayout(base(), width, 800, { fullscreen:true, peek:true, drawer:true })
    assert.ok(full.showTerminal && !full.left && !full.rail && !full.showTool)
    const expanded = t.solveLayout(base(), width, 800, { maximized:true })
    assert.ok(expanded.showTool && !expanded.showTerminal && !expanded.side && !expanded.bottom)
  }
})
