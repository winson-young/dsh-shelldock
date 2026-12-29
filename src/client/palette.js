import { t } from './i18n.js'

const normalize = text => text.normalize('NFKC').toLowerCase()

// Keep the caller's group and priority order, including when a query matches multiple groups.
function results(items, query) {
  const words = normalize(query).split(/\s+/).filter(Boolean)
  if (!words.length) return items
  return items.filter(item => {
    const searchable = normalize([item.label, item.detail, item.group].join(' '))
    return words.every(word => searchable.includes(word))
  })
}

export function CommandPalette({ React, items, onClose }) {
  const h = React.createElement
  const dialog = React.useRef(null)
  const field = React.useRef(null)
  const selected = React.useRef(null)
  const listId = React.useId()
  const [query, setQuery] = React.useState('')
  const [activeId, setActiveId] = React.useState(null)
  const matches = results(items, query)
  const index = Math.max(0, matches.findIndex(item => item.id === activeId))
  const active = matches[index]

  React.useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    field.current.focus()
    return () => node.close()
  }, [])
  React.useLayoutEffect(() => {
    if (!index && selected.current) selected.current.parentElement.scrollTop = 0
    else selected.current?.scrollIntoView({ block: 'nearest' })
  }, [index, query])

  const choose = item => {
    // Restore the opener before an action moves focus to another dialog or terminal.
    dialog.current.close()
    onClose()
    item.run()
  }
  const navigate = event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return
    if (!active) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!event.repeat) choose(active)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const delta = event.key === 'ArrowUp' ? -1 : 1
      setActiveId(matches[(index + delta + matches.length) % matches.length].id)
    }
  }

  const prompt = t('搜索服务器、会话或操作')
  return h('dialog', { className: 'sd-palette', ref: dialog, 'aria-label': t('命令面板'),
    onKeyDown: event => event.stopPropagation(),
    onCancel: event => { event.preventDefault(); onClose() },
    onClick: event => { if (event.target === event.currentTarget) onClose() } },
    h('header', null,
      h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 },
        h('circle', { cx: 10, cy: 10, r: 6.5 }), h('path', { d: 'm15 15 5 5', strokeLinecap: 'round' })),
      h('input', { ref: field, role: 'combobox', 'aria-expanded': true, 'aria-autocomplete': 'list', 'aria-controls': listId,
        'aria-activedescendant': active ? `${listId}-${index}` : undefined, 'aria-label': prompt, placeholder: prompt,
        autoComplete: 'off', spellCheck: false, value: query, onKeyDown: navigate,
        onChange: event => { setQuery(event.target.value); setActiveId(null) } }),
      h('button', { type: 'button', onClick: onClose, 'aria-label': t('关闭命令面板') }, 'Esc')),
    h('div', { id: listId, className: 'sd-palette-results', role: 'listbox', 'aria-label': t('搜索结果') },
      matches.map((item, i) => h(React.Fragment, { key: item.id },
        item.group && item.group !== matches[i - 1]?.group && h('div', { className: 'sd-palette-group', 'aria-hidden': true }, item.group),
        h('div', { role: 'option', id: `${listId}-${i}`, ref: i === index ? selected : null, 'aria-selected': i === index,
          'aria-label': [item.group, item.label, item.detail].filter(Boolean).join(' · '),
          onMouseDown: event => event.preventDefault(), onClick: () => choose(item) },
          h('bdi', null, item.label), item.detail && h('small', { dir: 'auto' }, item.detail),
          i === index && h('kbd', { 'aria-hidden': true }, 'Enter'))))),
    !active && h('p', { role: 'status' }, t('没有匹配的结果，请试试其他关键词。')),
    h('footer', null, h('kbd', null, '↑ ↓'), t('选择'), h('kbd', null, 'Enter'), t('确认'),
      h('span', { role: 'status' }, t('{0} 个结果', matches.length))))
}
