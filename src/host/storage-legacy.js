/** Parsers for legacy non-SQLite ShellDock drafts/settings/layout/hosts. Pure parsing; no DB access, never preserves credentials. */
import fs from 'node:fs'
import path from 'node:path'
import { SETTINGS_BY_KEY, sanitizePersistedSettings } from '../shared/settings.js'
import { scanSecrets } from './storage-secrets.js'

export const LEGACY_SOURCE_KINDS = Object.freeze(['settings', 'layout', 'hosts', 'drafts', 'history'])
export const LEGACY_DIR_FILES = Object.freeze([
  { name: 'settings.json', kind: 'settings' },
  { name: 'layout.json', kind: 'layout' },
  { name: 'hosts.json', kind: 'hosts' },
  { name: 'connections.json', kind: 'hosts' },
  { name: 'drafts.json', kind: 'drafts' },
  { name: 'history.json', kind: 'history' },
  { name: 'history.txt', kind: 'history' },
])
export const LEGACY_SOURCE_NAME = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/
const LIMITS = Object.freeze({ sourceBytes: 8 * 1024 * 1024, drafts: 500, draftBytes: 1024 * 1024, historyBytes: 4 * 1024 * 1024, hosts: 5000, foldersDepth: 16 })

export class LegacyImportError extends Error {
  constructor(code, message, status = 422, details = undefined, cause = undefined) {
    super(message, cause ? { cause } : undefined); this.name = 'LegacyImportError'; this.code = code; this.status = status; if (details !== undefined) this.details = details
  }
}

export function isValidLegacySourceName(name) {
  if (typeof name !== 'string' || !name || name.length > 180 || name.includes('\\') || name.startsWith('/')) return false
  return LEGACY_SOURCE_NAME.test(name) && !name.split('/').some(seg => seg === '.' || seg === '..')
}

/** List legacy sources inside a directory. Unknown files are ignored; never reads outside dir. */
export function collectLegacySources(dir) {
  const root = path.resolve(dir); const out = []
  if (!fs.existsSync(root)) return out
  for (const entry of LEGACY_DIR_FILES) {
    const file = path.join(root, entry.name); if (!fs.existsSync(file)) continue
    const stat = fs.statSync(file); if (!stat.isFile()) continue
    out.push({ name: entry.name, kind: entry.kind, bytes: fs.readFileSync(file) })
  }
  const draftsDir = path.join(root, 'drafts')
  if (fs.existsSync(draftsDir) && fs.statSync(draftsDir).isDirectory()) {
    for (const name of fs.readdirSync(draftsDir).filter(n => /\.txt$/i.test(n)).sort()) {
      const file = path.join(draftsDir, name); if (!fs.statSync(file).isFile()) continue
      out.push({ name: 'drafts/' + name, kind: 'drafts', bytes: fs.readFileSync(file) })
    }
  }
  return out
}

function asObject(value, message) { if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LegacyImportError('LEGACY_INVALID_SHAPE', message); return value }

function parseSettings(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch (error) { throw new LegacyImportError('LEGACY_PARSE_ERROR', '旧设置不是有效的 JSON', 422, undefined, error) }
  const raw = asObject(parsed, '旧设置必须是 JSON 对象')
  const source = raw.settings !== null && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : raw
  const { value, warnings } = sanitizePersistedSettings(source)
  const invalidKeys = new Set(warnings.filter(w => w.code === 'INVALID_SETTING').map(w => w.key))
  const values = {}
  for (const key of Object.keys(source)) { if (SETTINGS_BY_KEY.has(key) && !invalidKeys.has(key)) values[key] = value[key] }
  if (Object.keys(source).length > 0 && Object.keys(values).length === 0) throw new LegacyImportError('LEGACY_SETTINGS_EMPTY', '旧设置中没有任何可识别的有效键：' + warnings.map(w => w.code + (w.key ? ':' + w.key : '')).join(', '), 422, { warnings })
  return { kind: 'settings', values, warnings }
}

function parseLayout(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch (error) { throw new LegacyImportError('LEGACY_PARSE_ERROR', '旧布局不是有效的 JSON', 422, undefined, error) }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.layout && typeof parsed.layout === 'object' && !Array.isArray(parsed.layout)) parsed = parsed.layout
  return { kind: 'layout', value: asObject(parsed, '旧布局必须是 JSON 对象') }
}

const SECRET_FIELDS = new Set(['password', 'passwd', 'pwd', 'passphrase', 'secret', 'privatekey', 'private_key', 'privatekeycontent', 'keycontent', 'key_content', 'credential', 'credentials', 'token'])

function normalizeFolder(raw, index) {
  if (raw === undefined || raw === null || raw === '') return []
  if (typeof raw !== 'string') throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机的 folder/folderPath 必须是字符串')
  const trimmed = raw.replace(/\\/g, '/').trim()
  const segments = trimmed.split('/').map(s => s.trim()).filter(Boolean)
  if (segments.length > LIMITS.foldersDepth) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机的文件夹层级过深')
  for (const segment of segments) { if (segment.length > 120 || /[\u0000-\u001f\u007f]/.test(segment)) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机包含无效文件夹名') }
  return segments
}

function normalizeHost(raw, index) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机记录不是对象')
  let secretFieldsDropped = 0
  for (const key of Object.keys(raw)) { if (SECRET_FIELDS.has(key.replace(/[\s_-]/g, '').toLowerCase())) { secretFieldsDropped++; continue } }
  const name = typeof raw.name === 'string' ? raw.name.trim() : typeof raw.label === 'string' ? raw.label.trim() : ''
  if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机缺少有效名称')
  const address = typeof raw.address === 'string' ? raw.address.trim() : typeof raw.host === 'string' ? raw.host.trim() : typeof raw.hostname === 'string' ? raw.hostname.trim() : ''
  if (!address || address.length > 255 || /[\s/\\]/.test(address) || /[\u0000-\u001f\u007f]/.test(address)) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机地址无效')
  const username = typeof raw.username === 'string' ? raw.username.trim() : typeof raw.user === 'string' ? raw.user.trim() : ''
  if (!username || username.length > 128 || /\s/.test(username) || /[\u0000-\u001f\u007f]/.test(username)) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机用户名无效')
  const portRaw = raw.port === undefined || raw.port === null || raw.port === '' ? 22 : Number(raw.port)
  if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机端口无效（1..65535）')
  const authRaw = typeof raw.authType === 'string' ? raw.authType : typeof raw.auth_type === 'string' ? raw.auth_type : typeof raw.auth === 'string' ? raw.auth : ''
  const authKey = authRaw.toLowerCase().replace(/[\s_-]/g, '')
  const privateKeyPathRaw = raw.privateKeyPath ?? raw.private_key_path ?? raw.identityFile ?? raw.identity_file ?? raw.keyPath ?? raw.key_path
  if (privateKeyPathRaw !== undefined && privateKeyPathRaw !== null && typeof privateKeyPathRaw !== 'string') throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机私钥路径字段无效')
  const privateKeyPath = typeof privateKeyPathRaw === 'string' && privateKeyPathRaw.trim() ? privateKeyPathRaw.trim().slice(0, 4096) : null
  const warnings = []
  let authType
  if (authKey === 'privatekey' || authKey === 'key' || authKey === '密钥' || authKey === '私钥') { if (privateKeyPath) authType = 'privateKey'; else { authType = 'password'; warnings.push({ code: 'LEGACY_KEY_PATH_MISSING', message: '第 ' + (index + 1) + ' 台主机声明私钥认证但没有私钥路径，已按密码认证导入' }) } }
  else if (authKey === '' || authKey === 'password' || authKey === 'pwd' || authKey === '密码' || authKey === '口令') authType = 'password'
  else if (authKey === 'agent' || authKey === 'none' || authKey === 'publickey') { authType = privateKeyPath ? 'privateKey' : 'password'; warnings.push({ code: 'LEGACY_AUTH_MAPPED', message: '第 ' + (index + 1) + ' 台主机认证方式 ' + authRaw + ' 已映射为 ' + authType }) }
  else throw new LegacyImportError('LEGACY_HOST_INVALID', '第 ' + (index + 1) + ' 台主机认证方式不受支持：' + String(authRaw).slice(0, 40))
  const note = typeof raw.note === 'string' ? raw.note.slice(0, 4000) : typeof raw.description === 'string' ? raw.description.slice(0, 4000) : ''
  const folder = normalizeFolder(raw.folder ?? raw.folderPath ?? raw.folder_path ?? raw.group, index)
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(raw.id) ? raw.id : undefined
  if (secretFieldsDropped > 0) warnings.push({ code: 'LEGACY_SECRET_DROPPED', message: '第 ' + (index + 1) + ' 台主机包含 ' + secretFieldsDropped + ' 个凭据字段，已丢弃且不导入' })
  return { host: { id, name, address, port: portRaw, username, note, authType, privateKeyPath, folder }, warnings, secretFieldsDropped }
}

function parseHosts(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch (error) { throw new LegacyImportError('LEGACY_PARSE_ERROR', '旧主机清单不是有效的 JSON', 422, undefined, error) }
  let list
  if (Array.isArray(parsed)) list = parsed
  else if (parsed && typeof parsed === 'object') list = Array.isArray(parsed.hosts) ? parsed.hosts : Array.isArray(parsed.connections) ? parsed.connections : null
  if (!list) throw new LegacyImportError('LEGACY_INVALID_SHAPE', '旧主机清单必须是数组或包含 hosts 数组的对象')
  if (list.length > LIMITS.hosts) throw new LegacyImportError('LEGACY_TOO_LARGE', '旧主机清单超过 ' + LIMITS.hosts + ' 条上限')
  const hosts = [], warnings = []; let secretFieldsDropped = 0
  for (let i = 0; i < list.length; i++) { const n = normalizeHost(list[i], i); hosts.push(n.host); warnings.push(...n.warnings); secretFieldsDropped += n.secretFieldsDropped }
  return { kind: 'hosts', hosts, warnings, secretFieldsDropped }
}

function redactDraftText(text) { const scan = scanSecrets(text); return { text: scan.redacted, redactions: scan.total } }

function parseDrafts(text, sourceName) {
  let parsed
  try { parsed = JSON.parse(text) } catch {
    // A plain-text draft file is imported as one draft.
    if (Buffer.byteLength(text, 'utf8') > LIMITS.draftBytes) throw new LegacyImportError('LEGACY_TOO_LARGE', '旧草稿超过单条大小上限')
    const redacted = redactDraftText(text); return { kind: 'drafts', drafts: [{ title: path.basename(sourceName), text: redacted.text }], totalRedactions: redacted.redactions, warnings: redacted.redactions ? [{ code: 'LEGACY_DRAFT_REDACTED', message: '旧草稿包含疑似凭据，导入前已脱敏 ' + redacted.redactions + ' 处' }] : [] }
  }
  let list
  if (Array.isArray(parsed)) list = parsed
  else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.drafts)) list = parsed.drafts
  else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) list = Object.entries(parsed).map(([title, body]) => ({ title, text: body }))
  else throw new LegacyImportError('LEGACY_INVALID_SHAPE', '旧草稿必须是数组、drafts 数组或对象映射')
  if (list.length > LIMITS.drafts) throw new LegacyImportError('LEGACY_TOO_LARGE', '旧草稿数量超过 ' + LIMITS.drafts + ' 条上限')
  const drafts = [], warnings = []; let totalRedactions = 0
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    let title = '', body = item
    if (typeof item === 'string') { title = path.basename(sourceName) + '#' + (i + 1) }
    else if (item && typeof item === 'object' && !Array.isArray(item)) { title = typeof item.title === 'string' ? item.title : typeof item.name === 'string' ? item.name : ''; body = item.text ?? item.content ?? item.body ?? '' }
    else throw new LegacyImportError('LEGACY_INVALID_SHAPE', '第 ' + (i + 1) + ' 条旧草稿格式无效')
    if (typeof body !== 'string') throw new LegacyImportError('LEGACY_INVALID_SHAPE', '第 ' + (i + 1) + ' 条旧草稿正文必须是文本')
    if (Buffer.byteLength(body, 'utf8') > LIMITS.draftBytes) throw new LegacyImportError('LEGACY_TOO_LARGE', '第 ' + (i + 1) + ' 条旧草稿超过单条大小上限')
    const redacted = redactDraftText(body); totalRedactions += redacted.redactions
    drafts.push({ title: title.slice(0, 200), text: redacted.text })
  }
  if (totalRedactions > 0) warnings.push({ code: 'LEGACY_DRAFT_REDACTED', message: '旧草稿包含疑似凭据，导入前已脱敏 ' + totalRedactions + ' 处' })
  return { kind: 'drafts', drafts, totalRedactions, warnings }
}

function parseHistory(text, sourceName) {
  if (Buffer.byteLength(text, 'utf8') > LIMITS.historyBytes) throw new LegacyImportError('LEGACY_TOO_LARGE', '旧命令历史超过大小上限 ' + LIMITS.historyBytes + ' 字节')
  let lines = null
  try {
    const parsed = JSON.parse(text)
    let list = null
    if (Array.isArray(parsed)) list = parsed
    else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.history)) list = parsed.history
    else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.lines)) list = parsed.lines
    if (list) lines = list.map(item => typeof item === 'string' ? item : item && typeof item === 'object' && typeof item.command === 'string' ? item.command : item && typeof item === 'object' && typeof item.text === 'string' ? item.text : item && typeof item === 'object' && typeof item.line === 'string' ? item.line : (() => { throw new LegacyImportError('LEGACY_INVALID_SHAPE', '旧命令历史包含无效条目') })())
    else if (!/^\s*[\[{]/.test(text)) lines = null
    else throw new LegacyImportError('LEGACY_INVALID_SHAPE', '旧命令历史 JSON 结构无效')
  } catch (error) { if (error instanceof LegacyImportError) throw error; lines = null }
  const body = lines ? lines.join('\n') + (lines.length ? '\n' : '') : text
  const redacted = scanSecrets(body)
  return { kind: 'history', text: redacted.redacted, totalRedactions: redacted.total, warnings: redacted.total ? [{ code: 'LEGACY_HISTORY_REDACTED', message: '旧命令历史包含疑似凭据，导入前已脱敏 ' + redacted.total + ' 处' }] : [] }
}

/** Parse one legacy source. Throws LegacyImportError with a non-secret reason. */
export function parseLegacySource(kind, text, name = 'source') {
  if (typeof text !== 'string') throw new LegacyImportError('LEGACY_INVALID_SOURCE', '旧数据源必须是文本')
  if (Buffer.byteLength(text, 'utf8') > LIMITS.sourceBytes) throw new LegacyImportError('LEGACY_TOO_LARGE', '旧数据源超过 ' + LIMITS.sourceBytes + ' 字节上限：' + name)
  if (kind === 'settings') return parseSettings(text)
  if (kind === 'layout') return parseLayout(text)
  if (kind === 'hosts') return parseHosts(text)
  if (kind === 'drafts') return parseDrafts(text, name)
  if (kind === 'history') return parseHistory(text, name)
  throw new LegacyImportError('LEGACY_UNKNOWN_KIND', '不支持的旧数据源类型：' + String(kind))
}
