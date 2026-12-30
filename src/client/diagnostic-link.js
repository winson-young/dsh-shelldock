import { t } from './i18n.js'
import { identity } from './process-model.js'
import { DiagnosticSummary } from './diagnostic-summary.js'

// Only a sort key or a verified process identity crosses tools. Never use
// substring search for a PID: it would also match ports, peers and names.
export function diagnosticFilters(request, sessionId, tool) {
  if (!sessionId || request?.sessionId !== sessionId || request.tool !== tool) return null
  const keys = tool === 'processes' ? ['cpu', 'rssBytes'] : ['connectionCount', 'upBps', 'downBps']
  const { key, pid, startTime } = request
  if (!keys.includes(key)) return null
  const owner = pid == null ? null : identity(request)
  if (pid != null && (!owner || !Number.isSafeInteger(pid) || pid <= 0 || typeof startTime !== 'string' || !/^[0-9]{1,20}$/.test(startTime))) return null
  return { query:'', page:0, sort:{ key, descending:true }, owner, selection:tool === 'processes' ? owner : null }
}

export function useDiagnosticLink(R, root, request, sessionId, tool, change) {
  R.useLayoutEffect(() => {
    const filters = diagnosticFilters(request, sessionId, tool)
    if (!filters) return
    change(filters)
    const scroll = root.current?.querySelector('.xd-proc-scroll')
    if (scroll) scroll.scrollTop = scroll.scrollLeft = 0
    root.current?.querySelector('input[type=search]')?.focus({ preventScroll:true })
  }, [request, sessionId, tool, change])
}

export function DiagnosticActions({ h, R, sessionId, tool, live, selected, data, filters, change, onDiagnose, notify, count }) {
  const [preview, show] = R.useState(null)
  const process = tool === 'processes'
  const { owner } = filters
  const verified = identity(selected)
  const jump = () => {
    if (!live || !verified) return
    onDiagnose(sessionId, process ? 'network' : 'processes', { key:process ? 'connectionCount' : 'cpu',
      pid:selected.pid, startTime:selected.startTime })
  }
  const open = () => {
    const { sampledAt, truncated, limited, source } = data
    show({ kind:process ? 'process' : 'network', row:selected, sampledAt, truncated, limited, origin:source, stale:!live })
  }
  const clear = () => change(prev => ({ ...prev, owner:null, selection:null, query:'', page:0 }))
  if (!owner && !selected && !preview) return null
  return h('div', { className:'xd-proc-bar xd-diagnostic-actions' },
    owner && h('span', { role:'status' }, 'PID ' + owner.split(':')[0],
      !live ? t(' · 待核对') : !count ? t(' · 未匹配，目标可能已退出、受限或不在本次采样内') : t(' · 启动时间一致')),
    owner && h('button', { type:'button', className:'sd-btn ghost', onClick:clear }, t('清除定位')),
    selected && onDiagnose && h('button', { type:'button', className:'sd-btn ghost', disabled:!live || !verified,
      title:!verified ? t('缺少启动时间，无法核对进程身份。') : undefined, onClick:jump }, process ? t('定位所属连接') : t('定位所属进程')),
    selected && h('button', { type:'button', className:'sd-btn ghost', 'aria-haspopup':'dialog', onClick:open }, t('选取诊断摘要')),
    preview && h(DiagnosticSummary, { h, R, source:preview, stale:preview.stale || !live || !selected, notify, onClose:() => show(null) }))
}
