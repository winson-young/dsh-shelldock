/**
 * Resolve every upload entry point into one immutable description for staging.
 * Files are never read here: only names, directory structure and declared sizes are collected.
 * Directory traversal follows all readEntries pages (Chromium stops at 100 children per call).
 */
import { t } from './i18n.js'

const MIME_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'application/pdf': 'pdf' }
const errorText = error => String((error && error.message) || error || t("未知错误"))

export function createUploadSource() {
  return { manifest: [], files: [], roots: [], directories: [], seen: new Set(), totalBytes: 0 }
}

export function sourcePath(parent, name) { return parent ? parent + '/' + name : String(name || '') }

export function ensureSourceDirectory(ctx, value) {
  const path = String(value || '')
  if (!path || ctx.seen.has(path)) return
  const parts = path.split('/')
  let current = ''
  for (const part of parts) {
    current = sourcePath(current, part)
    if (ctx.seen.has(current)) continue
    ctx.seen.add(current)
    ctx.directories.push(current)
    ctx.manifest.push({ path: current, kind: 'directory' })
  }
}

export function addSourceFile(ctx, path, file) {
  if (!path || ctx.seen.has(path)) { const error = new Error(t("所选内容包含重复的上传路径「{0}」；未发送任何内容。", path)); error.code = 'SOURCE_DUPLICATE_PATH'; throw error }
  if (!file || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0 || typeof file.stream !== 'function') { const error = new Error(t("无法读取「{0}」的文件信息；未发送任何内容。", path)); error.code = 'SOURCE_INVALID_FILE'; throw error }
  const slash = path.lastIndexOf('/')
  if (slash > 0) ensureSourceDirectory(ctx, path.slice(0, slash))
  ctx.seen.add(path)
  ctx.files.push({ path, file, size: file.size, lastModified: file.lastModified || 0 })
  ctx.manifest.push({ path, kind: 'file', size: file.size })
  ctx.totalBytes += file.size
}

export function finishUploadSource(ctx, source) {
  ctx.manifest.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const manifest = Object.freeze(ctx.manifest.map(item => Object.freeze({ ...item })))
  const files = Object.freeze(ctx.files.map(item => Object.freeze({ ...item })))
  const roots = Object.freeze([...ctx.roots]), directories = Object.freeze([...ctx.directories])
  return Object.freeze({ manifest, files, roots, directories, fileCount: files.length, directoryCount: directories.length, totalBytes: ctx.totalBytes, source })
}

function addSelectedFile(ctx, file) {
  const path = String(file.webkitRelativePath || file.name || '')
  const root = path.split('/')[0]
  if (!ctx.roots.includes(root)) ctx.roots.push(root)
  addSourceFile(ctx, path, file)
}

export async function collectSelectedFiles(fileList) {
  const ctx = createUploadSource()
  for (const file of Array.from(fileList || [])) addSelectedFile(ctx, file)
  return ctx.manifest.length ? finishUploadSource(ctx, 'selection') : null
}

export async function collectDirectoryHandle(handle) {
  const ctx = createUploadSource()
  async function walk(current, parent) {
    const path = sourcePath(parent, current.name)
    if (!parent && !ctx.roots.includes(path)) ctx.roots.push(path)
    if (current.kind === 'directory') {
      ensureSourceDirectory(ctx, path)
      try {
        for await (const child of current.values()) await walk(child, path)
      } catch (cause) {
        const error = new Error(t("无法完整读取所选文件夹「{0}」：{1}；未发送任何内容。", path, errorText(cause))); error.code = 'SOURCE_READ_FAILED'; error.cause = cause; throw error
      }
    } else if (current.kind === 'file') {
      try { addSourceFile(ctx, path, await current.getFile()) }
      catch (cause) { if (cause.code === 'SOURCE_DUPLICATE_PATH' || cause.code === 'SOURCE_INVALID_FILE') throw cause; const error = new Error(t("无法读取所选文件「{0}」：{1}；未发送任何内容。", path, errorText(cause))); error.code = 'SOURCE_READ_FAILED'; error.cause = cause; throw error }
    }
  }
  if (!handle || handle.kind !== 'directory') { const error = new Error(t("所选文件夹入口无效；未发送任何内容。")); error.code = 'SOURCE_INVALID_DIRECTORY'; throw error }
  await walk(handle, '')
  return finishUploadSource(ctx, 'directory-handle')
}

function readDirectoryBatch(reader) {
  return new Promise((resolve, reject) => { try { reader.readEntries(resolve, reject) } catch (error) { reject(error) } })
}
function readFileEntry(entry) { return new Promise((resolve, reject) => { try { entry.file(resolve, reject) } catch (error) { reject(error) } }) }

async function collectEntriesInto(ctx, roots) {
  async function walk(entry, parent) {
    const name = String(entry && entry.name || '')
    const path = sourcePath(parent, name)
    if (!parent && name && !ctx.roots.includes(name)) ctx.roots.push(name)
    if (entry.isDirectory) {
      ensureSourceDirectory(ctx, path)
      try {
        const reader = entry.createReader()
        while (true) {
          const batch = await readDirectoryBatch(reader)
          const children = Array.from(batch || [])
          if (!children.length) break
          for (const child of children) await walk(child, path)
        }
      } catch (cause) {
        const error = new Error(t("无法完整读取所选文件夹「{0}」：{1}；未发送任何内容。", path, errorText(cause))); error.code = 'SOURCE_READ_FAILED'; error.cause = cause; throw error
      }
    } else if (entry.isFile) {
      try { addSourceFile(ctx, path, await readFileEntry(entry)) }
      catch (cause) { if (cause.code === 'SOURCE_DUPLICATE_PATH' || cause.code === 'SOURCE_INVALID_FILE') throw cause; const error = new Error(t("无法读取所选文件「{0}」：{1}；未发送任何内容。", path, errorText(cause))); error.code = 'SOURCE_READ_FAILED'; error.cause = cause; throw error }
    } else {
      const error = new Error(t("所选内容中的「{0}」既不是文件也不是文件夹；未发送任何内容。", path)); error.code = 'SOURCE_UNSUPPORTED_ENTRY'; throw error
    }
  }
  for (const root of roots || []) await walk(root, '')
}

export async function collectEntryTree(roots) {
  const ctx = createUploadSource()
  await collectEntriesInto(ctx, roots)
  return finishUploadSource(ctx, 'entry-tree')
}

/** Snapshot entries/files synchronously: Chromium invalidates DataTransfer after the first await. */
export async function collectDataTransfer(dataTransfer) {
  if (!dataTransfer) return null
  const files = Array.from(dataTransfer.files || [])
  const parts = []
  for (const item of Array.from(dataTransfer.items || [])) {
    if (item.kind !== 'file') continue
    let entry = null, file = null
    try { entry = item.webkitGetAsEntry?.() } catch {}
    if (!entry) { try { file = item.getAsFile?.() } catch {} }
    parts.push({ entry, file })
  }
  if (!parts.length) return collectSelectedFiles(files)

  const missing = parts.findIndex(part => !part.entry && !part.file)
  if (missing !== -1 || files.length > parts.length) {
    // FileList follows file-item order, but may omit directory placeholders.
    // Never guess by size: an empty file is legitimate. Verify all known names.
    const directories = new Set(parts.filter(part => part.entry?.isDirectory).map(part => part.entry.name))
    const slots = files.length === parts.length ? parts : parts.filter(part => !part.entry?.isDirectory)
    if (slots.length !== files.length || slots.some(({ entry, file }, index) => {
      const known = entry || file
      return known ? known.name !== files[index].name : directories.has(files[index].name)
    })) {
      const label = missing === -1 ? files[parts.length].name : '#' + (missing + 1)
      const error = new Error(t("无法读取「{0}」的文件信息；未发送任何内容。", label))
      error.code = 'SOURCE_READ_FAILED'; throw error
    }
    slots.forEach((part, index) => { if (!part.entry && !part.file) part.file = files[index] })
  }

  const ctx = createUploadSource()
  for (const { entry, file } of parts) {
    if (entry) await collectEntriesInto(ctx, [entry])
    else addSelectedFile(ctx, file)
  }
  return finishUploadSource(ctx, parts.some(part => part.entry) ? 'drop-or-paste' : 'selection')
}

/** navigator.clipboard.read(): binary clipboard representations become fresh File objects. */
export async function collectClipboardItems(items) {
  const files = []
  let binary = 0
  for (const item of Array.from(items || [])) {
    const types = Array.from(item.types || [])
    const type = types.find(value => !value.startsWith('text/') && value !== 'text/uri-list')
    if (!type || typeof item.getType !== 'function') continue
    binary += 1
    let blob
    try { blob = await item.getType(type) }
    catch (cause) { const error = new Error(t("浏览器无法读取剪贴板中的文件内容：{0}", errorText(cause))); error.code = 'CLIPBOARD_READ_FAILED'; throw error }
    if (!blob || typeof blob.size !== 'number') continue
    if (blob instanceof File || blob.name) { files.push(blob); continue }
    const subtype = type.split('/')[1] || 'bin'
    const extension = MIME_EXTENSIONS[type] || subtype.replace(/[^a-z0-9.+-]/gi, '') || 'bin'
    files.push(new File([blob], '剪贴板文件-' + binary + '.' + extension, { type }))
  }
  if (!files.length) { const error = new Error(t("浏览器没有提供可上传的文件。请先在文件资源管理器中复制文件，再回到此目录粘贴；纯文本不会作为文件上传。")); error.code = 'CLIPBOARD_NO_FILES'; throw error }
  return collectSelectedFiles(files)
}
