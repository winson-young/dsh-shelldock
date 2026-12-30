import { t } from './i18n.js';
import { CommandHistory } from './command-history.js';
import { useCompletion } from './completion.js';
import { isSafeHistoryCommand } from '../shared/history.js';
import { acceptsPathDrag, takePathDrop, insertDraftText } from './terminal-path.js';

const empty = Object.freeze({ text: '', expanded: false, sensitive: false });

// A tab can unmount while its last write is in flight. Only clear the exact draft
// that was submitted; a later edit, another pane or a reconnected Shell owns its own state.
export function paneDraft(cache) {
  if (cache.composer) return cache.composer;
  let value = empty;
  const listeners = new Set();
  const publish = next => { value = next; for (const fn of listeners) fn(); };
  return cache.composer = {
    read: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    edit(patch) { publish({ ...value, ...patch }); },
    sent(original) { if (original === value) publish({ ...empty, expanded: value.expanded }); },
  };
}

export async function deliverDraft({ store, draft, text, write, guard, api, sessionId, notify, recordHistory = true }) {
  if (!text.trim() || store.read() !== draft || !guard()) return false;
  const payload = text.replace(/\n/g, '\r') + (text.endsWith('\n') ? '' : '\r');
  if (!await write(payload, false, guard)) return false;
  store.sent(draft);
  if (recordHistory && !draft.sensitive && isSafeHistoryCommand(text)) {
    try { await api('/history/record', { method: 'POST', body: { sessionId, command: text } }); }
    catch { notify?.(t('命令已发送，本机历史未保存。'), 'error'); }
  }
  return true;
}

export function insertPaneDraft(cache, text, input) {
  const store = paneDraft(cache), draft = store.read();
  const saved = cache.composerSelection;
  const selection = input && input.value === draft.text ? { start: input.selectionStart, end: input.selectionEnd }
    : saved?.text === draft.text ? saved : { start: draft.text.length, end: draft.text.length };
  const next = insertDraftText(draft.text, text, selection.start, selection.end);
  cache.composerCaret = { start: next.start, end: next.end };
  cache.composerSelection = { ...cache.composerCaret, text: next.text };
  store.edit({ text: next.text, expanded: draft.expanded || next.text.includes('\n') });
  return next;
}

export function applyCommandInsert(cache, commandInsert, input) {
  if (!commandInsert?.text || cache.lastInsertNonce === commandInsert.nonce) return false;
  cache.lastInsertNonce = commandInsert.nonce;
  if (commandInsert.append) insertPaneDraft(cache, commandInsert.text, input);
  else {
    cache.composerCaret = { start: commandInsert.text.length, end: commandInsert.text.length };
    paneDraft(cache).edit({ text: commandInsert.text });
  }
  return true;
}

export function CommandBar({ h, R, api, cache, commandRef, commandId, commandInsert, active,
  sessionId, paneId, hostId, destination, historyEnabled, review, sendInput, focusTerminal, split, onSensitiveChange, notify }) {
  const store = paneDraft(cache);
  const draft = R.useSyncExternalStore(store.subscribe, store.read, store.read);
  R.useEffect(() => { onSensitiveChange?.(); }, [draft.sensitive]);
  const [history, setHistory] = R.useState(null);
  const [menu, setMenu] = R.useState(false);
  const [sending, setSending] = R.useState(false);
  const caret = R.useRef(null);
  const multiline = draft.text.includes('\n');
  const expanded = draft.expanded || multiline;
  const focus = () => commandRef.current?.focus({ preventScroll: true });
  const insert = (text, pos) => {
    caret.current = pos;
    store.edit({ text, expanded: draft.expanded || text.includes('\n') });
    setHistory(null);
  };
  R.useLayoutEffect(() => {
    if (applyCommandInsert(cache, commandInsert, commandRef.current)) setHistory(null);
  }, [cache, commandInsert?.nonce]);
  R.useLayoutEffect(() => {
    if (cache.composerCaret) {
      const next = cache.composerCaret; delete cache.composerCaret;
      focus(); commandRef.current?.setSelectionRange(next.start, next.end); return;
    }
    if (caret.current == null) return;
    focus(); commandRef.current?.setSelectionRange(caret.current, caret.current); caret.current = null;
  }, [draft]);
  R.useEffect(() => {
    if (!active || !historyEnabled) setHistory(null);
    if (!active) setMenu(false);
  }, [active, historyEnabled]);
  const openHistory = () => {
    if (!active || !historyEnabled || !hostId) return;
    setMenu(false);
    setHistory({ initialText: draft.text, caret: commandRef.current?.selectionStart ?? draft.text.length });
  };
  const submit = event => {
    event.preventDefault();
    if (!active || sending || !draft.text.trim()) return;
    review(draft.text, 'send', async (text, guard) => {
      focus();
      setSending(true);
      try { await deliverDraft({ store, draft, text, write: sendInput, guard, api, sessionId, notify, recordHistory: Boolean(hostId) }); }
      finally { setSending(false); }
    }, focus);
  };
  const onPaste = event => {
    event.preventDefault();
    if (!active) return;
    const { selectionStart: start, selectionEnd: end } = event.currentTarget;
    review(event.clipboardData?.getData('text'), 'draft', text => {
      if (store.read() === draft) insert(draft.text.slice(0, start) + text + draft.text.slice(end), start + text.length);
    }, focus);
  };
  const onKeyDown = event => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (completion.onKeyDown(event)) return;
    const key = event.key;
    if (key === 'Escape' || key === 'F6') {
      event.preventDefault(); event.stopPropagation();
      if (menu) { setMenu(false); focus(); } else focusTerminal();
      return;
    }
    if (event.target !== commandRef.current || !active) return;
    if (hostId && historyEnabled && ((key === 'ArrowUp' && !expanded && !event.shiftKey) ||
        (key.toLowerCase() === 'h' && (event.altKey || (event.metaKey && event.shiftKey))))) {
      event.preventDefault(); openHistory(); return;
    }
    if (key !== 'Enter') return;
    if (event.repeat) { event.preventDefault(); return; }
    if (!event.shiftKey && (!expanded || event.ctrlKey || event.metaKey)) submit(event);
    else if (!expanded) {
      event.preventDefault();
      const { selectionStart: start, selectionEnd: end } = event.target;
      insert(draft.text.slice(0, start) + '\n' + draft.text.slice(end), start + 1);
    }
  };
  const targetId = commandId + '-target';
  const completion = useCompletion({ h, R, cache, paneId, sessionId, active, api, commandRef, commandId, store, draft, insert, notify });
  const button = (label, title, onClick, attrs = {}) => h('button', { type: 'button', className: 'xd-compose-action',
    title, 'aria-label': title, disabled: !active, onClick, ...attrs }, label);
  const toggle = () => { caret.current = commandRef.current.selectionStart; store.edit({ expanded: !expanded }); };
  const rememberSelection = event => {
    const input = event.currentTarget;
    cache.composerSelection = { text: input.value, start: input.selectionStart, end: input.selectionEnd };
  };
  return h(R.Fragment, null,
    h('form', { className: 'sd-command-bar xd-term-command xd-composer', onSubmit: submit, onKeyDown,
      onDragOver: event => { event.preventDefault(); event.stopPropagation(); if (event.dataTransfer) event.dataTransfer.dropEffect = active && acceptsPathDrag(event, sessionId, paneId) ? 'copy' : 'none'; },
      onDrop: event => { const text = takePathDrop(event, sessionId, paneId); if (active && text) { insertPaneDraft(cache, text, commandRef.current); setHistory(null); } },
      onBlur: e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false); } },
      completion.popup,
      h('div', { className: 'xd-compose-line' },
        h('label', { htmlFor: commandId, className: 'sd-command-prompt', 'aria-label': t('命令输入提示符') }, '❯'),
        h(expanded ? 'textarea' : 'input', { ref: commandRef, id: commandId, className: 'sd-command-input',
          type: expanded ? undefined : 'text', rows: expanded ? 4 : undefined,
          'aria-label': t('命令输入'), 'aria-describedby': targetId,
          placeholder: !active ? t('终端未就绪，命令栏只读，无法发送') : expanded ? t('Enter 换行，Ctrl / ⌘ + Enter 发送') : t('输入命令，Enter 发送'),
          value: draft.text, ...completion.inputProps, onPaste,
           onSelect: event => { rememberSelection(event); completion.inputProps.onSelect?.(event); },
           onBlur: event => { rememberSelection(event); completion.inputProps.onBlur?.(event); },
          readOnly: !active, autoComplete: 'off', spellCheck: false }),
        button(expanded ? '↙' : '↗', expanded ? t('收起多行输入') : t('展开多行输入'), toggle, { disabled: !active || multiline, 'aria-pressed': expanded }),
        h('button', { type: 'submit', className: 'sd-btn', title: destination, disabled: !active || sending || !draft.text.trim() }, t('发送'))),
      h('div', { className: 'xd-compose-meta' },
        h('span', { className: 'xd-command-target', id: targetId, title: destination }, destination),
        hostId && button(t('敏感'), t('敏感命令：本次不记入历史'), () => store.edit({ sensitive: !draft.sensitive }), { 'aria-pressed': draft.sensitive }),
        historyEnabled && hostId && button(t('历史'), t('命令历史 (↑ / Alt+H / ⌘⇧H)'), history ? () => setHistory(null) : openHistory,
          { 'data-history-trigger': true, 'aria-expanded': !!history }),
        split && button('◫', t('拆分当前分屏'), () => setMenu(!menu), { 'aria-expanded': menu })),
      menu && split && h('div', { className: 'xd-compose-menu' }, ...['row', 'col'].map(dir => {
        const label = dir === 'row' ? t('向右拆分分屏') : t('向下拆分分屏');
        return button(label, label, () => { setMenu(false); split(dir); }, { key: dir });
      }))),
    history && active && historyEnabled && h(CommandHistory, { h, R, api, hostId, sessionId, ...history,
      sensitive: draft.sensitive, onPick: insert, onClose: (restore = true) => { setHistory(null); if (restore) focus(); } }));
}
