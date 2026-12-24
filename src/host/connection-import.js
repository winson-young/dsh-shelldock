/** Delimited/JSON connection metadata import. Secret columns are discarded before previews or storage. */
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024
export const MAX_IMPORT_ROWS = 2000
export class ImportError extends Error { constructor(code, message, status = 400, details = undefined) { super(message); this.name = 'ImportError'; this.code = code; this.status = status; if (details !== undefined) this.details = details } }
const reject = (code, message, status = 422, details) => { throw new ImportError(code, message, status, details) }
const normHeader = value => String(value).trim().replace(/^\uFEFF/, '').toLowerCase().replace(/[\s_-]+/g, '')
const canonical = new Map([
  ['name', ['name', 'title', 'label', '名称', '主机名', '主机名称', '别名', '连接名称']],
  ['address', ['address', 'host', 'hostname', 'ip', '地址', '主机', '主机地址', 'ip地址']],
  ['port', ['port', '端口']],
  ['username', ['username', 'user', '用户名', '用户', '登录用户']],
  ['note', ['note', 'notes', 'description', 'remark', 'remarks', '备注', '描述']],
  ['folder', ['folder', 'group', 'folderpath', 'grouppath', '文件夹', '分组', '分组路径', '目录']],
  ['authType', ['authtype', 'auth', '认证方式', '认证类型']],
  ['privateKeyPath', ['privatekeypath', 'identityfile', 'identityfilepath', 'keypath', '私钥路径', '私钥文件', '私钥文件路径']],
])
const SECRET_HEADERS = new Set(['password', 'passwd', 'pwd', 'passphrase', 'secret', 'privatekey', '密码', '密码明文', '口令', '私钥', '私钥内容', '私钥口令'])
const columnFor = header => { const key = normHeader(header); for (const [name, aliases] of canonical) if (aliases.includes(key)) return name; return null }
const isSecretHeader = header => SECRET_HEADERS.has(normHeader(header))
function parseDelimited(text, delimiter) {
  const rows = []; let row = [], field = '', inQuotes = false, closed = false, line = 1, rowLine = 1; let touched = false
  const finishRow = () => { row.push(field); if (row.some(cell => cell.trim() !== '')) rows.push({ line: rowLine, cells: row }); row = []; field = ''; closed = false; touched = false }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else { inQuotes = false; closed = true } } else { field += ch; if (ch === '\r' || ch === '\n') { if (ch === '\r' && text[i + 1] === '\n') { field += '\n'; i++ } line++ } } continue }
    if (ch === '"' && field === '' && !touched) { inQuotes = true; touched = true; continue }
    if (closed) { if (ch === delimiter) { row.push(field); field = ''; closed = false; touched = false; continue } if (ch === '\r' || ch === '\n') { if (ch === '\r' && text[i + 1] === '\n') i++; finishRow(); line++; rowLine = line; continue } reject('IMPORT_PARSE_ERROR', `第 ${line} 行引号字段后有多余字符；文件未导入`) }
    if (ch === delimiter) { row.push(field); field = ''; touched = false; continue }
    if (ch === '\r' || ch === '\n') { if (ch === '\r' && text[i + 1] === '\n') i++; finishRow(); line++; rowLine = line; continue }
    field += ch; touched = touched || ch.trim() !== ''
  }
  if (inQuotes) reject('IMPORT_PARSE_ERROR', `第 ${rowLine} 行有未闭合的引号；文件未导入`)
  if (field !== '' || row.length || touched || closed) finishRow()
  return rows
}
function parseJson(text) {
  let parsed; try { parsed = JSON.parse(text) } catch { reject('IMPORT_PARSE_ERROR', 'JSON 无法解析；文件未导入') }
  const values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray(parsed.hosts) ? parsed.hosts : null
  if (!values) reject('IMPORT_PARSE_ERROR', 'JSON 必须是连接数组，或含 hosts 数组的对象；文件未导入')
  if (!values.length) reject('IMPORT_EMPTY', '文件没有可导入的连接', 400)
  if (values.length > MAX_IMPORT_ROWS) reject('IMPORT_TOO_MANY_ROWS', `一次最多导入 ${MAX_IMPORT_ROWS} 条连接；请拆分文件`, 413, { maxRows: MAX_IMPORT_ROWS })
  const ignored = new Set(); const notedSecret = new Set(); let secretCount = 0; const rows = []
  values.forEach((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { rows.push({ line: index + 1, invalid: '该行不是连接对象' }); return }
    const fields = {}; const seen = new Set()
    for (const [key, raw] of Object.entries(value)) {
      const name = columnFor(key)
      if (!name) { if (isSecretHeader(key)) { secretCount++; notedSecret.add(normHeader(key)) } else ignored.add(key); continue }
      if (seen.has(name)) { rows.push({ line: index + 1, invalid: '同一字段出现多次；请只保留一列' }); return }
      seen.add(name)
      if (raw !== null && raw !== undefined && typeof raw === 'object') { rows.push({ line: index + 1, invalid: '连接字段必须是文本或数字，不能是嵌套对象' }); return }
      if (typeof raw === 'boolean') { rows.push({ line: index + 1, invalid: '连接字段类型无效' }); return }
      fields[name] = raw === null || raw === undefined ? '' : String(raw)
    }
    rows.push({ line: index + 1, fields })
  })
  return { format: 'json', rows, ignoredColumnCount: ignored.size, secretColumnCount: secretCount }
}
/** Pure parser: never consults storage, and returns canonical metadata only (never cell values from ignored/secret columns). */
export function parseImportText(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) reject('INVALID_IMPORT', '导入请求必须包含文件和文本', 400)
  const { filename, text } = raw
  if (typeof filename !== 'string' || !filename.trim() || filename.length > 255 || /[\\/\x00-\x1f\x7f]/.test(filename)) reject('INVALID_IMPORT', '请选择有效的文件名', 400)
  if (typeof text !== 'string') reject('INVALID_IMPORT', '导入文件必须按文本读取', 400)
  if (!text.trim()) reject('IMPORT_EMPTY', '文件没有可导入的内容', 400)
  if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) reject('IMPORT_TOO_LARGE', '导入文件超过 2 MiB 上限；本次未读取到目录', 413, { maxBytes: MAX_IMPORT_BYTES })
  const name = filename.toLowerCase(), trimmed = text.replace(/^\uFEFF/, '').trimStart()
  if (name.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) return parseJson(text.replace(/^\uFEFF/, ''))
  const firstLine = trimmed.split(/\r?\n|\r/, 1)[0] || ''
  const delimiter = name.endsWith('.tsv') || name.endsWith('.tab') ? '\t' : (name.endsWith('.txt') && firstLine.includes('\t') ? '\t' : ',')
  const records = parseDelimited(text.replace(/^\uFEFF/, ''), delimiter)
  if (!records.length) reject('IMPORT_EMPTY', '文件没有可导入的表头', 400)
  const header = records[0].cells; if (header.length > 64) reject('IMPORT_FORMAT_ERROR', '表头列数超过 64 列上限；文件未导入')
  const indexes = new Map(); const seen = new Set(); let ignoredColumnCount = 0, secretColumnCount = 0
  header.forEach((cell, column) => { const field = columnFor(cell); if (!field) { if (isSecretHeader(cell)) secretColumnCount++; else ignoredColumnCount++; return } if (seen.has(field)) reject('IMPORT_FORMAT_ERROR', '表头包含重复字段；请只保留一列', 422); seen.add(field); indexes.set(field, column) })
  for (const [field, label] of [['name', '连接名称'], ['address', '地址'], ['username', '用户名']]) if (!seen.has(field)) reject('IMPORT_FORMAT_ERROR', `表头缺少必填列：${label}`, 422)
  const data = records.slice(1); if (!data.length) reject('IMPORT_EMPTY', '文件只有表头，没有可导入的连接', 400)
  if (data.length > MAX_IMPORT_ROWS) reject('IMPORT_TOO_MANY_ROWS', `一次最多导入 ${MAX_IMPORT_ROWS} 条连接；请拆分文件`, 413, { maxRows: MAX_IMPORT_ROWS })
  const rows = data.map(record => { const fields = {}; for (const [field, column] of indexes) fields[field] = record.cells[column] ?? ''; return { line: record.line, fields, ...(record.cells.length > header.length ? { invalid: '该行的列数超过表头列数' } : {}) } })
  return { format: delimiter === '\t' ? 'tsv' : 'csv', rows, ignoredColumnCount, secretColumnCount }
}
export function parseFolderPath(value) {
  const raw = String(value ?? '').trim(); if (!raw) return []
  if (raw.includes('\\')) reject('INVALID_FOLDER', '文件夹路径请使用 / 分层，不支持反斜杠')
  const parts = raw.split('/').map(part => part.trim())
  if (parts.length > 16 || raw.length > 1024) reject('INVALID_FOLDER', '文件夹路径最多 16 层、1024 个字符')
  for (const part of parts) { if (!part || part === '.' || part === '..') reject('INVALID_FOLDER', '文件夹路径不能含空层级、点或双点'); if (part.length > 120) reject('INVALID_FOLDER', '文件夹名称不能超过 120 个字符'); if ([...part].some(ch => { const n = ch.codePointAt(0); return n < 32 || n === 127 })) reject('INVALID_FOLDER', '文件夹名称包含控制字符') }
  return parts
}
export function readAuthType(value) { const key = String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, ''); if (!key || key === 'password' || key === '密码' || key === '口令') return 'password'; if (key === 'privatekey' || key === '私钥' || key === '私钥文件') return 'privateKey'; return String(value ?? '') }
