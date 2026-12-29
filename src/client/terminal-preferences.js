import { DEFAULT_SETTINGS, SETTINGS_BY_KEY, validDisplayValue } from '../shared/settings.js'
import { t } from './i18n.js'
import { BUILTIN_THEMES, resolveTerminalTheme, terminalDisplayStyle } from './terminal-display.js'

const control = key => 'sd-control-' + key
const label = key => t(SETTINGS_BY_KEY.get(key).label)
const defaults = keys => Object.fromEntries(keys.map(key => [key, DEFAULT_SETTINGS[key]]))
const fontDefaults = defaults(['terminal.fontFamily', 'terminal.fontSize', 'terminal.lineHeight', 'terminal.fontWeight', 'terminal.ligatures'])
const themeDefaults = defaults(['terminal.theme', 'terminal.lightTheme', 'terminal.darkTheme', 'terminal.followAppearance'])

// FontFaceSet.check also reports true for a missing, non-web font. A local mono
// face must override the proportional fallback AND give narrow/wide glyphs equal advances.
export function installedMonospaceFonts(doc) {
  const candidates = [
    'JetBrains Mono', 'Cascadia Mono', 'Cascadia Code', 'Consolas', 'Menlo', 'Monaco',
    'DejaVu Sans Mono', 'Fira Code', 'SF Mono', 'Iosevka', 'IBM Plex Mono', 'Hack',
    'Source Code Pro', 'Ubuntu Mono', 'Liberation Mono', 'Roboto Mono', 'Courier New',
  ]
  try {
    const ctx = doc?.createElement('canvas').getContext('2d')
    if (!ctx) return []
    const widths = face => {
      ctx.font = '32px ' + face
      return ['iiii', 'WWWW', '0000'].map(text => ctx.measureText(text).width)
    }
    const fallback = widths('sans-serif')
    return candidates.filter(face => {
      const metrics = widths('"' + face + '", sans-serif')
      return metrics[0] > 0 && metrics.every(w => w === metrics[0]) && metrics.some((w, i) => w !== fallback[i])
    })
  } catch { return [] } // Canvas metrics may be blocked. Manual entry is always available.
}

function sample(h, settings, title) {
  const ink = (color, text) => h('span', { style: { color: 'var(--xd-fg-' + color + ')' } }, text)
  return h('div', { className: 'sd-tp-sample', role: 'region', 'aria-label': title, tabIndex: 0, style: terminalDisplayStyle(settings) },
    h('div', { className: 'sd-tp-lines' },
      ink('green', 'dev@harbor'), ':', ink('cyan', '~/src'), ' $ ls\n',
      ink('blue', 'docs/'), '   ', ink('green', 'run.sh'), '   ', ink('yellow', 'README.md'), '   终端 🌊\n',
      ink('magenta', 'const'), ' ok = x => x != 0  ', ink('cyan', '// -> <= ==='), ' ',
      h('span', { className: 'sd-tp-cursor' })))
}

function numberField(h, key, unit, settings, update, step) {
  const { min, max } = SETTINGS_BY_KEY.get(key)
  const value = settings[key], id = control(key), invalid = !validDisplayValue(key, value)
  return h('div', { className: 'sd-tp-field' },
    h('label', { htmlFor: id }, label(key), ' ', h('small', null, unit)),
    h('input', { id, type: 'number', inputMode: 'decimal', min, max, step: 'any', value, className: 'sd-input',
      'aria-invalid': invalid || undefined, 'aria-describedby': id + '-hint',
      onChange: e => update(key, e.target.value === '' ? '' : Number(e.target.value)) }),
    h('input', { type: 'range', min, max, step, value: invalid ? DEFAULT_SETTINGS[key] : value,
      'aria-label': t('调整{0}', label(key)), onChange: e => update(key, Number(e.target.value)) }),
    h('small', { id: id + '-hint', role: invalid ? 'alert' : undefined },
      invalid ? t('请输入 {0}–{1} 之间的数值', min, max) : t('{0}–{1} · 默认 {2}', min, max, DEFAULT_SETTINGS[key])))
}

function switchField(h, key, settings, update) {
  return h('label', { className: 'sd-tp-switch' },
    h('input', { type: 'checkbox', role: 'switch', id: control(key), className: 'sd-switch', checked: settings[key],
      onChange: e => update(key, e.target.checked) }), label(key))
}

function sectionTitle(h, title, resetLabel, reset) {
  return h('div', { className: 'sd-tp-row' }, h('h4', null, title),
    h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': resetLabel, onClick: reset }, t('恢复默认')))
}

function FontSection({ h, R, settings, onChange }) {
  const [fonts] = R.useState(() => installedMonospaceFonts(globalThis.document))
  const [compare, setCompare] = R.useState(false)
  const family = settings['terminal.fontFamily'], id = control('terminal.fontFamily')
  const invalid = !validDisplayValue('terminal.fontFamily', family)
  const update = (key, value) => { setCompare(false); onChange({ [key]: value }) }
  const choose = e => {
    const tail = family.indexOf(',')
    update('terminal.fontFamily', e.target.value + (tail < 0 ? '' : family.slice(tail)))
  }
  const preview = compare ? { ...settings, ...fontDefaults } : settings
  return h('section', { className: 'sd-tp-section' },
    sectionTitle(h, t('字体与排版'), t('恢复默认字体与排版'), () => { setCompare(false); onChange({ ...fontDefaults }) }),
    h('div', { className: 'sd-tp-family' },
      h('div', { className: 'sd-tp-field' }, h('label', { htmlFor: id }, label('terminal.fontFamily')),
        h('input', { id, type: 'text', className: 'sd-input', value: family, maxLength: 512, spellCheck: false, autoComplete: 'off',
          placeholder: t('默认等宽字体'), 'aria-invalid': invalid || undefined, 'aria-describedby': id + '-hint',
          onChange: e => update('terminal.fontFamily', e.target.value) })),
      fonts.length > 0 && h('label', { className: 'sd-tp-field' }, t('本机等宽字体'),
        h('select', { className: 'sd-select', value: '', onChange: choose },
          h('option', { disabled: true, value: '' }, t('替换首选字体…')),
          fonts.map(name => h('option', { key: name, value: name }, name))))),
    h('small', { id: id + '-hint', role: invalid ? 'alert' : undefined }, invalid
      ? t('使用字母、数字、空格、引号或 . _ - +，以英文逗号分隔，最多 512 个字符。')
      : t('用英文逗号分隔回退字体。留空依次使用 JetBrains Mono、Cascadia Mono、Consolas、Menlo、DejaVu Sans Mono、monospace。')),
    h('div', { className: 'sd-tp-params' },
      numberField(h, 'terminal.fontSize', 'px', settings, update, 0.5),
      numberField(h, 'terminal.lineHeight', t('× 自然行高'), settings, update, 0.05),
      h('label', { className: 'sd-tp-field' }, label('terminal.fontWeight'),
        h('select', { id: control('terminal.fontWeight'), className: 'sd-select', value: settings['terminal.fontWeight'],
          onChange: e => update('terminal.fontWeight', Number(e.target.value)) },
          SETTINGS_BY_KEY.get('terminal.fontWeight').choices.map(value => h('option', { key: value, value }, value)))),
      switchField(h, 'terminal.ligatures', settings, update)),
    h('div', { className: 'sd-tp-row' }, h('small', null, t('连字需要字体支持。修改排版会重置终端缩放。')),
      h('button', { type: 'button', className: 'sd-btn ghost', 'aria-pressed': compare, onClick: () => setCompare(!compare) },
        compare ? t('返回草稿预览') : t('对比默认排版'))),
    sample(h, preview, compare ? t('默认排版预览') : t('字体预览')))
}

function themeCard(h, item, selectedId, choose) {
  const selected = item.id === selectedId, custom = item.id.startsWith('user:')
  return h('label', { className: 'sd-tp-card', key: item.id, 'data-selected': selected },
    h('input', { type: 'radio', name: 'sd-terminal-theme', 'aria-label': item.name, value: item.id, checked: selected, onChange: () => choose(item.id) }),
    h('span', { className: 'sd-tp-name' }, item.name, custom && h('small', null, ' · ', t('自定义'))),
    h('span', { className: 'sd-tp-chips', 'aria-hidden': true, style: { backgroundColor: item.background, color: item.foreground } },
      'Aa', [1, 2, 3, 4].map(index => h('i', { key: index, style: { backgroundColor: item.palette[index] } }))))
}

function ThemeSection({ h, R, settings, onChange }) {
  const [query, setQuery] = R.useState('')
  const [targetMode, setTargetMode] = R.useState(null)
  const follow = settings['terminal.followAppearance']
  const appearance = (follow && targetMode) || settings.displayTheme
  const key = follow ? 'terminal.' + appearance + 'Theme' : 'terminal.theme'
  const preview = { ...settings, displayTheme: appearance }
  const theme = resolveTerminalTheme(preview)
  const term = query.trim().toLowerCase()
  const matches = [...BUILTIN_THEMES, ...(settings.userThemes || [])].filter(item =>
    item.name.toLowerCase().includes(term) || item.id.toLowerCase().includes(term))
  const selectMode = mode => { setQuery(''); setTargetMode(mode === settings.displayTheme ? null : mode) }
  const reset = () => { selectMode(null); onChange({ ...themeDefaults }) }
  return h('section', { className: 'sd-tp-section' },
    sectionTitle(h, t('终端配色'), t('恢复默认配色'), reset),
    switchField(h, 'terminal.followAppearance', settings, (key, value) => { selectMode(null); onChange({ [key]: value }) }),
    follow && h('div', { className: 'sd-tp-modes' }, ['light', 'dark'].map(mode => {
      const target = 'terminal.' + mode + 'Theme'
      return h('button', { type: 'button', key: mode, id: control(target), 'aria-pressed': mode === appearance,
        onClick: () => selectMode(mode) },
        label(target), h('small', null, resolveTerminalTheme({ ...settings, displayTheme: mode }).name))
    })),
    follow && h('small', { role: 'status' }, appearance === settings.displayTheme
      ? t('正在编辑当前外观。关闭跟随后恢复此前的固定配色。')
      : t('非当前外观，仅在此处预览，不改变窗口和终端。')),
    h('input', { type: 'search', className: 'sd-input', value: query, placeholder: t('搜索配色…'),
      'aria-label': t('搜索配色'), onChange: e => setQuery(e.target.value) }),
    h('div', { className: 'sd-tp-cards', role: 'radiogroup', 'aria-label': label(key), id: follow ? undefined : control(key) },
      matches.map(item => themeCard(h, item, settings[key], value => onChange({ [key]: value })))),
    !matches.length && h('small', { role: 'status' }, t('没有匹配的配色，请尝试其他关键词。')),
    h('div', { className: 'sd-tp-row' }, h('span', null, label(key), ' · ', theme.name), h('small', null, 'ANSI 16')),
    settings[key] !== theme.id && h('small', { role: 'status' }, t('找不到已选配色，已回退到默认配色。')),
    h('div', { className: 'sd-tp-preview' }, sample(h, preview, t('配色预览')),
      h('div', { className: 'sd-tp-ansi', style: { backgroundColor: theme.background } },
        theme.palette.map((color, i) => h('span', { key: i, role: 'img', title: 'ANSI ' + i + ' · ' + color,
          'aria-label': 'ANSI ' + i + ' · ' + color, style: { backgroundColor: color } })))),
    h('small', null, t('将 Ghostty 配色文件放入 ShellDock 数据目录下的 themes/，重新打开选项即可刷新。')))
}

export function TerminalPreferences({ h, R, settings, saving, onChange }) {
  const values = { displayTheme: 'dark', ...fontDefaults, ...themeDefaults, ...settings }
  const props = { h, R, settings: values, onChange }
  return h('fieldset', { className: 'sd-terminal-preferences', disabled: saving, 'aria-label': t('终端显示') },
    h(FontSection, props),
    h(ThemeSection, props))
}
