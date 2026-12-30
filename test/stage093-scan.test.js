import test from 'node:test'
import assert from 'node:assert/strict'
import { scanRemote } from '../src/host/file-scan.js'
import { FileScan } from '../src/client/file-scan.js'

const entry = (filename, mode = 0o100644, size = 5) => ({ filename, attrs: { mode, size } })
const dir = name => entry(name, 0o40755)
const search = (query, showHidden = false) => ({ path: '/root', kind: 'search', query, showHidden })
const size = { path: '/root', kind: 'size', showHidden: false }

// Only read-only metadata and packet APIs exist on this double.
function remote(tree, modes = {}) {
  const opened = [], closed = []
  return {
    opened, closed,
    lstat(path, done) { done(null, { mode: modes[path] ?? 0o40755 }) },
    opendir(path, done) {
      const packets = tree[path]
      if (!packets) return done({ code: 3 })
      opened.push(path)
      done(null, { path, packets: [...packets] })
    },
    readdir(handle, options, done) {
      assert.equal(options.full, true)
      if (!handle.packets.length) return done({ code: 1 })
      done(null, handle.packets.shift())
    },
    close(handle, done) { closed.push(handle.path); done() },
  }
}

const tree = {
  '/root': [[dir('.'), dir('..')], [dir('Lib'), dir('.secret'), entry('alias', 0o120777), entry('pipe', 0o010600)]],
  '/root/Lib': [[entry('Main.TXT', 0o100644, 11), entry('.hidden.txt')]],
  '/root/.secret': [[entry('main.txt')]],
}

test('search uses literal case-insensitive names or paths and prunes hidden subtrees', async () => {
  const fs = remote(tree)
  const found = await scanRemote(fs, search(' .txt '))
  assert.equal(found.complete, true)
  assert.deepEqual(found.items, [{ path: '/root/Lib/Main.TXT', type: 'file' }])
  assert.deepEqual(fs.opened, ['/root', '/root/Lib'])
  assert.deepEqual(fs.closed, fs.opened)
  assert.equal((await scanRemote(remote(tree), search('txt', true))).items.length, 3)
  assert.deepEqual((await scanRemote(remote(tree), search('LIB/m'))).items, found.items)
  assert.deepEqual((await scanRemote(remote(tree), search('.*'))).items, [])
  assert.deepEqual((await scanRemote(remote(tree), search('ALIAS'))).items, [{ path: '/root/alias', type: 'symlink' }])
})

test('size includes dotfiles but never reads through links or counts special nodes', async () => {
  const fs = remote(tree)
  const result = await scanRemote(fs, size)
  assert.equal(result.bytes, 21)
  assert.equal(result.complete, true)
  assert.deepEqual([result.files, result.directories, result.links, result.special], [3, 2, 1, 1])
  assert.deepEqual(fs.opened, Object.keys(tree))
  assert.deepEqual(fs.closed, fs.opened)
})

test('rejects malformed requests, linked roots and permission errors before claiming any result', async () => {
  const fs = remote({})
  for (const request of [null, { ...size, kind: 'exec' }, { ...size, path: './x' }, { ...size, path: '/a/../b' },
    { ...size, path: '/x\0' }, search(' '), search('a'.repeat(257)), search('file', 'false')]) {
    await assert.rejects(scanRemote(fs, request), { status: 400 })
  }
  await assert.rejects(scanRemote(fs, size), { status: 403, code: 'SFTP_PERMISSION_DENIED' })
  for (const path of ['/root', '/root/sub']) {
    const linked = remote(tree, { '/root': 0o120777 })
    await assert.rejects(scanRemote(linked, { ...size, path }), { status: 409, code: 'SFTP_NOT_DIRECTORY' })
    assert.deepEqual(linked.opened, [])
  }
})

test('partial results surface unreadable folders, replaced links, duplicate or invalid records and unsafe sizes', async () => {
  const fs = remote({ '/root': [[dir('denied'), dir('changed'), dir('../outside'), entry('x'), entry('x'),
    entry('zero', 0o100644, 0), entry('bad', 0o100644, -1), entry('huge', 0o100644, Number.MAX_SAFE_INTEGER), entry('unknown', 0)]] },
  { '/root/changed': 0o120777 })
  const result = await scanRemote(fs, size)
  assert.equal(result.complete, false)
  assert.deepEqual(result.issues, { unreadable: 2, invalid: 3, size: 2 })
  assert.deepEqual(fs.opened, ['/root'])
  assert.equal(result.bytes, 5)
})

test('bounds matches, traversal depth, queue length and even endless dot packets', async () => {
  const many = remote({ '/root': [Array.from({ length: 320 }, (_, i) => entry(`x${i}`))] })
  const matches = await scanRemote(many, search('x'))
  assert.equal(matches.items.length, 300)
  assert.equal(matches.issues.matches, 1)
  assert.deepEqual(many.closed, many.opened)
  const deep = remote(Object.fromEntries(Array.from({ length: 35 }, (_, i) => ['/root' + '/d'.repeat(i), [[dir('d')]]])))
  assert.equal((await scanRemote(deep, size)).issues.depth, 1)
  assert.equal(deep.opened.length, 33)
  const wide = remote({ '/root': [Array.from({ length: 520 }, (_, i) => dir(String(i)))] })
  assert.equal((await scanRemote(wide, size)).issues.directories, 9)
  const dots = remote({ '/root': [] })
  dots.readdir = (handle, done) => done(null, Array(1000).fill(dir('.')))
  assert.equal((await scanRemote(dots, size)).issues.entries, 1)
  assert.deepEqual(dots.closed, dots.opened)
})

test('cancellation interrupts stalled operations, closes handles and preserves timeout status', async () => {
  for (const method of ['opendir', 'readdir', 'close']) {
    const abort = new AbortController()
    const fs = remote(tree)
    let late
    fs[method] = (arg, done) => { late = done; abort.abort() }
    await assert.rejects(scanRemote(fs, size, abort.signal), { code: 'SCAN_ABORTED', status: 499 })
    late(null, { path: '/root' })
    if (method !== 'close') assert.deepEqual(fs.closed, ['/root'])
  }
  const signal = AbortSignal.abort(Object.assign(new Error('timeout'), { status: 504, code: 'SCAN_TIMEOUT' }))
  await assert.rejects(scanRemote(remote(tree), size, signal), { status: 504, code: 'SCAN_TIMEOUT' })
})

// Exercise the component's request contract without a browser or live SSH session.
function dialog(job, api, navigateSafe) {
  const state = [], refs = []
  let i, j, cleanup, closes = 0
  const R = {
    useState(initial) {
      const index = i++
      if (!(index in state)) state[index] = initial
      return [state[index], value => { state[index] = value }]
    },
    useRef(current) { return refs[j++] ??= { current } },
    useLayoutEffect(effect) { cleanup ??= effect() },
  }
  const h = (type, props, ...children) => ({ ...props, type, children: children.flat() })
  const controller = { navigateSafe }
  function render() {
    i = j = 0
    const root = FileScan({ h, R, job, sessionId: 'demo', api, controller, onClose: () => { closes++ } })
    const nodes = []
    function walk(node) {
      if (node == null) return
      nodes.push(node)
      node.children?.forEach(walk)
    }
    walk(root)
    return nodes
  }
  return { render, unmount: () => cleanup(), closes: () => closes }
}

test('search waits for submit, posts the requested scope, then locates the selected path', async () => {
  let request, navigation
  const panel = dialog({ kind: 'search', path: '/root', showHidden: true }, async (url, options) => {
    request = { url, ...options }
    return { ok: true, ...await scanRemote(remote(tree), options.body) }
  }, async (path, options) => { navigation = { path, ...options }; return true })
  panel.render().find(node => node.type === 'input').onChange({ target: { value: ' lib/M ' } })
  assert.equal(request, undefined)
  panel.render().find(node => node.type === 'form').onSubmit({ preventDefault() {} })
  assert.equal(request.url, '/files/scan')
  assert.equal(request.method, 'POST')
  assert.deepEqual(request.body, { ...search('lib/M', true), sessionId: 'demo' })
  assert.equal(request.signal.aborted, false)
  await new Promise(resolve => setImmediate(resolve))
  const match = panel.render().find(node => node.className === 'xd-scan-results').children[0]
  await match.onClick()
  assert.equal(navigation.path, '/root/Lib/Main.TXT')
  assert.equal(navigation.locate, true)
  assert.equal(navigation.signal.aborted, false)
  assert.equal(panel.closes(), 1)
})

test('size starts on demand, distinguishes partial totals and aborts on Escape or unmount', async () => {
  const partial = await scanRemote(remote({ '/root': [[dir('denied'), entry('.private')]] }), size)
  const panel = dialog(size, async () => ({ ok: true, ...partial }))
  panel.render()
  await Promise.resolve()
  const nodes = panel.render()
  assert.ok(nodes.some(node => node.className === 'xd-scan-warning'))
  assert.ok(nodes.includes('已统计 5 字节（部分）'))
  assert.ok(!nodes.includes('总计 5 字节'))
  for (const escape of [true, false]) {
    let pending
    const waiting = dialog(size, (url, options) => { pending = options; return new Promise(() => {}) })
    const root = waiting.render().find(node => node.role === 'dialog')
    assert.deepEqual(pending.body, { ...size, sessionId: 'demo' })
    if (escape) root.onKeyDown({ key: 'Escape', stopPropagation() {}, preventDefault() {} })
    else waiting.unmount()
    assert.equal(waiting.closes(), escape ? 1 : 0)
    assert.equal(pending.signal.aborted, true)
  }
})

test('a link match is revealed in its parent, never probed as a folder', async () => {
  let navigation
  const panel = dialog({ kind: 'search', path: '/', showHidden: false }, async (url, options) => {
    const fs = remote({ '/': [[entry('alias', 0o120777)]] })
    return { ok: true, ...await scanRemote(fs, options.body) }
  }, async (path, options) => { navigation = { path, ...options }; return true })
  panel.render().find(node => node.type === 'input').onChange({ target: { value: 'alias' } })
  panel.render().find(node => node.type === 'form').onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  await panel.render().find(node => node.className === 'xd-scan-results').children[0].onClick()
  assert.equal(navigation.path, '/')
  assert.equal(navigation.revealName, 'alias')
  assert.equal(navigation.locate, true)
})

test('EOF is distinct from a failed READDIR, and errors still release the directory handle', async () => {
  const fs = remote(tree)
  fs.readdir = (handle, done) => done({ code: 3 })
  await assert.rejects(scanRemote(fs, size), { status: 403, code: 'SFTP_PERMISSION_DENIED' })
  assert.deepEqual(fs.opened, fs.closed)
  const empty = remote(tree)
  empty.readdir = (handle, done) => done(null, false)
  const result = await scanRemote(empty, size)
  assert.equal(result.complete, true)
  assert.equal(result.bytes, 0)
  assert.deepEqual(empty.opened, empty.closed)
})
