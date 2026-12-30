import { t, hostMessage } from './i18n.js'
import { DEFAULT_COMMANDS } from './login-command.js'
import { templateNames } from './command-template.js'

const freshId = () => globalThis.crypto.randomUUID()
const cleanText = value => String(value ?? '').replace(/\r\n?/g, '\n')
const sameBuiltin = cmd => cmd.builtin === true && DEFAULT_COMMANDS.some(item => item.id === cmd.id && item.name === cmd.name && item.command === cmd.command)
export function commandLabel(cmd) {
  return (sameBuiltin(cmd) ? t(cmd.name) : cmd.name.trim()) || cmd.command.split('\n').find(line => line.trim())?.trim() || t('未命名命令')
}
export function commandSummary(cmd) { const count = cmd.command.split('\n').length; return count > 1 ? t('{0} 行', count) : cmd.command }
export function visibleCommands(library, scope = 'all', query = '', favorites = false) {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return library.commands.filter(cmd => (scope === 'all' || (scope === 'ungrouped' ? !cmd.groupId : cmd.groupId === scope)) && (!favorites || cmd.favorite) && words.every(word => (commandLabel(cmd) + '\n' + cmd.command).toLocaleLowerCase().includes(word)))
}
export function prepareCommand(input, groups, original = null) {
  const name = String(input.name ?? '').trim(), command = cleanText(input.command)
  if (name.length > 120 || /[\r\n\x00]/.test(name)) throw new Error(t('命令名称须为一行，最多 120 个字符。'))
  if (!command.trim() || command.length > 16384 || command.includes('\0')) throw new Error(t('请输入非空命令，最多 16384 个字符，不能包含空字符。'))
  const groupId = input.groupId || null
  if (groupId && !groups.some(group => group.id === groupId)) throw new Error(t('所选分组已不存在，请重新选择。'))
  if (input.template && !templateNames(command).length) throw new Error(t('模板至少需要一个 {{name}} 参数。'))
  const result = { id:original?.id || input.id || freshId(), name, command, groupId, favorite:input.favorite === true, appendReturn:input.appendReturn !== false, template:input.template === true }
  if (original && sameBuiltin(original) && original.name === name && original.command === command && !result.template) result.builtin = true
  return result
}
// Every operation returns a fresh snapshot. The caller persists it before changing UI state.
export function changeLibrary(library, change) {
  let commands = library.commands.slice(), groups = library.groups.slice()
  const commandIndex = commands.findIndex(item => item.id === change.id)
  const groupIndex = groups.findIndex(item => item.id === change.id)
  const requireCommand = () => { if (commandIndex < 0) throw new Error(t('命令已不存在，请刷新后重试。')); return commands[commandIndex] }
  const requireGroup = () => { if (groupIndex < 0) throw new Error(t('所选分组已不存在，请重新选择。')); return groups[groupIndex] }
  if (change.type === 'save-command') {
    const original = change.id ? requireCommand() : null
    const value = prepareCommand(change.value, groups, original)
    if (original) commands[commandIndex] = value
    else { if (commands.length >= 500) throw new Error(t('最多保存 500 条命令。')); commands.push(value) }
  } else if (change.type === 'copy') {
    const original = requireCommand()
    if (commands.length >= 500) throw new Error(t('最多保存 500 条命令。'))
    const suffix = t('（副本）'), name = commandLabel(original).slice(0, 120 - suffix.length) + suffix
    const copy = { ...original, id:freshId(), name }; delete copy.builtin
    commands.splice(commandIndex + 1, 0, copy)
  } else if (change.type === 'delete-command') { requireCommand(); commands.splice(commandIndex, 1) }
  else if (change.type === 'favorite') commands[commandIndex] = { ...requireCommand(), favorite:!commands[commandIndex].favorite }
  else if (change.type === 'move-command') {
    const original = requireCommand(), target = change.targetId ? commands.find(item => item.id === change.targetId) : null
    if (change.targetId === change.id) return { commands, groups }
    if (change.targetId && !target) throw new Error(t('命令已不存在，请刷新后重试。'))
    const groupId = change.groupId === undefined ? original.groupId : change.groupId
    if (groupId && !groups.some(group => group.id === groupId)) throw new Error(t('所选分组已不存在，请重新选择。'))
    commands.splice(commandIndex, 1)
    const index = target ? commands.findIndex(item => item.id === target.id) + (change.after ? 1 : 0) : commands.length
    commands.splice(index, 0, { ...original, groupId:groupId || null })
  } else if (change.type === 'save-group') {
    const name = String(change.name ?? '').trim()
    if (!name || name.length > 60 || /[\r\n\x00]/.test(name)) throw new Error(t('分组名称必填，须为一行且最多 60 个字符。'))
    if (groups.some(group => group.id !== change.id && group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error(t('已有同名分组。'))
    if (change.id) groups[groupIndex] = { ...requireGroup(), name }
    else { if (groups.length >= 100) throw new Error(t('最多保存 100 个分组。')); groups.push({ id:freshId(), name }) }
  } else if (change.type === 'delete-group') {
    requireGroup(); groups.splice(groupIndex, 1); commands = commands.map(cmd => cmd.groupId === change.id ? { ...cmd, groupId:null } : cmd)
  } else if (change.type === 'move-group') {
    const original = requireGroup(); if (change.targetId === change.id) return { commands, groups }
    groups.splice(groupIndex, 1)
    const index = change.targetId ? groups.findIndex(item => item.id === change.targetId) : groups.length
    if (index < 0) throw new Error(t('所选分组已不存在，请重新选择。'))
    groups.splice(index + (change.targetId && change.after ? 1 : 0), 0, original)
  } else throw new Error(t('命令库操作无效。'))
  return { commands, groups }
}

export function CommandLibrary({ h, R, library, save, canRun, canBatch, canInsert, busy, onUse, seed, onSeedUsed, editorButton }) {
  const [scope, setScope] = R.useState('all'), [query, setQuery] = R.useState(''), [favorites, setFavorites] = R.useState(false)
  const [dialog, setDialog] = R.useState(null), [groupEdit, setGroupEdit] = R.useState(null), [menu, setMenu] = R.useState(null)
  const [error, setError] = R.useState(''), [saving, setSaving] = R.useState(false), [drop, setDrop] = R.useState(null)
  const root = R.useRef(null), modal = R.useRef(null), menuRoot = R.useRef(null), drag = R.useRef(null), lock = R.useRef(false), consumed = R.useRef(null)
  const latest = R.useRef(null); latest.current = { library, busy, dialog, groupEdit }
  const disabled = Boolean(busy || saving), commands = library.commands, groups = library.groups
  const shown = visibleCommands(library, scope, query, favorites)
  R.useEffect(() => { if (scope !== 'all' && scope !== 'ungrouped' && !groups.some(group => group.id === scope)) setScope('all') }, [scope, groups])
  R.useEffect(() => {
    if (!seed || consumed.current === seed.nonce || dialog || groupEdit || saving) return
    consumed.current = seed.nonce
    setDialog({ kind:'edit', revision:library.revision, value:{ name:'', command:seed.command, appendReturn:seed.appendReturn !== false, favorite:false, template:false, groupId:groups.some(group => group.id === scope) ? scope : null } })
    setError(''); onSeedUsed?.()
  }, [seed, dialog, groupEdit, saving, library.revision, scope])
  R.useEffect(() => {
    if (!dialog && !menu) return
    const node = dialog ? modal.current : menuRoot.current, doc = node?.ownerDocument
    if (!node || !doc) return
    const previous = doc.activeElement
    const focusable = () => [...node.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]')]
    focusable()[0]?.focus()
    const keys = event => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!lock.current) { setDialog(null); setMenu(null); setError('') } }
      if (event.key === 'Tab') { const list = focusable(), i = list.indexOf(doc.activeElement); if (!list.length) { event.preventDefault(); node.focus?.() } else if (event.shiftKey && i <= 0) { event.preventDefault(); list.at(-1)?.focus() } else if (!event.shiftKey && (i < 0 || i === list.length - 1)) { event.preventDefault(); list[0]?.focus() } }
      if (!dialog && ['ArrowDown','ArrowUp','Home','End'].includes(event.key)) { event.preventDefault(); const list = focusable(), i = list.indexOf(doc.activeElement); const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : (i + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length; list[next]?.focus() }
    }
    doc.addEventListener('keydown', keys, true)
    return () => { doc.removeEventListener('keydown', keys, true); if (previous?.isConnected) previous.focus?.() }
  }, [Boolean(dialog), Boolean(menu)])
  const clearDrag = () => { drag.current = null; setDrop(null) }
  const persist = async (change, revision = library.revision, done) => {
    if (lock.current || latest.current.busy) return false
    lock.current = true; setSaving(true); setError('')
    try {
      if (latest.current.library.revision !== revision) throw new Error(t('命令库已在其他位置更新，请取消并重新打开后再保存。'))
      const next = changeLibrary(latest.current.library, change)
      await save(next); done?.(next); return true
    } catch (err) { setError(hostMessage(err.message || t('保存命令库失败。'))); return false }
    finally { lock.current = false; setSaving(false) }
  }
  const editCommand = cmd => { if (disabled) return; setMenu(null); setError(''); setDialog({ kind:'edit', id:cmd?.id, revision:library.revision, value:cmd ? { ...cmd } : { name:'', command:'', groupId:groups.some(group => group.id === scope) ? scope : null, favorite:false, appendReturn:true, template:false } }) }
  const use = (cmd, action) => { if (disabled || (action === 'run' && !canRun) || (action === 'batch' && !canBatch) || (action === 'insert' && (!canInsert || /[\r\n]/.test(cmd.command)))) return; setMenu(null); onUse?.(cmd, action) }
  const openMenu = (event, kind, id) => { event.preventDefault(); event.stopPropagation(); if (disabled) return; const rect = event.currentTarget.getBoundingClientRect?.(); setMenu({ kind, id, x:Math.max(8, Math.min(event.clientX || rect?.left || 8, (globalThis.innerWidth || 800) - 250)), y:Math.max(8, Math.min(event.clientY || rect?.bottom || 8, (globalThis.innerHeight || 600) - 380)) }); setError('') }
  const newGroup = id => { setMenu(null); setError(''); setGroupEdit({ id, name:groups.find(group => group.id === id)?.name || '', revision:library.revision }) }
  const confirmDelete = (kind, id) => { setMenu(null); setError(''); setDialog({ kind, id, revision:library.revision }) }
  const dragStart = (event, kind, id) => { if (disabled || dialog || groupEdit) { event.preventDefault(); return }; drag.current = { kind, id, revision:library.revision }; event.dataTransfer?.setData('application/x-shelldock-command-library', id); if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'; setMenu(null); setDrop({ kind:'source', id }) }
  const dragOver = (event, target) => {
    const source = drag.current; if (!source || disabled || source.kind !== target.kind && target.kind !== 'group-target') return
    if (target.kind === 'group-target' && source.kind !== 'command') return
    event.preventDefault(); event.stopPropagation(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    let after = false; if (target.kind === 'group') { const rect = event.currentTarget.getBoundingClientRect(); after = event.clientY > rect.top + rect.height / 2 }
    setDrop({ ...target, after })
  }
  const finishDrop = (event, target) => {
    event.preventDefault(); event.stopPropagation(); const source = drag.current, mark = drop; clearDrag()
    if (!source || !mark || mark.id !== target.id || mark.kind !== target.kind || disabled) return
    const change = source.kind === 'group' ? { type:'move-group', id:source.id, targetId:target.id, after:mark.after } : { type:'move-command', id:source.id, ...(target.kind === 'group-target' ? { groupId:target.id } : { targetId:target.id, ...(target.id ? {} : { groupId:scope === 'all' ? undefined : scope === 'ungrouped' ? null : scope }) }) }
    void persist(change, source.revision)
  }
  const dropProps = target => ({ onDragOver:event => dragOver(event, target), onDrop:event => finishDrop(event, target), 'data-library-drop':drop?.kind === target.kind && drop.id === target.id ? (target.kind === 'group-target' ? 'inside' : drop.after ? 'after' : 'before') : undefined })
  const reorder = (kind, id, direction) => { const items = kind === 'group' ? groups : shown, i = items.findIndex(item => item.id === id), next = items[i + direction]; if (next) void persist({ type:kind === 'group' ? 'move-group' : 'move-command', id, targetId:next.id, after:direction > 0 }) }
  const itemKeys = (event, kind, id) => {
    if (event.isComposing || event.keyCode === 229 || disabled) return
    if (event.key === 'F2') { event.preventDefault(); event.stopPropagation(); kind === 'group' ? newGroup(id) : editCommand(commands.find(cmd => cmd.id === id)) }
    else if (event.key === 'Delete') { event.preventDefault(); event.stopPropagation(); confirmDelete('delete-' + kind, id) }
    else if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') openMenu(event, kind, id)
    else if (event.altKey && ['ArrowUp','ArrowDown'].includes(event.key)) { event.preventDefault(); event.stopPropagation(); reorder(kind, id, event.key === 'ArrowDown' ? 1 : -1) }
  }
  const button = (label, onClick, extra = {}) => h('button', { type:'button', className:'sd-btn ghost', disabled, onClick, ...extra }, label)
  const groupForm = id => groupEdit && groupEdit.id === id ? h('form', { className:'cl-group-form', onSubmit:event => { event.preventDefault(); void persist({ type:'save-group', id:groupEdit.id, name:groupEdit.name }, groupEdit.revision, () => setGroupEdit(null)) } },
    h('input', { className:'sd-input', autoFocus:true, 'aria-label':t('分组名称'), value:groupEdit.name, disabled, onChange:event => setGroupEdit({ ...groupEdit, name:event.target.value }), onKeyDown:event => { if (event.key === 'Escape' && !event.isComposing && !lock.current) { event.preventDefault(); event.stopPropagation(); setGroupEdit(null); setError('') } } }),
    h('button', { type:'submit', className:'sd-btn', disabled }, t('保存')), button(t('取消'), () => setGroupEdit(null))) : null
  const menuCommand = menu?.kind === 'command' ? commands.find(cmd => cmd.id === menu.id) : null
  const menuGroup = menu?.kind === 'group' ? groups.find(group => group.id === menu.id) : null
  const menuButton = (label, action, unavailable = false) => button(label, () => { setMenu(null); action() }, { role:'menuitem', disabled:disabled || unavailable })
  const field = (label, node) => h('label', { className:'cl-field' }, h('span', null, label), node)
  const updateValue = patch => setDialog({ ...dialog, value:{ ...dialog.value, ...patch } })
  const selectGroups = (value, onChange, label) => h('select', { className:'sd-input', value:value || '', disabled, 'aria-label':label, onChange:event => onChange(event.target.value || null) }, h('option', { value:'' }, t('未分组')), groups.map(group => h('option', { key:group.id, value:group.id }, group.name)))
  const modalTitle = dialog?.kind === 'edit' ? t(dialog.id ? '编辑命令' : '新建命令') : dialog?.kind === 'move' ? t('移到分组') : t(dialog?.kind === 'delete-group' ? '删除分组' : '删除快捷命令')
  return h('section', { className:'cl-library', ref:root, 'aria-label':t('快捷命令库'), onKeyDown:event => { if (event.key === 'Escape' && drag.current) { event.preventDefault(); event.stopPropagation(); clearDrag() } }, onDragEnd:clearDrag },
    h('aside', { className:'cl-sidebar', 'aria-label':t('命令分组') },
      button(t('全部') + ' (' + commands.length + ')', () => setScope('all'), { className:'sd-btn ghost cl-group', 'aria-pressed':scope === 'all' }),
      h('div', { className:'cl-group-list' },
        button(t('未分组') + ' (' + commands.filter(cmd => !cmd.groupId).length + ')', () => setScope('ungrouped'), { className:'sd-btn ghost cl-group', 'aria-pressed':scope === 'ungrouped', ...dropProps({ kind:'group-target', id:null }) }),
        groups.map(group => h('div', { key:group.id, className:'cl-group-wrap', ...dropProps({ kind:drag.current?.kind === 'command' ? 'group-target' : 'group', id:group.id }) },
          groupEdit?.id === group.id ? groupForm(group.id) : h('div', { className:'cl-group-row' },
            button(group.name + ' (' + commands.filter(cmd => cmd.groupId === group.id).length + ')', () => setScope(group.id), { className:'sd-btn ghost cl-group', title:group.name, 'aria-pressed':scope === group.id, draggable:!disabled, onDragStart:event => dragStart(event, 'group', group.id), onContextMenu:event => openMenu(event, 'group', group.id), onKeyDown:event => itemKeys(event, 'group', group.id) }),
            button('⋯', event => openMenu(event, 'group', group.id), { className:'sd-iconbtn cl-more', 'aria-label':t('分组菜单 {0}', group.name) })))),
        h('div', { className:'cl-group-end', ...dropProps({ kind:'group', id:null }) }, drag.current?.kind === 'group' ? t('移到末尾') : null)),
      groupEdit && !groupEdit.id ? groupForm(undefined) : button(t('新建分组'), () => newGroup(undefined), { className:'sd-btn ghost cl-new-group', disabled:disabled || Boolean(groupEdit) || groups.length >= 100 })),
    h('div', { className:'cl-main' },
      h('div', { className:'cl-toolbar' }, h('input', { type:'search', className:'sd-input cl-search', value:query, 'aria-label':t('搜索命令名称或内容'), placeholder:t('搜索命令名称或内容'), onChange:event => setQuery(event.target.value) }),
        button(t('收藏'), () => setFavorites(!favorites), { 'aria-pressed':favorites }), button(t('新建命令'), () => editCommand(null), { disabled:disabled || commands.length >= 500 }), editorButton),
      error && !dialog ? h('div', { className:'sd-banner error cl-error', role:'alert' }, error) : null,
      h('div', { className:'cl-command-list', role:'list', 'aria-label':t('快捷命令'), ...dropProps({ kind:'command', id:null }) },
        shown.map(cmd => h('div', { key:cmd.id, className:'cl-command xd-quickrow', role:'listitem', draggable:!disabled, onDragStart:event => dragStart(event, 'command', cmd.id), onContextMenu:event => openMenu(event, 'command', cmd.id), onKeyDown:event => itemKeys(event, 'command', cmd.id), ...dropProps({ kind:'command', id:cmd.id }) },
          h('button', { type:'button', className:'cl-command-face', disabled:disabled || !canRun, 'aria-label':t('运行 {0}', commandLabel(cmd)) + ' · ' + commandSummary(cmd), title:commandLabel(cmd) + '\n' + cmd.command.slice(0, 2000) + (cmd.command.length > 2000 ? '\n' + t('编辑命令可查看全部内容。') : ''), onClick:event => { if (!(event?.detail > 1)) use(cmd, 'run') } },
            h('strong', null, commandLabel(cmd)), h('code', { className:'xd-quickcmd cl-summary' }, commandSummary(cmd)), cmd.template ? h('span', { className:'cl-template' }, t('模板')) : null),
          h('div', { className:'cl-actions' },
            button(cmd.favorite ? '★' : '☆', () => persist({ type:'favorite', id:cmd.id }), { className:'sd-iconbtn', 'aria-label':t(cmd.favorite ? '取消收藏 {0}' : '收藏 {0}', commandLabel(cmd)), 'aria-pressed':cmd.favorite }),
            button(t('仅填入'), () => use(cmd, 'insert'), { className:'sd-btn ghost xd-command-insert', 'data-command-insert':cmd.name, disabled:disabled || !canInsert || /[\r\n]/.test(cmd.command), title:t('仅单行命令可放入输入框，不会自动发送') }),
            button(t('运行'), event => { if (!(event?.detail > 1)) use(cmd, 'run') }, { className:'sd-btn xd-command-run', disabled:disabled || !canRun, 'aria-label':t('运行 {0}', commandLabel(cmd)) }),
            button(t('全部会话') + '…', () => use(cmd, 'batch'), { className:'sd-btn ghost xd-command-all', 'data-command-all':cmd.name, disabled:disabled || !canBatch }),
            button('⋯', event => openMenu(event, 'command', cmd.id), { className:'sd-iconbtn', 'aria-label':t('命令菜单 {0}', commandLabel(cmd)) })))),
        !shown.length ? h('p', { className:'cl-empty', role:'status' }, t(query || favorites ? '没有匹配的命令。' : '此处暂无命令，可点击“新建命令”。')) : null,
        h('div', { className:'cl-command-end', ...dropProps({ kind:'command', id:null }) }, drag.current?.kind === 'command' ? t('移到末尾') : null)),
      h('div', { className:'cl-help' }, saving ? t('正在保存…') : t('右键或菜单可编辑；Alt+↑/↓ 调整顺序，F2 编辑，Delete 删除。'))),
    menu && (menuCommand || menuGroup) ? h('div', { className:'cl-menu-backdrop', onMouseDown:event => { if (event.target === event.currentTarget) setMenu(null) } },
      h('div', { className:'cl-menu', role:'menu', ref:menuRoot, style:{ left:menu.x, top:menu.y }, 'aria-label':t('命令库菜单') },
        menuCommand ? [
          menuButton(t('运行'), () => use(menuCommand, 'run'), !canRun), menuButton(t('全部会话') + '…', () => use(menuCommand, 'batch'), !canBatch),
          menuButton(t('放入命令输入框，不会自动发送'), () => use(menuCommand, 'insert'), !canInsert || /[\r\n]/.test(menuCommand.command)),
          menuButton(t('放入命令编辑器'), () => use(menuCommand, 'draft')), menuButton(t('编辑命令'), () => editCommand(menuCommand)),
          menuButton(t('复制命令'), () => persist({ type:'copy', id:menuCommand.id }), commands.length >= 500),
          menuButton(t('移到分组'), () => setDialog({ kind:'move', id:menuCommand.id, groupId:menuCommand.groupId, revision:library.revision })),
          menuButton(t('上移'), () => reorder('command', menuCommand.id, -1), shown[0]?.id === menuCommand.id), menuButton(t('下移'), () => reorder('command', menuCommand.id, 1), shown.at(-1)?.id === menuCommand.id),
          menuButton(t('移到末尾'), () => persist({ type:'move-command', id:menuCommand.id })), menuButton(t('删除快捷命令'), () => confirmDelete('delete-command', menuCommand.id)),
        ] : [menuButton(t('重命名分组'), () => newGroup(menuGroup.id)), menuButton(t('上移'), () => reorder('group', menuGroup.id, -1), groups[0]?.id === menuGroup.id), menuButton(t('下移'), () => reorder('group', menuGroup.id, 1), groups.at(-1)?.id === menuGroup.id), menuButton(t('移到末尾'), () => persist({ type:'move-group', id:menuGroup.id })), menuButton(t('删除分组'), () => confirmDelete('delete-group', menuGroup.id))])) : null,
    dialog ? h('div', { className:'cl-overlay' }, h('form', { className:'cl-dialog', ref:modal, role:'dialog', tabIndex:-1, 'aria-modal':true, 'aria-label':modalTitle, onSubmit:event => { event.preventDefault(); const change = dialog.kind === 'edit' ? { type:'save-command', id:dialog.id, value:dialog.value } : dialog.kind === 'move' ? { type:'move-command', id:dialog.id, groupId:dialog.groupId } : { type:dialog.kind, id:dialog.id }; void persist(change, dialog.revision, () => setDialog(null)) } },
      h('h3', null, modalTitle),
      dialog.kind === 'edit' ? [
        field(t('快捷命令名称'), h('input', { className:'sd-input', 'aria-label':t('快捷命令名称'), value:dialog.value.name, disabled, placeholder:t('留空时显示首个非空行'), onChange:event => updateValue({ name:event.target.value }) })),
        field(t('命令分组'), selectGroups(dialog.value.groupId, groupId => updateValue({ groupId }), t('命令分组'))),
        field(t('快捷命令内容'), h('textarea', { className:'sd-input cl-editor', rows:8, spellCheck:false, 'aria-label':t('快捷命令内容'), value:dialog.value.command, disabled, onChange:event => updateValue({ command:event.target.value }) })),
        h('div', { className:'cl-help' }, dialog.value.command.length + ' / 16384'),
        h('label', { className:'cl-check' }, h('input', { type:'checkbox', checked:dialog.value.appendReturn, disabled, onChange:event => updateValue({ appendReturn:event.target.checked }) }), t('每行发送后按回车（关闭时末行不执行）')),
        h('label', { className:'cl-check' }, h('input', { type:'checkbox', checked:dialog.value.favorite, disabled, onChange:event => updateValue({ favorite:event.target.checked }) }), t('收藏')),
        h('label', { className:'cl-check' }, h('input', { type:'checkbox', 'aria-label':t('启用参数模板'), checked:dialog.value.template, disabled, onChange:event => updateValue({ template:event.target.checked }) }), t('启用参数模板')),
        h('p', { className:'cl-help' }, t('仅启用模板时识别独立参数，例如 grep {{关键词}} {{文件}}；填写的值自动按 POSIX 单引号处理。命令保存在本机，请勿填写凭据。'))
      ] : dialog.kind === 'move' ? field(t('命令分组'), selectGroups(dialog.groupId, groupId => setDialog({ ...dialog, groupId }), t('命令分组'))) : h('p', null, dialog.kind === 'delete-group' ? t('删除分组“{0}”？其中的 {1} 条命令将保留为未分组。', groups.find(group => group.id === dialog.id)?.name || '', commands.filter(cmd => cmd.groupId === dialog.id).length) : t('删除命令“{0}”？此操作不能撤销。', commandLabel(commands.find(cmd => cmd.id === dialog.id) || { name:'', command:'' }))),
      error ? h('div', { className:'sd-banner error', role:'alert' }, error) : null,
      h('div', { className:'cl-dialog-actions' }, button(t('取消'), () => { setDialog(null); setError('') }), h('button', { type:'submit', className:'sd-btn primary cl-submit', disabled }, t(dialog.kind.startsWith('delete-') ? '确认删除' : '保存'))))) : null)
}
