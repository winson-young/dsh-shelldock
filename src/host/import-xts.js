import { crc32, inflateRawSync } from 'node:zlib'
import { decodeImportBytes, ROW_LIMIT } from './import-source.js'

// Read only stored/deflated .xsh members. Never unpack an export to disk, open
// nested archives, follow links, or interpret the archive as a list of host paths.
function readArchive({ path, bytes }, budget) {
  const reject = () => { throw new Error('invalid archive') }
  const u16 = i => bytes.readUInt16LE(i), u32 = i => bytes.readUInt32LE(i)
  let end = bytes.length - 22
  const floor = Math.max(0, end - 65535)
  while (end >= floor && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--
  if (end < floor || u32(end + 4) || u16(end + 8) !== u16(end + 10)) reject()
  const count = u16(end + 10)
  let cursor = u32(end + 16)
  if (cursor + u32(end + 12) !== end || (budget.entries -= count) < 0) reject()
  const central = cursor, files = [], paths = new Set()
  const prefix = path.slice(0, path.lastIndexOf('/') + 1)
  for (let i = 0; i < count; i++) {
    if (u32(cursor) !== 0x02014b50 || u16(cursor + 34) !== 0) reject()
    const flags = u16(cursor + 8), method = u16(cursor + 10), checksum = u32(cursor + 16)
    const packed = u32(cursor + 20), size = u32(cursor + 24), local = u32(cursor + 42)
    const length = u16(cursor + 28), start = cursor + 46
    cursor = start + length + u16(cursor + 30) + u16(cursor + 32)
    if (cursor > end || length > 1024 || (flags & 1)) reject()
    const raw = bytes.subarray(start, start + length)
    const name = decodeImportBytes(raw).replaceAll(String.fromCharCode(92), '/')
    if (!name.toLowerCase().endsWith('.xsh')) continue
    const parts = name.split('/')
    if (parts.some(s => !s || s === '..' || s === '.') || /[:\p{Cc}\p{Bidi_Control}]/u.test(name)) reject()
    const n = parts.findIndex(s => s.toLowerCase() === 'sessions')
    const relative = parts.slice(n + 1).join('/')
    if (!relative || (prefix + relative).length > 1024 || paths.has(relative) || ![0, 8].includes(method) || (budget.remaining -= size) < 0) reject()
    paths.add(relative)
    if (u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== method || u16(local + 26) !== length) reject()
    if (!raw.equals(bytes.subarray(local + 30, local + 30 + length))) reject()
    const data = local + 30 + length + u16(local + 28)
    if ((budget.packed -= packed) < 0 || data + packed > central || (method === 0 && packed !== size)) reject()
    const chunk = bytes.subarray(data, data + packed)
    const content = method === 8 ? inflateRawSync(chunk, { maxOutputLength:Math.max(size, 1) }) : chunk
    if (content.length !== size || crc32(content) !== checksum) reject()
    files.push({ path:prefix + relative, source:path + ' / ' + name, bytes:content })
  }
  if (cursor !== end || !files.length) reject()
  return files
}

export function expandXshell(files) {
  const budget = { entries:ROW_LIMIT, packed:10 * 1024 * 1024, remaining:32 * 1024 * 1024 }
  const result = []
  for (const file of files) {
    if (!file.path.toLowerCase().endsWith('.xts')) { result.push(file); continue }
    try { result.push(...readArchive(file, budget)) }
    catch { result.push({ path:file.path, invalid:'无法读取 XTS：仅支持未加密且含 XSH 的标准 ZIP，展开上限 32 MiB；可改选 Sessions 文件夹' }) }
  }
  return result
}
