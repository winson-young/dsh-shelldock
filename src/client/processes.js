import { getLanguage, t } from './i18n.js'
import { ProcessDetails } from './process-details.js'
import { createPoller, DEFAULT_SORT, identity, sortBy, processPage } from './process-model.js'

const sessions = new WeakMap() // keyed by tab screen cache, replaced on reconnect
const columns = ['pid', 'name', 'cpu', 'rssBytes', 'user', 'command', 'exe']

function message(code) {
  if (code === 'PROCESS_UNSUPPORTED') return t('仅支持 Linux 服务器，请检查远端基础工具。')
  if (code === 'PROCESS_DENIED') return t('无权读取进程，请检查 /proc 权限。')
  if (code === 'PROCESS_BUSY') return t('上一次采样尚未结束。')
  if (code === 'MONITOR_TIMEOUT') return t('读取进程超时。')
  if (code === 'PROCESS_INVALID_OUTPUT') return t('进程数据不完整，请重试。')
  if (code === 'NOT_CONNECTED') return t('SSH 连接已断开')
  if (code === 'EXEC_DISABLED') return t('此主机的 exec 通道已关闭')
  return t('无法读取进程，请检查连接和执行权限。')
}

function memory(bytes) {
  if (bytes < 1024 ** 2) return `${bytes / 1024} KiB`
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`
}

function cell(row, key) {
  if (row[key] == null) return '—'
  if (key === 'rssBytes') return memory(row[key])
  if (key === 'cpu') return row.cpu.toFixed(1) + '%'
  return row[key]
}

function watch(root, poll, onPause) {
  let exposed = !globalThis.IntersectionObserver
  const sync = () => {
    const visible = exposed && !document.hidden
    if (!visible) onPause()
    poll.visible(visible)
  }
  const observer = globalThis.IntersectionObserver && new IntersectionObserver(entries => {
    exposed = entries.at(-1).isIntersecting
    sync()
  })
  observer?.observe(root)
  document.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    document.removeEventListener('visibilitychange', sync)
    observer?.disconnect()
    poll.visible(false)
  }
}

function ProcessMenu({ h, R, menu, open, close, notify }) {
  const ref = R.useRef(null)
  R.useLayoutEffect(() => {
    const panel = ref.current
    panel.showPopover?.()
    panel.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - panel.offsetWidth)) + "px"
    panel.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - panel.offsetHeight)) + "px"
    panel.querySelector('button:not(:disabled)')?.focus()
    function dismiss(e) { if (!panel.contains(e.target)) close() }
    document.addEventListener('pointerdown', dismiss, true)
    return () => document.removeEventListener('pointerdown', dismiss, true)
  }, [menu])
  const row = menu.row
  async function copy(text) {
    close()
    try { await navigator.clipboard.writeText(text); notify?.(t('已复制到剪贴板'), 'info') }
    catch { notify?.(t('复制失败，请检查剪贴板权限。'), 'error') }
  }
  const item = (label, onClick, disabled) => h('button', { type:'button', role:'menuitem', className:'sd-btn ghost', onClick, disabled }, label)
  return h('div', { ref, className:'xd-proc-menu', role:'menu', popover:'manual',
    onKeyDown:e => { if (e.key === 'Escape') { e.stopPropagation(); close(); menu.trigger.focus() } },
    onBlur:e => { if (!e.currentTarget.contains(e.relatedTarget)) close() } },
    item(t('打开详情'), () => open(row), !identity(row)),
    item(t('复制 PID'), () => copy(String(row.pid))),
    item(t('复制命令行'), () => copy(row.command), !row.command))
}

export function ProcessesTool({ h, R, api, sessionId, activeSession, onReconnect, notify }) {
  const online = activeSession.status === 'connected' && activeSession.execEnabled === true
  const root = R.useRef(null), poll = R.useRef(null), chosen = R.useRef(null)
  const owner = activeSession.screenCache || activeSession
  const cached = sessions.get(owner)
  const [state, update] = R.useState(() => ({ data: cached?.id === sessionId ? cached.data : null, stale: true }))
  const [filters, change] = R.useState({ query: '', sort: DEFAULT_SORT, page: 0, selection: null })
  const [request, inspectRow] = R.useState(null), [menu, context] = R.useState(null)
  const { data, stale, loading, error } = state
  const entries = data?.entries || []
  const { query, sort, selection } = filters
  const { current, count, pages, rows, selected } = R.useMemo(() => processPage(entries, filters), [data, filters])
  const live = online && !stale
  R.useEffect(() => {
    if (!online) return
    const sampler = createPoller(
      signal => api('/processes?sessionId=' + encodeURIComponent(sessionId), { signal }),
      patch => {
        if (patch.data) {
          sessions.set(owner, { id: sessionId, data: patch.data })
          context(prev => prev && patch.data.entries.some(row => identity(row) && identity(row) === identity(prev.row)) ? prev : null)
          change(prev => prev.selection && !patch.data.entries.some(row => identity(row) === prev.selection)
            ? { ...prev, selection: null } : prev)
        }
        if (patch.stale) context(null)
        update(prev => ({ ...prev, ...patch }))
      })
    poll.current = sampler
    return watch(root.current, sampler, () => { context(null); update(prev => ({ ...prev, loading:false, stale:true })) })
  }, [online, api, sessionId, owner])
  const position = selected ? rows.indexOf(selected) : -1
  R.useLayoutEffect(() => {
    if (live) chosen.current?.scrollIntoView({ block:'nearest', inline:'nearest' })
  }, [position, current, selection, live])
  const select = row => change(prev => ({ ...prev, selection:identity(row) }))
  function open(row) {
    context(null)
    if (!identity(row) || !live) return
    select(row)
    inspectRow({ pid:row.pid, startTime:row.startTime, name:row.name })
  }
  const button = (text, onClick, disabled, title) => h('button', { type:'button', className:'sd-btn ghost', onClick, disabled, title }, text)
  const labels = ['PID', t('名称'), 'CPU%', t('内存 RSS'), t('用户'), t('命令行'), t('可执行路径')]
  const reset = () => change(prev => ({ ...prev, sort: DEFAULT_SORT, page:0 }))
  const turn = page => change(prev => ({ ...prev, page, selection:null }))
  const sources = { ps:t('ps 生命周期均值'), delta:t('相邻采样差值，单核为 100%'), fallback:t('BusyBox 无均值，首次按 0 显示') }
  const hint = t('单核为 100%，多线程可超过 100%。首次取 ps 生命周期均值，BusyBox 缺均值时显示 0。')
  const missing = t('权限或工具受限，无法读取的字段显示 —。')
  const banner = !online ? t('SSH 连接已断开') : error ? message(error) : ''
  return h('div', { ref:root, className:'xd-tool xd-processes', 'data-stale':!live },
    banner && h('div', { className:'sd-banner error', role:'status' }, banner,
      !online && onReconnect && button(t('重新连接'), () => onReconnect(activeSession))),
    h('div', { className:'xd-proc-bar' },
      h('input', { type:'search', className:'sd-input', value:query, 'aria-label':t('筛选进程'), placeholder:t('名称、用户或命令行'),
        onChange:e => change({ ...filters, query:e.target.value, page:0 }) }),
      button(t('默认排序'), reset, sort.key === 'cpu' && sort.descending, t('按 CPU 降序排列')),
      button(t('刷新'), () => poll.current?.refresh(), !online || loading, t('刷新进程快照'))),
    h('div', { className:'xd-proc-info' },
      h('span', null, t('{0} 个远端进程', count), query && ` / ${entries.length}`),
      data && h('time', { dateTime:data.sampledAt }, new Date(data.sampledAt).toLocaleTimeString(getLanguage())),
      h('span', { className:live ? '' : 'xd-proc-warn' }, !live && data ? t('旧快照') : loading ? t('采样中…') : live ? t('每 2 秒') : null),
      h('span', { tabIndex:0, title:hint, 'aria-label':hint }, t('CPU 口径'), ' ⓘ'),
      data?.limited && h('span', { tabIndex:0, title:missing, 'aria-label':missing }, t('部分字段受限')),
      data?.truncated && h('span', { className:'xd-proc-warn' }, t('结果已截断'))),
    h('div', { className:'xd-proc-scroll' },
      h('table', { 'aria-label':t('远端进程快照') },
        h('thead', null, h('tr', null, columns.map((key,i) => h('th', { key, scope:'col',
          'aria-sort':sort.key !== key ? 'none' : sort.descending ? 'descending' : 'ascending' },
          h('button', { type:'button', title:key === 'cpu' ? hint : labels[i], onClick:() => change({ ...filters, sort:sortBy(sort,key), page:0 }) },
            labels[i], sort.key === key ? (sort.descending ? ' ↓' : ' ↑') : ''))))),
        h('tbody', null, rows.length ? rows.map(row => h('tr', { key:identity(row) || row.pid, tabIndex:live ? 0 : -1,
          'aria-selected':selected === row, ref:selected === row ? chosen : null,
          'aria-label':[row.pid, row.name, row.user].filter(Boolean).join(' · '),
          title:identity(row) ? t('双击或按 Enter 打开详情') : t('缺少启动时间，无法核对进程身份。'),
          onClick:() => live && select(row), onDoubleClick:() => open(row),
          onKeyDown:e => { if (e.key === 'Enter') { e.preventDefault(); open(row) } },
          onContextMenu:e => {
            e.preventDefault()
            if (!live) return
            select(row)
            context({ row, x:e.clientX, y:e.clientY, trigger:e.currentTarget })
          } }, columns.map(key => {
            const value = cell(row,key)
            return h('td', { key, title:row[key] == null ? missing : key === 'cpu' ? sources[row.cpuSource] : String(value) }, value)
          }))) : h('tr', null, h('td', { colSpan:columns.length }, query ? t('没有匹配的进程') : loading ? t('正在读取远端进程…') : '—'))))),
    pages > 1 && h('div', { className:'xd-proc-pages' }, button('‹', () => turn(current-1), !current, t('上一页')),
      `${current+1} / ${pages}`, button('›', () => turn(current+1), current+1 === pages, t('下一页'))),
    live && menu && h(ProcessMenu, { h, R, menu, open, notify, close:() => context(null) }),
    h(ProcessDetails, { h, R, api, sessionId, online, request, entries, complete:live && !data?.truncated, notify }))
}
