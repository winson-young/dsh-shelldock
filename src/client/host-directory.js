import { t } from './i18n.js'
import { collectTags, parseTags } from './host-marks.js'
export { normalizeMarks, matchMark, lifecycleMarks } from './host-marks.js'

const environments = { dev:'开发环境', test:'测试环境', prod:'生产环境', personal:'个人服务器' }
export const envName = mark => Object.hasOwn(environments, mark?.env) ? t(environments[mark.env]) : ''
export const emptyFilter = Object.freeze({ favorite:false, env:'', tag:'' })
export const filtering = filter => Boolean(filter.favorite || filter.env || filter.tag)
export const markText = (mark, productionInTitle = false) => [!(productionInTitle && mark?.env === 'prod') && envName(mark), mark?.favorite && t('收藏'), ...(mark?.tags || [])].filter(Boolean).join(' · ')
function envOptions(h) {
  return Object.entries(environments).map(([key, label]) => h('option', { key, value:key }, t(label)))
}

export function Filters({ R, hosts, marks, filter, setFilter }) {
  const h = R.createElement
  const [open, setOpen] = R.useState(false)
  const tags = R.useMemo(() => collectTags(hosts, marks), [hosts, marks])
  const patch = change => setFilter(prev => ({ ...prev, ...change }))
  // Do not silently broaden the results after editing the last matching host.
  const selectedTag = tags.find(tag => tag.toLowerCase() === filter.tag.toLowerCase()) || filter.tag
  const choices = selectedTag && !tags.includes(selectedTag) ? [selectedTag, ...tags] : tags
  const summary = [filter.favorite && t('仅收藏'), filter.env === 'none' ? t('未标记环境') : envName(filter), filter.tag].filter(Boolean).join(' · ')
  return h('div', { className:'sd-host-filters' },
    h('button', { type:'button', className:'sd-filter-toggle', 'aria-expanded':open, 'data-active':filtering(filter),
      onClick:() => setOpen(!open), title:summary || t('筛选服务器') },
      h('svg', { width:14, height:14, viewBox:'0 0 16 16', fill:'none', stroke:'currentColor', strokeWidth:1.5, 'aria-hidden':true },
        h('path', { d:'M1 3h14M3 8h10M6 13h4' })),
      h('span', null, !open && summary ? summary : t('筛选服务器'))),
    (open || summary) && h('button', { type:'button', className:'sd-filter-reset', disabled:!summary, onClick:() => setFilter(emptyFilter) }, t('清除筛选')),
    open && h('div', { className:'sd-filter-options' },
      h('label', null, h('input', { type:'checkbox', checked:filter.favorite, onChange:e => patch({ favorite:e.target.checked }) }), t('仅收藏')),
      h('select', { className:'sd-input', 'aria-label':t('按环境筛选'), value:filter.env, onChange:e => patch({ env:e.target.value }) },
        h('option', { value:'' }, t('全部环境')), envOptions(h), h('option', { value:'none' }, t('未标记环境'))),
      h('select', { className:'sd-input', 'aria-label':t('按标签筛选'), value:selectedTag, onChange:e => patch({ tag:e.target.value }) },
        h('option', { value:'' }, t('全部标签')), choices.map(tag => h('option', { key:tag, value:tag }, tag)))))
}

function TagEditor({ R, host, mark, hosts, marks, onSave, close }) {
  const h = R.createElement
  const dialog = R.useRef(null)
  const [draft, setDraft] = R.useState(() => (mark?.tags || []).join(', '))
  const { tags, error } = parseTags(draft)
  const suggestions = R.useMemo(() => collectTags(hosts, marks), [hosts, marks])
  const selected = new Set(tags.map(tag => tag.toLowerCase()))
  const message = error === 'count' ? t('每台服务器最多 12 个标签。') : error === 'length' ? t('每个标签最多 24 个字符。') : error ? t('标签不能包含控制字符。') : ''
  R.useLayoutEffect(() => {
    const node = dialog.current
    node.showModal()
    node.querySelector('input').focus()
    return () => node.close()
  }, [])
  const save = () => { if (!error) { onSave({ tags }); close() } }
  return h('dialog', { ref:dialog, className:'sd-tags-dialog', 'aria-label':t('编辑服务器标签'),
    onCancel:e => { e.preventDefault(); close() }, onKeyDown:e => e.stopPropagation() },
    h('strong', null, t('编辑服务器标签'), ' · ', h('bdi', null, host.name)),
    h('label', null, t('用逗号分隔，清空后保存可移除全部标签。'),
      h('input', { className:'sd-input', value:draft, 'aria-invalid':!!error, autoComplete:'off', onChange:e => setDraft(e.target.value),
        onKeyDown:e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); save() } } })),
    message && h('div', { className:'sd-error-text', role:'alert' }, message),
    !!suggestions.length && h('div', { className:'sd-tag-choices' }, suggestions.map(tag => {
      const active = selected.has(tag.toLowerCase())
      return h('button', { key:tag, type:'button', disabled:!!error, 'aria-pressed':active,
        onClick:() => setDraft((active ? tags.filter(item => item.toLowerCase() !== tag.toLowerCase()) : [...tags, tag]).join(', ')) }, tag)
    })),
    h('small', null, t('标记只保存在本机浏览器，不会同步。')),
    h('footer', null, h('button', { type:'button', className:'sd-btn ghost', onClick:close }, t('取消')),
      h('button', { type:'button', className:'sd-btn primary', disabled:!!error, onClick:save }, t('保存标签'))))
}

export function MarkControls({ R, host, hosts, marks, endpoint, starIcon, update }) {
  const h = R.createElement
  const [editing, setEditing] = R.useState(false)
  const mark = marks[host.id]
  const star = (mark?.favorite ? t('取消收藏') : t('收藏')) + ' · ' + host.name
  const tags = mark?.tags?.join(' · ')
  return h('div', { className:'qh-mark', role:'group', 'aria-label':host.name },
    h('span', { className:'qh-mark-host', title:endpoint }, host.name),
    h('button', { type:'button', className:'sd-iconbtn', title:star, 'aria-label':star, 'aria-pressed':!!mark?.favorite, onClick:() => update({ favorite:!mark?.favorite }) }, starIcon),
    h('select', { className:'sd-input', 'aria-label':t('环境标识') + ' · ' + host.name, value:mark?.env || '', onChange:e => update({ env:e.target.value }) },
      h('option', { value:'' }, t('环境标识')), envOptions(h)),
    h('button', { type:'button', className:'sd-edit-tags', 'aria-haspopup':'dialog', title:tags || t('编辑服务器标签'),
      'aria-label':t('编辑服务器标签') + ' · ' + host.name, onClick:() => setEditing(true) }, t('标签'), tags && ' ' + mark.tags.length),
    tags && h('span', { className:'sd-tag-summary', title:tags }, tags),
    editing && h(TagEditor, { R, host, mark, hosts, marks, onSave:update, close:() => setEditing(false) }))
}
