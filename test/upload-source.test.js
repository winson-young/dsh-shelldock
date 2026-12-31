/** Pure collector contracts for complete file/folder upload entry points. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { collectSelectedFiles, collectDirectoryHandle, collectEntryTree, collectDataTransfer, collectClipboardItems } from '../src/client/upload-source.js'

const bytes = text => Buffer.byteLength(text, 'utf8')
const local = (name, text) => new File([text], name, { type: 'text/plain' })
const dir = (name, children, failAfter = Infinity) => ({
  kind: 'directory', name, async *values() { let index = 0; for (const child of children) { if (index >= failAfter) throw new Error('permission denied'); index += 1; yield child } if (index >= failAfter) throw new Error('permission denied') },
})
const leaf = (name, text) => ({ kind: 'file', name, async getFile() { return local(name, text) } })
const entryFile = (name, text, fail = false) => ({ name, isDirectory: false, isFile: true, file(ok, error) { fail ? error(new Error('unreadable file')) : ok(local(name, text)) } })
const entryDir = (name, batches, opts = {}) => ({ name, isDirectory: true, isFile: false, createReader() { let index = 0; return { readEntries(cb) { opts.reads?.push(name); const batch = batches[index++] || []; queueMicrotask(() => cb(batch)) } } } })

test('04.5 selected files preserve relative paths, UTF-8 byte totals and reject duplicate paths', async () => {
  const one = local('中文 文件.txt', '你好 ShellDock'); Object.defineProperty(one, 'webkitRelativePath', { value: 'docs/中文 文件.txt' })
  const two = local('空.txt', 'abc'); Object.defineProperty(two, 'webkitRelativePath', { value: 'docs/子目录/空.txt' })
  const source = await collectSelectedFiles([one, two]); assert.equal(source.fileCount, 2); assert.equal(source.directoryCount, 2); assert.equal(source.totalBytes, bytes('你好 ShellDock') + 3); assert.deepEqual(source.roots, ['docs']);
  assert.deepEqual(source.manifest.map(item => [item.path, item.kind]), [['docs', 'directory'], ['docs/中文 文件.txt', 'file'], ['docs/子目录', 'directory'], ['docs/子目录/空.txt', 'file']]); assert.equal(Object.isFrozen(source), true); assert.equal(Object.isFrozen(source.manifest), true)
  await assert.rejects(collectSelectedFiles([one, one]), error => error.code === 'SOURCE_DUPLICATE_PATH' && /未发送任何内容/.test(error.message)); assert.equal(await collectSelectedFiles([]), null); await assert.rejects(collectSelectedFiles([{ name: 'broken', size: NaN }]), error => error.code === 'SOURCE_INVALID_FILE')
})

test('04.5 directory handle recursion includes explicit empty/multi-level directories and defers byte streaming until commit', async () => {
  let metadataReads = 0; const handleFile = { kind: 'file', name: '数据 & 笔记.txt', async getFile() { metadataReads += 1; return local(this.name, '甲=1\n乙=2') } }
  const root = dir('docs', [leaf.call(null, 'root.txt', 'R'), dir('empty', []), dir('nested', [dir('empty-deep', []), handleFile])])
  const source = await collectDirectoryHandle(root); assert.equal(source.fileCount, 2); assert.equal(metadataReads, 1, 'only File metadata handles are opened; the selected bytes are not streamed into staging here'); assert.equal(source.totalBytes, bytes('甲=1\n乙=2') + 1); assert.deepEqual([...source.directories].sort(), ['docs', 'docs/empty', 'docs/nested', 'docs/nested/empty-deep']); assert.deepEqual(source.files.map(file => file.path), ['docs/root.txt', 'docs/nested/数据 & 笔记.txt']); assert.equal(source.roots[0], 'docs')
  assert.equal(source.manifest.filter(item => item.kind === 'file').length, 2); assert.equal(source.manifest.find(item => item.path === 'docs/nested/empty-deep').kind, 'directory')
  await assert.rejects(collectDirectoryHandle(dir('broken', [dir('partial', []), dir('denied', [])], 1)), error => error.code === 'SOURCE_READ_FAILED' && /无法完整读取所选文件夹/.test(error.message) && /未发送任何内容/.test(error.message))
})

test('04.5 entry tree drains every readEntries batch and reports unreadable children as a whole-selection error', async () => {
  const reads = []; const children = [entryDir('empty-a', [[]]), entryDir('empty-b', [[]]), entryFile('中文.txt', '内容'), entryDir('more', [[entryDir('deep', [[]])]])]; const batches = [children.slice(0, 2), children.slice(2, 3), children.slice(3), []]
  const source = await collectEntryTree([entryDir('相册', batches, { reads })]); assert.deepEqual(reads, ['相册', '相册', '相册', '相册']); assert.equal(source.fileCount, 1); assert.equal(source.directoryCount, 5); assert.ok(source.files[0].path === '相册/中文.txt'); assert.ok(source.manifest.some(item => item.path === '相册/more/deep' && item.kind === 'directory'))
  await assert.rejects(collectEntryTree([entryDir('fail', [[entryFile('bad.txt', '', true)]])]), error => error.code === 'SOURCE_READ_FAILED' && /无法读取所选文件/.test(error.message)); await assert.rejects(collectEntryTree([{ name: 'special', isDirectory: false, isFile: false }]), error => error.code === 'SOURCE_UNSUPPORTED_ENTRY')
})

test('04.5 drop snapshots DataTransfer entries synchronously before Chromium can clear the event payload', async () => {
  const dt = { items: [{ kind: 'file', webkitGetAsEntry() { queueMicrotask(() => { dt.items = []; dt.files = [] }); return entryDir('拖入目录', [[entryDir('空目录', [[]]), entryFile('文件.txt', 'DROP')]]) } }], files: [] }
  const source = await collectDataTransfer(dt); assert.equal(source.source, 'drop-or-paste'); assert.equal(source.fileCount, 1); assert.deepEqual([...source.directories].sort(), ['拖入目录', '拖入目录/空目录']); assert.equal(source.files[0].file.size, 4); assert.equal(await collectDataTransfer({ items: [], files: [] }), null); assert.equal(await collectDataTransfer(null), null)
})

test('mixed drops snapshot entries and plain files together, including relative paths and all roots', async () => {
  const plain = local('notes.txt', 'plain')
  Object.defineProperty(plain, 'webkitRelativePath', { value: 'docs/notes.txt' })
  const dt = { items: [
    { kind: 'file', webkitGetAsEntry: () => entryDir('empty', [[]]) },
    { kind: 'string' },
    { kind: 'file', getAsFile: () => plain },
    { kind: 'file', webkitGetAsEntry: () => entryFile('other.txt', 'other') },
  ], files: [] }
  const pending = collectDataTransfer(dt)
  dt.items[2].getAsFile = () => null; dt.items.length = 0
  const source = await pending
  assert.deepEqual(source.roots, ['empty', 'docs', 'other.txt'])
  assert.deepEqual(source.files.map(item => item.path), ['docs/notes.txt', 'other.txt'])
  assert.equal(source.files[0].file, plain)
  assert.equal(source.totalBytes, 10)
})

test('FileList fallback snapshots missing items with or without a directory placeholder', async () => {
  const placeholder = local('empty', ''), first = local('first.txt', 'abc'), last = local('last.txt', '')
  for (const files of [[first, placeholder, last], [first, last]]) {
    const dt = { items: [
      { kind: 'file', getAsFile: () => first },
      { kind: 'file', webkitGetAsEntry: () => entryDir('empty', [[]]) },
      { kind: 'string' },
      { kind: 'file', webkitGetAsEntry() { throw new Error('unavailable') }, getAsFile: () => null },
    ], files }
    const pending = collectDataTransfer(dt)
    dt.files.length = 0; dt.items.length = 0
    const source = await pending
    assert.deepEqual(source.roots, ['first.txt', 'empty', 'last.txt'])
    assert.equal(source.fileCount, 2)
    assert.equal(source.files[0].file, first)
    assert.equal(source.files[1].file, last)
    assert.deepEqual(source.directories, ['empty'])
  }
})

test('unreadable or ambiguous drop items reject the whole selection instead of staging a subset', async () => {
  const folder = { kind: 'file', webkitGetAsEntry: () => entryDir('empty', [[]]) }
  const file = local('readable.txt', 'ok'), readable = { kind: 'file', getAsFile: () => file }
  const missing = { kind: 'file', getAsFile() { throw new Error('denied') } }
  for (const dt of [
    { items: [missing], files: [] },
    { items: [readable], files: [file, local('extra.txt', '?')] },
    { items: [readable, missing], files: [file] },
    { items: [folder, missing], files: [local('empty', '')] },
    { items: [folder, readable, missing], files: [local('other.txt', '?'), file] },
  ]) {
    await assert.rejects(collectDataTransfer(dt), error => error.code === 'SOURCE_READ_FAILED' && /未发送任何内容/.test(error.message))
  }
  assert.equal((await collectDataTransfer({ files: [file] })).files[0].file, file)
})

test('04.5 clipboard images become bounded File objects, text-only clipboard is not an upload, and denied reads stay explicit', async () => {
  const source = await collectClipboardItems([{ types: ['text/plain'], async getType() { throw new Error('text should not be read') } }, { types: ['text/uri-list'] }, { types: ['image/png'], async getType() { return new Blob([Buffer.from([1, 2, 3, 4])], { type: 'image/png' }) } }]);
  assert.equal(source.fileCount, 1); assert.equal(source.files[0].file.name, '剪贴板文件-1.png'); assert.equal(source.totalBytes, 4); assert.equal(source.files[0].file.stream() instanceof ReadableStream, true)
  await assert.rejects(collectClipboardItems([{ types: ['text/plain'] }]), error => error.code === 'CLIPBOARD_NO_FILES'); await assert.rejects(collectClipboardItems([{ types: ['image/png'], async getType() { throw new Error('NotAllowedError') } }]), error => error.code === 'CLIPBOARD_READ_FAILED' && /浏览器无法读取/.test(error.message))
})
