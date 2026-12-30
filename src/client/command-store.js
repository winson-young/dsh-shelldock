import { t } from './i18n.js'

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

const LIBRARY = '/commands/library'

function snapshot(response) {
  const library = response?.library
  if (!Number.isSafeInteger(library?.revision) || library.revision < 0 || !Array.isArray(library.commands) || !Array.isArray(library.groups)) {
    throw new Error(t('无法验证命令库版本，请重新读取。'))
  }
  return library
}

export async function saveLibrary(api, baseRevision, { commands, groups }) {
  const result = snapshot(await api(LIBRARY, { method: 'POST', body: { baseRevision, commands, groups } }))
  if (result.revision <= baseRevision) throw new Error(t('命令库没有确认保存，请重新读取。'))
  return result
}

// A zero revision alone permits seeding. Never replace an explicitly emptied library,
// nor use old browser data to resolve a login command after SQLite initialization.
function legacySeed(win) {
  const raw = win.localStorage.getItem(COMMANDS_KEY)
  if (raw !== null) {
    const list = JSON.parse(raw)
    if (!Array.isArray(list) || list.length > 50 || list.some(c => !c || typeof c.name !== 'string' || typeof c.command !== 'string')) {
      throw new Error(t('旧命令库数据不完整，未迁移。'))
    }
  }
  const appendReturn = win.localStorage.getItem(RETURN_KEY) !== 'false'
  return loadCommands(win, true).map(c => ({ ...c, groupId:null, favorite:false, appendReturn, template:false,
    command:c.command.replace(/\r\n?/g, '\n') }))
}

export async function readLibrary(api, win = browser()) {
  const current = snapshot(await api(LIBRARY))
  if (current.revision) return current
  try {
    return await saveLibrary(api, 0, { commands:legacySeed(win), groups:[] })
  } catch (error) {
    // Concurrent first opens may race on revision 0; only trust a committed result.
    const latest = snapshot(await api(LIBRARY))
    if (latest.revision) return latest
    throw Object.assign(new Error(t('无法迁移旧命令库。旧数据仍在本机，未执行命令。') + (error?.code ? ' ' + error.message : '')), { uninitialized:true })
  }
}

export function useCommandLibrary(R, api) {
  const [library, setLibrary] = R.useState(null)
  const [error, setError] = R.useState(null)
  const [reload, setReload] = R.useState(0)
  R.useEffect(() => {
    let live = true
    readLibrary(api).then(value => { if (live) { setLibrary(value); setError(null) } },
      err => { if (live) setError(err) })
    return () => { live = false }
  }, [api, reload])
  async function save(next) {
    try {
      const result = await saveLibrary(api, library?.revision ?? 0, next)
      setLibrary(result); setError(null)
    } catch (err) { setError(err); throw err }
  }
  return { library, save, error, refresh:() => setReload(n => n + 1) }
}
