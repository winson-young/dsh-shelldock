import test from 'node:test'
import assert from 'node:assert/strict'
import { createFileBrowserController } from '../src/client/file-browser-model.js'
import { favoriteKey, followDirectory, readFavorites, setFavorite, Places } from '../src/client/file-places.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const files = (path, ...names) => ({ path, entries: names.map(name => ({ name, type: 'file' })) })
const denied = () => Object.assign(new Error('denied'), { code: 'SFTP_PERMISSION_DENIED' })
function browser(t, read) {
  const calls = []
  const api = async (url, options) => {
    const path = new URL(url, 'https://test').searchParams.get('path')
    calls.push(path)
    return read?.(path, options) ?? files(path || '/home')
  }
  function pane() {
    const controller = createFileBrowserController({ api, sessionId: 'same' })
    t.after(controller.dispose)
    return controller
  }
  return { controller: pane(), calls, pane }
}

test('safe reads never show partial results or destroy the previous selection, search and address on failure', async t => {
  const { controller: c } = browser(t, (path, { onBatch }) => {
    onBatch(files(path, 'partial'))
    if (path === '/denied') throw denied()
    return files(path, 'bread', 'apple')
  })
  await c.navigate('/start')
  c.setSearchText('bread'); c.submitSearch(); c.selectNames(['bread'], 'bread'); c.setInput('/draft')
  const before = c.getSnapshot()
  const events = []
  const unsubscribe = c.subscribe(snapshot => events.push(snapshot))
  const errors = []
  assert.equal(await c.navigateSafe('/denied', { onError: error => errors.push(error.code) }), false)
  assert.deepEqual(errors, ['SFTP_PERMISSION_DENIED'])
  assert.equal(await c.navigateSafe('/next', { revealName: 'absent' }), false)
  assert.equal(await c.navigateSafe('/nul\0'), false)
  assert.equal(c.getSnapshot(), before)
  assert.equal(events.length, 1)
  assert.equal(await c.navigateSafe('/next', { revealName: 'apple' }), true)
  assert.equal(events.length, 2)
  unsubscribe()
  const current = c.getSnapshot()
  assert.deepEqual(current.selectedNames, ['apple'])
  assert.equal(current.activeName, 'apple')
  assert.equal(current.activeIndex, 0)
  assert.equal(current.searchOpen, false)
  assert.equal(current.visit, before.visit + 1)
  assert.deepEqual(current.recentPaths, ['/next', '/start'])
  assert.equal(await c.back(), true)
  assert.equal(c.getSnapshot().path, '/start')
})

test('reverse lookup gives directories priority and resolves explicit home paths on the SFTP server', async t => {
  const { controller: c, calls } = browser(t, path => {
    if (path === '.' || path === './logs') return files('/home' + path.slice(1), 'a file')
    if (path === '/') return files('/', 'root.txt')
    if (path === '/parent') return { path, entries: [{ name: 'private', type: 'directory' }] }
    throw denied()
  })
  assert.equal(await c.navigateSafe('./logs', { locate: true }), true)
  assert.equal(c.getSnapshot().path, '/home/logs')
  assert.equal(await c.navigateSafe('./a file', { locate: true }), true)
  assert.equal(c.getSnapshot().activeName, 'a file')
  assert.equal(await c.navigateSafe('/root.txt', { locate: true }), true)
  assert.equal(c.getSnapshot().activeName, 'root.txt')
  const before = c.getSnapshot()
  assert.equal(await c.navigateSafe('/parent/private', { locate: true }), false)
  assert.equal(await c.navigateSafe('/parent/bad/', { locate: true }), false)
  assert.equal(c.getSnapshot(), before)
  assert.deepEqual(calls, ['./logs', './a file', '.', '/root.txt', '/', '/parent/private', '/parent', '/parent/bad'])
})

test('cancel, manual navigation and superseding requests invalidate both stages of reverse lookup', async t => {
  const pending = new Map()
  const { controller: c, calls } = browser(t, path => {
    if (path === '/parent/leaf') throw denied()
    if (path === '/manual' || path === '/new') return files(path)
    return new Promise((resolve, reject) => pending.set(path, { resolve, reject }))
  })
  const abort = new AbortController()
  const a = c.navigateSafe('/slow/file', { locate: true, signal: abort.signal })
  abort.abort()
  pending.get('/slow/file').reject(denied())
  assert.equal(await a, false)
  assert.deepEqual(calls, ['/slow/file'])
  const b = c.navigateSafe('/parent/leaf', { locate: true })
  await tick()
  await c.navigate('/manual')
  pending.get('/parent').resolve(files('/parent', 'leaf'))
  assert.equal(await b, false)
  assert.equal(c.getSnapshot().path, '/manual')
  const old = c.navigateSafe('/old')
  await c.navigateSafe('/new')
  pending.get('/old').resolve(files('/old'))
  assert.equal(await old, false)
  assert.deepEqual(c.getSnapshot().recentPaths, ['/new', '/manual'])
})

test('recent folders are unique, bounded, per pane, rewritten on rename and pruned after deletion', async t => {
  const { controller: c, pane } = browser(t)
  const other = pane()
  await other.navigate('/other')
  for (let n = 0; n < 22; n++) await c.navigate('/dir' + n)
  await c.navigateSafe('/dir9'); await c.refresh()
  const recent = c.getSnapshot().recentPaths
  assert.equal(recent.length, 20)
  assert.equal(new Set(recent).size, 20)
  assert.equal(recent[0], '/dir9')
  assert.ok(!recent.includes('/dir0'))
  await c.afterRename({ dir: '/', oldName: 'dir9', newName: 'renamed' })
  assert.equal(c.getSnapshot().recentPaths[0], '/renamed')
  await c.afterDelete({ result: { deleted: ['/renamed'] } })
  assert.ok(!c.getSnapshot().recentPaths.includes('/renamed'))
  assert.deepEqual(other.getSnapshot().recentPaths, ['/other'])
  c.invalidate()
  assert.deepEqual(c.getSnapshot().recentPaths, [])
})

test('follow tracks observations rather than the browsed path across remount, ls, gaps and re-enable', async t => {
  const { controller: c, calls, pane } = browser(t)
  const update = (paneCwd, followCwd = true) => followDirectory(c, { paneCwd, followCwd })
  const stop = update('/shell'); await tick(); stop()
  await c.navigate('/manual')
  update('/shell'); update(''); update('/shell/'); update('/ignored', false)
  assert.deepEqual(calls, ['/shell', '/manual'])
  update('/ignored'); await tick()
  assert.equal(c.getSnapshot().path, '/ignored')
  const other = pane()
  followDirectory(other, { paneCwd: '/ignored' }); await tick()
  assert.equal(other.getSnapshot().path, '/ignored')
  update('/other'); await tick()
  assert.equal(c.getSnapshot().path, '/other')
  assert.equal(other.getSnapshot().path, '/ignored')
})

test('cold start handles missing cwd and access denial; locating consumes cwd without starting a competing request', async t => {
  const { controller: c, calls, pane } = browser(t, path => {
    if (path === '/private') throw denied()
  })
  const errors = []
  followDirectory(c, { paneCwd: '/private', onError: error => errors.push(error.code) }); await tick()
  assert.deepEqual(calls, ['/private', ''])
  assert.deepEqual(errors, ['SFTP_PERMISSION_DENIED'])
  assert.equal(c.getSnapshot().path, '/home')
  const other = pane()
  followDirectory(other, { paneCwd: '/shell', locating: true })
  assert.equal(other.getSnapshot().status, 'idle')
  await other.navigateSafe('/reverse')
  followDirectory(other, { paneCwd: '/shell', locating: false }); await tick()
  assert.equal(other.getSnapshot().path, '/reverse')
  const disabled = pane()
  followDirectory(disabled, { paneCwd: '/shell', followCwd: false }); await tick()
  assert.equal(disabled.getSnapshot().path, '/home')
  assert.deepEqual(calls, ['/private', '', '/reverse', ''])
})

test('a cwd arriving during home load wins; interrupted pane reads retry on focus and never publish stale results', async t => {
  let home, late, first = true
  const { controller: c } = browser(t, path => {
    if (!path) return new Promise(resolve => { home = resolve })
    if (path === '/late' && first) { first = false; return new Promise(resolve => { late = resolve }) }
  })
  followDirectory(c, { paneCwd: '' })
  const cleanup = followDirectory(c, { paneCwd: '/cwd' }); await tick()
  home(files('/home')); await tick(); cleanup()
  assert.equal(c.getSnapshot().path, '/cwd')
  const stop = followDirectory(c, { paneCwd: '/late' })
  stop()
  late(files('/late')); await tick()
  assert.equal(c.getSnapshot().path, '/cwd')
  followDirectory(c, { paneCwd: '/late' }); await tick()
  assert.equal(c.getSnapshot().path, '/late')
})

test('favorites persist per saved host only, defend against malformed data and report unavailable storage', () => {
  const store = new Map()
  const win = { localStorage: { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) } }
  const a = favoriteKey({ hostId: 'alpha' }), b = favoriteKey({ hostId: 'beta' })
  const temp = favoriteKey({ hostId: 'alpha', quickTarget: 'temporary' })
  assert.equal(temp, null)
  assert.equal(favoriteKey({}), null)
  assert.equal(setFavorite(temp, '/tmp', true, win), null)
  assert.equal(store.size, 0)
  assert.deepEqual(setFavorite(a, '/a b', true, win), ['/a b'])
  assert.deepEqual(setFavorite(a, '/a b/', true, win), ['/a b'])
  assert.deepEqual(readFavorites(b, win), [])
  store.set(b, JSON.stringify([null, '../relative', '/test', '/test/', '/bad\0']))
  assert.deepEqual(readFavorites(b, win), ['/test'])
  assert.deepEqual(setFavorite(a, '/a b', false, win), [])
  assert.deepEqual(readFavorites(b, win), ['/test'])
  const blocked = { get localStorage() { throw new Error('blocked') } }
  assert.deepEqual(readFavorites(temp, blocked), [])
  assert.equal(readFavorites(a, blocked), null)
  assert.equal(setFavorite(a, '/new', true, blocked), null)
})

test('toolbar switch is controlled and emits a boolean without loading during reverse lookup', t => {
  const { controller, calls } = browser(t)
  const h = (tag, props, ...children) => ({ tag, props, children })
  const R = { useState: value => [value, () => {}], useRef: current => ({ current }), useLayoutEffect: effect => effect() }
  const changes = []
  const places = Places({ h, R, controller, snapshot: controller.getSnapshot(), locating: true, followCwd: false, onFollowChange: value => changes.push(value) })
  const button = places.children[0].children[0]
  assert.equal(button.props.role, 'switch')
  assert.equal(button.props['aria-checked'], false)
  button.props.onClick()
  assert.deepEqual(changes, [true])
  assert.deepEqual(calls, [])
})
