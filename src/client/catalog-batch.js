import { t } from './i18n.js'
import { normalizeMarks, parseTags } from './host-marks.js'
import { envName } from './host-directory.js'

const key = row => row.kind + ':' + row.node.id
const parent = row => row.kind === 'host' ? row.node.folderId : row.node.parentId
const ref = ({ kind, node }) => ({ kind, id:node.id, baseRevision:node.revision })
const production = row => row.mark?.env === 'prod'
const host = row => row.kind === 'host'
const stamp = row => JSON.stringify([ref(row), parent(row), row.node.name, row.node.address, row.node.port, row.node.username])

function indexCatalog(catalog, marks) {
  const normalized = normalizeMarks(marks)
  const index = new Map()
  for (const [kind, nodes] of [['folder', catalog.folders], ['host', catalog.hosts]]) {
    for (const node of nodes) {
      if (node.deletedAt) continue
      const row = { kind, node, mark:kind === 'host' && Object.hasOwn(normalized, node.id) ? normalized[node.id] : null }
      index.set(key(row), row)
    }
  }
  return index
}

function ancestors(row, index) {
  const path = [], seen = new Set()
  let folder = index.get('folder:' + parent(row))
  while (folder && !seen.has(folder)) {
    seen.add(folder)
    path.push(folder)
    folder = index.get('folder:' + parent(folder))
  }
  return path.reverse()
}

function label(row, index) {
  const name = [...ancestors(row, index), row].map(r => r.node.name).join(' / ')
  const n = row.node
  return host(row) ? name + ' · ' + n.username + '@' + n.address + ':' + n.port : name
}

// Only moves operate on subtrees. A selected folder never expands the host list for connect or mark.
function scope(action, selected, index, visible) {
  const moving = action === 'move'
  const folders = new Set(selected.filter(row => !host(row)))
  const covered = row => ancestors(row, index).some(ancestor => folders.has(ancestor))
  const items = moving ? selected.filter(row => !covered(row)) : selected.filter(host)
  const affected = moving && folders.size ? [...index.values()].filter(row => covered(row)) : []
  const blocked = new Set([...items, ...affected])
  const hidden = new Set(selected.filter(row => !visible.has(key(row))))
  const prod = [...blocked].filter(production)
  return { action, selected, items, hidden, prod, blocked, index }
}

function accepts(plan, target, position) {
  if (!target) return position === 'inside'
  if (plan.blocked.has(target)) return false
  if (position === 'inside') return !host(target)
  return plan.items.every(row => row.kind === target.kind)
}

function hit(e, row) {
  const { top, height } = e.currentTarget.getBoundingClientRect()
  const ratio = (e.clientY - top) / height
  if (!host(row) && ratio >= .25 && ratio <= .75) return 'inside'
  return ratio < .5 ? 'before' : 'after'
}

const markActions = { star:'收藏', unstar:'取消收藏', env:'环境标识', add:'添加标签', remove:'移除标签', replace:'替换全部标签', clear:'清空标签' }
const tagInput = op => ['add', 'remove', 'replace'].includes(op)
const tagError = error => error === 'count' ? t('每台服务器最多 12 个标签。') : error === 'length' ? t('每个标签最多 24 个字符。') : t('标签不能包含控制字符。')

// Build patches from a closed list, never from form field names. Validate the entire batch before saving.
function markChanges(items, op, value) {
  const tags = tagInput(op) ? parseTags(value) : null
  if (tags?.error) return { error:tagError(tags.error) }
  if (tags && !tags.tags.length) return { error:t('请填写标签，用逗号分隔。') }
  const remove = new Set(tags?.tags.map(tag => tag.toLowerCase()))
  const changes = [], preview = new Map()
  for (const row of items) {
    const { mark, node } = row
    const before = mark?.tags || []
    let patch, previous, next
    if (op === 'star' || op === 'unstar') {
      patch = { favorite:op === 'star' }
      previous = mark?.favorite ? t('已收藏') : t('未收藏')
      next = patch.favorite ? t('已收藏') : t('未收藏')
    } else if (op === 'env' && ['', 'dev', 'test', 'prod', 'personal'].includes(value)) {
      patch = { env:value }
      previous = envName(mark) || t('未标记环境')
      next = envName(patch) || t('未标记环境')
    } else if (tags || op === 'clear') {
      let after = tags?.tags || []
      if (op === 'add') {
        const merged = parseTags([...before, ...after].join(','))
        if (merged.error) return { error:node.name + ' · ' + tagError(merged.error) }
        after = merged.tags
      }
      if (op === 'remove') after = before.filter(tag => !remove.has(tag.toLowerCase()))
      patch = { tags:after }
      previous = before.join(', ')
      next = after.join(', ')
    } else return { error:t('请选择标记操作。') }
    if (previous !== next) {
      changes.push({ id:node.id, patch })
      preview.set(row, (previous || '—') + ' → ' + (next || '—'))
    }
  }
  return { changes, preview }
}

function moveResults(plan, response) {
  const ids = rows => new Set(rows.map(({ kind, id }) => kind + ':' + id))
  const moved = ids(response.moved), skipped = ids(response.skipped)
  return new Map(plan.items.map(row => [row, moved.has(key(row)) ? t('已移动') : skipped.has(key(row)) ? t('已跳过') : t('失败')]))
}

function markFields(h, draft, update) {
  const { op, value } = draft
  return h('div', { className:'sd-batch-fields' },
    h('select', { className:'sd-input', 'aria-label':t('批量标记'), value:op, onChange:e => update({ op:e.target.value, value:'' }) },
      Object.entries(markActions).map(([id, name]) => h('option', { key:id, value:id }, t(name)))),
    op === 'env' && h('select', { className:'sd-input', 'aria-label':t('环境标识'), value, onChange:e => update({ value:e.target.value }) },
      h('option', { value:'' }, t('未标记环境')),
      ['dev', 'test', 'prod', 'personal'].map(env => h('option', { key:env, value:env }, envName({ env })))),
    tagInput(op) && h('input', { className:'sd-input', 'aria-label':t('标签'), value, placeholder:t('请填写标签，用逗号分隔。'), autoComplete:'off', onChange:e => update({ value:e.target.value }) }))
}

function destination(h, draft, update) {
  const { plan, position, target, dropped } = draft
  const name = target ? label(target, plan.index) : t('根目录')
  if (dropped) return h('strong', null, position === 'inside' ? t('放入「{0}」末尾', name) : position === 'before' ? t('移到「{0}」之前', name) : t('移到「{0}」之后', name))
  return h('label', { className:'sd-batch-fields' }, t('目标文件夹'),
    h('select', { className:'sd-input', value:target ? key(target) : '', onChange:e => update({ target:plan.index.get(e.target.value) || null }) },
      h('option', { value:'' }, t('根目录（不放入文件夹）')),
      [...plan.index.values()].filter(row => accepts(plan, row, 'inside')).map(row => h('option', { key:key(row), value:key(row) }, label(row, plan.index)))))
}

// A new catalog may include reparented descendants or a replacement destination. Never silently rebase a preview.
function changed(plan, index, visible) {
  if (plan.selected.some(row => !visible.has(key(row)) !== plan.hidden.has(row))) return true
  if (plan.index === index) return false
  if (plan.index.size !== index.size) return true
  for (const [id, row] of plan.index) {
    const current = index.get(id)
    if (!current || stamp(row) !== stamp(current) || JSON.stringify(row.mark) !== JSON.stringify(current.mark)) return true
  }
  return false
}

function previewDialog(h, dialogRef, draft, stale, busy, setDraft, submit) {
  const { plan, checked, result, failed, working, op, value } = draft
  const { action, selected, items, hidden, prod, index } = plan
  const moving = action === 'move', marking = action === 'mark'
  const edit = marking && markChanges(items, op, value)
  const confirmProd = prod.length > 0 || (marking && op === 'env' && value === 'prod')
  const title = moving ? t('批量移动') : marking ? t('批量标记') : t('连接所选')
  let error = failed
  if (!result && !working) {
    if (stale) error = t('目录、选择或标记已变化，请重新预览。')
    else if (marking) error = edit.error || (!edit.changes.length && t('所选主机无需更改。'))
  }
  const disable = busy || working || !!error || (confirmProd && !checked)
  const close = () => { if (!working) setDraft(null) }
  const update = fields => setDraft({ ...draft, ...fields, checked:false })
  const included = new Set(items), explicit = new Set(selected)
  const extras = prod.filter(row => !explicit.has(row))
  return h('dialog', { ref:dialogRef, className:'sd-batch-dialog', 'aria-label':title, onCancel:e => { e.preventDefault(); close() }, onKeyDown:e => e.stopPropagation() },
    h('header', null, h('strong', null, title), result && h('span', { role:'status' }, t('逐项结果'))),
    h('p', null, t('已选 {0} 项 · 隐藏 {1} 项', selected.length, hidden.size), ' · ',
      moving ? t('移动 {0} 项，子项随父文件夹移动。', items.length) : t('仅处理 {0} 台主机，忽略 {1} 个文件夹。', items.length, selected.length - items.length)),
    h('fieldset', { disabled:!!result || working || stale },
      moving && destination(h, draft, update),
      marking && markFields(h, draft, update)),
    marking && h('small', null, t('标记只保存在本机浏览器，不会同步。')),
    h('ul', { tabIndex:0 }, [...selected, ...extras].map(row => {
      const ignored = !included.has(row)
      const status = ignored ? moving ? t('随父文件夹移动') : t('不参与') : result ? result.get(row) : marking && !edit.error ? edit.preview.get(row) || t('无变化') : null
      return h('li', { key:key(row) },
        production(row) && h('strong', { className:'sd-batch-warning' }, t('生产环境')),
        hidden.has(row) && h('span', null, t('已隐藏')),
        h('bdi', null, label(row, index)), status && h('span', null, status))
    })),
    error && h('div', { role:'alert', className:'sd-error-text' }, error),
    !result && confirmProd && h('label', { className:'sd-batch-warning' },
      h('input', { type:'checkbox', checked, disabled:working || stale, onChange:e => setDraft({ ...draft, checked:e.target.checked }) }),
      t('我已核对生产环境主机和操作范围')),
    h('footer', null, h('button', { type:'button', className:'sd-btn ghost', disabled:working, onClick:close }, result ? t('关闭') : t('取消')),
      !result && h('button', { type:'button', className:'sd-btn primary', disabled:disable, onClick:() => { if (!disable) return submit(edit) } },
        working ? t('处理中…') : moving ? t('确认移动') : marking ? t('确认标记') : t('确认连接'))))
}

export function useCatalogBatch({ R, rows, catalog, marks, onMoveMany, onMarkMany, onConnectMany, busy }) {
  const h = R.createElement
  const [selection, setSelection] = R.useState(() => new Map())
  const [draft, setDraft] = R.useState(null)
  const [drop, setDrop] = R.useState(null)
  const dialogRef = R.useRef(null), anchor = R.useRef(null), drag = R.useRef(null), pending = R.useRef(false)
  const index = R.useMemo(() => indexCatalog(catalog, marks), [catalog, marks])
  const visible = new Set(rows.filter(row => !row.deleted && index.has(key(row))).map(key))
  const selected = row => !row.deleted && index.has(key(row)) && selection.has(key(row))
  // Rendered order wins; selections outside this view follow in their original selection order.
  const ids = [...visible].filter(id => selection.has(id)).concat([...selection.keys()].filter(id => !visible.has(id) && index.has(id)))
  const chosen = ids.map(id => index.get(id))
  const count = chosen.length, hostCount = chosen.filter(host).length, hidden = ids.filter(id => !visible.has(id)).length
  const stale = chosen.some(row => stamp(row) !== selection.get(key(row)))
  const locked = !!(busy || draft)
  R.useEffect(() => {
    if (selection.size !== count) setSelection(new Map(ids.map(id => [id, selection.get(id)])))
  }, [selection, count])
  R.useLayoutEffect(() => {
    if (!draft) return
    const dialog = dialogRef.current
    dialog.showModal()
    return () => dialog.close()
  }, [!!draft])

  function clear() {
    setSelection(new Map())
    anchor.current = null
  }
  function select(ids, toggle = false) {
    if (locked) return
    const next = new Map(selection)
    for (const id of ids) {
      if (toggle && next.has(id)) next.delete(id)
      else next.set(id, stamp(index.get(id)))
    }
    setSelection(next)
  }
  function toggle(row, shift) {
    const id = key(row)
    if (locked || !visible.has(id)) return
    if (shift && visible.has(anchor.current)) {
      const order = [...visible], start = order.indexOf(anchor.current), end = order.indexOf(id)
      select(order.slice(Math.min(start, end), Math.max(start, end) + 1))
    } else {
      anchor.current = id
      select([id], true)
    }
  }

  function open(plan, target = null, position = 'inside', dropped = false) {
    if (locked || !plan.items.length) return
    if (plan.action === 'connect' && plan.items.length <= 10 && !plan.prod.length && !plan.hidden.size) {
      onConnectMany(plan.items.map(row => row.node))
      return
    }
    setDraft({ plan, target, position, dropped, checked:false, working:false, op:'star', value:'' })
  }
  function start(action) {
    if (!stale && !locked) open(scope(action, chosen, index, visible))
  }
  const connectSelected = () => start('connect')
  async function submit(edit) {
    if (pending.current || busy || changed(draft.plan, index, visible)) return
    const { plan, target, position } = draft
    const { items, action } = plan
    if (action === 'connect') {
      setDraft(null)
      onConnectMany(items.map(row => row.node))
      return
    }
    pending.current = true
    setDraft({ ...draft, working:true })
    try {
      let result
      if (action === 'move') {
        const response = await onMoveMany({ items:items.map(ref), target:target && ref(target), position })
        result = moveResults(plan, response)
      } else {
        await onMarkMany(edit.changes)
        result = new Map(items.map(row => [row, edit.preview.has(row) ? t('已更新') : t('无变化')]))
      }
      setDraft({ ...draft, result })
      clear()
    } catch (error) {
      const failed = error?.message || t('操作失败，请刷新后重试。')
      setDraft({ ...draft, failed, result:new Map(items.map(row => [row, edit?.preview && !edit.preview.has(row) ? t('无变化') : t('失败')])) })
    } finally { pending.current = false }
  }

  function finishDrag() {
    drag.current = null
    setDrop(null)
  }
  function rowProps(row) {
    const id = key(row), active = selected(row)
    const draggable = !locked && visible.has(id) && !(active && stale)
    function landing(e) {
      const plan = drag.current, target = plan.index.get(id), position = hit(e, row)
      return !locked && visible.has(id) && target && accepts(plan, target, position) ? position : 'invalid'
    }
    return {
      draggable, 'data-batch-selected':active, 'data-batch-drop':drop?.id === id ? drop.position : undefined,
      onClick:e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          e.stopPropagation()
          toggle(row, e.shiftKey)
        } else if (visible.has(id)) anchor.current = id
      },
      onDragStart:e => {
        if (!draggable) return e.preventDefault()
        drag.current = scope('move', active ? chosen : [index.get(id)], index, visible)
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('application/x-shelldock-catalog', 'move')
      },
      onDragOver:e => {
        if (!drag.current) return
        const position = landing(e)
        e.preventDefault()
        e.dataTransfer.dropEffect = position === 'invalid' ? 'none' : 'move'
        if (drop?.id !== id || drop.position !== position) setDrop({ id, position })
      },
      onDragLeave:e => {
        if (!e.currentTarget.contains(e.relatedTarget)) setDrop(old => old?.id === id ? null : old)
      },
      onDrop:e => {
        const plan = drag.current
        if (!plan) return
        e.preventDefault()
        const position = landing(e)
        finishDrag()
        if (position !== 'invalid' && !changed(plan, index, visible)) open(plan, plan.index.get(id), position, true)
      },
      onDragEnd:finishDrag,
    }
  }

  function checkbox(row) {
    return h('input', { type:'checkbox', className:'sd-batch-check', 'aria-label':t('选择「{0}」', row.node.name),
      checked:selected(row), disabled:locked || !visible.has(key(row)), onClick:e => e.stopPropagation(),
      onChange:e => toggle(row, e.nativeEvent.shiftKey) })
  }
  function onKey(e, row) {
    const target = e.target
    if (e.nativeEvent?.isComposing || e.keyCode === 229 || e.altKey || draft) return false
    if (!target?.matches?.('.sd-batch-check') && target?.closest?.('input, textarea, select, [contenteditable], .sd-host-filters, .qh-mark, [role=menu]')) return false
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') select(visible)
    else if (e.key === 'Enter' && count && (!target?.closest?.('button') || target.closest('.sd-name-cell'))) {
      if (!e.repeat) connectSelected()
    } else if (e.key === ' ' && row && !target?.closest?.('input, button')) toggle(row, e.shiftKey)
    else if (e.key === 'Escape' && count && !busy) clear()
    else return false
    e.preventDefault()
    e.stopPropagation()
    return true
  }

  const button = (text, onClick, disabled, title) => h('button', { type:'button', className:'sd-btn ghost', onClick, disabled:locked || !!disabled, title }, text)
  const toolbar = h('div', { className:'sd-batch-bar', role:'group', 'aria-label':t('批量操作') },
    button(t('全选当前'), () => select(visible), !visible.size, t('只选择当前显示的非删除项')),
    button(t('反选'), () => select(visible, true), !visible.size, t('仅反选当前显示的非删除项')),
    button(t('清空选择'), clear, !count),
    h('span', { role:'status' }, stale ? t('所选目标已变化，请清空后重选。') : t('已选 {0} 项 · 隐藏 {1} 项', count, hidden)),
    button(t('连接所选'), connectSelected, !hostCount || stale, t('仅连接明确选中的主机，不包含文件夹内其他主机。')),
    button(t('移动到…'), () => start('move'), !count || stale),
    button(t('批量标记'), () => start('mark'), !hostCount || stale, t('只修改明确选中的主机标记。')))
  const dialog = draft && previewDialog(h, dialogRef, draft, changed(draft.plan, index, visible), busy, setDraft, submit)
  return { toolbar, dialog, rowProps, checkbox, selected, onKey, clear, connectSelected, count, hostCount }
}
