import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createBandwidthGate } from '../src/host/transfer-bandwidth.js'
import { openShellDockStore, verifyBackupFile } from '../src/host/storage.js'
import { PERFORMANCE_KEYS, DEFAULT_SETTINGS, validateSettingsPatch } from '../src/shared/settings.js'
import { readDirectoryStream } from '../src/client/directory-stream.js'

test('07.4.5: complete 07.4 inventory upgrades on save, partial transfer group is rejected', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sd-perf-settings-'))
  const store = openShellDockStore({ dataDir })
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }) })
  const remove = store.db.prepare('DELETE FROM settings WHERE key=?')
  for (const key of PERFORMANCE_KEYS) remove.run(key)
  assert.equal(verifyBackupFile(store.backup().file).ok, true)
  assert.deepEqual(store.settingsSnapshot().values, DEFAULT_SETTINGS)
  for (const [key, value] of [['mode', 'legacy'], ['downloadWindow', 65], ['uploadWindow', 0], ['downloadKiB', -1], ['uploadKiB', 0.2], ['prefetch', 1]]) {
    assert.throws(() => validateSettingsPatch({ ['transfer.' + key]: value }), { code: 'INVALID_VALUE' })
  }
  const patch = { 'transfer.mode': 'custom', 'transfer.downloadWindow': 64, 'transfer.uploadKiB': 8, 'transfer.prefetch': false }
  const saved = store.saveSettings(patch, 0)
  assert.deepEqual(saved.values, { ...DEFAULT_SETTINGS, ...patch })
  assert.equal(verifyBackupFile(store.backup().file).ok, true)
  remove.run('transfer.prefetch')
  assert.throws(() => store.backup(), /设置记录不完整/)
})

test('07.4.5: aggregate pacing shares credit across owners, drops cancelled waiters and wakes on unlimited', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const gate = createBandwidthGate(65536, () => now)
  gate.setLimit(64)
  const results = []
  const take = id => gate.acquire(id, 32768).then(() => results.push(id))
  const first = take(1), second = take(2), third = take(3)
  now = 500; t.mock.timers.tick(500); await first
  assert.deepEqual(results, [1])
  gate.cancel(2)
  await assert.rejects(second, { code: 'TRANSFER_CANCELLED' })
  now = 999; t.mock.timers.tick(499); await Promise.resolve()
  assert.deepEqual(results, [1])
  now = 1000; t.mock.timers.tick(1); await third
  const abort = new AbortController()
  const cancelled = gate.acquire(4, 16384, abort.signal)
  abort.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  const last = take(5)
  gate.setLimit(0); await last
  assert.deepEqual(results, [1, 3, 5])
})

test('directory stream: preserve split Unicode frames and never commit a partial or failed listing', async () => {
  const batch = { type: 'batch', path: '/目录', entries: [{ name: '图🌊' }] }
  const frame = { ...batch, type: 'done', parent: '/' }
  const input = new TextEncoder().encode(JSON.stringify(batch) + '\n' + JSON.stringify(frame))
  const response = new Response(new ReadableStream({ start(controller) {
    for (const byte of input) controller.enqueue(Uint8Array.of(byte))
    controller.close()
  } }))
  const seen = []
  const result = await readDirectoryStream(response, value => seen.push(value))
  assert.deepEqual(seen, [batch])
  assert.deepEqual(result.entries, batch.entries)
  await assert.rejects(readDirectoryStream(new Response(JSON.stringify(batch)), () => {}), { code: 'SFTP_INCOMPLETE' })
  const error = { type: 'error', error: { code: 'FILE_PERMISSION_DENIED', message: 'denied' } }
  await assert.rejects(readDirectoryStream(new Response(JSON.stringify(error)), () => {}), { code: error.error.code })
})
