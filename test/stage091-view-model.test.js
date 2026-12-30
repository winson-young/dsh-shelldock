import test from 'node:test';
import assert from 'node:assert/strict';
import { formatJson, findMatches } from '../src/client/file-view-model.js';

test('09.1 formatting preserves raw numbers, duplicate keys, member order and escape spelling', () => {
  const raw = String.raw`"\u4E2D \/ \n \" \\ {},[]:  🔎"`;
  const source = `{"9":900719925474099312345,"1":-0,"9":1.2000E+500,"raw":${raw}}`;
  const expected = [
    '{',
    '  "9": 900719925474099312345,',
    '  "1": -0,',
    '  "9": 1.2000E+500,',
    `  "raw": ${raw}`,
    '}'
  ].join('\n');
  assert.equal(formatJson(source), expected);
  assert.equal(formatJson(expected), expected);
});

test('09.1 formatting handles primitives, empty containers and nested data', () => {
  for (const value of [null, true, false, -3.5, ' a b ', [], {}, [{ a: {}, b: [[], null, false, true] }]]) {
    assert.equal(formatJson('\t ' + JSON.stringify(value) + '\r\n'), JSON.stringify(value, null, 2));
  }
});

test('09.1 invalid JSON fails without exposing input or accepting non-JSON whitespace', () => {
  for (const input of [undefined, null, 1, '', ' \r\n', '[1,]', '00', '+1', '1.', 'NaN', '[true false]',
    '{key:1}', '{"k":}', '/*x*/{}', '{}{}', '\u00a0{}', '\ufeffnull', '"\n"', '"\\q"', '"abc']) {
    assert.throws(() => formatJson(input), { code: 'INVALID_JSON' });
  }
  assert.throws(() => formatJson('private-log-line'), error =>
    error.code === 'INVALID_JSON' && !error.message.includes('private-log-line'));
});

test('09.1 formatting bounds depth, raw input and indentation growth independently', () => {
  const nest = (depth, content) => '['.repeat(depth) + content + ']'.repeat(depth);
  assert.equal(formatJson(nest(64, '0')).replace(/\s/g, ''), nest(64, '0'));
  assert.throws(() => formatJson(nest(65, '0')), { code: 'JSON_LIMIT' });
  assert.throws(() => formatJson(' '.repeat(512 * 1024) + '0'), { code: 'JSON_LIMIT' });
  const expanded = nest(48, '0,'.repeat(6000) + '0');
  assert.ok(expanded.length < 64 * 1024);
  assert.throws(() => formatJson(expanded), { code: 'JSON_LIMIT' });
  const large = JSON.stringify('a'.repeat(512 * 1024 - 2));
  assert.equal(formatJson(large), large);
});

test('09.1 literal search supports case sensitivity, adjacency and prefix fallback', () => {
  const log = 'error ERROR Error';
  assert.deepEqual(findMatches(log, 'ERROR'), [{ start: 0, end: 5 }, { start: 6, end: 11 }, { start: 12, end: 17 }]);
  assert.deepEqual(findMatches(log, 'ERROR', true), [{ start: 6, end: 11 }]);
  assert.deepEqual(findMatches('aaaaa', 'aa'), [{ start: 0, end: 2 }, { start: 2, end: 4 }]);
  assert.deepEqual(findMatches('abababaca', 'ababaca'), [{ start: 2, end: 9 }]);
  assert.deepEqual(findMatches('a b', ' '), [{ start: 1, end: 2 }]);
  assert.deepEqual(findMatches(log, ''), []);
  assert.deepEqual(findMatches('', ''), []);
  assert.deepEqual(findMatches('', 'error'), []);
});

test('09.1 log queries never interpret metacharacters or patterns', () => {
  for (const query of ['.*', '(a+)+$', '[', '^', 'a|b', '\\d{1,3}', '?', '$&', '<script>']) {
    const prefix = 'a'.repeat(4096) + '!';
    assert.deepEqual(findMatches(prefix + query, query), [{ start: prefix.length, end: prefix.length + query.length }]);
  }
});

test('09.1 Unicode matches use original UTF-16 offsets even after expanding lowercase characters', () => {
  const text = 'İ🔎中文A🔎中文a';
  const matches = findMatches(text, '🔎中文a');
  assert.deepEqual(matches, [{ start: 1, end: 6 }, { start: 6, end: 11 }]);
  assert.deepEqual(matches.map(({ start, end }) => text.slice(start, end)), ['🔎中文A', '🔎中文a']);
  assert.deepEqual(findMatches(text, '🔎中文a', true), [{ start: 6, end: 11 }]);
  assert.deepEqual(findMatches('ÉΣς', 'éσσ'), [{ start: 0, end: 3 }]);
});

test('09.1 a full log page supports dense matches and long repeated-prefix misses', () => {
  const page = 'a'.repeat(64 * 1024);
  const matches = findMatches(page, 'A');
  assert.equal(matches.length, page.length);
  assert.deepEqual(matches.at(-1), { start: page.length - 1, end: page.length });
  assert.deepEqual(findMatches(page, 'a'.repeat(32768) + 'b'), []);
  assert.deepEqual(findMatches(page, page + 'a'), []);
});
