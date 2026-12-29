import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openShellDockStore, restoreLatestValidBackup, SCHEMA_VERSION } from '../src/host/storage.js'
import { handleStorageApi } from '../src/host/api-storage.js'
import { StoragePanel } from '../src/client/storage-view.js'

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-recovery-gates-'))
  const store = openShellDockStore({ dataDir })
  t.after(() => { store.close(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const call = async (action, body) => {
    let response
    await handleStorageApi({ store, route: '/storage/' + action, method: body ? 'POST' : 'GET',
      readJson: async () => body, send: (_, status, result) => { response = result } })
    assert.equal(response.ok, true)
    assert.equal(JSON.stringify(response).includes(JSON.stringify(dataDir).slice(1, -1)), false)
    return response
  }
  return { store, dataDir, call }
}

test('D1: the storage panel discloses fallback before confirmation, cancels safely and pins the approved file', async t => {
  const { store, call } = fixture(t)
  const first = store.backup(), last = store.backup()
  fs.writeFileSync(last.file, 'broken')
  const { status } = await call('status')
  let seeded = false, accept = false, message, latestAction
  const writes = []
  const R = {
    useCallback: fn => fn, useEffect() {},
    useState(value) {
      if (!seeded) { value = status; seeded = true }
      return [value, () => {}]
    },
  }
  StoragePanel({ R,
    h(tag, props, ...children) {
      if (tag === 'button' && children.includes('恢复最新有效备份')) latestAction = props.onClick
    },
    confirmed(title, prompt) { message = prompt; return accept },
    async api(route, opts) {
      if (route === '/storage/status') return { status }
      writes.push([route, opts.body])
      return { restored: {} }
    },
  })
  await latestAction()
  assert.ok(message.includes(last.fileName) && message.includes(first.fileName))
  assert.ok(message.includes('损坏或不可读') && message.includes('更早版本'))
  assert.deepEqual(writes, [])
  accept = true
  await latestAction()
  assert.deepEqual(writes, [['/storage/restore', { backupId: first.id, expectedSha256: first.sha256 }]])
})

test('D1: a damaged newest backup requires an explicit older target; no valid candidate preserves the primary', async t => {
  const { store, call } = fixture(t)
  const first = store.backup()
  store.saveSettings({ 'layout.showGrid': false }, 0)
  const second = store.backup()
  fs.writeFileSync(second.file, 'not a database')
  const current = store.settingsSnapshot()
  await assert.rejects(call('restore', { latest: true }), error => {
    assert.equal(error.code, 'RESTORE_CONFIRM_REQUIRED')
    assert.equal(error.details.primaryUntouched, true)
    assert.equal(error.details.candidate.id, first.id)
    assert.equal(error.details.candidate.createdAt, first.createdAt)
    assert.equal(error.details.rejected[0].fileName, second.fileName)
    assert.equal(error.details.rejected[0].reason, 'BACKUP_INVALID')
    return true
  })
  assert.deepEqual(store.settingsSnapshot(), current)
  fs.writeFileSync(first.file, 'also broken')
  await assert.rejects(call('restore', { latest: true }), { code: 'NO_VALID_BACKUP' })
  assert.deepEqual(store.settingsSnapshot(), current)
})

test('D2: rolling back then backing up again retains physical restore points and verifies unregistered files', async t => {
  const { store, call } = fixture(t)
  const old = store.backup()
  store.saveSettings({ 'layout.showGrid': false }, 0)
  const newer = store.backup()
  const initialBytes = fs.readFileSync(newer.file)
  await call('restore', { backupId: old.id, expectedSha256: old.sha256 })
  const latest = store.backup()
  const { status } = await call('status')
  const untracked = status.backups.filter(row => row.registered === false)
  assert.equal(untracked.length, 2)
  assert.equal(status.backups.find(row => row.id === latest.id).registered, true)
  const target = untracked.find(row => row.fileName === newer.fileName)
  assert.equal(target.sha256, newer.sha256)
  assert.equal(target.verified, true)
  assert.equal((await call('verify', { backupId: target.id })).result.matchesRecord, null)
  await assert.rejects(call('restore', { latest: true }), { code: 'RESTORE_CONFIRM_REQUIRED' })
  await assert.rejects(call('restore', { backupId: target.id }), { code: 'RESTORE_CONFIRM_REQUIRED' })
  fs.writeFileSync(newer.file, 'broken')
  const { result } = await call('verify', {})
  assert.equal(result.ok, false)
  assert.equal(result.checked.untrackedBackups, 2)
  assert.ok(result.errors.some(item => item.scope === 'untracked-backup' && item.fileName === newer.fileName))
  fs.copyFileSync(old.file, newer.file)
  await assert.rejects(call('restore', { backupId: target.id, expectedSha256: newer.sha256 }), { code: 'BACKUP_HASH_MISMATCH' })
  fs.writeFileSync(newer.file, initialBytes)
  const res = await call('restore', { backupId: target.id, expectedSha256: newer.sha256 })
  assert.equal(res.restored.restoredFrom, newer.fileName)
  assert.equal(res.restored.sha256, newer.sha256)
  assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
  assert.ok(fs.existsSync(latest.file) && fs.existsSync(old.file))
})

test('D3: unreadable, incompatible and digest-mismatched candidates are distinct', async t => {
  const { store, call } = fixture(t)
  const saved = store.backup()
  const bytes = fs.readFileSync(saved.file)
  fs.writeFileSync(saved.file, 'broken')
  await assert.rejects(call('restore', { backupId: saved.id }), { code: 'BACKUP_INVALID', status: 422 })
  fs.writeFileSync(saved.file, bytes)
  const db = new DatabaseSync(saved.file)
  try { db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`) } finally { db.close() }
  await assert.rejects(call('restore', { backupId: saved.id }), { code: 'BACKUP_INCOMPATIBLE', status: 422 })
  fs.writeFileSync(saved.file, Buffer.concat([bytes, Buffer.from('altered')]))
  await assert.rejects(call('restore', { backupId: saved.id }), { code: 'BACKUP_HASH_MISMATCH', status: 409 })
  assert.equal(store.closed, false)
})

test('D4: consecutive snapshots report physical bytes; failed swap preserves settings on reopen', t => {
  const { dataDir, store } = fixture(t)
  const a = store.backup(), b = store.backup()
  assert.notEqual(a.sha256, b.sha256)
  assert.equal(store.storageUsage().backupFileBytes, a.size + b.size)
  store.saveSettings({ 'layout.showGrid': false }, 0)
  const current = store.settingsSnapshot()
  store.close()
  assert.throws(() => restoreLatestValidBackup({ dataDir, backupFileName: a.fileName, expectedSha256: a.sha256, fault: 'after-swap' }), { code: 'RESTORE_FAILED', rolledBack: true })
  const fresh = openShellDockStore({ dataDir })
  try { assert.deepEqual(fresh.settingsSnapshot(), current) } finally { fresh.close() }
})
