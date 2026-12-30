import { t } from './i18n.js'

const PAGE_SIZE = 100
const DETAIL_LIMIT = 5000
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB']

export function formatNetworkValue(value, rate = false) {
  if (!Number.isFinite(value) || value < 0) return '—'
  let i = 0
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++ }
  const number = i ? value.toFixed(value >= 100 ? 0 : 1) : String(Math.round(value * 10) / 10)
  return number + ' ' + units[i] + (rate ? '/s' : '')
}

export function formatEndpoint(ip, port) {
  if (!ip) return '—'
  if (port == null) return ip
  return (ip.includes(':') ? '[' + ip + ']' : ip) + ':' + port
}

function title(entry) {
  const name = entry.kind === 'listen' ? formatEndpoint(entry.localIp, entry.localPort)
    : entry.pid == null ? '—' : entry.pid + '-' + (entry.name || '—')
  return entry.proto.toUpperCase() + ' ' + name
}

function splitter(h, height, resize) {
  const adjust = value => resize(Math.max(20, Math.min(80, Math.round(value))))
  return h('div', { className: 'xd-pd-split', role: 'separator', tabIndex: 0, 'aria-orientation': 'horizontal',
    'aria-label': t('调整连接详情高度'), 'aria-valuenow': height, 'aria-valuemin': 20, 'aria-valuemax': 80,
    onPointerDown(e) {
      if (e.button !== 0) return
      e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerMove(e) {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      const box = e.currentTarget.parentElement.parentElement.getBoundingClientRect()
      if (box.height) adjust(100 * (box.bottom - e.clientY) / box.height)
    },
    onKeyDown(e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      e.preventDefault(); e.stopPropagation(); adjust(height + (e.key === 'ArrowUp' ? 5 : -5))
    } })
}

function CopyMenu({ h, R, menu, close, notify }) {
  const ref = R.useRef(null)
  R.useLayoutEffect(() => {
    const el = ref.current
    el.showPopover?.()
    el.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - el.offsetWidth - 4)) + 'px'
    el.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - el.offsetHeight - 4)) + 'px'
    el.firstElementChild.focus({ preventScroll: true })
    const outside = e => { if (!el.contains(e.target)) close() }
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', close)
      if (el.isConnected) el.hidePopover?.()
    }
  }, [menu])
  async function copy(text) {
    close(); menu.anchor.focus({ preventScroll: true })
    try { await navigator.clipboard.writeText(text); notify?.(t('已复制到剪贴板'), 'info') }
    catch { notify?.(t('复制失败：浏览器未授予剪贴板权限'), 'error') }
  }
  const item = (label, text) => h('button', { type: 'button', role: 'menuitem', onClick: () => copy(text) }, label)
  return h('div', { ref, className: 'xd-pd-menu', role: 'menu', popover: 'manual', 'aria-label': menu.ip,
    onBlur: e => { if (!e.currentTarget.contains(e.relatedTarget)) close() },
    onContextMenu: e => e.preventDefault(),
    onKeyDown(e) {
      e.stopPropagation()
      if (e.key === 'Escape') { e.preventDefault(); close(); menu.anchor.focus() }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); (e.target.nextElementSibling || e.target.previousElementSibling).focus()
      }
    } },
    item(t('复制 IP'), menu.ip), item(t('复制地址'), formatEndpoint(menu.ip, menu.port)))
}

function connectionRow(h, row, selected, ref, select, open) {
  const { remoteIp, remotePort, state, localIp, localPort } = row
  function popup(e) {
    e.preventDefault(); e.stopPropagation()
    const mouse = e.type === 'contextmenu' && (e.clientX || e.clientY)
    const box = mouse ? null : e.currentTarget.getBoundingClientRect()
    select(row.id)
    open({ anchor: e.currentTarget, x: box ? box.left : e.clientX, y: box ? box.bottom : e.clientY,
      id: row.id, ip: remoteIp, port: remotePort })
  }
  const values = [remoteIp, remotePort ?? '—', state, formatNetworkValue(row.upBps, true), formatNetworkValue(row.downBps, true),
    formatNetworkValue(row.upBytes), formatNetworkValue(row.downBytes), formatEndpoint(localIp, localPort)]
  return h('tr', { key: row.id, tabIndex: 0, ref: selected ? ref : null, 'aria-selected': selected, 'aria-haspopup': 'menu',
    title: t('右键或按 Enter 复制 IP 或地址'), onClick: () => select(row.id), onContextMenu: popup,
    onKeyDown: e => { if (e.key === 'Enter' || e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) popup(e) } },
    values.map((value, key) => h('td', { key }, value)))
}

export function NetworkDetails({ h, R, request, entries, stale, notify, truncated }) {
  const [tabs, setTabs] = R.useState([])
  const [active, activate] = R.useState(null)
  const [height, resize] = R.useState(46)
  const [menu, setMenu] = R.useState(null)
  const tabRef = R.useRef(null), rowRef = R.useRef(null)
  function switchTo(id) { setMenu(null); activate(id) }
  R.useEffect(() => {
    if (!request?.id) return
    const tab = { id: request.id, label: title(request), page: 0, selection: null }
    setTabs(current => current.some(item => item.id === tab.id) ? current : [...current, tab])
    switchTo(tab.id)
  }, [request])

  // Keep only identity and navigation in each tab. Rows always come from the unfiltered frame.
  const tab = tabs.find(item => item.id === active)
  const entry = tab && entries.find(item => item.id === active)
  const rows = entry?.connections || []
  const count = Math.min(rows.length, DETAIL_LIMIT)
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE))
  const index = tab?.selection == null ? -1 : rows.findIndex(row => row.id === tab.selection)
  const selected = index >= 0 && index < count ? rows[index] : null
  const page = selected ? Math.floor(index / PAGE_SIZE) : Math.min(tab?.page ?? 0, pages - 1)
  const start = page * PAGE_SIZE
  function navigate(page, selection) {
    setTabs(current => current.map(item => item.id === active ? { ...item, page, selection } : item))
    setMenu(null)
  }
  R.useLayoutEffect(() => { tabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [active])
  R.useLayoutEffect(() => {
    rowRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active, page, index, tab?.selection])
  const validMenu = menu && selected?.id === menu.id && selected.remoteIp === menu.ip && selected.remotePort === menu.port
  R.useEffect(() => {
    if (menu && !validMenu) setMenu(null)
    if (tab && !stale && (tab.page !== page || (tab.selection != null && !selected))) navigate(page, selected?.id ?? null)
  }, [active, entries, stale, validMenu])
  if (!tab) return null

  function close(item, i) {
    setTabs(tabs.filter(other => other !== item))
    if (item === tab) switchTo((tabs[i + 1] || tabs[i - 1])?.id ?? null)
  }
  const warning = stale ? t('旧快照，连接状态和流量不是实时数据。')
    : truncated ? t('采集已截断，部分连接可能未显示。') : null
  const empty = !entry ? stale || truncated ? t('当前快照未包含此目标。') : t('当前已找不到此监听地址或进程。')
    : !count ? t('当前没有可显示的连接。') : null
  const labels = [t('远程 IP'), t('远程端口'), t('状态'), t('上传速度'), t('下载速度'), t('已上传'), t('已下载'), t('本地地址')]
  return h('section', { className: 'xd-pd xd-nd', style: { flexBasis: height + '%' }, 'aria-label': t('连接详情'), 'data-stale': stale },
    splitter(h, height, resize),
    h('div', { className: 'xd-pd-tabs', role: 'tablist', 'aria-label': t('连接详情') },
      tabs.map((item, i) => h('div', { key: item.id, ref: item === tab ? tabRef : null },
        h('button', { type: 'button', role: 'tab', 'aria-selected': item === tab, title: item.label, onClick: () => switchTo(item.id) }, item.label),
        h('button', { type: 'button', 'aria-label': t('关闭详情：{0}', item.label), onClick: () => close(item, i) }, '×')))),
    pages > 1 && h('div', { className: 'xd-pd-actions' },
      h('button', { type: 'button', 'aria-label': t('上一页'), disabled: !page, onClick: () => navigate(page - 1, null) }, '‹'),
      `${page + 1} / ${pages}`,
      h('button', { type: 'button', 'aria-label': t('下一页'), disabled: page + 1 === pages, onClick: () => navigate(page + 1, null) }, '›')),
    h('div', { className: 'xd-nd-pane', role: 'tabpanel', 'aria-label': tab.label },
      warning && h('div', { role: 'status', className: 'xd-nd-warning' }, warning),
      (entry?.detailsTruncated || rows.length > DETAIL_LIMIT) &&
        h('div', { role: 'status', className: 'xd-nd-warning' }, t('详情已截断，最多显示前 {0} 条连接。', DETAIL_LIMIT)),
      empty ? h('div', { role: 'status', className: 'xd-pd-note' }, empty)
        : h('div', { key: active + ':' + page, className: 'xd-nd-scroll', onScroll: () => setMenu(null) },
          h('table', { 'aria-label': tab.label },
            h('thead', null, h('tr', null, labels.map(label => h('th', { key: label, scope: 'col' }, label)))),
            h('tbody', null, rows.slice(start, start + PAGE_SIZE).map(row =>
              connectionRow(h, row, row === selected, rowRef, id => navigate(page, id), setMenu))))),
      validMenu && h(CopyMenu, { h, R, menu, notify, close: () => setMenu(null) })))
}
