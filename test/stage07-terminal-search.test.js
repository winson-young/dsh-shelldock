import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmulator } from '../src/client/terminal-core.js';
import { createTerminalSearch, highlightSpans } from '../src/client/terminal-search.js';
import { applyTerminalOutput } from '../src/client/terminal-view.js';

const crlf = '\r\n';
function setup(query, data, { cols = 60, rows = 4, scrollback = 4000 } = {}) {
  const em = createEmulator({ cols, rows, scrollback });
  em.write(data);
  const find = { open: true, query };
  const scan = createTerminalSearch();
  const run = direction => {
    const result = scan(em, find, direction);
    find.hit = result.hit;
    return result;
  };
  return { em, find, run };
}

test('TERM-02: literal symbols, Unicode boundaries, case toggles and non-overlapping matches', () => {
  const { run, find } = setup('a.b', 'A.B axb a.b 波a.b 42a.b a.b_ a.b!');
  assert.equal(run(0).total, 6);
  find.matchCase = true;
  assert.equal(run(0).total, 5);
  find.whole = true;
  assert.equal(run(0).total, 2);
  find.query = 'absent';
  assert.deepEqual(run(-1), { total: 0, current: 0, hit: null });
  for (const query of ['[42]', '^.*+?${}()|[]', '\\', '中文', '😀']) {
    assert.equal(setup(query, query + query).run(0).total, 2);
  }
  assert.equal(setup('aa', 'aaaaa').run(0).total, 2);
  find.query = ""; assert.equal(run().total, 0);
});

test('TERM-02: current and other highlights cross SGR and wide cells without altering text or styles', () => {
  const { run, em, find } = setup('中ab', '中ab 中a\x1b[31mb\x1b[0m.');
  const before = em.snapshot({ fixedCells: true }).lines[0].spans;
  const results = run(0);
  const after = highlightSpans(before, results.visible[0]);
  const text = spans => spans.map(s => s.text).join('');
  assert.equal(text(after), text(before));
  for (const type of ['current', 'match']) {
    const hits = after.filter(s => s.highlight === type);
    assert.equal(text(hits), '中ab');
    assert.equal(hits[0].cellWidth, 2);
  }
  assert.equal(after.find(s => s.text === 'b').fg, 'red');
  find.open = false;
  assert.equal(highlightSpans(before, run().visible), before);
});

test('SES-12: two panes maintain separate counts, positions and cyclic direction', () => {
  const a = setup('A', Array.from({ length: 80 }, (_, i) => 'A ' + i).join(crlf));
  const b = setup('B', 'b B B');
  assert.equal(a.run(0).current, 80);
  assert.equal(b.run(0).total, 3);
  assert.equal(a.run(1).current, 1);
  assert.match(a.em.snapshotText(), /^A 0/);
  assert.equal(b.run(-1).current, 2);
  assert.equal(a.run().current, 1);
  assert.equal(a.run(-1).current, 80);
  assert.equal(b.run().current, 2);
  b.find.open = false; assert.equal(b.run().hit, null);
  assert.equal(a.run(-1).current, 79);
});

test('TERM-02: retain old output and hit through 128 lines at capacity, retire evicted hits', () => {
  const { run, em } = setup('keep', Array.from({ length: 4010 }, (_, i) => (i === 3960 ? 'keep' : 'row') + i).join(crlf));
  const { hit } = run(0);
  const before = em.snapshotText();
  em.write((crlf + 'more').repeat(128));
  assert.equal(em.unreadLines, 128);
  assert.equal(em.snapshotText(), before);
  assert.deepEqual(run().hit, hit);
  em.write((crlf + 'more').repeat(4001));
  assert.equal(run().total, 0);
  assert.equal(em.unreadLines, 4129);
  em.scrollToBottom();
  assert.equal(em.unreadLines, 0);
  assert.equal(em.scrollOffset, 0);
});

test('TERM-02: live hits pin on append, alternate screen hides history, resize does not add unread lines', () => {
  const { run, em } = setup('here', ['first', 'second', 'here', 'last'].join(crlf));
  run(0);
  em.write(crlf + 'tail');
  assert.equal(em.scrollOffset, 1);
  assert.equal(em.unreadLines, 1);
  em.write('\x1b[?1049halt');
  assert.equal(run().total, 0);
  assert.equal(em.unreadLines, 0);
  em.write('\x1b[?1049l');
  em.resize(60, 3);
  assert.equal(run().total, 1);
  assert.equal(em.unreadLines, 1);
  em.write('\x1b[3J');
  assert.equal(em.unreadLines, 0);
});

test('TERM-02: scroll up, append and replay same seq without jumping or counting twice', () => {
  const emulator = createEmulator({ rows: 6, cols: 40 });
  const channel = { emulator, terminalId: 't' };
  const cache = { channel };
  const deliver = (seq, data, replay) => applyTerminalOutput(cache, channel, { terminalId: 't', data, seq, replay });
  const data = Array.from({ length: 120 }, (_, i) => i).join(crlf);
  deliver(1, data, true);
  emulator.scroll(22);
  const before = emulator.snapshotText();
  const chunk = (crlf + 'new').repeat(128);
  deliver(2, chunk, false); deliver(2, data + chunk, true);
  assert.equal(emulator.unreadLines, 128);
  assert.equal(emulator.snapshotText(), before);
  emulator.scroll(-150);
  assert.equal(emulator.unreadLines, 0);
});

test('TERM-02: closing Find at the live edge must not pin the next scroll', () => {
  const { run, em, find } = setup('hit', ['a', 'b', 'c', 'hit'].join(crlf));
  run(0); find.open = false; run();
  em.write(crlf + 'new');
  assert.equal(em.scrollOffset, 0);
  assert.equal(em.unreadLines, 0);
  em.scroll(1); em.resize(60, 8);
  em.write((crlf + 'more').repeat(128));
  assert.equal(em.unreadLines, 128);
});
