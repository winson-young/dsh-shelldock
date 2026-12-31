import test from 'node:test';
import assert from 'node:assert/strict';
import { createRenameGesture, InlineRename, inlineRenameError } from '../src/client/file-inline-rename.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const event = (props = {}) => ({ detail: 1, button: 0, preventDefault() {}, stopPropagation() {}, ...props });
function clock() {
  let at = 0, next = 0; const jobs = new Map();
  return { advance: n => { at += n; }, options: { now: () => at, schedule: fn => { jobs.set(++next, fn); return next; }, cancel: id => jobs.delete(id) }, flush() { const pending = [...jobs.values()]; jobs.clear(); pending.forEach(fn => fn()); }, jobs };
}
test('slow second name click renames; native double clicks, modifiers and other rows never do', () => {
  const c = clock(), g = createRenameGesture(c.options); let called = 0;
  g.click('one', event(), false, () => called++); c.advance(650); g.click('one', event(), true, () => called++);
  assert.equal(called, 0); c.flush(); assert.equal(called, 1);
  g.click('one', event(), true, () => called++); c.advance(800); g.click('one', event(), true, () => called++);
  g.click('one', event({ detail: 2 }), true, () => called++); c.flush(); assert.equal(called, 1);
  for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
    g.click('one', event(), true, () => called++); c.advance(800); g.click('one', event({ [key]: true }), true, () => called++); c.flush();
  }
  g.click('one', event(), false, () => called++); c.advance(800); g.click('two', event(), true, () => called++); c.flush(); assert.equal(called, 1);
  c.advance(800); g.click('two', event(), true, () => called++); g.reset(); c.flush(); assert.equal(called, 1);
});

function editor(api = async () => ({})) {
  let snapshot = { status: 'ready', path: '/work', visit: 1, data: { path: '/work', entries: [{ name: 'old.txt' }, { name: 'exists.txt' }] } };
  const request = { origin: snapshot, key: 1, dir: '/work', oldName: 'old.txt', type: 'file' };
  const slots = [], effects = [], calls = [], saved = [], renamed = []; let cursor = 0, closed = 0;
  const R = {
    useRef(current) { return slots[cursor++] ??= { current }; },
    useState(initial) { const ref = this.useRef(initial); return [ref.current, value => { ref.current = typeof value === 'function' ? value(ref.current) : value; }]; },
    useEffect(fn) { const ref = this.useRef(null); if (!ref.current) { ref.current = {}; effects.push(() => { ref.current.cleanup = fn(); }); } },
  };
  const input = { focus() {}, setSelectionRange(start, end) { this.range = [start, end]; } };
  const h = (type, props, ...children) => { if (type === 'input') props.ref.current = input; return { type, props, children }; };
  const controller = { getSnapshot: () => snapshot, async afterRename(value) { renamed.push(value); } };
  const props = { h, R, request, controller, sessionId: 'session-a', api: (...args) => { calls.push(args); return api(...args); }, onClose: () => closed++, onDone: note => saved.push(note) };
  const render = () => { cursor = 0; const tree = InlineRename(props); effects.splice(0).forEach(fn => fn()); return tree; };
  const edit = value => { render().children[0].props.onChange({ target: { value } }); };
  const press = (key, extra = {}) => render().children[0].props.onKeyDown(event({ key, ...extra }));
  return { render, edit, press, calls, saved, renamed, input, request, get closed() { return closed; }, snapshot: () => snapshot, stale: () => { snapshot = { ...snapshot, visit: 2 }; } };
}
test('inline save uses the original session/directory, selects stem and deduplicates Enter plus blur', async () => {
  let finish; const e = editor(() => new Promise(resolve => { finish = resolve; }));
  e.render(); assert.deepEqual(e.input.range, [0, 3]); e.edit('中文.txt'); e.press('Enter'); e.render().children[0].props.onBlur();
  assert.equal(e.calls.length, 1); assert.deepEqual(e.calls[0], ['/files/rename', { method: 'POST', body: { sessionId: 'session-a', dir: '/work', oldName: 'old.txt', newName: '中文.txt' } }]);
  finish({}); await tick(); assert.equal(e.saved.length, 1); assert.equal(e.renamed.length, 1);
});
test('Escape cancels without a blur write and unchanged names never request a rename', async () => {
  const e = editor(); e.edit('other'); e.press('Escape'); e.render().children[0].props.onBlur(); await tick(); assert.equal(e.closed, 1); assert.equal(e.calls.length, 0);
  const unchanged = editor(); unchanged.press('Enter'); assert.equal(unchanged.closed, 1); assert.equal(unchanged.calls.length, 0);
});
test('invalid and duplicate names remain editable without a remote request', () => {
  const e = editor(); for (const value of ['', '.', '../x', 'exists.txt']) { e.edit(value); e.press('Enter'); assert.equal(e.render().children[1].props.role, 'alert'); }
  assert.equal(e.calls.length, 0);
  assert.equal(inlineRenameError('old.txt', e.request, e.snapshot()), '');
});
test('composition confirmation does not save and stale listing cannot mutate', async () => {
  const e = editor(); e.edit('新名称.txt'); e.render().children[0].props.onCompositionStart(); e.press('Enter'); assert.equal(e.calls.length, 0);
  e.render().children[0].props.onCompositionEnd(); e.press('Enter', { keyCode: 229 }); assert.equal(e.calls.length, 0);
  e.stale(); e.press('Enter'); await tick(); assert.equal(e.calls.length, 0); assert.equal(e.closed, 1);
});
test('server failure preserves the draft and can be corrected and retried', async () => {
  let fail = true; const e = editor(async () => { if (fail) throw new Error('Permission denied'); return {}; });
  e.edit('new.txt'); e.press('Enter'); await tick();
  assert.equal(e.render().children[0].props.value, 'new.txt'); assert.equal(e.render().children[1].children[0], 'Permission denied');
  fail = false; e.edit('retry.txt'); e.press('Enter'); await tick(); assert.equal(e.calls.length, 2); assert.equal(e.saved.length, 1);
});
test('clicking elsewhere saves exactly once', async () => {
  const e = editor(); e.edit('blur.txt'); e.render().children[0].props.onBlur(); e.render().children[0].props.onBlur(); await tick(); assert.equal(e.calls.length, 1); assert.equal(e.saved.length, 1);
});
