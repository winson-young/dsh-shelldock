import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmulator } from '../src/client/terminal-core.js';
import { encodeMouse, terminalTarget, useTerminalMouse } from '../src/client/terminal-mouse.js';

const csi = String.fromCharCode(27) + '[';
test('TERM-11: cursor override, private modes and alternate screen restore independently', () => {
  const em = createEmulator();
  assert.equal(em.cursorShape, '');
  for (const [n, shape] of ['', 'block', 'block', 'underline', 'underline', 'bar', 'bar'].entries()) {
    em.write(csi + n + ' '); em.write('q');
    assert.equal(em.cursorShape, shape);
  }
  em.write(csi + '7 q' + csi + '1q' + csi + '?1000;1006h');
  assert.equal(em.cursorShape, 'bar');
  em.write(csi + '?1049h' + csi + '?1002;1015h' + csi + '?1000;1006l' + csi + '4 q');
  assert.deepEqual([em.mouseMode, em.mouseEncoding, em.cursorShape], [1002, 1015, 'underline']);
  em.write(csi + '?1049l');
  assert.deepEqual([em.mouseMode, em.mouseEncoding, em.cursorShape], [1000, 1006, 'bar']);
  em.write(csi + ' q' + csi + '?1000;1006l');
  assert.deepEqual([em.mouseMode, em.mouseEncoding, em.cursorShape], [0, 0, '']);
  em.write(csi + '?1003;1005h' + csi + '2 q' + csi + '!p');
  assert.deepEqual([em.mouseMode, em.mouseEncoding, em.cursorShape], [0, 0, '']);
  em.write(csi + '?9h' + csi + '3 q'); em.reset();
  assert.deepEqual([em.mouseMode, em.mouseEncoding, em.cursorShape], [0, 0, '']);
});

test('TERM-11: SGR, normal, drag, motion and raw high bytes obey negotiated encoding', () => {
  const packet = patch => encodeMouse({ mode: 1002, encoding: 1006, kind: 'down', button: 2, x: 150, y: 3, ...patch });
  assert.equal(packet({}).data, csi + '<2;150;3M');
  assert.equal(packet({ kind: 'up' }).data, csi + '<2;150;3m');
  assert.equal(packet({ kind: 'move', altKey: true, ctrlKey: true }).data, csi + '<58;150;3M');
  assert.equal(packet({ kind: 'move', mode: 1000 }), null);
  assert.equal(packet({ kind: 'move', button: 3 }), null);
  assert.equal(packet({ kind: 'move', mode: 1003, button: 3 }).data, csi + '<35;150;3M');
  assert.equal(packet({ kind: 'up', mode: 9 }), null);
  assert.equal(packet({ kind: 'up', encoding: 1015 }).data, csi + '35;150;3M');
  const legacy = packet({ encoding: 0 });
  assert.equal(legacy.raw, true);
  assert.deepEqual([...Buffer.from(legacy.data, 'latin1')], [27, 91, 77, 34, 182, 35]);
  assert.equal(packet({ encoding: 0, x: 224 }), null);
  assert.equal(packet({ encoding: 1005, charset: 'gb18030' }), null);
  assert.equal(packet({ encoding: 1005, charset: 'utf-8' }).raw, false);
});

test('TERM-11: link hits use VT cell offsets, soft wraps and scrollback but not explicit newlines', () => {
  const em = createEmulator({ cols: 12, rows: 2 });
  const url = 'https://example.org/树?a=(1)';
  em.write('中 (' + csi + '31m' + url + ').');
  const hit = terminalTarget(em.textAtCell(4, 0));
  assert.equal(hit.value, url);
  assert.equal(hit.href, new URL(url).href);
  em.scroll(1);
  assert.equal(terminalTarget(em.textAtCell(5, 0)).value, url);
  assert.equal(terminalTarget(em.textAtCell(1, 0)), null);
  em.reset(); em.write('https://a.co' + String.fromCharCode(13, 10) + 'separate');
  assert.equal(terminalTarget(em.textAtCell(0, 0)).value, 'https://a.co');
  assert.equal(terminalTarget(em.textAtCell(0, 1)), null);
});

test('TERM-11: recognize copy-only paths, reject unsafe schemes and misleading credentials', () => {
  for (const value of ['/tmp/目录', './dir/item', '../file', '~/local', 'src/log.txt', 'C:/file']) {
    assert.deepEqual(terminalTarget({ text: 'see ' + value, offset: 5 }), { kind: 'path', value });
  }
  assert.equal(terminalTarget({ text: '"/tmp/a b"', offset: 6 }).value, '/tmp/a b');
  for (const text of ['file:///x', 'javascript:alert(1)', '//a.b', 'data:text/plain,hi', 'https://user@host/', 'https://[bad', 'https:///a']) {
    assert.equal(terminalTarget({ text, offset: 2 }), null, text);
  }
});

// A tiny hook host exercises both React handlers and native wheel/mouseup/blur listeners,
// without browser globals escaping their test.
function pane(t, settings = {}) {
  const em = createEmulator({ cols: 160, rows: 4 });
  const channel = { emulator: em };
  const calls = [], listeners = {}, refs = [];
  const listen = (key, fn) => { listeners[key] = fn; };
  const root = { dataset: {}, addEventListener: listen, removeEventListener() {}, contains: target => target === root };
  const grid = { getBoundingClientRect: () => ({ left: 10, top: 20 }), scrollLeft: 0, scrollTop: 0, querySelectorAll: () => [1, 2] };
  const probe = { getBoundingClientRect: () => ({ width: 1000, height: 20 }) };
  const doc = { addEventListener: listen, removeEventListener() {}, createRange: () => ({ setStartBefore() {}, setEndAfter() {} }) };
  let popup, index, selection = '';
  const win = { addEventListener: listen, removeEventListener(key, fn) { if (listeners[key] === fn) delete listeners[key]; },
    open: (...args) => calls.push(args), getSelection: () => ({ removeAllRanges() {}, addRange: () => { selection = 'all'; } }) };
  globalThis.document = doc; globalThis.window = win;
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const R = { useRef: current => refs[index++] ??= { current }, useState: () => [popup, v => { popup = v; }], useLayoutEffect: fn => fn() };
  const writer = { current: (data, guard, raw) => calls.push({ data, guard, raw }) };
  const args = { h: (component, props) => props, R, cache: { screen: em, channel }, settings, writer,
    screenRef: { current: root }, gridRef: { current: grid }, probeRef: { current: probe },
    active: true, hasScreen: true, paint: () => calls.push('paint'), sendInput: (data, paste, guard) => calls.push({ data, guard }),
    copySelection: (value = selection) => calls.push('copy:' + value), pasteClipboard: () => calls.push('paste'),
    selectedText: () => selection, focusInput() {}, openFind() {} };
  const render = () => { index = 0; return useTerminalMouse(args); };
  const props = render().screenProps;
  const event = patch => ({ target: root, button: 0, clientX: 31, clientY: 21, preventDefault() {}, ...patch });
  return { args, em, props, render, calls, listeners, event, select: text => { selection = text; } };
}

test('TERM-11: paste opens a menu for selected output and reads the clipboard only on explicit paste', t => {
  const { props, render, calls, event, select } = pane(t, { 'terminal.rightClickAction': 'paste' });
  const right = event({ button: 2 });
  select('selected output');
  props.onMouseDown(right); props.onContextMenu(right); props.onMouseUp(right);
  assert.deepEqual(calls, []);
  const { items } = render().menu;
  assert.equal(items.find(([label]) => label === '复制')[2], false);
  items.find(([label]) => label === '粘贴')[1]();
  assert.deepEqual(calls, ['paste']);
});

test('TERM-11: paste keeps the selection across mouseup and a DOM collapse before contextmenu', t => {
  const { args, render, calls, event, select } = pane(t, { 'terminal.rightClickAction': 'paste' });
  args.onLocatePath = text => calls.push('locate:' + text);
  const { screenProps: props } = render();
  const right = event({ button: 2 });
  select('/tmp/日志'); props.onMouseDown(right); select('');
  props.onMouseUp(right); props.onContextMenu(right);
  assert.deepEqual(calls, []);
  const { items, close } = render().menu;
  items.find(([label]) => label === '在文件中定位')[1]();
  assert.deepEqual(calls, ['locate:/tmp/日志']);
  close();
  // The next unselected right click must not reuse a stale snapshot.
  props.onMouseDown(right); props.onMouseUp(right); props.onContextMenu(right);
  assert.deepEqual(calls, ['locate:/tmp/日志', 'paste']);
  assert.equal(render().menu, null);
});

test('TERM-11: a selection appearing after right-button down prevents automatic paste', t => {
  const { props, render, calls, event, select } = pane(t, { 'terminal.rightClickAction': 'paste' });
  const right = event({ button: 2 });
  props.onMouseDown(right); select('late selection'); props.onContextMenu(right);
  assert.deepEqual(calls, []);
  assert.equal(render().menu.items.find(([label]) => label === '复制')[2], false);
});

test('TERM-11: right-button paste cannot cross a writer replacement on the same channel', t => {
  const { props, args, render, calls, event } = pane(t, { 'terminal.rightClickAction': 'paste' });
  const right = event({ button: 2 });
  props.onMouseDown(right);
  args.writer.current = () => calls.push('new writer');
  props.onContextMenu(right);
  assert.deepEqual(calls, []);
  assert.equal(render().menu, null);
});

for (const action of ['smart', 'copy']) {
  test(`TERM-11: ${action} mode copies the right-button selection even after the DOM selection collapses`, t => {
    const { props, render, calls, event, select } = pane(t, { 'terminal.rightClickAction': action });
    const right = event({ button: 2 });
    select('原始 output'); props.onMouseDown(right); select('');
    props.onContextMenu(right); props.onMouseUp(right);
    assert.deepEqual(calls, ['copy:原始 output']);
    assert.equal(render().menu, null);
  });
}

test('TERM-11: Shift starts a native selection at the hit text, never the input caret or another pane', t => {
  const { args, props, event } = pane(t);
  const text = {}, outside = {}, trace = [];
  const range = { startContainer: text, collapse: value => trace.push(['collapse', value]) };
  const grid = args.gridRef.current;
  grid.contains = node => node === text;
  grid.ownerDocument = {
    caretRangeFromPoint: (x, y) => { trace.push([x, y]); return range; },
    getSelection: () => ({ removeAllRanges: () => trace.push('clear'), addRange: value => trace.push(value === range ? 'hit' : 'wrong') }),
  };
  props.onMouseDown(event());
  assert.deepEqual(trace, [], 'ordinary drags keep their native default');
  props.onMouseDown(event({ shiftKey: true }));
  assert.deepEqual(trace, [[31, 21], ['collapse', true], 'clear', 'hit']);
  trace.length = 0; range.startContainer = outside;
  props.onMouseDown(event({ shiftKey: true }));
  assert.deepEqual(trace, [[31, 21]], 'do not create a selection in another pane');
});

test('TERM-11: releasing Shift before the mouse keeps a Vim drag local through mouseup', t => {
  const { em, props, calls, event, select, listeners } = pane(t, { 'terminal.copyOnSelect': true });
  em.write(csi + '?1003;1006h');
  props.onMouseDown(event({ shiftKey: true }));
  select('local text');
  props.onMouseMove(event({ buttons: 1, clientX: 41 }));
  const up = event();
  listeners.mouseup(up); props.onMouseUp(up);
  assert.deepEqual(calls, ['copy:local text']);
  props.onMouseMove(event({ buttons: 0, clientX: 51 }));
  assert.equal(calls[1].data, csi + '<35;5;1M');
});

for (const interruption of ['right-button down', 'window blur', 'move without buttons']) {
  test(`TERM-11: ${interruption} releases the local selection hold without another mouseup`, t => {
    const { args, render, listeners, event } = pane(t);
    const transitions = [];
    args.onSelectionDrag = dragging => transitions.push(dragging);
    const { screenProps: props } = render();
    props.onMouseDown(event({ buttons: 1 }));
    assert.deepEqual(transitions, [true]);
    if (interruption === 'right-button down') props.onMouseDown(event({ button: 2, buttons: 3 }));
    else if (interruption === 'window blur') listeners.blur?.({ type: 'blur', target: window });
    else props.onMouseMove(event({ buttons: 0 }));
    assert.deepEqual(transitions, [true, false]);
    props.onMouseUp(event());
    assert.deepEqual(transitions, [true, false]);
  });
}

test('TERM-11: mouseup outside the pane finishes only its own local drag, once', t => {
  const { props, calls, event, select, listeners } = pane(t, { 'terminal.copyOnSelect': true });
  const outside = event({ target: {} });
  select('unrelated'); listeners.mouseup(outside);
  assert.deepEqual(calls, []);
  props.onMouseDown(event()); select('dragged');
  listeners.mouseup(outside); listeners.mouseup(outside);
  assert.deepEqual(calls, ['copy:dragged']);
});

test('TERM-11: Vim owns right button, drag, wheel and modified click; Shift uses local policy', t => {
  const { em, calls, props, event, listeners, render } = pane(t, { 'terminal.rightClickAction': 'paste' });
  em.write(csi + '?1049;1002;1006h' + csi + '5 q' + 'https://example.com');
  assert.equal(render().cursorShape, 'bar');
  const right = event({ button: 2 });
  props.onMouseDown(right); props.onContextMenu(right);
  props.onMouseMove(event({ buttons: 2, clientX: 41 })); props.onMouseMove(event({ buttons: 2, clientX: 42 }));
  props.onMouseUp(right); listeners.wheel(event({ deltaY: 5 }));
  props.onClick(event({ ctrlKey: true }));
  assert.deepEqual(calls.map(c => c.data), ['<2;3;1M', '<34;4;1M', '<2;3;1m', '<65;3;1M'].map(part => csi + part));
  const local = event({ button: 2, shiftKey: true }); props.onMouseDown(local); props.onContextMenu(local); props.onMouseUp(local);
  assert.equal(calls.pop(), 'paste');
  em.write(csi + '?1049l');
  assert.equal(render().cursorShape, '');
  assert.equal(calls[0].guard(), false);
  em.write(csi + '?1000h');
  props.onMouseDown(event({ clientX: 1500 }));
  assert.equal(calls.at(-1).raw, true);
  assert.equal(calls.at(-1).data.charCodeAt(4), 182);
});

test('TERM-11: only a modified enabled link opens with opener and referrer isolation', t => {
  const { args, em, calls, props, event, render } = pane(t);
  em.write('https://example.org /tmp/test');
  props.onClick(event()); props.onClick(event({ ctrlKey: true })); props.onClick(event({ metaKey: true, clientX: 250 }));
  args.settings['terminal.openLinks'] = false;
  render().screenProps.onClick(event({ metaKey: true }));
  assert.deepEqual(calls, [['https://example.org/', '_blank', 'noopener,noreferrer']]);
});

test('TERM-11: smart, ignore, copy, menu, select all, inactive paste and immediate wheel limits', t => {
  const { args, calls, em, event, render, select, listeners } = pane(t, { 'terminal.copyOnSelect': true });
  const context = mode => { args.settings['terminal.rightClickAction'] = mode; render().screenProps.onContextMenu(event({ button: 2 })); };
  context('smart'); select('part'); context('smart'); context('ignore'); context('copy');
  em.write('/tmp/log'); context('menu');
  const menu = render().menu;
  assert.equal(menu.items.at(-1)[3], '/tmp/log');
  menu.items[2][1]();
  assert.deepEqual(calls, ['paste', 'copy:part', 'copy:part', 'copy:all']);
  select('');
  args.active = false; context('paste'); assert.equal(calls.length, 4);
  em.write(String.fromCharCode(13, 10).repeat(40));
  listeners.wheel(event({ deltaY: -1 })); assert.equal(em.scrollOffset, 3);
  args.settings['terminal.wheelLines'] = 42; render();
  listeners.wheel(event({ deltaY: -1 })); assert.equal(em.scrollOffset, 23);
  args.settings['terminal.wheelLines'] = 1; render();
  listeners.wheel(event({ deltaY: 1 })); assert.equal(em.scrollOffset, 22);
});
