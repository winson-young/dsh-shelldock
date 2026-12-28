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

// The picker asks once per open, independently of the current directory (which may no longer exist).
export async function programLocations({ platform = process.platform, env = process.env, stat = fs.promises.stat, timeoutMs = 1200 } = {}) {
  const windows = platform === 'win32'
  const places = [{ label: '主目录', path: '~' }]
  const drives = []
  const candidates = []
  const add = (label, directory) => {
    if (directory && !candidates.some(item => item.path.toLowerCase() === directory.toLowerCase())) candidates.push({ label, path: directory })
  }
  if (windows) {
    add('Program Files', env.ProgramW6432 || env.ProgramFiles)
    add('Program Files (x86)', env['ProgramFiles(x86)'])
    if (env.LOCALAPPDATA) add('用户程序', path.win32.join(env.LOCALAPPDATA, 'Programs'))
    for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') add(null, `${letter}:\\`)
  } else {
    add('根目录', '/')
    if (platform === 'darwin') add('应用程序', '/Applications')
    add('/usr/bin', '/usr/bin')
    add('/usr/local/bin', '/usr/local/bin')
  }
  // Probe only directory metadata, never enumerate the drives' contents. A disconnected
  // network drive must not hold up the response or block the host event loop.
  const available = new Set()
  const probes = Promise.all(candidates.map(async item => {
    try { if ((await stat(item.path)).isDirectory()) available.add(item) } catch { /* absent or inaccessible */ }
  }))
  let timer; let partial = false
  try { await Promise.race([probes, new Promise(resolve => { timer = setTimeout(() => { partial = true; resolve() }, timeoutMs) })]) }
  finally { clearTimeout(timer) }
  for (const item of candidates) {
    if (!available.has(item)) continue
    if (item.label) places.push(item)
    else drives.push(item.path)
  }
  return { windows, partial, drives, places }
}

/** Host-side executables for the external-editor chooser. Never uses a browser upload or lists non-program files. */
export function listLocalPrograms(rawDirectory, { maxEntries = 500, platform = process.platform } = {}) {
  // On Windows path.resolve('D:') means the drive's last working directory, not its root.
  if (platform === 'win32' && typeof rawDirectory === 'string') {
    rawDirectory = rawDirectory.trim().replace(/^"(.+)"$/, '$1')
    if (/^[a-z]:$/i.test(rawDirectory)) rawDirectory += '\\'
  }
  const listing = listDirectory(rawDirectory, { maxEntries, platform, programsOnly: true })
  return { ...listing, platform: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'posix', programFilter: platform === 'win32' ? '.exe' : '可执行文件' }
}
