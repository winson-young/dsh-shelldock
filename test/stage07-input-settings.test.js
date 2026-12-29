import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_SETTINGS, PERFORMANCE_KEYS, INPUT_KEYS, sanitizePersistedSettings, validateSettingsPatch } from '../src/shared/settings.js'
import { openShellDockStore, verifyBackupFile } from '../src/host/storage.js'

const oldKey = 'terminal.rightClickPaste'
const action = 'terminal.rightClickAction'
const bindings = 'terminal.shortcuts'

test('07.4: input settings reject invalid siblings and distinguish old from fresh defaults', () => {
  assert.equal(DEFAULT_SETTINGS[action], 'menu')
  for (const enabled of [true, false]) {
    assert.equal(sanitizePersistedSettings({ [oldKey]: enabled }).value[action], enabled ? 'paste' : 'ignore')
    assert.equal(sanitizePersistedSettings({ [oldKey]: enabled, [action]: 'copy' }).value[action], 'copy')
  }
  for (const [key, value] of [[bindings, '{"find":"Ctrl+C"}'], ['terminal.wheelLines', 0], ['terminal.wheelLines', 21],
    ['terminal.wheelLines', 2.5], ['terminal.openLinks', 1], [action, 'exec'], ['terminal.deleteSend', 'inherit']]) {
    assert.throws(() => validateSettingsPatch({ [key]: value }), { code: 'INVALID_VALUE', key })
    const result = sanitizePersistedSettings({ [key]: value, 'terminal.encoding': 'gbk' })
    assert.equal(result.value[key], DEFAULT_SETTINGS[key])
    assert.equal(result.value['terminal.encoding'], 'gbk')
    assert.deepEqual(result.warnings.map(row => row.key), [key])
  }
})

test('07.4: complete 07.3 inventory opens, upgrades on save and survives restart; a partial backup fails', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sd-input-settings-'))
  let store = openShellDockStore({ dataDir })
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }) })
  for (const key of [...PERFORMANCE_KEYS, ...INPUT_KEYS]) store.db.prepare('DELETE FROM settings WHERE key=?').run(key)
  store.db.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES (?, 'true', ?)").run(oldKey, new Date().toISOString())
  assert.equal(verifyBackupFile(store.backup().file).ok, true)
  assert.equal(store.settingsSnapshot().values[action], 'paste')
  const patch = { [bindings]: JSON.stringify({ find: 'Ctrl+Shift+G' }), 'terminal.wheelLines': 20 }
  assert.throws(() => store.saveSettings({ ...patch, [action]: 'invalid' }, 0), { code: 'INVALID_VALUE' })
  const saved = store.saveSettings(patch, 0)
  assert.equal(saved.values[action], 'paste')
  assert.equal(store.db.prepare('SELECT key FROM settings WHERE key=?').get(oldKey), undefined)
  store.close(); store = openShellDockStore({ dataDir })
  assert.deepEqual(store.settingsSnapshot(), saved)
  const file = store.backup().file
  const db = new DatabaseSync(file)
  try { db.prepare('DELETE FROM settings WHERE key=?').run(bindings) } finally { db.close() }
  assert.equal(verifyBackupFile(file).reason, '设置记录不完整')
})
