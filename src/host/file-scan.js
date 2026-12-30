// One SFTP directory handle at a time. Bound the queue, raw records (including
// dot entries), retained names per folder and response independently of the server.
const MAX_PATH = 4096, MAX_DEPTH = 32, MAX_DIRS = 512, MAX_ENTRIES = 50_000, MAX_RESULTS = 300
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })

function mapped(error) {
  if (error?.status && error.code) return error
  if ([3, 'EACCES', 'EPERM'].includes(error?.code)) return fail(403, 'SFTP_PERMISSION_DENIED', '无权限读取此远端目录')
  if ([2, 'ENOENT'].includes(error?.code)) return fail(404, 'SFTP_NOT_FOUND', '远端目录不存在')
  if ([6, 7, 'ECONNRESET'].includes(error?.code)) return fail(409, 'NOT_CONNECTED', 'SSH 连接已断开')
  return fail(502, 'SCAN_READ_FAILED', '远端目录扫描失败')
}

// Cancellation must not wait for a stalled READDIR. If OPENDIR replies late,
// release its handle too; channel ownership stays with the caller.
function call(sftp, signal, method, ...args) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    function done(error, value) {
      signal.removeEventListener('abort', abort)
      if (signal.aborted && method === 'opendir' && value != null) {
        try { sftp.close(value, () => {}) } catch { /* disconnected */ }
      }
      if (error) reject(error); else resolve(value)
    }
    if (signal.aborted) {
      if (method === 'close') { try { sftp.close(...args, () => {}) } catch { /* disconnected */ } }
      return abort()
    }
    signal.addEventListener('abort', abort, { once: true })
    try { sftp[method](...args, done) } catch (error) { done(error) }
  })
}

function typeOf(mode) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0xffffffff) return 'unknown'
  switch (mode & 0o170000) {
    case 0o040000: return 'directory'
    case 0o100000: return 'file'
    case 0o120000: return 'symlink'
    case 0o010000: case 0o020000: case 0o060000: case 0o140000: return 'special'
    default: return 'unknown'
  }
}

export async function scanRemote(sftp, request, signal = new AbortController().signal) {
  const { path, kind, query, showHidden = false } = request ?? {}
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH || path.includes('\0') ||
      (path !== '/' && path.split('/').slice(1).some(part => !part || part === '.' || part === '..'))) {
    throw fail(400, 'INVALID_PATH', '扫描路径必须是规范的绝对路径')
  }
  const search = kind === 'search'
  if ((!search && kind !== 'size') || typeof showHidden !== 'boolean' ||
      (search && (typeof query !== 'string' || query.length > 256 || !query.trim() || query.includes('\0')))) {
    throw fail(400, 'INVALID_SCAN', '扫描参数无效')
  }
  if (!['lstat', 'opendir', 'readdir', 'close'].every(method => typeof sftp?.[method] === 'function')) {
    throw fail(502, 'SFTP_UNAVAILABLE', '远端 SFTP 不可用')
  }
  const needle = search ? query.trim().toLowerCase() : ''
  const byPath = needle.includes('/')
  const queue = [{ path, depth: 0 }]
  const result = { path, kind, items: [], scanned: 0, directories: 0, files: 0, links: 0, special: 0, bytes: 0, complete: true, issues: {} }
  let records = 0, stop = false
  function issue(reason) {
    result.complete = false
    result.issues[reason] = (result.issues[reason] || 0) + 1
  }
  const run = (method, ...args) => call(sftp, signal, method, ...args)
  async function checkDirectory(dir) {
    const attrs = await run('lstat', dir)
    if (typeOf(attrs?.mode) !== 'directory') throw fail(409, 'SFTP_NOT_DIRECTORY', '仅可扫描真实目录，不跟随符号链接')
  }

  function visit(dir, depth, name, attrs) {
    const target = dir === '/' ? '/' + name : dir + '/' + name
    if (target.length > MAX_PATH) return issue('invalid')
    const type = typeOf(attrs?.mode)
    result.scanned++
    if (type === 'directory') {
      result.directories++
      if (depth >= MAX_DEPTH) issue('depth')
      else if (queue.length >= MAX_DIRS) issue('directories')
      else queue.push({ path: target, depth: depth + 1 })
    } else if (type === 'symlink') result.links++
    else if (type === 'special') result.special++
    else if (type === 'file') {
      result.files++
      if (!search) {
        if (!Number.isSafeInteger(attrs.size) || attrs.size < 0 || !Number.isSafeInteger(result.bytes + attrs.size)) issue('size')
        else result.bytes += attrs.size
      }
    } else issue('invalid')
    if (search && (byPath ? target : name).toLowerCase().includes(needle)) {
      if (result.items.length === MAX_RESULTS) { stop = true; issue('matches') }
      else result.items.push({ path: target, type })
    }
  }

  async function read(handle, dir, depth) {
    // ssh2's string overload buffers a whole directory. Request raw packets
    // so a packet containing only dot entries isn't mistaken for EOF.
    const options = sftp.readdir.length >= 3 ? [{ full: true }] : []
    const names = new Set()
    let chars = 0
    while (!stop) {
      let packet
      try { packet = await run('readdir', handle, ...options) }
      catch (error) {
        if (error?.code === 1 || error?.code === 'EOF') return
        throw error
      }
      if (packet === false || (Array.isArray(packet) && !packet.length)) return
      if (!Array.isArray(packet)) throw fail(502, 'SCAN_READ_FAILED', '目录数据无效')
      for (const entry of packet) {
        signal.throwIfAborted()
        if (++records > MAX_ENTRIES) { stop = true; issue('entries'); return }
        const name = entry?.filename
        if (name === '.' || name === '..') continue
        if (typeof name !== 'string' || !name || name.length > MAX_PATH || name.includes('/') || name.includes('\0')) {
          issue('invalid'); continue
        }
        if (search && !showHidden && name.startsWith('.')) continue
        if (names.has(name)) { issue('invalid'); continue }
        chars += name.length
        if (chars > 2_000_000) { issue('entries'); return }
        names.add(name)
        visit(dir, depth, name, entry.attrs)
        if (stop) return
      }
    }
  }

  try {
    // Reject symlinks in the supplied path too. SFTP v3 has no atomic
    // openat/no-follow primitive: these metadata checks are not a snapshot.
    for (let i = path.indexOf('/', 1); i !== -1; i = path.indexOf('/', i + 1)) {
      await checkDirectory(path.slice(0, i))
    }
    for (const { path: dir, depth } of queue) {
      if (stop) break
      let handle
      try {
        await checkDirectory(dir)
        handle = await run('opendir', dir)
        if (handle == null) throw fail(502, 'SCAN_READ_FAILED', '远端目录句柄无效')
        await read(handle, dir, depth)
      } catch (error) {
        if (!depth || signal.aborted || mapped(error).code === 'NOT_CONNECTED') throw error
        issue('unreadable')
      } finally {
        if (handle != null) await run('close', handle)
      }
    }
    signal.throwIfAborted()
    return result
  } catch (error) {
    if (signal.aborted) {
      if (signal.reason?.status && signal.reason.code) throw signal.reason
      throw fail(499, 'SCAN_ABORTED', '扫描已取消')
    }
    throw mapped(error)
  }
}
