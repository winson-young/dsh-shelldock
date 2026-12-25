import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  EXTERNAL_EDITOR_PROBE_VERSION, buildEditorInvocation, createEditableCopy, fileFingerprint,
  launchExternalEditor, removeEditableDirectory, waitForStableSave,
} from '../src/host/external-editor-probe.js'

const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const tempRoot = async t => { const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shelldock-editor-test-')); t.after(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })); return dir }
const editorHelperSource = [
  "const fs = require('node:fs')",
  "const file = process.argv[2]",
  "fs.appendFileSync(file, '\\n配置编辑器保存：探针第二行。\\n', 'utf8')",
].join('\n')

test('04.0 probe: configured editor argv expands {file} without a shell; default is Notepad on Windows', () => {
  const target = path.resolve('临时 副本.txt')
  assert.deepEqual(buildEditorInvocation({ filePath: target, platform: 'win32', env: {} }), { command: 'notepad.exe', args: [target] })
  assert.deepEqual(buildEditorInvocation({ filePath: target, editor: 'C:/Program Files/Editor/editor.exe', args: ['--reuse', '{file}', '--wait'], platform: 'win32', env: {} }), { command: 'C:/Program Files/Editor/editor.exe', args: ['--reuse', target, '--wait'] })
  assert.deepEqual(buildEditorInvocation({ filePath: target, editor: 'editor-custom', args: ['--wait'], platform: 'win32', env: {} }).args, ['--wait', target], 'without a placeholder the absolute copy path is appended')
  assert.equal(buildEditorInvocation({ filePath: target, platform: 'win32', env: { SHELLDOCK_EXTERNAL_EDITOR: 'configured.exe' } }).command, 'configured.exe')
  assert.throws(() => buildEditorInvocation({ filePath: 'relative.txt', platform: 'win32', env: {} }), error => error.code === 'EDITOR_INVALID_TARGET')
})

test('04.0 probe: editable copy has source bytes, is isolated under temp and rejects unsafe names', async t => {
  const root = await tempRoot(t)
  const source = path.join(root, 'downloaded.txt')
  const value = Buffer.from('原始内容\nsecond line\n')
  await fsp.writeFile(source, value)
  const editable = await createEditableCopy({ sourcePath: source, filename: '发布说明 04.0.txt', parentDir: root })
  assert.equal(path.dirname(editable.path).startsWith(root + path.sep), true)
  assert.ok(fs.readFileSync(editable.path).equals(value))
  assert.equal(editable.sha256, sha256(value))
  await fsp.appendFile(editable.path, 'edited')
  assert.ok(fs.readFileSync(source).equals(value), 'editing the copy never mutates the downloaded source')
  await assert.rejects(createEditableCopy({ bytes: Buffer.from('x'), filename: '../escape.txt', parentDir: root }), error => error.code === 'EDITOR_INVALID_FILENAME')
  await assert.rejects(createEditableCopy({ bytes: Buffer.from('x'), filename: '..\\escape.txt', parentDir: root }), error => error.code === 'EDITOR_INVALID_FILENAME')
  await assert.rejects(createEditableCopy({ bytes: Buffer.from('x'), filename: 'a'.repeat(252) + '.txt', parentDir: root }), error => error.code === 'EDITOR_INVALID_FILENAME')
  await assert.rejects(createEditableCopy({ bytes: Buffer.from('x'), filename: 'trailing. ', parentDir: root }), error => error.code === 'EDITOR_INVALID_FILENAME')
})

test('04.0 probe: stable save ignores a shorter transient write and mtime-only touch/cancel never report saved', async t => {
  const root = await tempRoot(t)
  const editable = await createEditableCopy({ bytes: Buffer.from('version one'), filename: 'note.txt', parentDir: root })
  const baseline = await fileFingerprint(editable.path)
  let finalWrittenAt = 0; const finalText = 'version two: 完整保存后内容'
  const writer = (async () => {
    await delay(25); await fsp.writeFile(editable.path, 'version two: partial')
    await delay(18); await fsp.writeFile(editable.path, finalText, 'utf8')
    finalWrittenAt = Date.now()
  })()
  const saved = await waitForStableSave({ filePath: editable.path, baseline, timeoutMs: 1600, pollMs: 8, settleMs: 65 })
  await writer
  assert.equal(saved.status, 'saved')
  assert.equal(saved.fingerprint.sha256, sha256(Buffer.from(finalText)))
  assert.equal(saved.fingerprint.size, Buffer.byteLength(finalText))
  assert.ok(saved.settledAt >= finalWrittenAt + 60, 'does not publish the partial write')
  assert.ok(saved.observations >= saved.changedObservations && saved.changedObservations >= 2)
  const untouched = await createEditableCopy({ bytes: Buffer.from('same bytes'), filename: 'touch.txt', parentDir: root })
  const touchBaseline = await fileFingerprint(untouched.path)
  const future = new Date(Date.now() + 10000); await fsp.utimes(untouched.path, future, future)
  const timedOut = await waitForStableSave({ filePath: untouched.path, baseline: touchBaseline, timeoutMs: 75, pollMs: 8, settleMs: 15 })
  assert.equal(timedOut.status, 'timed-out', 'metadata changes alone are not a saved-content signal')
  const controller = new AbortController(); controller.abort()
  const cancelled = await waitForStableSave({ filePath: untouched.path, baseline: touchBaseline, timeoutMs: 500, signal: controller.signal })
  assert.equal(cancelled.status, 'cancelled')
})

test('04.0 probe: configured helper is spawned detached and its save is observed, then temp copy is removable', async t => {
  const root = await tempRoot(t)
  const helper = path.join(root, 'configured-editor.cjs'); await fsp.writeFile(helper, editorHelperSource)
  const editable = await createEditableCopy({ bytes: Buffer.from('before configured editor\n'), filename: '配置 测试.txt', parentDir: root })
  const baseline = await fileFingerprint(editable.path)
  const invocation = buildEditorInvocation({ editor: process.execPath, args: [helper, '{file}'], filePath: editable.path, env: {} })
  const launched = await launchExternalEditor(invocation, { env: process.env })
  assert.ok(Number.isInteger(launched.pid) && launched.pid > 0)
  const saved = await waitForStableSave({ filePath: editable.path, baseline, timeoutMs: 4000, pollMs: 15, settleMs: 80 })
  assert.equal(saved.status, 'saved')
  assert.match(fs.readFileSync(editable.path, 'utf8'), /配置编辑器保存：探针第二行。/u)
  assert.equal(saved.fingerprint.sha256, sha256(fs.readFileSync(editable.path)))
  assert.equal((await removeEditableDirectory(root)).removed, true)
  await assert.rejects(launchExternalEditor({ command: path.join(root, 'missing-editor.exe'), args: [] }, { env: process.env }), error => error.code === 'EDITOR_LAUNCH_FAILED')
})

test('04.0 probe CLI runs configured program end-to-end through loopback SSH/SFTP and the streaming kernel', async t => {
  const root = await tempRoot(t)
  const helper = path.join(root, 'configured-editor.cjs'); await fsp.writeFile(helper, editorHelperSource)
  const reportPath = path.join(root, 'report.json')
  const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(project, 'scripts/probe-stage04-editor.mjs'), '--editor', process.execPath, '--editor-arg', helper, '--editor-arg', '{file}', '--timeout', '8000', '--poll', '20', '--settle', '70', '--report', reportPath], { cwd: project, timeout: 20000, windowsHide: true })
  assert.ok(stdout.includes('STAGE040_EVENT {"event":"writeback-verified"'), 'stderr=' + stderr)
  assert.ok(stdout.includes('STAGE040_RESULT {"ok":true'), 'stderr=' + stderr)
  const report = JSON.parse(await fsp.readFile(reportPath, 'utf8'))
  assert.equal(report.probe, EXTERNAL_EDITOR_PROBE_VERSION)
  assert.equal(report.ok, true)
  assert.equal(report.scope.loopbackSftpOnly, true)
  assert.equal(report.scope.wiredIntoLiveDshOrUi, false)
  assert.equal(report.scope.originalEditAcClaimed, false)
  assert.equal(report.editor.kind, 'configured-program')
  assert.equal(report.editor.placeholderExpanded, true)
  assert.equal(report.steps.streamDownload.state, 'done')
  assert.equal(report.steps.saveDetection.status, 'saved')
  assert.notEqual(report.steps.saveDetection.savedSha256, report.remote.baseline.sha256)
  assert.equal(report.steps.writeback.status, 'done-verified')
  assert.equal(report.steps.writeback.policy, 'overwrite-after-unchanged-check')
  assert.equal(report.steps.writeback.atomicCompareAndSwap, false)
  assert.equal(report.steps.writeback.matchesSavedCopy, true)
  assert.equal(report.steps.writeback.remoteSha256, report.steps.saveDetection.savedSha256)
  assert.equal(report.steps.remoteReadback.changedFromBaseline, true)
  assert.equal(report.steps.remoteReadback.matchesSavedCopy, true)
  assert.ok(report.steps.writeback.serverReportedWrites >= 1)
  assert.equal(report.cleanup.probeRootRemoved, true)
  assert.equal(fs.existsSync(root), true, 'caller-provided report directory is preserved')
})
