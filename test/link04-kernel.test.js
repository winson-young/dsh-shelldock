import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { replaceRemoteFile } from '../src/host/transfer-kernel.js'

const target = '/remote/note.txt'
const bytes = Buffer.from('saved')
const sha = data => createHash('sha256').update(data).digest('hex')
const expectedOriginal = { size: 3, sha256: sha('old') }
const failure = code => Object.assign(new Error(String(code)), { code })
const file = text => ({ mode: 0o100640, bytes: Buffer.from(text) })
const withReceipt = (code, fields) => error => {
  assert.equal(error.code, code)
  for (const [key, value] of Object.entries(fields)) assert.equal(error.transaction[key], value, key)
  return true
}

// Open handles reference the original node, not the path. Standard rename refuses
// to overwrite; posix-rename replaces an existing destination in a single call.
function fixture() {
  const nodes = new Map([[target, file('old')]])
  const moves = []
  const attrs = node => ({ mode: node.mode, size: node.bytes.length })
  const move = (from, to) => { nodes.set(to, nodes.get(from)); nodes.delete(from) }
  const sftp = {
    lstat(name, cb) { nodes.has(name) ? cb(null, attrs(nodes.get(name))) : cb(failure(2)) },
    open(name, flags, ...args) {
      const cb = args.pop()
      if (flags === 'wx') nodes.set(name, { mode: 0o100000 | args[0].mode, bytes: Buffer.alloc(0) })
      cb(null, nodes.get(name))
    },
    fstat(handle, cb) { cb(null, attrs(handle)) },
    read(handle, buf, off, len, pos, cb) { cb(null, handle.bytes.copy(buf, off, pos, pos + len)) },
    write(handle, buf, off, len, pos, cb) { handle.bytes = Buffer.from(buf.subarray(off, off + len)); cb(null, len) },
    close(handle, cb) { cb(null) },
    setstat(name, update, cb) { nodes.get(name).mode = 0o100000 | update.mode; cb(null) },
    unlink(name, cb) { nodes.delete(name); cb(null) },
    rename(from, to, cb) {
      moves.push(from === target ? 'backup' : from.endsWith('.bak') ? 'restore' : 'publish')
      if (nodes.has(to)) return cb(failure(4))
      move(from, to); cb(null)
    },
    ext_openssh_rename(from, to, cb) { moves.push('atomic'); move(from, to); cb(null) },
  }
  const save = options => replaceRemoteFile({ sftp, bytes, target, sha256: sha(bytes), expectedOriginal, ...options })
  return { sftp, nodes, moves, save }
}

test('LINK-04 changed content, size, type or disappearance aborts before the original is renamed', async () => {
  for (const [replacement, code] of [
    [file('new'), 'TRANSFER_BASELINE_CHANGED'],
    [file('longer'), 'TRANSFER_BASELINE_CHANGED'],
    [{ ...file('old'), mode: 0o120777 }, 'TRANSFER_TYPE_MISMATCH'],
    [null, 'TRANSFER_TARGET_MISSING'],
  ]) {
    const { sftp, nodes, moves, save } = fixture()
    const setstat = sftp.setstat
    sftp.setstat = (...args) => {
      if (replacement) nodes.set(target, replacement)
      else nodes.delete(target)
      setstat(...args)
    }
    await assert.rejects(save({ preferAtomic: true }), { code })
    assert.deepEqual(moves, [])
    assert.deepEqual([...nodes], replacement ? [[target, replacement]] : [])
  }
})

test('LINK-04 a race during standard rename is caught on the backup and rolled back', async () => {
  const { sftp, nodes, moves, save } = fixture()
  const rename = sftp.rename
  sftp.rename = (from, to, cb) => {
    if (from === target) nodes.set(target, file('new'))
    rename(from, to, cb)
  }
  await assert.rejects(save(), withReceipt('TRANSFER_BASELINE_CHANGED', { rolledBack: true, needsRecovery: false }))
  assert.deepEqual(moves, ['backup', 'restore'])
  assert.deepEqual([...nodes], [[target, file('new')]])
})

test('LINK-04 confirmed creation never clobbers a reappearing target, including the rename race', async () => {
  for (const late of [false, true]) {
    const { nodes, moves, save } = fixture()
    if (late) nodes.delete(target)
    const hooks = { beforePublish() { nodes.set(target, file('old')) } }
    await assert.rejects(save({ allowCreate: true, expectMissing: true, expectedOriginal: null, preferAtomic: true, hooks }),
      { code: 'TRANSFER_BASELINE_CHANGED' })
    assert.deepEqual(moves, late ? ['publish'] : [])
    assert.deepEqual([...nodes], [[target, file('old')]])
  }
})

test('LINK-04 async guard errors retain their codes and clean staging without moving the original', async () => {
  for (const [preferAtomic, code] of [[true, 'EDITOR_LINK_CHANGED'], [false, 'EDITOR_CANDIDATE_CHANGED']]) {
    const { nodes, moves, save } = fixture()
    const hooks = { async beforePublish() { throw failure(code) } }
    await assert.rejects(save({ preferAtomic, hooks }), withReceipt(code, { originalState: 'untouched', needsRecovery: false }))
    assert.deepEqual(moves, [])
    assert.deepEqual([...nodes], [[target, file('old')]])
  }
})

test('LINK-04 explicit overwrite prefers one atomic rename and preserves mode', async () => {
  const { moves, nodes, save } = fixture()
  const hooks = { beforePublish() { moves.push('guard') } }
  const { transaction } = await save({ preferAtomic: true, hooks })
  assert.deepEqual(moves, ['guard', 'atomic'])
  assert.deepEqual([...nodes], [[target, file('saved')]])
  assert.equal(transaction.committed, true)
  assert.equal(transaction.backupMoved, false)
})

test('LINK-04 only explicit unsupported responses allow a rechecked backup fallback', async () => {
  for (const unsupported of [
    () => { throw new Error('Server does not support this extended request') },
    (from, to, cb) => cb(failure(8)),
  ]) {
    const { sftp, moves, save, nodes } = fixture()
    sftp.ext_openssh_rename = unsupported
    await save({ preferAtomic: true, hooks: { beforePublish() { moves.push('guard') } } })
    assert.deepEqual(moves, ['guard', 'guard', 'backup', 'publish'])
    assert.deepEqual([...nodes], [[target, file('saved')]])
  }
  const { sftp, nodes, moves, save } = fixture()
  sftp.ext_openssh_rename = (from, to, cb) => { nodes.set(target, file('new')); cb(failure(8)) }
  await assert.rejects(save({ preferAtomic: true }), { code: 'TRANSFER_BASELINE_CHANGED' })
  assert.deepEqual(moves, [])
  assert.deepEqual([...nodes], [[target, file('new')]])
})

test('LINK-04 failed or unacknowledged atomic rename never publishes twice', async () => {
  const { sftp, nodes, moves, save } = fixture()
  const atomic = sftp.ext_openssh_rename
  sftp.ext_openssh_rename = (from, to, cb) => cb(failure(3))
  await assert.rejects(save({ preferAtomic: true }), withReceipt(3, { needsRecovery: false }))
  assert.deepEqual(moves, [])
  assert.deepEqual([...nodes], [[target, file('old')]])
  sftp.ext_openssh_rename = (from, to, cb) => atomic(from, to, () => cb(new Error('No response from server')))
  await assert.rejects(save({ preferAtomic: true }), withReceipt(undefined, {
    originalState: 'unknown', needsRecovery: true, residualBackup: false, writtenSha256: sha(bytes),
  }))
  assert.deepEqual(moves, ['atomic'])
  assert.deepEqual([...nodes], [[target, file('saved')]])
})
