// One source of truth for the live VT, scrollback and the settings preview.
const tones = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const ansiNames = [...tones, ...tones.map(name => `bright-${name}`)]

export const BUILTIN_THEMES = [
  {
    id: 'quiet-harbor-dark', name: 'Quiet Harbor Dark', background: '#090f16', foreground: '#dce6f1', cursor: '#7ef4dc',
    palette: [
      '#8391a4', '#ff6b6b', '#7ee787', '#f2cc60', '#79c0ff', '#d2a8ff', '#56d4dd', '#d7e3ea',
      '#a0b0c3', '#ff9b93', '#a6f8ac', '#ffe49a', '#a5daff', '#e4cbff', '#8ef5ea', '#ffffff',
    ],
  },
  {
    id: 'quiet-harbor-light', name: 'Quiet Harbor Light', background: '#f7fbfc', foreground: '#172f3c', cursor: '#00685e',
    palette: [
      '#111821', '#a1223b', '#086536', '#805000', '#0b529c', '#812892', '#006467', '#4b5d6b',
      '#35485a', '#b11f47', '#057142', '#905404', '#1261ad', '#9122a1', '#006f75', '#526678',
    ],
  },
  {
    id: 'midnight', name: 'Midnight', background: '#16162a', foreground: '#e0e0fa', cursor: '#c5a6ff',
    palette: [
      '#9696b9', '#fa869c', '#82dcb4', '#f2cd8a', '#8fafff', '#ce9cff', '#76d4ea', '#d6d6ee',
      '#afadd0', '#ffa8b4', '#aff6cf', '#ffe2a8', '#b6caff', '#e5c5ff', '#aaf4ff', '#faf7ff',
    ],
  },
  {
    id: 'deep-ocean', name: 'Deep Ocean', background: '#032530', foreground: '#d5f4f1', cursor: '#52e9cb',
    palette: [
      '#7eabb5', '#ff8576', '#6ad89c', '#ffca72', '#69bbff', '#d6a2ff', '#49d8e5', '#c4e5ea',
      '#9ec5d1', '#ffaba3', '#a3f5c4', '#ffe69a', '#92d7ff', '#eac5ff', '#93faff', '#f2ffff',
    ],
  },
  {
    id: 'graphite', name: 'Graphite', background: '#1e2022', foreground: '#ece8e0', cursor: '#ffc87c',
    palette: [
      '#a1a09f', '#f48e86', '#accd88', '#dfbd74', '#86b7e0', '#d19bc1', '#79c6bd', '#dcd9d2',
      '#b4b3b1', '#ffac9c', '#c9e8a6', '#ffdb94', '#b0d7fa', '#efbdda', '#9be2dc', '#fffaf2',
    ],
  },
  {
    id: 'paper', name: 'Paper', background: '#fff9ed', foreground: '#372f28', cursor: '#914320',
    palette: [
      '#2e2924', '#982b23', '#386324', '#7c5312', '#255587', '#7b3e78', '#13625d', '#63584d',
      '#52483d', '#ad3529', '#407127', '#8d5908', '#285fa0', '#8f448d', '#00716b', '#726354',
    ],
  },
]

// Never interpolate a raw CSS declaration or URL from a pasted font list.
const defaults = ['JetBrains Mono', 'Cascadia Mono', 'Consolas', 'Menlo', 'DejaVu Sans Mono']
export function fontStack(raw) {
  const names = typeof raw === 'string' ? raw.split(',') : []
  const stack = new Map()
  for (const part of [...names, ...defaults]) {
    const name = part.trim().replace(/^(["'])(.+)\1$/, '$2').trim()
    if (!/^[\p{L}\p{N}.][\p{L}\p{M}\p{N} ._+-]{0,99}$/u.test(name)) continue
    const key = name.toLowerCase()
    if (key !== 'monospace' && !stack.has(key)) stack.set(key, '"' + name + '"')
  }
  return [...stack.values(), 'monospace'].join(', ')
}

function validUserTheme(theme) {
  return Array.isArray(theme.palette) && theme.palette.length === 16 &&
    [theme.background, theme.foreground, theme.cursor, ...theme.palette]
      .every(color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))
}

export function resolveTerminalTheme(settings = {}) {
  const follow = settings['terminal.followAppearance'] === true
  const light = follow && settings.displayTheme === 'light'
  const key = !follow ? 'terminal.theme' : light ? 'terminal.lightTheme' : 'terminal.darkTheme'
  const id = settings[key]
  if (typeof id === 'string' && id.startsWith('user:') && Array.isArray(settings.userThemes)) {
    const theme = settings.userThemes.find(item => item?.id === id)
    if (theme && validUserTheme(theme)) return theme
  }
  return BUILTIN_THEMES.find(theme => theme.id === id) ?? BUILTIN_THEMES[light ? 1 : 0]
}

function channels(hex) {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
}

// Use the terminal background, not the surrounding workbench, for native controls.
function lightColor(hex) {
  const [r, g, b] = channels(hex).map(n => {
    const v = n / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179
}

// Built-ins use tinted ANSI backgrounds for legible foreground/background pairs.
// Imported Ghostty palettes retain their exact color in both roles.
const tints = new Map(BUILTIN_THEMES.map(theme => {
  const base = channels(theme.background)
  const backgrounds = theme.palette.map(color => {
    return '#' + channels(color).map((n, i) => Math.round((9 * base[i] + n) / 10).toString(16).padStart(2, '0')).join('')
  })
  return [theme, backgrounds]
}))

function inRange(value, min, max, fallback) {
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback
}

export function terminalDisplayStyle(settings = {}, zoom = 0) {
  const theme = resolveTerminalTheme(settings)
  const { background, foreground, cursor, palette } = theme
  const light = lightColor(background)
  const size = inRange(settings['terminal.fontSize'], 6, 48, 13.5)
  const scale = inRange(settings['terminal.lineHeight'], 0.8, 2, 1)
  const weight = settings['terminal.fontWeight']
  const ligatures = settings['terminal.ligatures'] === true
  const style = {
    fontFamily: fontStack(settings['terminal.fontFamily']),
    fontSize: Math.min(48, Math.max(6, size + (Number.isFinite(zoom) ? zoom : 0))) + 'px',
    fontWeight: [300, 400, 500, 600, 700].includes(weight) ? weight : 400,
    fontVariantLigatures: ligatures ? 'common-ligatures contextual' : 'none',
    fontKerning: 'none', letterSpacing: 'normal', wordSpacing: 'normal',
    // On a child’s line-height property, 1lh measures this font’s natural line
    // box. Inside the scaled grid, 1lh then measures exactly one terminal row.
    lineHeight: 'normal',
    '--xd-line-step': `round(nearest, calc(1lh * ${scale}), 1px)`,
    '--xd-line-height': '1lh',
    background, color: foreground, colorScheme: light ? 'light' : 'dark',
    '--xd-bg': background, '--xd-fg': foreground, '--sd-focus': cursor,
    '--xd-cursor': cursor, '--xd-cursor-block': cursor + 'ad',
    '--xd-selection-bg': light ? '#135f83' : '#a5d7ff',
    '--xd-selection-fg': light ? '#ffffff' : '#0d2134',
    '--xd-hit-bg': light ? '#875300' : '#ffdc82',
    '--xd-hit-fg': light ? '#ffffff' : '#1d2018',
    '--xd-current-bg': cursor, '--xd-current-fg': lightColor(cursor) ? '#000000' : '#ffffff',
  }
  const backgrounds = tints.get(theme) ?? palette
  ansiNames.forEach((name, i) => {
    style[`--xd-fg-${name}`] = palette[i]
    style[`--xd-bg-${name}`] = backgrounds[i]
  })
  return style
}
