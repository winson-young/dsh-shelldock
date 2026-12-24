/** Canonical ShellDock preferences. The browser copy in client.js is tested against this table. */
export const SETTINGS_GROUPS = Object.freeze([
  { id: 'general', title: '通用' },
  { id: 'layout', title: '布局与关闭' },
  { id: 'terminal', title: '终端' },
  { id: 'transfer', title: '传输' },
  { id: 'monitor', title: '网络监控' },
  { id: 'sync', title: '同步' },
])

const rows = [
  ['general.language', 'general', '界面语言', 'zh-CN', ['zh-CN', 'en-US'], 'immediate'],
  ['general.reduceMotion', 'general', '减少动效', false, 'boolean', 'immediate'],
  ['layout.autoSelectNewTab', 'layout', '新会话自动选中标签', true, 'boolean', 'immediate'],
  ['layout.confirmCloseWindow', 'layout', '关闭主窗口前确认活动会话', true, 'boolean', 'immediate'],
  ['layout.confirmCloseSession', 'layout', '关闭 SSH 会话标签前确认', false, 'boolean', 'immediate'],
  ['layout.showGrid', 'layout', '显示区域边界', true, 'boolean', 'immediate'],
  ['terminal.cursorStyle', 'terminal', '光标形状', 'block', ['block', 'bar', 'underline'], 'next-terminal'],
  ['terminal.encoding', 'terminal', '编码', 'utf-8', ['utf-8', 'gb18030'], 'next-connection'],
  ['terminal.copyOnSelect', 'terminal', '选中即复制', false, 'boolean', 'next-terminal'],
  ['terminal.rightClickPaste', 'terminal', '右键粘贴', true, 'boolean', 'next-terminal'],
  ['terminal.linkOpen', 'terminal', '链接打开方式', 'confirm', ['confirm', 'browser', 'none'], 'next-terminal'],
  ['terminal.keepaliveSeconds', 'terminal', '保活间隔（秒）', 30, ['enum-number', [0, 30, 60]], 'next-connection'],
  ['transfer.confirmOverwrite', 'transfer', '覆盖前确认', true, 'boolean', 'immediate'],
  ['transfer.concurrent', 'transfer', '并发传输数', 2, ['enum-number', [1, 2, 4]], 'immediate'],
  ['monitor.refreshMs', 'monitor', '监控刷新周期', 2000, ['enum-number', [1000, 2000, 5000]], 'immediate'],
  ['sync.conflictPolicy', 'sync', '冲突策略', 'ask', ['ask', 'local', 'remote'], 'next-sync'],
  ['sync.wifiOnly', 'sync', '仅 Wi-Fi 同步', false, 'boolean', 'immediate'],
]

function typeOf(spec) { return Array.isArray(spec) ? spec[0] === 'enum-number' ? 'enum-number' : 'enum' : spec === 'boolean' ? 'boolean' : typeof spec }

export const SETTINGS = Object.freeze(rows.map(([key, group, label, defaultValue, spec, apply]) => {
  const type = typeOf(spec)
  const choices = type === 'enum' ? [...spec] : type === 'enum-number' ? [...spec[1]] : undefined
  return Object.freeze({ key, group, label, defaultValue, type, ...(choices ? { choices } : {}), apply })
}))
export const SETTINGS_BY_KEY = new Map(SETTINGS.map(item => [item.key, item]))
export const DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(SETTINGS.map(item => [item.key, item.defaultValue])))

export class SettingsValidationError extends Error {
  constructor(code, message, key) { super(message); this.name = 'SettingsValidationError'; this.code = code; this.key = key }
}

/** Validate a patch without mutating current values. Every key is checked before a save begins. */
export function validateSettingsPatch(input, current = DEFAULT_SETTINGS) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new SettingsValidationError('INVALID_PATCH', '设置补丁必须是键值对象')
  const entries = Object.entries(input)
  if (entries.length === 0) throw new SettingsValidationError('EMPTY_PATCH', '没有可保存的设置')
  const next = { ...current }
  for (const [key, value] of entries) {
    const item = SETTINGS_BY_KEY.get(key)
    if (!item) throw new SettingsValidationError('UNKNOWN_SETTING', `未知设置：${key}`, key)
    const valid = item.type === 'boolean' ? typeof value === 'boolean'
      : item.type === 'enum' ? item.choices.includes(value)
      : item.type === 'enum-number' ? typeof value === 'number' && item.choices.includes(value)
      : typeof value === 'string'
    if (!valid) throw new SettingsValidationError('INVALID_VALUE', `设置值无效：${key}`, key)
    next[key] = value
  }
  return next
}

/** Reading persisted data is tolerant; each bad key falls back independently. */
export function sanitizePersistedSettings(raw) {
  const value = { ...DEFAULT_SETTINGS }; const warnings = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== undefined) warnings.push({ code: 'SETTINGS_NOT_OBJECT', message: '设置存档不是对象，已使用默认值' })
    return { value, warnings }
  }
  for (const [key, candidate] of Object.entries(raw)) {
    if (!SETTINGS_BY_KEY.has(key)) { warnings.push({ code: 'UNKNOWN_SETTING', key, message: `已忽略未知设置：${key}` }); continue }
    try { Object.assign(value, validateSettingsPatch({ [key]: candidate }, value)) }
    catch { warnings.push({ code: 'INVALID_SETTING', key, message: `设置已损坏，${key} 已回退默认值` }) }
  }
  return { value, warnings }
}

export const SETTINGS_SCHEMA_VERSION = 1
