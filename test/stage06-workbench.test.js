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
const base = () => ({ ...t.DEFAULT_LAYOUT, slots: { ...t.DEFAULT_SLOTS } })

test('Stage 06: default layout, slot whitelist and four presets are canonical', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(t.DEFAULT_LAYOUT)), DEFAULT_LAYOUT)
  for (const width of [null, 280, 460, 830, 960]) {
    const layout = validateLayout({ ...DEFAULT_LAYOUT, toolsDockWidth: width })
    assert.equal(t.normalizeBootstrap({ layout: { value: layout } }).layout.value.toolsDockWidth, width)
  }
  for (const width of [0, 279, 961, 'auto', false]) {
    assert.throws(() => validateLayout({ toolsDockWidth: width }), { code: 'INVALID_LAYOUT' })
  }
  assert.deepEqual({ ...t.DEFAULT_LAYOUT.slots }, { monitor: 'lb', sessions: 'lt', tools: 'rt' })
  for (const key of ['toolsCollapsed','dockHidden']) assert.equal(t.DEFAULT_LAYOUT[key], false)
  assert.equal(t.DEFAULT_LAYOUT.toolsDockWidth, null)
  assert.equal(t.matchPreset(base()).id, 'tools-right')
  assert.equal(t.DEFAULT_LAYOUT.toolsSavedHeight, 300)
  assert.deepEqual([...t.SLOT_IDS], ['lt','lb','rt','rb','bottom'])
  assert.deepEqual([...t.BLOCK_SLOTS.monitor], ['lt','lb','rt','rb'])
  assert.deepEqual([...t.BLOCK_SLOTS.sessions], ['lt','lb','rt','rb'])
  assert.deepEqual([...t.BLOCK_SLOTS.tools], ['bottom','rt','rb'])
  assert.deepEqual([...t.LAYOUT_PRESETS].map(p => p.label), ['面板在下','会话列表在上','面板在右','监控在右'])
  const expected = [{ monitor:'lt', sessions:'lb', tools:'bottom' }, { monitor:'lb', sessions:'lt', tools:'bottom' }, { monitor:'lb', sessions:'lt', tools:'rt' }, { monitor:'rt', sessions:'lt', tools:'bottom' }]
  t.LAYOUT_PRESETS.forEach((preset, index) => {
    assert.deepEqual({ ...preset.slots }, expected[index])
    assert.equal(t.validSlots(preset.slots), true)
    assert.equal(t.matchPreset({ slots: preset.slots }).id, preset.id)
    for (const other of t.LAYOUT_PRESETS) if (other !== preset) assert.notDeepEqual(preset.slots, other.slots)
  })
  assert.equal(t.validSlots({ monitor:'lt', sessions:'lt', tools:'bottom' }), false)
  assert.equal(t.validSlots({ monitor:'bottom', sessions:'lb', tools:'rt' }), false)
  assert.equal(t.validSlots({ monitor:'lt', sessions:'lb', tools:'lt' }), false)
  assert.equal(t.validSlots({ monitor:'lt', sessions:'lb', tools:'bottom', extra:'rt' }), false)
  assert.equal(t.validSlots(null), false)
  assert.deepEqual({ ...t.normalizeSlots({ monitor:'rt', sessions:'lt', tools:'rt' }) }, { ...t.DEFAULT_SLOTS })
  assert.equal(t.matchPreset({ slots: { monitor:'lt', sessions:'lb', tools:'rt' } }), null)
})

test('Stage 06: missing slots use the default right dock regardless of terminal height', () => {
  const partial = { terminalHeight: 500 }
  for (const layout of [validateLayout(partial), t.normalizeBootstrap({ layout: { value: partial } }).layout.value, t.sanitizeLayout(partial)]) {
    assert.deepEqual({ ...layout.slots }, DEFAULT_LAYOUT.slots)
    assert.equal(layout.terminalHeight, 500)
    assert.equal(t.matchPreset(layout).id, 'tools-right')
  }
})

test('Stage 06: moveBlock rejects illegal targets, swaps occupants and evicts to first legal free slot', () => {
  for (const block of ['monitor','sessions']) assert.equal(t.moveBlock(base(), block, 'bottom').ok, false)
  for (const target of ['lt','lb']) assert.equal(t.moveBlock(base(), 'tools', target).ok, false)
  assert.equal(t.moveBlock(base(), 'monitor', 'nope').ok, false)
  assert.equal(t.moveBlock(base(), 'unknown', 'lt').ok, false)
  const same = t.moveBlock(base(), 'monitor', 'lb')
  assert.deepEqual({ ok: same.ok, changed: same.changed }, { ok: true, changed: false })
  const empty = t.moveBlock(base(), 'monitor', 'rb')
  assert.equal(empty.ok, true)
  assert.deepEqual({ ...empty.slots }, { monitor:'rb', sessions:'lt', tools:'rt' })
  assert.equal(Object.values(empty.slots).length, 3)
  const swapped = t.moveBlock(base(), 'sessions', 'lb')
  assert.equal(swapped.swapped, 'monitor')
  assert.deepEqual({ ...swapped.slots }, { monitor:'lt', sessions:'lb', tools:'rt' })
  const evicted = t.moveBlock({ ...base(), slots: { monitor:'lt', sessions:'rt', tools:'bottom' } }, 'tools', 'rt')
  assert.equal(evicted.evicted, 'sessions')
  assert.equal(evicted.evictedTo, 'lb')
  assert.deepEqual({ ...evicted.slots }, { monitor:'lt', sessions:'lb', tools:'rt' })
  assert.equal(new Set(Object.values(evicted.slots)).size, 3)
  const monitorEvicted = t.moveBlock({ ...base(), slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 'monitor', 'rt')
  assert.equal(monitorEvicted.evicted, 'tools')
  assert.equal(monitorEvicted.evictedTo, 'rb')
  assert.deepEqual({ ...monitorEvicted.slots }, { monitor:'rt', sessions:'lb', tools:'rb' })
  // Every legal destination is reachable from the default layout.
  for (const block of ['monitor','sessions','tools']) {
    for (const slot of t.BLOCK_SLOTS[block]) {
      const result = t.moveBlock(base(), block, slot)
      assert.equal(result.ok, true, `${block} -> ${slot}`)
      assert.equal(new Set(Object.values(result.slots)).size, 3, `${block} -> ${slot} leaves no duplicate slot`)
      assert.equal(t.BLOCK_SLOTS.tools.includes(result.slots.tools), true, `${block} -> ${slot} keeps tools legal`)
    }
  }
  const packed = t.moveBlock({ ...base(), slots: { monitor:'rt', sessions:'rb', tools:'bottom' } }, 'tools', 'rt')
  // rt occupied by monitor (cannot bottom); lb is free, so monitor moves to lb and tools takes rt
  assert.equal(packed.ok, true)
  assert.equal(packed.evicted, 'monitor')
  assert.equal(packed.evictedTo, 'lt')
})

test('Stage 06: sanitizeLayout keeps only known fields and clamps/repairs each independently', () => {
  const raw = { ...t.DEFAULT_LAYOUT, leftWidth: 999, rightWidth: 10, monitorHeight: 'bad', terminalHeight: 1700, activeTool: 'alien', slots: { monitor:'rt', sessions:'rt', tools:'bottom' }, toolsCollapsed: 'yes', toolsSavedHeight: 10, toolsDockWidth: 4000, dockHidden: 1, injected: true }
  const clean = t.sanitizeLayout(raw)
  assert.deepEqual(Object.keys(clean).sort(), Object.keys(t.DEFAULT_LAYOUT).sort())
  assert.equal(clean.leftWidth, 420)
  assert.equal(clean.rightWidth, 420)
  assert.equal(clean.monitorHeight, 190)
  assert.equal(clean.terminalHeight, 1600)
  assert.equal(clean.activeTool, 'files')
  assert.deepEqual({ ...clean.slots }, { ...t.DEFAULT_SLOTS })
  assert.equal(clean.toolsCollapsed, false)
  assert.equal(clean.toolsSavedHeight, 300)
  assert.equal(clean.toolsDockWidth, 960)
  assert.equal(clean.dockHidden, false)
  assert.equal(Object.hasOwn(clean, 'injected'), false)
  const good = { ...t.DEFAULT_LAYOUT, rightWidth: 700, activeTool: 'network', slots: { monitor:'rt', sessions:'lb', tools:'bottom' }, toolsCollapsed: true, toolsSavedHeight: 512, toolsDockWidth: 600, dockHidden: true }
  const goodClean = t.sanitizeLayout(good)
  assert.deepEqual(Object.keys(goodClean).sort(), Object.keys(t.DEFAULT_LAYOUT).sort())
  for (const key of ['leftWidth','rightWidth','monitorHeight','terminalHeight','activeTool','toolsCollapsed','toolsSavedHeight','toolsDockWidth','dockHidden']) assert.equal(goodClean[key], good[key])
  assert.deepEqual({ ...goodClean.slots }, { monitor:'rt', sessions:'lb', tools:'bottom' })
})

test('Stage 06: automatic dock shares the workspace; saved widths override it', () => {
  for (const [width, expected] of [[1106, 460], [1440, 490], [1920, 690], [2260, 830], [2800, 830]]) {
    const plan = t.solveLayout(base(), width, 900)
    assert.equal(plan.dockWidth, expected)
    assert.equal(plan.mainRows, 'minmax(0,1fr)')
    assert.ok(width - plan.leftWidth - 32 - expected >= 300)
  }
  const saved = { ...base(), toolsDockWidth: 580 }
  assert.equal(t.solveLayout(saved, 1920, 900).dockWidth, 580)
  assert.equal(t.solveLayout(saved, 1050, 900).dockWidth, 438)
  assert.equal(t.solveLayout(saved, 1920, 900).dockWidth, 580)
  assert.equal(t.sanitizeLayout(base()).toolsDockWidth, null)
})

test('Stage 06: solveLayout keeps bottom preset geometry and lays out docked, hidden, collapsed and stacked states', () => {
  const layout = { ...base(), slots: t.LAYOUT_PRESETS.find(p => p.id === 'blueprint').slots, terminalHeight: 380, toolsDockWidth: 460 }
  const bottom = t.solveLayout(layout, 1360, 760)
  assert.equal(bottom.stacked, false)
  assert.equal(bottom.leftWidth, layout.leftWidth)
  assert.equal(bottom.columns, `${layout.leftWidth}px 10px minmax(0,1fr)`)
  assert.equal(bottom.hasLeft, true)
  assert.equal(bottom.dockPresent, false)
  assert.deepEqual([...bottom.leftBlocks], ['monitor','sessions'])
  assert.equal(bottom.bottomTools, true)
  assert.equal(bottom.mainRows, '380px 10px minmax(0,1fr)')
  const collapsed = t.solveLayout({ ...layout, toolsCollapsed: true }, 1360, 760)
  assert.equal(collapsed.mainRows, 'minmax(0,1fr) auto')
  assert.equal(collapsed.terminalHeight, 380)
  const docked = t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 1360, 760)
  assert.equal(docked.dockPresent, true)
  assert.equal(docked.dockVisible, true)
  assert.equal(docked.dockWidth, 460)
  assert.deepEqual([...docked.dockBlocks], ['tools'])
  assert.equal(docked.hasLeft, true)
  assert.equal(docked.dockRows, 'minmax(300px,1fr)')
  assert.equal(docked.mainRows, 'minmax(0,1fr)')
  assert.equal(docked.columns, '280px 10px minmax(0,1fr) 10px 460px')
  const wide = t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 1700, 760)
  assert.equal(wide.dockWidth, 460, 'dock keeps its default width when viewport grows; terminal takes the extra width')
  assert.ok(wide.columns.includes('minmax(0,1fr) 10px 460px'))
  const tight = t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 1050, 760)
  assert.ok(tight.dockWidth < 460 && tight.dockWidth >= 420, 'the dock yields space to the terminal once the terminal reaches its minimum')
  const floor = t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 992, 760)
  assert.equal(floor.stacked, false)
  assert.equal(floor.dockWidth, 420, 'dock tool minimum is the active tool lower bound')
  assert.equal(t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 991, 760).stacked, true)
  const hidden = t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' }, dockHidden: true }, 1360, 760)
  assert.equal(hidden.dockHidden, true)
  assert.equal(hidden.dockVisible, false)
  assert.ok(hidden.columns.endsWith('40px'))
  assert.equal(hidden.columns, '280px 10px minmax(0,1fr) 40px')
  const monitorRight = t.solveLayout({ ...layout, slots: { monitor:'rt', sessions:'lt', tools:'bottom' } }, 1360, 760)
  assert.deepEqual([...monitorRight.leftBlocks], ['sessions'])
  assert.deepEqual([...monitorRight.dockBlocks], ['monitor'])
  assert.equal(monitorRight.dockWidth, 460)
  assert.equal(monitorRight.dockRows, monitorRight.dockMonitorHeight + 'px')
  const stacked = t.solveLayout({ ...layout, slots: { monitor:'lt', sessions:'lb', tools:'rt' } }, 900, 760)
  assert.equal(stacked.stacked, true)
  const noLeft = t.solveLayout({ ...layout, slots: { monitor:'rt', sessions:'rb', tools:'bottom' } }, 1360, 760)
  assert.equal(noLeft.hasLeft, false)
  assert.equal(noLeft.columns, 'minmax(0,1fr) 10px 460px')
  assert.equal(noLeft.leftBlocks.length, 0)
  assert.equal(noLeft.dockBlocks.length, 2)
  // both dock blocks: sizing rows reserve monitor height/separator and leave the rest to sessions or tools
  const both = t.solveLayout({ ...layout, slots: { monitor:'rt', sessions:'rb', tools:'bottom' } }, 1360, 760)
  assert.equal(both.dockRows, both.dockMonitorHeight + 'px 10px minmax(140px,1fr)')
})
