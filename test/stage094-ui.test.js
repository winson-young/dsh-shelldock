import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditorConfirmDialog, FilesTool, getFileBrowserController, externalEditorOpenBlockReason,
  externalEditorLinkSelection, externalEditorOpenFailure, externalEditorStateLabel, externalEditorMessage, fileTypeLabel,
  externalEditorConflictActions, externalEditorSessionActions, externalEditorActionNotice, useExternalEditorSessions,
} from '../src/client/file-browser.js'
import { getLanguage, setLanguage } from '../src/client/i18n.js'

const h = React.createElement
const max = 2 * 1024 * 1024
const file = { name: 'config', type: 'file', size: max }
const before = { bom: true, eol: 'mixed', lf: 2, crlf: 3, cr: 1, trailing: true }
const after = { bom: false, eol: 'LF', lf: 5, crlf: 0, cr: 0, trailing: false }
const formatChange = { before, after, changes: ['bom', 'eol', 'trailing'] }
const session = { id: 'e1', remotePath: '/config', resolvedLinkTarget: '/etc/config', state: 'conflict',
  baseline: { sha256: 'original' }, conflict: { code: 'EDITOR_FORMAT_CHANGED', token: 'one-review-only',
    localSha: 'saved', remoteSha256: 'original', canOverwrite: true, canReload: true, formatReference: 'baseline', formatChange } }
const review = (overrides = {}, action, environmentKey) => renderToStaticMarkup(h(EditorConfirmDialog, { h, R: React,
  environmentKey, request: { action, session: { ...session, conflict: { ...session.conflict, ...overrides } } },
  onConfirm() { assert.fail('rendering must not resolve a conflict') }, onCancel() {} }))

test('09.4: reject known oversize and special entries without losing explicit single-link editing', () => {
  for (const size of [0, max, undefined, null]) assert.equal(externalEditorOpenBlockReason([{ ...file, size }]), '')
  assert.match(externalEditorOpenBlockReason([{ ...file, size: max + 1 }]), /2 MiB.*只读查看.*下载/)
  assert.equal(fileTypeLabel({ type: 'other' }, 'en'), 'Special file')
  assert.equal(fileTypeLabel({ type: 'other' }, 'zh-CN'), '特殊文件')
  for (const type of ['fifo', 'other', 'socket', undefined]) {
    assert.match(externalEditorOpenBlockReason([{ ...file, type }]), /普通文件.*查看.*下载/)
  }
  const link = { ...file, type: 'symlink', linkTarget: '/etc/config', targetType: 'file' }
  assert.match(externalEditorOpenBlockReason([link]), /不跟随链接目标/)
  assert.deepEqual(externalEditorLinkSelection([link], '/'), { remotePath: '/config', linkTarget: '/etc/config' })
  for (const delta of [{ size: max + 1 }, { broken: true }, { targetType: 'other' }, { targetType: 'symlink' }]) {
    assert.equal(externalEditorLinkSelection([{ ...link, ...delta }], '/'), null)
  }
  assert.match(externalEditorOpenFailure('含 NUL', 'EDITOR_NOT_TEXT'), /含 NUL.*只读查看.*下载/)
})

test('09.4: the toolbar explains the editing limit and still offers viewing and download', async () => {
  const sessionId = 'limit-toolbar'
  const entries = [file, { ...file, name: 'large', size: max + 1 }]
  const api = async () => ({ ok: true, path: '/etc', entries })
  const controller = getFileBrowserController(api, sessionId)
  await controller.navigate('/etc')
  const select = entry => {
    controller.clickEntry(entry)
    return renderToStaticMarkup(h(FilesTool, { h, R: React, sessionId, api }))
  }
  assert.match(select(file), /xd-files-edit[^>]*2 MiB[^>]*NUL[^>]*UTF-8[^>]*宿主会重新核验/)
  const large = select(entries[1])
  assert.match(large, /xd-files-edit[^>]*2 MiB[^>]*只读查看或下载[^>]*disabled/)
  assert.match(large, /xd-files-view/)
  assert.match(large, /xd-files-download/)
})

test('09.4: format-only review does not imply a remote edit; final confirmation repeats exact changes', () => {
  assert.equal(externalEditorStateLabel(session), '格式变化待确认')
  assert.doesNotMatch(externalEditorMessage(session), /远端内容在打开后已变化/)
  assert.match(externalEditorActionNotice('retry', session), /本地文本格式/)
  for (const action of [undefined, 'overwrite']) {
    const html = review({}, action, 'prod')
    assert.match(html, /文本格式：上次同步基线 → 本地已保存/)
    assert.match(html, /UTF-8 BOM：有 → 无/)
    assert.match(html, /换行符：混合（LF 2、CRLF 3、CR 1） → LF/)
    assert.match(html, /文件末尾换行：有 → 无/)
    assert.match(html, /仅确认本次保存.*原始字节/)
    assert.doesNotMatch(html, /远端也已变化|one-review-only/)
    if (action) {
      assert.match(html, /确认按本地格式覆盖远端文件/)
      assert.ok(html.includes('远端目标：/etc/config'))
      assert.match(html, /xd-production-check/)
      assert.match(html, /xd-editor-confirm-ok"[^>]*disabled/)
    } else assert.doesNotMatch(html, /xd-production-check/)
  }
})

test('09.4: mixed order changes remain visible even when counts match; no newline is distinct from LF', () => {
  const reordered = review({ formatChange: { before, after: { ...before }, changes: ['eol'] } })
  assert.match(reordered, /换行顺序已变化/)
  assert.doesNotMatch(reordered, /data-format-change="(bom|trailing)"/)
  const none = { ...after, lf: 0, eol: 'none' }
  assert.match(review({ formatChange: { before: none, after: { ...after, trailing: true }, changes: ['trailing'] } }), /无换行 → LF/)
})

test('09.4: combined conflict keeps remote warning, reference and production gates in English', t => {
  const original = getLanguage(); t.after(() => setLanguage(original)); setLanguage('en')
  const combined = { code: 'EDITOR_REMOTE_CHANGED', remoteSha256: 'newer', formatReference: 'remote' }
  const html = review(combined)
  assert.match(html, /Remote conflict.*Format change pending approval/)
  assert.match(html, /current remote → local save/)
  assert.match(html, /Mixed \(LF 2, CRLF 3, CR 1\) → LF/)
  assert.match(html, /Final newline: Present → Absent/)
  const confirm = review(combined, 'overwrite', 'prod')
  assert.match(confirm, /remote file also changed.*without merging/)
  assert.match(confirm, /this save only.*exact local bytes/)
  assert.match(confirm, /xd-production-check/)
  assert.doesNotMatch(html + confirm, /[\u4e00-\u9fff]/)
  assert.match(externalEditorOpenBlockReason([{ ...file, size: max + 1 }]), /2 MiB.*read-only.*download/)
  assert.match(externalEditorOpenFailure('Invalid UTF-8', 'EDITOR_NOT_UTF8'), /read-only.*download/)
})

test('09.4: format metadata never grants upload rights without the reviewed token and host permission', () => {
  assert.deepEqual(externalEditorSessionActions({ ...session, canFallback: true, local: { sha256: 'saved' } }).map(a => a.action), ['review', 'end'])
  for (const delta of [{ token: undefined }, { localSha: null }, { canOverwrite: false }]) {
    const actions = externalEditorConflictActions({ ...session, conflict: { ...session.conflict, ...delta } })
    assert.ok(!actions.some(a => a.action === 'overwrite' && !a.disabled))
    assert.match(review(delta, 'overwrite'), /xd-editor-confirm-ok"[^>]*disabled/)
  }
  assert.match(review({ canOverwrite: false }), /当前版本不允许覆盖远端/)
  assert.doesNotMatch(review({}, 'overwrite'), /xd-editor-confirm-ok"[^>]*disabled/)
})

test('09.4: overwrite uses only the reviewed session and cannot replay approval on the next save', async () => {
  const calls = [], states = []
  let index = 0
  const R = { useEffect() {}, useRef: current => ({ current }), useState(initial) {
    const i = index++
    if (!(i in states)) states[i] = initial
    return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
  } }
  const api = async (path, { body }) => {
    calls.push({ path, body })
    return { session: body.action === 'review' ? session : { id: session.id, state: 'uploaded' } }
  }
  const render = () => { index = 0; return useExternalEditorSessions({ h, R, api, sessionId: 's' }) }
  await render().run(session, 'overwrite')
  assert.equal(calls.length, 0)
  await render().run(session, 'review')
  await render().run({ ...session }, 'overwrite')
  assert.equal(calls.length, 1)
  render().acceptConfirm('overwrite')
  await Promise.resolve()
  assert.equal(render().busy, '')
  assert.equal(render().confirm, null)
  assert.deepEqual(calls[1], { path: '/editor/action', body: { id: session.id, action: 'overwrite', confirm: true, conflictToken: session.conflict.token } })
  await render().run(session, 'overwrite')
  assert.equal(calls.length, 2)
})
