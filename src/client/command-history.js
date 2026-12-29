import { isSafeHistoryCommand } from '../shared/history.js'
import { getLanguage } from './i18n.js'

// Search only the current line. Never send the draft or query to the history API.
export function historyPrefix(draft, caret, sensitive = false) {
  if (sensitive) return ''
  const start = draft.slice(0, caret).lastIndexOf('\n') + 1
  const line = draft.slice(start).split('\n', 1)[0]
  return isSafeHistoryCommand(line) ? line.slice(0, caret - start) : ''
}

export function historyRows(data) {
  const favorites = new Set(data.favorites)
  const local = new Set(data.local.filter(isSafeHistoryCommand))
  const rows = Array.from(local, command => ({ command, favorite: favorites.has(command), remote: false }))
  if (data.remoteEnabled) {
    for (const command of data.remote) {
      if (!local.has(command) && isSafeHistoryCommand(command)) rows.push({ command, remote: true, favorite: false })
    }
  }
  return rows
}

export function filterHistory(rows, query, fuzzy, onlyFavorites) {
  const needle = query.toLowerCase()
  return rows.filter(({ command, favorite }) => {
    if (onlyFavorites && !favorite) return false
    const text = command.toLowerCase()
    if (!fuzzy) return text.startsWith(needle)
    let from = 0
    for (const char of needle) {
      const pos = text.indexOf(char, from)
      if (pos < 0) return false
      from = pos + char.length
    }
    return true
  })
}

// Keep quotes and escapes intact. These are literal fields, not shell evaluation.
export function historyFields(text) {
  const fields = []
  let quote = '', start = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!quote && /\s/.test(ch)) {
      if (start >= 0) fields.push({ start, end: i })
      start = -1
      continue
    }
    if (start < 0) start = i
    if (ch === '\\' && quote !== "'") i++
    else if (ch === quote) quote = ''
    else if (!quote && (ch === '"' || ch === "'")) quote = ch
  }
  if (start >= 0) fields.push({ start, end: text.length })
  return fields
}

export function stepHistory(index, length, delta) {
  return length ? (index + delta + length) % length : -1
}

export function insertHistory(draft, caret, command, fieldIndex = -1) {
  if (!isSafeHistoryCommand(command)) return null
  const lineStart = draft.slice(0, caret).lastIndexOf('\n') + 1
  let start = caret, end = caret, value = command
  if (fieldIndex >= 0) {
    const field = historyFields(command)[fieldIndex]
    if (!field) return null
    value = command.slice(field.start, field.end)
    const line = draft.slice(lineStart).split('\n', 1)[0]
    const current = historyFields(line).find(f => f.start <= caret - lineStart && f.end >= caret - lineStart)
    if (current) { start = lineStart + current.start; end = lineStart + current.end }
  } else {
    const prefix = historyPrefix(draft, caret)
    if (prefix && command.toLowerCase().startsWith(prefix.toLowerCase())) start = lineStart
  }
  return { text: draft.slice(0, start) + value + draft.slice(end), caret: start + value.length }
}

// Scope both the search state and any late API response to this one terminal.
export function CommandHistory(props) {
  return props.h(HistoryPopup, { ...props, key: props.sessionId })
}

function HistoryPopup({ h, R, api, sessionId, initialText, caret, sensitive, onPick, onClose }) {
  const language = getLanguage()
  const label = (zh, en) => language === 'en' ? en : zh
  const panel = R.useRef(null), input = R.useRef(null), selected = R.useRef(null)
  const listId = R.useId()
  const [data, setData] = R.useState(null)
  const [busy, setBusy] = R.useState(true)
  const [failed, setFailed] = R.useState(false)
  const [confirm, setConfirm] = R.useState(false)
  const [query, setQuery] = R.useState(() => historyPrefix(initialText, caret, sensitive))
  const [fuzzy, setFuzzy] = R.useState(false)
  const [favorites, setFavorites] = R.useState(false)
  const [cursor, setCursor] = R.useState(null)
  const [word, setWord] = R.useState(-1)
  const rows = R.useMemo(() => data ? historyRows(data) : [], [data])
  const matches = R.useMemo(() => filterHistory(rows, query, fuzzy, favorites), [rows, query, fuzzy, favorites])
  const index = Math.min(cursor ?? matches.length - 1, matches.length - 1)
  const active = matches[index]
  const fields = active ? historyFields(active.command) : []
  const field = fields[word]

  function reset() {
    setCursor(null); setWord(-1); setConfirm(false)
    input.current?.focus({ preventScroll: true })
  }
  async function request(action, params) {
    input.current?.focus({ preventScroll: true })
    setBusy(true); setFailed(false); setConfirm(false)
    try {
      const next = await api('/history/' + action, { method: 'POST', body: { sessionId, ...params } })
      setData(next)
      if (action !== 'favorite' || favorites) { setCursor(null); setWord(-1) }
    } catch (error) {
      // Never echo remote errors or request contents.
      setFailed(error?.code === 'HISTORY_FAVORITES_FULL' ? 'full' : true)
    } finally { setBusy(false) }
  }
  R.useEffect(() => { request('list') }, [])
  R.useLayoutEffect(() => {
    const root = panel.current, bar = root.previousElementSibling
    if (!bar?.matches('.xd-composer')) return
    const align = () => root.style.setProperty('--xd-history-bottom', (bar.offsetHeight + 10) + 'px')
    align()
    const observer = new ResizeObserver(align)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  R.useEffect(() => {
    const root = panel.current, doc = root.ownerDocument
    const outside = event => {
      if (root.contains(event.target)) return
      const trigger = event.target.closest?.('[data-history-trigger]')
      if (!trigger || trigger.closest('.xd-term') !== root.parentElement) onClose(false)
    }
    doc.addEventListener('pointerdown', outside, true)
    doc.addEventListener('focusin', outside, true)
    return () => {
      doc.removeEventListener('pointerdown', outside, true)
      doc.removeEventListener('focusin', outside, true)
    }
  }, [onClose])
  R.useLayoutEffect(() => {
    const row = selected.current
    if (row) (row.querySelector('mark') || row).scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [matches, index, word])

  function pick(row) {
    if (!row || busy || confirm) return
    const next = insertHistory(initialText, caret, row.command, row === active ? word : -1)
    if (next) onPick(next.text, next.caret)
  }
  function navigate(event) {
    event.stopPropagation()
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (confirm) reset(); else onClose()
      return
    }
    if (event.target !== input.current || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (!['Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    if (!active || confirm) return
    if (event.key === 'Enter') {
      if (!event.repeat) pick(active)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      setCursor(stepHistory(index, matches.length, event.key === 'ArrowUp' ? -1 : 1))
      setWord(-1)
    } else {
      // Include the whole command (word = -1) in the left/right cycle.
      setWord(stepHistory(word + 1, fields.length + 1, event.key === 'ArrowLeft' ? -1 : 1) - 1)
    }
  }

  const button = (text, title, onClick, props) => h('button', { type: 'button', title, 'aria-label': title, onClick, ...props }, text)
  const toggle = (name, text, title) => h('label', { key: name, title },
    h('input', { type: 'checkbox', checked: !!data?.[name], disabled: busy || !data,
      onChange: e => request('config', { [name]: e.target.checked }) }), text)
  // A live terminal can repaint repeatedly while the same 1,000 history rows stay open.
  const entries = R.useMemo(() => matches.map((row, i) => {
    const { command, favorite, remote } = row
    const part = i === index && field
    return h('div', { key: i, role: 'row', className: 'xd-history-row', 'aria-selected': i === index,
      'data-index': i, id: listId + '-' + i, ref: i === index ? selected : null },
      h('div', { role: 'gridcell', className: 'xd-history-value', dir: 'ltr' },
        part ? [command.slice(0, part.start), h('mark', { key: 'word' }, command.slice(part.start, part.end)), command.slice(part.end)] : command),
      h('div', { role: 'gridcell' }, remote ? label('远端', 'Remote') :
        button(favorite ? '★' : '☆', favorite ? label('取消收藏', 'Unstar') : label('收藏', 'Star'), undefined,
          { tabIndex: i === index ? 0 : -1, 'aria-pressed': favorite, disabled: busy || confirm })))
  }), [matches, index, word, busy, confirm, language, listId])
  function activate(event) {
    const row = matches[event.target.closest('[data-index]')?.dataset.index]
    if (!row || busy || confirm) return
    if (!row.remote && event.target.closest('button')) {
      request('favorite', { command: row.command, favorite: !row.favorite })
    } else if (event.target.closest('.xd-history-value')) pick(row)
  }
  const prompt = label('搜索命令历史', 'Search command history')
  const clear = label('清空本机', 'Clear local')
  const hint = label('↑↓ 选命令　←→ 选词　Enter 填入，不执行', '↑↓ Command · ←→ Word · Enter to insert only')
  return h('div', { ref: panel, className: 'xd-history', role: 'dialog', 'aria-label': label('命令历史', 'Command history'), onKeyDown: navigate },
    h('div', { className: 'xd-history-head' },
      h('input', { ref: input, value: query, role: 'combobox', placeholder: prompt, 'aria-label': prompt,
        'aria-expanded': true, 'aria-haspopup': 'grid', 'aria-controls': listId, 'aria-describedby': listId + '-hint',
        'aria-activedescendant': active ? listId + '-' + index : undefined,
        autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false,
        onChange: e => { setQuery(e.target.value); reset() } }),
      button(fuzzy ? label('模糊', 'Fuzzy') : label('前缀', 'Prefix'), label('模糊搜索', 'Fuzzy search'),
        () => { setFuzzy(!fuzzy); reset() }, { 'aria-pressed': fuzzy }),
      button('★', label('仅收藏', 'Favorites only'), () => { setFavorites(!favorites); reset() }, { 'aria-pressed': favorites }),
      button('×', label('关闭历史', 'Close history'), () => onClose())),
    h('div', { className: 'xd-history-list', id: listId, role: 'grid', 'aria-label': prompt, 'aria-busy': busy, onClick: activate }, entries),
    !active && !failed && h('div', { role: 'status' }, busy ? label('读取中…', 'Loading…') :
      rows.length ? label('没有匹配的命令', 'No matching commands') : label('暂无命令历史', 'No command history yet')),
    failed && h('div', { role: 'alert' }, failed === 'full'
      ? label('收藏已满，请先取消一项收藏', 'Favorites full. Unstar a command first.')
      : label('历史操作失败', 'History request failed'),
      button(label('重新加载', 'Reload'), label('重新加载历史', 'Reload history'), () => request('list'))),
    data?.remoteEnabled && data.remoteError && h('div', { role: 'status' },
      label('远端历史读取不完整，本机历史不受影响', 'Remote history incomplete. Local history is unaffected.')),
    h('div', { id: listId + '-hint', className: 'xd-history-hint' }, hint),
    h('div', { className: 'xd-history-actions' }, confirm ? [
      h('span', { key: 'question', role: 'alert' }, label('清空此主机的本机历史和收藏？远端不变。', 'Clear local history and favorites for this host? Remote history stays intact.')),
      button(label('取消', 'Cancel'), label('取消', 'Cancel'), reset, { key: 'cancel', autoFocus: true }),
      button(clear, clear, () => request('clear'), { key: 'clear', className: 'xd-history-danger' }),
    ] : [
      toggle('recording', label('本机记录', 'Record locally'), label('记录此主机发送的命令', 'Record commands sent to this host')),
      toggle('remoteEnabled', label('读取远端', 'Read remote'), label('只读 Bash/Zsh 历史，每次连接最多读取一次', 'Read Bash/Zsh history once per connection, without saving it')),
      button(clear, clear, () => setConfirm(true), { key: 'confirm', disabled: busy || !data?.local.length }),
    ]))
}
