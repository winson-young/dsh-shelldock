/** Canonical ShellDock preferences. Shared by the SQLite store and browser bundle. */
import { ENCODINGS } from './terminal-keys.js'
import { validShortcuts } from './shortcuts.js'

export const SETTINGS_GROUPS = Object.freeze([
  { id: 'general', title: '通用' },
  { id: 'layout', title: '布局与关闭' },
  { id: 'terminal', title: '终端' },
  { id: 'transfer', title: '传输' },
  { id: 'monitor', title: '网络监控' },
])

// The complete set added in 07.3 is also the compatibility boundary for v4 backups.
const displayRows = [
  ['terminal.fontFamily', 'terminal', '终端字体', '', 'string', 'immediate'],
  ['terminal.fontSize', 'terminal', '字号', 13.5, ['number', 6, 48], 'immediate'],
  ['terminal.lineHeight', 'terminal', '行高', 1, ['number', 0.8, 2], 'immediate'],
  ['terminal.fontWeight', 'terminal', '字重', 400, ['enum-number', [300, 400, 500, 600, 700]], 'immediate'],
  ['terminal.ligatures', 'terminal', '编程连字', false, 'boolean', 'immediate'],
  ['terminal.theme', 'terminal', '固定配色', 'quiet-harbor-dark', 'string', 'immediate'],
  ['terminal.lightTheme', 'terminal', '浅色配色', 'quiet-harbor-light', 'string', 'immediate'],
  ['terminal.darkTheme', 'terminal', '深色配色', 'quiet-harbor-dark', 'string', 'immediate'],
]
export const DISPLAY_KEYS = Object.freeze(displayRows.map(row => row[0]))
export const PREVIEW_KEYS = Object.freeze([...DISPLAY_KEYS, 'terminal.followAppearance'])

const inputRows = [
  ['terminal.backspaceSend', 'terminal', '退格键', 'del', ['del', 'ascii'], 'next-connection'],
  ['terminal.deleteSend', 'terminal', 'Delete 键', 'sequence', ['sequence', 'del', 'ascii'], 'next-connection'],
  ['terminal.rightClickAction', 'terminal', '右键操作', 'menu', ['menu', 'paste', 'copy', 'smart', 'ignore'], 'next-terminal'],
  ['terminal.openLinks', 'terminal', 'Ctrl / ⌘ 单击打开链接', true, 'boolean', 'next-terminal'],
  ['terminal.wheelLines', 'terminal', '滚轮行数', 3, ['integer', 1, 20], 'immediate'],
  ['terminal.shortcuts', 'terminal', '快捷键', '', 'string', 'immediate'],
  ['terminal.optionAsAlt', 'terminal', 'Option 作为 Alt', false, 'boolean', 'next-terminal'],
]
export const INPUT_KEYS = Object.freeze(inputRows.map(row => row[0]))

const performanceRows = [
  ['transfer.mode', 'transfer', '单文件加速模式', 'auto', ['auto', 'compatible', 'conservative', 'fast', 'custom'], 'next-transfer'],
  ['transfer.downloadWindow', 'transfer', '自定义下载并发', 16, ['integer', 1, 64], 'next-transfer'],
  ['transfer.uploadWindow', 'transfer', '自定义上传并发', 8, ['integer', 1, 64], 'next-transfer'],
  ['transfer.downloadKiB', 'transfer', '下载限速（KiB/s）', 0, ['integer', 0, 1048576], 'immediate'],
  ['transfer.uploadKiB', 'transfer', '上传限速（KiB/s）', 0, ['integer', 0, 1048576], 'immediate'],
  ['transfer.prefetch', 'transfer', '预加载目录', true, 'boolean', 'immediate'],
]
export const PERFORMANCE_KEYS = Object.freeze(performanceRows.map(row => row[0]))

const rows = [
  ['general.reduceMotion', 'general', '减少动效', false, 'boolean', 'immediate'],
  ['general.addressBarStyle', 'general', '地址栏样式', 'breadcrumb', ['path', 'breadcrumb'], 'immediate'],
  ['general.followCwd', 'general', '文件面板跟随终端目录', true, 'boolean', 'immediate'],
  ['general.language', 'general', '界面语言', 'system', ['system', 'en', 'zh-CN'], 'immediate'],
  ['general.appearance', 'general', '外观', 'system', ['system', 'light', 'dark'], 'immediate'],
  ['layout.autoSelectNewTab', 'layout', '新会话自动选中标签', true, 'boolean', 'immediate'],
  ['layout.confirmCloseWindow', 'layout', '关闭主窗口前确认活动会话', true, 'boolean', 'immediate'],
  ['layout.confirmCloseSession', 'layout', '关闭 SSH 会话标签前确认', false, 'boolean', 'immediate'],
  ['layout.showGrid', 'layout', '显示区域边界', true, 'boolean', 'immediate'],
  ['terminal.cursorStyle', 'terminal', '光标形状', 'block', ['block', 'bar', 'underline'], 'next-terminal'],
  ['terminal.encoding', 'terminal', '编码', 'utf-8', ENCODINGS, 'next-connection'],
  ['terminal.copyOnSelect', 'terminal', '选中即复制', false, 'boolean', 'immediate'],
  ...inputRows,
  ['terminal.commandBar', 'terminal', '显示命令输入框', true, 'boolean', 'immediate'],
  ['terminal.showHistory', 'terminal', '显示命令历史入口', true, 'boolean', 'immediate'],
  ['terminal.keepaliveSeconds', 'terminal', '保活间隔（秒）', 30, ['integer', 0, 3600], 'next-connection'],
  ['terminal.followAppearance', 'terminal', '配色跟随界面外观', false, 'boolean', 'immediate'],
  ...displayRows,
  ['transfer.confirmOverwrite', 'transfer', '覆盖前确认', true, 'boolean', 'immediate'],
  ['transfer.concurrent', 'transfer', '并发传输数', 2, ['enum-number', [1, 2, 3, 4]], 'immediate'],
  ...performanceRows,
  ['transfer.downloadDirectory', 'transfer', '默认下载目录', '', 'string', 'immediate'],
  ['transfer.askDownloadLocation', 'transfer', '每次下载时询问保存位置', false, 'boolean', 'immediate'],
  ['editor.program', 'transfer', '外部编辑器程序', '', 'string', 'next-open'],
  ['editor.arguments', 'transfer', '外部编辑器参数模板', '{file}', 'string', 'next-open'],
  ['editor.debounceMs', 'transfer', '自动回传防抖（毫秒）', 500, ['integer', 100, 5000], 'next-open'],
  ['monitor.refreshMs', 'monitor', '监控刷新周期', 2000, ['enum-number', [1000, 2000, 5000]], 'immediate'],
]

function typeOf(spec) { return Array.isArray(spec) ? spec[0] === 'enum-number' ? 'enum-number' : ['integer', 'number'].includes(spec[0]) ? spec[0] : 'enum' : spec === 'boolean' ? 'boolean' : typeof spec }

export const SETTINGS = Object.freeze(rows.map(([key, group, label, defaultValue, spec, apply]) => {
  const type = typeOf(spec)
  const choices = type === 'enum' ? [...spec] : type === 'enum-number' ? [...spec[1]] : undefined
  const range = type === 'integer' || type === 'number' ? { min: spec[1], max: spec[2] } : {}
  return Object.freeze({ key, group, label, defaultValue, type, ...(choices ? { choices } : {}), ...range, apply })
}))
export const SETTINGS_BY_KEY = new Map(SETTINGS.map(item => [item.key, item]))
export const DEFAULT_SETTINGS = Object.freeze(Object.fromEntries(SETTINGS.map(item => [item.key, item.defaultValue])))

export class SettingsValidationError extends Error {
  constructor(code, message, key) { super(message); this.name = 'SettingsValidationError'; this.code = code; this.key = key }
}

export function validDisplayValue(key, value) {
  const item = SETTINGS_BY_KEY.get(key)
  if (!PREVIEW_KEYS.includes(key)) return false
  if (item.type === 'number') return Number.isFinite(value) && value >= item.min && value <= item.max
  if (item.type === 'enum-number') return item.choices.includes(value)
  if (item.type === 'boolean') return typeof value === 'boolean'
  if (typeof value !== 'string') return false
  if (key === 'terminal.fontFamily') {
    return value.length <= 512 && /^[\p{L}\p{M}\p{N} .,'"_+-]*$/u.test(value)
  }
  // An installed theme may disappear. Keep its id, not a path or arbitrary CSS.
  return /^(?:[a-z][a-z0-9-]{0,63}|user:[^/\\:\x00-\x1f\x7f]{1,255})$/u.test(value)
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
    const valid = key === 'terminal.shortcuts' ? validShortcuts(value)
      : PREVIEW_KEYS.includes(key) ? validDisplayValue(key, value)
      : item.type === 'boolean' ? typeof value === 'boolean'
      : item.type === 'enum' ? item.choices.includes(value)
      : item.type === 'enum-number' ? typeof value === 'number' && item.choices.includes(value)
      : item.type === 'integer' ? Number.isInteger(value) && value >= item.min && value <= item.max
      : typeof value === 'string' && value.length <= 1024 && !value.includes('\0')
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
    if (key === 'terminal.rightClickPaste' && typeof candidate === 'boolean') {
      if (!Object.hasOwn(raw, 'terminal.rightClickAction')) value['terminal.rightClickAction'] = candidate ? 'paste' : 'ignore'
      continue
    }
    if (!SETTINGS_BY_KEY.has(key)) { warnings.push({ code: 'UNKNOWN_SETTING', key, message: `已忽略未知设置：${key}` }); continue }
    try { Object.assign(value, validateSettingsPatch({ [key]: candidate }, value)) }
    catch { warnings.push({ code: 'INVALID_SETTING', key, message: `设置已损坏，${key} 已回退默认值` }) }
  }
  return { value, warnings }
}
