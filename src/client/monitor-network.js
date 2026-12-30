import { t } from './i18n.js'
import { MAX_SELECTED_INTERFACES } from '../shared/monitor-interfaces.js'

// Resolve once against the newest inventory. Changing the selection (including
// automatic fallback) reprojects the entire window, never a splice of two totals.
export function resolveInterfaces(interfaces, selected = []) {
  const names = interfaces.map(item => item.name)
  const present = new Set(names)
  const missing = selected.filter(name => !present.has(name))
  const effective = selected.filter(name => present.has(name))
  const automatic = !effective.length
  if (automatic) {
    let best, max = -1
    for (const { name, rxBytes, txBytes } of interfaces) {
      if (name === 'lo' || !Number.isSafeInteger(rxBytes) || !Number.isSafeInteger(txBytes)) continue
      const total = rxBytes + txBytes
      if (total > max) { best = name; max = total }
    }
    if (best) effective.push(best)
  }
  return { names, missing, selected, automatic, effective }
}

export function projectNetwork(history, effective) {
  return history.map(point => {
    let rx = 0, tx = 0
    for (const name of effective) {
      const pair = point.interfaces?.[name]
      rx = rx == null || pair?.rx == null ? null : rx + pair.rx
      tx = tx == null || pair?.tx == null ? null : tx + pair.tx
    }
    return { at: point.at, breakBefore: point.breakBefore,
      rx: effective.length ? rx : null, tx: effective.length ? tx : null }
  })
}

export function InterfacePicker({ h, R, model, truncated, host, api, reloadCatalog }) {
  const [saving, setSaving] = R.useState(false)
  const [failed, setFailed] = R.useState(false)
  const { names, missing, selected, automatic, effective } = model
  const label = [automatic && t('自动'), effective.join(' + ')].filter(Boolean).join(' · ')
  const atLimit = selected.length >= MAX_SELECTED_INTERFACES
  async function save(interfaces) {
    if (saving || !host) return
    setSaving(true)
    setFailed(false)
    try {
      await api('/hosts/monitor-interfaces', { method: 'POST', body: { id: host.id, baseRevision: host.revision, interfaces } })
    } catch {
      setFailed(true)
    } finally {
      // A conflicting or uncertain write also needs a new catalog revision.
      if (!await reloadCatalog()) setFailed(true)
      setSaving(false)
    }
  }
  return h('div', { className: 'xd-mon-nics' },
    h('details', null, h('summary', { title: label, 'aria-label': t('选择网卡：{0}', label) }, label),
      h('div', { className: 'xd-mon-options' },
        h('button', { type: 'button', className: 'sd-btn ghost', disabled: saving || !host || !selected.length,
          onClick: () => save([]) }, t('自动 · 累计流量最大（不含 lo）')),
        [...names, ...missing].map(name => {
          const checked = selected.includes(name)
          return h('label', { key: name },
            h('input', { type: 'checkbox', checked, disabled: saving || !host || (!checked && atLimit),
              onChange: () => save(checked ? selected.filter(item => item !== name) : [...selected, name]) }),
            h('bdi', null, name), missing.includes(name) && t('（不存在）'))
        }),
        !host ? t('主机记录不可用，无法保存选择。') : atLimit ? t('最多选择 {0} 张网卡', MAX_SELECTED_INTERFACES) : null)),
    saving && h('span', { role: 'status' }, t('保存中…')),
    failed && h('div', { role: 'alert' }, t('未能确认网卡选择已保存，请核对后重试。')),
    missing.length > 0 && h('div', { role: 'status' }, t('已跳过缺失网卡：{0}', missing.join(', '))),
    truncated && h('div', { role: 'status' }, t('网卡列表不完整，仅统计已读取的网卡。')),
    !effective.length && h('div', null, t('没有可自动选择的网卡。')))
}
