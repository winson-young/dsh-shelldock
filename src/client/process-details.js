import { t } from './i18n.js'

// Mirror the host allowlist. Never retain raw responses or copy unlisted properties.
const safeNames = new Set(['LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_MONETARY',
  'LC_NUMERIC', 'LC_TIME', 'TZ', 'PATH', 'HOME', 'PWD', 'SHELL', 'TERM', 'COLORTERM', 'COLUMNS', 'LINES'])
const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ') : ''

function snapshot(detail) {
  const denied = new Set(Array.isArray(detail.restricted) ? detail.restricted : [])
  const fields = { name: t('名称'), user: t('用户'), command: t('命令行'), exe: t('可执行路径'), cwd: t('工作目录') }
  const rows = [['PID', String(detail.pid)]]
  for (const [key, label] of Object.entries(fields)) {
    rows.push([label, denied.has(key) ? t('需要 root 权限') : clean(detail[key]) || '-'])
  }
  const restricted = denied.has('environment')
  const lines = []
  let filtered = detail.environmentFiltered === true
  if (!restricted && Array.isArray(detail.environment)) {
    const seen = new Set()
    for (const entry of detail.environment) {
      if (!safeNames.has(entry?.name) || seen.has(entry.name) || typeof entry.value !== 'string' ||
          entry.value.length > 2048 || entry.value !== clean(entry.value)) {
        filtered = true; continue
      }
      seen.add(entry.name)
      lines.push(entry.name + '=' + entry.value)
    }
  }
  return { fields: rows, lines, restricted, filtered, truncated: detail.truncated === true }
}

function allText(data) {
  const text = data.fields.map(([key, value]) => key + ': ' + value)
  text.push(t('环境变量') + ':', ...(data.lines.length ? data.lines : [data.restricted ? t('需要 root 权限') : '-']))
  if (data.filtered) text.push(t('已过滤敏感或其他环境变量。'))
  if (data.truncated) text.push(t('详情已截断。'))
  return text.join('\n')
}

function message(code) {
  switch (code) {
    case 'DISCONNECTED': return t('连接已断开，无法读取进程详情。')
    case 'OFFLINE': return t('连接已恢复，请重新读取进程详情。')
    case 'PROCESS_GONE': return t('进程已退出。')
    case 'PROCESS_DENIED': return t('没有权限读取该进程的详情。')
    case 'PROCESS_UNSUPPORTED': return t('此服务器不支持进程详情。')
    case 'PROCESS_INVALID_OUTPUT': return t('进程详情无效，请重新读取。')
    case 'MONITOR_TIMEOUT': return t('读取进程详情超时。')
    default: return t('无法读取进程详情，请检查连接后重试。')
  }
}

function separator(h, vertical, value, resize) {
  const adjust = next => resize(Math.max(20, Math.min(80, Math.round(next))))
  return h('div', { className: 'xd-pd-split', role: 'separator', tabIndex: 0,
    'aria-orientation': vertical ? 'vertical' : 'horizontal', 'aria-valuenow': value, 'aria-valuemin': 20, 'aria-valuemax': 80,
    'aria-label': vertical ? t('调整字段与环境变量的宽度') : t('调整进程详情高度'),
    onPointerDown(e) {
      if (e.button !== 0) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
    },
    onPointerMove(e) {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      const pane = e.currentTarget.parentElement
      const box = (vertical ? pane : pane.parentElement).getBoundingClientRect()
      adjust(vertical ? 100 * (e.clientX - box.left) / box.width : 100 * (box.bottom - e.clientY) / box.height)
    },
    onKeyDown(e) {
      const step = vertical ? { ArrowLeft: -5, ArrowRight: 5 } : { ArrowDown: -5, ArrowUp: 5 }
      if (!Object.hasOwn(step, e.key)) return
      e.preventDefault(); e.stopPropagation(); adjust(value + step[e.key])
    } })
}

function EnvironmentMenu({ h, R, menu, close, copy, lines }) {
  const ref = R.useRef(null)
  R.useLayoutEffect(() => {
    const el = ref.current
    el.showPopover?.()
    el.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - el.offsetWidth - 4)) + 'px'
    el.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - el.offsetHeight - 4)) + 'px'
    el.firstElementChild.focus({ preventScroll: true })
    const outside = e => { if (!el.contains(e.target)) close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      window.removeEventListener('resize', close)
      if (el.isConnected) el.hidePopover?.()
    }
  }, [menu])
  const line = lines[menu.index]
  function item(label, text) {
    return h('button', { type: 'button', role: 'menuitem', onClick: () => { close(); copy(text) } }, label)
  }
  return h('div', { ref, className: 'xd-pd-menu', role: 'menu', popover: 'manual', 'aria-label': t('环境变量'),
    onContextMenu: e => e.preventDefault(), onKeyDown(e) {
      e.stopPropagation()
      if (e.key === 'Escape') { e.preventDefault(); close(); menu.anchor.focus(); return }
      const buttons = [...e.currentTarget.children], i = buttons.indexOf(e.target)
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus()
      }
    } }, item(t('复制值'), line.slice(line.indexOf('=') + 1)), item(t('复制一行'), line), item(t('复制全部'), lines.join('\n')))
}

function Environment({ h, R, data, copy }) {
  const [menu, setMenu] = R.useState(null)
  const { lines, filtered, restricted } = data
  return h('div', { className: 'xd-pd-env', onScroll: () => setMenu(null) },
    h('strong', null, t('环境变量')),
    filtered && h('div', { className: 'xd-pd-note' }, t('已过滤敏感或其他环境变量。')),
    lines.length ? lines.map((line, index) => h('button', { type: 'button', key: index, 'aria-haspopup': 'menu',
      onContextMenu: e => { e.preventDefault(); e.stopPropagation(); setMenu({ index, x: e.clientX, y: e.clientY, anchor: e.currentTarget }) },
      onClick: e => { const box = e.currentTarget.getBoundingClientRect(); setMenu({ index, x: box.left, y: box.bottom, anchor: e.currentTarget }) },
    }, line)) : h('div', null, restricted ? t('需要 root 权限') : '-'),
    menu && h(EnvironmentMenu, { h, R, menu, copy, lines, close: () => setMenu(null) }))
}

function Detail({ h, R, api, sessionId, online, notify, tab, active, missing, width, resize }) {
  const [result, setResult] = R.useState(null)
  const { pid, startTime } = tab
  // Each keyed tab owns its request. Selection and list refresh never start a read.
  R.useEffect(() => {
    if (!online) { setResult({ code: 'OFFLINE' }); return }
    if (missing) { setResult({ code: 'PROCESS_GONE' }); return }
    if (result) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => { controller.abort(); setResult({ code: 'MONITOR_TIMEOUT' }) }, 15000)
    queueMicrotask(async () => {
      if (signal.aborted) return
      try {
        const query = '?sessionId=' + encodeURIComponent(sessionId) + '&pid=' + pid + '&startTime=' + startTime
        const { detail } = await api('/processes/detail' + query, { signal })
        if (signal.aborted) return
        setResult(detail?.pid === pid && detail.startTime === startTime
          ? { data: snapshot(detail) } : { code: 'PROCESS_INVALID_OUTPUT' })
      } catch (error) {
        if (!signal.aborted) setResult({ code: error?.code || 'failed' })
      } finally { clearTimeout(timer) }
    })
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, sessionId, pid, startTime, online, missing, !!result])
  if (!active) return null
  const code = !online ? 'DISCONNECTED' : missing ? 'PROCESS_GONE' : result?.code
  const data = !code && result?.data
  async function copy(text) {
    if (!online || !data) return
    try { await navigator.clipboard.writeText(text); notify?.(t('已复制到剪贴板'), 'info') }
    catch { notify?.(t('复制失败：浏览器未授予剪贴板权限'), 'error') }
  }
  const body = data ? h('div', { className: 'xd-pd-cols', style: { gridTemplateColumns: `minmax(0,${width}fr) 6px minmax(0,${100 - width}fr)` } },
    h('dl', null, data.truncated && h('div', { className: 'xd-pd-note' }, t('详情已截断。')),
      data.fields.map(([name, value]) => h('div', { key: name }, h('dt', null, name), h('dd', null, value)))),
    separator(h, true, width, resize), h(Environment, { h, R, data, copy }))
    : h('div', { role: 'status', className: 'xd-pd-note' }, code ? message(code) : t('正在读取…'))
  return h(R.Fragment, null,
    h('div', { className: 'xd-pd-actions' },
      h('button', { type: 'button', disabled: !data, onClick: () => data && copy(allText(data)) }, t('复制全部')),
      h('button', { type: 'button', disabled: !online || !result || missing, onClick: () => setResult(null) }, t('重新读取'))),
    h('div', { role: 'tabpanel', className: 'xd-pd-body', 'aria-label': tab.label }, body))
}

export function ProcessDetails({ h, R, api, sessionId, online, request, entries, complete, notify }) {
  const [tabs, setTabs] = R.useState([])
  const [active, select] = R.useState(null)
  const [height, setHeight] = R.useState(46)
  const [width, setWidth] = R.useState(52)
  const selected = R.useRef(null)
  R.useEffect(() => {
    if (!online || !request) return
    const { pid, startTime, name } = request
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof startTime !== 'string' || !/^[0-9]+$/.test(startTime)) return
    const id = pid + ':' + startTime
    const tab = { pid, startTime, id, label: pid + '-' + (clean(name) || '-') }
    setTabs(current => current.some(item => item.id === id) ? current : [...current, tab])
    select(id)
  }, [request])
  R.useLayoutEffect(() => { selected.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [active])
  if (!tabs.length) return null
  function close(tab, i) {
    setTabs(tabs.filter(item => item !== tab))
    if (active === tab.id) select((tabs[i + 1] || tabs[i - 1])?.id ?? null)
  }
  return h('section', { className: 'xd-pd', style: { flexBasis: height + '%' }, 'aria-label': t('进程详情') },
    separator(h, false, height, setHeight),
    h('div', { className: 'xd-pd-tabs', role: 'tablist', 'aria-label': t('进程详情') },
      tabs.map((tab, i) => h('div', { key: tab.id, ref: tab.id === active ? selected : null },
        h('button', { type: 'button', role: 'tab', 'aria-selected': tab.id === active, title: tab.label, onClick: () => select(tab.id) }, tab.label),
        h('button', { type: 'button', 'aria-label': t('关闭详情：{0}', tab.label), onClick: () => close(tab, i) }, '×')))),
    tabs.map(tab => h(Detail, { key: tab.id, tab, active: tab.id === active, h, R, api, sessionId, online, notify, width, resize: setWidth,
      missing: complete && !entries.some(row => row.pid === tab.pid && (row.startTime == null || row.startTime === tab.startTime)) })))
}
