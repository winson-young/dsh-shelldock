/**
 * ShellDock storage administration panel. Plain React.createElement so it can be mounted from
 * ext.js / app.js without adding bundle dependencies:
 *   h(window.__ShellDockExt.StoragePanel, { h, R: React, api, notify, confirmed })
 * `confirmed(title, message)` is preferred when provided (falls back to window.confirm).
 * All state is local and refreshed through GET /storage/status after mutations.
 */

import { getLanguage, hostMessage, t } from './i18n.js'

function errorText(error) { return error?.rawMessage ? hostMessage(error.rawMessage) : error?.message || String(error) }
function errorState(error) { return error?.rawMessage ? { rawMessage: error.rawMessage } : errorText(error) }
function formatBytes(n) {
  const value = Number(n)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return value + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = value / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[i]
}
function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try { return date.toLocaleString(getLanguage(), { hour12: false }) } catch { return date.toISOString() }
}
function shortHash(value) { return typeof value === 'string' && value.length > 16 ? value.slice(0, 12) + '…' : (value || '—') }
function notifyUser(notify, text, kind) { try { if (typeof notify === 'function') notify(text, kind || '') } catch { /* notification is best-effort */ } }
async function confirmAction(confirmed, title, message) {
  try {
    const answer = typeof confirmed === 'function'
      ? confirmed(title, message)
      : (typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(message || title) : false)
    return Boolean(await answer)
  } catch { return false }
}
function listNames(list) { return Array.isArray(list) ? list.map(item => (item && typeof item === 'object' ? (item.name || '?') : String(item))).join(getLanguage() === 'en' ? ', ' : '、') : '' }
function legacyResultText(result) {
  if (!result || typeof result !== 'object') return ''
  const parts = []
  if (result.importId) parts.push(t('批次 {0}', result.importId))
  if (result.status) parts.push(t('状态 {0}', result.status))
  if (Array.isArray(result.sources)) parts.push(t('来源 {0} 个', result.sources.length))
  if (Array.isArray(result.warnings)) parts.push(t('提示 {0} 条', result.warnings.length))
  const labels = { cleaned: t('已清理'), alreadyCleaned: t('此前已清理'), missing: t('原文件缺失'), restored: t('已撤销恢复'), remainingCleaned: t('仍为已清理'), changed: t('已修改'), failed: t('失败') }
  for (const key of Object.keys(labels)) {
    if (Array.isArray(result[key]) && result[key].length) {
      const names = listNames(result[key].map(item => (item && typeof item === 'object' ? { name: item.name || item.code || '?' } : item)))
      parts.push(t('{0} {1} 个', labels[key], result[key].length) + (names ? t('（{0}）', names) : ''))
    }
  }
  if (result.cleanupError && result.cleanupError.code) parts.push(t('清理失败 {0}', result.cleanupError.code))
  return parts.join(' · ')
}

export function StoragePanel({ h, R, api, notify, confirmed }) {
  const [status, setStatus] = R.useState(null)
  const [loading, setLoading] = R.useState(false)
  const [busy, setBusy] = R.useState('')
  const [error, setError] = R.useState('')
  const [quotaMax, setQuotaMax] = R.useState('')
  const [quotaPrune, setQuotaPrune] = R.useState(true)
  const [selectedBackupId, setSelectedBackupId] = R.useState('')
  const [verifyReport, setVerifyReport] = R.useState(null)
  const [enforceReport, setEnforceReport] = R.useState(null)
  const [legacyDir, setLegacyDir] = R.useState('')
  const [legacyCleanup, setLegacyCleanup] = R.useState(false)
  const [legacyResult, setLegacyResult] = R.useState(null)
  const [auditFormat, setAuditFormat] = R.useState('json')
  const [auditLimit, setAuditLimit] = R.useState('100')
  const [auditAction, setAuditAction] = R.useState('')
  const [auditReject, setAuditReject] = R.useState(false)
  const [audit, setAudit] = R.useState(null)
  const [syncPayload, setSyncPayload] = R.useState('')
  const [syncKey, setSyncKey] = R.useState('')
  const [syncAad, setSyncAad] = R.useState('')
  const [syncOutput, setSyncOutput] = R.useState(null)

  const reload = R.useCallback(async (syncQuota) => {
    setLoading(true)
    setError('')
    try {
      const res = await api('/storage/status')
      const next = (res && res.status) || null
      setStatus(next)
      if (next && syncQuota) {
        const quota = next.quota || (next.usage && next.usage.quota) || {}
        setQuotaMax(quota.maxBytes === null || quota.maxBytes === undefined ? '' : String(quota.maxBytes))
        setQuotaPrune(quota.pruneBackups !== false)
      }
      const backups = (next && Array.isArray(next.backups)) ? next.backups : []
      setSelectedBackupId(prev => (prev && backups.some(b => b.id === prev)) ? prev : (backups[0] ? backups[0].id : ''))
    } catch (err) {
      setError(errorState(err))
    } finally { setLoading(false) }
  }, [api])

  R.useEffect(() => { reload(true) }, [reload])

  const act = async (name, fn, okMessage) => {
    setBusy(name)
    setError('')
    try {
      await fn()
      if (okMessage) notifyUser(notify, okMessage, '')
    } catch (err) {
      const message = errorText(err)
      setError(errorState(err))
      notifyUser(notify, message, 'error')
    } finally { setBusy('') }
  }
  const disabled = busy !== '' || loading

  function saveQuota() {
    const raw = String(quotaMax === null || quotaMax === undefined ? '' : quotaMax).trim()
    let maxBytes = null
    if (raw !== '') {
      const value = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
        const issue = { get message() { return t('配额必须是不小于 0 的整数，留空表示不限制') } }
        setError(issue)
        notifyUser(notify, issue.message, 'error')
        return
      }
      maxBytes = value
    }
    act('quota', async () => {
      const res = await api('/storage/quota', { method: 'POST', body: { maxBytes, pruneBackups: Boolean(quotaPrune) } })
      const quota = res.quota || {}
      setStatus(prev => prev ? { ...prev, quota, usage: res.usage || prev.usage } : prev)
      setQuotaMax(quota.maxBytes === null || quota.maxBytes === undefined ? '' : String(quota.maxBytes))
      setQuotaPrune(quota.pruneBackups !== false)
    }, t('配额已保存'))
  }

  function enforceQuota() {
    act('enforce', async () => {
      const res = await api('/storage/enforce-quota', { method: 'POST', body: {} })
      setEnforceReport(res.enforced || null)
      await reload(false)
      const evicted = (res.enforced && res.enforced.evicted) || {}
      const count = (Array.isArray(evicted.archiveRevisions) ? evicted.archiveRevisions.length : 0) + (Array.isArray(evicted.archives) ? evicted.archives.length : 0) + (Array.isArray(evicted.backups) ? evicted.backups.length : 0)
      notifyUser(notify, count > 0 ? t('配额清理完成，已回收 {0} 项', count) : t('配额清理完成，当前无需回收'), '')
    })
  }

  function createBackup() {
    act('backup', async () => {
      const res = await api('/storage/backup', { method: 'POST', body: {} })
      setStatus(prev => prev ? { ...prev, backups: res.backups || prev.backups, usage: res.usage || prev.usage } : prev)
      if (res.backup && res.backup.id) setSelectedBackupId(res.backup.id)
      notifyUser(notify, res.backup && res.backup.deduplicated ? t('备份已创建（内容与已有备份一致，已复用）') : t('备份已创建'), '')
    })
  }

  function verifyStore() {
    act('verify', async () => {
      const body = selectedBackupId ? { backupId: selectedBackupId } : {}
      const res = await api('/storage/verify', { method: 'POST', body })
      setVerifyReport(res)
      const ok = Boolean(res.result && res.result.ok)
      notifyUser(notify, ok ? (res.target === 'backup' ? t('所选备份校验通过') : t('存储完整性校验通过')) : t('校验未通过，请查看结果'), ok ? '' : 'error')
      await reload(false)
    })
  }
  function verifyAll() {
    act('verify-all', async () => {
      const res = await api('/storage/verify', { method: 'POST', body: {} })
      setVerifyReport(res)
      const ok = Boolean(res.result && res.result.ok)
      notifyUser(notify, ok ? t('存储完整性校验通过') : t('校验发现异常，请查看结果'), ok ? '' : 'error')
      await reload(false)
    })
  }

  async function restore(kind) {
    let body
    let label
    if (kind === 'latest') { body = { latest: true }; label = t('最新有效备份') } else {
      if (!selectedBackupId) { setError({ get message() { return t('请先选择要恢复的备份') } }); return }
      body = { backupId: selectedBackupId }
      label = selectedBackupId
    }
    const ok = await confirmAction(confirmed, t('恢复备份'), t('将关闭并重开本地存储，并从「{0}」恢复。备份创建后的本地数据改动会被回滚，恢复期间请勿操作其他页面。确认继续？', label))
    if (!ok) return
    await act('restore', async () => {
      const res = await api('/storage/restore', { method: 'POST', body })
      setVerifyReport(null)
      setEnforceReport(null)
      await reload(true)
      notifyUser(notify, t('已从备份恢复并重开存储') + (res.restored && res.restored.previousQuarantine ? t('；原主库已隔离保留') : ''), '')
    })
  }

  function importLegacy() {
    act('legacy-import', async () => {
      const payload = { cleanup: Boolean(legacyCleanup) }
      const dir = String(legacyDir || '').trim()
      if (dir) payload.dir = dir
      const res = await api('/storage/import-legacy', { method: 'POST', body: payload })
      setLegacyResult(res.imported || null)
      await reload(false)
      const imported = res.imported || {}
      notifyUser(notify, imported.cleanupError ? t('旧档导入完成，但原文件清理失败：{0}', hostMessage(imported.cleanupError.message || '') || imported.cleanupError.code || '') : t('旧档导入完成'), imported.cleanupError ? 'error' : '')
    })
  }
  async function cleanupLegacy(batchId, undo) {
    const ok = await confirmAction(confirmed, undo ? t('撤销清理') : t('清理旧档原文件'), undo
      ? t('将把该批次已归档的旧档原文件移回旧档目录，并在台账中恢复为“已导入”（不会重复导入数据）。确认继续？')
      : t('将把该批次通过校验的旧档原文件移入私有归档区并从旧档目录移除；导入后内容被修改的文件不会被移动。确认继续？'))
    if (!ok) return
    await act(undo ? 'legacy-undo' : 'legacy-cleanup', async () => {
      const body = undo ? { importId: batchId, undo: true } : { importId: batchId }
      if (!undo) { const dir = String(legacyDir || '').trim(); if (dir) body.dir = dir }
      const res = await api('/storage/cleanup-legacy', { method: 'POST', body })
      const report = undo ? res.undo : res.cleanup
      setLegacyResult(report || null)
      await reload(false)
      notifyUser(notify, undo ? t('已撤销清理并恢复原文件') : t('旧档清理完成'), '')
    })
  }

  async function exportAudit() {
    setBusy('audit')
    setError('')
    try {
      const limit = Number(String(auditLimit || '').trim())
      const payload = { format: auditFormat, limit, reject: Boolean(auditReject) }
      const action = String(auditAction || '').trim()
      if (action) payload.action = action
      const res = await api('/storage/audit/export', { method: 'POST', body: payload })
      setAudit(res.audit || null)
      notifyUser(notify, t('审计已导出（{0} 条）', res.audit?.count || 0), '')
    } catch (err) { setError(errorState(err)); notifyUser(notify, errorText(err), 'error') } finally { setBusy('') }
  }
  async function copyText(text, label) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text || ''))
        notifyUser(notify, t('{0}已复制', label), '')
      } else notifyUser(notify, t('当前环境不支持剪贴板，请手动复制'), 'error')
    } catch (err) { notifyUser(notify, t('复制失败：{0}', errorText(err)), 'error') }
  }
  function downloadAudit() {
    try {
      if (!audit) return
      const isText = audit.format === 'text'
      const blob = new Blob([String(audit.content || '')], { type: isText ? 'text/plain;charset=utf-8' : 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'shelldock-audit.' + (isText ? 'txt' : 'json')
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => { try { URL.revokeObjectURL(url) } catch { /* ignore */ } }, 1500)
      notifyUser(notify, t('审计导出已开始下载'), '')
    } catch (err) { notifyUser(notify, t('下载失败：{0}', errorText(err)), 'error') }
  }

  function encryptSync() {
    const keyBase64 = String(syncKey || '').trim()
    if (!keyBase64) { const issue = { get message() { return t('请输入 32 字节密钥的 Base64 文本') } }; setError(issue); notifyUser(notify, issue.message, 'error'); return }
    act('sync', async () => {
      const body = { payload: String(syncPayload === null || syncPayload === undefined ? '' : syncPayload), keyBase64 }
      if (syncAad !== '') body.aad = String(syncAad)
      const res = await api('/storage/sync/encrypt', { method: 'POST', body })
      setSyncOutput(res.encryption || null)
      setSyncKey('')
      notifyUser(notify, t('已生成同步密文信封'), '')
    })
  }

  const backups = (status && Array.isArray(status.backups)) ? status.backups : []
  const legacyImports = (status && Array.isArray(status.legacyImports)) ? status.legacyImports : []
  const legacyGroups = []
  const groupIndex = new Map()
  for (const row of legacyImports) {
    const key = row.batchId || row.id || 'unknown'
    let group = groupIndex.get(key)
    if (!group) { group = { batchId: key, rows: [], allCleaned: true }; groupIndex.set(key, group); legacyGroups.push(group) }
    group.rows.push(row)
    if (row.status !== 'cleaned') group.allCleaned = false
  }
  const usage = (status && status.usage) || {}
  const capabilities = (status && status.capabilities) || {}
  const restoreInfo = (status && status.restore) || { supported: false, reason: 'UNKNOWN' }
  const syncInfo = (status && status.sync) || {}

  const children = []
  children.push(h('div', { className: 'xd-toolbar', key: 'head' },
    h('strong', null, t('存储管理')),
    h('button', { type: 'button', className: 'sd-btn ghost', disabled: loading || busy !== '', onClick: () => reload(true) }, loading ? t('加载中…') : t('刷新')),
    busy ? h('span', { className: 'xd-dim' }, t('处理中…')) : null,
  ))
  if (error) children.push(h('div', { className: 'sd-banner error', key: 'error', role: 'alert' }, errorText(error)))
  if (!status) {
    children.push(h('div', { className: 'xd-placeholder', key: 'empty' }, loading ? t('正在读取存储状态…') : t('尚未获取到存储状态')))
    return h('div', { className: 'xd-tool xd-storage' }, children)
  }

  // 用量与配额
  const overQuota = usage.withinQuota === false
  children.push(h('section', { className: 'xd-result', key: 'quota' },
    h('div', { className: 'xd-result-head' }, h('strong', null, t('用量与配额')), h('span', { className: overQuota ? 'sd-pill' : 'xd-dim' }, overQuota ? t('超出配额') : t('配额内'))),
    h('div', { className: 'xd-dim' }, t('已计量 {0} · 数据库 {1} · 归档 {2} · 备份 {3} · 占盘 {4}', formatBytes(usage.accountedBytes), formatBytes(usage.dbFileBytes), formatBytes(usage.archiveBytes), formatBytes(usage.backupBytes), formatBytes(usage.diskBytes))),
    h('div', { className: 'xd-toolbar' },
      h('label', { className: 'xd-dim' }, t('配额上限（字节，留空不限制） '), h('input', { className: 'sd-input', type: 'text', inputMode: 'numeric', value: quotaMax, placeholder: t('不限制'), disabled: busy !== '', onChange: event => setQuotaMax(event.target.value), style: { width: '150px' } })),
      h('label', { className: 'xd-dim' }, h('input', { type: 'checkbox', checked: quotaPrune, disabled: busy !== '', onChange: event => setQuotaPrune(Boolean(event.target.checked)) }), t(' 超配额时自动清理可回收备份')),
      h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.quota, onClick: saveQuota }, t('保存配额')),
      h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.enforceQuota, onClick: enforceQuota }, t('立即清理额度')),
    ),
    enforceReport ? h('div', { className: 'xd-hint' }, t('清理结果：{0} · 回收归档修订 {1} · 回收归档 {2} · 回收备份 {3} · 回收数据块 {4}',
      enforceReport.ok ? t('已达到配额要求') : t('未能完全达到配额要求'), enforceReport.evicted?.archiveRevisions?.length || 0,
      enforceReport.evicted?.archives?.length || 0, enforceReport.evicted?.backups?.length || 0, enforceReport.reclaimedBlobs || 0)) : null,
  ))

  // 备份、校验与恢复
  const verifyOk = verifyReport && verifyReport.result && verifyReport.result.ok === true
  const selected = backups.find(b => b.id === selectedBackupId) || null
  children.push(h('section', { className: 'xd-result', key: 'backups' },
    h('div', { className: 'xd-result-head' }, h('strong', null, t('备份、校验与恢复')), h('span', { className: 'xd-dim' }, t('{0} 份备份', backups.length))),
    h('div', { className: 'xd-toolbar' },
      h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.backups, onClick: createBackup }, t('创建备份')),
      h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.verify || !selected, onClick: verifyStore }, t('校验所选备份')),
      h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.verify, onClick: verifyAll }, t('校验整体完整性')),
      h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !selected || !restoreInfo.supported, onClick: () => restore('selected') }, t('恢复所选备份')),
      h('button', { type: 'button', className: 'sd-btn danger', disabled: disabled || !restoreInfo.supported || !backups.length, onClick: () => restore('latest') }, t('恢复最新有效备份')),
    ),
    restoreInfo.supported ? null : h('div', { className: 'xd-hint' }, t('当前运行方式不支持在线恢复（{0}）；可先创建并校验备份，由宿主停止服务后手工恢复。', hostMessage(restoreInfo.reason || '') || 'RESTORE_UNAVAILABLE')),
    backups.length ? h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table' },
      h('thead', null, h('tr', null, h('th', null, t('选择')), h('th', null, t('创建时间')), h('th', null, t('大小')), h('th', null, t('校验状态')), h('th', null, 'SHA-256'), h('th', null, t('文件')))),
      h('tbody', null, backups.map(b => h('tr', { key: b.id },
        h('td', null, h('input', { type: 'radio', name: 'xd-storage-backup', checked: selectedBackupId === b.id, disabled: busy !== '', onChange: () => setSelectedBackupId(b.id), 'aria-label': t('选择备份 {0}', b.fileName) })),
        h('td', null, formatTime(b.createdAt)),
        h('td', null, formatBytes(b.size)),
        h('td', null, b.verified ? t('有效') : t('校验失败')),
        h('td', null, h('span', { title: b.sha256 || '' }, shortHash(b.sha256))),
        h('td', null, b.fileName || '—'),
      ))),
    )) : h('div', { className: 'xd-dim' }, t('暂无备份。创建备份后可用于校验与恢复。')),
    verifyReport ? h('div', { className: 'xd-hint', role: 'status' },
      (verifyReport.target === 'backup'
        ? t('备份校验：{0}{1}{2} · 与备份记录一致：{3}', verifyOk ? t('通过') : t('未通过'),
          verifyReport.result?.fileName ? ' · ' + verifyReport.result.fileName : '', verifyOk ? '' : ' · ' + (hostMessage(verifyReport.result?.reason || '') || t('校验失败')),
          verifyReport.result?.matchesRecord ? t('是') : t('否'))
        : t('整体校验：{0}', verifyOk ? t('通过') : t('未通过（{0} 项异常）', verifyReport.result?.errors?.length || 0)) + (verifyReport.result && verifyReport.result.checked ? ' · ' + Object.keys(verifyReport.result.checked).map(k => k + ' ' + verifyReport.result.checked[k]).join(' · ') : '')),
      !verifyOk && verifyReport.result && Array.isArray(verifyReport.result.errors) && verifyReport.result.errors.length ? h('ul', null, verifyReport.result.errors.map((item, index) => h('li', { key: index }, (item.scope || '?') + (item.fileName ? ' · ' + item.fileName : '') + (item.id ? ' · ' + String(item.id).slice(0, 24) : '') + t('：{0}', hostMessage(item.reason || '') || t('校验失败'))))) : null,
    ) : null,
  ))

  // 旧档导入与清理
  children.push(h('section', { className: 'xd-result', key: 'legacy' },
    h('div', { className: 'xd-result-head' }, h('strong', null, t('旧档导入与清理')), h('span', { className: 'xd-dim' }, t('共 {0} 个批次', legacyGroups.length))),
    h('div', { className: 'xd-toolbar' },
      h('label', { className: 'xd-dim' }, t('旧档目录（留空使用默认目录） '), h('input', { className: 'sd-input', type: 'text', value: legacyDir, placeholder: t('默认旧档目录'), disabled: busy !== '', onChange: event => setLegacyDir(event.target.value), style: { width: '220px' } })),
      h('label', { className: 'xd-dim' }, h('input', { type: 'checkbox', checked: legacyCleanup, disabled: busy !== '', onChange: event => setLegacyCleanup(Boolean(event.target.checked)) }), t(' 导入成功后立即清理原文件')),
      h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.legacyImport, onClick: importLegacy }, t('导入旧档')),
    ),
    h('div', { className: 'xd-hint' }, t('导入只读取旧设置、主机、布局、草稿与历史；旧凭据字段会被丢弃。清理会把与导入时一致的原文件移入私有归档区，已修改的文件保持不变。使用自定义旧档目录时，清理前请保持上方目录不变；撤销清理会把归档原文件恢复到存储的默认旧档目录。')),
    legacyGroups.length ? h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table' },
      h('thead', null, h('tr', null, h('th', null, t('批次')), h('th', null, t('来源')), h('th', null, t('类别')), h('th', null, t('状态')), h('th', null, t('导入时间')), h('th', null, t('操作')))),
      h('tbody', null, legacyGroups.map(group => [
        ...group.rows.map(row => h('tr', { key: String(row.id) + ':' + row.name },
          h('td', null, group.batchId),
          h('td', null, row.name || '—'),
          h('td', null, row.kind || '—'),
          h('td', null, row.status === 'cleaned' ? t('已清理') : t('已导入')),
          h('td', null, formatTime(row.createdAt)),
          h('td', null),
        )),
        h('tr', { key: 'actions:' + group.batchId },
          h('td', { colSpan: 6 }, group.allCleaned
            ? h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.legacyUndo, onClick: () => cleanupLegacy(group.batchId, true) }, t('撤销清理（恢复原文件）'))
            : h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.legacyCleanup, onClick: () => cleanupLegacy(group.batchId, false) }, t('清理原文件'))),
        ),
      ])),
    )) : h('div', { className: 'xd-dim' }, t('暂无旧档导入记录。')),
    legacyResult ? h('div', { className: 'xd-hint', role: 'status' }, t('最近一次结果：{0}', legacyResultText(legacyResult))) : null,
  ))

  // 审计导出
  children.push(h('section', { className: 'xd-result', key: 'audit' },
    h('div', { className: 'xd-result-head' }, h('strong', null, t('审计导出'))),
    h('div', { className: 'xd-toolbar' },
      h('label', { className: 'xd-dim' }, t('格式 '), h('select', { className: 'sd-input', value: auditFormat, disabled: busy !== '', onChange: event => setAuditFormat(event.target.value) }, h('option', { value: 'json' }, 'JSON'), h('option', { value: 'text' }, t('文本')))),
      h('label', { className: 'xd-dim' }, t('条数 '), h('input', { className: 'sd-input', type: 'text', inputMode: 'numeric', value: auditLimit, disabled: busy !== '', onChange: event => setAuditLimit(event.target.value), style: { width: '70px' } })),
      h('label', { className: 'xd-dim' }, t('动作筛选 '), h('input', { className: 'sd-input', type: 'text', value: auditAction, placeholder: t('全部动作'), disabled: busy !== '', onChange: event => setAuditAction(event.target.value), style: { width: '160px' } })),
      h('label', { className: 'xd-dim' }, h('input', { type: 'checkbox', checked: auditReject, disabled: busy !== '', onChange: event => setAuditReject(Boolean(event.target.checked)) }), t(' 发现疑似秘密时拒绝导出')),
      h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.auditExport, onClick: exportAudit }, t('导出审计摘要')),
    ),
    audit ? h('div', null,
      h('div', { className: 'xd-hint' }, t('共 {0} 条 · 脱敏 {1} 处 · {2}', audit.count, audit.redactions, audit.clean ? t('未发现残留秘密') : t('已自动脱敏，仍请谨慎保管'))),
      h('div', { className: 'xd-toolbar' },
        h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => copyText(audit.content, t('审计内容')) }, t('复制')),
        h('button', { type: 'button', className: 'sd-btn ghost', onClick: downloadAudit }, t('下载 .{0}', audit.format === 'text' ? 'txt' : 'json')),
      ),
      h('textarea', { className: 'xd-output sd-input', readOnly: true, value: audit.content, rows: 10, style: { width: '100%', fontFamily: 'monospace', whiteSpace: 'pre' }, 'aria-label': t('审计导出内容') }),
    ) : null,
  ))

  // 同步加密
  children.push(h('section', { className: 'xd-result', key: 'sync' },
    h('div', { className: 'xd-result-head' }, h('strong', null, t('同步载荷加密')), h('span', { className: 'xd-dim' }, (syncInfo.format || 'shelldock-sync') + ' · ' + (syncInfo.algorithm || 'aes-256-gcm'))),
    h('div', { className: 'xd-hint' }, t('在本机用同步密钥加密一段载荷并返回密文信封；密钥仅用于本次加密，不会保存、写盘或回显。支持 32 字节（AES-256）密钥的规范 Base64。')),
    h('label', { className: 'xd-dim' }, t('载荷文本')),
    h('textarea', { className: 'sd-input', value: syncPayload, rows: 4, placeholder: t('要加密的同步载荷'), disabled: busy !== '', onChange: event => setSyncPayload(event.target.value), style: { width: '100%', fontFamily: 'monospace' }, 'aria-label': t('同步载荷') }),
    h('div', { className: 'xd-toolbar' },
      h('label', { className: 'xd-dim' }, t('密钥 Base64 '), h('input', { className: 'sd-input', type: 'password', value: syncKey, autoComplete: 'off', spellCheck: false, placeholder: t('32 字节密钥的 Base64'), disabled: busy !== '', onChange: event => setSyncKey(event.target.value), style: { width: '300px' } })),
      h('label', { className: 'xd-dim' }, t('AAD（可选） '), h('input', { className: 'sd-input', type: 'text', value: syncAad, placeholder: t('附加认证数据'), disabled: busy !== '', onChange: event => setSyncAad(event.target.value), style: { width: '180px' } })),
      h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.syncEncrypt, onClick: encryptSync }, t('加密载荷')),
    ),
    syncOutput ? h('div', null,
      h('div', { className: 'xd-hint' }, t('密文信封 · {0} v{1} · {2} · 明文 {3}', syncOutput.format, syncOutput.version, syncOutput.aadBound ? t('已绑定 AAD') : t('未绑定 AAD'), formatBytes(syncOutput.bytes))),
      h('div', { className: 'xd-toolbar' }, h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => copyText(syncOutput.envelope, t('密文信封')) }, t('复制密文信封'))),
      h('textarea', { className: 'xd-output sd-input', readOnly: true, value: syncOutput.envelope, rows: 7, style: { width: '100%', fontFamily: 'monospace' }, 'aria-label': t('同步密文信封') }),
    ) : null,
  ))

  return h('div', { className: 'xd-tool xd-storage' }, children)
}
