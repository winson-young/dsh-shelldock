import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listLocalPrograms, isLocalProgram, programLocations } from '../src/host/local-files.js'
import { visitDirectory, programEntries, programDrives, programTarget } from '../src/client/program-picker.js'
import { externalEditorLaunchReason } from '../src/host/external-editor.js'

test('Windows editor browsing switches drives with a partial or pre-discovery host', () => {
  const c = 'C:\\'; const d = 'D:\\'
  const legacy = programDrives('c:\\Users', { unavailable: true, drives: [] })
  assert.equal(legacy.active, c)
  assert.deepEqual(legacy.roots, [c])
  assert.equal(legacy.manual[0], d)
  assert.equal(new Set([...legacy.roots, ...legacy.manual]).size, 26)
  assert.equal(programTarget('d:', true), d)
  assert.equal(programTarget(' "D:" ', true), d)
  assert.equal(programTarget('D:', false), 'D:')
  assert.equal(programTarget(legacy.manual[0], true), d)
  const moved = programDrives(d, { drives: [c], partial: true })
  assert.deepEqual(programDrives(d, { unavailable: true, drives: [] }, [c, d]).roots, [c, d])
  assert.equal(moved.active, d)
  assert.deepEqual(moved.roots, [c, d])
  assert.ok(!moved.manual.includes(d))
  assert.deepEqual(programDrives(c, { drives: [c, d] }), { active: c, roots: [c, d], manual: [] })
  assert.ok(programDrives(c, { drives: [c] }).manual.includes(d))
})

test('program locations only include available drive roots and installed shortcut folders', async () => {
  const env = { ProgramFiles: 'C:\\Programs', 'ProgramFiles(x86)': 'C:\\Missing', LOCALAPPDATA: 'D:\\Local' }
  const found = new Set(['C:\\', 'D:\\', 'Z:\\', 'C:\\Programs', 'D:\\Local\\Programs'])
  const stat = async directory => {
    if (directory === 'E:\\') return new Promise(() => {}) // offline volume
    if (directory === 'F:\\') throw new Error('access denied')
    return { isDirectory: () => found.has(directory) }
  }
  const { drives, places, partial } = await programLocations({ platform: 'win32', env, stat, timeoutMs: 20 })
  assert.equal(partial, true)
  assert.deepEqual(drives, ['C:\\', 'D:\\', 'Z:\\'])
  assert.deepEqual(places.map(item => item.path), ['~', 'C:\\Programs', 'D:\\Local\\Programs'])
  const posix = await programLocations({ platform: 'linux', stat: async dir => ({ isDirectory: () => dir === '/' }) })
  assert.deepEqual(posix.drives, [])
  assert.deepEqual(posix.places.map(item => item.path), ['~', '/'])
})

test('program picker navigation keeps forward history until another directory is opened', () => {
  let history = { paths: [], index: -1 }
  for (const dir of ['C:\\Users', 'D:\\', 'D:\\Apps']) history = visitDirectory(history, dir)
  const back = visitDirectory(history, 'D:\\', 1)
  assert.deepEqual(visitDirectory(back, 'D:\\Apps', 2), history)
  assert.equal(visitDirectory(back, 'D:\\'), back)
  assert.deepEqual(visitDirectory(back, 'C:\\'), { paths: ['C:\\Users', 'D:\\', 'C:\\'], index: 2 })
})

test('program picker filters folder/program names and joins the selected host root correctly', () => {
  const entries = [{ name: 'Editor Folder', kind: 'directory' }, { name: 'Editor.EXE', kind: 'file' }]
  const listing = { platform: 'windows', directory: 'D:\\', entries }
  assert.deepEqual(programEntries(listing, ' editor ').map(x => x.path), ['D:\\Editor Folder', 'D:\\Editor.EXE'])
  assert.equal(programEntries({ ...listing, directory: '\\\\host\\share\\apps' }, 'EXE')[0].path, '\\\\host\\share\\apps\\Editor.EXE')
  assert.equal(programEntries({ platform: 'posix', directory: '/', entries }, 'folder')[0].path, '/Editor Folder')
  assert.deepEqual(programEntries(listing, 'missing'), [])
})

test('LINK-01 host program filter accepts Windows executables and POSIX executables only', () => {
  assert.equal(isLocalProgram('C:\\Apps\\Editor.EXE', { isFile: () => true, mode: 0o100644 }, 'win32'), true)
  assert.equal(isLocalProgram('/opt/editor.exe', { isFile: () => true, mode: 0o100644 }, 'win32'), true)
  assert.equal(isLocalProgram('C:\\Apps\\notes.txt', { isFile: () => true, mode: 0o100755 }, 'win32'), false)
  assert.equal(isLocalProgram('C:\\Apps\\folder.exe', { isFile: () => false, mode: 0o040755 }, 'win32'), false)
  assert.equal(isLocalProgram('/opt/editor', { isFile: () => true, mode: 0o100755 }, 'linux'), true)
  assert.equal(isLocalProgram('/opt/editor', { isFile: () => true, mode: 0o100644 }, 'linux'), false)
  assert.equal(isLocalProgram('/opt/folder', { isFile: () => false, mode: 0o040755 }, 'darwin'), false)
})

test('LINK-01 chooser lists host folders and .exe programs without reading their contents', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-programs-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'tools')); fs.mkdirSync(path.join(dir, 'docs.exe'))
  fs.writeFileSync(path.join(dir, 'Editor.EXE'), 'PRIVATE-BINARY-CONTENT', { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'PRIVATE-NOTES', { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'README'), 'PRIVATE-README', { mode: 0o644 })
  fs.writeFileSync(path.join(dir, 'tools', 'nested.exe'), 'PRIVATE-NESTED', { mode: 0o644 })
  const listing = listLocalPrograms(dir, { platform: 'win32' })
  assert.equal(listing.directory, fs.realpathSync(dir))
  assert.equal(listing.requestedKind, 'directory'); assert.equal(listing.selectedFile, null)
  assert.equal(listing.platform, 'windows'); assert.equal(listing.programFilter, '.exe')
  assert.deepEqual(listing.entries.map(entry => entry.name), ['docs.exe', 'tools', 'Editor.EXE'])
  assert.deepEqual(listing.entries.map(entry => entry.kind), ['directory', 'directory', 'file'])
  assert.equal(JSON.stringify(listing).includes('PRIVATE-'), false, 'chooser never reads or returns file contents')
  const limited = listLocalPrograms(dir, { platform: 'win32', maxEntries: 2 })
  assert.deepEqual(limited.entries.map(entry => entry.name), ['docs.exe', 'tools']); assert.equal(limited.truncated, true)
  const picked = listLocalPrograms(path.join(dir, 'Editor.EXE'), { platform: 'win32' })
  assert.equal(listLocalPrograms(`"${picked.selectedFile}"`, { platform: 'win32' }).selectedFile, picked.selectedFile)
  assert.equal(picked.requestedKind, 'file'); assert.equal(picked.selectedFile, fs.realpathSync(path.join(dir, 'Editor.EXE'))); assert.equal(picked.directory, listing.directory)
  assert.throws(() => listLocalPrograms(path.join(dir, 'notes.txt'), { platform: 'win32' }), { code: 'PROGRAM_NOT_SUPPORTED', status: 422 })
  const insideDirectory = listLocalPrograms(path.join(dir, 'docs.exe'), { platform: 'win32' })
  assert.equal(insideDirectory.requestedKind, 'directory'); assert.equal(insideDirectory.selectedFile, null)
  assert.throws(() => listLocalPrograms(path.join(dir, 'absent.exe'), { platform: 'win32' }), { code: 'DIRECTORY_NOT_FOUND', status: 404 })
})

test('LINK-01 chooser honours POSIX execute bits', { skip: process.platform === 'win32' ? 'Windows file modes do not carry POSIX execute bits; covered by the pure filter test above.' : false }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-programs-posix-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'runnable'), 'not executable on this FS mode alone', { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'plain.txt'), 'not a program', { mode: 0o644 })
  const listing = listLocalPrograms(dir, { platform: 'linux' })
  assert.equal(listing.platform, 'posix'); assert.equal(listing.programFilter, '可执行文件')
  assert.deepEqual(listing.entries.map(entry => entry.name), ['runnable'])
  assert.throws(() => listLocalPrograms(path.join(dir, 'plain.txt'), { platform: 'linux' }), { code: 'PROGRAM_NOT_SUPPORTED', status: 422 })
})

test('LINK-01 launch failures map to actionable messages without leaking the raw error', () => {
  const samples = [
    [Object.assign(new Error('spawn TOP-SECRET-TOKEN'), { code: 'ENOENT' }), /找不到该程序/],
    [Object.assign(new Error('spawn TOP-SECRET-TOKEN'), { code: 'EACCES' }), /权限/],
    [Object.assign(new Error('spawn TOP-SECRET-TOKEN'), { cause: { code: 'ENOTDIR' } }), /不是可执行程序/],
    [Object.assign(new Error('TOP-SECRET-TOKEN'), { code: 'EDITOR_LAUNCH_TIMEOUT' }), /超时/],
    [new Error('spawn TOP-SECRET-TOKEN'), /无法执行/],
  ]
  for (const [failure, expected] of samples) {
    const message = externalEditorLaunchReason(failure)
    assert.match(message, expected); assert.match(message, /浏览|恢复默认|重试/); assert.equal(message.includes('TOP-SECRET-TOKEN'), false)
  }
})
