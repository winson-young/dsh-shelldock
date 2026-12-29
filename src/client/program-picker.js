import { hostMessage, t } from './i18n.js'

/** The picker is mounted only while open; history and the selection belong to this draft. */
export function visitDirectory(history, directory, index) {
  if (index !== undefined) return { paths: history.paths, index }
  if (history.paths[history.index] === directory) return history
  const paths = [...history.paths.slice(0, history.index + 1), directory].slice(-64)
  return { paths, index: paths.length - 1 }
}

export function programEntries(listing, query) {
  const needle = query.trim().toLowerCase()
  const separator = listing.platform === 'windows' ? '\\' : '/'
  const prefix = listing.directory.replace(listing.platform === 'windows' ? /[\\/]+$/ : /\/+$/, '') + separator
  return listing.entries.filter(entry => entry.name.toLowerCase().includes(needle))
    .map(entry => ({ ...entry, path: prefix + entry.name }))
}

// A running older host may support directory browsing but not drive discovery.
// Always send an absolute root: on Windows bare D: means the last directory on D.
export function programTarget(value, windows) {
  if (!windows) return value
  const path = value.trim().replace(/^"(.+)"$/, '$1')
  return /^[a-z]:$/i.test(path) ? path.toUpperCase() + '\\' : path
}

const driveOf = path => /^[a-z]:[\\/]/i.test(path) ? path.slice(0, 2).toUpperCase() + '\\' : ''

export function programDrives(directory, locations, visited = []) {
  const active = driveOf(directory)
  const known = new Set(locations.drives)
  if (active) known.add(active)
  for (const path of visited) {
    const root = driveOf(path)
    if (root) known.add(root)
  }
  const manual = []
  if (locations.unavailable || locations.partial || known.size < 2) {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZAB') {
      const root = letter + ':\\'
      if (!known.has(root)) manual.push(root)
    }
  }
  return { active, roots: [...known].sort(), manual }
}

// Only these labels belong to the host picker; leave paths and unknown names untouched.
function placeName({ label, path }) {
  if (path === '~') return t('主目录')
  if (label === '根目录') return t('根目录')
  if (label === '应用程序') return t('应用程序')
  if (label === '用户程序') return t('用户程序')
  return label
}

export function EditorProgramPicker({ h, R, api, initialPath, onCancel, onSelect }) {
  const { useState, useRef, useEffect } = R
  const [listing, setListing] = useState({ directory: '', entries: [] })
  const [locations, setLocations] = useState({ busy: true, drives: [], places: [{ path: '~' }] })
  const [history, setHistory] = useState({ paths: [], index: -1 })
  const [address, setAddress] = useState(initialPath)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const dialog = useRef(null)
  const input = useRef(null)
  const list = useRef(null)
  const generation = useRef(0)
  const editing = useRef(false)
  const locationRequest = useRef(0)
  const focusList = useRef(false)
  const { directory, parent, platform, truncated } = listing
  const entries = programEntries(listing, query)
  const windows = locations.windows || platform === 'windows' || (!platform && /^[a-z]:/i.test(initialPath))
  const { active: activeDrive, roots, manual } = windows ? programDrives(directory, locations, history.paths) : {}
  const load = async (raw, index) => {
    const target = programTarget(raw, windows || !platform)
    const ticket = ++generation.current
    editing.current = false
    setAddress(target)
    focusList.current = list.current?.contains(document.activeElement)
    if (focusList.current || document.activeElement?.closest('.sd-program-arrows')) input.current?.focus({ preventScroll: true })
    setSelected(null)
    setLoading(true)
    setError('')
    try {
      const data = await api('/local-programs' + (target ? '?directory=' + encodeURIComponent(target) : ''))
      if (ticket !== generation.current) return
      setListing(data)
      setHistory(prev => visitDirectory(prev, data.directory, index))
      setQuery('')
      if (!editing.current) {
        setAddress(data.directory)
        setSelected(data.selectedFile)
      }
    } catch (e) {
      if (ticket === generation.current) setError(e?.rawMessage ? { rawMessage: e.rawMessage } : e?.message || String(e))
    } finally {
      if (ticket === generation.current) setLoading(false)
    }
  }
  const refreshLocations = async () => {
    const request = ++locationRequest.current
    setLocations(prev => ({ ...prev, busy: true }))
    try {
      const data = await api('/local-program-locations')
      if (locationRequest.current === request) setLocations(data)
    } catch {
      if (locationRequest.current === request) setLocations(prev => ({ ...prev, busy: false, unavailable: true }))
    }
  }
  useEffect(() => {
    refreshLocations()
    load(initialPath)
    input.current?.focus()
    return () => { locationRequest.current++; generation.current++ }
  }, [])
  useEffect(() => {
    if (loading || !focusList.current) return
    focusList.current = false
    if (!error && !editing.current && document.activeElement === input.current) {
      list.current?.querySelector('[role=option]')?.focus()
    }
  }, [listing, loading, error])
  useEffect(() => {
    if (!list.current) return
    list.current.scrollTop = 0
    list.current.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [listing, query])

  const travel = step => {
    const index = history.index + step
    if (history.paths[index]) load(history.paths[index], index)
  }
  const keyDown = event => {
    if (event.altKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation()
      if (event.key === 'ArrowUp') { if (parent) load(parent) }
      else travel(event.key === 'ArrowLeft' ? -1 : 1)
    } else if (event.key === 'Tab') {
      const items = [...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled)')].filter(el => el.tabIndex >= 0)
      const first = items[0]; const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
  }
  const nav = (label, caption, action, disabled, title = label) => h('button', {
    type: 'button', className: 'sd-btn ghost', 'aria-label': label, title, disabled, onClick: action,
  }, caption)
  const shortcut = (label, path, drive) => h('button', {
    type: 'button', key: path, className: 'sd-program-place', title: path,
    'aria-current': (drive ? activeDrive === path : directory === path) ? 'location' : undefined,
    onClick: () => load(path),
  }, label)
  const select = full => {
    editing.current = false
    setAddress(directory)
    setError('')
    setSelected(full)
  }
  const selectedIndex = entries.findIndex(item => item.path === selected)
  const option = ({ name, kind, path }, i) => {
    const folder = kind === 'directory'
    return h('button', {
      key: path, type: 'button', role: 'option', title: path, 'aria-selected': path === selected,
      tabIndex: i === Math.max(selectedIndex, 0) ? 0 : -1, disabled: loading,
      onClick: () => folder ? load(path) : select(path),
      onDoubleClick: () => { if (!folder) onSelect(path) },
      onKeyDown: e => {
        const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: entries.length - 1 }[e.key]
        if (next === undefined || e.altKey) return
        e.preventDefault()
        list.current.children[next]?.focus()
      },
    }, h('span', { 'aria-hidden': true }, folder ? '📁' : '⚙'), h('span', null, name), h('small', null, folder ? t('文件夹') : t('可执行程序')))
  }
  const note = windows
    ? t('浏览的是宿主电脑，不是浏览器所在设备。只显示文件夹和扩展名为 .exe 的程序。')
    : t('浏览的是宿主电脑，不是浏览器所在设备。只显示文件夹和可执行程序。')
  const { drives, places, busy, partial, unavailable } = locations
  const feedback = busy ? t('正在读取可用位置…') : windows && (unavailable || partial || !drives.length)
    ? t('盘符列表可能不完整，可在地址栏左侧选择其他盘符，或输入 D: 回车。')
    : unavailable && !platform && error ? t('可手动输入完整目录路径，例如 Windows 盘符 D:\\，再按回车。')
    : unavailable || partial ? t('快捷位置加载不完整，请刷新或输入完整路径。') : ''
  return h('div', { className: 'sd-overlay2', style: { zIndex: 140 }, 'data-editor-program-picker': '', onMouseDown: e => { if (e.target === e.currentTarget) onCancel() } },
    h('div', { className: 'sd-dialog sd-program-picker', role: 'dialog', 'aria-modal': true, 'aria-label': t('选择外部编辑器程序'), ref: dialog, onKeyDown: keyDown },
      h('header', { className: 'sd-dialog-head' }, t('选择外部编辑器程序'),
        h('button', { type: 'button', className: 'sd-iconbtn', onClick: onCancel, 'aria-label': t('关闭程序选择') }, '✕')),
      h('div', { className: 'sd-dialog-body' },
        h('p', { className: 'sd-program-picker-note' }, note),
        h('div', { className: 'sd-program-places', role: 'group', 'aria-label': t('常用位置') },
          windows && drives.length > 0 && drives.length <= 5 ? h('div', { className: 'sd-program-drives' }, h('span', null, t('盘符')),
            drives.map(root => shortcut(root.slice(0, 2), root, true))) : null,
          places.map(item => shortcut(placeName(item), item.path, false)),
          nav(t('刷新常用位置'), '↻', refreshLocations, busy, t('重新读取盘符和常用位置'))),
        feedback ? h('small', { role: 'status' }, feedback) : null,
        h('form', { className: 'sd-program-nav', onSubmit: e => { e.preventDefault(); load(address.trim()) } },
          h('div', { className: 'sd-program-arrows' },
            nav(t('后退'), '←', () => travel(-1), history.index <= 0, t('后退 (Alt+←)')),
            nav(t('前进'), '→', () => travel(1), history.index + 1 >= history.paths.length, t('前进 (Alt+→)')),
            nav(t('上一级'), '↑', () => load(parent), !parent, t('上一级 (Alt+↑)'))),
          windows ? h('select', { className: 'sd-select', 'aria-label': t('切换盘符'), title: t('切换盘符'), value: activeDrive,
            onChange: e => load(e.target.value) },
            !activeDrive ? h('option', { value: '', disabled: true }, t('盘符')) : null,
            roots.map(root => h('option', { key: root, value: root }, root)),
            manual.length ? h('optgroup', { label: t('其他盘符（未确认是否可用）') },
              manual.map(root => h('option', { key: root, value: root }, root))) : null) : null,
          h('input', { ref: input, className: 'sd-input', 'aria-label': t('宿主目录路径'), placeholder: windows ? t('输入盘符、目录或程序完整路径') : t('输入目录或程序完整路径'),
            spellCheck: false, autoComplete: 'off', value: address, onChange: e => { editing.current = true; setSelected(null); setAddress(e.target.value) } }),
          h('button', { type: 'submit', className: 'sd-btn ghost' }, t('前往'))),
        error ? h('div', { className: 'sd-banner error', role: 'alert' }, error.rawMessage ? hostMessage(error.rawMessage) : error, directory ? t(' 仍显示上一个目录。') : '') : null,
        h('div', { className: 'sd-program-filter' },
          h('span', { title: directory, role: 'status' }, loading ? t('正在读取目录…') : directory ? directory : t('请选择位置')),
          h('input', { type: 'search', className: 'sd-input', 'aria-label': t('筛选当前目录'), placeholder: t('筛选当前目录'), value: query,
            onChange: e => { setQuery(e.target.value); setSelected(null) } })),
        truncated ? h('small', null, t('仅显示并筛选前 500 项，也可在地址栏输入程序完整路径。')) : null,
        h('div', { ref: list, className: 'sd-program-list', role: 'listbox', 'aria-label': t('宿主电脑的文件夹与可执行程序'), 'aria-busy': loading },
          entries.length ? entries.map(option) : h('p', null, loading ? t('正在读取…') : query ? t('没有匹配项，试试其他名称。') : !directory ? t('请选择其他位置。') : t('此目录没有子文件夹或可执行程序。'))),
        h('div', { className: 'sd-program-selection', 'aria-live': 'polite', title: selected || '' }, selected ? t('已选宿主程序：{0}', selected) : windows ? t('单击文件夹进入，双击程序选用。输入 D: 可换盘，也可粘贴完整路径后按 Enter。') : t('单击文件夹进入，双击程序选用。也可粘贴完整路径后按 Enter。'))),
      h('footer', { className: 'sd-dialog-foot' },
        nav(t('取消'), t('取消'), onCancel, false),
        h('button', { type: 'button', className: 'sd-btn primary', disabled: loading || !selected, onClick: () => onSelect(selected) }, t('使用此程序')))))
}
