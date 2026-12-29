// Store only overrides; an explicit empty binding disables the platform default.
const defaults = Object.freeze({
  palette: 'Ctrl+Shift+K', find: 'Ctrl+Shift+F', fullscreen: 'Ctrl+Shift+Enter',
  tools: 'Alt+Shift+T', servers: 'Alt+Shift+R',
  paneLeft: 'Ctrl+Alt+ArrowLeft', paneRight: 'Ctrl+Alt+ArrowRight',
  paneUp: 'Ctrl+Alt+ArrowUp', paneDown: 'Ctrl+Alt+ArrowDown',
  splitRight: '', splitDown: '', reconnect: '',
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['tab' + (i + 1), 'Alt+' + (i + 1)])),
  copy: 'Ctrl+Shift+C', paste: 'Ctrl+Shift+V',
})
const macDefaults = Object.freeze({ ...defaults, find: 'Meta+F', fullscreen: 'Meta+Enter' })
export const shortcutActions = Object.freeze(Object.keys(defaults))

export function shortcutPlatform() {
  const nav = globalThis.navigator
  const name = nav?.userAgentData?.platform || nav?.platform || globalThis.process?.platform || ''
  return /^(mac|darwin)/i.test(name) ? 'mac' : /^win/i.test(name) ? 'win' : 'linux'
}

// Bind physical keys consistently, including Option-produced glyphs and shifted punctuation.
const punctuation = {
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
}
const modifiers = ['Control', 'Shift', 'Alt', 'Meta', 'AltGraph']
export function shortcutFromEvent(event) {
  if (!event || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 ||
      event.key === 'Process' || modifiers.includes(event.key)) return ''
  const { code, key } = event
  const main = /^Key[A-Z]$|^Digit[0-9]$/.test(code) ? code.at(-1)
    : Object.hasOwn(punctuation, code) ? punctuation[code]
    : key === ' ' ? 'Space' : /^[a-z]$/.test(key) ? key.toUpperCase() : key || code
  if (!main) return ''
  return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta', main].filter(Boolean).join('+')
}

const namedKeys = /^(?:F(?:[1-9]|1[0-9]|2[0-4])|Arrow(?:Left|Right|Up|Down)|Enter|Tab|Escape|Space|Backspace|Insert|Delete|Home|End|PageUp|PageDown)$/
const reserved = new Set([
  'Alt+F4', 'Alt+Space', 'Ctrl+Alt+Delete', 'Ctrl+Alt+Backspace', 'Ctrl+Shift+Delete',
  'Ctrl+F4', 'Ctrl+W', 'Ctrl+N', 'Ctrl+T', 'Ctrl+R', 'Ctrl+L',
  'Ctrl+Shift+T', 'Ctrl+Shift+N', 'Ctrl+Shift+W', 'Ctrl+Shift+R', 'Ctrl+Shift+I', 'Ctrl+Shift+J',
  'Meta+Q', 'Meta+W', 'Meta+N', 'Meta+T', 'Meta+H', 'Meta+M', 'Meta+R', 'Meta+L', 'Meta+Space',
  'Ctrl+Meta+Q', 'Alt+Meta+Escape', 'Alt+Meta+Space',
  'Shift+Meta+Q', 'Shift+Meta+W', 'Shift+Meta+T', 'Shift+Meta+N', 'Shift+Meta+R', 'Ctrl+Meta+F',
])

// Both the recorder and persisted settings must pass the same policy on the receiving OS.
export function shortcutIssue(action, chord, platform = shortcutPlatform()) {
  if (!chord) return 'modifier'
  const key = chord.split('+').at(-1)
  const prefix = chord.slice(0, -key.length)
  if (!/^(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:Meta\+)?$/.test(prefix) ||
      !(/^[A-Z0-9]$/.test(key) || namedKeys.test(key) || Object.values(punctuation).includes(key))) return 'unsupported'
  if (['Escape', 'Tab', 'F3', 'F6'].includes(key) || (['Ctrl+', 'Meta+', 'Ctrl+Shift+', 'Shift+Meta+'].includes(prefix) && ['=', '-', '0'].includes(key))) return 'fixed'
  if (reserved.has(chord) || ['F5', 'F11', 'F12'].includes(key) ||
      (platform !== 'mac' && prefix.includes('Meta')) || /^Shift\+Meta\+[345]$/.test(chord) ||
      /^Ctrl\+Alt\+F\d+$/.test(chord)) return 'system'
  if (platform === 'win' && prefix.startsWith('Ctrl+Alt+') && /^[A-Z]$/.test(key)) return 'altGr'
  if (action === 'reconnect' || /^F\d+$/.test(key)) return ''
  if (prefix === '' || prefix === 'Shift+') return 'plain'
  if (prefix === 'Ctrl+') return 'control'
  if (prefix === 'Alt+') {
    if (/^tab[1-9]$/.test(action) && /^[0-9]$/.test(key)) return ''
    if (platform === 'mac' && (key.length === 1 || key === 'Space')) return 'option'
    if (!/^(pane|split)/.test(action)) return 'meta'
  }
  return ''
}

function parse(raw, platform) {
  const base = platform === 'mac' ? macDefaults : defaults
  if (raw === '') return base
  if (typeof raw !== 'string' || raw.length > 1024) return null
  let overrides
  try { overrides = JSON.parse(raw) } catch { return null }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return null
  for (const [action, chord] of Object.entries(overrides)) {
    if (!Object.hasOwn(base, action) || typeof chord !== 'string' || (chord && shortcutIssue(action, chord, platform))) return null
  }
  const map = { ...base, ...overrides }
  const used = Object.values(map).filter(Boolean)
  return new Set(used).size === used.length ? map : null
}

export function validShortcuts(raw, platform = shortcutPlatform()) {
  return parse(raw, platform) !== null
}

// Multiple actions are checked on every keydown. Never parse JSON for each comparison.
let cache
export function shortcutFor(action, raw = '', platform = shortcutPlatform()) {
  if (!Object.hasOwn(defaults, action)) return ''
  if (!cache || cache.raw !== raw || cache.platform !== platform) {
    cache = { raw, platform, map: parse(raw, platform) || parse('', platform) }
  }
  return cache.map[action]
}

export function matchesShortcut(action, event, raw, platform = shortcutPlatform()) {
  const chord = shortcutFor(action, raw, platform)
  return !!chord && !event?.getModifierState?.('AltGraph') && chord === shortcutFromEvent(event)
}

// Apply a batch atomically: selected defaults may swap keys, unselected owners require consent.
export function changeShortcuts(raw, changes, platform = shortcutPlatform()) {
  const base = parse('', platform)
  const next = { ...(parse(raw, platform) || base), ...changes }
  const requested = new Set(Object.values(changes).filter(Boolean))
  const conflicts = shortcutActions.filter(action => !Object.hasOwn(changes, action) && requested.has(next[action]))
  for (const action of conflicts) next[action] = ''
  const diff = shortcutActions.filter(action => next[action] !== base[action])
  return { conflicts, raw: diff.length ? JSON.stringify(Object.fromEntries(diff.map(action => [action, next[action]]))) : '' }
}
