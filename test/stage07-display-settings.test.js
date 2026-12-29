import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_SETTINGS, PERFORMANCE_KEYS, INPUT_KEYS, DISPLAY_KEYS, validateSettingsPatch, sanitizePersistedSettings } from '../src/shared/settings.js'
import { openShellDockStore, verifyBackupFile } from '../src/host/storage.js'

test('TERM-07/08: fractional sizing, discrete weights, font stacks, safe theme ids and independent recovery', () => {
  for (const [key, values] of Object.entries({
    fontSize: [6, 13.5, 48], lineHeight: [0.8, 1.25, 2], fontWeight: [300, 400, 500, 600, 700],
    ligatures: [false, true], fontFamily: ['', 'Cascadia Mono, 更纱黑体 Mono SC', '"Fira Code", Consolas'],
    lightTheme: ['paper'], darkTheme: ['user:海岸.ghostty'], theme: ['quiet-harbor-dark', 'midnight'],
  })) for (const value of values) {
    const name = `terminal.${key}`
    assert.equal(validateSettingsPatch({ [name]: value })[name], value)
  }
  for (const [key, values] of Object.entries({
    fontSize: [0, 5.99, 48.1, '12', null, NaN, Infinity], lineHeight: ['', 0.79, 2.01, false],
    fontWeight: [0, 450, '300'], fontFamily: ['bad; color:red', 'abc\n', 'X'.repeat(513)],
    ligatures: [1], theme: ['', 'user:../foo', 'user:dir\\name', 'url(data:)'],
  })) for (const value of values) {
    const name = `terminal.${key}`
    assert.throws(() => validateSettingsPatch({ [name]: value }), { code: 'INVALID_VALUE', key: name })
    const restored = sanitizePersistedSettings({ [name]: value, 'terminal.darkTheme': 'deep-ocean' })
    assert.equal(restored.value[name], DEFAULT_SETTINGS[name])
    assert.equal(restored.value['terminal.darkTheme'], 'deep-ocean')
    assert.deepEqual(restored.warnings.map(item => item.key), [name])
  }
})

test('TERM-07/08: 07.2 snapshots, restart, atomic rejection and partial display-group corruption', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sd-display-settings-'))
  let store = openShellDockStore({ dataDir })
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }) })
  const original = store.saveSettings({ 'terminal.followAppearance': true, 'terminal.showHistory': false }, 0)
  for (const key of [...PERFORMANCE_KEYS, ...INPUT_KEYS, ...DISPLAY_KEYS]) store.db.prepare('DELETE FROM settings WHERE key=?').run(key)
  store.db.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES ('terminal.rightClickPaste','false',?)").run(new Date().toISOString())
  original.values['terminal.rightClickAction'] = 'ignore'
  const legacy = store.backup()
  assert.equal(verifyBackupFile(legacy.file).ok, true)
  store.close()
  store = openShellDockStore({ dataDir })
  assert.deepEqual(store.settingsSnapshot(), original)
  const patch = { 'terminal.fontSize': 17.5, 'terminal.lineHeight': 1.2, 'terminal.ligatures': true, 'terminal.fontWeight': 600,
    'terminal.fontFamily': 'Missing Mono, Consolas', 'terminal.theme': 'paper', 'terminal.darkTheme': 'user:ocean', 'terminal.lightTheme': 'graphite' }
  const saved = store.saveSettings(patch, original.revision)
  assert.throws(() => store.saveSettings({ 'terminal.theme': 'midnight', 'terminal.fontSize': 100 }, saved.revision))
  store.close()
  store = openShellDockStore({ dataDir })
  assert.deepEqual(store.settingsSnapshot(), saved)
  assert.deepEqual(saved.values, { ...original.values, ...patch })
  const backup = store.backup()
  const db = new DatabaseSync(backup.file)
  try { db.prepare('DELETE FROM settings WHERE key=?').run('terminal.fontSize') } finally { db.close() }
  assert.equal(verifyBackupFile(backup.file).reason, '设置记录不完整')
})
