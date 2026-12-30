import { t } from './i18n.js'

const ref = host => ({ id:host.id, baseRevision:host.revision })

// Freeze the exact scope shown to the user, including the order of jump hosts.
export function copyChain(host, hosts) {
  const active = new Map(hosts.filter(row => !row.deletedAt).map(row => [row.id, row]))
  const chain = [], seen = new Set()
  for (let row = host; row;) {
    if (seen.has(row.id) || !active.has(row.id)) return null
    chain.push(row)
    seen.add(row.id)
    const jump = row.options?.jump?.hostId
    if (!jump) break
    row = active.get(jump)
    if (!row) return null
  }
  return chain
}

export function HostActionDialog({ R, request, catalog, marks, api, errorText, close, done }) {
  const h = R.createElement, dialog = R.useRef(null)
  const { action, host } = request
  const clone = action === 'clone', restore = action === 'restore', purge = action === 'purge'
  const destructive = purge || action === 'delete'
  const title = clone ? t('复制连接') : restore ? t('恢复连接') : purge ? t('彻底删除连接？') : t('删除连接？')
  const label = clone ? t('创建副本') : restore ? t('恢复连接') : purge ? t('彻底删除') : t('删除连接')
  const [chain] = R.useState(() => clone ? copyChain(host, catalog.hosts) : [])
  const [dependents, setDependents] = R.useState(destructive ? null : [])
  const [name, setName] = R.useState(host.name)
  const [secrets, setSecrets] = R.useState(false)
  const [checked, setChecked] = R.useState('')
  const [working, setWorking] = R.useState(false)
  const [error, setError] = R.useState('')
  const folder = catalog.folders.find(f => f.id === host.folderId && !f.deletedAt)
  const affected = clone ? chain || [] : [host, ...(dependents || [])]
  const production = affected.filter(row => marks[row.id]?.env === 'prod').map(row => row.id).join(',')
  const post = (route, fields) => api('/hosts/' + route, { method:'POST', body:{ ...ref(host), ...fields } })

  R.useLayoutEffect(() => {
    const el = dialog.current
    el.showModal()
    el.querySelector('button').focus()
    return () => el.close()
  }, [])
  R.useEffect(() => {
    if (!destructive) return
    let active = true
    post('preview-delete').then(data => { if (active) setDependents(data.dependents) },
      err => { if (active) setError(errorText(err)) })
    return () => { active = false }
  }, [])

  const blocked = working || !dependents || !chain || (restore && !name.trim()) || (production && production !== checked)
  async function submit() {
    if (blocked) return
    setWorking(true)
    setError('')
    const fields = clone ? { copyCredentials:secrets, sources:chain.map(ref) } : restore ? { name } : { dependents, confirmed:true }
    let response
    try { response = await post(action, fields) }
    catch (err) {
      setWorking(false)
      setError(errorText(err))
      setChecked('')
      return
    }
    await done(response.result)
  }

  const cancel = () => { if (!working) close() }
  const list = clone ? chain : dependents
  return h('dialog', { ref:dialog, className:'sd-batch-dialog', role:destructive ? 'alertdialog' : 'dialog', 'aria-label':title,
    onCancel:e => { e.preventDefault(); cancel() }, onKeyDown:e => e.stopPropagation() },
    h('header', null, h('strong', null, title)),
    h('p', null, h('bdi', null, host.name), ' · ', h('bdi', null, host.username + '@' + host.address + ':' + host.port)),
    clone && h('p', null, t('连接和每级跳板各自在原文件夹创建独立副本。私钥文件仍引用原路径。')),
    !chain && h('p', { role:'alert' }, t('跳板缺失、已删除或存在循环，请先修复连接。')),
    restore && h('p', null, host.folderId && !folder ? t('原文件夹已删除，将恢复到根目录。') : t('恢复到：{0}', folder?.name || t('根目录'))),
    restore && h('label', { className:'sd-batch-fields' }, t('恢复名称'), h('input', { className:'sd-input', maxLength:120, value:name, disabled:working,
      onChange:e => { setName(e.target.value); setError(''); setChecked('') } })),
    destructive && h('p', null, purge ? t('将永久移除连接及其已保存的密码或口令，不可恢复。不会删除私钥文件。') : t('移入回收站，保留已保存的凭据。命令历史会清除，恢复时不会找回。')),
    destructive && !dependents && !error && h('p', { role:'status' }, t('正在检查跳板依赖…')),
    dependents?.length > 0 && h('strong', { className:'sd-batch-warning' }, t('以下连接直接或间接依赖此跳板，删除后将无法连接。其配置不会自动更改。')),
    list?.length > 0 && h('ul', { tabIndex:0 }, list.map(row => h('li', { key:row.id },
      marks[row.id]?.env === 'prod' && h('strong', { className:'sd-batch-warning' }, t('生产环境')),
      h('bdi', null, row.name), clone && h('span', null, row.credential?.error ? t('凭据状态未知') : row.credential?.configured ? t('已有凭据') : t('无已保存凭据'))))),
    clone && chain && h('label', { className:'sd-batch-fields' }, h('input', { type:'checkbox', checked:secrets, disabled:working,
      onChange:e => { setSecrets(e.target.checked); setChecked(''); setError('') } }), t('一并复制上述连接已保存的密码或私钥口令')),
    clone && h('p', null, secrets ? t('未保存凭据的项只复制配置。读取或写入失败时取消整次复制。') : t('仅复制配置，不复制密码或口令。')),
    !!production && h('label', { className:'sd-batch-warning' }, h('input', { type:'checkbox', disabled:working, checked:checked === production,
      onChange:e => setChecked(e.target.checked ? production : '') }), t('我已核对本次操作涉及的生产环境连接')),
    error && h('p', { role:'alert', className:'sd-batch-warning' }, error),
    h('footer', null, h('button', { className:'sd-btn ghost', disabled:working, onClick:cancel }, t('取消')),
      h('button', { className:'sd-btn ' + (destructive ? 'danger' : 'primary'), disabled:!!blocked, onClick:submit }, working ? t('处理中…') : label)))
}
