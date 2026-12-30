import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openShellDockStore } from '../src/host/storage.js'
import { DEFAULT_SETTINGS, SETTINGS, validateSettingsPatch, sanitizePersistedSettings } from '../src/shared/settings.js'
import { resolveLanguage, resolveAppearance, getLanguage, setLanguage, t, watchDisplay, readDisplayModes, rememberDisplayModes } from '../src/client/i18n.js'

test('SET-02 / SET-03: all three modes survive SQLite reopen, malformed values fall back independently', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'shelldock-display-'))
  let store
  try {
    for (const [language, appearance, follow] of [['en','light',true], ['zh-CN','dark',false], ['system','system',true]]) {
      const patch = { 'general.language': language, 'general.appearance': appearance, 'terminal.followAppearance': follow }
      store = openShellDockStore({ dataDir })
      store.saveSettings(patch, store.settingsSnapshot().revision)
      store.close()
      store = openShellDockStore({ dataDir })
      assert.deepEqual(store.settingsSnapshot().values, { ...DEFAULT_SETTINGS, ...patch })
      store.close(); store = null
    }
  } finally { store?.close(); rmSync(dataDir, { recursive: true, force: true }) }
  for (const [key, bad] of [['general.language','fr'], ['general.appearance','night'], ['terminal.followAppearance','true']]) {
    assert.throws(() => validateSettingsPatch({ [key]: bad }), { code: 'INVALID_VALUE' })
    const { value, warnings } = sanitizePersistedSettings({ [key]: bad, 'layout.showGrid': false })
    assert.equal(value[key], DEFAULT_SETTINGS[key]); assert.equal(value['layout.showGrid'], false)
    assert.equal(warnings[0].key, key)
  }
})

test('system changes update both preferences live, fixed modes ignore OS and disposal stops listeners', () => {
  const media = Object.assign(new EventTarget(), { matches: false })
  const win = Object.assign(new EventTarget(), { navigator: { language: 'zh-Hans' }, matchMedia: () => media })
  const observed = []
  const stop = watchDisplay(win, DEFAULT_SETTINGS, s => observed.push(s))
  media.matches = true; media.dispatchEvent(new Event('change'))
  win.navigator.language = 'de-DE'; win.dispatchEvent(new Event('languagechange'))
  media.matches = false; media.dispatchEvent(new Event('change'))
  stop(); win.dispatchEvent(new Event('languagechange')); media.dispatchEvent(new Event('change'))
  assert.deepEqual(observed, [{lang:'zh-CN',theme:'light'}, {lang:'zh-CN',theme:'dark'}, {lang:'en',theme:'dark'}, {lang:'en',theme:'light'}])
  const fixed = watchDisplay(win, { 'general.language':'zh-CN', 'general.appearance':'dark' }, s => observed.push(s))
  win.dispatchEvent(new Event('languagechange')); media.dispatchEvent(new Event('change')); fixed()
  assert.equal(observed.length, 5); assert.deepEqual(observed.at(-1), { lang:'zh-CN',theme:'dark' })
  assert.equal(resolveLanguage('system', undefined), 'en'); assert.equal(resolveLanguage('en', 'zh-CN'), 'en')
  assert.equal(resolveAppearance('light', true), 'light'); assert.equal(getLanguage(), 'zh-CN')
})

test('startup display cache stores no other preference data; blocked storage is optional', () => {
  let cache
  const win = { localStorage: { setItem: (_, s) => { cache = s }, getItem: () => cache } }
  rememberDisplayModes(win, { ...DEFAULT_SETTINGS, 'general.appearance':'light', 'editor.program':'private path' })
  assert.deepEqual(JSON.parse(cache), { language:'system', appearance:'light' })
  assert.deepEqual(readDisplayModes(win), { 'general.language':'system', 'general.appearance':'light' })
  cache = JSON.stringify({ language: 'stale', appearance: 'light' })
  assert.deepEqual(readDisplayModes(win), {})
  rememberDisplayModes({}, DEFAULT_SETTINGS); assert.deepEqual(readDisplayModes({}), {})
})

test('English has all settings and literal client message IDs; interpolation never rewrites input', () => {
  setLanguage('en')
  try {
    for (const item of SETTINGS) assert.notEqual(t(item.label), item.label)
    assert.equal(t('点击按{0}排序', '主机 {0} $&'), 'Sort by 主机 {0} $&')
    assert.equal(t('未定义 {0}', '中文路径'), '未定义 中文路径')
    const missing = new Set()
    for (const name of ['app','monitor-view','monitor-dashboard','terminal-view','tools','file-browser','storage-view','program-picker','transfer-dialog','upload-source','completion','terminal-mouse','shortcut-preferences']) {
      const source = readFileSync(new URL('../src/client/' + name + '.js', import.meta.url), 'utf8')
      for (const [, id] of source.matchAll(/\bt\(['"]([^'"\\\n]+)['"]/g)) {
        if (/[一-龥]/.test(id) && id !== '简体中文' && t(id) === id) missing.add(name + ': ' + id)
      }
    }
    assert.deepEqual([...missing], [])
  } finally { setLanguage('zh-CN') }
  assert.equal(t('点击按{0}排序', '名称'), '点击按名称排序')
})
