import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createEmulator } from '../src/client/terminal-core.js';
import { TerminalPanel } from '../src/client/terminal-view.js';

// SSR remounts the pane on every call, as when switching tabs. Capture the real
// key handler without connecting to a shell or attaching a browser event target.
function render(cache, settings) {
  let screen;
  const h = (type, props, ...children) => {
    if (props?.className === 'xd-term-screen sd-screen') screen = props;
    return React.createElement(type, props, ...children);
  };
  const R = { ...React, useState: init => React.useState(init === 'idle' ? 'open' : init) };
  const html = renderToStaticMarkup(h(TerminalPanel, { h, R, settings, screenCache: cache,
    activeSession: { sessionId: 's', status: 'connected' } }));
  const press = (key, modifiers = { ctrlKey: true }) => {
    let handled = false;
    screen.onKeyDown({ key, ...modifiers, preventDefault() { handled = true; }, stopPropagation() {} });
    return handled;
  };
  return { html, press, style: screen.style };
}

function pane(text) {
  const screen = createEmulator({ cols: 32, rows: 3 });
  screen.write(text);
  return { screen, channel: { sessionId: 's', emulator: screen } };
}

test('TERM-07: pane-local zoom survives remount, preview cancellation and palette changes, not committed typography changes', () => {
  const a = pane('abc'), b = pane('xyz');
  const savedFont = { 'terminal.fontSize': 13.5, 'terminal.fontWeight': 400 };
  const settings = { ...savedFont, savedFont, fontRevision: {} };
  const { channel } = a;
  assert.equal(render(a, settings).press('+', { ctrlKey: true, shiftKey: true }), true);
  assert.equal(render(a, settings).style.fontSize, '14.5px');
  assert.equal(render(b, settings).style.fontSize, '13.5px');
  assert.equal(render(b, settings).press('-', { metaKey: true }), true);
  assert.equal(render(b, settings).style.fontSize, '12.5px');
  assert.equal(render(a, { ...settings, 'terminal.theme': 'paper' }).style.fontSize, '14.5px');
  assert.equal(render(a, { ...settings, 'terminal.fontWeight': 600 }).style.fontSize, '13.5px');
  assert.equal(render(a, settings).style.fontSize, '14.5px');
  assert.equal(render(a, { ...settings, fontRevision: {} }).style.fontSize, '13.5px');
  assert.equal(render(a, { ...savedFont, 'terminal.fontSize': 20 }).style.fontSize, '20px');
  assert.equal(render(b, settings).press('0', { metaKey: true }), true);
  assert.equal(render(b, settings).style.fontSize, '13.5px');
  assert.equal(a.channel, channel);
  assert.equal(a.screen.snapshotText().trim(), 'abc');
});

test('TERM-07: bound pane zoom and leave IME, AltGr and unmodified keys alone', () => {
  const a = pane('');
  for (const [base, key, edge] of [[47.5, '=', '48px'], [6.5, '-', '6px']]) {
    const settings = { 'terminal.fontSize': base };
    const { press } = render(a, settings);
    for (const mods of [{}, { ctrlKey: true, altKey: true }, { ctrlKey: true, keyCode: 229 },
      { metaKey: true, nativeEvent: { isComposing: true } }]) assert.equal(press(key, mods), false);
    press(key); render(a, settings).press(key);
    assert.equal(render(a, settings).style.fontSize, edge);
  }
});

test('TERM-07/08: mixed-width runs, ligatures, cursor and IME share the grid; only named colors track the palette', () => {
  const a = pane('->中é🙂\x1b[91;104mA\x1b[38;5;9;48;2;1;2;3mB');
  const { html, style } = render(a, { 'terminal.ligatures': true });
  assert.notEqual(style.fontVariantLigatures, 'none');
  assert.match(html, /width:2ch[^>]*>-&gt;<\/span>/);
  for (const [glyph, width] of [['中', 2], ['é', 1], ['🙂', 2]]) {
    assert.ok(html.includes(`width:${width}ch" class="xd-term-cell">${glyph}</span>`));
  }
  assert.ok(html.includes('left:9ch;top:calc(0 * var(--xd-line-height))'));
  assert.ok(html.includes('class="xd-term-capture"'));
  assert.ok(html.includes('color:var(--xd-fg-bright-red, #ff0000);background-color:var(--xd-bg-bright-blue, #5c5cff)'));
  assert.ok(html.includes('color:#ff0000;background-color:#010203'));
});

test('TERM-07: emoji sequences remain single selectable cells across write boundaries', () => {
  for (const glyph of ['👩🏽‍💻', '🇨🇳', '❤️', '1️⃣']) {
    const em = createEmulator({ cols: 8, rows: 2 });
    for (const unit of ('A' + glyph + 'B').split('')) em.write(unit);
    const snap = em.snapshot({ fixedCells: true });
    assert.equal(snap.lines[0].spans[1].text, glyph);
    assert.equal(snap.lines[0].spans[1].cellWidth, 2);
    assert.equal(snap.cursor.x, 4);
  }
});

test('TERM-07: refit keeps scrollback, whole wide cells, SGR and prompt while an alternate screen is active', () => {
  const em = createEmulator({ cols: 12, rows: 3 });
  em.write('old output\r\nabc\x1b[91m中🙂\x1b[0mdef\r\nlast line\r\n$ ');
  const before = em.historyText();
  em.write('\x1b[?1049happ');
  em.resize(4, 2, { reflow: true });
  assert.equal(em.alternate, true);
  assert.equal(em.snapshotText().trim(), 'app');
  em.write('\x1b[?1049l');
  // historyText() trims trailing spaces on every physical row. Inspect cells
  // directly to include the space that became the fourth column of "old ".
  const { scrollback, screen } = em.exportMain();
  const cells = scrollback.concat(screen).flat().map(cell => cell.text).join('');
  assert.equal(cells.trimEnd(), 'old output  abc 中🙂def last line   $');
  assert.deepEqual(em.snapshot().cursor, { x: 2, y: 1, visible: true });
  em.resize(12, 3, { reflow: true });
  assert.equal(em.historyText(), before);
  assert.equal(em.snapshot().lines[0].spans[1].fg, 'bright-red');
  em.write('echo');
  assert.ok(em.historyText().endsWith('$ echo'));
});

test('TERM-07: resizing at a full last cell must not overwrite the last character', () => {
  const em = createEmulator({ cols: 8, rows: 3 });
  em.write('abcdefgh');
  em.resize(4, 3, { reflow: true });
  em.write('X');
  assert.equal(em.historyText(), 'abcd\nefgh\nX');
});

test('TERM-07: repeated narrow/wide refits preserve wide pairs, hard breaks and reading position', () => {
  const em = createEmulator({ cols: 24, rows: 3, scrollback: 200 });
  em.write('older\r\nA中👩🏽‍💻xyz\r\nred apple\r\nlast output\r\n$ ');
  const before = em.historyText();
  em.scroll(2);
  for (const cols of [3, 5, 11, 2, 6, 24]) {
    em.resize(cols, 3, { reflow: true });
    assert.ok(em.scrollOffset > 0);
    assert.ok(em.snapshotText().startsWith('ol'));
    const { scrollback, screen } = em.exportMain();
    for (const row of scrollback.concat(screen)) {
      assert.equal(row.length, cols);
      for (let i = 0; i < cols; i++) {
        if (row[i].width === 0) assert.equal(row[i - 1]?.width, 2);
        if (row[i].width === 2) assert.equal(row[i + 1]?.width, 0);
      }
    }
  }
  assert.equal(em.historyText(), before);
  assert.equal(em.unreadLines, 0);
  em.scrollToBottom();
  assert.deepEqual(em.snapshot().cursor, { x: 2, y: 2, visible: true });
});

test('TERM-07: height-only refit keeps pending wrap and small history rings discard only oldest rows', () => {
  const em = createEmulator({ cols: 8, rows: 2, scrollback: 4 });
  em.write('abcdefgh');
  em.resize(8, 3, { reflow: true });
  em.write('x');
  assert.equal(em.historyText(), 'abcdefgh\nx\n');
  em.write('\r\n12345678\r\nABCDEFGH\r\nabcdefgh\r\n01234567\r\n89xyz');
  em.resize(2, 2, { reflow: true });
  assert.equal(em.scrollbackLength, 4);
  assert.equal(em.historyText(), '23\n45\n67\n89\nxy\nz');
});

test('TERM-07: increasing line height alone retains rows below a cursor at home', () => {
  const em = createEmulator({ cols: 8, rows: 4 });
  em.write('top\r\nmiddle\r\nthird\r\nlast\x1b[H');
  const before = em.historyText();
  em.resize(8, 2, { reflow: true });
  assert.equal(em.historyText(), before);
  assert.equal(em.snapshotText(), 'third\nlast');
  assert.equal(em.scrollbackLength, 2);
  em.resize(8, 4, { reflow: true });
  assert.equal(em.snapshotText(), before);
});

test('TERM-07: returning the cursor above prior output must not crop the tail on a smaller PTY', () => {
  const em = createEmulator({ cols: 8, rows: 3 });
  em.write('abcdefgh\r\nijklmnop\r\nqrstuvwx\x1b[H');
  em.resize(4, 2, { reflow: true });
  assert.equal(em.historyText(), 'abcd\nefgh\nijkl\nmnop\nqrst\nuvwx');
  assert.deepEqual(em.snapshot().cursor, { x: 0, y: 0, visible: true });
});
