import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { SETTINGS, SETTINGS_GROUPS, DEFAULT_SETTINGS, validateSettingsPatch, sanitizePersistedSettings, SettingsValidationError } from '../src/shared/settings.js'

test('settings inventory: 6 groups, 17 canonical items and frozen defaults', () => {
  assert.deepEqual(SETTINGS_GROUPS.map(g => g.id), ['general', 'layout', 'terminal', 'transfer', 'monitor', 'sync'])
  assert.equal(SETTINGS.length, 17)
  assert.equal(Object.keys(DEFAULT_SETTINGS).length, 17)
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS))
  for (const item of SETTINGS) assert.ok(SETTINGS_GROUPS.some(g => g.id === item.group))
})

test('patch validation is atomic and rejects unknown keys and bad types', () => {
  const next = validateSettingsPatch({ 'terminal.copyOnSelect': true, 'monitor.refreshMs': 5000 })
  assert.equal(next['terminal.copyOnSelect'], true)
  assert.equal(next['monitor.refreshMs'], 5000)
  assert.equal(DEFAULT_SETTINGS['terminal.copyOnSelect'], false)
  for (const bad of [{ 'general.language': 'fr' }, { 'monitor.refreshMs': 3000 }, { 'monitor.refreshMs': '2000' }, { 'layout.showGrid': 1 }, { 'no.such': true }, { 'terminal.copyOnSelect': true, 'general.language': 'xx' }]) {
    assert.throws(() => validateSettingsPatch(bad), SettingsValidationError)
  }
  const all = Object.fromEntries(SETTINGS.map(item => [item.key, item.defaultValue]))
  assert.deepEqual(validateSettingsPatch(all), all)
  assert.throws(() => validateSettingsPatch({}), e => e.code === 'EMPTY_PATCH')
  assert.throws(() => validateSettingsPatch({ 'monitor.refreshMs': 2000, 'bad.key': 1 }), e => e.code === 'UNKNOWN_SETTING')
})

test('persisted settings recover each bad value independently with warnings', () => {
  const { value, warnings } = sanitizePersistedSettings({ ...DEFAULT_SETTINGS, 'general.language': 'broken', 'monitor.refreshMs': 999, 'layout.showGrid': false, 'alien.key': 3 })
  assert.equal(value['general.language'], 'zh-CN')
  assert.equal(value['monitor.refreshMs'], 2000)
  assert.equal(value['layout.showGrid'], false)
  assert.ok(warnings.length >= 3)
  assert.deepEqual(sanitizePersistedSettings(null).value, DEFAULT_SETTINGS)
})

test('browser table matches canonical settings and pure policies behave predictably', async () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(source, { window })
  assert.equal(registration.id, '@local/shelldock')
  const React = { createElement() {}, useState() {}, useEffect() {}, useRef() {}, useMemo() {}, useCallback() {} }
  const module = registration.factory(() => React)
  assert.deepEqual([...module.inject], ['slots', 'layout'])
  assert.equal(module.__test.PANEL_ID, 'shelldock')
  assert.deepEqual({ ...module.__test.DEFAULT_SETTINGS }, DEFAULT_SETTINGS)
  const simpleMeta = list => JSON.parse(JSON.stringify(list.map(({ key, group, defaultValue, type, choices }) => ({ key, group, defaultValue, type, ...(choices ? { choices: [...choices] } : {}) }))))
  assert.deepEqual(simpleMeta(module.__test.SETTINGS_META), simpleMeta(SETTINGS))
  const t = module.__test
  assert.equal(t.shouldActivateNewTab(DEFAULT_SETTINGS, []), true)
  assert.equal(t.shouldActivateNewTab({ 'layout.autoSelectNewTab': false }, []), true)
  assert.equal(t.shouldActivateNewTab({ 'layout.autoSelectNewTab': false }, [{ id: 'a', status: 'connected' }]), false)
  assert.equal(t.shouldActivateNewTab({ 'layout.autoSelectNewTab': false }, [{ id: 'a', status: 'disconnected' }]), true)
  assert.deepEqual([...t.evaluateClose('tab', { 'layout.confirmCloseSession': false }, [{ id: 'a', status: 'connected' }], { targetId: 'a' }).targetIds], ['a'])
  assert.equal(t.evaluateClose('tab', { 'layout.confirmCloseSession': true }, [{ id: 'a', status: 'connected' }], { targetId: 'a' }).ask, true)
  assert.equal(t.evaluateClose('tab', { 'layout.confirmCloseSession': true }, [{ id: 'a', status: 'disconnected' }], { targetId: 'a' }).ask, false)
  assert.equal(t.evaluateClose('exit', { 'layout.confirmCloseWindow': true }, [{ id: 'a', status: 'connected' }]).ask, true)
  assert.equal(t.evaluateClose('window', { 'layout.confirmCloseWindow': true }, [{ id: 'a', status: 'connected' }], { trayAvailable: true, hideToTray: true }).behavior, 'hide-to-tray')
  const g = t.solveGeometry(900, { ...t.DEFAULT_LAYOUT, leftWidth: 380, rightWidth: 760 })
  assert.equal(g.stacked, false)
  assert.equal(g.leftWidth, 380)
  assert.equal(g.leftWidth + g.rightWidth, 890)
  assert.equal(t.solveGeometry(500, { ...t.DEFAULT_LAYOUT, activeTool: 'files' }).stacked, true)
  assert.equal(t.normalizeLayoutWidths({ ...t.DEFAULT_LAYOUT, activeTool: 'files', rightWidth: 300 }).rightWidth, 420)
  assert.equal(t.normalizeLayoutWidths({ ...t.DEFAULT_LAYOUT, activeTool: 'network', rightWidth: 4000 }).rightWidth, 960)
  assert.equal(t.normalizeLayoutWidths({ ...t.DEFAULT_LAYOUT, activeTool: 'tunnels', rightWidth: 10 }).rightWidth, 340)
  const normalized = t.normalizeBootstrap({ settings: { values: { 'layout.showGrid': false } }, layout: { value: { ...t.DEFAULT_LAYOUT, rightWidth: 300 } } })
  assert.equal(normalized.layout.value.rightWidth, 420)
  assert.equal(normalized.settings.values['layout.showGrid'], false)
  assert.equal(normalized.layout.value.activeTool, 'files')
})
