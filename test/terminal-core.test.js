import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmulator, encodeKey } from '../src/client/terminal-core.js';
import { applyTerminalOutput, terminalChannel, terminalWriter } from '../src/client/terminal-view.js';

const ESC = String.fromCharCode(0x1b);
const CSI = ESC + '[';
const OSC = ESC + ']';
const BEL = String.fromCharCode(0x07);
const BACKSLASH = String.fromCharCode(0x5c);
const ST = ESC + BACKSLASH;
const CR = String.fromCharCode(0x0d);
const LF = String.fromCharCode(0x0a);
const BS = String.fromCharCode(0x08);
const TAB = String.fromCharCode(0x09);
const ch = (code) => String.fromCharCode(code);

const DEFAULT_SPAN = {
  fg: null, bg: null, bold: false, dim: false, italic: false,
  underline: false, inverse: false, strike: false,
};

function styleSpan(text, style = {}) {
  return { text, ...DEFAULT_SPAN, ...style };
}

function rawLine(snap, y) {
  return snap.lines[y].spans.map((span) => span.text).join('');
}

function line(snap, y) {
  return rawLine(snap, y).replace(/ +$/u, '');
}

function viewLines(em) {
  const snap = em.snapshot();
  return snap.lines.map((_, i) => line(snap, i));
}

const key = (k, mods = {}, opts) => encodeKey({ key: k, ...mods }, opts);

// ---------------------------------------------------------------------------
// Emulator
// ---------------------------------------------------------------------------

test('fixed-cell viewport preserves VT widths without adding cursor text or splitting combining marks', () => {
  const em = createEmulator({ cols: 16, rows: 3 });
  em.write('abc' + CSI + '31m中é' + CSI + '0m# ');
  const plain = em.snapshot();
  const grid = em.snapshot({ fixedCells: true });
  assert.deepEqual(grid.cursor, { x: 8, y: 0, visible: true });
  assert.equal(rawLine(grid, 0), rawLine(plain, 0));
  assert.deepEqual(grid.lines[0].spans.map(s => [s.text, s.cellWidth]), [
    ['abc', undefined], ['中', 2], ['é', 1], ['# ' + ' '.repeat(8), undefined],
  ]);
  assert.equal(grid.lines[0].spans[1].fg, grid.lines[0].spans[2].fg);
  em.write(CSI + '2D' + CSI + '?25l');
  const hidden = em.snapshot({ fixedCells: true });
  assert.deepEqual(hidden.cursor, { x: 6, y: 0, visible: false });
  assert.deepEqual(hidden.lines, grid.lines);
});

test('createEmulator 默认尺寸、空快照结构与可序列化性', () => {
  const em = createEmulator();
  const snap = em.snapshot();
  assert.equal(snap.cols, 80);
  assert.equal(snap.rows, 24);
  assert.deepEqual(snap.cursor, { x: 0, y: 0, visible: true });
  assert.equal(snap.alternate, false);
  assert.equal(snap.applicationCursor, false);
  assert.equal(snap.title, '');
  assert.equal(snap.lines.length, 24);
  for (const row of snap.lines) {
    assert.deepEqual(row, { spans: [styleSpan(' '.repeat(80))] });
  }
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
  assert.equal(em.cols, 80);
  assert.equal(em.rows, 24);
  assert.equal(em.scrollOffset, 0);
  assert.equal(em.scrollbackLength, 0);
  assert.equal(em.getMode('unknown'), undefined);
  // 非法构造参数回退：尺寸回退默认值，负数 scrollback 取 0
  const em2 = createEmulator({ cols: 0, rows: -5, scrollback: -1 });
  assert.equal(em2.cols, 80);
  assert.equal(em2.rows, 24);
  em2.write('abc' + CR + LF + 'def');
  assert.equal(viewLines(em2)[1], 'def');

  const small = createEmulator({ cols: 3, rows: 1 });
  assert.equal(rawLine(small.snapshot(), 0), '   ');
});

test('输出写入：\\r 回车、\\n 只下移、\\b、\\t 制表位与 BEL', () => {
  const em = createEmulator({ cols: 20, rows: 4 });
  em.write('hello');
  let snap = em.snapshot();
  assert.equal(line(snap, 0), 'hello');
  assert.deepEqual(snap.cursor, { x: 5, y: 0, visible: true });

  em.write(CR + LF + 'world');
  snap = em.snapshot();
  assert.equal(line(snap, 0), 'hello');
  assert.equal(line(snap, 1), 'world');
  assert.deepEqual(snap.cursor, { x: 5, y: 1, visible: true });

  // \n 只下移，不回到列 0；\r 才回列 0
  em.write(LF + '!');
  snap = em.snapshot();
  assert.equal(line(snap, 2), '     !');
  assert.deepEqual(snap.cursor, { x: 6, y: 2, visible: true });

  // \b 左移到列 0 后不再越界；后续字符覆盖原位置
  em.write(CR + BS);
  snap = em.snapshot();
  assert.deepEqual(snap.cursor, { x: 0, y: 2, visible: true });
  em.write('a' + BS + 'b');
  snap = em.snapshot();
  assert.equal(line(snap, 2), 'b    !');
  assert.deepEqual(snap.cursor, { x: 1, y: 2, visible: true });

  // BEL 不改变内容与光标
  const before = JSON.stringify(em.snapshot());
  em.write(BEL);
  assert.equal(JSON.stringify(em.snapshot()), before);

  // \t 到下一个 8 列制表位（不写空格字符，只是移动光标）
  const t = createEmulator({ cols: 20, rows: 2 });
  t.write('ab' + TAB + 'X');
  assert.equal(line(t.snapshot(), 0), 'ab' + ' '.repeat(6) + 'X');
  assert.deepEqual(t.snapshot().cursor, { x: 9, y: 0, visible: true });
  t.write(TAB + 'Y');
  assert.equal(line(t.snapshot(), 0), 'ab' + ' '.repeat(6) + 'X' + ' '.repeat(7) + 'Y');
  assert.deepEqual(t.snapshot().cursor, { x: 17, y: 0, visible: true });

  // \v / \f 与 \n 一样下移
  const vt = createEmulator({ cols: 5, rows: 2 });
  vt.write('a' + ch(0x0b) + 'b');
  assert.deepEqual(viewLines(vt), ['a', ' b']);
});

test('自动换行与 pending wrap 语义', () => {
  const em = createEmulator({ cols: 5, rows: 3 });
  em.write('12345');
  let s = em.snapshot();
  assert.equal(line(s, 0), '12345');
  assert.equal(line(s, 1), '');
  // 写到最后一列后光标停在最后一列并挂起换行，不提前换行
  assert.deepEqual(s.cursor, { x: 4, y: 0, visible: true });
  em.write('6');
  s = em.snapshot();
  assert.equal(line(s, 0), '12345');
  assert.equal(line(s, 1), '6');
  assert.deepEqual(s.cursor, { x: 1, y: 1, visible: true });
  em.write('7890A');
  s = em.snapshot();
  assert.equal(line(s, 1), '67890');
  assert.equal(line(s, 2), 'A'); // 填满第 2 行后，A 触发挂起的换行
  assert.deepEqual(s.cursor, { x: 1, y: 2, visible: true });
  em.write('B');
  s = em.snapshot();
  assert.equal(line(s, 2), 'AB');
  assert.deepEqual(s.cursor, { x: 2, y: 2, visible: true });

  // 在本屏幕最后一行写满后继续写 → 全屏上滚，顶部行进 scrollback
  const bottom = createEmulator({ cols: 4, rows: 2 });
  bottom.write('abcd');
  bottom.write('efgh');
  bottom.write('i');
  s = bottom.snapshot();
  assert.deepEqual(viewLines(bottom), ['efgh', 'i']);
  assert.equal(bottom.scrollbackLength, 1);
  assert.deepEqual(s.cursor, { x: 1, y: 1, visible: true });
  bottom.scroll(1);
  s = bottom.snapshot();
  assert.equal(line(s, 0), 'abcd');
  assert.equal(line(s, 1), 'efgh');
  // 上滚后 cursor.y 是视口坐标：屏幕 y + offset（可能 >= rows）
  assert.deepEqual(s.cursor, { x: 1, y: 2, visible: true });

  // CR 取消 pending wrap：覆盖最后一行的最后一个字符，而不是换行
  const cr = createEmulator({ cols: 5, rows: 2 });
  cr.write('12345' + CR + 'X');
  assert.equal(line(cr.snapshot(), 0), 'X2345');
  assert.deepEqual(cr.snapshot().cursor, { x: 1, y: 0, visible: true });

  // LF 也取消 pending wrap，但不回列 0：下一字符写在最后一列
  const lf = createEmulator({ cols: 5, rows: 3 });
  lf.write('12345' + LF + 'X');
  assert.equal(line(lf.snapshot(), 0), '12345');
  assert.equal(rawLine(lf.snapshot(), 1), '    X');
  assert.deepEqual(lf.snapshot().cursor, { x: 4, y: 1, visible: true });
});

test('宽字符：CJK 占两列、边界换行、半格覆写与组合字符', () => {
  const em = createEmulator({ cols: 6, rows: 2 });
  em.write('你好');
  let s = em.snapshot();
  // 4 个文本码元（2 个宽字符 + 2 个空格），视觉宽度 6；占位格不输出文本
  assert.equal(rawLine(s, 0), '你好  ');
  assert.equal(line(s, 0), '你好');
  assert.deepEqual(s.cursor, { x: 4, y: 0, visible: true });
  em.write('ab');
  s = em.snapshot();
  assert.equal(line(s, 0), '你好ab');
  assert.deepEqual(s.cursor, { x: 5, y: 0, visible: true });
  em.write('c');
  assert.equal(line(em.snapshot(), 1), 'c');

  // 宽字符正好写到最后一列 → pending wrap
  const exact = createEmulator({ cols: 4, rows: 2 });
  exact.write('ab你');
  s = exact.snapshot();
  assert.equal(line(s, 0), 'ab你');
  assert.deepEqual(s.cursor, { x: 3, y: 0, visible: true });
  exact.write('X');
  s = exact.snapshot();
  assert.equal(line(s, 0), 'ab你');
  assert.equal(line(s, 1), 'X');

  // 最后一列只剩 1 列时，宽字符先换行再写，不拆半
  const edge = createEmulator({ cols: 4, rows: 2 });
  edge.write('abc你');
  s = edge.snapshot();
  assert.equal(line(s, 0), 'abc');
  assert.equal(line(s, 1), '你');
  assert.deepEqual(s.cursor, { x: 2, y: 1, visible: true });

  // 覆写宽字符的占位半格 / 主格，都会清掉另一半，不留孤立占位
  const ov = createEmulator({ cols: 5, rows: 2 });
  ov.write('你A');
  ov.write(CSI + '1;2H' + 'B');
  s = ov.snapshot();
  assert.equal(line(s, 0), ' BA');
  ov.write(CSI + '1;1H' + 'Z');
  assert.equal(line(ov.snapshot(), 0), 'ZBA');

  const om = createEmulator({ cols: 4, rows: 1 });
  om.write('你A');
  om.write(CSI + '1;1H' + 'Z');
  assert.equal(line(om.snapshot(), 0), 'Z A');

  // 组合字符附着到前一个字符，不占额外列（等价地可视为跳过）
  const comb = createEmulator({ cols: 5, rows: 1 });
  comb.write('e' + ch(0x301) + 'x');
  s = comb.snapshot();
  assert.equal(line(s, 0), 'e' + ch(0x301) + 'x');
  assert.deepEqual(s.cursor, { x: 2, y: 0, visible: true });

  // 零宽字符被忽略；宽字符跨写正确换行
  const zero = createEmulator({ cols: 6, rows: 2 });
  zero.write('a' + ch(0x200b) + 'b' + ch(0xfeff) + '你');
  s = zero.snapshot();
  assert.equal(line(s, 0), 'ab你');
  assert.deepEqual(s.cursor, { x: 4, y: 0, visible: true });
});

test('CSI 光标移动与定位：A/B/C/D/E/F/G/H/f/d 及边界夹取', () => {
  const em = createEmulator({ cols: 10, rows: 5 });
  em.write(CSI + '3;4H' + 'X');
  let s = em.snapshot();
  assert.equal(line(s, 2), '   X');
  assert.deepEqual(s.cursor, { x: 4, y: 2, visible: true });

  em.write(CSI + '2A');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [4, 0]);
  em.write(CSI + '3B');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [4, 3]);
  em.write(CSI + '2C');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [6, 3]);
  em.write(CSI + '3D');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [3, 3]);

  // 无参数与 0 视为 1
  em.write(CSI + 'A');
  assert.equal(em.snapshot().cursor.y, 2);
  em.write(CSI + '0B');
  assert.equal(em.snapshot().cursor.y, 3);
  em.write(CSI + '0C');
  assert.equal(em.snapshot().cursor.x, 4);
  em.write(CSI + 'D');
  assert.equal(em.snapshot().cursor.x, 3);

  // G 列定位（1 基）；E/F 先回列 0 再上下移动
  em.write(CSI + 'G');
  assert.equal(em.snapshot().cursor.x, 0);
  em.write(CSI + '7G');
  assert.equal(em.snapshot().cursor.x, 6);
  em.write(CSI + '2E');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 4]);
  em.write(CSI + '2F');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 2]);

  // H / f 为行列定位，d 为行定位且不改变列
  em.write(CSI + '2;9H');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [8, 1]);
  em.write(CSI + '5;1f');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 4]);
  em.write(CSI + '2d');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 1]);
  em.write(CSI + '99;99H');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [9, 4]);
  em.write(CSI + '0;0H');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 0]);

  // 越界移动夹取，不滚屏
  em.write(CSI + '99D' + CSI + '99A');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 0]);
  em.write(CSI + '99C' + CSI + '99B');
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [9, 4]);
  assert.equal(em.scrollbackLength, 0);

  // 光标移动清除 pending wrap，后续字符覆盖当前格而不是换行
  const w = createEmulator({ cols: 4, rows: 3 });
  w.write('abcd');
  w.write(CSI + '1D');
  w.write('Z');
  s = w.snapshot();
  assert.equal(line(s, 0), 'abZd');
  assert.deepEqual(s.cursor, { x: 3, y: 0, visible: true });
});

test('CSI J / K：清屏与清行（模式 0/1/2/3）', () => {
  const base = () => {
    const em = createEmulator({ cols: 5, rows: 3 });
    em.write('aaa' + CR + LF + 'bbb' + CR + LF + 'ccc');
    return em;
  };

  // J0：光标到屏尾（含光标格）；光标不动
  const j0 = base();
  j0.write(CSI + '2;2H' + CSI + '0J');
  let s = j0.snapshot();
  assert.deepEqual(viewLines(j0), ['aaa', 'b', '']);
  assert.deepEqual(s.cursor, { x: 1, y: 1, visible: true });

  // J1：屏首到光标（含光标格）
  const j1 = base();
  j1.write(CSI + '2;2H' + CSI + '1J');
  assert.deepEqual(viewLines(j1), ['', '  b', 'ccc']);
  assert.deepEqual(j1.snapshot().cursor, { x: 1, y: 1, visible: true });

  // J2：整屏清空，光标仍停在原位置
  const j2 = base();
  j2.write(CSI + '3;3H' + CSI + '2J');
  assert.deepEqual(viewLines(j2), ['', '', '']);
  assert.deepEqual(j2.snapshot().cursor, { x: 2, y: 2, visible: true });

  // K0：从光标格到行尾清除（含光标格）；光标不动
  const k0 = createEmulator({ cols: 6, rows: 2 });
  k0.write('abcdef');
  k0.write(CSI + '1;3H' + CSI + 'K');
  s = k0.snapshot();
  assert.equal(rawLine(s, 0), 'ab    ');
  assert.deepEqual(s.cursor, { x: 2, y: 0, visible: true });

  // K1：从行首到光标格清除（含光标格），右侧保留
  const k1 = createEmulator({ cols: 6, rows: 2 });
  k1.write('abcdef');
  k1.write(CSI + '1;3H' + CSI + '1K');
  s = k1.snapshot();
  assert.equal(rawLine(s, 0), '   def');
  assert.deepEqual(s.cursor, { x: 2, y: 0, visible: true });

  // K2：整行清除，不影响其他行
  const k2 = createEmulator({ cols: 6, rows: 2 });
  k2.write('abcdef' + CR + LF + 'ghijkl');
  k2.write(CSI + '1;3H' + CSI + '2K');
  s = k2.snapshot();
  assert.equal(rawLine(s, 0), '      ');
  assert.equal(rawLine(s, 1), 'ghijkl');
  assert.deepEqual(s.cursor, { x: 2, y: 0, visible: true });

  // ED 3 只清空 scrollback，不影响当前屏
  const ed3 = createEmulator({ cols: 4, rows: 2 });
  ed3.write('aa' + CR + LF + 'bb' + CR + LF + 'cc' + CR + LF + 'dd');
  assert.equal(ed3.scrollbackLength, 2);
  ed3.write(CSI + '3J');
  assert.equal(ed3.scrollbackLength, 0);
  assert.deepEqual(viewLines(ed3), ['cc', 'dd']);

  // 擦除宽字符的一部分会清掉整个宽字符
  const wide = createEmulator({ cols: 6, rows: 1 });
  wide.write('a你b');
  wide.write(CSI + '1;3H' + CSI + '1X'); // 清占位格 x=2，同时清掉 x=1 的 '你'
  assert.equal(line(wide.snapshot(), 0), 'a  b');
});

test('CSI L/M/P/@/X：插入/删除行与字符编辑', () => {
  const base = () => {
    const em = createEmulator({ cols: 4, rows: 4 });
    em.write(['1111', '2222', '3333', '4444'].join(CR + LF));
    return em;
  };

  // IL：在光标行插入空行，下方（滚动区内）行下推，底部行被丢掉
  const il = base();
  il.write(CSI + '2;1H' + CSI + '2L');
  assert.deepEqual(viewLines(il), ['1111', '', '', '2222']);
  assert.equal(il.scrollbackLength, 0);

  // DL：删除光标行及以下行，滚动区底部补空行
  const dl = base();
  dl.write(CSI + '2;1H' + CSI + '1M');
  assert.deepEqual(viewLines(dl), ['1111', '3333', '4444', '']);
  assert.equal(dl.scrollbackLength, 0);

  // 插入行数超过滚动区剩余行时夹取
  const il2 = base();
  il2.write(CSI + '3;1H' + CSI + '99L');
  assert.deepEqual(viewLines(il2), ['1111', '2222', '', '']);

  // P 删除字符：左侧不动，右侧左移，行尾补空格；光标不动
  const em = createEmulator({ cols: 6, rows: 2 });
  em.write('abcdef');
  em.write(CSI + '1;1H' + CSI + '2P');
  assert.equal(rawLine(em.snapshot(), 0), 'cdef  ');
  // @ 插入空格：光标处及右侧右移，行尾被裁掉
  em.write(CSI + '1;2H' + CSI + '1@');
  assert.equal(rawLine(em.snapshot(), 0), 'c def ');
  // X 擦除字符：变空格，不移动其余内容与光标
  em.write(CSI + '1;3H' + CSI + '2X');
  assert.equal(rawLine(em.snapshot(), 0), 'c   f ');
  assert.deepEqual(em.snapshot().cursor, { x: 2, y: 0, visible: true });

  const ins = createEmulator({ cols: 5, rows: 1 });
  ins.write('abcde' + CSI + '1;1H' + CSI + '3@');
  assert.equal(rawLine(ins.snapshot(), 0), '   ab');

  // 编辑不得留下孤立宽字符半格
  const wide = createEmulator({ cols: 5, rows: 1 });
  wide.write('a你b'); // a(0) 你(1,2) b(3) 空格(4)
  wide.write(CSI + '1;2H' + CSI + '2P'); // 删除 你 的两列 → a b + 空格
  const wl = wide.snapshot();
  assert.equal(line(wl, 0), 'ab');
  assert.equal(rawLine(wl, 0).length, 5);
});

test('滚动区域 DECSTBM、SU/SD 与区域内换行', () => {
  const makeRows = () => {
    const em = createEmulator({ cols: 4, rows: 4 });
    em.write(['1111', '2222', '3333', '4444'].join(CR + LF));
    return em;
  };
  const em = makeRows();
  em.write(CSI + '2;3r'); // 滚动区 rows 1..2，光标回 home
  assert.deepEqual([em.snapshot().cursor.x, em.snapshot().cursor.y], [0, 0]);

  em.write(CSI + '1S');
  assert.deepEqual(viewLines(em), ['1111', '3333', '', '4444']);
  // 部分滚动区滚动不写 scrollback
  assert.equal(em.scrollbackLength, 0);

  em.write(CSI + '1T');
  assert.deepEqual(viewLines(em), ['1111', '', '3333', '4444']);

  // 在滚动区底部换行只滚动区域；区域外顶部行保持不变
  em.write(CSI + '3;1H' + LF + 'X');
  const afterLF = viewLines(em);
  assert.equal(afterLF[0], '1111');
  assert.equal(afterLF[1], '3333');
  assert.ok(afterLF[2].startsWith('X'));
  assert.equal(afterLF[3], '4444');
  assert.equal(em.scrollbackLength, 0);

  // CSI r 重置为整屏并把光标回 home；之后全屏 SU 把顶行送入 scrollback
  em.write(CSI + 'r');
  em.write(CSI + '1S');
  const top = viewLines(em);
  assert.equal(em.scrollbackLength, 1);
  assert.equal(top[0], '3333');
  assert.equal(top[2], '4444');

  // 光标在滚动区外时 IL/DL 被忽略
  const outside = makeRows();
  outside.write(CSI + '2;3r' + CSI + '4;1H' + CSI + '1L' + CSI + '1M');
  assert.deepEqual(viewLines(outside), ['1111', '2222', '3333', '4444']);

  // 非法滚动区（top >= bottom）被忽略，滚动区仍是整屏
  const invalid = makeRows();
  invalid.write(CSI + '3;2r');
  invalid.write('Z'); // 光标在底行且有 pendingWrap：触发全屏滚动，顶行进 scrollback
  assert.equal(invalid.scrollbackLength, 1);
  assert.deepEqual(viewLines(invalid), ['2222', '3333', '4444', 'Z']);
  invalid.write(CSI + 'r' + CSI + 'H'); // 重置整屏并把光标回 home
  assert.equal(invalid.snapshot().cursor.x, 0);
  assert.equal(invalid.snapshot().cursor.y, 0);
});

test('SGR 样式开关、关闭码、重置与相邻同样式合并', () => {
  const em = createEmulator({ cols: 12, rows: 1 });
  em.write(CSI + '1;2;3;4;7;9mA' + CSI + '22;23;24;27;29mB' + CSI + '0mC');
  const spans = em.snapshot().lines[0].spans;
  assert.equal(spans.length, 2); // 29/22 关闭全部属性后 B、C 与行尾空白同为默认样式，合并为一段
  assert.deepEqual(spans[0], styleSpan('A', { bold: true, dim: true, italic: true, underline: true, inverse: true, strike: true }));
  assert.deepEqual(spans[1], styleSpan('BC' + ' '.repeat(9)));

  // 逐个关闭属性，保留其余属性；22 同时关 bold 与 dim；23/24/27/29 各关一个
  const em2 = createEmulator({ cols: 8, rows: 1 });
  em2.write(CSI + '1;3;4;7;9mX' + CSI + '23mY' + CSI + '24mZ' + CSI + '27mW' + CSI + '29mV' + CSI + '22mU' + CSI + 'mQ');
  const sp = em2.snapshot().lines[0].spans;
  assert.equal(sp.length, 6);
  assert.deepEqual(sp[0], styleSpan('X', { bold: true, italic: true, underline: true, inverse: true, strike: true }));
  assert.deepEqual(sp[1], styleSpan('Y', { bold: true, underline: true, inverse: true, strike: true }));
  assert.deepEqual(sp[2], styleSpan('Z', { bold: true, inverse: true, strike: true }));
  assert.deepEqual(sp[3], styleSpan('W', { bold: true, strike: true }));
  assert.deepEqual(sp[4], styleSpan('V', { bold: true }));
  assert.deepEqual(sp[5], styleSpan('UQ '));

  // 连续同样式合并；相同样式但不相邻不合并
  const em3 = createEmulator({ cols: 6, rows: 1 });
  em3.write(CSI + '31mab' + CSI + '32mc' + CSI + '31md' + CSI + '0me');
  const sp3 = em3.snapshot().lines[0].spans;
  assert.equal(sp3.length, 4);
  assert.deepEqual(sp3[0], styleSpan('ab', { fg: 'red' }));
  assert.deepEqual(sp3[1], styleSpan('c', { fg: 'green' }));
  assert.deepEqual(sp3[2], styleSpan('d', { fg: 'red' }));
  assert.deepEqual(sp3[3], styleSpan('e '));

  // 反显标志保留在 span.inverse，不交换 fg/bg
  const inv = createEmulator({ cols: 4, rows: 1 });
  inv.write(CSI + '31;47;7mA');
  assert.deepEqual(inv.snapshot().lines[0].spans[0], styleSpan('A', { fg: 'red', bg: 'white', inverse: true }));

  // CSI 1;2m 作用相同；重置后新字符继承默认样式
  const reset = createEmulator({ cols: 3, rows: 1 });
  reset.write(CSI + '31;1mA' + CSI + '0mB');
  const sr = reset.snapshot().lines[0].spans;
  assert.deepEqual(sr[0], styleSpan('A', { fg: 'red', bold: true }));
  assert.deepEqual(sr[1], styleSpan('B '));
});

test('SGR 16 色、256 色与真彩色（fg/bg 表示）', () => {
  const em = createEmulator({ cols: 40, rows: 1 });
  em.write(CSI + '31;47mA' + CSI + '91;107mB' + CSI + '38;5;196;48;5;21mC' + CSI + '38;5;244;48;5;232mD' + CSI + '38;2;1;2;3;48;2;255;128;0mE' + CSI + '39;49mF');
  const spans = em.snapshot().lines[0].spans;
  assert.equal(spans.length, 6);
  assert.deepEqual({ fg: spans[0].fg, bg: spans[0].bg, text: spans[0].text }, { fg: 'red', bg: 'white', text: 'A' });
  assert.deepEqual({ fg: spans[1].fg, bg: spans[1].bg, text: spans[1].text }, { fg: 'bright-red', bg: 'bright-white', text: 'B' });
  assert.deepEqual({ fg: spans[2].fg, bg: spans[2].bg, text: spans[2].text }, { fg: '#ff0000', bg: '#0000ff', text: 'C' });
  assert.deepEqual({ fg: spans[3].fg, bg: spans[3].bg, text: spans[3].text }, { fg: '#808080', bg: '#080808', text: 'D' });
  assert.deepEqual({ fg: spans[4].fg, bg: spans[4].bg, text: spans[4].text }, { fg: '#010203', bg: '#ff8000', text: 'E' });
  assert.equal(spans[5].fg, null);
  assert.equal(spans[5].bg, null);
  assert.equal(spans[5].text, 'F' + ' '.repeat(34));

  // 30-37 返回 8 个基础色名；90-97 返回 8 个亮色名，显式索引仍返回 hex
  const basic = createEmulator({ cols: 16, rows: 1 });
  for (let i = 0; i < 8; i++) basic.write(CSI + (30 + i) + 'm' + ch(65 + i));
  for (let i = 0; i < 8; i++) basic.write(CSI + (90 + i) + 'm' + ch(97 + i));
  const bspans = basic.snapshot().lines[0].spans;
  assert.deepEqual(bspans.slice(0, 8).map((s) => s.fg), ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']);
  assert.deepEqual(bspans.slice(8).map((s) => s.fg), ['bright-black', 'bright-red', 'bright-green', 'bright-yellow', 'bright-blue', 'bright-magenta', 'bright-cyan', 'bright-white']);

  // 256 色立方体边界：16 → #000000，196 → #ff0000，231 → #ffffff；灰阶 232 → #080808，255 → #eeeeee
  const c256 = createEmulator({ cols: 5, rows: 1 });
  c256.write(CSI + '38;5;16ma' + CSI + '38;5;231mb' + CSI + '38;5;232mc' + CSI + '38;5;255md' + CSI + '38;5;196me');
  assert.deepEqual(c256.snapshot().lines[0].spans.map((s) => s.fg), ['#000000', '#ffffff', '#080808', '#eeeeee', '#ff0000']);

  // 背景 40-47 / 100-107 / 48;5;n / 48;2 与 49 恢复默认
  const bg = createEmulator({ cols: 8, rows: 1 });
  bg.write(CSI + '40ma' + CSI + '100mb' + CSI + '48;5;196mc' + CSI + '48;2;0;255;0md' + CSI + '49me');
  const bgspans = bg.snapshot().lines[0].spans;
  assert.deepEqual(bgspans.slice(0, 5).map((s) => s.bg), ['black', 'bright-black', '#ff0000', '#00ff00', null]);
  assert.equal(bgspans[4].text, 'e   ');

  // 空参数、未知代码被忽略；畸形扩展色不会误当成后续 SGR 数字
  const edge = createEmulator({ cols: 10, rows: 1 });
  edge.write(CSI + '31;99;1mA' + CSI + '38;5mB' + CSI + '38;2;300;0;0mC' + CSI + '0mD');
  const esp = edge.snapshot().lines[0].spans;
  assert.deepEqual(esp[0], styleSpan('ABC', { fg: 'red', bold: true }));
  assert.deepEqual(esp[1], styleSpan('D' + ' '.repeat(6)));

  // 缺少 38 子模式时停止解析余下参数，不会把 9 当成删除线
  const mal = createEmulator({ cols: 6, rows: 1 });
  mal.write(CSI + '38;9;1mA');
  const msp = mal.snapshot().lines[0].spans;
  assert.equal(msp.length, 1);
  assert.equal(msp[0].strike, false);
  assert.equal(msp[0].bold, false);
  assert.equal(msp[0].fg, null);
});

test('OSC 标题：BEL / ST 终止、回调、跨片与安全跳过', () => {
  const titles = [];
  const em = createEmulator({ cols: 10, rows: 2, onTitle: (t) => titles.push(t) });
  em.write(OSC + '0;First Title' + BEL);
  assert.equal(em.title, 'First Title');
  assert.equal(em.snapshot().title, 'First Title');
  em.write(OSC + '2;Second;Part' + ST);
  assert.equal(em.title, 'Second;Part');
  assert.deepEqual(titles, ['First Title', 'Second;Part']);

  // 跨片切断 OSC 内容与 ESC \ 终止符
  em.write(OSC + '2;Cut');
  assert.equal(em.title, 'Second;Part');
  em.write(' Title' + ESC);
  assert.equal(em.title, 'Second;Part');
  em.write(BACKSLASH);
  assert.equal(em.title, 'Cut Title');
  assert.deepEqual(titles, ['First Title', 'Second;Part', 'Cut Title']);

  // OSC 其他类型（8 超链接等）忽略，正文照常显示
  em.write(OSC + '8;;https://example.com' + BEL + 'link' + OSC + '8;;' + BEL);
  assert.equal(em.title, 'Cut Title');
  assert.equal(line(em.snapshot(), 0), 'link');

  // DCS 数据整体跳过；ST 跨片
  em.write('A' + ESC + 'Pq#0;2;0;0;0' + ESC);
  assert.equal(line(em.snapshot(), 0), 'linkA');
  em.write(BACKSLASH + 'B');
  assert.equal(line(em.snapshot(), 0), 'linkAB');

  // 回调抛异常不影响模拟器
  const bad = createEmulator({ cols: 5, rows: 1, onTitle: () => { throw new Error('boom'); } });
  assert.doesNotThrow(() => bad.write(OSC + '2;Safe' + BEL + 'ok'));
  assert.equal(bad.title, 'Safe');
  assert.equal(line(bad.snapshot(), 0), 'ok');

  // 标题内控制字符被剥离；0 与 2 都可设标题
  em.write(OSC + '2;A' + ch(1) + 'B' + BEL);
  assert.equal(em.title, 'AB');
  em.write(OSC + '0;' + BEL);
  assert.equal(em.title, '');
  assert.equal(titles[titles.length - 1], '');
});

test('私有模式：光标显隐、DECCKM、DECOM 与 1048 保存光标', () => {
  const em = createEmulator({ cols: 10, rows: 5 });
  assert.equal(em.snapshot().cursor.visible, true);
  em.write(CSI + '?25l');
  assert.equal(em.snapshot().cursor.visible, false);
  assert.equal(em.cursorVisible, false);
  em.write(CSI + '?25h');
  assert.equal(em.snapshot().cursor.visible, true);

  // DECCKM：?1h/l 与 ESC = / ESC >
  em.write(CSI + '?1h');
  assert.equal(em.snapshot().applicationCursor, true);
  assert.equal(em.applicationCursorMode, true);
  assert.equal(em.getMode('decckm'), true);
  em.write(CSI + '?1l');
  assert.equal(em.snapshot().applicationCursor, false);
  em.write(ESC + '=');
  assert.equal(em.snapshot().applicationCursor, true);
  em.write(ESC + '>');
  assert.equal(em.snapshot().applicationCursor, false);

  // DECOM + 滚动区：原点在 scrollTop，CUP 行列相对滚动区并被夹取
  em.write(CSI + '2;4r'); // scrollTop=1, scrollBottom=3，光标 home (0,0)
  em.write(CSI + '?6h');
  let s = em.snapshot();
  assert.equal(s.cursor.y, 1);
  assert.equal(s.cursor.x, 0);
  em.write(CSI + '1;1H');
  assert.equal(em.snapshot().cursor.y, 1);
  em.write(CSI + '2;3H');
  assert.equal(em.snapshot().cursor.y, 2);
  assert.equal(em.snapshot().cursor.x, 2);
  em.write(CSI + '99;1H');
  assert.equal(em.snapshot().cursor.y, 3);
  em.write(CSI + '?6l');
  s = em.snapshot();
  assert.equal(s.cursor.y, 0);
  assert.equal(s.cursor.x, 0);

  // DECOM 下 DSR 位置相对滚动区报告
  em.write(CSI + '?6h' + CSI + '2;2H' + CSI + '6n');
  assert.deepEqual(em.takeResponses(), [CSI + '2;2R']);
  em.write(CSI + '?6l');

  // ?1048 保存/恢复光标；CSI s / u 同义
  em.write(CSI + '3;4H' + CSI + '?1048h' + CSI + '1;1H' + CSI + '?1048l');
  s = em.snapshot();
  assert.equal(s.cursor.x, 3);
  assert.equal(s.cursor.y, 2);
  em.write(CSI + '4;2H' + CSI + 's' + CSI + '1;1H' + CSI + 'u');
  s = em.snapshot();
  assert.equal(s.cursor.x, 1);
  assert.equal(s.cursor.y, 3);

  // 普通模式 4 = IRM 插入模式
  const ins = createEmulator({ cols: 6, rows: 1 });
  ins.write('abc' + CSI + '1;1H' + CSI + '4h' + 'X' + CSI + '4l');
  assert.equal(line(ins.snapshot(), 0), 'Xabc');
  assert.equal(ins.getMode('insertMode'), false);

  // ?2004 记录 bracketedPasteMode，便于前端粘贴
  assert.equal(em.bracketedPasteMode, false);
  em.write(CSI + '?2004h');
  assert.equal(em.bracketedPasteMode, true);
  em.write(CSI + '?2004l');
  assert.equal(em.bracketedPasteMode, false);
});

test('备用屏幕 ?1049：保存/恢复主屏与模式，备用屏不写 scrollback', () => {
  const em = createEmulator({ cols: 8, rows: 2 });
  em.write('m1' + CR + LF + 'm2' + CR + LF + 'm3');
  // cols=8 rows=2：滚动出 m1，主屏保留 [m2, m3]
  assert.equal(em.scrollbackLength, 1);
  em.write(CSI + '?25l' + CSI + '?1h'); // 主屏模式：隐藏光标、应用光标键
  em.write(CSI + '1;2H'); // 主屏光标 (x=1,y=0)

  const before = em.snapshot();
  em.write(CSI + '?1049h');
  let s = em.snapshot();
  assert.equal(s.alternate, true);
  assert.deepEqual([s.cursor.x, s.cursor.y], [0, 0]);
  assert.equal(s.cursor.visible, false);
  assert.equal(s.applicationCursor, true);
  assert.deepEqual(viewLines(em), ['', '']);
  assert.equal(em.scroll(3), 0); // 备用屏不滚动历史

  // 备用屏大量输出/滚屏不得进入 scrollback
  em.write('alt1' + CR + LF + 'alt2' + CR + LF + 'alt3' + CR + LF + 'alt4' + CR + LF + 'alt5');
  assert.equal(em.scrollbackLength, 1);
  assert.deepEqual(viewLines(em), ['alt4', 'alt5']);

  // 备用屏内改变模式：显示光标、关闭应用光标键
  em.write(CSI + '?25h' + CSI + '?1l' + 'X');
  s = em.snapshot();
  assert.equal(s.cursor.visible, true);
  assert.equal(s.applicationCursor, false);
  assert.equal(line(s, 1), 'alt5X');

  // 退出备用屏：主屏内容、光标、模式全部恢复
  em.write(CSI + '?1049l');
  s = em.snapshot();
  assert.equal(s.alternate, false);
  assert.deepEqual(viewLines(em), ['m2', 'm3']);
  assert.deepEqual(s.cursor, before.cursor);
  assert.equal(s.cursor.visible, false);
  assert.equal(s.applicationCursor, true);
  assert.equal(em.scrollbackLength, 1);
  assert.equal(em.getMode('alternate'), false);

  // 恢复后的主屏可继续输出，位置正确；历史仍可回看
  em.write('X');
  assert.deepEqual(viewLines(em), ['mX', 'm3']);
  assert.deepEqual(em.snapshot().cursor, { x: 2, y: 0, visible: false });
  em.scroll(1);
  const hist = em.snapshot();
  assert.equal(line(hist, 0), 'm1');
  assert.equal(line(hist, 1), 'mX');
  assert.deepEqual(hist.cursor, { x: 2, y: 1, visible: false });

  // 重复 ?1049h / 在非备用屏 ?1049l 无副作用；再次进入备用屏清空旧内容
  em.scrollToBottom();
  em.write(CSI + '?1049l');
  assert.equal(em.snapshot().alternate, false);
  em.write(CSI + '?1049h');
  em.write(CSI + '?1049h');
  assert.deepEqual(viewLines(em), ['', '']);
  em.write(CSI + '?1049l');
  assert.deepEqual(viewLines(em), ['mX', 'm3']);
});

test('TERM-01：top 在主屏首次全屏重绘前保留 shell，后续刷新不填满历史，3J 仍能清理', () => {
  const em = createEmulator({ cols: 24, rows: 4, scrollback: 8 });
  // procps top: application keys, hidden cursor, home and ED 2, without DECSET 1049.
  const entry = CSI + '?1h' + ESC + '=' + CSI + '?25l';
  const redraw = CSI + 'H' + CSI + '2J';
  const exit = CSI + '?1l' + ESC + '>' + CSI + '?25h';
  em.write('marker-中文' + CR + LF + 'dock$ top' + CR + LF + entry);
  em.write(redraw + 'top - 01');
  for (let i = 2; i <= 12; i++) em.write(redraw + 'top - ' + i);
  assert.equal(em.alternate, false);
  assert.equal(em.scrollbackLength, 2);
  assert.equal(line(em.snapshot(), 0), 'top - 12');
  em.write(exit + CR + LF + 'dock$ ');
  assert.match(em.historyText(), /^marker-中文\ndock\$ top\ntop - 12/);
  em.scroll(2);
  assert.deepEqual(viewLines(em).slice(0, 2), ['marker-中文', 'dock$ top']);
  em.scrollToBottom();
  em.write('top' + entry + redraw + 'top - again');
  assert.equal(em.scrollbackLength, 4);
  em.write(CSI + '3J' + redraw + 'top - next' + exit);
  assert.equal(em.scrollbackLength, 0);
  assert.doesNotMatch(em.historyText(), /marker|again/);
});

test('TERM-01：备用屏清屏和缩放不丢主屏提示符或滚动历史', () => {
  const em = createEmulator({ cols: 20, rows: 3 });
  em.write(['第一行', '第二行', '第三行', 'shell$ vim'].join(CR + LF));
  em.write(CSI + '?1049h' + CSI + '?1h' + CSI + '?25l' + CSI + 'H' + CSI + '2J' + 'VIM' + CSI + '3J');
  em.resize(18, 2);
  assert.equal(em.alternate, true);
  assert.equal(em.scroll(99), 0);
  em.write(CSI + '?1049l');
  assert.equal(em.historyText(), '第一行\n第二行\n第三行\nshell$ vim');
  assert.deepEqual(viewLines(em), ['第三行', 'shell$ vim']);
  em.scroll(2);
  assert.deepEqual(viewLines(em), ['第一行', '第二行']);
});

test('TERM-01：回滚缓冲已满时仍固定阅读位置，直到所读行被淘汰', () => {
  const em = createEmulator({ cols: 6, rows: 2, scrollback: 3 });
  em.write(['1', '2', '3', '4', '5'].join(CR + LF));
  em.scroll(1);
  assert.deepEqual(viewLines(em), ['3', '4']);
  em.write(CR + LF + '6' + CR + LF + '7');
  assert.deepEqual(viewLines(em), ['3', '4']);
  em.write(CR + LF + '8');
  assert.deepEqual(viewLines(em), ['4', '5']);
});

test('TERM-01：切换复用同一通道与回滚，断连重试不清旧画面，新 shell 不混入旧输出', async () => {
  const cache = {};
  let resolveOld;
  const old = terminalChannel(cache, 'A', () => new Promise(resolve => { resolveOld = resolve; }));
  assert.equal(terminalChannel(cache, 'A', () => assert.fail('duplicate shell')), old);
  resolveOld({ terminal: { terminalId: 'term-A' } });
  old.terminalId = (await old.pending).terminal.terminalId;
  old.emulator = createEmulator({ cols: 20, rows: 2 });
  const output = { terminalId: old.terminalId, seq: 1, replay: true, data: '保存的输出' + CR + LF + 'abc' + CR + LF + 'xyz' + CSI + '6n' };
  assert.equal(applyTerminalOutput(cache, old, output), undefined, 'do not respond to replayed DSR');
  cache.screen.scroll(1);
  applyTerminalOutput(cache, old, output);
  assert.deepEqual(viewLines(cache.screen), ['保存的输出', 'abc']);
  const next = terminalChannel(cache, 'B', async () => ({ terminal: { terminalId: 'term-B' } }));
  next.terminalId = (await next.pending).terminal.terminalId;
  next.emulator = createEmulator({ cols: 20, rows: 2 });
  applyTerminalOutput(cache, next, { terminalId: 'term-B', replay: true, seq: 0, data: '' });
  assert.equal(cache.screen, old.emulator);
  applyTerminalOutput(cache, old, { terminalId: 'term-A', seq: 2, data: 'stale' });
  assert.doesNotMatch(cache.screen.historyText(), /stale/);
  const response = applyTerminalOutput(cache, next, { terminalId: 'term-B', seq: 1, data: 'new$ ' + CSI + '6n' });
  // Stage06 SES-09：重连后旧主屏输出先保留，新 shell 的提示符接在它下方。
  assert.equal(response, CSI + '2;6R');
  assert.deepEqual(viewLines(cache.screen), ['xyz', 'new$']);
  assert.match(cache.screen.historyText(), /保存的输出/);
});

test('TERM-01：输入按序提交，断开后排队按键、延迟粘贴不会写到旧通道或串到新通道', async () => {
  const writes = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const api = async (route, { body }) => {
    assert.equal(route, '/terminal/input');
    writes.push(body);
    if (body.data === '中') await pending;
  };
  let current = 'A';
  const send = terminalWriter(api, 'term-A', () => current === 'A', assert.fail);
  send('中'); send('文');
  await Promise.resolve();
  assert.deepEqual(writes, [{ terminalId: 'term-A', data: '中' }]);
  current = null;
  send('断开时的输入'); release();
  current = 'B';
  send('old clipboard');
  const next = terminalWriter(api, 'term-B', () => current === 'B', assert.fail);
  next('a'); next('b'); next(CR);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [{ terminalId: 'term-A', data: '中' }, ...['a', 'b', CR].map(data => ({ terminalId: 'term-B', data }))]);
});

test('scrollback 上限、滚动方向、上滚时新输出与回底', () => {
  const em = createEmulator({ cols: 10, rows: 2, scrollback: 3 });
  em.write('L1' + CR + LF + 'L2' + CR + LF + 'L3' + CR + LF + 'L4' + CR + LF + 'L5' + CR + LF + 'L6');
  // 滚出的历史按顺序为 L1..L4，上限 3 丢弃最旧 L1，保留 [L2,L3,L4]；当前屏 [L5,L6]
  assert.equal(em.scrollbackLength, 3);
  assert.deepEqual(viewLines(em), ['L5', 'L6']);

  em.scroll(1);
  let s = em.snapshot();
  assert.deepEqual(viewLines(em), ['L4', 'L5']);
  assert.equal(em.scrollOffset, 1);
  assert.deepEqual(s.cursor, { x: 2, y: 2, visible: true }); // 视口坐标：屏幕 (2,1) + offset 1
  assert.equal(em.snapshotText(), ['L4', 'L5'].join(LF));

  em.scroll(2);
  assert.equal(em.scrollOffset, 3);
  assert.deepEqual(viewLines(em), ['L2', 'L3']);
  em.scroll(5); // 超过上限夹取到 3
  assert.equal(em.scrollOffset, 3);
  assert.deepEqual(viewLines(em), ['L2', 'L3']);

  em.scroll(-1);
  assert.equal(em.scrollOffset, 2);
  assert.deepEqual(viewLines(em), ['L3', 'L4']);
  em.scroll(-99);
  assert.equal(em.scrollOffset, 0);
  assert.deepEqual(viewLines(em), ['L5', 'L6']);

  // 非有限 delta 不改变偏移；默认 delta=1
  assert.equal(em.scroll(NaN), 0);
  assert.equal(em.scroll('oops'), 0);
  em.scroll();
  assert.equal(em.scrollOffset, 1);
  em.scrollToBottom();
  assert.equal(em.scrollOffset, 0);

  // historyText = 全部 scrollback + 当前屏（与视口偏移无关）
  assert.equal(em.historyText(), ['L2', 'L3', 'L4', 'L5', 'L6'].join(LF));
  assert.equal(em.snapshotText(), ['L5', 'L6'].join(LF));
  em.scroll(2);
  assert.equal(em.historyText(), ['L2', 'L3', 'L4', 'L5', 'L6'].join(LF));
  em.scrollToBottom();

  // 未达上限时，上滚后新输出滚入 scrollback：偏移同步增加，视口历史窗口保持
  const big = createEmulator({ cols: 10, rows: 2, scrollback: 10 });
  big.write('L1' + CR + LF + 'L2' + CR + LF + 'L3' + CR + LF + 'L4' + CR + LF + 'L5' + CR + LF + 'L6');
  assert.equal(big.scrollbackLength, 4); // [L1..L4]，屏 [L5,L6]
  big.scroll(2);
  assert.deepEqual(viewLines(big), ['L3', 'L4']);
  big.write(CR + LF + 'L7'); // 滚出 L5 → sb [L1..L5]，offset 变 3，起点仍为 L3
  assert.equal(big.scrollbackLength, 5);
  assert.equal(big.scrollOffset, 3);
  assert.deepEqual(viewLines(big), ['L3', 'L4']);
  assert.deepEqual(big.snapshot().cursor, { x: 2, y: 4, visible: true }); // 在视口下方，前端按 y<rows 决定不画
  big.scrollToBottom();
  assert.equal(big.scrollOffset, 0);
  assert.deepEqual(viewLines(big), ['L6', 'L7']);
  assert.deepEqual(big.snapshot().cursor, { x: 2, y: 1, visible: true });

  // scrollback = 0：滚动内容直接丢弃，不可上滚
  const zero = createEmulator({ cols: 4, rows: 2, scrollback: 0 });
  zero.write('a' + CR + LF + 'b' + CR + LF + 'c');
  assert.equal(zero.scrollbackLength, 0);
  assert.equal(zero.scroll(5), 0);
  assert.deepEqual(viewLines(zero), ['b', 'c']);
});

test('resize：缩小截断、放大补空行、历史宽度、光标夹取与边界宽字符', () => {
  const em = createEmulator({ cols: 6, rows: 3 });
  em.write('abcdef' + CR + LF + 'xy' + CR + LF + '123456');
  // 光标在 (5,2) 且 pendingWrap；缩到 3x2：保留当前行，顶部行进入回滚。
  em.resize(3, 2);
  let s = em.snapshot();
  assert.equal(s.cols, 3);
  assert.equal(s.rows, 2);
  assert.equal(s.lines.length, 2);
  assert.deepEqual(viewLines(em), ['xy', '123']);
  assert.equal(em.historyText(), 'abc\nxy\n123');
  assert.deepEqual(s.cursor, { x: 2, y: 1, visible: true });
  for (let y = 0; y < 2; y++) assert.equal(rawLine(s, y).length, 3);

  // 放大到 8x4：补空行/空列，原内容与光标保留
  em.resize(8, 4);
  s = em.snapshot();
  assert.equal(s.lines.length, 4);
  assert.equal(rawLine(s, 0), 'xy' + ' '.repeat(6));
  assert.equal(rawLine(s, 1), '123' + ' '.repeat(5));
  assert.equal(rawLine(s, 2), ' '.repeat(8));
  assert.equal(rawLine(s, 3), ' '.repeat(8));
  assert.deepEqual(s.cursor, { x: 2, y: 1, visible: true });
  em.write('Z');
  assert.equal(line(em.snapshot(), 1), '12Z');

  // 滚动历史行也跟随新列宽（截断/补齐）
  const h = createEmulator({ cols: 6, rows: 2 });
  h.write('abcdef' + CR + LF + 'xy' + CR + LF + '123456');
  assert.equal(h.scrollbackLength, 1);
  h.resize(3, 2);
  h.scroll(1);
  const hs = h.snapshot();
  assert.equal(rawLine(hs, 0), 'abc');
  assert.equal(line(hs, 1), 'xy');
  assert.equal(h.scrollbackLength, 1);
  assert.equal(h.historyText(), ['abc', 'xy', '123'].join(LF));

  // 宽字符被截断到只剩半格 → 整个宽字符变空格；再放大不会恢复
  const wide = createEmulator({ cols: 4, rows: 1 });
  wide.write('a你b');
  wide.resize(2, 1);
  assert.equal(rawLine(wide.snapshot(), 0), 'a ');
  wide.resize(4, 1);
  assert.equal(rawLine(wide.snapshot(), 0), 'a   ');

  // 非法 resize 忽略；省略 rows 时只改列
  const inv = createEmulator({ cols: 5, rows: 2 });
  inv.write('hello');
  inv.resize(0, -3);
  assert.equal(inv.cols, 5);
  assert.equal(inv.rows, 2);
  inv.resize('oops');
  assert.equal(inv.cols, 5);
  assert.equal(inv.rows, 2);
  inv.resize(3);
  assert.equal(inv.cols, 3);
  assert.equal(inv.rows, 2);
  assert.equal(line(inv.snapshot(), 0), 'hel');

  // resize 重置滚动区域为整屏；可继续正常写入
  const reg = createEmulator({ cols: 4, rows: 4 });
  reg.write(CSI + '2;3r');
  reg.resize(4, 5);
  reg.write(CR + LF + CR + LF + CR + LF + CR + LF + 'ok');
  assert.equal(viewLines(reg)[4], 'ok');
  reg.resize(2, 2);
  reg.write('abcdefgh');
  assert.ok(reg.scrollbackLength > 0);

  // resize 后备用屏幕与主屏幕都保持各自的尺寸
  const alt = createEmulator({ cols: 6, rows: 2 });
  alt.write('main' + CSI + '?1049h' + 'alt');
  alt.resize(4, 3);
  let as = alt.snapshot();
  assert.equal(as.alternate, true);
  assert.equal(as.lines.length, 3);
  assert.equal(line(as, 0), 'alt');
  alt.write(CSI + '?1049l');
  as = alt.snapshot();
  assert.equal(as.alternate, false);
  assert.equal(as.lines.length, 3);
  assert.equal(line(as, 0), 'main');
});

test('reset 清空全部状态、保留尺寸并可继续使用', () => {
  const em = createEmulator({ cols: 4, rows: 2, scrollback: 5 });
  em.write(OSC + '2;Title' + BEL + CSI + '31;1mab' + CR + LF + 'cd' + CR + LF + 'ef' + CR + LF + CSI + '?1;25l' + CSI + '?1049h' + 'alt');
  assert.equal(em.title, 'Title');
  assert.equal(em.alternate, true);
  assert.ok(em.scrollbackLength > 0);
  em.write(CSI + '31mX' + CSI + '?1049l');

  em.reset();
  const s = em.snapshot();
  assert.deepEqual({ cols: s.cols, rows: s.rows, title: s.title, alternate: s.alternate, applicationCursor: s.applicationCursor }, { cols: 4, rows: 2, title: '', alternate: false, applicationCursor: false });
  assert.deepEqual(s.cursor, { x: 0, y: 0, visible: true });
  assert.equal(em.scrollbackLength, 0);
  assert.equal(em.scrollOffset, 0);
  assert.deepEqual(viewLines(em), ['', '']);
  assert.deepEqual(s.lines[0].spans, [styleSpan('    ')]);

  em.write('ok');
  const s2 = em.snapshot();
  assert.equal(line(s2, 0), 'ok');
  assert.deepEqual(s2.lines[0].spans[0], styleSpan('ok  '));
  assert.equal(em.applicationCursorMode, false);

  // 复位前有标题时，onTitle 收到空字符串
  const seen = [];
  const em2 = createEmulator({ cols: 5, rows: 1, onTitle: (t) => seen.push(t) });
  em2.write(OSC + '2;T' + BEL);
  em2.reset();
  assert.deepEqual(seen, ['T', '']);
  assert.doesNotThrow(() => em2.reset());
  assert.deepEqual(seen, ['T', '']);
});

test('跨 write 调用分片：逐字符/任意切分与整体写入等价', () => {
  const stream = [
    'Hello' + CR + LF,
    CSI + '31;1mRed' + CSI + '0m ',
    '你好abc' + CSI + '2;3H' + 'X',
    OSC + '2;标题' + BEL,
    CSI + '?1049h' + 'alt' + CSI + '?25l' + CSI + '?1049l',
    CSI + '?1h' + 'Z',
    ESC + '(B' + 'Q',
  ].join('');
  const whole = createEmulator({ cols: 12, rows: 3 });
  whole.write(stream);
  const charByChar = createEmulator({ cols: 12, rows: 3 });
  for (let i = 0; i < stream.length; i++) charByChar.write(stream[i]);
  assert.deepEqual(charByChar.snapshot(), whole.snapshot());

  // 手工在 CSI、SGR、OSC、ST 中间切分
  const pieces = [
    ESC, '[3', '1;1', 'm', 'R', ESC + '[', '0m', ' ', '你', '好',
    OSC + '2;', 'T', 'i', 't', 'l', 'e', ESC, BACKSLASH, '!',
  ];
  const split = createEmulator({ cols: 10, rows: 2 });
  for (const piece of pieces) split.write(piece);
  assert.equal(split.title, 'Title');
  assert.equal(line(split.snapshot(), 0), 'R 你好!');
  assert.equal(split.snapshot().lines[0].spans[0].fg, 'red');
  assert.equal(split.snapshot().lines[0].spans[0].bold, true);
  const rejoined = createEmulator({ cols: 10, rows: 2 });
  rejoined.write(pieces.join(''));
  assert.deepEqual(split.snapshot(), rejoined.snapshot());

  // 代理对（emoji）跨写：高代理在上一片末尾、低代理在下一片开头
  const emoji = String.fromCodePoint(0x1f600);
  const a = createEmulator({ cols: 6, rows: 1 });
  a.write('A' + emoji + 'B');
  const b = createEmulator({ cols: 6, rows: 1 });
  b.write('A' + emoji[0]);
  b.write(emoji[1] + 'B');
  assert.deepEqual(b.snapshot(), a.snapshot());
  assert.equal(line(a.snapshot(), 0), 'A' + emoji + 'B');
  assert.deepEqual(a.snapshot().cursor, { x: 4, y: 0, visible: true }); // A(1) + emoji(2) + B(1)

  // 孤立代理被忽略；高代理后不是低代理时不吞掉后续字符
  const lone = createEmulator({ cols: 4, rows: 1 });
  lone.write(emoji[0] + 'x' + emoji[1] + 'y');
  assert.equal(line(lone.snapshot(), 0), 'xy');
  const pending = createEmulator({ cols: 4, rows: 1 });
  pending.write(emoji[0]);
  pending.write('z');
  assert.equal(line(pending.snapshot(), 0), 'z');
});

test('健壮性：非字符串输入、未知/超长序列、未终止字符串不抛异常', () => {
  const em = createEmulator({ cols: 10, rows: 2 });
  for (const bad of [undefined, null, 123, {}, [], Buffer.from('x'), '', false]) {
    assert.doesNotThrow(() => em.write(bad));
  }
  assert.equal(line(em.snapshot(), 0), '');

  // 未知/不支持/畸形的 CSI 安全跳过，中间文本完整
  em.write('A' + CSI + '?9999z' + 'B' + CSI + '1;2$p' + 'C' + CSI + '>0c' + 'D' + CSI + '999;999;999z' + 'E' + CSI + '38:2::255:0:0m' + 'F');
  const row = em.snapshot();
  assert.equal(line(row, 0), 'ABCDEF');
  // 冒号子参数的 SGR（38:2::r:g:b）不被识别、整段忽略（当前限制）；不影响已写入的文本
  assert.equal(row.lines[0].spans[0].fg, null);
  assert.equal(row.lines[0].spans.length, 1);

  // 超长 CSI 被丢弃，后续文本保留且样式不受影响
  const long = createEmulator({ cols: 10, rows: 1 });
  long.write('A' + CSI + '1'.repeat(600) + 'mB');
  assert.equal(line(long.snapshot(), 0), 'AB');
  assert.equal(long.snapshot().lines[0].spans[0].bold, false);

  // ESC 在分片末尾：不产生字面 ESC，与下一片组成 CSI
  const esc = createEmulator({ cols: 10, rows: 2 });
  esc.write('F' + CR + ESC);
  assert.equal(line(esc.snapshot(), 0), 'F');
  esc.write('[' + '2C' + 'G');
  assert.equal(line(esc.snapshot(), 0), 'F G');
  assert.equal(esc.snapshot().cursor.x, 3);

  // 未终止 OSC 在下一片 BEL 结束；期间正文不提前显示
  const osc = createEmulator({ cols: 10, rows: 1 });
  osc.write('H' + OSC + '2;unterminated');
  assert.equal(osc.title, '');
  assert.equal(line(osc.snapshot(), 0), 'H');
  osc.write(BEL + 'I');
  assert.equal(osc.title, 'unterminated');
  assert.equal(line(osc.snapshot(), 0), 'HI');

  // 未终止 DCS 的 payload 被跳过，ST 后恢复
  const dcs = createEmulator({ cols: 10, rows: 1 });
  dcs.write('A' + ESC + 'Pfoo' + ESC);
  assert.equal(line(dcs.snapshot(), 0), 'A');
  dcs.write(BACKSLASH + 'B');
  assert.equal(line(dcs.snapshot(), 0), 'AB');

  // ESC ( B 字符集声明、DCS/SOS/PM/APC 都被跳过
  const misc = createEmulator({ cols: 16, rows: 1 });
  misc.write(ESC + '(B' + 'a' + ESC + 'Pdata' + ST + 'b' + ESC + 'Xdata' + ST + 'c' + ESC + '^data' + ST + 'd' + ESC + '_data' + ST + 'e');
  assert.equal(line(misc.snapshot(), 0), 'abcde');

  // OSC 超长被丢弃：保留旧标题，后续可继续
  const longOsc = createEmulator({ cols: 4, rows: 1 });
  longOsc.write(OSC + '2;old' + BEL + OSC + '2;' + 'x'.repeat(5000) + BEL + 'ok');
  assert.equal(longOsc.title, 'old');
  assert.equal(line(longOsc.snapshot(), 0), 'ok');

  // 无参数 ESC 7/8 与 CSI s/u 保存恢复光标
  const save = createEmulator({ cols: 6, rows: 3 });
  save.write('ab' + CSI + '3;2H' + ESC + '7' + CSI + '1;1H' + 'X' + ESC + '8' + 'Y');
  const ss = save.snapshot();
  assert.equal(line(ss, 0), 'Xb');
  assert.equal(line(ss, 2), ' Y');
  assert.deepEqual([ss.cursor.x, ss.cursor.y], [2, 2]);

  // 没有保存过光标时恢复回到 home + 默认样式
  const fresh = createEmulator({ cols: 4, rows: 2 });
  fresh.write(CSI + '31mX' + CSI + '2;2H' + CSI + 'u' + 'Y');
  const fs = fresh.snapshot();
  assert.equal(line(fs, 0), 'Y');
  assert.equal(fs.lines[0].spans[0].fg, null);
  assert.deepEqual(fs.cursor, { x: 1, y: 0, visible: true });

  // C1 控制字节被忽略；DEL 被忽略
  const ctl = createEmulator({ cols: 4, rows: 1 });
  ctl.write('a' + ch(0x7f) + ch(0x9b) + 'b');
  assert.equal(line(ctl.snapshot(), 0), 'ab');

  // DSR 应答：可通过 onResponse 与 takeResponses 获取
  const responses = [];
  const dsr = createEmulator({ cols: 10, rows: 5, onResponse: (r) => responses.push(r) });
  dsr.write('ab' + CSI + '3;4H' + CSI + '6n' + CSI + '5n' + CSI + '?6n');
  assert.deepEqual(responses, [CSI + '3;4R', CSI + '0n', CSI + '?3;4R']);
  assert.deepEqual(dsr.takeResponses(), [CSI + '3;4R', CSI + '0n', CSI + '?3;4R']);
  assert.deepEqual(dsr.takeResponses(), []);
});

test('DECAWM ?7l：关闭自动换行时最后列被覆盖而不换行', () => {
  const em = createEmulator({ cols: 4, rows: 2 });
  em.write(CSI + '?7l' + 'abcde');
  let s = em.snapshot();
  assert.equal(line(s, 0), 'abce'); // 第 5 个字符覆盖第 4 列，不换行
  assert.deepEqual(s.cursor, { x: 3, y: 0, visible: true });
  em.write('X');
  assert.equal(line(em.snapshot(), 0), 'abcX');
  assert.equal(line(em.snapshot(), 1), '');
  em.write(CSI + '?7h' + 'YZ');
  assert.equal(line(em.snapshot(), 0), 'abcY'); // 重新开启换行后，Y 覆盖最后一列并挂起，Z 换行
  assert.equal(line(em.snapshot(), 1), 'Z');
});

// ---------------------------------------------------------------------------
// encodeKey
// ---------------------------------------------------------------------------

test('encodeKey：可打印字符、基础特殊键、修饰键与不可映射键', () => {
  assert.equal(key('a'), 'a');
  assert.equal(key('A'), 'A');
  assert.equal(key(' '), ' ');
  assert.equal(key('!', { shiftKey: true }), '!');
  assert.equal(key('你'), '你');
  assert.equal(key('😀'), '😀');
  assert.equal(key('Spacebar'), ' ');

  assert.equal(key('Enter'), CR);
  assert.equal(key('Enter', { shiftKey: true }), CR);
  assert.equal(key('Backspace'), ch(0x7f));
  assert.equal(key('Tab'), TAB);
  assert.equal(key('Tab', { shiftKey: true }), ESC + '[Z');
  assert.equal(key('Escape'), ESC);

  for (const k of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Unidentified', 'F13', 'ArrowUpFoo', 'Process', '']) {
    assert.equal(key(k), null, 'expected null for ' + JSON.stringify(k));
  }
  assert.equal(encodeKey(null), null);
  assert.equal(encodeKey(undefined), null);
  assert.equal(encodeKey({}), null);
  assert.equal(encodeKey({ key: 42 }), null);

  // Alt 前缀（对可打印字符与特殊键都生效）
  assert.equal(key('a', { altKey: true }), ESC + 'a');
  assert.equal(key('A', { altKey: true, shiftKey: true }), ESC + 'A');
  assert.equal(key('Enter', { altKey: true }), ESC + CR);
  assert.equal(key('Escape', { altKey: true }), ESC + ESC);
  assert.equal(key('Backspace', { altKey: true }), ESC + ch(0x7f));

  // meta / Win 组合不编码
  assert.equal(key('a', { metaKey: true }), null);
  assert.equal(key('c', { ctrlKey: true, metaKey: true }), null);
  assert.equal(key('ArrowUp', { metaKey: true }), null);

  // 返回 null 的输入不会被误编码为字符串 'null'
  assert.equal(key('Shift', { shiftKey: true }), null);
});

test('encodeKey：方向键、Home/End 在普通与 DECCKM 应用模式下的序列', () => {
  assert.equal(encodeKey({ key: 'ArrowUp' }), CSI + 'A');
  assert.equal(encodeKey({ key: 'ArrowDown' }), CSI + 'B');
  assert.equal(encodeKey({ key: 'ArrowRight' }), CSI + 'C');
  assert.equal(encodeKey({ key: 'ArrowLeft' }), CSI + 'D');
  const opts = { applicationCursor: true };
  assert.equal(encodeKey({ key: 'ArrowUp' }, opts), ESC + 'OA');
  assert.equal(encodeKey({ key: 'ArrowDown' }, opts), ESC + 'OB');
  assert.equal(encodeKey({ key: 'ArrowRight' }, opts), ESC + 'OC');
  assert.equal(encodeKey({ key: 'ArrowLeft' }, opts), ESC + 'OD');

  // 默认 opts 为普通模式；{ applicationCursor: false } 显式普通模式
  assert.equal(encodeKey({ key: 'ArrowUp' }, {}), CSI + 'A');
  assert.equal(encodeKey({ key: 'ArrowUp' }, { applicationCursor: false }), CSI + 'A');

  // Shift 不改变方向键基本序列；Alt 加 ESC 前缀
  assert.equal(encodeKey({ key: 'ArrowUp', shiftKey: true }), CSI + 'A');
  assert.equal(encodeKey({ key: 'ArrowUp', altKey: true }), ESC + CSI + 'A');
  assert.equal(encodeKey({ key: 'ArrowUp', altKey: true }, opts), ESC + ESC + 'OA');

  // Home / End：普通 ESC[H / ESC[F；应用 ESC O H / ESC O F
  assert.equal(encodeKey({ key: 'Home' }), CSI + 'H');
  assert.equal(encodeKey({ key: 'End' }), CSI + 'F');
  assert.equal(encodeKey({ key: 'Home' }, opts), ESC + 'OH');
  assert.equal(encodeKey({ key: 'End' }, opts), ESC + 'OF');
  assert.equal(encodeKey({ key: 'Home', altKey: true }), ESC + CSI + 'H');

  // Insert / Delete / PageUp / PageDown 在两种模式下相同
  for (const o of [undefined, opts]) {
    assert.equal(encodeKey({ key: 'Insert' }, o), CSI + '2~');
    assert.equal(encodeKey({ key: 'Delete' }, o), CSI + '3~');
    assert.equal(encodeKey({ key: 'PageUp' }, o), CSI + '5~');
    assert.equal(encodeKey({ key: 'PageDown' }, o), CSI + '6~');
  }
  assert.equal(encodeKey({ key: 'Delete', altKey: true }), ESC + CSI + '3~');

  // 与模拟器快照联调：?1h 后传入 snapshot().applicationCursor
  const em = createEmulator({ cols: 5, rows: 1 });
  em.write(CSI + '?1h');
  assert.equal(encodeKey({ key: 'ArrowUp' }, { applicationCursor: em.snapshot().applicationCursor }), ESC + 'OA');
});

test('encodeKey：F1-F12 序列（普通/应用模式一致，Alt 加前缀）', () => {
  const expected = {
    F1: ESC + 'OP', F2: ESC + 'OQ', F3: ESC + 'OR', F4: ESC + 'OS',
    F5: CSI + '15~', F6: CSI + '17~', F7: CSI + '18~', F8: CSI + '19~',
    F9: CSI + '20~', F10: CSI + '21~', F11: CSI + '23~', F12: CSI + '24~',
  };
  for (const [name, seq] of Object.entries(expected)) {
    assert.equal(encodeKey({ key: name }), seq, name);
    assert.equal(encodeKey({ key: name }, { applicationCursor: true }), seq, name + ' app');
    assert.equal(encodeKey({ key: name, altKey: true }), ESC + seq, name + ' alt');
    assert.equal(encodeKey({ key: name, shiftKey: true }), seq, name + ' shift');
  }
});

test('encodeKey：Ctrl+字母 0x01-0x1a、Ctrl+符号、Ctrl+Shift 保留与组合', () => {
  for (let i = 0; i < 26; i++) {
    const lower = String.fromCharCode(97 + i);
    const upper = String.fromCharCode(65 + i);
    const code = String.fromCharCode(1 + i);
    assert.equal(encodeKey({ key: lower, ctrlKey: true }), code, 'ctrl+' + lower);
    assert.equal(encodeKey({ key: upper, ctrlKey: true }), code, 'ctrl+' + upper);
  }
  assert.equal(encodeKey({ key: 'a', ctrlKey: true }), ch(0x01));
  assert.equal(encodeKey({ key: 'c', ctrlKey: true }), ch(0x03));
  assert.equal(encodeKey({ key: 'd', ctrlKey: true }), ch(0x04));
  assert.equal(encodeKey({ key: 'z', ctrlKey: true }), ch(0x1a));

  // Ctrl+Shift+C / Ctrl+Shift+V 留给前端复制粘贴：返回 null
  assert.equal(encodeKey({ key: 'c', ctrlKey: true, shiftKey: true }), null);
  assert.equal(encodeKey({ key: 'C', ctrlKey: true, shiftKey: true }), null);
  assert.equal(encodeKey({ key: 'v', ctrlKey: true, shiftKey: true }), null);
  assert.equal(encodeKey({ key: 'V', ctrlKey: true, shiftKey: true }), null);
  // 无 Shift 的 Ctrl+C / Ctrl+V 仍按控制字符编码
  assert.equal(encodeKey({ key: 'c', ctrlKey: true }), ch(0x03));
  assert.equal(encodeKey({ key: 'v', ctrlKey: true }), ch(0x16));
  // 其他 Ctrl+Shift+字母 仍编码为对应控制字符
  assert.equal(encodeKey({ key: 'C', ctrlKey: true, shiftKey: true }), null);
  assert.equal(encodeKey({ key: 'A', ctrlKey: true, shiftKey: true }), ch(0x01));
  assert.equal(encodeKey({ key: 'D', ctrlKey: true, shiftKey: true }), ch(0x04));

  // Ctrl+符号
  assert.equal(encodeKey({ key: ' ', ctrlKey: true }), ch(0x00));
  assert.equal(encodeKey({ key: '@', ctrlKey: true }), ch(0x00));
  assert.equal(encodeKey({ key: '[', ctrlKey: true }), ESC);
  assert.equal(encodeKey({ key: '\\', ctrlKey: true }), ch(0x1c));
  assert.equal(encodeKey({ key: ']', ctrlKey: true }), ch(0x1d));
  assert.equal(encodeKey({ key: '^', ctrlKey: true }), ch(0x1e));
  assert.equal(encodeKey({ key: '_', ctrlKey: true }), ch(0x1f));
  assert.equal(encodeKey({ key: '?', ctrlKey: true }), ch(0x7f));
  // 不能映射的 Ctrl+可打印字符返回 null
  assert.equal(encodeKey({ key: '1', ctrlKey: true }), null);
  assert.equal(encodeKey({ key: '你', ctrlKey: true }), null);

  // Alt+Ctrl+字母 = ESC 前缀 + 控制字符
  assert.equal(encodeKey({ key: 'c', ctrlKey: true, altKey: true }), ESC + ch(0x03));
  assert.equal(encodeKey({ key: 'A', ctrlKey: true, altKey: true }), ESC + ch(0x01));
  assert.equal(encodeKey({ key: ' ', ctrlKey: true, altKey: true }), ESC + ch(0x00));

  // Ctrl 不改变特殊键的基础序列
  assert.equal(encodeKey({ key: 'Tab', ctrlKey: true }), TAB);
  assert.equal(encodeKey({ key: 'Enter', ctrlKey: true }), CR);
  assert.equal(encodeKey({ key: 'ArrowUp', ctrlKey: true }), CSI + 'A');
  // Alt+Shift+Tab = ESC + ESC[Z
  assert.equal(encodeKey({ key: 'Tab', shiftKey: true, altKey: true }), ESC + ESC + '[Z');

  // 不修改 event，冻结的 event 也可正常编码
  const ev = Object.freeze({ key: 'c', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
  assert.equal(encodeKey(ev), ch(0x03));
  assert.deepEqual(ev, { key: 'c', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false });
});
