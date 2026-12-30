import { ImportError } from './connection-import.js'

export const SOURCE_LIMIT = 10 * 1024 * 1024
export const ROW_LIMIT = 10000

// Decode bytes once in the host. File.text() would irreversibly replace legacy characters.
export function decodeImportBytes(bytes) {
  let encoding = 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
  else if (bytes.includes(0)) {
    let even = 0, odd = 0
    const n = Math.min(512, bytes.length)
    for (let i = 0; i < n; i++) if (!bytes[i]) { if (i % 2) odd++; else even++ }
    if (odd > n / 10 && odd > 3 * even) encoding = 'utf-16le'
    if (even > n / 10 && even > 3 * odd) encoding = 'utf-16be'
  }
  const invalid = () => new ImportError('IMPORT_ENCODING', '无法识别文件编码，请另存为 UTF-8 文本', 422)
  let text
  try { text = new TextDecoder(encoding, { fatal:true }).decode(bytes) }
  catch {
    if (encoding !== 'utf-8' || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)) throw invalid()
    try { text = new TextDecoder('gbk', { fatal:true }).decode(bytes) } catch { throw invalid() }
  }
  if (text.includes(String.fromCharCode(0))) throw invalid()
  return text
}

export function readSources(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > ROW_LIMIT) throw new ImportError('INVALID_IMPORT', '请选择 1 至 10000 个配置文件', 400)
  let total = 0
  const seen = new Set()
  return raw.map(file => {
    const path = file?.path
    if (typeof path !== 'string' || path.length > 1024 || /[\p{Cc}\p{Bidi_Control}:\\]/u.test(path) || path.split('/').some(s => !s || s === '.' || s === '..') || seen.has(path)) {
      throw new ImportError('INVALID_IMPORT', '文件相对路径重复或无效，请重新选择', 400)
    }
    seen.add(path)
    if (typeof file.base64 !== 'string' || file.base64.length % 4 || /[^0-9A-Za-z+/=]/.test(file.base64)) throw new ImportError('INVALID_IMPORT', '文件内容无效，请重新选择', 400)
    const bytes = Buffer.from(file.base64, 'base64')
    total += bytes.length
    if (total > SOURCE_LIMIT) throw new ImportError('IMPORT_TOO_LARGE', '本次导入文件合计不能超过 10 MiB', 413)
    if (bytes.toString('base64') !== file.base64) throw new ImportError('INVALID_IMPORT', '文件内容无效，请重新选择', 400)
    return { path, bytes }
  })
}
