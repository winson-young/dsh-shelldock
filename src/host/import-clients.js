import { ImportError } from './connection-import.js'
import { decodeImportBytes } from './import-source.js'

const BYTE_LIMIT = 10 * 1024 * 1024
const ROW_LIMIT = 10000
const META_WARNING = '仅导入连接元数据；密码、私钥库、代理、转发及终端设置未迁移'
const KEY_WARNING = '私钥认证需要重新选择私钥文件'
const FOLDER_WARNING = '文件夹映射缺失、冲突或层级无效；保留上传目录层级'
const own = (object, key) => Object.hasOwn(object, key)
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = message => { throw new ImportError('IMPORT_FORMAT_ERROR', message, 422) }
const scalar = (value, max = 4096) => {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' && typeof value !== 'number') fail('连接字段类型无效')
  const text = String(value).trim()
  if (text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) fail('连接字段过长或包含控制字符')
  return text
}
const first = (object, keys) => { for (const key of keys) if (own(object, key)) return object[key] }
function portNumber(value) {
  const text = scalar(value, 16)
  if (!text) return 22
  if (!/^[0-9]+$/.test(text) || +text < 1 || +text > 65535) fail('端口必须是 1 至 65535 的整数')
  return Number(text)
}
function directoryParts(path, marker) {
  const parts = path.split('/').slice(0, -1)
  const index = parts.findLastIndex(part => part.toLowerCase() === marker)
  return index < 0 ? parts : parts.slice(index + 1)
}
function folderPath(parts) {
  if (parts.length > 16 || parts.some(part => !part || part === '.' || part === '..' || part.length > 120 || /[/\\\u0000-\u001f\u007f]/u.test(part))) fail('文件夹层级或名称无效')
  const path = parts.join('/')
  if (path.length > 1024) fail('文件夹层级或名称无效')
  return path
}
function readXshell(text, source) {
  const values = new Map()
  let section = '', position = 1, line = 0
  const allowed = new Map([
    ['connection', new Set(['host', 'port', 'protocol', 'description', 'name', 'username'])],
    ['connection:authentication', new Set(['username', 'method'])],
    ['session', new Set(['name', 'description'])],
  ])
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    const raw = match[0].trimEnd()
    line++
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) {
      const match = /^\[([^\]]+)\]\s*$/.exec(trimmed)
      section = match ? match[1].toLowerCase() : ''
      continue
    }
    const equal = raw.indexOf('=')
    if (equal < 0 || !allowed.has(section)) continue
    const rawKey = raw.slice(0, equal).trim().toLowerCase()
    const key = rawKey === '用户名' ? 'username' : rawKey
    if (!allowed.get(section).has(key)) continue
    const identity = `${section}/${key}`
    if (values.has(identity)) fail('会话包含重复的连接字段')
    values.set(identity, raw.slice(equal + 1).trim())
    if (section === 'connection' && key === 'host') position = line
  }
  const get = (section, key) => values.get(`${section}/${key}`)
  const protocol = scalar(get('connection', 'protocol'), 32).toLowerCase()
  if (protocol && !['ssh', 'ssh1', 'ssh2'].includes(protocol)) return { source, line:position, skip:'非 SSH 会话未导入' }
  const method = scalar(get('connection:authentication', 'method'), 32).toLowerCase()
  let authType = 'password'
  if (['1', 'publickey', 'public key', 'privatekey'].includes(method)) authType = 'privateKey'
  else if (method && !['0', 'password'].includes(method)) fail('无法识别会话认证方式；请手动配置')
  const address = scalar(get('connection', 'host'))
  if (!address) fail('会话缺少主机地址')
  const basename = source.split('/').at(-1).slice(0, -4)
  const fields = {
    name:scalar(get('session', 'name') ?? get('connection', 'name')) || basename,
    address, port:portNumber(get('connection', 'port')),
    username:scalar(get('connection:authentication', 'username') ?? get('connection', 'username')),
    folder:folderPath(directoryParts(source, 'sessions')),
    note:scalar(get('session', 'description') ?? get('connection', 'description')), authType,
  }
  return { source, line:position, fields, warnings:[META_WARNING, ...(authType === 'privateKey' ? [KEY_WARNING] : [])], ...(authType === 'privateKey' ? { needsKey:true } : {}) }
}
function finalAuth(object) {
  const value = first(object, ['authentication_type', 'auth_type'])
  const text = scalar(value, 40).toLowerCase().replace(/[ _-]/g, '')
  if (!text || ['password', '0'].includes(text)) return 'password'
  if (['privatekey', 'publickey', 'key'].includes(text)) return 'privateKey'
  if (own(object, 'authentication_type')) { if (text === '1') return 'password'; if (text === '2') return 'privateKey' }
  fail('无法识别会话认证方式；请手动配置')
}
function monitorValue(object) {
  const value = first(object, ['enable_monitor', 'monitor_enabled', 'monitor', 'enableMonitor'])
  if (value === undefined || value === null) return undefined
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  if (value === false || value === 0 || value === '0' || value === 'false') return false
  fail('监控开关格式无法识别；请手动配置')
}
function folderScope(source) {
  const parts = source.split('/')
  const index = parts.findLastIndex(part => part.toLowerCase() === 'conn')
  return index < 0 ? '' : parts.slice(0, index + 1).join('/')
}
function readFolderMap(files) {
  const byId = new Map(), byDirectory = new Map(), warnings = []
  let count = 0
  for (const file of files) {
    if (!/(^|\/)folder\.json$/i.test(file.path)) continue
    try {
      const parsed = JSON.parse(decodeImportBytes(file.bytes))
      const records = Array.isArray(parsed) ? parsed : plain(parsed) && Array.isArray(parsed.folders) ? parsed.folders : [parsed]
      const scope = folderScope(file.path)
      const pending = []
      for (const record of records) {
        if (++count > ROW_LIMIT) fail('文件夹映射超过 10000 条上限')
        if (!plain(record)) fail('文件夹映射格式无效')
        const name = scalar(record.name, 120)
        folderPath([name])
        const id = scalar(record.id, 256), parent = scalar(first(record, ['parent_id', 'parentId']), 256)
        const entry = { name, parent, scope }
        pending.push({ id, entry })
      }
      for (const { id, entry } of pending) {
        if (id) { const key = `${scope}\u0000${id}`; byId.set(key, byId.has(key) ? null : entry) }
        if (records.length === 1 && !Array.isArray(parsed) && !Array.isArray(parsed.folders)) byDirectory.set(file.path.split('/').slice(0, -1).join('/'), entry)
      }
    } catch { if (!warnings.includes(FOLDER_WARNING)) warnings.push(FOLDER_WARNING) }
    if (count > ROW_LIMIT) break
  }
  return { byId, byDirectory, warnings }
}
function finalFolder(object, source, maps, warnings) {
  const scope = folderScope(source)
  const parent = scalar(first(object, ['parent_id', 'parentId', 'folder_id']), 256)
  if (parent && parent !== '0' && parent !== '-1') {
    const parts = [], seen = new Set()
    let id = parent
    while (id && id !== '0' && id !== '-1' && parts.length < 17) {
      const entry = maps.byId.get(`${scope}\u0000${id}`)
      if (!entry || seen.has(id)) break
      seen.add(id); parts.unshift(entry.name); id = entry.parent
    }
    if ((!id || id === '0' || id === '-1') && parts.length <= 16) return folderPath(parts)
    warnings.push(FOLDER_WARNING)
  }
  const all = source.split('/').slice(0, -1)
  const relative = directoryParts(source, 'conn')
  const offset = all.length - relative.length
  return folderPath(relative.map((name, index) => maps.byDirectory.get(all.slice(0, offset + index + 1).join('/'))?.name ?? maps.byId.get(`${scope}\u0000${name}`)?.name ?? name))
}
function readFinalShell(text, source, maps) {
  let object
  try { object = JSON.parse(text) } catch { fail('会话 JSON 无法解析') }
  if (!plain(object)) fail('会话 JSON 必须是连接对象')
  const type = scalar(object.type, 32).toLowerCase()
  const protocol = scalar(object.protocol, 32).toLowerCase()
  if (type && !['100', 'ssh', 'ssh1', 'ssh2'].includes(type) || protocol && !['ssh', 'ssh1', 'ssh2'].includes(protocol)) return { source, line:1, skip:'非 SSH 或无法确认协议的会话未导入' }
  const address = scalar(first(object, ['host', 'hostname', 'address']))
  if (!address) fail('会话缺少主机地址')
  const authType = finalAuth(object)
  const warnings = [META_WARNING, ...(authType === 'privateKey' ? [KEY_WARNING] : [])]
  const fields = {
    name:scalar(object.name) || address, address, port:portNumber(object.port),
    username:scalar(first(object, ['user_name', 'username', 'user'])),
    folder:finalFolder(object, source, maps, warnings),
    note:scalar(first(object, ['description', 'remark', 'note', 'remarks'])), authType,
  }
  const execEnabled = monitorValue(object)
  if (execEnabled !== undefined) fields.execEnabled = execEnabled
  return { source, line:1, fields, warnings, ...(authType === 'privateKey' ? { needsKey:true } : {}) }
}

/** Parse only explicitly supplied bytes. Never open paths, execute content or access credential fields. */
export function parseClientSessions(files, format) {
  if (!['xshell', 'finalshell'].includes(format)) throw new ImportError('INVALID_IMPORT', '请选择支持的客户端格式', 400)
  if (!Array.isArray(files) || files.length > 20001) throw new ImportError('INVALID_IMPORT', '导入文件列表无效或文件数量过多', 400)
  let total = 0
  const paths = new Set()
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || file.path.length > 1024 || /[\u0000-\u001f\u007f\\:\u202a-\u202e\u2066-\u2069]/u.test(file.path) || file.path.split('/').some(part => !part || part === '.' || part === '..') || !Buffer.isBuffer(file.bytes) || paths.has(file.path)) throw new ImportError('INVALID_IMPORT', '导入文件路径或内容无效', 400)
    paths.add(file.path)
    total += file.bytes.length
    if (total > BYTE_LIMIT) throw new ImportError('IMPORT_TOO_LARGE', '本次导入文件合计不能超过 10 MiB', 413)
  }
  const maps = format === 'finalshell' ? readFolderMap(files) : null
  const result = { format, rows:[], ignoredColumnCount:0, secretColumnCount:0, warnings:maps?.warnings ?? [] }
  for (const file of files) {
    const candidate = format === 'xshell' ? /\.(xsh|xts)$/i.test(file.path) : /_connect_config\.json$/i.test(file.path)
    if (!candidate) continue
    if (result.rows.length >= ROW_LIMIT) { result.rows.push({source:file.path, line:1, invalid:'仅处理前 10000 个会话；此项及后续会话未读取'}); break }
    if (/\.xts$/i.test(file.path)) { result.rows.push({ source:file.path, line:1, invalid:'暂不支持 Xshell .xts 导出容器；请选择原始 .xsh 会话文件' }); continue }
    try {
      const text = decodeImportBytes(file.bytes)
      result.rows.push(format === 'xshell' ? readXshell(text, file.path) : readFinalShell(text, file.path, maps))
    } catch (error) {
      result.rows.push({ source:file.path, line:1, invalid:error instanceof ImportError ? error.message : '会话文件无法解析' })
    }
  }
  return result
}
