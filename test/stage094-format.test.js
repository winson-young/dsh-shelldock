import assert from 'node:assert/strict'
import { test } from 'node:test'
import { textIssue, textFormat, formatChange } from '../src/host/editor-format.js'
import { conflictDiff } from '../src/host/editor-conflict.js'

const bom = '\uFEFF'
const fmt = text => textFormat(Buffer.from(text))
const change = (a, b) => formatChange(fmt(a), fmt(b))
const preview = (a, b) => conflictDiff(
  { bytes: Buffer.from(a), sha256: 'a' },
  { bytes: Buffer.from(b), sha256: 'b' },
)

test('textIssue checks the entire UTF-8 copy, including the final byte at 2 MiB', () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x61)
  assert.equal(textIssue(bytes), null)
  bytes[bytes.length - 1] = 0xc2
  assert.equal(textIssue(bytes), 'NOT_UTF8')
  bytes[bytes.length - 1] = 0
  assert.equal(textIssue(bytes), 'NOT_TEXT')
  assert.equal(textIssue(Buffer.from([0xff, 0])), 'NOT_TEXT')
  assert.equal(textIssue(Buffer.from([0xc0, 0xaf])), 'NOT_UTF8')
  assert.equal(textIssue(Buffer.from(bom + '中文🙂')), null)
  assert.equal(textIssue(Buffer.alloc(0)), null)
})

test('textFormat counts CRLF only once and distinguishes initial BOM from inline U+FEFF', () => {
  const empty = { bom: false, eol: 'none', lf: 0, crlf: 0, cr: 0, trailing: false }
  assert.deepEqual(fmt(''), empty)
  assert.deepEqual(fmt('x' + bom), empty)
  assert.deepEqual(fmt(bom), { ...empty, bom: true })
  const bytes = Buffer.from(bom + '🙂\r\n\n中文\r\r\n')
  const copy = Buffer.from(bytes)
  assert.deepEqual(textFormat(bytes), { bom: true, eol: 'mixed', lf: 1, crlf: 2, cr: 1, trailing: true })
  assert.deepEqual(bytes, copy)
  for (const [separator, eol] of [['\n', 'LF'], ['\r\n', 'CRLF'], ['\r', 'CR']]) {
    assert.deepEqual(fmt('a' + separator + 'b'), { ...empty, eol, [eol.toLowerCase()]: 1 })
    assert.equal(fmt('a' + separator).trailing, true)
  }
})

test('ordinary edits and internal line counts do not cause format warnings', () => {
  for (const sep of ['\n', '\r\n', '\r']) {
    assert.equal(change('a', 'a' + sep + 'b'), null)
    assert.equal(change('a' + sep + 'b', ''), null)
    assert.equal(change('a' + sep, 'x' + sep + 'y' + sep), null)
    assert.deepEqual(change('', sep).changes, ['trailing'])
    assert.deepEqual(change(sep, '').changes, ['trailing'])
  }
  assert.deepEqual(change(bom + 'one', 'two').changes, ['bom'])
  assert.deepEqual(change('a\nb', 'a\nb\n').changes, ['trailing'])
  assert.deepEqual(change('a\rb', bom + 'c\r\nd\r\n').changes, ['bom', 'eol', 'trailing'])
})

test('mixed line endings compare by order, while exported changes contain only public metadata', () => {
  const a = 'private\rx\ny\r\nz'
  assert.equal(change(a, 'new\rline\ntext\r\n!'), null)
  assert.deepEqual(change(a, a + '\nx').changes, ['eol'])
  assert.deepEqual(change(a, 'b\nc').changes, ['eol'])
  const result = change(a, 'secret\r\nx\ry\nz')
  const expected = { bom: false, eol: 'mixed', lf: 1, crlf: 1, cr: 1, trailing: false }
  assert.deepEqual(result, { before: expected, after: expected, changes: ['eol'] })
  for (const item of [result.before, result.after]) {
    assert.deepEqual(Reflect.ownKeys(item), Object.keys(expected))
  }
})

test('conflict preview marks BOM, CR, LF and CRLF and omits common context', () => {
  const diff = preview(bom + 'one\rtwo\nthree\r\nshared', 'one\rtwo\r\nthree\nshared')
  assert.equal(diff.truncated, false)
  assert.deepEqual(diff.lines.map(row => row.text), ['⟨BOM⟩ one ␍', 'two ␊', 'three ␍␊', 'one ␍', 'two ␍␊', 'three ␊'])
  assert.deepEqual(preview('hidden\rmine\rtail', 'hidden\rthem\rtail').lines, [
    { side: 'local', number: 2, text: 'mine ␍' },
    { side: 'remote', number: 2, text: 'them ␍' },
  ])
})

test('review keeps line, width and binary limits for CR-only files', () => {
  const diff = preview(('a'.repeat(240) + 'secret\r').repeat(22), 'b\r'.repeat(22))
  assert.equal(diff.truncated, true)
  assert.equal(diff.lines.length, 40)
  assert.equal(diff.lines[0].text, 'a'.repeat(240) + '… ␍')
  const huge = preview('private\r'.repeat(10000) + 'last', 'remote')
  assert.equal(huge.truncated, true)
  assert.deepEqual(huge.lines, [])
  const binary = conflictDiff({ bytes: Buffer.from('secret'), binary: true }, { bytes: Buffer.from('remote') })
  assert.deepEqual(binary.lines, [])
  assert.match(binary.summary, /二进制/)
  assert.doesNotMatch(JSON.stringify([huge, binary, diff]), /private|secret/)
})
