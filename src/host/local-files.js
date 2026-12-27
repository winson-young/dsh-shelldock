/** Local file and program chooser listings. Names, modes and sizes only: contents are never read here or returned over HTTP. */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
export class LocalFileError extends Error { constructor(code, message, status = 422) { super(message); this.name = 'LocalFileError'; this.code = code; this.status = status } }
function expand(value) { return value === '~' ? os.homedir() : value.startsWith('~/') || value.startsWith('~\\') ? path.join(os.homedir(), value.slice(2)) : value }

/** True only for a regular executable candidate. Windows accepts the .exe suffix (case-insensitive); POSIX requires an execute bit. */
export function isLocalProgram(filePath, stats, platform = process.platform) {
  if (!stats?.isFile()) return false
  if (platform === 'win32') return path.win32.extname(String(filePath)).toLowerCase() === '.exe'
  return (Number(stats.mode) & 0o111) !== 0
}

function listDirectory(rawDirectory, { maxEntries, platform, programsOnly }) {
  if (rawDirectory !== null && rawDirectory !== undefined && typeof rawDirectory !== 'string') throw new LocalFileError('INVALID_DIRECTORY', '目录必须是文本路径')
  const directory = path.resolve(expand(String(rawDirectory || os.homedir())))
  let real; let requestedKind = 'directory'; let selectedFile = null
  try {
    const found = fs.realpathSync(directory); const stats = fs.statSync(found)
    if (!stats.isDirectory() && !stats.isFile()) throw Object.assign(new Error('not regular entry'), { code: 'ENOTDIR' })
    if (stats.isFile() && programsOnly) {
      if (!isLocalProgram(found, stats, platform)) throw new LocalFileError('PROGRAM_NOT_SUPPORTED', platform === 'win32' ? '这里只能选择可执行程序（Windows 为 .exe 文件）；请重新选择。' : '这里只能选择具有可执行权限的普通文件；请重新选择。')
    }
    requestedKind = stats.isFile() ? 'file' : 'directory'; selectedFile = stats.isFile() ? found : null; real = stats.isFile() ? path.dirname(found) : found
  } catch (error) {
    if (error instanceof LocalFileError) throw error
    throw new LocalFileError(error?.code === 'EACCES' || error?.code === 'EPERM' ? 'DIRECTORY_DENIED' : 'DIRECTORY_NOT_FOUND', '无法读取该目录；请检查路径与访问权限', error?.code === 'EACCES' || error?.code === 'EPERM' ? 403 : 404)
  }
  let names; try { names = fs.readdirSync(real) } catch { throw new LocalFileError('DIRECTORY_DENIED', '无法列出该目录；请检查访问权限', 403) }
  const entries = []
  for (const name of names) {
    if (name.includes('\0')) continue
    try {
      const full = path.join(real, name); const info = fs.statSync(full)
      if (!info.isDirectory() && !info.isFile()) continue
      if (programsOnly && info.isFile() && !isLocalProgram(full, info, platform)) continue
      entries.push({ name, kind: info.isDirectory() ? 'directory' : 'file', size: info.isFile() ? info.size : null })
    } catch { /* Entry vanished or cannot be inspected; do not disclose contents. */ }
  }
  entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.kind === 'directory' ? -1 : 1)
  const parent = path.dirname(real)
  return { directory: real, parent: parent === real ? null : parent, requestedKind, selectedFile, entries: entries.slice(0, maxEntries), truncated: entries.length > maxEntries }
}

export function listLocalFiles(rawDirectory, { maxEntries = 500 } = {}) {
  return listDirectory(rawDirectory, { maxEntries, platform: process.platform, programsOnly: false })
}

/** Host-side executables for the external-editor chooser. Never uses a browser upload or lists non-program files. */
export function listLocalPrograms(rawDirectory, { maxEntries = 500, platform = process.platform } = {}) {
  const listing = listDirectory(rawDirectory, { maxEntries, platform, programsOnly: true })
  return { ...listing, platform: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'posix', programFilter: platform === 'win32' ? '.exe' : '可执行文件' }
}
