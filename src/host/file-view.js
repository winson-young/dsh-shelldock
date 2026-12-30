/** Bounded, read-only SFTP previews. No local copies, writes or editor integration. */
import { createHash } from 'node:crypto'
import { openFreshSftp } from './directory-channel.js'

export const FILE_VIEW_PAGE_BYTES = 64 * 1024
export const FILE_VIEW_IMAGE_BYTES = 4 * 1024 * 1024
export const FILE_VIEW_IMAGE_PIXELS = 16_000_000
const HEAD_BYTES = 4096
const READ_BYTES = 32 * 1024
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })
const changed = () => fail(409, 'FILE_VIEW_CHANGED', '远端文件已变化，请重新打开预览')
const binary = () => fail(415, 'FILE_VIEW_NOT_TEXT', '此文件不是可预览的 UTF-8 文本')
const invalidImage = () => fail(415, 'FILE_VIEW_INVALID_IMAGE', '图片头无效或不支持此图片格式')

export function validateFileViewRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'INVALID_JSON', 'JSON 正文无效')
  const { path, page = 0, version } = body
  if (typeof path !== 'string' || !path.startsWith('/') || path.endsWith('/') || path.length > 4096 || path.includes('\0') || path.split('/').slice(1).some(part => !part || part === '.' || part === '..')) {
    throw fail(400, 'INVALID_PATH', '预览路径必须是规范的远端普通文件绝对路径')
  }
  if (!Number.isSafeInteger(page) || page < 0) throw fail(400, 'FILE_VIEW_INVALID_PAGE', '预览页码必须是非负安全整数')
  if ((version !== undefined && (typeof version !== 'string' || !version.trim() || version.length > 256)) || (page > 0 && version === undefined)) {
    throw fail(400, 'FILE_VIEW_INVALID_VERSION', '分页预览必须提供有效的文件版本')
  }
  return { path, page, version }
}

function metadata(path, attrs) {
  if (!attrs || !Number.isInteger(attrs.mode) || (attrs.mode & 0o170000) !== 0o100000) {
    throw fail(415, 'FILE_VIEW_NOT_REGULAR', '仅支持预览普通文件，不支持符号链接、目录或特殊文件')
  }
  if (!Number.isSafeInteger(attrs.size) || attrs.size < 0 || !Number.isFinite(attrs.mtime) || attrs.mtime < 0) {
    throw fail(502, 'FILE_VIEW_INVALID_METADATA', '远端文件元数据无效，无法安全预览')
  }
  // SFTP v3 usually exposes second-resolution mtime only; this is a metadata
  // version, not a content digest or a filesystem snapshot guarantee.
  const values = [path, attrs.size, attrs.mtime, attrs.mode, attrs.uid, attrs.gid, attrs.ctime, attrs.ino]
  return { size: attrs.size, version: createHash('sha256').update(JSON.stringify(values)).digest('hex') }
}

function mappedError(error) {
  if (error?.status) return error
  if (error?.code === 3 || error?.code === 'EACCES') return fail(403, 'SFTP_PERMISSION_DENIED', '无权限读取远端文件')
  if (error?.code === 2 || error?.code === 'ENOENT') return fail(404, 'SFTP_NOT_FOUND', '远端文件不存在')
  if ([6, 7].includes(error?.code)) return fail(409, 'NOT_CONNECTED', 'SSH 连接已断开，无法预览远端文件')
  return fail(502, 'FILE_VIEW_READ_FAILED', '远端文件预览失败，请稍后重试')
}

function decode(bytes) {
  if (bytes.includes(0)) throw binary()
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { throw binary() }
}
const continuation = byte => (byte & 0xc0) === 0x80

// Move a nominal boundary backward by at most three bytes. Validate the whole
// crossing character, including its prefix, so malformed continuation bytes
// cannot be silently dropped when jumping directly to a later page.
function boundary(bytes, offset, fileEnd) {
  if (offset === bytes.length && fileEnd) return offset
  if (!continuation(bytes[offset])) return offset
  let start = offset
  while (start > 0 && continuation(bytes[start])) start--
  let end = offset
  while (end < bytes.length && continuation(bytes[end])) end++
  if (offset - start > 3 || end - start > 4 || end === start) throw binary()
  decode(bytes.subarray(start, end))
  return start
}

function imageKind(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

function imageDimensions(bytes, mime, size) {
  let width, height
  if (mime === 'image/png') {
    if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw invalidImage()
    width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20)
    if (bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) throw invalidImage()
  } else if (mime === 'image/jpeg') {
    let offset = 2
    while (offset < bytes.length) {
      if (bytes[offset++] !== 0xff) throw invalidImage()
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      const marker = bytes[offset++]
      if (marker === 0xd9 || marker === 0xda || marker === undefined) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) break
      const length = bytes.readUInt16BE(offset)
      if (length < 2 || offset + length > bytes.length) break
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (length < 8 || bytes[offset + 2] !== 8 || length !== 8 + 3 * bytes[offset + 7]) throw invalidImage()
        height = bytes.readUInt16BE(offset + 3); width = bytes.readUInt16BE(offset + 5); break
      }
      offset += length
    }
  } else {
    if (bytes.length < 25 || bytes.readUInt32LE(4) + 8 !== size) throw invalidImage()
    const kind = bytes.toString('ascii', 12, 16), chunkSize = bytes.readUInt32LE(16)
    if (chunkSize > size - 20) throw invalidImage()
    if (kind === 'VP8X') {
      if (bytes.length < 30 || chunkSize !== 10 || (bytes[20] & 0xc3) || bytes[21] || bytes[22] || bytes[23]) throw invalidImage()
      width = bytes.readUIntLE(24, 3) + 1; height = bytes.readUIntLE(27, 3) + 1
    } else if (kind === 'VP8 ') {
      if (bytes.length < 30 || chunkSize < 10 || (bytes[20] & 1) || !bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) throw invalidImage()
      width = bytes.readUInt16LE(26) & 0x3fff; height = bytes.readUInt16LE(28) & 0x3fff
    } else if (kind === 'VP8L') {
      if (chunkSize < 5 || bytes[20] !== 0x2f || (bytes[24] >> 5)) throw invalidImage()
      width = 1 + (((bytes[22] & 0x3f) << 8) | bytes[21])
      height = 1 + (((bytes[24] & 0x0f) << 10) | (bytes[23] << 2) | (bytes[22] >> 6))
    } else throw invalidImage()
  }
  if (!width || !height) throw invalidImage()
  if (width * height > FILE_VIEW_IMAGE_PIXELS) throw fail(413, 'FILE_VIEW_IMAGE_DIMENSIONS', '图片超过 1600 万像素预览上限')
}

export async function readRemoteFileView(client, input, { signal, timeoutMs = 15_000 } = {}) {
  const { path, page, version: expectedVersion } = validateFileViewRequest(input)
  const stopped = new AbortController()
  const abort = () => stopped.abort(fail(499, 'FILE_VIEW_CANCELLED', '文件预览已取消'))
  const disconnected = () => stopped.abort(fail(409, 'NOT_CONNECTED', 'SSH 连接已断开，无法预览远端文件'))
  const timer = setTimeout(() => stopped.abort(fail(504, 'FILE_VIEW_TIMEOUT', '文件预览超时，请稍后重试')), timeoutMs)
  timer.unref?.()
  let sftp, handle, closing = false
  signal?.addEventListener('abort', abort, { once: true })
  client.once?.('close', disconnected)
  if (signal?.aborted) abort()
  const active = stopped.signal
  const call = (method, ...args) => new Promise((resolve, reject) => {
    if (active.aborted) return reject(active.reason)
    const cancel = () => reject(active.reason)
    active.addEventListener('abort', cancel, { once: true })
    const done = (error, value) => {
      active.removeEventListener('abort', cancel)
      if (active.aborted) {
        if (method === 'open' && value) { try { sftp.close(value, () => {}) } catch {} }
        reject(active.reason)
      } else if (error) reject(error); else resolve(value)
    }
    try { sftp[method](...args, done) } catch (error) { done(error) }
  })
  const finishHandle = () => {
    if (handle === undefined || closing) return Promise.resolve()
    closing = true
    return new Promise(resolve => {
      const timeout = setTimeout(resolve, 250)
      const done = () => { clearTimeout(timeout); resolve() }
      try { sftp.close(handle, done) } catch { done() }
      if (active.aborted) done()
    })
  }
  try {
    active.throwIfAborted()
    sftp = await new Promise((resolve, reject) => {
      const cancel = () => reject(active.reason)
      active.addEventListener('abort', cancel, { once: true })
      const done = (error, channel) => {
        active.removeEventListener('abort', cancel)
        if (active.aborted) { try { channel?.end() } catch {}; reject(active.reason) }
        else if (error) reject(error); else resolve(channel)
      }
      try { openFreshSftp(client, done) } catch (error) { done(error) }
    })
    sftp.once?.('close', disconnected)
    sftp.once?.('end', disconnected)
    sftp.on?.('error', disconnected)
    const before = metadata(path, await call('lstat', path))
    if (expectedVersion !== undefined && expectedVersion !== before.version) throw changed()
    const check = attrs => {
      let current
      try { current = metadata(path, attrs) } catch { throw changed() }
      if (current.version !== before.version) throw changed()
    }
    handle = await call('open', path, 'r')
    check(await call('fstat', handle))
    check(await call('lstat', path))
    const read = async (position, length) => {
      const bytes = Buffer.alloc(length)
      let offset = 0
      while (offset < length) {
        const take = Math.min(READ_BYTES, length - offset)
        const count = await call('read', handle, bytes, offset, take, position + offset)
        if (!Number.isInteger(count) || count <= 0 || count > take) throw changed()
        offset += count
      }
      return bytes
    }
    const { size, version } = before
    const head = await read(0, Math.min(HEAD_BYTES, size))
    const mime = imageKind(head)
    let result
    if (mime) {
      if (size > FILE_VIEW_IMAGE_BYTES) throw fail(413, 'FILE_VIEW_IMAGE_TOO_LARGE', '图片超过 4 MiB 预览上限')
      if (page !== 0) throw fail(416, 'FILE_VIEW_PAGE_RANGE', '预览页码超出文件范围')
      const headSize = mime === 'image/jpeg' ? Math.min(FILE_VIEW_PAGE_BYTES, size) : head.length
      const imageHead = headSize > head.length ? Buffer.concat([head, await read(head.length, headSize - head.length)]) : head
      imageDimensions(imageHead, mime, size)
      // Return the exact validated header bytes, never a second read of them.
      const bytes = size === imageHead.length ? imageHead : Buffer.concat([imageHead, await read(imageHead.length, size - imageHead.length)])
      result = { kind: 'image', size, page, pages: 1, version, start: 0, end: size, mime, base64: bytes.toString('base64') }
    } else {
      const pages = Math.max(1, Math.ceil(size / FILE_VIEW_PAGE_BYTES))
      if (page >= pages) throw fail(416, 'FILE_VIEW_PAGE_RANGE', '预览页码超出文件范围')
      // Validate only bounded bytes: the head and requested page, never the entire log.
      let headEnd = head.length
      if (headEnd < size) {
        let lead = headEnd - 1
        while (lead > 0 && continuation(head[lead])) lead--
        if (head[lead] >= 0xc2) headEnd = lead
      }
      decode(head.subarray(0, headEnd))
      const nominalStart = page * FILE_VIEW_PAGE_BYTES
      const nominalEnd = Math.min(size, nominalStart + FILE_VIEW_PAGE_BYTES)
      const readStart = Math.max(0, nominalStart - 3), readEnd = Math.min(size, nominalEnd + 3)
      const bytes = readStart === 0 && readEnd <= head.length ? head.subarray(0, readEnd) : await read(readStart, readEnd - readStart)
      const start = readStart + boundary(bytes, nominalStart - readStart, readEnd === size)
      const end = readStart + boundary(bytes, nominalEnd - readStart, readEnd === size)
      result = { kind: 'text', size, page, pages, version, start, end, text: decode(bytes.subarray(start - readStart, end - readStart)) }
    }
    check(await call('fstat', handle))
    check(await call('lstat', path))
    active.throwIfAborted()
    await finishHandle()
    active.throwIfAborted()
    return result
  } catch (error) {
    throw mappedError(error)
  } finally {
    await finishHandle()
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    client.off?.('close', disconnected)
    sftp?.off?.('close', disconnected)
    sftp?.off?.('end', disconnected)
    // Keep the error listener until end: late transport errors must not become
    // uncaught EventEmitter errors during cancellation/close.
    try { sftp?.end() } catch {}
  }
}
