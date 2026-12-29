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

// A tiny hook host exercises both React handlers and the native wheel listener,
// without browser globals escaping their test.
function pane(t, settings = {}) {
  const em = createEmulator({ cols: 160, rows: 4 });
  const channel = { emulator: em };
  const calls = [], listeners = {}, refs = [];
  const root = { dataset: {}, addEventListener: (key, fn) => { listeners[key] = fn; }, removeEventListener() {}, contains: () => true };
  const grid = { getBoundingClientRect: () => ({ left: 10, top: 20 }), scrollLeft: 0, scrollTop: 0, querySelectorAll: () => [1, 2] };
  const probe = { getBoundingClientRect: () => ({ width: 1000, height: 20 }) };
  const doc = { addEventListener() {}, removeEventListener() {}, createRange: () => ({ setStartBefore() {}, setEndAfter() {} }) };
  let popup, index, selection = '';
  const win = { open: (...args) => calls.push(args), getSelection: () => ({ removeAllRanges() {}, addRange: () => { selection = 'all'; } }) };
  globalThis.document = doc; globalThis.window = win;
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const R = { useRef: current => refs[index++] ??= { current }, useState: () => [popup, v => { popup = v; }], useLayoutEffect: fn => fn() };
  const writer = { current: (data, guard, raw) => calls.push({ data, guard, raw }) };
  const args = { h: (component, props) => props, R, cache: { screen: em, channel }, settings, writer,
    screenRef: { current: root }, gridRef: { current: grid }, probeRef: { current: probe },
    active: true, hasScreen: true, paint: () => calls.push('paint'), sendInput: (data, paste, guard) => calls.push({ data, guard }),
    copySelection: () => calls.push('copy:' + selection), pasteClipboard: () => calls.push('paste'),
    selectedText: () => selection, focusInput() {}, openFind() {} };
  const render = () => { index = 0; return useTerminalMouse(args); };
  const props = render().screenProps;
  const event = patch => ({ button: 0, clientX: 31, clientY: 21, preventDefault() {}, ...patch });
  return { args, em, props, render, calls, listeners, event, select: text => { selection = text; } };
}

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
  args.active = false; context('paste'); assert.equal(calls.length, 4);
  em.write(String.fromCharCode(13, 10).repeat(40));
  listeners.wheel(event({ deltaY: -1 })); assert.equal(em.scrollOffset, 3);
  args.settings['terminal.wheelLines'] = 42; render();
  listeners.wheel(event({ deltaY: -1 })); assert.equal(em.scrollOffset, 23);
  args.settings['terminal.wheelLines'] = 1; render();
  listeners.wheel(event({ deltaY: 1 })); assert.equal(em.scrollOffset, 22);
});
