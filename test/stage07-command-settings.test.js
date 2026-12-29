import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PERFORMANCE_KEYS, INPUT_KEYS, DISPLAY_KEYS, SETTINGS_BY_KEY, validateSettingsPatch, sanitizePersistedSettings } from '../src/shared/settings.js'
import { openShellDockStore, verifyBackupFile, restoreLatestValidBackup } from '../src/host/storage.js'

const bar = 'terminal.commandBar'
const history = 'terminal.showHistory'

test('TERM-04/06: visibility switches default on and validate independently', () => {
  for (const [key, other] of [[bar, history], [history, bar]]) {
    const item = SETTINGS_BY_KEY.get(key)
    assert.equal(item.group, 'terminal')
    assert.equal(item.type, 'boolean')
    assert.equal(item.apply, 'immediate')
    assert.equal(item.defaultValue, true)
    assert.throws(() => validateSettingsPatch({ [key]: 'false' }), { code: 'INVALID_VALUE', key })
    const { value, warnings } = sanitizePersistedSettings({ [key]: 0, [other]: false })
    assert.equal(value[key], true)
    assert.equal(value[other], false)
    assert.deepEqual(warnings.map(w => w.key), [key])
  }
})

test('a complete pre-07.2 backup restores with both switches on; partial settings still fail verification', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'shelldock-command-settings-'))
  let store
  try {
    store = openShellDockStore({ dataDir })
    const before = store.saveSettings({ 'layout.showGrid': false }, 0)
    for (const key of [...PERFORMANCE_KEYS, ...INPUT_KEYS, ...DISPLAY_KEYS, bar, history]) store.db.prepare('DELETE FROM settings WHERE key=?').run(key)
    store.db.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES ('terminal.rightClickPaste','false',?)").run(new Date().toISOString())
    before.values['terminal.rightClickAction'] = 'ignore'
    const backup = store.backup()
    store.close()
    assert.equal(verifyBackupFile(backup.file).ok, true)
    restoreLatestValidBackup({ dataDir, backupFileName: backup.fileName })
    store = openShellDockStore({ dataDir })
    assert.deepEqual(store.settingsSnapshot(), before)
    const hidden = store.saveSettings({ [history]: false }, before.revision)
    assert.equal(hidden.values[bar], true)
    store.saveSettings({ [bar]: false }, hidden.revision)
    store.close()
    store = openShellDockStore({ dataDir })
    assert.deepEqual(store.settingsSnapshot().values, { ...before.values, [bar]: false, [history]: false })

    const current = store.backup()
    for (const [file, key] of [[current.file, history], [backup.file, 'layout.showGrid']]) {
      const db = new DatabaseSync(file)
      try { db.prepare('DELETE FROM settings WHERE key=?').run(key) } finally { db.close() }
      assert.equal(verifyBackupFile(file).reason, '设置记录不完整')
    }
  } finally { store?.close(); rmSync(dataDir, { recursive: true, force: true }) }
})
