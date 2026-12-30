import { t } from './i18n.js'
import { inspectInput } from './input-review.js'

export const COMMANDS_KEY = 'shelldock.quickCommands.v1'
export const RETURN_KEY = 'shelldock.commandReturn.v1'
const CHANGED = 'shelldock-command-library'
const ID = /^[a-zA-Z0-9_-]{1,80}$/
export const DEFAULT_COMMANDS = Object.freeze([
  { id:'builtin-system', name:'系统信息', command:'uname -a', builtin:true },
  { id:'builtin-disk', name:'磁盘使用', command:'df -h', builtin:true },
  { id:'builtin-memory', name:'内存概览', command:'free -m', builtin:true },
  { id:'builtin-user', name:'当前用户', command:'whoami', builtin:true },
])
const browser = () => typeof window === 'undefined' ? null : window
const freshId = () => globalThis.crypto.randomUUID()
const changed = win => win?.dispatchEvent?.(new Event(CHANGED))

// Read the latest storage on every use. Never resolve a deleted ID by name/index.
export function loadCommands(win = browser(), strict = false) {
  try {
    if (!win?.localStorage) { if (strict) throw new Error('storage unavailable'); return DEFAULT_COMMANDS.map(c => ({...c})) }
    const text = win.localStorage.getItem(COMMANDS_KEY)
    if (text === null) return DEFAULT_COMMANDS.map(c => ({ ...c }))
    const raw = JSON.parse(text)
    if (!Array.isArray(raw)) throw new Error('invalid library')
    const seen = new Set(); let migrated = false
    const commands = raw.filter(c => c && typeof c.name === 'string' && typeof c.command === 'string').slice(0, 50).map(c => {
      let id = c.id
      if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) { id = freshId(); migrated = true }
      seen.add(id)
      return { id, name:c.name, command:c.command, ...(c.builtin === true ? { builtin:true } : {}) }
    })
    // Persist assigned IDs before offering them for host references; if persistence
    // fails, strict login lookup must fail instead of inventing a transient identity.
    if (migrated) win.localStorage.setItem(COMMANDS_KEY, JSON.stringify(commands))
    return commands
  } catch {
    if (strict) throw new Error(t('无法读取本机快捷命令，登录命令未发送。'))
    return []
  }
}
export function saveCommands(commands, win = browser()) {
  if (!win?.localStorage) throw new Error(t('无法保存本机快捷命令。'))
  const ids = new Set()
  const next = commands.slice(0, 50).map(command => {
    const id = command.id || freshId()
    if (typeof id !== 'string' || !ID.test(id) || ids.has(id) || typeof command.name !== 'string' || typeof command.command !== 'string') throw new Error(t('快捷命令数据无效。'))
    ids.add(id)
    return { id, name:command.name, command:command.command, ...(command.builtin === true ? {builtin:true} : {}) }
  })
  win.localStorage.setItem(COMMANDS_KEY, JSON.stringify(next))
  changed(win)
  return next
}
export function loginChoices(win = browser()) {
  return loadCommands(win).map(command => {
    const preset = command.builtin && DEFAULT_COMMANDS.find(c => c.id === command.id && c.name === command.name && c.command === command.command)
    return { id:command.id, name:preset ? t(command.name) : command.name }
  })
}
export function readAppendReturn(win = browser()) {
  try { return win?.localStorage?.getItem(RETURN_KEY) !== 'false' } catch { return true }
}
export function saveAppendReturn(enabled, win = browser()) {
  if (!win?.localStorage) throw new Error(t('无法保存本机快捷命令。'))
  win.localStorage.setItem(RETURN_KEY, String(enabled === true)); changed(win)
}
export function watchCommands(listener, win = browser()) {
  if (!win?.addEventListener) return () => {}
  const onStorage = event => { if (event.key === null || event.key === COMMANDS_KEY || event.key === RETURN_KEY) listener() }
  win.addEventListener('storage', onStorage); win.addEventListener(CHANGED, listener)
  return () => { win.removeEventListener('storage', onStorage); win.removeEventListener(CHANGED, listener) }
}
export function loginPayload(command, appendReturn) {
  if (typeof command !== 'string' || command.length > 2000) return null
  const input = inspectInput(command)
  if (!input || !input.text.trim()) return null
  const enter = String.fromCharCode(13)
  const text = input.text.split(String.fromCharCode(10)).join(enter)
  return appendReturn ? text + (text.endsWith(enter) ? '' : enter) : text.endsWith(enter) ? text.slice(0, -1) : text
}

// The shared state belongs to this SSH session, not its mounted panel or socket.
// Mark before queueing, and never retry uncertain delivery on remount/SSE replay.
export async function runLoginOnce({ state, sessionId, paneId, loginPaneId = 'primary', commandId, write, isCurrent, notify, win = browser() }) {
  if (!state || state.sessionId === sessionId || paneId !== loginPaneId || !isCurrent()) return false
  state.sessionId = sessionId
  state.status = 'skipped'
  if (!commandId) return false
  let source
  try { source = loadCommands(win, true).find(c => c.id === commandId) }
  catch (error) { notify?.(error.message, 'error'); return false }
  if (!source) { notify?.(t('登录命令已删除或不在本机，未自动发送。'), 'warning'); return false }
  const appendReturn = readAppendReturn(win)
  const data = loginPayload(source.command, appendReturn)
  if (!data) { notify?.(t('登录命令为空或包含不支持的字符，未自动发送。'), 'warning'); return false }
  const guard = () => {
    if (!isCurrent()) return false
    try { return loadCommands(win, true).find(c => c.id === commandId)?.command === source.command && readAppendReturn(win) === appendReturn } catch { return false }
  }
  state.status = 'queued'
  try {
    const sent = await write(data, guard)
    state.status = sent ? 'sent' : 'stopped'
    if (!sent && isCurrent()) notify?.(t('登录命令未发送或结果未知，请核对终端后手动执行。'), 'warning')
    return Boolean(sent)
  } catch {
    state.status = 'stopped'
    if (isCurrent()) notify?.(t('登录命令未发送或结果未知，请核对终端后手动执行。'), 'warning')
    return false
  }
}
