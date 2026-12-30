import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { replaceRemoteFile, TRANSFER_CHUNK_BYTES } from '../src/host/transfer-kernel.js'

const target = '/remote/file'
const owner = { uid: 1000, gid: 1001 }
const original = { ...owner, mode: 0o107651, bytes: Buffer.from('old') }
const bytes = Buffer.alloc(TRANSFER_CHUNK_BYTES + 7, 42)
const sha = data => createHash('sha256').update(data).digest('hex')
const failure = code => Object.assign(new Error(String(code)), { code })
const receipt = (code, fields = {}) => error => {
  assert.equal(error.code, code)
  for (const [key, value] of Object.entries(fields)) assert.equal(error.transaction[key], value, key)
  return true
}

// Simulate SFTP v3: only the extension can overwrite, ownership is a pair,
// and changing it clears setuid/setgid even if chmod previously succeeded.
function fixture() {
  const files = new Map([[target, { ...original, bytes: Buffer.from(original.bytes) }]])
  const moves = []; const updates = []
  const attrs = ({ mode, uid, gid, bytes }) => ({ mode, uid, gid, size: bytes.length })
  const move = (from, to) => { files.set(to, files.get(from)); files.delete(from) }
  const sftp = {
    lstat(name, cb) { files.has(name) ? cb(null, attrs(files.get(name))) : cb(failure(2)) },
    open(name, flags, ...args) {
      const cb = args.pop()
      if (flags === 'wx') {
        assert.match(name, /^\/remote\/\.shelldock-[0-9a-f]+\.part$/)
        assert.equal(args[0].mode, 0o600)
        assert.equal(files.has(name), false)
        files.set(name, { uid: 1000, gid: 1000, mode: 0o100600, bytes: Buffer.alloc(0) })
      } else assert.equal(flags, 'r')
      cb(null, files.get(name))
    },
    write(file, buf, off, len, pos, cb) {
      assert.equal(pos, file.bytes.length)
      file.bytes = Buffer.concat([file.bytes, buf.subarray(off, off + len)])
      cb(null, len)
    },
    close(file, cb) { cb(null) },
    fstat(file, cb) { cb(null, attrs(file)) },
    read(file, buf, off, len, pos, cb) { cb(null, file.bytes.copy(buf, off, pos, pos + len)) },
    setstat(name, update, cb) {
      updates.push(update)
      const file = files.get(name)
      if (update.mode !== undefined) file.mode = 0o100000 | update.mode
      if (update.uid !== undefined && update.gid !== undefined) {
        file.uid = update.uid; file.gid = update.gid; file.mode &= ~0o6000
      }
      cb(null)
    },
    unlink(name, cb) { files.delete(name); cb(null) },
    rename(from, to, cb) {
      moves.push(from === target ? 'backup' : from.endsWith('.bak') ? 'restore' : 'publish')
      if (files.has(to)) return cb(failure(4))
      move(from, to); cb(null)
    },
    ext_openssh_rename(from, to, cb) { moves.push('atomic'); move(from, to); cb(null) },
  }
  const save = options => replaceRemoteFile({
    sftp, target, bytes, sha256: sha(bytes), strictAtomic: true,
    expectedOriginal: { size: original.bytes.length, sha256: sha(original.bytes) }, ...options,
  })
  const unchanged = () => assert.deepEqual([...files], [[target, original]])
  return { sftp, files, moves, updates, save, unchanged }
}

test('LINK-06 strict replacement forces atomic rename, preserves all 12 bits and runs upload hooks', async () => {
  const { files, moves, updates, save } = fixture()
  const counts = []
  const result = await save({ allowNonAtomic: true, hooks: {
    onBytes: n => counts.push(n), beforePublish: () => moves.push('guard'),
  } })
  assert.deepEqual(counts, [TRANSFER_CHUNK_BYTES, 7])
  assert.deepEqual(updates, [owner, { mode: 0o7651 }])
  assert.deepEqual(moves, ['guard', 'atomic'])
  assert.deepEqual([...files], [[target, { ...original, bytes }]])
  assert.equal(result.transaction.committed, true)
  assert.equal(result.nonAtomic, undefined)
})

test('LINK-06 rejects wrong candidate digest, corrupted writes, cancellation and link guard failures', async () => {
  for (const [options, code] of [
    [{ sha256: null }, 'TRANSFER_SOURCE_INVALID'],
    [{ sha256: sha('other') }, 'TRANSFER_SOURCE_CHANGED'],
    [{ hooks: { checkpoint() { throw failure('cancel') } } }, 'cancel'],
    [{ hooks: { beforePublish() { throw failure('EDITOR_LINK_CHANGED') } } }, 'EDITOR_LINK_CHANGED'],
    [null, 'TRANSFER_SOURCE_CHANGED'],
  ]) {
    const { sftp, moves, save, unchanged } = fixture()
    if (!options) sftp.close = (file, cb) => { file.bytes[0] ^= 1; cb(null) }
    await assert.rejects(save(options), receipt(code, { originalState: 'untouched', needsRecovery: false }))
    assert.deepEqual(moves, []); unchanged()
  }
})

test('LINK-06 fails closed on incomplete ownership or mode on either file, even with fallback consent', async () => {
  for (const part of [true, false]) for (const key of ['mode', 'uid', 'gid']) {
    const { sftp, moves, save, unchanged } = fixture()
    delete sftp.ext_openssh_rename
    const lstat = sftp.lstat
    sftp.lstat = (name, cb) => lstat(name, (error, attrs) => {
      if (name.endsWith('.part') === part) delete attrs[key]
      cb(error, attrs)
    })
    await assert.rejects(save({ allowNonAtomic: true }), receipt('TRANSFER_METADATA_UNAVAILABLE', { residualPart: false }))
    assert.deepEqual(moves, []); unchanged()
  }
})

test('LINK-06 a denied or silently ignored change, stripped mode or swapped staging file prevents publication', async () => {
  for (const fault of ['denied', 'ignored', 'stripped', 'link']) {
    const { sftp, files, moves, save, unchanged } = fixture()
    const setstat = sftp.setstat
    sftp.setstat = (name, update, cb) => {
      if (fault === 'denied') return cb(failure(3))
      if (fault === 'ignored' && update.uid !== undefined) return cb(null)
      setstat(name, update, () => {
        if (fault === 'stripped') files.get(name).mode &= ~0o7000
        if (fault === 'link' && update.mode !== undefined) files.get(name).mode = 0o120777
        cb(null)
      })
    }
    const code = fault === 'link' ? 'TRANSFER_TYPE_MISMATCH' : 'TRANSFER_METADATA_PRESERVE_FAILED'
    await assert.rejects(save({ allowNonAtomic: true }), receipt(code, { committed: false }))
    assert.deepEqual(moves, []); unchanged()
  }
})

test('09.4: missing type bits just before publish block both atomic and fallback replacement', async () => {
  for (const part of [true, false]) {
    const { files, moves, save } = fixture()
    const hooks = { beforePublish() {
      const path = part ? [...files.keys()].find(p => p.endsWith('.part')) : target
      files.get(path).mode &= 0o7777
    } }
    await assert.rejects(save({ hooks, allowNonAtomic: true }), receipt('TRANSFER_TYPE_MISMATCH', { committed: false }))
    assert.deepEqual(moves, [])
    assert.deepEqual([...files.keys()], [target])
    assert.deepEqual(files.get(target).bytes, original.bytes)
  }
})

test('LINK-06 missing or explicitly unsupported extension needs affirmative opt-in and labels backup rename', async () => {
  for (const extension of [
    undefined, () => { throw new Error('Server does not support this extended request') }, (from, to, cb) => cb(failure(8)),
  ]) {
    const { sftp, moves, files, save, unchanged } = fixture()
    sftp.ext_openssh_rename = extension
    for (const allowNonAtomic of [false, 'true']) {
      await assert.rejects(save({ allowNonAtomic }), receipt('TRANSFER_ATOMIC_UNSUPPORTED', { needsRecovery: false }))
      assert.deepEqual(moves, []); unchanged()
    }
    const result = await save({ allowNonAtomic: true, hooks: { beforePublish() { moves.push('guard') } } })
    assert.deepEqual(moves, [...(extension ? ['guard'] : []), 'guard', 'backup', 'publish'])
    assert.equal(result.nonAtomic, true); assert.equal(result.transaction.committed, true)
    assert.deepEqual([...files], [[target, { ...original, bytes }]])
  }
})

test('LINK-06 changes during extension negotiation or backup rename block downgrade and restore the latest original', async () => {
  for (const late of [false, true]) {
    const { sftp, files, moves, save } = fixture()
    sftp.ext_openssh_rename = (from, to, cb) => { if (!late) files.get(target).uid++; cb(failure(8)) }
    const rename = sftp.rename
    sftp.rename = (from, to, cb) => { if (from === target) files.get(target).uid++; rename(from, to, cb) }
    await assert.rejects(save({ allowNonAtomic: true }), receipt('TRANSFER_METADATA_PRESERVE_FAILED', { rolledBack: late }))
    assert.deepEqual(moves, late ? ['backup', 'restore'] : [])
    assert.deepEqual([...files], [[target, { ...original, uid: original.uid + 1 }]])
  }
})

test('LINK-06 interrupted WRITE, disk full, failed CLOSE and denied atomic rename leave a clean retry', async () => {
  for (const [method, code] of [['write', 7], ['write', 'ENOSPC'], ['close', 4], ['ext_openssh_rename', 3]]) {
    const { sftp, files, moves, save, unchanged } = fixture()
    const perform = sftp[method]
    sftp[method] = (...args) => {
      if (method === 'write' && args[4] === 0) return perform(...args)
      args.at(-1)(failure(code))
    }
    await assert.rejects(save({ allowNonAtomic: true }), receipt(code, { originalState: 'untouched', residualPart: false }))
    unchanged(); assert.deepEqual(moves, [])
    sftp[method] = perform
    await save()
    assert.deepEqual(moves, ['atomic'])
    assert.deepEqual([...files], [[target, { ...original, bytes }]])
  }
})

test('LINK-06 cleanup failure exposes the exact residual staging name and never retries ambiguous publish', async () => {
  const { sftp, files, save, moves } = fixture()
  sftp.unlink = (name, cb) => cb(failure(3))
  const atomic = sftp.ext_openssh_rename
  delete sftp.ext_openssh_rename
  await assert.rejects(save(), error => {
    const txn = error.transaction
    assert.deepEqual([...files.keys()], [target, txn.part])
    return receipt('TRANSFER_ATOMIC_UNSUPPORTED', { residualPart: true, needsRecovery: true })(error)
  })
  sftp.ext_openssh_rename = (from, to, cb) => atomic(from, to, () => cb(failure(7)))
  await assert.rejects(save({ allowNonAtomic: true }), receipt(7, { originalState: 'unknown', needsRecovery: true }))
  assert.deepEqual(moves, ['atomic'])
  assert.deepEqual(files.get(target), { ...original, bytes })
})

test('LINK-06 failed downgrade and rollback retain both recovery paths', async () => {
  const { sftp, files, save } = fixture()
  delete sftp.ext_openssh_rename
  const rename = sftp.rename
  sftp.rename = (from, to, cb) => from === target ? rename(from, to, cb) : cb(failure(3))
  await assert.rejects(save({ allowNonAtomic: true }), error => {
    const txn = error.transaction
    assert.equal(files.has(target), false)
    assert.deepEqual(files.get(txn.backup), original)
    assert.deepEqual(files.get(txn.part), { ...original, bytes })
    return receipt(3, { originalState: 'unknown', residualBackup: true, residualPart: true, needsRecovery: true })(error)
  })
})

test('LINK-06 a confirmed create never uses overwrite, and consent alone does not change legacy receipts', async () => {
  const { files, moves, save } = fixture()
  files.delete(target)
  const created = await save({ allowCreate: true, expectMissing: true, expectedOriginal: null, bytes: Buffer.alloc(0), sha256: sha('') })
  assert.deepEqual(moves, ['publish'])
  assert.equal(files.get(target).bytes.length, 0)
  assert.equal(created.nonAtomic, undefined)
  const legacy = await save({ strictAtomic: false, allowNonAtomic: true, sha256: null, expectedOriginal: null })
  assert.deepEqual(moves, ['publish', 'backup', 'publish'])
  assert.equal(legacy.nonAtomic, undefined)
  assert.equal(legacy.transaction.committed, true)
})
