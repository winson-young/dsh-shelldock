import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRefreshCoordinator, readRefreshSnapshot, retainUnchanged } from '../src/client/refresh-coordinator.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const source = readFileSync(new URL('../src/client/app.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
function deferred() {
  let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function mountRefresh(t, options = {}) {
  const start = source.indexOf("        useEffect(() => {\n          if (boot.phase !== 'ready') return;");
  const ending = '        }, [boot.phase]);';
  const end = source.indexOf(ending, start) + ending.length;
  assert.ok(start >= 0 && end > start);
  const calls = [], events = {}, listeners = {}, publications = { catalog: 0, activity: 0 };
  let cleanup, activity = {}, interval;
  const catalogRef = { current: { hosts: [], folders: [], credentials: { available: false } } };
  const tabsRef = { current: options.tabs || [] };
  const sandbox = {
    boot: { phase: 'ready' }, useEffect(fn) { cleanup = fn(); },
    api(path, options) { const task = deferred(); calls.push({ path, ...options, ...task }); return task.promise; },
    document: { hidden: false, addEventListener(name, fn) { listeners[name] = fn; }, removeEventListener() {} },
    window: { __ShellDockExt: { createRefreshCoordinator, readRefreshSnapshot, retainUnchanged }, addEventListener(name, fn) { listeners[name] = fn; }, removeEventListener() {} },
    AbortController,
    EventSource: class { addEventListener(name, fn) { events[name] = fn; } close() {} },
    setInterval(fn) { interval = fn; return 1; }, clearInterval() {},
    catalogRef, setCatalog() { publications.catalog++; }, tabsRef,
    setActivity(next) { const value = typeof next === 'function' ? next(activity) : next; if (value !== activity) publications.activity++; activity = value; },
    setTabs(next) { tabsRef.current = next; }, splitRef: { current: null }, setSplitTab() {},
    catalogBroadcastRef: { current: null }, catalogInstanceId: { current: 'test' }, t: value => value,
  };
  vm.runInNewContext(source.slice(start, end), sandbox);
  t.after(() => cleanup());
  return { calls, events, listeners, publications, catalogRef, tabsRef, sandbox, cleanup: () => cleanup(), poll: () => interval(),
    finish(offset = 0, catalog = {}, sessions = {}) {
      calls.slice(offset).forEach(call => call.resolve(call.path.startsWith('/catalog') ? { hosts: [], folders: [], ...catalog } : { sessions: [], activity: {}, ...sessions }));
    },
  };
}

test('100 synchronous refresh triggers use one parallel request pair (baseline: 200 serial-pair requests)', async t => {
  const app = mountRefresh(t);
  for (let i = 1; i < 100; i++) app.listeners.focus();
  await tick();
  assert.deepEqual(app.calls.map(call => call.path), ['/catalog?includeDeleted=1', '/sessions?activity=1']);
  for (let i = 0; i < 100; i++) app.poll();
  app.finish(); await tick();
  assert.equal(app.calls.length, 2, 'ordinary polls must not schedule a trailing read');
  assert.deepEqual(app.publications, { catalog: 0, activity: 0 });
  app.listeners.focus(); await tick(); app.finish(2); await tick();
  assert.equal(app.calls.length, 4, 'a later refresh still reads fresh server data');
  assert.deepEqual(app.publications, { catalog: 0, activity: 0 });
  t.diagnostic('same-turn event burst: baseline 200 requests -> 2; unchanged snapshots: 200 state publications -> 0');
});

test('remote invalidations during a read preserve one trailing refresh and publish changed fields', async t => {
  const app = mountRefresh(t); await tick();
  for (let i = 0; i < 100; i++) app.events.catalog();
  app.finish(); await tick();
  assert.equal(app.calls.length, 4);
  app.finish(2, { hosts: [{ id: 'h', options: { port: 22 } }] }, { activity: { s: { bytes: 8 } } });
  await tick();
  assert.equal(app.calls.length, 4);
  assert.deepEqual(app.publications, { catalog: 1, activity: 1 });
  assert.equal(app.catalogRef.current.hosts[0].options.port, 22);
});

test('session replies are applied without waiting for catalog, and new connections survive older checks', async t => {
  const app = mountRefresh(t, { tabs: [{ key: 'a', sessionId: 'old', status: 'connected' }] });
  await tick();
  app.tabsRef.current.push({ key: 'b', sessionId: 'new', status: 'connected' });
  app.calls[1].resolve({ sessions: [], activity: {} }); await tick();
  assert.equal(app.tabsRef.current[0].status, 'disconnected');
  assert.equal(app.tabsRef.current[1].status, 'connected');
  app.calls[0].reject(new Error('catalog unavailable')); await tick();
  app.poll(); await tick(); assert.equal(app.calls.length, 4, 'a failed catalog does not poison future refresh');
  app.finish(2, {}, { sessions: [{ sessionId: 'new' }] }); await tick();
});

test('catalog invalidation starts a new catalog read while sessions remain pending', async t => {
  const app = mountRefresh(t); await tick();
  app.calls[0].resolve({ hosts: [], folders: [] }); await tick();
  app.events.catalog(); await tick();
  assert.deepEqual(app.calls.map(call => call.path), ['/catalog?includeDeleted=1', '/sessions?activity=1', '/catalog?includeDeleted=1']);
  app.calls[2].resolve({ hosts: [{ id: 'fresh' }], folders: [] }); await tick();
  assert.equal(app.catalogRef.current.hosts[0].id, 'fresh');
  assert.equal(app.calls[1].signal.aborted, false);
});

test('sessions continue refreshing while catalog remains pending', async t => {
  const app = mountRefresh(t); await tick();
  app.calls[1].resolve({ sessions: [], activity: {} }); await tick();
  app.tabsRef.current.push({ key: 'new', sessionId: 'new', status: 'connected' });
  app.poll(); await tick();
  assert.deepEqual(app.calls.map(call => call.path), ['/catalog?includeDeleted=1', '/sessions?activity=1', '/sessions?activity=1']);
  app.calls[2].resolve({ sessions: [], activity: { fresh: true } }); await tick();
  assert.equal(app.tabsRef.current[0].status, 'disconnected', 'checking is captured at this session read, not the original sync');
  assert.equal(app.publications.activity, 1);
  assert.equal(app.calls[0].signal.aborted, false);
});

test('timed out GETs release both queues, retain invalidations and ignore late responses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = mountRefresh(t, { tabs: [{ key: 'a', sessionId: 'live', status: 'connected' }] }); await tick();
  app.events.catalog();
  t.mock.timers.tick(15_000); await tick();
  assert.equal(app.calls.length, 4, 'queued invalidations retry after the bounded wait');
  assert.equal(app.calls[0].signal.aborted, true); assert.equal(app.calls[1].signal.aborted, true);
  app.finish(2, { hosts: [{ id: 'fresh' }] }, { sessions: [{ sessionId: 'live' }], activity: { fresh: true } }); await tick();
  app.calls[0].resolve({ hosts: [{ id: 'late' }], folders: [] });
  app.calls[1].resolve({ sessions: [], activity: { late: true } }); await tick();
  assert.equal(app.catalogRef.current.hosts[0].id, 'fresh');
  assert.equal(app.tabsRef.current[0].status, 'connected');
  assert.deepEqual(app.publications, { catalog: 1, activity: 1 });
  app.poll(); await tick(); assert.equal(app.calls.length, 6); app.finish(4); await tick();
});

test('cleanup suppresses late responses and pending invalidation work', async t => {
  const app = mountRefresh(t); await tick(); app.events.catalog(); app.cleanup();
  app.finish(0, { hosts: [{ id: 'late' }] }, { activity: { late: true } }); await tick();
  assert.equal(app.calls.length, 2);
  assert.deepEqual(app.publications, { catalog: 0, activity: 0 });
});

test('hidden ordinary refreshes do not read; remote invalidation still refreshes', async t => {
  const app = mountRefresh(t); await tick(); app.finish(); await tick();
  app.sandbox.document.hidden = true; app.listeners.focus({ type: 'focus' }); app.poll(); await tick();
  assert.equal(app.calls.length, 2);
  app.events.catalog(); await tick(); assert.equal(app.calls.length, 4);
  app.finish(2); await tick();
});

test('coordinator retries after rejection and cancels work before its scheduled start', async () => {
  let calls = 0; const queue = createRefreshCoordinator(async () => { if (++calls === 1) throw new Error('failed'); });
  await assert.rejects(queue.request(), /failed/); await queue.request(); assert.equal(calls, 2);
  const pending = queue.request(); queue.dispose(); await pending; await queue.request(true); assert.equal(calls, 2);
});

test('snapshot retention observes nested edits, removed keys, order and type changes', () => {
  const old = { hosts: [{ id: 'h', options: { port: 22 } }], credentials: { available: false } };
  assert.equal(retainUnchanged(old, JSON.parse(JSON.stringify(old))), old);
  for (const next of [
    { ...old, hosts: [{ id: 'h', options: { port: 23 } }] },
    { ...old, hosts: [] }, { hosts: old.hosts }, { ...old, credentials: { available: true } },
    { ...old, hosts: { 0: old.hosts[0] } },
  ]) assert.equal(retainUnchanged(old, next), next);
  assert.notEqual(retainUnchanged([1, 2], [2, 1])[0], 1);
});

test('an invalidation at the read completion boundary cannot be lost', async () => {
  let calls = 0;
  const queue = createRefreshCoordinator(() => {
    const settled = Promise.resolve();
    if (++calls === 1) settled.then(() => queueMicrotask(() => queue.request(true)));
    return settled;
  });
  await queue.request(); await tick();
  assert.equal(calls, 2);
});

test('preference focus refresh shares its request and applies newer revisions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const start = source.indexOf('        const preferenceRefresh = useRef(null);');
  const end = source.indexOf('        useEffect(', start);
  const calls = [], settingsRef = { current: { revision: 1 } };
  const context = { useRef: current => ({ current }), useCallback: fn => fn,
    api(path, options) { const task = deferred(); calls.push({ ...task, ...options }); return task.promise; },
    window: { __ShellDockExt: { readRefreshSnapshot } },
    normalizeBootstrap: data => data, settingsRef, setSettingsSnap() {},
    committedLayout: { current: { revision: 1 } }, revisionRef: { current: 1 }, layoutDirty: { current: false }, layoutInFlight: { current: false }, layoutRef: {}, setLayoutState() {},
  };
  const refresh = vm.runInNewContext(source.slice(start, end) + '\nrefreshFromStore;', context);
  const requests = Array.from({ length: 100 }, () => refresh()); assert.equal(calls.length, 1);
  calls[0].resolve({ settings: { revision: 2 }, layout: { revision: 2 } }); await Promise.all(requests);
  assert.equal(settingsRef.current.revision, 2);
  const retry = refresh(); assert.equal(calls.length, 2); calls[1].reject(new Error('offline')); await retry;
  const recovered = refresh(); assert.equal(calls.length, 3); calls[2].resolve({ settings: { revision: 3 }, layout: { revision: 3 } }); await recovered;
  assert.equal(settingsRef.current.revision, 3);
  const focused = refresh(), conflicted = refresh(true);
  assert.equal(calls.length, 4);
  calls[3].resolve({ settings: { revision: 4 }, layout: { revision: 4 } }); await focused; await tick();
  assert.equal(calls.length, 5, 'a layout conflict needs a read after the older focus request');
  calls[4].resolve({ settings: { revision: 5 }, layout: { revision: 5 } }); await conflicted;
  assert.equal(settingsRef.current.revision, 5);
  const timedOut = refresh();
  t.mock.timers.tick(15_000); await timedOut;
  assert.equal(calls[5].signal.aborted, true);
  const afterTimeout = refresh(); assert.equal(calls.length, 7);
  calls[6].resolve({ settings: { revision: 6 }, layout: { revision: 6 } }); await afterTimeout;
  calls[5].resolve({ settings: { revision: 999 }, layout: { revision: 999 } }); await tick();
  assert.equal(settingsRef.current.revision, 6, 'an aborted bootstrap cannot publish a late revision');
});
