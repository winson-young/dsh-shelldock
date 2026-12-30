import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { handleRemoteApi } from '../src/host/api-remote.js'

function fixture() {
  const files = new Map([['/a', 0o104644], ['/b', 0o100644], ['/dir', 0o043755], ['/dir/c', 0o100640], ['/link', 0o120777]])
  const calls = [], writes = []
  let opened = 0, closed = 0
  const channel = {
    realpath(p, cb) { cb(null, p) },
    lstat(p, cb) { files.has(p) ? cb(null, { mode: files.get(p), size: 0, uid: 9 }) : cb({ code: 2 }) },
    stat(p, cb) { channel.lstat(p, cb) },
    setstat(p, { mode }, cb) { writes.push([p, mode]); files.set(p, (files.get(p) & 0o170000) | mode); cb() },
    rename(p, q, cb) { if (files.has(q)) return cb({ code: 4 }); writes.push([p, q]); files.set(q, files.get(p)); files.delete(p); cb() },
  }
  const client = { sftp(done) {
    opened++
    const sftp = { end() { closed++ } }
    for (const name of Object.keys(channel)) sftp[name] = (...args) => { calls.push([name, args[0]]); channel[name](...args) }
    done(null, sftp)
  } }
  async function request(action, input, { method = 'POST', res = new EventEmitter() } = {}) {
    let result
    const route = '/files/' + action
    const connections = { getSessionClient: id => id === 's' ? client : null }
    const handled = await handleRemoteApi({ method, route, req: {}, res, connections, readJson: async () => ({ sessionId: 's', dir: '/', ...input }),
      send: (_, status, data) => { assert.equal(status, 200); result = data } })
    assert.equal(handled, true); assert.equal(result.ok, true); return result
  }
  return { request, files, channel, writes, calls, count: () => [opened, closed] }
}

test('FILE-07 reads stat on demand and changes only the nine requested bits on one entry', async () => {
  const f = fixture()
  for (const [name, mode, expected] of [['a', 0o754, 0o4754], ['dir', 0o700, 0o3700]]) {
    const r = await f.request('chmod', { name })
    assert.equal(r.mode, f.files.get('/' + name) & 0o7777)
    assert.ok(f.calls.some(([m, p]) => m === 'stat' && p === '/' + name))
    const saved = await f.request('chmod', { name, mode, revision: r.revision })
    assert.equal(saved.mode, expected); assert.notEqual(saved.revision, r.revision)
  }
  assert.deepEqual(f.writes, [['/a', 0o4754], ['/dir', 0o3700]])
  assert.equal(f.files.get('/dir/c'), 0o100640)
  assert.deepEqual(f.count(), [4, 4])
})

test('FILE-07 refuses links, unauthorized special bits, stale revisions and failed readback', async () => {
  const f = fixture()
  const read = name => f.request('chmod', { name })
  await assert.rejects(read('link'), { code: 'INVALID_KIND' })
  assert.equal(f.calls.some(([m]) => m === 'stat'), false)
  const { revision } = await read('a')
  const write = mode => f.request('chmod', { name: 'a', revision, mode })
  for (const mode of [-1, '755', null, 0o7777]) await assert.rejects(write(mode), { code: 'INVALID_MODE' })
  f.files.set('/a', 0o100600)
  await assert.rejects(write(0o700), { code: 'FILE_CHANGED' })
  f.files.set('/a', 0o104644)
  f.channel.setstat = (p, attrs, cb) => cb({ code: 3 })
  await assert.rejects(write(0o700), { status: 403 })
  f.channel.setstat = (p, attrs, cb) => cb()
  await assert.rejects(write(0o700), { code: 'MODE_MISMATCH' })
  assert.deepEqual(f.writes, [])
})

const changes = ['a', 'b'].map(oldName => ({ oldName, newName: '新-' + oldName }))
test('rename preview blocks collisions and swaps without staging or writing names', async () => {
  const f = fixture()
  for (const targets of [['b', 'a'], ['dir', 'test'], ['z', 'z']]) {
    const input = { changes: changes.map(({ oldName }, i) => ({ oldName, newName: targets[i] })) }
    const preview = await f.request('rename-many', input)
    assert.ok(preview.items.some(item => item.status === 'blocked'))
    await assert.rejects(f.request('rename-many', { ...input, revision: preview.revision }), { status: 409 })
  }
  for (const bad of ['../a', '\ufeff', '\u0000', '\ud800', 'a'.repeat(256)]) {
    await assert.rejects(f.request('rename-many', { changes: [{ oldName: 'a', newName: bad }] }), { status: 400 })
  }
  assert.deepEqual(f.writes, [])
})

test('rename verifies all entries first, then preserves success and reports per-name denial', async () => {
  const f = fixture()
  const { revision } = await f.request('rename-many', { changes })
  const submit = () => f.request('rename-many', { changes, revision })
  f.files.set('/新-b', 0o100600)
  await assert.rejects(submit(), { code: 'FILE_CHANGED' }); assert.deepEqual(f.writes, [])
  f.files.delete('/新-b')
  const rename = f.channel.rename
  f.channel.rename = (p, q, cb) => p === '/b' ? cb({ code: 3 }) : rename(p, q, cb)
  const result = await submit()
  assert.deepEqual(result.items.map(item => item.status), ['renamed', 'failed'])
  assert.match(result.items[1].reason, /无权限/)
  assert.ok(f.files.has('/b')); assert.deepEqual(f.writes, [['/a', '/新-a']])
  await assert.rejects(submit(), { status: 409 })
})

test('new operations reject wrong methods, require a connected session and release a cancelled channel', async () => {
  const f = fixture()
  for (const op of ['scan', 'move', 'chmod', 'rename-many']) {
    await assert.rejects(f.request(op, {}, { method: 'GET' }), { status: 405 })
    await assert.rejects(f.request(op, { sessionId: 'bad' }), { status: 409 })
  }
  const res = new EventEmitter()
  f.channel.lstat = () => {}
  for (const method of ['opendir', 'readdir', 'close']) f.channel[method] = () => assert.fail(method)
  const scan = f.request('scan', { path: '/', kind: 'size', showHidden: true }, { res })
  await new Promise(resolve => setImmediate(resolve))
  res.emit('close')
  await assert.rejects(scan, { status: 499 })
  assert.deepEqual(f.count(), [1, 1])
})

test('a write holds the session lock through readback and prevents repeat submission', async () => {
  const f = fixture()
  const { revision } = await f.request('chmod', { name: 'b' })
  let resume
  const set = f.channel.setstat
  f.channel.setstat = (...args) => { resume = () => set(...args) }
  const submit = () => f.request('chmod', { revision, name: 'b', mode: 0o700 })
  const first = submit(); await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(submit(), { code: 'FILES_BUSY' })
  resume(); await first
  assert.deepEqual(f.writes, [['/b', 0o700]])
})
