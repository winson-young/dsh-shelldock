import test from 'node:test'
import assert from 'node:assert/strict'
import english from '../src/client/en-host.js'
import { localizeHostMessage } from '../src/client/host-messages.js'
import { parseImportText } from '../src/host/connection-import.js'
import { sanitizePersistedSettings, validateSettingsPatch } from '../src/shared/settings.js'

const en = text => localizeHostMessage(text, 'en')

test('host messages use the requested language and leave unknown text and non-strings alone', () => {
  const text = '该会话尚未连接或连接已断开'
  assert.equal(en(text), 'This session is not connected or has disconnected.')
  assert.equal(localizeHostMessage(text, 'zh-CN'), text)
  assert.equal(localizeHostMessage(text), text)
  for (const value of [null, undefined, '', false, 7, { message: text }, 'constructor', '__proto__', 'toString',
    '服务器：' + text, 'SSH: 无法登录', '/tmp/传输失败', 'echo 连接已断开', '名称不能超过 很多 个字符',
    '修改远端项目「秘密」失败', 'sources[0]Xtext 必须是字符串', '远端采样超时（12ms）\n', 'x'.repeat(100000)]) {
    assert.equal(en(value), value)
  }
})

test('settings errors, recovery warnings and import validation use the actual host wording', () => {
  const key = '未注册.$&{0}'
  assert.throws(() => validateSettingsPatch({ [key]: true }), error => {
    assert.equal(en(error.message), 'Unknown setting: ' + key)
    assert.equal(error.message, '未知设置：' + key)
    return true
  })
  const { warnings } = sanitizePersistedSettings({ [key]: true, 'transfer.concurrent': -1 })
  assert.deepEqual(warnings.map(w => en(w.message)), [
    'Unknown setting ignored: ' + key, 'Damaged setting: transfer.concurrent was reset to its default.'
  ])
  assert.throws(() => parseImportText({ filename: '主机.csv', text: 'name,address,username\n"a,b,c' }), error => {
    assert.equal(en(error.message), 'Line 2: unclosed quote. File not imported.')
    return true
  })
})

test('only ShellDock wrappers are translated around literal server messages, commands and paths', () => {
  const path = '/项目/$1 $& {0} 传输失败/终端服务不可用\n末行'
  const raw = '连接已断开\n$& {1} $1 C:\\数据\\日志'
  assert.equal(en(`无权限读取远端目录「${path}」`), `Permission denied reading remote directory “${path}”.`)
  assert.equal(en(`删除远端项目「${path}」失败：${raw}`), `Remote operation failed (delete) on “${path}”: ${raw}`)
  const ambiguous = '删除远端项目「/目录」失败：子目录/文件」失败：服务器出错'
  assert.equal(en(ambiguous), ambiguous)
  const oversized = '无法打开终端通道：' + '错误'.repeat(40000)
  assert.equal(en(oversized), oversized)
  assert.equal(en('无法打开终端通道：连接已断开'), 'Cannot open the terminal channel: 连接已断开')
  assert.equal(en('无法打开终端通道：SSH 服务器未返回通道'), 'Cannot open the terminal channel: the SSH server did not return a channel.')
  assert.equal(en('远端采样失败：远端采样执行失败：' + raw), 'Remote sampling command failed: ' + raw)
  assert.equal(en('远端采样失败：远端采样超时（2500ms）'), 'Remote sampling timed out (2500 ms).')
  assert.equal(en('远端 SFTP 不可用或目录读取失败：传输失败'), 'Remote SFTP is unavailable or the directory could not be read: 传输失败')
  assert.equal(en('本机下载项目已被移动或删除：' + path), 'The downloaded item was moved or deleted: ' + path)
})

test('nested ShellDock messages localize host-owned values without touching names or IDs', () => {
  assert.equal(en('跳板“连接已断开 $&”：通过 SOCKS5 代理 代理.example:1080 要求身份验证；当前版本尚未支持代理认证'),
    'Jump host “连接已断开 $&”: SOCKS5 proxy 代理.example:1080 requires authentication, which is not supported in this version.')
  assert.equal(en('回传失败（远端权限不足），远端原内容未被替换，本地副本保留。'),
    'Upload failed (Insufficient remote permissions). The remote original was not replaced. Local copy kept.')
  assert.equal(en('备份快照校验失败：归档 测试$1 v5 第 4 块缺少 blob'), 'Backup snapshot verification failed: Archive 测试$1 v5: missing blob in chunk 4.')
  assert.equal(en('源文件与目标文件夹类型不匹配，未替换目标「文件夹」'), 'Source type (file) and destination type (folder) differ. “文件夹” was not replaced.')
  assert.equal(en('从第 3 行起，差异区间：本地 1 行，远端 20 行。'), 'Differences start at line 3. Lines affected: 1 local, 20 remote.')
})

test('every host template matches a representative message and uses all captures', () => {
  const samples = {
    n: '17', name: '主机', path: '/目录', raw: '原文$1{0}', proxy: 'HTTP', endpoint: 'host:123', auth: 'password',
    dimension: 'leftWidth', block: 'tools', slot: 'lt', action: '删除', kind: '文件夹', reason: '传输失败',
    cleanup: '本次临时副本已清理。', message: '主机不存在'
  }
  const translated = { action: 'delete', kind: 'folder', reason: 'Transfer failed', cleanup: 'Temporary copy removed.', message: 'Host not found.' }
  for (const [source, target] of Object.entries(english)) {
    const captures = []
    const text = source.replace(/\{([a-z]+)\}/g, (_, field) => {
      assert.ok(Object.hasOwn(samples, field), source)
      captures.push(translated[field] ?? samples[field])
      return samples[field]
    })
    const used = new Set()
    const expected = target.replace(/\{(\d+)\}/g, (_, i) => {
      assert.ok(i < captures.length, source)
      used.add(i)
      return captures[i]
    })
    assert.equal(used.size, captures.length, source)
    assert.doesNotMatch(target, /\p{Script=Han}/u, source)
    assert.equal(en(text), expected, source)
    assert.equal(localizeHostMessage(text, 'zh-CN'), text, source)
  }
})
