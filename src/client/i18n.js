import workbench from './en-workbench.js'
import { EN_HARBOR } from './en-harbor.js'
import connections from './en-connections.js'
import batch from './en-batch.js'
import files from './en-files.js'
import places from './en-places.js'
import scan from './en-scan.js'
import operations from './en-operations.js'
import tools from './en-tools.js'
import { EN_PROCESS_DETAILS } from './en-process-details.js'
import { EN_NETWORK_DETAILS } from './en-network-details.js'
import { EN_DIAGNOSTIC_SUMMARY } from './en-diagnostic-summary.js'
import { enCommandLibrary } from './en-command-library.js'
import { enCommandDraft } from './en-command-draft.js'
import commands from './en-commands.js'
import terminal from './en-terminal.js'
import display from './en-display.js'
import shortcuts from './en-shortcuts.js'
import completion from './en-completion.js'
import mouse from './en-mouse.js'
import performanceStrings from './en-performance.js'
import { localizeHostMessage } from './host-messages.js'

// One locale per ShellDock window. Never walk the DOM or translate arbitrary values.
const english = Object.freeze({ ...files, ...places, ...scan, ...operations, ...EN_PROCESS_DETAILS, ...EN_NETWORK_DETAILS, ...EN_DIAGNOSTIC_SUMMARY, ...tools, ...terminal, ...display, ...shortcuts, ...completion, ...mouse, ...performanceStrings, ...connections, ...batch, ...workbench, ...EN_HARBOR, ...enCommandLibrary, ...enCommandDraft, ...commands })
export function resolveLanguage(mode, systemLanguage) {
  if (mode === 'en' || mode === 'zh-CN') return mode
  return /^zh(?:[-_]|$)/i.test(systemLanguage || '') ? 'zh-CN' : 'en'
}
export function resolveAppearance(mode, prefersDark) {
  return mode === 'light' || mode === 'dark' ? mode : prefersDark ? 'dark' : 'light'
}
let language = 'zh-CN'
export const getLanguage = () => language
export function setLanguage(value) { language = value === 'en' ? 'en' : 'zh-CN' }
export const hostMessage = text => localizeHostMessage(text, language)
export function t(id, ...values) {
  const text = language === 'en' && Object.hasOwn(english, id) ? english[id] : id
  // Substitute once; strings such as '$&', '{1}' and user paths are literal data.
  return values.length ? text.replace(/\{(\d+)\}/g, (token, i) => i < values.length ? String(values[i]) : token) : text
}

// Cache only display modes to avoid flashing the wrong theme before SQLite responds.
const displayKey = 'shelldock.display.v1'
export function readDisplayModes(win) {
  try {
    const modes = JSON.parse(win.localStorage.getItem(displayKey))
    if (['system', 'zh-CN', 'en'].includes(modes?.language) && ['system', 'light', 'dark'].includes(modes.appearance)) {
      return { 'general.language': modes.language, 'general.appearance': modes.appearance }
    }
  } catch { /* blocked storage or invalid cache */ }
  return {}
}
export function watchDisplay(win, values, onChange) {
  const mode = values['general.language']
  const appearance = values['general.appearance']
  const media = win.matchMedia?.('(prefers-color-scheme: dark)')
  const refresh = () => {
    const lang = resolveLanguage(mode, win.navigator?.language)
    setLanguage(lang)
    onChange({ lang, theme: resolveAppearance(appearance, media?.matches ?? true) })
  }
  if (mode === 'system') win.addEventListener('languagechange', refresh)
  if (appearance === 'system') media?.addEventListener('change', refresh)
  refresh()
  return () => {
    win.removeEventListener('languagechange', refresh)
    media?.removeEventListener('change', refresh)
  }
}
export function rememberDisplayModes(win, values) {
  const language = values['general.language'], appearance = values['general.appearance']
  try { win.localStorage.setItem(displayKey, JSON.stringify({ language, appearance })) } catch { /* SQLite remains authoritative */ }
}
