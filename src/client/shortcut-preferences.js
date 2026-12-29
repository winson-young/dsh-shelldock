import { changeShortcuts, shortcutActions, shortcutFor, shortcutFromEvent, shortcutIssue, shortcutPlatform } from '../shared/shortcuts.js'
import { t } from './i18n.js'

const labels = {
  palette: '命令面板', find: '终端查找', fullscreen: '切换终端全屏', tools: '切换工具面板', servers: '切换服务器列表',
  paneLeft: '聚焦左侧分屏', paneRight: '聚焦右侧分屏', paneUp: '聚焦上方分屏', paneDown: '聚焦下方分屏',
  splitRight: '向右拆分分屏', splitDown: '向下拆分分屏', reconnect: '断线重连', copy: '复制', paste: '粘贴',
}
const label = action => action.startsWith('tab') ? t('切换到标签 {0}', action.slice(3)) : t(labels[action])
const reasons = {
  modifier: '不能只用修饰键，请同时按下其他键。',
  unsupported: '不支持此键，请换一个组合键。',
  fixed: '此键已用于导航、查找、命令输入或缩放，不能重新绑定。',
  system: '这是系统或浏览器保留的快捷键。',
  altGr: 'Windows 使用 Ctrl+Alt 输入 AltGr 字符，请换一个组合键。',
  plain: '普通键和仅带 Shift 的普通键用于输入，请添加其他修饰键。',
  control: '仅带 Ctrl 的组合键保留给 Shell 控制命令。',
  option: 'macOS 使用 Option 输入特殊字符，请添加其他修饰键。',
  meta: '仅带 Alt 的组合键保留给 Shell 的 Meta 操作。',
}

export function ShortcutPreferences({ h, R, settings, saving, onChange }) {
  const [recording, setRecording] = R.useState('')
  const [notice, setNotice] = R.useState(null)
  const [selected, setSelected] = R.useState([])
  const raw = settings['terminal.shortcuts'] || ''
  const platform = shortcutPlatform()
  const mac = platform === 'mac'
  const display = chord => chord ? (mac ? chord.replace('Meta+', 'Cmd+').replace('Alt+', 'Option+') : chord) : t('未绑定')
  const button = (text, onClick, props) => h('button', { type: 'button', className: 'sd-btn ghost', onClick, ...props }, text)
  const apply = value => {
    setRecording(''); setNotice(null)
    onChange({ 'terminal.shortcuts': value })
  }
  const change = (at, changes) => {
    const result = changeShortcuts(raw, changes, platform)
    setRecording('')
    if (result.conflicts.length) setNotice({ at, previous: raw, ...result })
    else apply(result.raw)
  }
  const reset = (at, actions) => change(at, Object.fromEntries(actions.map(id => [id, shortcutFor(id, '', platform)])))
  const capture = (id, event) => {
    event.stopPropagation()
    if (event.key !== 'Tab') event.preventDefault()
    if (event.repeat) return
    const chord = shortcutFromEvent(event)
    const issue = event.getModifierState?.('AltGraph') ? 'altGr' : shortcutIssue(id, chord, platform)
    if (event.key === 'Escape' || event.key === 'Tab') setRecording('')
    if (issue) { setNotice({ at: id, issue }); return }
    change(id, { [id]: chord })
  }
  const feedback = id => {
    if (notice?.at !== id) return null
    if (notice.issue) return h('small', { role: 'alert' }, t(reasons[notice.issue]))
    // A settings broadcast or group reset must not let an old confirmation overwrite the draft.
    if (notice.previous !== raw) return null
    return h('div', { className: 'sd-sc-conflict', role: 'alert' },
      t('快捷键冲突。继续将解除以下操作的绑定：{0}', notice.conflicts.map(label).join(', ')),
      button(t('确认替换'), () => apply(notice.raw)), button(t('取消'), () => setNotice(null)))
  }
  const row = id => {
    const current = shortcutFor(id, raw, platform), original = shortcutFor(id, '', platform)
    const active = recording === id, name = label(id), checked = selected.includes(id)
    const deferred = id === 'copy' || id === 'paste'
    return h('tr', { key: id, 'data-shortcut': id },
      h('th', { scope: 'row' }, h('label', null,
        h('input', { type: 'checkbox', checked, 'aria-label': t('选择：{0}', name),
          onChange: () => setSelected(checked ? selected.filter(item => item !== id) : [...selected, id]) }), name),
        deferred && h('small', null, t('下一个新终端生效'))),
      h('td', null, button(active ? t('请按组合键…') : display(current), event => {
        event.currentTarget.focus(); setNotice(null); setRecording(active ? '' : id)
      }, {
        className: 'sd-sc-key', 'aria-label': t('修改{0}快捷键：{1}', name, display(current)),
        'aria-pressed': active, 'data-shortcut-recording': active || undefined,
        onKeyDown: active ? event => capture(id, event) : undefined,
        onBlur: () => { if (active) setRecording('') },
      }),
      /^(split|pane)/.test(id) && /^Alt\+[^+]+$/.test(current) && h('small', { className: 'sd-sc-warn' }, t('此组合会占用 Shell 的 Meta 键。')),
      feedback(id)),
      h('td', null, display(original)),
      h('td', null, button(t('用默认'), () => reset(id, [id]), { disabled: current === original, 'aria-label': t('恢复{0}默认快捷键', name) }),
        button(t('清除'), () => change(id, { [id]: '' }), { disabled: !current, 'aria-label': t('清除{0}快捷键', name) })))
  }
  return h('fieldset', { className: 'sd-shortcuts', id: 'sd-control-terminal.shortcuts', disabled: saving, 'aria-label': t('快捷键') },
    h('div', { className: 'sd-sc-head' }, h('h4', null, t('快捷键')),
      button(t('恢复选中项'), () => reset('selected', selected), { disabled: !selected.length }),
      button(t('恢复全部快捷键'), () => apply(''), { disabled: !raw })),
    h('small', null, t('点击当前快捷键后按下新组合，Esc 取消。保存后窗口快捷键立即生效；复制和粘贴在新建或重连终端时生效。')),
    h('small', { className: 'sd-sc-warn' }, t('Alt + 数字切换标签时会占用 Shell 按键。重连键仅在断开连接时生效。')),
    mac && h('label', null, h('input', { id: 'sd-control-terminal.optionAsAlt', type: 'checkbox', role: 'switch', className: 'sd-switch',
      checked: settings['terminal.optionAsAlt'] === true, onChange: event => onChange({ 'terminal.optionAsAlt': event.target.checked }) }),
      t('将 Option 用作 Alt（Meta）'), ' · ', t('下一个新终端生效')),
    feedback('selected'),
    h('table', null, h('thead', null, h('tr', null, h('th', null, t('操作')), h('th', null, t('当前快捷键')),
      h('th', null, t('默认快捷键')), h('th', null, t('更改绑定')))), h('tbody', null, shortcutActions.map(row))))
}
