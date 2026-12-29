/**
 * ShellDock storage administration panel. Plain React.createElement so it can be mounted from
 * ext.js / app.js without adding bundle dependencies:
 *   h(window.__ShellDockExt.StoragePanel, { h, R: React, api, notify, confirmed })
 * `confirmed(title, message)` is preferred when provided (falls back to window.confirm).
 * All state is local and refreshed through GET /storage/status after mutations.
 */

import { getLanguage, hostMessage, t } from './i18n.js'

const local = (zh, en) => getLanguage() === 'en' ? en : zh
function issueLabel(issue) {
  if (issue === 'BACKUP_INCOMPATIBLE') return local('版本不兼容', 'Incompatible version')
  if (issue === 'BACKUP_HASH_MISMATCH') return local('摘要不符', 'Digest mismatch')
  if (issue === 'BACKUP_NOT_FOUND') return local('文件缺失', 'Missing file')
  if (issue === 'BACKUP_INVALID') return local('损坏或不可读', 'Damaged or unreadable')
  return hostMessage(issue || '') || t('校验失败')
}

function backupLabel(row) {
  return [formatTime(row.createdAt), row.fileName, shortHash(row.sha256)].join(' · ')
}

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
    await act('restore', async () => {
      // Confirm a concrete point, not a mutable “latest” alias.
      const rows = kind === 'latest' ? (await api('/storage/status')).status.backups : backups
      const target = kind === 'latest' ? rows.find(row => row.verified) : selected
      if (!target?.verified) throw new Error(local('没有校验通过的备份，主库未改动', 'No valid backup. Nothing was restored.'))
      const warnings = []
      if (kind === 'latest' && rows[0] !== target) {
        const rejected = rows.slice(0, rows.indexOf(target)).map(row => row.fileName + ' · ' + issueLabel(row.issue))
        warnings.push(local('以下较新的备份不可用，确认后将恢复更早版本：', 'Newer backups are unavailable. Confirm to use an older version: ') + rejected.join('; '))
      }
      if (target.registered === false) warnings.push(local('此文件未登记，仅核验结构，时间为文件修改时间。请先核实来源。', 'Unregistered file. Only structure verified; time is file modification time. Check the source first.'))
      const label = backupLabel(target)
      warnings.push(t('将关闭并重开本地存储，并从「{0}」恢复。备份创建后的本地数据改动会被回滚，恢复期间请勿操作其他页面。确认继续？', label))
      if (!await confirmAction(confirmed, t('恢复备份'), warnings.join('\n'))) return
      const body = { backupId: target.id, expectedSha256: target.sha256 }
      const res = await api('/storage/restore', { method: 'POST', body })
      setVerifyReport(null)
      setEnforceReport(null)
      await reload(true)
      notifyUser(notify, t('已从备份恢复并重开存储') + ' · ' + label + (res.restored && res.restored.previousQuarantine ? t('；原主库已隔离保留') : ''), '')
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
      h('div', { className: 'xd-storage-actions' },
        h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.quota, onClick: saveQuota }, t('保存配额')),
        h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.enforceQuota, onClick: enforceQuota }, t('立即清理额度')),
      ),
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
    h('div', { className: 'xd-dim' }, local('备份文件实际占盘：', 'Backup files on disk: ') + formatBytes(usage.backupFileBytes) + local('。相同业务数据仍可能生成新快照。', '. Unchanged data can still create a new snapshot.')),
    backups.some(b => b.registered === false) ? h('div', { className: 'xd-hint' }, local(
      '未登记文件仅核验结构，所示为文件修改时间。恢复旧库后新建备份会改变最新恢复点，请按具体文件选择。',
      'Unregistered files show modification time and are only structurally checked. A backup after rollback changes the latest point. Select a specific file.')) : null,
    h('div', { className: 'xd-toolbar' },
      h('div', { className: 'xd-storage-actions' },
        h('button', { type: 'button', className: 'sd-btn primary', disabled: disabled || !capabilities.backups, onClick: createBackup }, t('创建备份')),
        h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.verify || !selected, onClick: verifyStore }, t('校验所选备份')),
        h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !capabilities.verify, onClick: verifyAll }, t('校验整体完整性')),
      ),
      h('div', { className: 'xd-storage-actions' },
        h('button', { type: 'button', className: 'sd-btn ghost', disabled: disabled || !selected?.verified || !restoreInfo.supported, onClick: () => restore('selected') }, t('恢复所选备份')),
        h('button', { type: 'button', className: 'sd-btn danger', disabled: disabled || !restoreInfo.supported || !backups.some(b => b.verified), onClick: () => restore('latest') }, t('恢复最新有效备份')),
      ),
    ),
    restoreInfo.supported ? null : h('div', { className: 'xd-hint' }, t('当前运行方式不支持在线恢复（{0}）；可先创建并校验备份，由宿主停止服务后手工恢复。', hostMessage(restoreInfo.reason || '') || 'RESTORE_UNAVAILABLE')),
    backups.length ? h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table' },
      h('thead', null, h('tr', null, h('th', null, t('选择')), h('th', null, t('创建时间')), h('th', null, t('大小')), h('th', null, t('校验状态')), h('th', null, 'SHA-256'), h('th', null, t('文件')))),
      h('tbody', null, backups.map(b => h('tr', { key: b.id },
        h('td', null, h('input', { type: 'radio', name: 'xd-storage-backup', checked: selectedBackupId === b.id, disabled: busy !== '', onChange: () => setSelectedBackupId(b.id), 'aria-label': t('选择备份 {0}', b.fileName) })),
        h('td', null, formatTime(b.createdAt)),
        h('td', null, formatBytes(b.size)),
        h('td', null, b.registered === false ? local('未登记 · ', 'Unregistered · ') : null,
          b.verified ? (b.registered === false ? local('结构有效', 'Structure valid') : t('有效')) : issueLabel(b.issue)),
        h('td', null, h('span', { title: b.sha256 || '' }, shortHash(b.sha256))),
        h('td', null, b.fileName || '—'),
      ))),
    )) : h('div', { className: 'xd-dim' }, t('暂无备份。创建备份后可用于校验与恢复。')),
    verifyReport ? h('div', { className: 'xd-hint', role: 'status' },
      (verifyReport.target === 'backup'
        ? t('备份校验：{0}{1}{2} · 与备份记录一致：{3}', verifyOk ? t('通过') : t('未通过'),
          verifyReport.result?.fileName ? ' · ' + verifyReport.result.fileName : '', verifyOk ? '' : ' · ' + (hostMessage(verifyReport.result?.reason || '') || t('校验失败')),
          verifyReport.result?.matchesRecord === null ? local('未登记', 'Unregistered') : verifyReport.result?.matchesRecord ? t('是') : t('否'))
        : t('整体校验：{0}', verifyOk ? t('通过') : t('未通过（{0} 项异常）', verifyReport.result?.errors?.length || 0)) + (verifyReport.result && verifyReport.result.checked ? ' · ' + Object.keys(verifyReport.result.checked).map(k => k + ' ' + verifyReport.result.checked[k]).join(' · ') : '')),
      !verifyOk && verifyReport.result && Array.isArray(verifyReport.result.errors) && verifyReport.result.errors.length ? h('ul', null, verifyReport.result.errors.map((item, index) => h('li', { key: index }, (item.scope || '?') + (item.fileName ? ' · ' + item.fileName : '') + (item.id ? ' · ' + String(item.id).slice(0, 24) : '') + t('：{0}', issueLabel(item.reason))))) : null,
    ) : null,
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
