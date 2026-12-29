import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createTerminalService } from '../src/host/terminal.js'
import { resolveTerminalOptions, validateHostOptions } from '../src/host/host-options.js'
import { ENCODINGS, mapTerminalKey } from '../src/shared/terminal-keys.js'

function open(t, options) {
  const stream = new EventEmitter()
  const writes = []
  stream.write = data => writes.push(data)
  const client = new EventEmitter()
  client.shell = (pty, ready) => { client.pty = pty; ready(null, stream) }
  const service = createTerminalService({ connections: { getSessionClient: () => client } })
  t.after(() => service.dispose())
  const { terminalId } = service.create('session', options)
  return { stream, writes, pty: client.pty, input: (...args) => service.input(terminalId, ...args), output: () => service.snapshot(terminalId).buffer }
}

// Fixed fixtures catch a codec that round-trips via a different code page.
const samples = [
  ['utf-8', '中😀', 'e4b8adf09f9880'],
  ['gbk', '中文', 'd6d0cec4'],
  ['gb18030', '中😀', 'd6d09439fc36'],
  ['big5', '中文', 'a4a4a4e5'],
  ['shift_jis', '日本', '93fa967b'],
  ['euc-jp', '日本', 'c6fccbdc'],
  ['euc-kr', '한글', 'c7d1b1db'],
  ['iso-8859-1', 'é£', 'e9a3'],
  ['windows-1252', '€é', '80e9'],
]

test('每种终端编码均按固定字节双向转换，逐字节分片不会损坏字符或控制序列', t => {
  assert.deepEqual(ENCODINGS, samples.map(([encoding]) => encoding))
  for (const [encoding, text, hex] of samples) {
    const terminal = open(t, { encoding })
    const bytes = Buffer.from('1b5b33316d' + hex + '1b5b306d0d', 'hex')
    const input = `\x1b[31m${text}\x1b[0m\r`
    terminal.input(input)
    assert.deepEqual(terminal.writes[0], bytes, encoding)
    for (const byte of bytes) terminal.stream.emit('data', Buffer.from([byte]))
    assert.equal(terminal.output(), input, encoding)
  }
})

test('不可表示的码点只写入一个问号，损坏和截断的输出使用替换字符', t => {
  for (const encoding of ['gbk', 'shift_jis', 'euc-jp', 'euc-kr', 'big5', 'iso-8859-1', 'windows-1252']) {
    const terminal = open(t, { encoding })
    terminal.input('a😀b')
    assert.deepEqual(terminal.writes[0], Buffer.from('a?b'), encoding)
  }
  const gb = open(t, { encoding: 'gbk' })
  gb.stream.emit('data', Buffer.from([0xd6, 0x20, 0x41, 0xce]))
  assert.equal(gb.output(), '\uFFFD A')
  gb.stream.emit('close')
  assert.equal(gb.output(), '\uFFFD A\uFFFD')
})

test('主机覆盖优先于全局，非法值安全回退，键位与 PTY 擦除字节一致', t => {
  const global = { 'terminal.encoding': 'gbk', 'terminal.backspaceSend': 'ascii', 'terminal.deleteSend': 'del' }
  const inherited = resolveTerminalOptions({}, global)
  const explicit = resolveTerminalOptions({ terminal: { encoding: 'big5', backspace: 'del', deleteSend: 'ascii' } }, global)
  const fallback = resolveTerminalOptions({ terminal: { deleteSend: 'bad' } }, { 'terminal.encoding': 'bad', 'terminal.backspaceSend': 'bad', 'terminal.deleteSend': 'bad' })
  assert.throws(() => validateHostOptions({ terminal: { deleteSend: 'bad' } }), { code: 'INVALID_TERMINAL_OVERRIDE', field: 'deleteSend' })
  assert.equal(mapTerminalKey({ key: 'Delete' }, global), '\x7f')
  assert.equal(mapTerminalKey({ key: 'Backspace', altKey: true }, global), '\x1b\x08')
  global['terminal.backspaceSend'] = 'del'
  for (const [settings, encoding, bs, del] of [[inherited, 'gbk', '\x08', '\x7f'], [explicit, 'big5', '\x7f', '\x08'], [fallback, 'utf-8', '\x7f', '\x1b[3~']]) {
    assert.equal(settings.encoding, encoding)
    const terminal = open(t, settings)
    assert.equal(terminal.pty.modes.VERASE, bs.charCodeAt(0))
    assert.equal(mapTerminalKey({ key: 'Backspace' }, settings), bs)
    assert.equal(mapTerminalKey({ key: 'Backspace', altKey: true }, settings), '\x1b' + bs)
    assert.equal(mapTerminalKey({ key: 'Delete' }, settings), del)
  }
  for (const modifier of ['ctrlKey', 'shiftKey', 'metaKey', 'altKey', 'isComposing']) {
    assert.equal(mapTerminalKey({ key: 'Delete', [modifier]: true }, global), null)
    if (modifier !== 'altKey') assert.equal(mapTerminalKey({ key: 'Backspace', [modifier]: true }, global), null)
  }
  assert.equal(mapTerminalKey({ key: 'Tab' }, global), null)
})

test('仅显式标记且严格六字节的 X10 鼠标帧按原始字节写入', t => {
  const prefix = '\x1b[M'
  const high = prefix + '\x7f\x80\xff'
  const low = prefix + ' !!'
  for (const encoding of ['utf-8', 'gb18030']) {
    const terminal = open(t, { encoding })
    terminal.input(high, true)
    terminal.input(low, true)
    assert.deepEqual(terminal.writes, [Buffer.from(high, 'latin1'), Buffer.from(low, 'latin1')])
    for (const bad of ['', high + '\n', high + 'x', high.slice(1), 'abc123', prefix + '\x1f!!', prefix + '\x80!!', prefix + '  !', prefix + ' ! ', prefix + ' !Ā', prefix + ' Ā!']) {
      assert.throws(() => terminal.input(bad, true), { code: 'INVALID_TERMINAL_INPUT' })
    }
    assert.equal(terminal.writes.length, 2)
    terminal.input(high)
    terminal.input(high, 'true')
    assert.notDeepEqual(terminal.writes[2], terminal.writes[0])
    assert.deepEqual(terminal.writes[2], terminal.writes[3])
  }
})
