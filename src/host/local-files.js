/** Local file chooser listings. Names and sizes only: file contents are never returned over HTTP or logged. */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
export class LocalFileError extends Error { constructor(code, message, status = 422) { super(message); this.name = 'LocalFileError'; this.code = code; this.status = status } }
function expand(value) { return value === '~' ? os.homedir() : value.startsWith('~/') || value.startsWith('~\\') ? path.join(os.homedir(), value.slice(2)) : value }
export function listLocalFiles(rawDirectory, { maxEntries = 500 } = {}) {
  if (rawDirectory !== null && rawDirectory !== undefined && typeof rawDirectory !== 'string') throw new LocalFileError('INVALID_DIRECTORY', '目录必须是文本路径')
  const directory = path.resolve(expand(String(rawDirectory || os.homedir())))
  let real; let requestedKind = 'directory'; let selectedFile = null; try { const found = fs.realpathSync(directory); const stats = fs.statSync(found); if (!stats.isDirectory() && !stats.isFile()) throw Object.assign(new Error('not regular entry'), { code:'ENOTDIR' }); requestedKind = stats.isFile() ? 'file' : 'directory'; selectedFile = stats.isFile() ? found : null; real = stats.isFile() ? path.dirname(found) : found } catch (error) { throw new LocalFileError(error?.code === 'EACCES' || error?.code === 'EPERM' ? 'DIRECTORY_DENIED' : 'DIRECTORY_NOT_FOUND', '无法读取该目录；请检查路径与访问权限', error?.code === 'EACCES' || error?.code === 'EPERM' ? 403 : 404) }
  let names; try { names = fs.readdirSync(real) } catch { throw new LocalFileError('DIRECTORY_DENIED', '无法列出该目录；请检查访问权限', 403) }
  const entries = []
  for (const name of names) { if (name.includes('\0')) continue; try { const info = fs.statSync(path.join(real, name)); if (!info.isDirectory() && !info.isFile()) continue; entries.push({ name, kind:info.isDirectory() ? 'directory' : 'file', size:info.isFile() ? info.size : null }) } catch { /* Entry vanished or cannot be inspected; do not disclose contents. */ } }
  entries.sort((a,b) => a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric:true, sensitivity:'base' }) : a.kind === 'directory' ? -1 : 1)
  const parent = path.dirname(real); return { directory:real, parent:parent === real ? null : parent, requestedKind, selectedFile, entries:entries.slice(0, maxEntries), truncated:entries.length > maxEntries }
}
