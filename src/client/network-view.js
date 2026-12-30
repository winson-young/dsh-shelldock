import { t, getLanguage } from './i18n.js'
import { createPoller, watch, RowMenu } from './tool-poll.js'
import { NetworkDetails, formatNetworkValue } from './network-details.js'
import { columns, DEFAULT_SORT, networkPage, sortBy } from './network-table.js'
import { DiagnosticActions, useDiagnosticLink } from './diagnostic-link.js'

function message(code) {
  if (code === 'NETWORK_UNSUPPORTED') return t('仅支持 Linux 服务器，请检查远端基础工具。')
  if (code === 'NETWORK_DENIED') return t('无权读取套接字，请检查 /proc 权限。')
  if (code === 'NETWORK_BUSY') return t('上一次采样尚未结束。')
  if (code === 'MONITOR_TIMEOUT') return t('读取网络连接超时。')
  if (code === 'NETWORK_INVALID_OUTPUT') return t('网络数据不完整，请重试。')
  if (code === 'NOT_CONNECTED') return t('SSH 连接已断开')
  if (code === 'EXEC_DISABLED') return t('此主机的 exec 通道已关闭')
  return t('无法读取网络连接，请检查连接和执行权限。')
}

function cell(row, key) {
  if (key === 'localIp' && !row.localIp) return row.kind === 'outbound' ? t('主动外连') : t('归属未知')
  if (key === 'proto') return row.proto.toUpperCase()
  if (key.endsWith('Bytes') || key.endsWith('Bps')) return formatNetworkValue(row[key], key.endsWith('Bps'))
  return row[key] ?? '—'
}

const empty = []
export function NetworkTool({ h, R, api, sessionId, activeSession, onReconnect, notify, diagnostic, onDiagnose }) {
  const online = activeSession.status === 'connected' && activeSession.execEnabled === true
  const root = R.useRef(null), poll = R.useRef(null), chosen = R.useRef(null)
  const [state, update] = R.useState({ stale:true })
  const [filters, change] = R.useState({ query:'', sort:DEFAULT_SORT, page:0, selection:null })
  const [request, inspectRow] = R.useState(null), [menu, context] = R.useState(null)
  useDiagnosticLink(R, root, diagnostic, sessionId, 'network', change)
  const { query, sort, selection } = filters
  const { data, stale, loading, error } = state
  const live = online && !stale
  const entries = data?.entries || empty
  const { current, count, pages, rows, selected } = R.useMemo(() => networkPage(entries, filters), [entries, filters])
  const warnings = R.useMemo(() => ({
    owner: entries.some(row => row.pid == null),
    missing: data?.source === 'ss' && entries.some(row => row.proto === 'tcp' && row.connectionCount && (row.upBps == null || row.downBps == null))
  }), [data, entries])
  R.useEffect(() => {
    if (!online) return
    const sampler = createPoller(
      (signal, reset) => api('/network?sessionId=' + encodeURIComponent(sessionId) + (reset ? '&reset=1' : ''), { signal }),
      patch => {
        if (patch.data) {
          const present = id => patch.data.entries.some(row => row.id === id)
          context(prev => prev && present(prev.id) ? prev : null)
          change(prev => prev.selection && !present(prev.selection) ? { ...prev, selection:null } : prev)
        }
        if (patch.stale) context(null)
        update(prev => ({ ...prev, ...patch }))
      }, 'NETWORK_INVALID_OUTPUT')
    poll.current = sampler
    return watch(root.current, sampler, () => { context(null); update(prev => ({ ...prev, loading:false, stale:true })) })
  }, [online, api, sessionId])
  const position = selected ? rows.indexOf(selected) : -1
  R.useLayoutEffect(() => {
    if (live) chosen.current?.scrollIntoView({ block:'nearest', inline:'nearest' })
  }, [position, current, selection, live])
  const select = row => change(prev => ({ ...prev, selection:row.id }))
  function open(row) {
    context(null)
    if (!live) return
    select(row)
    // Keep only the tab identity and caption, not the previous sample’s peer list.
    const { id, kind, proto, pid, name, localIp, localPort } = row
    inspectRow({ id, kind, proto, pid, name, localIp, localPort })
  }
  const button = (text, onClick, disabled, title) => h('button', { type:'button', className:'sd-btn ghost', onClick, disabled, title }, text)
  const labels = ['PID', t('名称'), t('监听 IP'), t('监听端口'), t('协议'), t('远程 IP 数'), t('连接数'), t('上传速度'), t('下载速度'), t('已上传'), t('已下载')]
  const reset = () => change(prev => ({ ...prev, sort: DEFAULT_SORT, page:0 }))
  const turn = page => change(prev => ({ ...prev, page, selection:null }))
  const hint = t('TCP 取当前连接的已确认发送字节与收到字节。速度按相邻采样差分，首次或手动刷新从 0 开始。UDP 不统计连接数和流量，缺失值为 —。')
  const banner = !online ? t('SSH 连接已断开') : error ? message(error) : ''
  return h('div', { ref:root, className:'xd-tool xd-network', 'data-stale':!live },
    banner && h('div', { className:'sd-banner error', role:'status' }, banner,
      !online && onReconnect && button(t('重新连接'), () => onReconnect(activeSession))),
    h('div', { className:'xd-proc-bar' },
      h('input', { type:'search', className:'sd-input', value:query, 'aria-label':t('筛选网络连接'), placeholder:t('名称、PID、监听端口、远程地址'),
        onChange:e => change({ ...filters, query:e.target.value, owner:null, selection:null, page:0 }) }),
      button(t('默认排序'), reset, sort.key === 'connectionCount' && sort.descending, t('按连接数降序排列')),
      button(t('查看连接'), () => open(selected), !live || !selected),
      button(t('刷新'), () => poll.current?.refresh(), !online || loading, t('刷新网络连接'))),
    h('div', { className:'xd-proc-info' },
      h('span', null, t('{0} 条远端网络连接摘要', count), query && ` / ${entries.length}`),
      data && h('time', { dateTime:data.sampledAt }, new Date(data.sampledAt).toLocaleTimeString(getLanguage())),
      h('span', { className:live ? '' : 'xd-proc-warn' }, !live && data ? t('旧快照') : loading ? t('采样中…') : live ? t('每 2 秒') : null),
      data && h('span', null, data.source === 'ss' ? 'ss -i' : t('/proc 回退 · 无 TCP 字节和速度')),
      h('span', { tabIndex:0, title:hint, 'aria-label':hint }, t('上行 = 服务器发出 · 下行 = 服务器收到'), ' ⓘ'),
      warnings.owner && h('span', { className:'xd-proc-warn' }, t('需要 root 才能看到其他用户的进程，未知归属显示 —。')),
      warnings.missing && h('span', { className:'xd-proc-warn' }, t('部分 TCP 指标不可用')),
      data?.limited && !warnings.owner && !warnings.missing && h('span', { className:'xd-proc-warn' }, t('部分字段受限')),
      data?.truncated && h('span', { className:'xd-proc-warn' }, t('结果已截断'))),
    h(DiagnosticActions, { h, R, sessionId, tool:'network', live, selected, data, filters, change, onDiagnose, notify, count }),
    h('div', { className:'xd-proc-scroll' },
      h('table', { 'aria-label':t('远端网络连接') },
        h('thead', null, h('tr', null, columns.map((key,i) => h('th', { key, scope:'col',
          'aria-sort':sort.key !== key ? 'none' : sort.descending ? 'descending' : 'ascending' },
          h('button', { type:'button', 'aria-label':labels[i], title:i >= 7 ? hint : labels[i], onClick:() => change({ ...filters, sort:sortBy(sort,key), page:0 }) },
            labels[i], sort.key === key ? (sort.descending ? ' ↓' : ' ↑') : ''))))),
        h('tbody', null, rows.length ? rows.map(row => h('tr', { key:row.id, tabIndex:live ? 0 : -1,
          'aria-selected':selected === row, ref:selected === row ? chosen : null,
          'aria-label':[row.pid, row.name, row.localIp, row.localPort, row.proto].filter(Boolean).join(' · '),
          title:t('双击或按 Enter 打开详情'),
          onClick:() => live && select(row), onDoubleClick:() => open(row),
          onKeyDown:e => { if (e.key === 'Enter') { e.preventDefault(); open(row) } },
          onContextMenu:e => {
            e.preventDefault()
            if (!live) return
            select(row)
            context({ id:row.id, x:e.clientX, y:e.clientY, trigger:e.currentTarget })
          } }, columns.map(key => {
            const value = cell(row, key)
            return h('td', { key, title:String(value) }, value)
          }))) : h('tr', null, h('td', { colSpan:columns.length }, query ? t('没有匹配的连接') : loading ? t('正在读取远端网络连接…') : live ? t('暂无 TCP 或 UDP 套接字') : '—'))))),
    pages > 1 && h('div', { className:'xd-proc-pages' }, button('‹', () => turn(current-1), !current, t('上一页')),
      `${current+1} / ${pages}`, button('›', () => turn(current+1), current+1 === pages, t('下一页'))),
    live && menu && selected?.id === menu.id && h(RowMenu, { h, R, menu, close:() => context(null) },
      h('button', { type:'button', role:'menuitem', className:'sd-btn ghost', onClick:() => open(selected) }, t('查看连接'))),
    h(NetworkDetails, { h, R, request, entries, stale:!live, notify, truncated:data?.truncated }))
}
