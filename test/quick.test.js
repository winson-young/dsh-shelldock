import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
function loadClient(language = 'zh-CN') { let registration; const window = { navigator: { language }, __ModuleLoader__: { load(entry) { registration = entry } } }; vm.runInNewContext(source, { window }); const React = { createElement() {}, useState() {}, useEffect() {}, useRef() {}, useMemo() {}, useCallback() {} }; return registration.factory(() => React).__test }
const ids = value => [...value.map(host => host.id)]
const stamp = n => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()
const host = (id, overrides = {}) => ({ id, name: 'Host ' + id, address: '127.0.0.1', port: 22, username: 'alice', note: '', createdAt: stamp(0), sortOrder: 0, lastConnectAt: null, ...overrides })
test('quick entries order recent hosts by successful timestamp, promote without duplicates and keep over-cap hosts visible', () => {
  const { quickEntries } = loadClient(); let hosts = ['A', 'B', 'C'].map((id, index) => host(id, { sortOrder: index + 1 }));
  let view = quickEntries(hosts); assert.deepEqual(ids(view.recent), []); assert.deepEqual(ids(view.others), ['A', 'B', 'C']);
  hosts = hosts.map(item => ({ ...item, lastConnectAt: stamp({ A: 1, B: 2, C: 3 }[item.id]) })); view = quickEntries(hosts); assert.deepEqual(ids(view.recent), ['C', 'B', 'A']); assert.deepEqual(ids(view.others), []);
  hosts = hosts.map(item => item.id === 'A' ? { ...item, lastConnectAt: stamp(4) } : item); view = quickEntries(hosts); assert.deepEqual(ids(view.recent), ['A', 'C', 'B']); assert.equal(new Set(ids(view.recent)).size, 3);
  hosts = Array.from({ length: 31 }, (_, index) => host('H' + String(index).padStart(2, '0'), { lastConnectAt: index === 0 ? null : stamp(index), sortOrder: index })); view = quickEntries(hosts); assert.equal(view.recent.length, 30); assert.equal(view.recent[0].id, 'H30'); assert.equal(view.recent[29].id, 'H01'); assert.deepEqual(ids(view.others), ['H00']);
  const ties = [host('z', { lastConnectAt: stamp(1), sortOrder: 2 }), host('a', { lastConnectAt: stamp(1), sortOrder: 1 }), host('m', { lastConnectAt: stamp(1), sortOrder: 2 })]; assert.deepEqual(ids(quickEntries(ties).recent), ['a', 'm', 'z']);
  hosts = [...hosts, host('deleted', { deletedAt: stamp(9), lastConnectAt: stamp(99) })]; view = quickEntries(hosts); assert.equal(view.recent.length, 30); assert.equal([...view.recent, ...view.others].some(item => item.id === 'deleted'), false);
  const blank = [host('old', { createdAt: stamp(1) }), host('new', { createdAt: stamp(2) })]; assert.deepEqual(ids(quickEntries(blank).others), ['new', 'old']);
})
test('multi-field search normalizes case, ignores surrounding whitespace and never includes deleted hosts', () => {
  const { hostMatches, searchTokens, quickEntries } = loadClient(); const item = host('prod', { name: 'Production API', address: '10.20.30.40', port: 2222, username: 'Deploy', note: 'Blue team' });
  assert.deepEqual([...searchTokens('  PROD   blue  ')], ['prod', 'blue']); assert.equal(hostMatches(item, 'prod 2222 deploy blue'), true); assert.equal(hostMatches(item, 'production 10.20.30.40 BLUE'), true); assert.equal(hostMatches(item, 'prod missing'), false); assert.equal(hostMatches(item, '   '), true);
  const view = quickEntries([item, { ...item, id: 'gone', deletedAt: stamp(1) }], 'blue'); assert.equal(view.search, true); assert.deepEqual(ids(view.matches), ['prod']);
})
test('SES-01/02: insertion preserves the session, its screen and empty tab identity without mutating old order', () => {
  const { reorderTabs } = loadClient()
  const tabs = [{ key: 'a', status: 'connected', screenCache: {} }, { key: 'b', status: 'empty' }, { key: 'c', status: 'failed' }]
  const moved = reorderTabs(tabs, 'a', 'c', 'after')
  assert.deepEqual(Array.from(moved, t => t.key), ['b', 'c', 'a'])
  assert.equal(moved[2], tabs[0])
  assert.equal(moved[0], tabs[1])
  assert.deepEqual(Array.from(reorderTabs(moved, 'a', 'b', 'before')), tabs)
  for (const [from, to] of [['a', 'a'], ['gone', 'b'], ['a', 'gone']]) assert.equal(reorderTabs(tabs, from, to, 'after'), tabs)
})
test('SES-01/03: temporary label survives reconnection without renaming the original host', () => {
  const { tabPresentation, tabLabel } = loadClient()
  const tab = { title: '原主机', customName: '本次名称' }
  for (const [status, label] of Object.entries({ connecting: '连接中', connected: '已连接', failed: '连接失败', disconnected: '已断开' })) {
    assert.equal(tabPresentation({ ...tab, status }).label, label)
    assert.equal(tabLabel({ ...tab, status }), '本次名称')
  }
  assert.equal(tabLabel({ title: tab.title }), '原主机')
})
test('SET-02: built client resolves other system locales to English before mounting', () => {
  const { tabPresentation, tabLabel } = loadClient('de-DE')
  assert.equal(tabPresentation({ status: 'connecting' }).label, 'Connecting')
  assert.equal(tabLabel({ status: 'empty' }), 'Quick connect')
  assert.equal(tabLabel({ status: 'connected', title: '快速连接' }), '快速连接')
  assert.equal(tabLabel({ customName: '会话 {1}' }), '会话 {1}')
})
