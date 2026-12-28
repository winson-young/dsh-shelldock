import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openShellDockStore, verifyBackupFile } from '../src/host/storage.js'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-link06-'))
  const store = openShellDockStore({ dataDir, chunkSize: 4 })
  t.after(() => { store.close(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const insert = store.db.prepare(`INSERT INTO workspace_mappings
    (id,connection_id,original_path,canonical_path,path_hash,remote_kind,local_rel_path,local_filename,copy_state,created_at,updated_at)
    VALUES(?,?,'/file','/file',?,'file',?,'file','copy_present','now','now')`)
  for (const id of ['a', 'b']) insert.run(id, id, digest('/file'), id + '/file')
  return store
}
function save(store, content, generation = 1, mappingId = 'a') {
  const bytes = Buffer.from(content)
  return store.saveWorkspaceBackup({ mappingId, bytes, generation, sha256: digest(bytes) })
}

test('LINK-06: private snapshots restore exact bytes by mapping after restart, including empty and repeated chunks', t => {
  const store = fixture(t)
  assert.equal(store.latestWorkspaceBackup('a'), null)
  const bytes = Buffer.from('abcdabcd\0\r\n\ufeff')
  const saved = save(store, bytes, 0)
  assert.deepEqual(saved, { id: saved.id, sha256: digest(bytes), size: bytes.length, generation: 0 })
  assert.deepEqual(save(store, bytes, 0), saved, 'retry reuses the same protected snapshot')
  assert.equal(store.storageUsage().blobBytes, bytes.length - 4)
  assert.throws(() => store.readWorkspaceBackup('b', saved.id), { code: 'WORKSPACE_BACKUP_NOT_FOUND' })
  const empty = save(store, '', 0, 'b')
  assert.deepEqual(store.listArchives(), [])
  assert.deepEqual(store.listBackups(), [])
  assert.throws(() => store.readArchive(saved.id), { code: 'ARCHIVE_NOT_FOUND' })
  assert.ok(!JSON.stringify(store.listAudit()).includes('abcdabcd'))
  const snapshot = store.snapshotFile()
  assert.equal(verifyBackupFile(snapshot).checked.workspaceBackups, 2)
  if (process.platform !== 'win32') {
    for (const file of [store.dir, store.dbPath, store.dbPath + '-wal', store.dbPath + '-shm', snapshot]) {
      assert.equal(fs.statSync(file).mode & 0o077, 0)
    }
    fs.chmodSync(store.dbPath + '-wal', 0o644)
    assert.throws(() => save(store, 'blocked'), { code: 'WORKSPACE_PRIVATE_FAILED' })
    fs.chmodSync(store.dbPath + '-wal', 0o600)
  }
  store.close()
  const reopened = openShellDockStore({ dataDir: store.dir })
  try {
    assert.deepEqual(reopened.latestWorkspaceBackup('a'), saved)
    assert.deepEqual(reopened.readWorkspaceBackup('a', saved.id), bytes)
    assert.deepEqual(reopened.readWorkspaceBackup('b', empty.id), Buffer.alloc(0))
    assert.equal(reopened.verifyIntegrity().ok, true)
  } finally { reopened.close() }
})

test('LINK-06: invalid input, recognized plaintext secrets and interrupted writes do not enter the backup set', t => {
  const store = fixture(t)
  const original = save(store, 'good')
  const bytes = Buffer.from('next')
  assert.throws(() => store.saveWorkspaceBackup({ mappingId: 'a', bytes, generation: 2, sha256: original.sha256 }), { code: 'WORKSPACE_BACKUP_MISMATCH' })
  assert.throws(() => save(store, bytes, -1), { code: 'WORKSPACE_BACKUP_INVALID' })
  const value = 'private-fixture-pass'
  assert.throws(() => save(store, 'password=' + value), e => e.code === 'SECRET_DETECTED' && !String(e).includes(value))
  assert.throws(() => save(store, '-----BEGIN PRIVATE KEY-----'), { code: 'SECRET_DETECTED' })
  for (const suffix of ['', '-wal']) assert.equal(fs.readFileSync(store.dbPath + suffix).includes(value), false)
  store.db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON workspace_backup_parts WHEN NEW.seq=1
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
  assert.throws(() => save(store, 'too long', 2), /interrupted/)
  assert.deepEqual(store.latestWorkspaceBackup('a'), original)
  assert.equal(store.storageUsage().blobBytes, 4)
  assert.equal(store.verifyIntegrity().ok, true)
})

test('LINK-06: never publish a bad deduplicated block; verify the whole snapshot on read and database backup', t => {
  const store = fixture(t)
  const saved = save(store, 'good')
  store.db.prepare('UPDATE blobs SET data=?').run(Buffer.from('oops'))
  assert.throws(() => save(store, 'good'), { code: 'ARCHIVE_CORRUPT' })
  assert.throws(() => save(store, 'nextgood', 2), { code: 'ARCHIVE_CORRUPT' })
  assert.deepEqual(store.latestWorkspaceBackup('a'), saved)
  assert.equal(store.storageUsage().blobBytes, 4)
  store.db.prepare('UPDATE blobs SET data=?').run(Buffer.from('good'))
  store.db.prepare('UPDATE workspace_backups SET whole_sha256=?').run(digest('oops'))
  assert.throws(() => store.readWorkspaceBackup('a', saved.id), { code: 'ARCHIVE_CORRUPT' })
  assert.equal(store.verifyIntegrity().ok, false)
  assert.equal(verifyBackupFile(store.snapshotFile('bad', { verify: false })).ok, false)
})

test('LINK-06/07: quota and clear protect unresolved versions; sync and pruning roll back together', t => {
  const store = fixture(t)
  const previous = save(store, 'base')
  store._tx(() => store.finishWorkspaceBackups('a'))
  const attempt = save(store, 'older', 2)
  const latest = save(store, 'newer', 2)
  const other = save(store, 'file', 1, 'b')
  store._tx(() => store.finishWorkspaceBackups('b'))
  store.setQuota({ maxBytes: 0 })
  for (const state of ['saved', 'queued', 'uploading', 'offline', 'error', 'conflict']) {
    store.db.prepare(`INSERT OR REPLACE INTO workspace_pending(mapping_id,sha256,size,generation,state,updated_at)
      VALUES ('a',?,4,2,?,'now')`).run(digest('work'), state)
    store._tx(() => store.finishWorkspaceBackups('a'))
    const result = store.enforceQuota()
    assert.equal(result.ok, false)
    assert.equal(result.after.accountedBytes, 18)
    assert.equal(result.after.protectedRevisions, 2)
  }
  store._tx(() => store.clearWorkspaceBackups('a'))
  assert.throws(() => store.readWorkspaceBackup('a', previous.id), { code: 'WORKSPACE_BACKUP_NOT_FOUND' })
  assert.equal(store.readWorkspaceBackup('a', attempt.id).toString(), 'older')
  const finish = () => {
    store.db.exec("DELETE FROM workspace_pending WHERE mapping_id='a'")
    store.finishWorkspaceBackups('a')
  }
  assert.throws(() => store._tx(() => { finish(); throw new Error('abort') }), /abort/)
  assert.equal(store.readWorkspaceBackup('a', attempt.id).toString(), 'older')
  assert.equal(store.storageUsage().protectedRevisions, 2)
  store._tx(finish)
  assert.throws(() => store.readWorkspaceBackup('a', attempt.id), { code: 'WORKSPACE_BACKUP_NOT_FOUND' })
  assert.equal(store.enforceQuota().after.accountedBytes, 9)
  assert.equal(store.readWorkspaceBackup('a', latest.id).toString(), 'newer')
  store._tx(() => store.clearWorkspaceBackups('a'))
  assert.equal(store.latestWorkspaceBackup('a'), null)
  assert.deepEqual(store.latestWorkspaceBackup('b'), other)
  assert.equal(store.storageUsage().blobBytes, 4)
})

test('LINK-06: garbage collection respects both archive and workspace references', t => {
  const store = fixture(t)
  const put = () => store.storeArchive({ id: 'public', kind: 'theme', data: Buffer.from('same') })
  put()
  const backup = save(store, 'same')
  assert.equal(store.storageUsage().blobBytes, 4)
  store.deleteArchive('public')
  assert.equal(store.readWorkspaceBackup('a', backup.id).toString(), 'same')
  put()
  store._tx(() => { store.finishWorkspaceBackups('a'); store.clearWorkspaceBackups('a') })
  assert.equal(store.readArchive('public').data.toString(), 'same')
  store.deleteArchive('public')
  assert.equal(store.storageUsage().blobBytes, 0)
})
