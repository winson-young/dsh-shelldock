import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { SETTINGS, SETTINGS_GROUPS, DEFAULT_SETTINGS, validateSettingsPatch, sanitizePersistedSettings, SettingsValidationError } from '../src/shared/settings.js'

test('settings inventory: Stage 01–09 groups and canonical items are exposed', () => {
  assert.deepEqual(SETTINGS_GROUPS.map(g => g.id), ['general', 'layout', 'terminal', 'transfer', 'monitor'])
  assert.equal(SETTINGS.length, 45)
  assert.equal(DEFAULT_SETTINGS['general.followCwd'], true)
  assert.equal(validateSettingsPatch({ 'general.followCwd': false })['general.followCwd'], false)
  assert.throws(() => validateSettingsPatch({ 'general.followCwd': 'off' }), e => e.code === 'INVALID_VALUE')
  assert.equal(SETTINGS_GROUPS.length, 5)
  assert.equal(DEFAULT_SETTINGS['editor.program'], '')
  assert.equal(DEFAULT_SETTINGS['editor.arguments'], '{file}')
  assert.equal(SETTINGS.find(item => item.key === 'editor.program').group, 'transfer')
  assert.equal(SETTINGS.find(item => item.key === 'editor.arguments').group, 'transfer')
  assert.equal(SETTINGS.find(item => item.key === 'editor.program').type, 'string')
  assert.equal(SETTINGS.find(item => item.key === 'editor.arguments').type, 'string')
  assert.equal(SETTINGS.find(item => item.key === 'editor.program').apply, 'next-open')
  assert.throws(() => validateSettingsPatch({ 'editor.program': 'x'.repeat(1025) }), e => e.code === 'INVALID_VALUE')
  assert.throws(() => validateSettingsPatch({ 'editor.arguments': 'a\0b' }), e => e.code === 'INVALID_VALUE')
  assert.equal(validateSettingsPatch({ 'editor.program': 'C:/Program Files/Editor/editor.exe' })['editor.program'], 'C:/Program Files/Editor/editor.exe')
  assert.equal(validateSettingsPatch({ 'editor.arguments': '--reuse {file} --wait' })['editor.arguments'], '--reuse {file} --wait')
  assert.equal(DEFAULT_SETTINGS['editor.debounceMs'], 500)
  const debounce = SETTINGS.find(item => item.key === 'editor.debounceMs')
  assert.deepEqual({ group: debounce.group, type: debounce.type, min: debounce.min, max: debounce.max, apply: debounce.apply }, { group: 'transfer', type: 'integer', min: 100, max: 5000, apply: 'next-open' })
  for (const ms of [100, 250, 500, 2000, 5000]) assert.equal(validateSettingsPatch({ 'editor.debounceMs': ms })['editor.debounceMs'], ms)
  for (const bad of [99, 5001, 0, -1, 250.5, NaN, Infinity, '500', null]) assert.throws(() => validateSettingsPatch({ 'editor.debounceMs': bad }), e => e.code === 'INVALID_VALUE' && e.key === 'editor.debounceMs')
  assert.equal(sanitizePersistedSettings({ 'editor.debounceMs': 99 }).value['editor.debounceMs'], 500)
  assert.equal(sanitizePersistedSettings({ 'editor.debounceMs': 250 }).value['editor.debounceMs'], 250)
  assert.equal(DEFAULT_SETTINGS['transfer.downloadDirectory'], '')
  assert.equal(DEFAULT_SETTINGS['transfer.askDownloadLocation'], false)
  assert.deepEqual(DEFAULT_SETTINGS['transfer.concurrent'], 2)
  assert.throws(() => validateSettingsPatch({ 'transfer.downloadDirectory': 'x'.repeat(1025) }), e => e.code === 'INVALID_VALUE')
  assert.throws(() => validateSettingsPatch({ 'transfer.downloadDirectory': 'a\0b' }), e => e.code === 'INVALID_VALUE')
  assert.equal(validateSettingsPatch({ 'transfer.downloadDirectory': 'D:/镜像/下载' })['transfer.downloadDirectory'], 'D:/镜像/下载')
  assert.equal(SETTINGS.find(item => item.key === 'terminal.rightClickAction').apply, 'next-terminal')
  assert.deepEqual({ ...SETTINGS.find(item => item.key === 'general.addressBarStyle'), choices: [...SETTINGS.find(item => item.key === 'general.addressBarStyle').choices] }, { key: 'general.addressBarStyle', group: 'general', label: '地址栏样式', defaultValue: 'breadcrumb', type: 'enum', choices: ['path', 'breadcrumb'], apply: 'immediate' })
  assert.equal(sanitizePersistedSettings({}).value['general.addressBarStyle'], 'breadcrumb')
  assert.equal(sanitizePersistedSettings({ 'general.addressBarStyle': 'path' }).value['general.addressBarStyle'], 'path')
  assert.equal(Object.keys(DEFAULT_SETTINGS).length, 45)
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS))
  for (const item of SETTINGS) assert.ok(SETTINGS_GROUPS.some(g => g.id === item.group))
})

test('patch validation is atomic and rejects unknown keys and bad types', () => {
  const next = validateSettingsPatch({ 'terminal.copyOnSelect': true, 'monitor.refreshMs': 5000 })
  assert.equal(next['terminal.copyOnSelect'], true)
  assert.equal(next['monitor.refreshMs'], 5000)
  assert.equal(DEFAULT_SETTINGS['terminal.copyOnSelect'], false)
  for (const bad of [{ 'terminal.cursorStyle': 'strike' }, { 'monitor.refreshMs': 3000 }, { 'monitor.refreshMs': '2000' }, { 'layout.showGrid': 1 }, { 'no.such': true }, { 'terminal.copyOnSelect': true, 'terminal.cursorStyle': 'xx' }]) {
    assert.throws(() => validateSettingsPatch(bad), SettingsValidationError)
  }
  const keepalive = SETTINGS.find(item => item.key === 'terminal.keepaliveSeconds'); assert.deepEqual({ type:keepalive.type, min:keepalive.min, max:keepalive.max }, { type:'integer', min:0, max:3600 }); for (const seconds of [0, 1, 15, 30, 60, 3599, 3600]) assert.equal(validateSettingsPatch({ 'terminal.keepaliveSeconds':seconds })['terminal.keepaliveSeconds'], seconds); for (const bad of [-1, 3601, 1.5, NaN, Infinity, '30', null]) assert.throws(() => validateSettingsPatch({ 'terminal.keepaliveSeconds':bad }), e => e.code === 'INVALID_VALUE' && e.key === 'terminal.keepaliveSeconds'); assert.equal(sanitizePersistedSettings({ 'terminal.keepaliveSeconds':3601 }).value['terminal.keepaliveSeconds'], 30); assert.equal(sanitizePersistedSettings({ 'terminal.keepaliveSeconds':0 }).value['terminal.keepaliveSeconds'], 0)
  const all = Object.fromEntries(SETTINGS.map(item => [item.key, item.defaultValue]))
  assert.deepEqual(validateSettingsPatch(all), all)
  assert.throws(() => validateSettingsPatch({}), e => e.code === 'EMPTY_PATCH')
  assert.throws(() => validateSettingsPatch({ 'monitor.refreshMs': 2000, 'bad.key': 1 }), e => e.code === 'UNKNOWN_SETTING')
})

test('persisted settings recover each bad value independently with warnings', () => {
  const { value, warnings } = sanitizePersistedSettings({ ...DEFAULT_SETTINGS, 'terminal.cursorStyle': 'broken', 'monitor.refreshMs': 999, 'layout.showGrid': false, 'alien.key': 3, 'general.unknown': 'zh-CN' })
  assert.equal(value['terminal.cursorStyle'], 'block')
  assert.equal(Object.hasOwn(value, 'general.unknown'), false)
  assert.equal(Object.hasOwn(value, 'alien.key'), false)
  assert.equal(value['monitor.refreshMs'], 2000)
  assert.equal(value['layout.showGrid'], false)
  assert.deepEqual(warnings.filter(w => w.code === 'UNKNOWN_SETTING').map(w => w.key), ['alien.key', 'general.unknown'])
  assert.deepEqual(warnings.filter(w => w.code === 'INVALID_SETTING').map(w => w.key), ['terminal.cursorStyle', 'monitor.refreshMs'])
  assert.deepEqual(sanitizePersistedSettings(null).value, DEFAULT_SETTINGS)
})

function browserSettings(localStorage) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const window = { localStorage, __ModuleLoader__: { load(entry) { registration = entry } } }
  vm.runInNewContext(source, { window })
  assert.equal(registration.id, '@local/shelldock')
  const React = { createElement() {}, useState() {}, useEffect() {}, useRef() {}, useMemo() {}, useCallback() {} }
  return registration.factory(() => React)
}

test('dismissal remembers only existing unknown keys, never real recovery warnings', () => {
  const entries = new Map()
  const storage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value) }
  const keys = ['custom.flag', 'custom.option', 'general.unknown', 'terminal.unknown']
  const { warnings } = sanitizePersistedSettings(Object.fromEntries(keys.map(key => [key, true])))
  const t = browserSettings(storage).__test
  const fallback = '布局存档无效，已回退默认布局'
  const mixed = t.normalizeBootstrap({ settings: { values: {}, warnings }, layout: { value: {}, warnings: [fallback] } })
  assert.deepEqual([...t.recoveryNotices(mixed.warnings, new Set(keys)).important].map(w => w.message), [fallback])
  const initial = t.recoveryNotices([...warnings, warnings[0]], t.readDismissedSettings())
  assert.deepEqual([...initial.unknown], keys)
  assert.equal(initial.important.length, 0)
  assert.equal(t.rememberDismissedSettings(t.readDismissedSettings(), initial.unknown).saved, true)
  const reloaded = browserSettings(storage).__test
  const errors = [{ code: 'INVALID_SETTING', key: keys[0] }, { code: 'SETTINGS_JSON_CORRUPT' }, { code: 'INVALID_LAYOUT' }]
  const more = [...warnings.reverse(), { code: 'UNKNOWN_SETTING', key: 'future.key' }, ...errors]
  const visible = reloaded.recoveryNotices(more, reloaded.readDismissedSettings())
  assert.deepEqual([...visible.unknown], ['future.key'])
  assert.deepEqual([...visible.important], errors)
  reloaded.rememberDismissedSettings(new Set(), visible.unknown)
  assert.equal(t.recoveryNotices(more, t.readDismissedSettings()).unknown.length, 0)
  for (const key of entries.keys()) entries.set(key, '{broken')
  assert.deepEqual([...t.recoveryNotices(warnings, t.readDismissedSettings()).unknown].sort(), keys)
  const unavailable = browserSettings(undefined).__test
  const result = unavailable.rememberDismissedSettings(unavailable.readDismissedSettings(), keys)
  assert.equal(result.saved, false)
  assert.equal(unavailable.recoveryNotices(warnings, result.next).unknown.length, 0)
})

test('browser table matches canonical settings and pure policies behave predictably', async () => {
  const module = browserSettings()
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
  const saved = { leftWidth: 245, dockWidth: 517, terminalHeight: 700, activeTool: 'commands', leftHidden: true, dockHidden: false }
  assert.deepEqual({ ...t.sanitizeLayout(saved) }, saved)
  const normalized = t.normalizeBootstrap({ settings: { values: { 'layout.showGrid': false } }, layout: { value: saved, revision: 4 } })
  assert.deepEqual({ ...normalized.layout.value }, saved)
  assert.equal(normalized.layout.revision, 4)
  assert.equal(normalized.settings.values['layout.showGrid'], false)
})
