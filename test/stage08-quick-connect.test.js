import test from 'node:test'
import assert from 'node:assert/strict'
import { parseQuickTarget } from '../src/shared/quick-connect.js'
import { CommandPalette } from '../src/client/palette.js'

test('08.1 · quick target supports hostnames, IPv4 and bracketed IPv6 with explicit normalized ports', () => {
  for (const [input, username, address, port, target] of [
    ['Root@EXAMPLE.COM', 'Root', 'example.com', 22, 'Root@example.com:22'],
    ['_deploy-1@dev-box:65535', '_deploy-1', 'dev-box', 65535, '_deploy-1@dev-box:65535'],
    ['user.name@192.0.2.1:1', 'user.name', '192.0.2.1', 1, 'user.name@192.0.2.1:1'],
    ['root@[2001:DB8::1]', 'root', '2001:db8::1', 22, 'root@[2001:db8::1]:22'],
    ['root@[::]:2222', 'root', '::', 2222, 'root@[::]:2222'],
    ['root@[::1]', 'root', '::1', 22, 'root@[::1]:22'],
    ['u@[1:2:3:4:5:6:7:8]:443', 'u', '1:2:3:4:5:6:7:8', 443, 'u@[1:2:3:4:5:6:7:8]:443'],
    ['u@[::ffff:192.0.2.1]', 'u', '::ffff:192.0.2.1', 22, 'u@[::ffff:192.0.2.1]:22'],
  ]) {
    const parsed = { username, address, port, target }
    assert.deepEqual(parseQuickTarget(input), parsed, input)
    assert.deepEqual(parseQuickTarget(target), parsed, 'normalized target remains valid')
  }
})

test('08.1 · reject missing, ambiguous, credential-bearing and non-literal target input', () => {
  for (const input of [null, undefined, {}, 22, '', 'host', '@host', 'user@', 'user@@host', '-u@host',
    'ssh://user@host', 'sftp://user:secret@host', 'user:secret@host', 'user%3Asecret@host',
    ' user@host', 'user@host ', 'user@host\n', 'user@ho st', 'u@h\t', 'u@h\u0000', 'u@h\u202e',
    'u@host;id', 'u@$(id)', 'u@`id`', 'u@host/path', 'u@host?x=1', 'u@host#x', 'u@host\\path',
    'u@host:0', 'u@host:65536', 'u@host:999999', 'u@host:-1', 'u@host:+22', 'u@host:022', 'u@host:22.0', 'u@host:',
    'u@256.0.0.1', 'u@192.168.01.1', 'u@127.1', 'u@2130706433', 'u@0x7f000001', 'u@0x7f.0.0.1',
    'u@foo..bar', 'u@.host', 'u@host.', 'u@-host', 'u@host-', 'u@under_score', 'u@例子.test',
    'u@::1', 'u@[host]', 'u@[127.0.0.1]', 'u@[::1', 'u@::1]', 'u@[[::1]]', 'u@[::1]junk',
    'u@[1:2:3:4:5:6:7]', 'u@[1:2:3:4:5:6:7:8:9]', 'u@[1:2:3:4:5:6:7:8::]',
    'u@[1::2::3]', 'u@[:::1]', 'u@[:1:2:3:4:5:6:7]', 'u@[1:2:3:4:5:6:7:]', 'u@[gggg::1]',
    'u@[12345::1]', 'u@[::ffff:192.0.2.256]', 'u@[::ffff:192.0.02.1]', 'u@[fe80::1%eth0]',
    'u@' + 'x'.repeat(64), 'x'.repeat(65) + '@host', 'u@' + 'a.'.repeat(128) + 'test']) {
    assert.equal(parseQuickTarget(input), null, String(input))
  }
})

// Exercise the actual controlled component and handlers without mounting a live desktop.
function palette({ items = [], quick = true } = {}) {
  const states = [], events = []
  let cursor = 0, nodes = []
  const React = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      const node = { type, ...props, children: children.flat(Infinity).filter(child => child !== false && child != null) }
      nodes.push(node)
      return node
    },
    useRef: () => ({ current: { close: () => events.push('dialog-close') } }),
    useId: () => 'palette-test',
    useLayoutEffect() {},
    useState(initial) {
      const i = cursor++
      if (!(i in states)) states[i] = initial
      return [states[i], value => { states[i] = value }]
    },
  }
  const render = () => {
    cursor = 0; nodes = []
    CommandPalette({ React, items, onClose: () => events.push('close'),
      ...(quick ? { onQuickConnect: parsed => events.push(parsed) } : {}) })
    return nodes
  }
  const input = () => render().find(node => node.role === 'combobox')
  const options = () => render().filter(node => node.role === 'option')
  const change = value => { const target = { value }; input().onChange({ target }); return target }
  const key = (key, extra = {}) => {
    let prevented = false
    input().onKeyDown({ key, nativeEvent: {}, preventDefault: () => { prevented = true }, ...extra })
    return prevented
  }
  return { render, input, options, change, key, events }
}

test('08.1 · quick option is explicit, preserves saved match priority and passes only parsed data', () => {
  const calls = []
  const items = [{ id: 'saved', label: 'user@host', detail: 'Saved host', group: 'Servers', run: () => calls.push('saved') }]
  const p = palette({ items })
  assert.match(p.render().find(node => node.className === 'sd-palette-quick-hint').children.join(''), /user@host/)
  p.change('user@host')
  const choices = p.options()
  assert.equal(choices.length, 2)
  assert.match(choices[0]['aria-label'], /Saved host/)
  assert.match(choices[1]['aria-label'], /临时直连 user@host:22.*不保存服务器或凭据/)
  assert.equal(p.input()['aria-activedescendant'], choices[0].id)
  p.key('ArrowDown'); p.key('Enter')
  assert.deepEqual(calls, [])
  assert.deepEqual(p.events, ['dialog-close', 'close', parseQuickTarget('user@host')])
  assert.equal(items.length, 1)
})

test('08.1 · invalid targets and pasted embedded passwords never dispatch or echo credentials', () => {
  const p = palette()
  for (const value of ['user@host:0', 'user@[bad]', 'ssh://host', 'user@host:22;id']) {
    p.change(value)
    assert.equal(p.options().length, 0)
    assert.equal(p.input()['aria-invalid'], true)
    assert.equal(p.key('Enter'), false)
  }
  assert.equal(p.change('user:secret@host').value, '')
  assert.equal(p.input().value, '')
  assert.doesNotMatch(JSON.stringify(p.render()), /secret/)
  assert.equal(p.options().length, 0)
  p.change('')
  let prevented = false
  p.input().onPaste({ clipboardData: { getData: () => 'ssh://user:secret@host' },
    currentTarget: { selectionStart: 0, selectionEnd: 0 }, preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(p.input().value, '')
  assert.doesNotMatch(JSON.stringify(p.render()), /secret/)
  p.key('Enter')
  assert.deepEqual(p.events, [])
  p.change('user@host')
  assert.equal(p.input()['aria-invalid'], undefined)
  assert.equal(p.options().length, 1)
})

test('08.1 · normal search, keyboard wrapping, modifiers and IME retain existing behavior', () => {
  const calls = []
  const items = [
    { id: 'a', label: 'Alpha server', detail: 'Production', group: 'Servers', run: () => calls.push('a') },
    { id: 'b', label: 'Beta server', detail: 'Development', group: 'Servers', run: () => calls.push('b') },
  ]
  const p = palette({ items })
  p.change('ALPHA production'); assert.equal(p.options().length, 1)
  p.change(''); p.key('ArrowUp')
  assert.equal(p.options()[1]['aria-selected'], true)
  p.key('ArrowDown'); assert.equal(p.options()[0]['aria-selected'], true)
  p.change('user@host')
  for (const extra of [{ nativeEvent: { isComposing: true } }, { keyCode: 229 }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
    assert.equal(p.key('Enter', extra), false)
  }
  p.key('Enter', { repeat: true }); assert.deepEqual(p.events, [])
  p.change('beta'); p.key('Enter'); assert.deepEqual(calls, ['b'])
  const legacy = palette({ quick: false, items: [{ ...items[0], label: 'user@host' }] })
  legacy.change('user@host')
  assert.equal(legacy.options().length, 1)
  assert.equal(legacy.input()['aria-describedby'], undefined)
  assert.equal(legacy.render().some(node => node.className === 'sd-palette-quick-hint'), false)
})

test('08.2 · saved metadata matches across fields without displaying private notes or dispatching a quick target', () => {
  let selected = 0
  const p = palette({ items:[{ id:'h', label:'[生产环境] Orders', detail:'ops@server · 财务 · API · 华东', search:'蓝鲸业务 22', run:() => { selected++ } }] })
  p.change('华东 生产 财务 ＡＰＩ 蓝鲸 22')
  assert.deepEqual(p.options().map(item => item['aria-label']), ['[生产环境] Orders · ops@server · 财务 · API · 华东'])
  p.key('Enter', { nativeEvent:{ isComposing:true } })
  assert.equal(selected, 0)
  p.key('Enter')
  assert.equal(selected, 1)
})
