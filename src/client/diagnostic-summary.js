import { t } from './i18n.js'
import { MONITOR_SECTIONS } from '../shared/monitor-sections.js'

const labels = { load: '运行时间和负载', cpu: 'CPU', memory: '内存', swap: '交换空间',
  processes: '内存占用前五 · RSS', network: '网络', latency: '采样延迟', disk: '磁盘',
  process: '选定进程行', connection: '选定网络行' }
const states = new Set(['ESTAB', 'ESTABLISHED', 'SYN-SENT', 'SYN-RECV', 'FIN-WAIT-1', 'FIN-WAIT-2',
  'TIME-WAIT', 'CLOSE', 'CLOSED', 'CLOSE-WAIT', 'LAST-ACK', 'LISTEN', 'CLOSING', 'UNCONN', 'NEW-SYN-RECV'])
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
// Keep byte totals exact, avoid floating-point tails and never round a small nonzero rate to zero.
const number = value => !finite(value) ? '—' : Number.isInteger(value) ? String(value)
  : value < 0.001 ? '<0.001' : String(Number(value.toFixed(3)))
const integer = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '—'
const pid = value => Number.isSafeInteger(value) && value > 0 ? String(value) : '—'
const percent = value => finite(value) && value <= 100 ? number(value) : '—'
const allowed = (value, list) => list.includes(value) ? value : '—'
const timestamp = value => {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value)) return '—'
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : '—'
}
const row = (label, value, format = number) => [label, format(value)]
const memoryRows = value => [row('已用字节', value?.usedBytes), row('总字节', value?.totalBytes)]

// Project bounded, value-only fields. Never retain arbitrary IDs, names or errors.
export function createDiagnosticSnapshot(source) {
  const kind = allowed(source?.kind, ['monitor', 'process', 'network'])
  const sample = source?.sample, point = source?.point, net = source?.networkPoint, entry = source?.row
  const sections = []
  const add = (key, rows) => sections.push(Object.freeze({ key, label: labels[key],
    rows: Object.freeze(rows.map(value => Object.freeze(value))) }))
  if (kind === 'monitor') {
    const available = sample?.available !== false
    const value = input => available ? input : null
    for (const key of MONITOR_SECTIONS) {
      if (source?.visible?.[key] === false) continue
      if (key === 'load') add(key, [row('运行秒数', value(sample?.uptimeSeconds)), row('1 分钟负载', value(point?.load)),
        row('5 分钟负载', value(sample?.loadavg?.[1])), row('15 分钟负载', value(sample?.loadavg?.[2]))])
      if (key === 'cpu') add(key, [row('CPU 使用率 (%)', value(point?.cpu), percent), row('逻辑核数', value(sample?.cpuCount), integer)])
      if (key === 'memory' || key === 'swap') add(key, [row('使用率 (%)', value(point?.[key]), percent), ...memoryRows(available ? sample?.[key] : null)])
      if (key === 'network') add(key, [row('接收 (B/s)', value(net?.rx)), row('发送 (B/s)', value(net?.tx))])
      if (key === 'latency') add(key, [row('采样耗时 (ms)', value(point?.latency))])
      if (key === 'disk') add(key, [row('读取 (B/s)', value(point?.read)), row('写入 (B/s)', value(point?.write)),
        row('根分区使用率 (%)', value(point?.disk), percent), ...memoryRows(available ? sample?.disk : null)])
      if (key === 'processes') {
        const top = available && Array.isArray(sample?.topMemory) ? sample.topMemory.slice(0, 5) : []
        add(key, top.length ? top.map(item => ['PID / RSS (B)', pid(item?.pid) + ' / ' + number(item?.rssBytes)]) : [['PID / RSS (B)', '—']])
      }
    }
  } else if (kind === 'process') {
    add('process', [row('PID', entry?.pid, pid), row('CPU 使用率（单核 %）', entry?.cpu), row('RSS (B)', entry?.rssBytes),
      ['CPU 读数口径', allowed(entry?.cpuSource, ['delta', 'ps', 'fallback'])]])
  } else if (kind === 'network') {
    const statusCounts = new Map()
    if (Array.isArray(entry?.connections)) for (const item of entry.connections.slice(0, 5000)) {
      if (states.has(item?.state)) statusCounts.set(item.state, (statusCounts.get(item.state) || 0) + 1)
    }
    add('connection', [row('PID', entry?.pid, pid), ['协议', allowed(entry?.proto, ['tcp', 'udp'])],
      ['连接类型', allowed(entry?.kind, ['listen', 'outbound', 'unknown'])],
      row('本地端口', entry?.localPort, value => Number.isSafeInteger(value) && value >= 0 && value <= 65535 ? String(value) : '—'),
      row('远端地址数', entry?.remoteCount, integer), row('连接数', entry?.connectionCount, integer),
      row('发送 (B/s)', entry?.upBps), row('接收 (B/s)', entry?.downBps),
      row('累计发送 (B)', entry?.upBytes), row('累计接收 (B)', entry?.downBytes),
      ['已读取连接状态计数', [...statusCounts].sort(([a], [b]) => a.localeCompare(b)).map(([state, count]) => state + ': ' + count).join(', ') || '—']])
  }
  return Object.freeze({ kind, sampledAt: timestamp(kind === 'monitor' ? sample?.sampledAt : source?.sampledAt),
    origin: kind === 'network' ? allowed(source?.origin, ['ss', 'proc']) : null,
    truncated: source?.truncated === true || kind === 'network' && (entry?.detailsTruncated === true || entry?.connections?.length > 5000),
    limited: source?.limited === true, interfacesTruncated: kind === 'monitor' && sample?.interfacesTruncated === true,
    sections: Object.freeze(sections) })
}

export function diagnosticText(snapshot, selected, stale = false) {
  const sections = snapshot.sections.filter(section => selected.includes(section.key))
  if (!sections.length) return ''
  const source = snapshot.kind === 'monitor' ? t('Linux 监控采样') : snapshot.kind === 'process' ? t('进程列表采样') : t('网络连接采样') + ' · ' + snapshot.origin
  const lines = [t('诊断摘要 · 固定快照'), t('数据源：{0}', source), t('采样时间：{0}', snapshot.sampledAt),
    stale ? t('状态：旧快照，非实时') : t('状态：打开时的固定快照，非实时'), t('缺失值以 — 表示，不代表零。'),
    t('已省略身份、地址、名称、命令、路径、环境变量和凭据。')]
  if (snapshot.truncated) lines.push(t('采样或连接明细已截断，统计可能不完整。'))
  if (snapshot.limited) lines.push(t('采样权限受限，统计可能不完整。'))
  if (snapshot.interfacesTruncated && selected.includes('network')) lines.push(t('网卡列表不完整，仅统计已读取的网卡。'))
  if (selected.includes('network') && snapshot.kind === 'monitor') lines.push(t('网络速率采用打开时仪表盘所选网卡的统计范围。'))
  for (const section of sections) {
    lines.push('', '[' + t(section.label) + ']')
    for (const [label, value] of section.rows) lines.push(t(label) + ': ' + value)
  }
  return lines.join('\n')
}

export function DiagnosticSummary({ h, R, source, stale, onClose, notify }) {
  const root = R.useRef(null)
  const alive = R.useRef(false)
  const copying = R.useRef(false)
  const [snapshot] = R.useState(() => createDiagnosticSnapshot(source))
  const [selected, setSelected] = R.useState([])
  const [status, setStatus] = R.useState(null)
  const [busy, setBusy] = R.useState(false)
  const preview = diagnosticText(snapshot, selected, stale)
  R.useLayoutEffect(() => {
    const dialog = root.current
    const previous = dialog.ownerDocument.activeElement
    alive.current = true
    dialog.showModal()
    return () => {
      alive.current = false
      dialog.close()
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  async function copy() {
    if (!preview || copying.current || !alive.current) return
    copying.current = true; setBusy(true); setStatus(null)
    let succeeded = false
    try { await navigator.clipboard.writeText(preview); succeeded = true } catch { /* Never expose clipboard error text. */ }
    finally { copying.current = false }
    if (!alive.current) return
    setBusy(false); setStatus(succeeded)
    notify?.(succeeded ? t('已复制到剪贴板') : t('复制失败：浏览器未授予剪贴板权限'), succeeded ? 'info' : 'error')
  }
  return h('dialog', { ref: root, className: 'xd-diagnostic-summary', 'aria-label': t('复制诊断摘要'),
    onKeyDown: event => event.stopPropagation(),
    onCancel: event => { event.preventDefault(); onClose() },
    onClick: event => { if (event.target === root.current) onClose() } },
    h('div', { className: 'sd-dialog' },
      h('header', { className: 'sd-dialog-head' }, h('strong', null, t('复制诊断摘要')),
        h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': t('关闭'), onClick: onClose }, '✕')),
      h('div', { className: 'xd-diagnostic-body' },
        h('p', null, t('手动选择内容，核对固定快照预览后复制。不会重新采样、保存或发送给 AI。')),
        h('p', { className: 'xd-diagnostic-snapshot', 'data-stale': !!stale },
          stale ? t('状态：旧快照，非实时') : t('状态：打开时的固定快照，非实时'), ' · ', snapshot.sampledAt),
        h('fieldset', null, h('legend', null, t('选择摘要内容')),
          snapshot.sections.map(section => h('label', { key: section.key },
            h('input', { type: 'checkbox', checked: selected.includes(section.key), disabled: busy, 'data-summary-section': section.key,
              onChange: event => {
                const checked = event.currentTarget.checked
                setSelected(current => checked ? [...new Set([...current, section.key])] : current.filter(key => key !== section.key))
                setStatus(null)
              } }), t(section.label)))),
        !snapshot.sections.length && h('p', { role: 'status' }, t('没有可选的摘要内容。')),
        preview ? h('label', { className: 'xd-diagnostic-preview' }, h('span', null, t('摘要预览')),
          h('textarea', { readOnly: true, value: preview, rows: 12, spellCheck: false, 'aria-label': t('摘要预览') }))
          : h('p', { role: 'status' }, t('请先选择至少一项内容。'))),
      h('footer', { className: 'sd-dialog-foot' },
        status !== null && h('span', { role: status ? 'status' : 'alert' }, status ? t('已复制到剪贴板') : t('复制失败，可选中预览文字手动复制。')),
        h('button', { type: 'button', className: 'sd-btn ghost', onClick: onClose }, t('关闭')),
        h('button', { type: 'button', className: 'sd-btn', disabled: !preview || busy, onClick: copy }, busy ? t('正在复制…') : t('复制摘要')))))
}
