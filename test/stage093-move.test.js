import test from 'node:test'
import assert from 'node:assert/strict'
import { posix as path } from 'node:path'
import { moveRemote, FILE_MOVE_LIMITS } from '../src/host/file-move.js'

const error = code => Object.assign(new Error('test failure'), { code })
class Remote {
  constructor() {
    this.nodes = new Map(); this.calls = []; this.ino = 0; this.hook = null; this.handles = new Map(); this.nextHandle = 0
    this.put('/', 'directory').put('/src', 'directory').put('/dst', 'directory')
    for (const method of ['realpath', 'lstat', 'opendir', 'readdir', 'close', 'rename', 'ext_openssh_rename', 'rmdir']) this[method] = (...args) => {
      const cb = args.pop(); this.calls.push({ method, args })
      queueMicrotask(() => {
        try { if (this.hook?.(method, args, cb)) return; cb(null, this.run(method, args)) } catch (e) { cb(e) }
      })
    }
  }
  put(p, type = 'file', text = '', extra = {}) {
    this.nodes.set(p, { mode: ({ file: 0o100640, directory: 0o040750, symlink: 0o120777, other: 0o010600 })[type], size: Buffer.byteLength(text), mtime: 100, uid: 7, gid: 8, ino: ++this.ino, text, ...extra }); return this
  }
  children(p) { return [...this.nodes.keys()].filter(n => n !== p && path.dirname(n) === p) }
  resolve(p) {
    let value = p
    for (let i = 0; i < 16; i++) {
      let found = false, current = '/'
      for (const part of value.split('/').filter(Boolean)) {
        current = path.join(current, part); const n = this.nodes.get(current)
        if ((n?.mode & 0o170000) === 0o120000) { value = n.text + value.slice(current.length); found = true; break }
      }
      if (!found) { if (!this.nodes.has(value)) throw error(2); return value }
    }
    throw error(4)
  }
  run(method, args) {
    const [p, dst] = args
    if (method === 'realpath') return this.resolve(p)
    if (method === 'close') { this.handles.delete(p); return }
    if (method === 'readdir') {
      assert.ok(Buffer.isBuffer(p), 'must use bounded handle reads')
      const h = this.handles.get(p); assert.ok(h)
      const batch = h.entries.slice(h.offset, h.offset + 2); h.offset += batch.length
      return batch.length ? batch : false
    }
    const node = this.nodes.get(p); if (!node) throw error(2)
    if (method === 'lstat') { const { text, ...attrs } = node; return { ...attrs } }
    if (method === 'opendir') { assert.equal(node.mode & 0o170000, 0o040000); const handle = Buffer.from(String(++this.nextHandle)); this.handles.set(handle, { entries: this.children(p).map(filename => ({ filename: path.basename(filename) })), offset: 0 }); return handle }
    if (method === 'rmdir') { assert.equal(this.children(p).length, 0); this.nodes.delete(p); return }
    if (method === 'rename' || method === 'ext_openssh_rename') {
      if (method === 'rename' && this.nodes.has(dst)) throw error(4)
      const contents = [...this.nodes].filter(([n]) => n === p || n.startsWith(p + '/'))
      for (const [n, value] of contents) { this.nodes.delete(n); this.nodes.set(dst + n.slice(p.length), value) }
      return
    }
    throw new Error('unexpected method')
  }
  writes() { return this.calls.filter(c => ['rename', 'ext_openssh_rename', 'rmdir', 'unlink'].includes(c.method)) }
}
const request = (names = ['a'], extra = {}) => ({ dir: '/src', destination: '/dst', names, policy: 'preview', ...extra })
const preview = (r, names, extra) => moveRemote(r, request(names, extra))
async function apply(r, names, policy = 'overwrite', extra = {}, signal) {
  const p = await preview(r, names, extra)
  return moveRemote(r, request(names, { ...extra, policy, revision: p.revision }), signal)
}
const fixture = () => new Remote().put('/src/tree', 'directory').put('/src/tree/nested', 'directory').put('/src/tree/nested/same', 'file', 'new').put('/src/tree/fresh', 'file', 'fresh').put('/dst/tree', 'directory').put('/dst/tree/nested', 'directory').put('/dst/tree/nested/same', 'file', 'old').put('/dst/tree/only', 'file', 'keep')

test('preview is readonly and reports nested conflicts, merge, types and canonical destination', async () => {
  const r = fixture().put('/alias', 'symlink', '/dst').put('/src/new').put('/src/bad').put('/dst/bad', 'directory')
  const p = await preview(r, ['tree', 'new', 'bad'], { destination: '/alias' })
  assert.match(p.revision, /^[a-f0-9]{64}$/); assert.equal(p.destination, '/dst'); assert.equal(p.items[0].status, 'merge'); assert.equal(p.items[0].conflicts, 1)
  assert.ok(p.items[0].reason.includes('nested/same')); assert.equal(p.items[1].status, 'ready'); assert.equal(p.items[2].status, 'blocked'); assert.equal(r.writes().length, 0)
})

test('merge overwrite preserves target-only files and file metadata, and removes only empty source directories', async () => {
  const r = fixture(), original = { ...r.nodes.get('/src/tree/nested/same') }
  const result = await apply(r, ['tree'])
  assert.equal(result.items[0].status, 'moved'); assert.equal(r.nodes.has('/src/tree'), false)
  assert.deepEqual(r.nodes.get('/dst/tree/nested/same'), original); assert.equal(r.nodes.get('/dst/tree/only').text, 'keep')
  assert.equal(r.nodes.get('/dst/tree/fresh').text, 'fresh'); assert.equal(r.writes().filter(c => c.method === 'ext_openssh_rename').length, 1)
  assert.equal(r.handles.size, 0)
})

test('skip still merges nonconflicting children and leaves both conflicting files in place', async () => {
  const r = fixture(), result = await apply(r, ['tree'], 'skip')
  assert.equal(result.items[0].status, 'partial'); assert.equal(result.items[0].skipped, 1); assert.equal(result.items[0].failed, 0)
  assert.equal(r.nodes.get('/src/tree/nested/same').text, 'new'); assert.equal(r.nodes.get('/dst/tree/nested/same').text, 'old'); assert.equal(r.nodes.get('/dst/tree/only').text, 'keep')
  assert.equal(r.nodes.has('/src/tree/fresh'), false); assert.equal(r.nodes.has('/src/tree'), true)
})

test('unsupported atomic overwrite preserves both files without unlink or rename fallback', async () => {
  for (const mode of ['absent', 'unsupported', 'ssh2']) {
    const r = new Remote().put('/src/a', 'file', 'new').put('/dst/a', 'file', 'old')
    if (mode === 'absent') r.ext_openssh_rename = undefined
    else if (mode === 'ssh2') r.ext_openssh_rename = () => { throw new Error('Server does not support this extended request') }
    else r.hook = (method, args, cb) => { if (method === 'ext_openssh_rename') { cb(error(8)); return true } }
    const result = await apply(r); assert.equal(result.items[0].status, 'failed'); assert.match(result.items[0].reason, /原子覆盖/)
    assert.equal(r.nodes.get('/src/a').text, 'new'); assert.equal(r.nodes.get('/dst/a').text, 'old'); assert.equal(r.writes().some(c => c.method === 'rename' || c.method === 'unlink'), false)
  }
})

test('symlinks move as opaque entries; existing links are blocked in preview and refused under either policy', async () => {
  const r = new Remote().put('/src/a', 'symlink', '/missing').put('/src/b', 'symlink', '/src').put('/dst/b', 'symlink', '/dst')
  const p = await preview(r, ['b']); assert.equal(p.items[0].status, 'blocked'); assert.match(p.items[0].reason, /符号链接不覆盖/)
  const result = await apply(r, ['a', 'b']); assert.equal(result.items[0].status, 'moved'); assert.equal(result.items[1].status, 'failed')
  assert.equal(r.nodes.get('/dst/a').text, '/missing'); assert.equal(r.nodes.get('/dst/b').text, '/dst'); assert.equal(r.nodes.has('/src/b'), true)
  assert.equal(r.calls.some(c => c.method === 'readdir' && ['/src/a', '/src/b', '/dst/b'].includes(c.args[0])), false)
  assert.equal((await apply(r, ['b'], 'skip')).items[0].status, 'failed')
})

test('nested type mismatch and one denied move preserve successes and report the exact failing path', async () => {
  const r = fixture().put('/src/tree/mismatch').put('/dst/tree/mismatch', 'directory').put('/src/second', 'file', 'yes')
  r.hook = (method, args, cb) => { if (method === 'ext_openssh_rename') { cb(error(3)); return true } }
  const result = await apply(r, ['tree', 'second'])
  assert.equal(result.items[0].status, 'partial'); assert.equal(result.items[0].failed, 2); assert.equal(result.items[1].status, 'moved')
  assert.equal(r.nodes.has('/src/tree/nested/same'), true); assert.equal(r.nodes.has('/src/tree/mismatch'), true); assert.equal(r.nodes.get('/dst/tree/only').text, 'keep')
  assert.ok(result.issues.some(i => i.path.includes('/src/tree/nested/same'))); assert.match(result.items[0].reason, /mismatch/)
})

test('stale nested metadata or target identity refuses the entire apply before writes', async () => {
  for (const mutate of [r => r.nodes.get('/src/tree/nested/same').mtime++, r => r.put('/dst', 'directory')]) {
    const r = fixture(), p = await preview(r, ['tree']); mutate(r)
    await assert.rejects(moveRemote(r, request(['tree'], { policy: 'overwrite', revision: p.revision })), { code: 'FILE_MOVE_CHANGED', status: 409 }); assert.equal(r.writes().length, 0)
  }
})

test('same directory, descendant aliases and overlapping selected destinations are blocked readonly', async () => {
  const r = new Remote().put('/src/a', 'directory').put('/src/a/child', 'directory').put('/alias', 'symlink', '/src/a/child')
  for (const destination of ['/src', '/src/a', '/alias']) { const p = await preview(r, ['a'], { destination }); assert.equal(p.items[0].status, 'blocked') }
  assert.equal(r.writes().length, 0)
})

test('preview revisions are bound to the session even when remote metadata matches', async () => {
  const r = new Remote().put('/src/a'), p = await preview(r, ['a'], { sessionId: 'session-a' })
  const other = await preview(r, ['a'], { sessionId: 'session-b' }); assert.notEqual(p.revision, other.revision)
  await assert.rejects(moveRemote(r, request(['a'], { sessionId: 'session-b', policy: 'overwrite', revision: p.revision })), { code: 'FILE_MOVE_CHANGED', status: 409 })
  assert.equal(r.writes().length, 0)
})

test('input validation rejects traversal, controls, duplicates, invalid policies and missing revisions', async () => {
  const r = new Remote()
  await assert.rejects(preview(r, [String.fromCharCode(0xd800)]), { code: 'INVALID_MOVE_NAMES' })
  await assert.rejects(preview(r, ['a'], { destination: '/' + String.fromCharCode(0xdc00) }), { code: 'INVALID_PATH' })
  for (const names of [[], ['..'], ['.'], ['a/b'], ['a' + String.fromCharCode(92) + 'b'], ['a' + String.fromCharCode(0)], ['a', 'a'], Array.from({ length: 129 }, (_, i) => String(i))]) await assert.rejects(preview(r, names), { code: 'INVALID_MOVE_NAMES', status: 400 })
  for (const dir of ['relative', '/a/../b', '/a//b', '/a/', '/a' + String.fromCharCode(0)]) await assert.rejects(preview(r, ['a'], { dir }), { code: 'INVALID_PATH' })
  await assert.rejects(preview(r, ['a'], { policy: 'delete' }), { code: 'INVALID_MOVE_POLICY' }); await assert.rejects(moveRemote(r, request(['a'], { policy: 'skip' })), { code: 'FILE_MOVE_REVISION_REQUIRED' })
  assert.equal(r.calls.length, 0)
})

test('directory depth and entry limits reject before writes', async () => {
  const r = new Remote(); let p = '/src'
  for (let i = 0; i < FILE_MOVE_LIMITS.depth + 2; i++) { p += '/d'; r.put(p, 'directory') }
  await assert.rejects(preview(r, ['d']), { code: 'FILE_MOVE_LIMIT', status: 413 }); assert.equal(r.writes().length, 0)
  const many = new Remote().put('/src/a', 'directory'); many.hook = (method, args, cb) => { if (method === 'readdir') { cb(null, new Array(FILE_MOVE_LIMITS.items + 1).fill({ filename: 'x' })); return true } }
  await assert.rejects(preview(many), { code: 'FILE_MOVE_LIMIT' }); assert.equal(many.writes().length, 0)
  assert.equal(r.handles.size, 0); assert.equal(many.handles.size, 0)
})

test('cancel during read rejects promptly; cancellation after a completed write preserves accurate partial results', async () => {
  const r = new Remote().put('/src/a'), abort = new AbortController()
  r.hook = method => { if (method === 'lstat') { abort.abort(); return true } }
  await assert.rejects(moveRemote(r, request(), abort.signal), { code: 'FILE_MOVE_CANCELLED' }); assert.equal(r.writes().length, 0)
  const r2 = new Remote().put('/src/a').put('/src/b'), stop = new AbortController(), p = await preview(r2, ['a', 'b'])
  r2.hook = (method, args, cb) => { if (method === 'rename') { r2.run(method, args); stop.abort(); cb(null); return true } }
  const result = await moveRemote(r2, request(['a', 'b'], { policy: 'skip', revision: p.revision }), stop.signal)
  assert.equal(result.cancelled, true); assert.equal(result.items[0].status, 'moved'); assert.equal(result.items[1].status, 'skipped'); assert.equal(r2.nodes.has('/src/b'), true); assert.equal(r2.writes().length, 1)
})

test('directory identity changes during apply are detected before the next rename', async () => {
  const r = new Remote().put('/src/a').put('/src/b'), p = await preview(r, ['a', 'b'])
  r.hook = (method, args, cb) => { if (method === 'rename' && args[0] === '/src/a') { r.run(method, args); r.put('/dst', 'symlink', '/elsewhere'); cb(null); return true } }
  const result = await moveRemote(r, request(['a', 'b'], { policy: 'skip', revision: p.revision }))
  assert.equal(result.items[0].status, 'moved'); assert.equal(result.items[1].status, 'failed'); assert.equal(r.nodes.has('/src/b'), true); assert.equal(r.writes().length, 1)
})

test('whole directories use a single rename with opaque links and preserved metadata', async () => {
  const r = new Remote().put('/src/a', 'directory').put('/src/a/data', 'file', 'contents').put('/src/a/link', 'symlink', '/outside').put('/src/empty', 'directory')
  const original = { ...r.nodes.get('/src/a') }, result = await apply(r, ['a', 'empty'])
  assert.ok(result.items.every(i => i.status === 'moved')); assert.equal(r.writes().length, 2)
  assert.deepEqual(r.nodes.get('/dst/a'), original); assert.equal(r.nodes.get('/dst/a/data').text, 'contents'); assert.equal(r.nodes.get('/dst/a/link').text, '/outside'); assert.equal(r.handles.size, 0)
})

test('a destination appearing after preview scan is preserved when execution rechecks it', async () => {
  const r = new Remote().put('/src/a', 'file', 'new'), p = await preview(r); let reads = 0
  r.hook = (method, args) => { if (method === 'lstat' && args[0] === '/dst/a' && ++reads === 2) r.put('/dst/a', 'file', 'arrived') }
  const result = await moveRemote(r, request(undefined, { policy: 'overwrite', revision: p.revision }))
  assert.equal(result.items[0].status, 'failed'); assert.equal(r.nodes.get('/src/a').text, 'new'); assert.equal(r.nodes.get('/dst/a').text, 'arrived'); assert.equal(r.writes().length, 0)
})

test('cancelled directory reads and late open callbacks release their handles', async () => {
  for (const phase of ['opendir', 'readdir']) {
    const r = new Remote().put('/src/a', 'directory'), stop = new AbortController()
    r.hook = (method, args, cb) => { if (method === phase) { const value = r.run(method, args); stop.abort(); cb(null, value); return true } }
    await assert.rejects(moveRemote(r, request(), stop.signal), { code: 'FILE_MOVE_CANCELLED' })
    assert.equal(r.handles.size, 0); assert.equal(r.writes().length, 0)
  }
})

test('nested special files block a whole-tree rename and noncanonical server directory entries are refused', async () => {
  const r = new Remote().put('/src/a', 'directory').put('/src/a/fifo', 'other')
  const p = await preview(r); assert.equal(p.items[0].status, 'blocked'); assert.ok(p.items[0].reason.includes('/src/a/fifo'))
  assert.equal((await apply(r)).items[0].status, 'failed'); assert.equal(r.writes().length, 0)
  const bad = new Remote().put('/src/a', 'directory'); let sent = false
  bad.hook = (method, args, cb) => { if (method === 'readdir' && !sent) { sent = true; cb(null, [{ filename: '../outside' }]); return true } }
  assert.equal((await preview(bad)).items[0].status, 'blocked'); assert.equal(bad.handles.size, 0); assert.equal(bad.writes().length, 0)
})
