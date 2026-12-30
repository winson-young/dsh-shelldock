import { isIP } from 'node:net'
import { ImportError } from './connection-import.js'
import { decodeImportBytes } from './import-source.js'

const MAX_BYTES = 10 * 1024 * 1024
const MAX_ROWS = 10000
const MAX_COLUMNS = 256
const MAX_CELL = 65536
const normalize = value => value.trim().toLowerCase().replace(/[\s_-]+/g, '')
const aliases = new Map()
for (const [field, names] of Object.entries({
  name: ['name', 'label', 'title', '名称', '别名', '连接名称', '主机名称', '主机名'],
  address: ['host', 'hostname', 'address', 'ip', '主机', '地址', '主机地址', 'ip地址'],
  port: ['port', '端口'],
  username: ['user', 'username', 'login', '用户', '用户名', '登录用户'],
  password: ['password', 'passwd', 'pwd', '密码', '密码明文'],
  privateKeyPath: ['key', 'privatekey', 'identityfile', 'identityfilepath', 'privatekeypath', 'keypath', '私钥', '私钥路径', '私钥文件', '私钥文件路径'],
  folder: ['folder', 'group', 'folderpath', 'grouppath', '文件夹', '分组', '分组路径', '目录'],
  note: ['notes', 'note', 'description', 'remark', 'remarks', '备注', '描述', '说明'],
  authType: ['auth', 'authtype', 'authentication', '认证', '认证方式', '认证类型'],
  protocol: ['protocol', '协议'],
})) for (const name of names) aliases.set(name, field)
const secrets = new Set(['passphrase', 'keypassphrase', 'privatekeypassphrase', 'secret', 'token', '口令', '私钥口令', '私钥密码', '私钥内容', 'privatekeycontent'])
const controls = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/
const fail = (code, message, status = 422) => { throw new ImportError(code, message, status) }

// Yield only a bounded record at a time; source line numbers count physical lines.
function* records(text, delimiter, startLine = 1) {
  let cells = [], cell = '', quoted = false, closed = false, line = startLine, rowLine = line
  let invalid = '', touched = false, nonempty = false
  const append = ch => {
    if (ch.trim()) nonempty = true
    if (cell.length < MAX_CELL) cell += ch
    else invalid ||= '单元格超过 65536 字符上限'
  }
  const push = () => {
    if (cells.length < MAX_COLUMNS) cells.push(cell)
    else invalid ||= '表格超过 256 列上限'
    cell = ''; closed = false; touched = false
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { append('"'); i++ }
        else { quoted = false; closed = true }
      } else {
        append(ch)
        if (ch === '\r' || ch === '\n') {
          if (ch === '\r' && text[i + 1] === '\n') { append('\n'); i++ }
          line++
        }
      }
      continue
    }
    if (ch === delimiter) { push(); continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      push()
      yield { cells, line: rowLine, invalid, empty: !nonempty && !invalid }
      cells = []; cell = ''; invalid = ''; nonempty = false; line++; rowLine = line
      continue
    }
    if (closed) { if (!/[ \t]/.test(ch)) invalid ||= '引号字段后有多余字符'; continue }
    if (ch === '"') {
      if (!touched && !cell.trim()) { cell = ''; quoted = true; touched = true }
      else { invalid ||= '字段中的引号格式无效'; append(ch) }
      continue
    }
    append(ch); touched ||= Boolean(ch.trim())
  }
  if (quoted) invalid ||= '该行有未闭合的引号'
  if (cell || cells.length || touched || closed || invalid) {
    push(); yield { cells, line: rowLine, invalid, empty: !nonempty && !invalid }
  }
}

function chooseDelimiter(text, startLine) {
  let best = null
  for (const delimiter of [',', ';', '\t']) {
    let score = 0, firstWidth = 0
    for (const row of records(text, delimiter, startLine)) {
      if (row.line > 10) break
      if (!firstWidth && !row.empty) firstWidth = row.cells.length
      if (row.invalid) continue
      const columns = row.cells.map(cell => aliases.get(normalize(cell)))
      if (columns.includes('address')) score = Math.max(score, columns.filter(Boolean).length)
    }
    if (!best || score > best.score || (score === best.score && firstWidth > best.firstWidth)) best = { delimiter, score, firstWidth }
  }
  return best.delimiter
}

function parseAddress(raw, user, portCell) {
  let address = raw, username = user, embeddedPort = ''
  const at = address.indexOf('@')
  if (at >= 0) {
    if (at === 0 || address.indexOf('@', at + 1) >= 0) return null
    const embeddedUser = address.slice(0, at)
    if (controls.test(embeddedUser) || /[\s@/:\\]/.test(embeddedUser)) return null
    if (!username) username = embeddedUser
    address = address.slice(at + 1)
  }
  if (address.startsWith('[')) {
    const bracket = /^\[([^\[\]]+)\](?::([^:]+))?$/.exec(address)
    if (!bracket || isIP(bracket[1]) !== 6) return null
    address = bracket[1]; embeddedPort = bracket[2] || ''
  } else if ((address.match(/:/g) || []).length === 1) {
    const split = address.lastIndexOf(':')
    embeddedPort = address.slice(split + 1); address = address.slice(0, split)
    if (!embeddedPort) return null
  }
  if (!address || address.length > 253 || controls.test(address) || /[\s/@\[\]\\]/.test(address)) return null
  if (!isIP(address)) {
    if (address.includes(':') || /^\d+(?:\.\d+)*$/.test(address)) return null
    if (!address.replace(/\.$/, '').split('.').every(part => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(part))) return null
  }
  const portText = portCell || embeddedPort || '22'
  if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) return null
  if (username.length > 128 || controls.test(username) || /[\s@/:\\]/.test(username)) return null
  return { address, username, port: Number(portText) }
}

function convertRecord(record, indexes, source) {
  const row = { source, line: record.line }
  const get = field => (record.cells[indexes.get(field)] ?? '').trim()
  const protocol = normalize(get('protocol'))
  if (protocol && !['ssh', 'ssh1', 'ssh2'].includes(protocol)) return { ...row, skip: '非 SSH 协议已跳过' }
  if (!get('address')) return { ...row, invalid: '该行缺少主机地址' }
  const target = parseAddress(get('address'), get('username'), get('port'))
  if (!target) return { ...row, invalid: '主机地址、端口或用户名无效' }
  const name = get('name') || target.address
  const note = get('note')
  if (name.length > 120 || controls.test(name) || note.length > 4096 || /[\x00\x7f\u202a-\u202e\u2066-\u2069]/.test(note)) return { ...row, invalid: '名称或备注格式无效' }
  const folder = get('folder').replace(/\\/g, '/').split('/').map(part => part.trim())
  if (get('folder') && (folder.length > 16 || folder.join('/').length > 1024 || folder.some(part => !part || part === '.' || part === '..' || part.length > 120 || controls.test(part)))) return { ...row, invalid: '文件夹路径无效' }
  const key = get('privateKeyPath'), auth = normalize(get('authType'))
  if (auth && !['password', '密码', '口令', 'privatekey', 'publickey', 'key', '私钥', '私钥文件', '公钥'].includes(auth)) return { ...row, invalid: '认证方式无效' }
  // A key column denotes a path, never key material; do not probe the filesystem.
  if (key && (key.length > 2048 || controls.test(key) || /-----BEGIN|-----END|^(?:ssh-|ecdsa-|PuTTY-User-Key-File:)|^[A-Za-z0-9+/=]{128,}$/i.test(key))) return { ...row, invalid: '私钥列只能填写文件路径，不能填写私钥内容' }
  const privateKey = Boolean(key) || ['privatekey', 'publickey', 'key', '私钥', '私钥文件', '公钥'].includes(auth)
  row.fields = { name, ...target, folder: folder.join('/'), note, authType: privateKey ? 'privateKey' : 'password' }
  if (privateKey) {
    if (key) row.fields.privateKeyPath = key
    row.needsKey = true
    row.warnings = ['私钥文件尚未读取，导入后需重新选择；该行密码已忽略']
  }
  return row
}

/** Parse only explicitly supplied in-memory text tables. Passwords leave solely via onPassword. */
export function parseTables(files, { onPassword } = {}) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_ROWS) fail('INVALID_IMPORT', '请选择 1 至 10000 个文本表格文件', 400)
  if (onPassword !== undefined && typeof onPassword !== 'function') fail('INVALID_IMPORT', '密码接收方式无效', 400)
  let bytes = 0
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || !file.path || file.path.length > 1024 || controls.test(file.path) || /^(?:[\\/]|[a-z]:)/i.test(file.path) || file.path.replace(/\\/g, '/').split('/').some(part => !part || part === '.' || part === '..') || !Buffer.isBuffer(file.bytes)) fail('INVALID_IMPORT', '导入文件路径或内容无效', 400)
    bytes += file.bytes.length
    if (bytes > MAX_BYTES) fail('IMPORT_TOO_LARGE', '导入文件总大小超过 10 MiB 上限', 413)
  }
  const result = { format: 'table', rows: [], ignoredColumnCount: 0, secretColumnCount: 0, warnings: [] }
  for (const file of files) {
    const source = file.path.replace(/\\/g, '/')
    if (result.rows.length >= MAX_ROWS) { result.rows.push({ source, line: 1, invalid: '超过 10000 行上限；本行及后续内容未读取' }); return result }
    if (/\.(?:xlsx?|xlsm|xlsb|ods)$/i.test(source)) { result.rows.push({ source, line: 1, invalid: '此解析器仅支持文本表格，请另存为 CSV 或 TSV' }); continue }
    let text = decodeImportBytes(file.bytes).replace(/^\uFEFF/, ''), startLine = 1
    let delimiter
    const separator = /^sep=([^\r\n]*)(?:\r\n|\n|\r|$)/i.exec(text)
    if (separator) {
      if (!['\t', ';', ','].includes(separator[1])) { result.rows.push({ source, line: 1, invalid: 'sep= 仅支持逗号、分号或 Tab 分隔符' }); continue }
      delimiter = separator[1]; text = text.slice(separator[0].length); startLine++
    } else delimiter = chooseDelimiter(text, startLine)
    let header = null, indexes = null, headerError = ''
    for (const record of records(text, delimiter, startLine)) {
      if (!header) {
        if (record.line > 10) break
        if (record.invalid || record.empty || !record.cells.some(cell => aliases.get(normalize(cell)) === 'address')) continue
        header = record; indexes = new Map()
        for (let column = 0; column < header.cells.length; column++) {
          const normalized = normalize(header.cells[column]), field = aliases.get(normalized)
          if (secrets.has(normalized)) { result.secretColumnCount++; if (!result.warnings.includes('已忽略口令、令牌及私钥内容等秘密列')) result.warnings.push('已忽略口令、令牌及私钥内容等秘密列'); continue }
          if (!field) { result.ignoredColumnCount++; continue }
          if (field === 'password') result.secretColumnCount++
          if (indexes.has(field)) headerError = '表头包含重复字段；请只保留一列'
          indexes.set(field, column)
        }
        if (headerError) { result.rows.push({ source, line: header.line, invalid: headerError }); break }
        continue
      }
      if (record.empty) continue
      if (result.rows.length >= MAX_ROWS) { result.rows.push({ source, line: record.line, invalid: '超过 10000 行上限；本行及后续内容未读取' }); return result }
      if (record.invalid || record.cells.length > header.cells.length) { result.rows.push({ source, line: record.line, invalid: record.invalid || '该行的列数超过表头列数' }); continue }
      if (record.cells.length === header.cells.length && record.cells.every((cell, index) => normalize(cell) === normalize(header.cells[index]))) { result.rows.push({ source, line: record.line, skip: '重复表头已跳过' }); continue }
      const row = convertRecord(record, indexes, source)
      result.rows.push(row)
      if (row.fields?.authType === 'password' && indexes.has('password')) {
        const password = record.cells[indexes.get('password')] ?? ''
        if (password !== '') {
          if (onPassword) onPassword(row, password)
          else { row.warnings = ['未配置密码接收方式，密码已忽略'] }
        }
      }
    }
    if (!header) result.rows.push({ source, line: 1, invalid: '前十行未找到主机列表头；请使用 host、hostname、address、ip 或主机列' })
  }
  return result
}
