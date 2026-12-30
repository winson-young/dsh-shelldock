import { t } from './i18n.js'
import { fileBrowserErrorMessage, remoteParent } from './file-browser-model.js'
import { transferKindLabel } from './transfer-dialog.js'

function incomplete(issues) {
  const messages = []
  if (issues.unreadable) messages.push(t('无法读取或已变更的目录：{0}', issues.unreadable))
  if (issues.invalid) messages.push(t('条目或元数据异常：{0}', issues.invalid))
  if (issues.size) messages.push(t('大小未知或超出精度的文件：{0}', issues.size))
  if (issues.entries) messages.push(t('已达到条目数量或名称长度上限'))
  if (issues.depth) messages.push(t('已达到 32 层子目录上限'))
  if (issues.directories) messages.push(t('已达到 512 个目录上限'))
  if (issues.matches) messages.push(t('只显示前 300 个匹配项'))
  return t('结果不完整：{0}', messages.join(' · '))
}

function scanError(error) {
  if (error?.status === 504 || error?.code === 'SCAN_TIMEOUT') return t('扫描超时，请缩小范围后重试。')
  if (error?.code === 'SFTP_NOT_DIRECTORY') return t('仅可扫描真实目录，不能扫描链接路径。')
  if (error?.code === 'INVALID_SCAN') return t('扫描参数无效，请检查搜索内容。')
  return fileBrowserErrorMessage(error).title
}

export function FileScan({ h, R, api, sessionId, controller, job, onClose, notify }) {
  const { kind, path, showHidden } = job
  const search = kind === 'search'
  const title = search ? t('搜索名称或路径') : t('统计目录大小')
  const [query, setQuery] = R.useState('')
  const [busy, setBusy] = R.useState('')
  const [result, setResult] = R.useState(null)
  const [error, setError] = R.useState(null)
  const active = R.useRef(null)
  const input = R.useRef(null), dismiss = R.useRef(null)
  const close = () => { active.current?.abort(); onClose() }

  async function run(target) {
    if (active.current) return
    const task = new AbortController()
    active.current = task
    const { signal } = task
    setBusy(target ? 'locate' : 'scan')
    setError(null)
    dismiss.current?.focus()
    try {
      if (target) {
        // Reveal the link itself: probing it as a directory could open its target.
        const link = target.type === 'symlink'
        const located = await controller.navigateSafe(link ? remoteParent(target.path) : target.path, {
          signal, locate: true, ...(link ? { revealName: target.path.slice(target.path.lastIndexOf('/') + 1) } : {}),
        })
        if (signal.aborted) return
        if (located) onClose()
        else notify?.(t('无法定位该项目，请检查路径和读取权限。'), 'error')
      } else {
        setResult(null)
        const data = await api('/files/scan', { method: 'POST', signal,
          body: { sessionId, path, kind, showHidden, ...(search ? { query: query.trim() } : {}) } })
        if (!signal.aborted) setResult(data)
      }
    } catch (cause) {
      if (!signal.aborted) setError(cause)
    } finally {
      if (active.current === task) active.current = null
      if (!signal.aborted) setBusy('')
    }
  }

  R.useLayoutEffect(() => {
    setBusy(''); setResult(null); setError(null); setQuery('')
    if (search) input.current?.focus()
    else void run()
    return () => { active.current?.abort(); active.current = null }
  }, [sessionId, controller, kind, path, showHidden])

  function keyDown(event) {
    event.stopPropagation()
    if (event.nativeEvent?.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); close() }
    if (event.key !== 'Tab') return
    const controls = event.currentTarget.querySelectorAll('button:enabled,input:enabled')
    const first = controls[0], last = controls[controls.length - 1]
    if (event.target === (event.shiftKey ? first : last)) {
      event.preventDefault(); (event.shiftKey ? last : first)?.focus()
    }
  }

  const scope = !search ? t('含隐藏项；按路径累加普通文件的逻辑大小，硬链接分别计数，不代表磁盘占用。')
    : showHidden ? t('包含隐藏项。') : t('跳过隐藏文件和隐藏目录。')
  const pending = busy === 'locate' ? t('正在定位…') : t('正在扫描目录…')
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay', 'data-scan-kind': kind,
    onMouseDown: event => { if (event.target === event.currentTarget) close() } },
    h('div', { className: 'sd-dialog xd-file-dialog xd-scan', role: 'dialog', 'aria-modal': true, 'aria-label': title, onKeyDown: keyDown },
      h('header', { className: 'sd-dialog-head' }, title,
        h('button', { type: 'button', className: 'sd-iconbtn', onClick: close, 'aria-label': t('关闭') }, '✕')),
      h('div', { className: 'sd-dialog-body' },
        h('bdi', { className: 'xd-scan-path', dir: 'ltr' }, path),
        h('p', { className: 'xd-dialog-hint' }, scope, ' ', t('递归读取目录，不跟随符号链接。')),
        search ? h('form', { className: 'xd-scan-form', onSubmit: event => { event.preventDefault(); if (query.trim()) void run() } },
          h('input', { ref: input, type: 'text', className: 'sd-input', autoComplete: 'off', spellCheck: false, maxLength: 256,
            value: query, readOnly: !!busy, 'aria-label': title, placeholder: t('名称或路径，如 src/index'),
            onChange: event => { setQuery(event.target.value); setResult(null); setError(null) } }),
          h('button', { type: 'submit', className: 'sd-btn primary', disabled: !!busy || !query.trim() }, t('搜索'))) : null,
        search ? h('p', { className: 'xd-dialog-hint' }, t('含 / 时匹配完整路径，否则匹配名称。不区分大小写。')) : null,
        h('div', { role: 'status', className: 'xd-scan-status' },
          busy ? pending : null,
          result && !result.complete ? h('p', { className: 'xd-scan-warning' }, incomplete(result.issues)) : null,
          result && !busy ? (search ? t('检查了 {0} 项，找到 {1} 项', result.scanned, result.items.length)
            : h('div', null, h('strong', null, result.complete ? t('总计 {0} 字节', result.bytes.toLocaleString())
              : t('已统计 {0} 字节（部分）', result.bytes.toLocaleString())),
              h('p', { className: 'xd-dialog-hint' }, t('普通文件 {0} · 子目录 {1} · 跳过链接 {2}、特殊文件 {3}',
                result.files, result.directories, result.links, result.special)))) : null),
        error ? h('p', { className: 'xd-dialog-error', role: 'alert' }, scanError(error)) : null,
        search && result?.items.length ? h('div', { className: 'xd-scan-results' }, result.items.map(item =>
          h('button', { key: item.path, type: 'button', onClick: () => run(item), disabled: !!busy,
            title: t('定位：{0}', item.path) },
            h('span', null, item.type === 'special' ? t('特殊文件') : transferKindLabel(item.type === 'unknown' ? null : item.type)),
            h('bdi', { dir: 'ltr' }, item.path)))) : null),
      h('footer', { className: 'sd-dialog-foot' },
        !search && error ? h('button', { type: 'button', className: 'sd-btn primary', onClick: () => run() }, t('重试')) : null,
        h('button', { ref: dismiss, type: 'button', className: 'sd-btn ghost', onClick: close }, busy ? t('取消') : t('关闭')))))
}
