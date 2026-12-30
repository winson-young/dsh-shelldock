import { createHash } from 'node:crypto'

const MAX_REMOTE_NAME_BYTES = 255
function fail(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

export function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    try {
      sftp[method](...args, (err, value) => err ? reject(err) : resolve(value))
    } catch (error) { reject(error) }
  })
}

export function normalizeMutationDir(input) {
  if (typeof input !== 'string' || !input || !input.isWellFormed() || input.length > 4096 || input.includes('\0') || !input.startsWith('/')) {
    throw fail(400, 'INVALID_PATH', '远端目录必须是以 / 开头的有效绝对路径')
  }
  const parts = []
  for (const part of input.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) throw fail(400, 'INVALID_PATH', '远端目录不能越过根目录')
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return '/' + parts.join('/')
}

export function validateMutationName(raw) {
  if (typeof raw !== 'string') throw fail(400, 'INVALID_NAME', '名称必须是字符串')
  if (!raw.isWellFormed()) throw fail(400, 'INVALID_NAME', '名称编码无效')
  if (!raw.trim()) throw fail(400, 'INVALID_NAME', '名称不能为空')
  if (raw === '.' || raw === '..') throw fail(400, 'INVALID_NAME', '名称不能是 . 或 ..')
  if (raw.includes('/') || raw.includes('\\')) throw fail(400, 'INVALID_NAME', '名称不能包含斜线')
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw fail(400, 'INVALID_NAME', '名称不能包含控制字符')
  if (Buffer.byteLength(raw, 'utf8') > MAX_REMOTE_NAME_BYTES) throw fail(400, 'INVALID_NAME', '名称超过 255 字节上限')
  return raw
}

export function joinMutationPath(dir, name) {
  return dir === '/' ? '/' + name : dir + '/' + name
}

export function mutationError(error, action, targetPath) {
  if (error?.status) return error
  const code = error?.code
  const message = String(error?.message || '')
  if (code === 3 || code === 'EACCES' || /permission denied/i.test(message)) {
    return fail(403, 'SFTP_PERMISSION_DENIED', `服务器拒绝${action}：无权限操作远端项目「${targetPath}」`)
  }
  if (code === 2 || code === 'ENOENT' || code === 'NO_SUCH_FILE') return fail(404, 'SFTP_NOT_FOUND', `远端目标或其所在目录不存在：「${targetPath}」`)
  if ([6, 7, 8].includes(code) || /not connected|no connection|connection (?:lost|closed)|sftp session (?:closed|termination)/i.test(message)) {
    return fail(409, 'NOT_CONNECTED', 'SSH 连接已断开，无法操作远端文件；请重新连接后再试')
  }
  return fail(502, 'SFTP_FILE_OPERATION_FAILED', `${action}远端项目「${targetPath}」失败${message ? '：' + message : ''}`)
}

function isNoEntryError(error) {
  return error?.code === 2 || error?.code === 'ENOENT' || error?.code === 'NO_SUCH_FILE'
}

export async function remoteEntryExists(sftp, targetPath) {
  try {
    await sftpCall(sftp, 'lstat', targetPath)
    return true
  } catch (error) {
    if (isNoEntryError(error)) return false
    throw error
  }
}

const stale = () => fail(409, 'FILE_CHANGED', '项目或目标已变化，请重新预览后再操作')
function revision(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

function identity(attrs) {
  return [attrs.mode, attrs.uid, attrs.gid, attrs.size, attrs.mtime]
}

async function readPermissions(sftp, path) {
  const link = await sftpCall(sftp, 'lstat', path)
  const kind = link.mode & 0o170000
  if (kind !== 0o040000 && kind !== 0o100000) throw fail(400, 'INVALID_KIND', '只能修改普通文件或真实目录的权限，不能修改链接目标')
  const attrs = await sftpCall(sftp, 'stat', path)
  if (!Number.isInteger(attrs.mode) || attrs.mode !== link.mode) throw stale()
  return { mode: attrs.mode & 0o7777, type: kind === 0o040000 ? 'directory' : 'file', identity: identity(attrs) }
}

export async function chmodRemote(sftp, body, signal) {
  const path = joinMutationPath(normalizeMutationDir(body.dir), validateMutationName(body.name))
  const { mode } = body
  if (mode !== undefined && (!Number.isInteger(mode) || mode < 0 || mode > 0o777)) {
    throw fail(400, 'INVALID_MODE', '权限只能修改读、写、执行位')
  }
  try {
    const before = await readPermissions(sftp, path)
    const canonical = await sftpCall(sftp, 'realpath', path)
    const version = attrs => revision([body.sessionId, path, canonical, attrs.identity])
    const result = attrs => ({ mode: attrs.mode, type: attrs.type, revision: version(attrs) })
    if (mode === undefined) return result(before)
    if (body.revision !== version(before)) throw stale()
    const wanted = (before.mode & 0o7000) | mode
    if (wanted === before.mode) return result(before)
    const current = await sftpCall(sftp, 'lstat', path)
    if (JSON.stringify(identity(current)) !== JSON.stringify(before.identity)) throw stale()
    signal.throwIfAborted()
    await sftpCall(sftp, 'setstat', path, { mode: wanted })
    const after = await readPermissions(sftp, path)
    if (after.type !== before.type || after.mode !== wanted) throw fail(409, 'MODE_MISMATCH', '服务器回读的权限与请求不一致，请刷新核对特殊位')
    return result(after)
  } catch (error) { throw mutationError(error, '修改权限', path) }
}

// Plan the whole set before the first write. Do not orchestrate swaps through
// temporary names: on disconnect those names would be impossible to recover safely.
export async function renameMany(sftp, body, signal) {
  const dir = normalizeMutationDir(body.dir)
  const { changes } = body
  if (!Array.isArray(changes) || !changes.length || changes.length > 128) throw fail(400, 'INVALID_NAMES', '批量改名一次可处理 1–128 项')
  const sources = new Set(), counts = new Map()
  const items = changes.map(change => {
    const oldName = validateMutationName(change?.oldName)
    const newName = validateMutationName(change?.newName)
    if (sources.has(oldName)) throw fail(400, 'INVALID_NAMES', '批量改名不能重复选择同一项目')
    sources.add(oldName)
    counts.set(newName, (counts.get(newName) || 0) + 1)
    return { oldName, newName, status: 'ready' }
  })
  const canonical = await sftpCall(sftp, 'realpath', dir)
  const stamps = new Map()
  const inspect = async item => {
    const from = joinMutationPath(dir, item.oldName)
    const to = joinMutationPath(dir, item.newName)
    const attrs = await sftpCall(sftp, 'lstat', from)
    if (await remoteEntryExists(sftp, to)) throw fail(409, 'FILE_EXISTS', '目标已存在，不覆盖')
    return JSON.stringify(identity(attrs))
  }
  for (const item of items) {
    signal.throwIfAborted()
    try {
      if (counts.get(item.newName) > 1) throw fail(409, 'FILE_EXISTS', '多个项目使用同一目标名')
      if (sources.has(item.newName)) throw fail(409, 'FILE_EXISTS', '目标名已被所选项目占用')
      stamps.set(item.oldName, await inspect(item))
    } catch (error) {
      item.status = 'blocked'
      item.reason = mutationError(error, '检查', item.oldName).message
    }
  }
  const plan = { items, revision: revision([body.sessionId, dir, canonical, items, [...stamps]]) }
  if (body.revision === undefined) return plan
  if (body.revision !== plan.revision || items.some(item => item.status === 'blocked')) throw stale()
  for (const item of items) {
    signal.throwIfAborted()
    try {
      if (await sftpCall(sftp, 'realpath', dir) !== canonical || await inspect(item) !== stamps.get(item.oldName)) throw stale()
      signal.throwIfAborted()
      await sftpCall(sftp, 'rename', joinMutationPath(dir, item.oldName), joinMutationPath(dir, item.newName))
      item.status = 'renamed'
    } catch (error) {
      item.status = 'failed'
      item.reason = mutationError(error, '重命名', item.oldName).message
    }
  }
  return plan
}
