import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { localOpenCommand, createLocalOpener } from '../src/host/local-open.js'

test('04.6 local open command uses OS-native open/reveal arguments without a shell', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-local-open-')); t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })); const folder = path.join(base, '报告 目录'); fs.mkdirSync(folder); const file = path.join(folder, '下载 结果.txt'); fs.writeFileSync(file, 'ok'); const resolvedFile = fs.realpathSync(file); const resolvedFolder = fs.realpathSync(folder)
  assert.deepEqual(localOpenCommand(file, 'open', 'win32'), { command: 'explorer.exe', args: [resolvedFile] })
  assert.deepEqual(localOpenCommand(file, 'reveal', 'win32'), { command: 'explorer.exe', args: ['/select,' + resolvedFile] })
  assert.deepEqual(localOpenCommand(folder, 'open', 'win32'), { command: 'explorer.exe', args: [resolvedFolder] })
  assert.deepEqual(localOpenCommand(file, 'open', 'darwin'), { command: 'open', args: [resolvedFile] })
  assert.deepEqual(localOpenCommand(file, 'reveal', 'darwin'), { command: 'open', args: ['-R', resolvedFile] })
  assert.deepEqual(localOpenCommand(file, 'open', 'linux'), { command: 'xdg-open', args: [resolvedFile] })
  assert.deepEqual(localOpenCommand(file, 'reveal', 'linux'), { command: 'xdg-open', args: [resolvedFolder] })
  assert.deepEqual(localOpenCommand(folder, 'reveal', 'linux'), { command: 'xdg-open', args: [resolvedFolder] })
  assert.throws(() => localOpenCommand(file, 'execute', 'win32'), error => error instanceof TypeError && /open or reveal/.test(error.message))
})

test('04.6 local opener spawns detached hidden processes, unrefs them after spawn, and reports clear launch failures', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-local-spawn-')); t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })); const file = path.join(base, 'item with space.txt'); fs.writeFileSync(file, 'ok'); const resolved = fs.realpathSync(file)
  const spawned = []; let unreferenced = false
  const spawnImpl = (command, args, options) => { const child = new EventEmitter(); child.unref = () => { unreferenced = true }; spawned.push([command, args, options]); queueMicrotask(() => child.emit('spawn')); return child }
  const open = createLocalOpener({ platform: 'win32', spawnImpl }); const launched = await open(file, 'reveal'); assert.deepEqual(launched, { action: 'reveal', target: file, launched: true }); assert.equal(unreferenced, true); assert.deepEqual(spawned, [['explorer.exe', ['/select,' + resolved], { detached: true, stdio: 'ignore', windowsHide: true }]])
  const emittedError = createLocalOpener({ platform: 'linux', spawnImpl: () => { const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('error', new Error('no display available'))); return child } }); await assert.rejects(emittedError(file, 'open'), error => error.code === 'LOCAL_OPEN_FAILED' && error.status === 502 && /无法启动打开或定位操作.*no display available/.test(error.message))
  const thrown = createLocalOpener({ platform: 'darwin', spawnImpl: () => { throw new Error('spawn EACCES') } }); await assert.rejects(thrown(file, 'open'), error => error.code === 'LOCAL_OPEN_FAILED' && error.status === 502 && /spawn EACCES/.test(error.message))
  const invalidHandle = createLocalOpener({ platform: 'win32', spawnImpl: () => null }); await assert.rejects(invalidHandle(file, 'open'), error => error.code === 'LOCAL_OPEN_FAILED' && error.status === 502 && /process handle/.test(error.message))
})
