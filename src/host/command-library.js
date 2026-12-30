import { scanSecrets } from './storage-secrets.js'

export const COMMAND_DRAFT_MAX_BYTES = 1024 * 1024
export const COMMAND_LIBRARY_BODY_BYTES = 4 * 1024 * 1024
// Allow escaped JSON transport without reducing the decoded draft byte budget.
export const COMMAND_DRAFT_BODY_BYTES = 6 * COMMAND_DRAFT_MAX_BYTES + 65536
const ID = /^[a-zA-Z0-9_-]{1,80}$/
const INVALID_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\ufffd]/u
const REFERENCE = /\{\{[\p{L}_][\p{L}\p{N}_-]{0,39}\}\}|\$\{[a-zA-Z_][a-zA-Z0-9_]*\}|\$[a-zA-Z_][a-zA-Z0-9_]*/gu
const CREDENTIAL = /(?:password|passwd|passphrase|secret|(?:refresh[_-]?|auth[_-]?)?token|(?:api|access|private|auth)[_-]?key|pwd|pass|auth|key|authorization|cookie|密码|口令|令牌|密钥)/i
const TOKEN_SHAPE = /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-zA-Z0-9_-]{8,}|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/
const SCHEMA = "CREATE TABLE IF NOT EXISTS command_documents (kind TEXT PRIMARY KEY CHECK(kind IN ('library','draft')), revision INTEGER NOT NULL CHECK(revision>=0), value_json TEXT NOT NULL)"
const initial = kind => kind === 'library' ? { commands: [], groups: [] } : { text: '', appendReturn: true, removeSent: false }

class CommandStoreError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; if (details) this.details = details }
}
function fail(status, code, message, details) { throw new CommandStoreError(status, code, message, details) }
const invalid = () => fail(400, 'INVALID_COMMAND_DATA', '命令库或草稿数据无效')
const corrupt = () => fail(422, 'COMMAND_DATA_CORRUPT', '命令库或草稿存档损坏，已停止读取和保存；请从有效备份恢复')
function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid()
}
function revision(value) { if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) invalid() }
function boolean(value) { if (typeof value !== 'boolean') invalid(); return value }

// History is single-line and 4 KiB. Reuse its common secret scanner here,
// adding short passwords and CLI argument checks. Never return matched text.
function noSecrets(text) {
  const secret = () => fail(400, 'COMMAND_SECRET_DETECTED', '命令内容疑似包含凭据，请改用参数占位符或环境变量后再保存')
  const masked = text.replace(REFERENCE, reference => {
    if (!scanSecrets(reference).clean || TOKEN_SHAPE.test(reference)) secret()
    return '[REDACTED]'
  })
  if (!scanSecrets(masked).clean || TOKEN_SHAPE.test(masked)) secret()
  const safeValue = value => /^\[REDACTED\]$/.test(value)
  const values = /(?<![\w-])([\w-]+|密码|口令|令牌|密钥)["']?\s*[:=]\s*["']?([^\s"',;]+)/g
  for (const match of masked.matchAll(values)) {
    if (!CREDENTIAL.test(match[1])) continue
    if (/^authorization$/i.test(match[1]) && /^(?:Bearer|Basic)$/i.test(match[2])) continue
    if (!safeValue(match[2])) secret()
  }
  const argumentsWithSecrets = /(?:--(?:password|passwd|passphrase|secret|token|api-key|access-key|private-key|auth|key|user|cookie)\s+|\b(?:Bearer|Basic)\s+)["']?([^\s"',;]+)/gi
  for (const match of masked.matchAll(argumentsWithSecrets)) if (!safeValue(match[1])) secret()
  if (/\b(?:sshpass|chpasswd)\b|\bsudo\s+-[a-zA-Z]*S\b/.test(masked)) secret()
  for (const line of masked.split('\n')) {
    if ((/\b(?:mysql|mysqldump|mariadb|docker\s+login)\b/.test(line) && /\s-p\S/.test(line)) ||
        (/\bcurl\b/.test(line) && /\s-[a-z]*[ub]\s*\S/.test(line)) ||
        (/\bredis-cli\b/.test(line) && /\s-a\s*\S/.test(line))) secret()
  }
}
function text(value, max, multiline = false, normalize = true) {
  if (typeof value !== 'string' || value.length > max) invalid()
  if (normalize && multiline) value = value.replace(/\r\n?/g, '\n')
  if (INVALID_TEXT.test(multiline ? value.replace(/[\n\t]/g, '') : value)) invalid()
  noSecrets(value)
  return value
}
function id(value) { if (typeof value !== 'string' || !ID.test(value)) invalid(); noSecrets(value); return value }
function library(value, normalize) {
  object(value, ['commands', 'groups'])
  if (!Array.isArray(value.commands) || value.commands.length > 500 || !Array.isArray(value.groups) || value.groups.length > 100) invalid()
  const groupIds = new Set(), commandIds = new Set()
  const groups = value.groups.map(group => {
    object(group, ['id', 'name'])
    const out = { id: id(group.id), name: text(group.name, 60) }
    if (!out.name.trim() || out.id === 'all' || out.id === 'ungrouped' || groupIds.has(out.id)) invalid()
    groupIds.add(out.id); return out
  })
  const commands = value.commands.map(command => {
    object(command, ['id', 'name', 'command', 'groupId', 'favorite', 'appendReturn', 'builtin', 'template'])
    const out = { id: id(command.id), name: text(command.name, 120), command: text(command.command, 16384, true, normalize),
      groupId: command.groupId, favorite: boolean(command.favorite), appendReturn: boolean(command.appendReturn), template: boolean(command.template) }
    if (!out.command.trim() || commandIds.has(out.id) || (out.groupId !== null && !groupIds.has(out.groupId))) invalid()
    commandIds.add(out.id)
    if (Object.hasOwn(command, 'builtin')) out.builtin = boolean(command.builtin)
    return out
  })
  const out = { commands, groups }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > COMMAND_LIBRARY_BODY_BYTES) fail(413, 'COMMAND_LIBRARY_TOO_LARGE', '命令库最多保存 4 MiB JSON 数据；内容未保存，也未截断')
  return out
}
function draft(value, normalize) {
  object(value, ['text', 'appendReturn', 'removeSent'])
  if (typeof value.text !== 'string') invalid()
  if (Buffer.byteLength(value.text, 'utf8') > COMMAND_DRAFT_MAX_BYTES) fail(413, 'COMMAND_DRAFT_TOO_LARGE', '共享草稿最多保存 1 MiB UTF-8 文本；内容未保存，也未截断')
  return { text: text(value.text, COMMAND_DRAFT_MAX_BYTES, true, normalize), appendReturn: boolean(value.appendReturn), removeSent: boolean(value.removeSent) }
}
const validate = (kind, value, normalize) => kind === 'library' ? library(value, normalize) : draft(value, normalize)

export function createCommandLibraryService(store) {
  let ready = false
  const guarded = fn => {
    try { return fn() } catch (error) {
      if (error instanceof CommandStoreError) throw error
      if (error?.code === 'STORE_CLOSED') fail(503, 'STORE_CLOSED', 'SQLite 存档已关闭')
      if ([5, 6].includes(error?.errcode & 0xff) || error?.code === 'STORE_BUSY') fail(503, 'STORE_BUSY', '本地存档正忙，请稍后重试；本次修改未提交')
      // Database errors may contain trigger messages or malformed private values.
      // Do not retain their message, stack or cause in the public/loggable error.
      fail(500, 'COMMAND_STORE_FAILED', '命令库或草稿操作失败；请重新载入核对当前状态')
    }
  }
  function ensureReady() {
    store.assertOpen()
    if (ready) return
    store._tx(() => {
      const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='command_documents'").get()
      store.db.exec(SCHEMA)
      if (!exists) {
        const insert = store.db.prepare('INSERT INTO command_documents(kind,revision,value_json) VALUES(?,0,?)')
        for (const kind of ['library', 'draft']) insert.run(kind, JSON.stringify(initial(kind)))
      }
    }, 'commands-init')
    ready = true
  }
  function snapshot(kind) {
    // Read bytes so SQLite text conversion cannot hide a tail after embedded NUL.
    const max = kind === 'library' ? COMMAND_LIBRARY_BODY_BYTES : COMMAND_DRAFT_BODY_BYTES
    const row = store.db.prepare('SELECT revision, CASE WHEN length(CAST(value_json AS BLOB))<=? THEN CAST(value_json AS BLOB) END AS bytes FROM command_documents WHERE kind=?').get(max, kind)
    try {
      if (!row || !(row.bytes instanceof Uint8Array)) corrupt()
      revision(row.revision)
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(row.bytes)
      const value = validate(kind, JSON.parse(raw), false)
      if (row.revision === 0 && JSON.stringify(value) !== JSON.stringify(initial(kind))) corrupt()
      return { revision: row.revision, ...value }
    } catch { corrupt() }
  }
  function read(kind) { return guarded(() => { ensureReady(); return snapshot(kind) }) }
  function save(kind, body) {
    return guarded(() => {
      const keys = kind === 'library' ? ['commands', 'groups'] : ['text', 'appendReturn', 'removeSent']
      object(body, ['baseRevision', ...keys]); revision(body.baseRevision)
      const value = validate(kind, Object.fromEntries(keys.map(key => [key, body[key]])), true)
      ensureReady()
      return store._tx(() => {
        const current = snapshot(kind)
        if (body.baseRevision !== current.revision) fail(409, 'REVISION_CONFLICT', '命令库或草稿已在其他窗口更新，请重新载入后再保存', { [kind]: current })
        const next = current.revision + 1
        revision(next)
        const result = store.db.prepare('UPDATE command_documents SET revision=?,value_json=? WHERE kind=? AND revision=?').run(next, JSON.stringify(value), kind, current.revision)
        if (result.changes !== 1) fail(409, 'REVISION_CONFLICT', '命令库或草稿已在其他窗口更新，请重新载入后再保存')
        const saved = snapshot(kind)
        if (saved.revision !== next || JSON.stringify(saved) !== JSON.stringify({ revision: next, ...value })) corrupt()
        return saved
      }, `commands-${kind}-save`)
    })
  }
  return { readLibrary: () => read('library'), saveLibrary: body => save('library', body), readDraft: () => read('draft'), saveDraft: body => save('draft', body) }
}
