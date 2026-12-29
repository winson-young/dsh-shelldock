/** Read only colour declarations from the local ShellDock themes directory. */
import { lstat, open, opendir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { validDisplayValue } from '../shared/settings.js'

const FILE_BYTES = 64 * 1024
const MAX_FILES = 256

export function parseTerminalTheme(filename, text) {
  const id = `user:${filename}`
  if (!validDisplayValue('terminal.theme', id) || filename.startsWith('.') || /[\u202a-\u202e\u2066-\u2069]/u.test(filename)) return null
  const name = filename.replace(/\.(?:ghostty|conf|theme)$/i, '').trim()
  const palette = Array(16).fill(null)
  let background, foreground, cursor
  for (const line of text.split(/\r?\n/)) {
    // Ignore every non-colour option (including config-file, command and includes).
    const match = /^(background|foreground|cursor-color|palette\s*=\s*(\d{1,2}))\s*=\s*#?([a-f\d]{6})$/i.exec(line.trim())
    if (!match) continue
    const color = '#' + match[3].toLowerCase()
    if (match[2] !== undefined) {
      const index = Number(match[2])
      if (index < palette.length) palette[index] = color
    } else if (match[1].toLowerCase() === 'background') background = color
    else if (match[1].toLowerCase() === 'foreground') foreground = color
    else cursor = color
  }
  if (!name || !background || !foreground || foreground === background || palette.includes(null)) return null
  return { id, name, background, foreground, cursor: cursor || foreground, palette }
}

export async function listTerminalThemes(dataDir) {
  if (!dataDir) return []
  const dir = join(dataDir, 'themes')
  const themes = []
  try {
    if (!(await lstat(dir)).isDirectory()) return []
    let inspected = 0
    for await (const entry of await opendir(dir)) {
      if (entry.name.startsWith('.') || !entry.isFile()) continue
      if (++inspected > MAX_FILES) break
      let file
      try {
        file = await open(join(dir, entry.name), constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
        const stat = await file.stat()
        if (!stat.isFile() || stat.size > FILE_BYTES) continue
        const buffer = Buffer.alloc(stat.size)
        const { bytesRead } = await file.read(buffer, 0, stat.size, 0)
        const theme = parseTerminalTheme(entry.name, buffer.toString('utf8', 0, bytesRead))
        if (theme) themes.push(theme)
      } catch { /* A removed, locked or unreadable file does not hide its siblings. */ }
      finally { await file?.close().catch(() => {}) }
    }
  } catch { /* The directory is optional. */ }
  return themes.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}
