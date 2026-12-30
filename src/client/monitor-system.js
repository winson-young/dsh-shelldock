import { t } from './i18n.js'
import { formatBytes, formatDuration } from './tools.js'

// Use the same explicit field list for both the dialog and the clipboard.
export function systemRows(info) {
  const unknown = t('未知')
  const text = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ').trim() : ''
  const valid = n => Number.isFinite(n) && n >= 0
  const bytes = n => valid(n) ? formatBytes(n) : unknown
  const disk = info.disk
  return [
    [t('主机名'), text(info.hostname) || unknown],
    [t('操作系统'), text(info.os) || unknown],
    [t('内核'), text(info.kernel) || unknown],
    [t('架构'), text(info.arch) || unknown],
    [t('CPU 型号'), text(info.cpuModel) || unknown],
    [t('逻辑核数'), Number.isSafeInteger(info.cpuCount) && info.cpuCount > 0 ? String(info.cpuCount) : unknown],
    [t('总内存'), bytes(info.memoryBytes)],
    [t('运行时间'), valid(info.uptimeSeconds) ? formatDuration(info.uptimeSeconds) : unknown],
    [t('IP 地址'), (Array.isArray(info.ips) && info.ips.map(text).filter(Boolean).join(', ')) || unknown],
    [t('根分区 / · 已用 / 总量'), disk ? bytes(disk.usedBytes) + ' / ' + bytes(disk.totalBytes) : unknown],
  ]
}

export function systemText(rows) {
  return rows.map(([key, value]) => key + ': ' + value).join('\n')
}

function errorMessage(code) {
  if (code === 'MONITOR_TIMEOUT') return t('读取系统信息超时。')
  if (code === 'MONITOR_INVALID_OUTPUT') return t('远端系统信息输出无效或不完整，请重试')
  return t('无法读取系统信息，请检查连接和远端执行权限。')
}

export function SystemDialog({ h, R, api, sessionId, title, onClose }) {
  const root = R.useRef(null)
  const [attempt, retry] = R.useState(0)
  const [result, setResult] = R.useState(null)
  const [copied, setCopied] = R.useState(null)
  R.useLayoutEffect(() => {
    const dialog = root.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  R.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => {
      setResult({ error: 'MONITOR_TIMEOUT' })
      controller.abort()
    }, 15000)
    // Strict Mode may synchronously unmount and replay the initial effect.
    queueMicrotask(async () => {
      if (signal.aborted) return
      try {
        const { info } = await api('/monitor/system?sessionId=' + encodeURIComponent(sessionId), { signal })
        if (!signal.aborted) setResult(info ? { info } : { error: 'MONITOR_INVALID_OUTPUT' })
      } catch (error) {
        if (!signal.aborted) setResult({ error: error?.code || 'failed' })
      } finally { clearTimeout(timer) }
    })
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, sessionId, attempt])
  const rows = result?.info && systemRows(result.info)
  async function copy() {
    try { await navigator.clipboard.writeText(systemText(rows)); setCopied(true) }
    catch { setCopied(false) }
  }
  return h('dialog', { ref: root, className: 'xd-mon-system', 'aria-label': t('系统信息'),
    onKeyDown: e => e.stopPropagation(), onCancel: e => { e.preventDefault(); onClose() },
    onClick: e => { if (e.target === root.current) onClose() } },
    h('div', { className: 'sd-dialog' },
      h('header', { className: 'sd-dialog-head' }, h('strong', null, t('系统信息')), h('bdi', null, title),
        h('button', { className: 'sd-iconbtn', type: 'button', 'aria-label': t('关闭'), onClick: onClose }, '✕')),
      rows ? h('dl', null, rows.map(([key, value]) => h('div', { key }, h('dt', null, key), h('dd', null, value))))
        : result ? h('p', { role: 'alert' }, errorMessage(result.error)) : h('p', { role: 'status' }, t('正在读取…')),
      h('footer', { className: 'sd-dialog-foot' },
        copied !== null && h('span', { role: 'status' }, copied ? t('已复制到剪贴板') : t('复制失败：浏览器未授予剪贴板权限')),
        rows ? h('button', { className: 'sd-btn', type: 'button', onClick: copy }, t('复制'))
          : result && h('button', { className: 'sd-btn', type: 'button', onClick: () => { setResult(null); retry(attempt + 1) } }, t('重试')))))
}
