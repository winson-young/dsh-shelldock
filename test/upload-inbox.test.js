import test from 'node:test';
import assert from 'node:assert/strict';
import { createUploadInbox } from '../src/client/upload-inbox.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

test('captures every admitted source synchronously, even behind an active upload', async () => {
  const inbox = createUploadInbox(), captured = [], started = [];
  const releases = [];
  const submit = id => inbox.submit({
    capture() { captured.push(id); return { id }; },
    async start(result, release) { started.push((await result).source.id); releases.push(release); },
  });
  const a = submit('a'), b = submit('b');
  assert.deepEqual(captured, ['a', 'b']);
  assert.equal(inbox.busy, true);
  await a.done;
  assert.deepEqual(started, ['a']);
  let nextDone = false; b.done.then(() => { nextDone = true; });
  await turn(); assert.equal(nextDone, false);
  releases[0](); releases[0]();
  assert.deepEqual(started, ['a'], 'release must not start another upload on its own stack');
  await b.done; assert.deepEqual(started, ['a', 'b']);
  assert.equal(inbox.busy, true, 'a finished start still owns the explicit lock');
  releases[1](); assert.equal(inbox.busy, false);
});

test('FIFO waits for explicit release even when start has resolved with a conflict decision', async () => {
  const inbox = createUploadInbox(), order = [], releases = [];
  const handles = ['a', 'b', 'c'].map(id => inbox.submit({
    capture: () => id,
    async start(result, release) { order.push((await result).source); releases.push(release); },
  }));
  await handles[0].done; await turn(); assert.deepEqual(order, ['a']);
  releases[0](); await handles[1].done; assert.deepEqual(order, ['a', 'b']);
  releases[0](); await turn(); assert.deepEqual(order, ['a', 'b'], 'old releases cannot unlock a newer upload');
  releases[1](); await handles[2].done; assert.deepEqual(order, ['a', 'b', 'c']);
  releases[2]();
});

test('done follows start completion independently of an earlier release', async () => {
  const inbox = createUploadInbox(), gate = Promise.withResolvers();
  let firstDone = false;
  const a = inbox.submit({ capture: () => 'a', start: (_result, release) => { release(); return gate.promise; } });
  a.done.then(() => { firstDone = true; });
  const b = inbox.submit({ capture: () => 'b', async start(_result, release) { release(); } });
  await b.done; assert.equal(firstDone, false);
  gate.resolve(); await a.done; assert.equal(firstDone, true);
});

test('capture throws and rejected captures become fulfilled result objects without unhandled rejection', async () => {
  const inbox = createUploadInbox(), errors = [new Error('sync source'), new Error('async source')], observed = [];
  let releaseFirst;
  const first = inbox.submit({ capture: () => null, async start(_result, release) { releaseFirst = release; } });
  await first.done;
  const jobs = errors.map((error, index) => inbox.submit({
    capture() { if (!index) throw error; return Promise.reject(error); },
    async start(result, release) { observed.push(await result); release(); },
  }));
  await turn(); releaseFirst(); await Promise.all(jobs.map(job => job.done));
  assert.deepEqual(observed, errors.map(error => ({ error })));
  assert.equal(inbox.busy, false);
});

test('cancellation removes only waiting items and absorbs a late capture rejection', async () => {
  const inbox = createUploadInbox({ limit: 2 }), capture = Promise.withResolvers();
  let releaseFirst, cancelled = 0, unwantedStarts = 0;
  const first = inbox.submit({ capture: () => 'active', async start(_result, release) { releaseFirst = release; } });
  await first.done; assert.equal(first.cancel(), false);
  const queued = inbox.submit({ capture: () => capture.promise, start() { unwantedStarts++; }, onCancel() { cancelled++; } });
  assert.equal(inbox.full, true);
  assert.equal(queued.cancel(), true); await queued.done;
  assert.equal(queued.cancel(), false); assert.equal(cancelled, 1); assert.equal(inbox.full, false);
  capture.reject(new Error('cancelled source finished late')); await turn();
  releaseFirst(); await turn(); assert.equal(unwantedStarts, 0); assert.equal(inbox.busy, false);
});

test('a waiting item may be cancelled before its first microtask starts', async () => {
  const inbox = createUploadInbox(); let starts = 0, cancelled = 0;
  const job = inbox.submit({ capture: () => ({ files: [] }), start() { starts++; }, onCancel() { cancelled++; } });
  assert.equal(job.cancel(), true); await job.done; await turn();
  assert.equal(starts, 0); assert.equal(cancelled, 1); assert.equal(inbox.busy, false);
});

test('start throws or rejects notify once, resolve done, and release the next upload', async () => {
  for (const synchronous of [true, false]) {
    const inbox = createUploadInbox(), error = new Error('start failed'), reported = []; let ranNext = false;
    const failed = inbox.submit({
      capture: () => 'source',
      start() { if (synchronous) throw error; return Promise.reject(error); },
      onError(value) { reported.push(value); throw new Error('notification failed'); },
    });
    const next = inbox.submit({ capture: () => 'next', async start(_result, release) { ranNext = true; release(); } });
    await failed.done; await next.done;
    assert.deepEqual(reported, [error]); assert.equal(ranNext, true); assert.equal(inbox.busy, false);
  }
});

test('cancellation callback failures cannot keep capacity occupied or reject done', async () => {
  const inbox = createUploadInbox({ limit: 1 }), error = new Error('cancel failed'), reported = [];
  const job = inbox.submit({ capture: () => 'source', start() {}, onCancel() { throw error; }, onError(value) { reported.push(value); return Promise.reject(error); } });
  assert.equal(job.cancel(), true); await job.done; await turn();
  assert.deepEqual(reported, [error]); assert.equal(inbox.full, false); assert.equal(inbox.busy, false);
});

test('capacity includes active and waiting items and full submission never captures', async () => {
  const inbox = createUploadInbox({ limit: 2 }); let captures = 0, releaseFirst;
  const first = inbox.submit({ capture() { captures++; }, async start(_result, release) { releaseFirst = release; } });
  await first.done;
  const second = inbox.submit({ capture() { captures++; }, async start(_result, release) { release(); } });
  assert.equal(inbox.full, true);
  assert.equal(inbox.submit({ capture() { captures++; }, start() {} }), null); assert.equal(captures, 2);
  releaseFirst(); await second.done; assert.equal(inbox.full, false); assert.equal(inbox.busy, false);
});

test('default capacity is sixteen and capture reserves its slot before reentrant submissions', async () => {
  const inbox = createUploadInbox(); const jobs = [];
  for (let i = 0; i < 16; i++) jobs.push(inbox.submit({ capture: () => i, start() {} }));
  assert.equal(inbox.full, true); for (const job of jobs) assert.equal(job.cancel(), true);
  await Promise.all(jobs.map(job => job.done)); assert.equal(inbox.busy, false);
  const one = createUploadInbox({ limit: 1 }); let nested;
  const outer = one.submit({ capture() { nested = one.submit({ capture() { throw new Error('must not capture'); }, start() {} }); }, start() {} });
  assert.equal(nested, null); outer.cancel(); await outer.done;
  for (const limit of [0, -1, 1.5, Infinity, NaN]) assert.throws(() => createUploadInbox({ limit }), RangeError);
});
