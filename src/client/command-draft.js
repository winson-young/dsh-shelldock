import { t } from './i18n.js';

const stores = new WeakMap();
const layoutKey = 'shelldock.commandDraft.layout.v1';
const revisionKey = 'shelldock.commandDraft.revision.v1';
const defaults = { revision: 0, text: '', appendReturn: true, removeSent: false };
const lf = text => text.replace(/\r\n?/g, '\n');
const same = (a, b) => a.text === b.text && a.appendReturn === b.appendReturn && a.removeSent === b.removeSent;

export function draftLines(text, start = 0, end = start) {
  start = Math.max(0, Math.min(text.length, start));
  end = Math.max(start, Math.min(text.length, end));
  const selected = end > start;
  const from = selected && start > 0 ? text.lastIndexOf('\n', start - 1) + 1 : 0;
  const next = selected ? text.indexOf('\n', end - (text[end - 1] === '\n' ? 1 : 0)) : -1;
  const to = selected && next !== -1 ? next + 1 : text.length;
  let trimmedEnd = to;
  // Walk the suffix once: a terminal regex can rescan every newline on a long draft.
  for (let index = to - 1; index >= from; index--) {
    const char = text[index];
    if (char === '\n') trimmedEnd = index;
    else if (char !== ' ' && char !== '\t') break;
  }
  const command = text.slice(from, trimmedEnd);
  return { start: from, end: to, command: command.trim() ? command : '', selected };
}

function snapshot(value) {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 || typeof value.text !== 'string' ||
      value.text.includes('\r') || typeof value.appendReturn !== 'boolean' || typeof value.removeSent !== 'boolean') {
    throw Error('草稿读取失败；未覆盖本机已保存内容。');
  }
  return { revision: value.revision, text: value.text, appendReturn: value.appendReturn, removeSent: value.removeSent };
}

// Shared state outlives panels. Only layout and revision notifications enter localStorage.
export function createCommandDraftStore(api, { win = globalThis.window, delay = 1000 } = {}) {
  let value = { ...defaults, loaded: false, loading: false, dirty: false, saving: false, error: '', remote: null };
  let committed = null, loading = null, writing = null, timer = null, blocked = false, attached = 0, poll = null;
  const listeners = new Set(), consumed = new Set(), undo = [], redo = [];
  const publish = patch => { value = { ...value, ...patch }; for (const fn of listeners) fn(); };
  const clearTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
  const schedule = () => { clearTimer(); if (!blocked) { timer = setTimeout(() => { timer = null; void store.flush(); }, delay); timer.unref?.(); } };
  const fail = (error, fallback) => publish({ error: error?.message || fallback });
  const remember = text => {
    undo.push(text); redo.length = 0;
    let size = undo.reduce((sum, item) => sum + item.length, 0);
    while (undo.length > 40 || (size > 8 * 1024 * 1024 && undo.length > 1)) size -= undo.shift().length;
  };
  const change = patch => {
    if (Object.hasOwn(patch, 'text')) patch = { ...patch, text: lf(patch.text) };
    publish({ ...patch, dirty: !committed || !same({ ...value, ...patch }, committed) });
    if (value.dirty) schedule();
  };
  const store = {
    read: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async load() {
      if (loading) return loading;
      if (writing) await writing;
      if (loading) return loading;
      publish({ loading: true });
      loading = (async () => {
        try {
          const response = await api('/commands/draft');
          if (response?.ok === false) throw Error(response.error?.message || '草稿读取失败；未覆盖本机已保存内容。');
          const remote = snapshot(response?.draft);
          if (value.dirty) {
            if (same(remote, value)) {
              committed = remote; blocked = false;
              publish({ revision: remote.revision, dirty: false, remote: null, error: '' });
            } else if (!committed || remote.revision !== committed.revision) {
              blocked = true;
              publish({ remote, error: '草稿已在另一窗口更新；未保存内容仍保留，请合并后重试。' });
            }
          } else {
            committed = remote; blocked = false;
            publish({ ...remote, loaded: true, remote: null, error: '' });
          }
          return true;
        } catch (error) {
          blocked = true;
          fail(error, '草稿读取失败；未覆盖本机已保存内容。'); return false;
        } finally { loading = null; publish({ loading: false }); }
      })();
      return loading;
    },
    edit(patch, recordUndo = true) {
      if (!value.loaded) return false;
      if (Object.hasOwn(patch, 'text') && patch.text !== value.text && recordUndo) remember(value.text);
      change(patch); return true;
    },
    append(request) {
      if (!request || typeof request.text !== 'string' || !value.loaded || consumed.has(request.nonce)) return false;
      consumed.add(request.nonce);
      if (consumed.size > 256) consumed.delete(consumed.values().next().value);
      const text = lf(request.text);
      store.edit({ text: value.text + (value.text && text && !value.text.endsWith('\n') ? '\n' : '') + text });
      return true;
    },
    undo() {
      if (!undo.length || !value.loaded) return false;
      redo.push(value.text); change({ text: undo.pop() }); return true;
    },
    redo() {
      if (!redo.length || !value.loaded) return false;
      undo.push(value.text); change({ text: redo.pop() }); return true;
    },
    async flush({ keepalive = false, retry = false } = {}) {
      clearTimer();
      if (loading) await loading;
      if (writing) { await writing; return value.dirty && !blocked ? store.flush({ keepalive }) : !value.dirty; }
      if (!value.loaded || !committed || !value.dirty || value.remote || (blocked && !retry)) return !value.dirty && value.loaded;
      blocked = false;
      const sent = { baseRevision: committed.revision, text: value.text, appendReturn: value.appendReturn, removeSent: value.removeSent };
      publish({ saving: true, error: '' });
      writing = (async () => {
        try {
          const response = await api('/commands/draft', { method: 'POST', body: sent, ...(keepalive ? { keepalive: true } : {}) });
          if (response?.ok === false) throw Error(response.error?.message || '草稿暂存失败；内容仍留在当前窗口。');
          const saved = snapshot(response?.draft);
          if (saved.revision <= sent.baseRevision || !same(saved, sent)) throw Error('草稿提交结果无效；内容仍留在当前窗口。');
          committed = saved;
          publish({ revision: saved.revision, dirty: !same(value, sent), error: '', remote: null });
          try { win?.localStorage.setItem(revisionKey, String(saved.revision)); } catch { /* notification only */ }
          return true;
        } catch (error) {
          blocked = true;
          fail(error, '草稿暂存失败；内容仍留在当前窗口。'); return false;
        } finally { writing = null; publish({ saving: false }); if (value.dirty && !blocked) schedule(); }
      })();
      return writing;
    },
    async retry() {
      if (!value.loaded) return store.load();
      if (!await store.load() || value.remote) return false;
      blocked = false; return store.flush({ retry: true });
    },
    merge() {
      if (!value.remote) return false;
      const remote = value.remote, local = value.text;
      remember(local); committed = remote; blocked = false;
      publish({ revision: remote.revision, remote: null, error: '' });
      change({ text: remote.text + (remote.text && local && !remote.text.endsWith('\n') ? '\n' : '') + local });
      return true;
    },
    attach() {
      attached++;
      if (attached === 1) {
        void store.load();
        win?.addEventListener('pagehide', hide); win?.addEventListener('focus', refresh); win?.addEventListener('storage', storage);
        poll = setInterval(() => { if (win?.document?.visibilityState !== 'hidden' && !value.dirty && !value.saving) void store.load(); }, 3000);
        poll.unref?.();
      }
      return () => {
        if (--attached > 0) return;
        clearInterval(poll); poll = null;
        win?.removeEventListener('pagehide', hide); win?.removeEventListener('focus', refresh); win?.removeEventListener('storage', storage);
        void store.flush();
      };
    },
    dispose() { clearTimer(); clearInterval(poll); },
  };
  const hide = () => { void store.flush({ keepalive: true }); };
  const refresh = () => { void store.load(); };
  const storage = event => { if (event.key === revisionKey) refresh(); };
  return store;
}

export function commandDraftStore(api) {
  if (!stores.has(api)) stores.set(api, createCommandDraftStore(api));
  return stores.get(api);
}

export function draftLayout(width, saved = {}) {
  return { open: saved.open === true, narrow: width < 670,
    width: Math.max(280, Math.min(Math.max(280, width - 228), Number.isFinite(saved.width) ? saved.width : 460)),
    ratio: Math.max(0.2, Math.min(0.8, Number.isFinite(saved.ratio) ? saved.ratio : 0.4)) };
}
function readLayout() {
  try { return JSON.parse(globalThis.window?.localStorage.getItem(layoutKey) || '{}') || {}; } catch { return {}; }
}

export function CommandDraftLayout({ h, R, api, renderLibrary, onSaveCommand, onSend, canSend, targetLabel, request, onConsumed, onEscape, busy }) {
  const store = commandDraftStore(api);
  const draft = R.useSyncExternalStore(store.subscribe, store.read, store.read);
  const [saved, setSaved] = R.useState(readLayout);
  const [size, setSize] = R.useState({ width: 800, height: 500 });
  const [selection, setSelection] = R.useState({ start: 0, end: 0 });
  const [viewport, setViewport] = R.useState({ top: 0, height: 300 });
  const [sending, setSending] = R.useState(false);
  const [error, setError] = R.useState('');
  const root = R.useRef(null), input = R.useRef(null), drag = R.useRef(null), pendingCaret = R.useRef(null), lock = R.useRef(false);
  const layout = draftLayout(size.width, saved);
  const persist = patch => {
    setSaved(previous => {
      const next = { ...previous, ...patch };
      try { globalThis.window?.localStorage.setItem(layoutKey, JSON.stringify(next)); } catch { /* layout only */ }
      return next;
    });
  };
  R.useEffect(() => store.attach(), [store]);
  R.useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const update = () => { const box = node.getBoundingClientRect(); setSize({ width: box.width, height: box.height }); };
    update();
    const Observer = node.ownerDocument.defaultView.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(update); observer.observe(node); return () => observer.disconnect();
  }, []);
  R.useLayoutEffect(() => {
    if (!request) return;
    persist({ open: true });
    if (!draft.loaded) return;
    if (store.append(request)) pendingCaret.current = store.read().text.length;
    onConsumed?.();
  }, [request?.nonce, draft.loaded, store]);
  R.useLayoutEffect(() => {
    if (pendingCaret.current === null || !layout.open || !input.current) return;
    const caret = pendingCaret.current; pendingCaret.current = null;
    input.current.focus({ preventScroll: true }); input.current.setSelectionRange(caret, caret);
    setSelection({ start: caret, end: caret });
  }, [draft.text, layout.open]);
  const range = draftLines(draft.text, selection.start, selection.end);
  const tooLong = range.command.length > 16384;
  const rememberSelection = event => setSelection({ start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd });
  const focus = () => input.current?.focus({ preventScroll: true });
  const submit = async () => {
    if (lock.current || busy || !canSend || !draft.loaded) return;
    const original = store.read();
    const selected = draftLines(original.text, input.current?.selectionStart ?? selection.start, input.current?.selectionEnd ?? selection.end);
    if (!selected.command) return;
    if (selected.command.length > 16384) { setError('单次最多发送 16384 个字符，请缩小选区；内容未截断。'); return; }
    let sent = false;
    lock.current = true; setSending(true); setError('');
    try {
      const ok = await onSend({ command: selected.command, appendReturn: original.appendReturn });
      sent = ok === true;
      if (ok === true && original.removeSent && store.read().text === original.text) {
        store.edit({ text: original.text.slice(0, selected.start) + original.text.slice(selected.end) });
        setSelection({ start:selected.start, end:selected.start });
        input.current?.setSelectionRange(selected.start, selected.start);
      }
    } catch { setError('发送失败；草稿内容已保留。'); }
    finally { lock.current = false; setSending(false); if (!sent) focus(); }
  };
  const keyDown = event => {
    if (event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onEscape?.(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (!event.repeat) void submit(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault(); event.stopPropagation(); event.shiftKey ? store.redo() : store.undo(); return;
    }
    if (event.key === 'Tab' && event.target === input.current && draft.loaded) {
      event.preventDefault();
      const { selectionStart: start, selectionEnd: end } = input.current;
      store.edit({ text: draft.text.slice(0, start) + '\t' + draft.text.slice(end) }); pendingCaret.current = start + 1;
    }
  };
  const resize = event => {
    if (!drag.current) return;
    const delta = layout.narrow ? event.clientY - drag.current.y : event.clientX - drag.current.x;
    persist(layout.narrow ? { ratio: draftLayout(size.width, { ratio: drag.current.ratio - delta / Math.max(1, size.height) }).ratio }
      : { width: draftLayout(size.width, { width: drag.current.width - delta }).width });
  };
  const startLine = Math.max(0, Math.floor(viewport.top / 20) - 2);
  const lineCount = R.useMemo(() => draft.text.split('\n').length, [draft.text]);
  const visibleLines = Math.max(1, Math.min(lineCount - startLine, Math.ceil(viewport.height / 20) + 5));
  const action = (label, onClick, attrs = {}) => h('button', { type: 'button', className: 'sd-btn', onClick, ...attrs }, t(label));
  const editorButton = action('命令编辑器', () => persist({ open: !layout.open }), { 'aria-pressed': layout.open, 'data-command-editor-toggle': true });
  const checkbox = (key, label) => h('label', null, h('input', { type: 'checkbox', checked: draft[key], disabled: !draft.loaded,
    onChange: event => store.edit({ [key]: event.target.checked }) }), t(label));
  return h('div', { className: 'xd-draft-layout' + (layout.narrow ? ' is-narrow' : ''), ref: root,
    style: { '--xd-draft-width': layout.width + 'px', '--xd-draft-ratio': (layout.ratio * 100) + '%' } },
    h('div', { className: 'xd-draft-library' }, renderLibrary(editorButton)),
    layout.open && h('div', { role: 'separator', tabIndex: 0, className: 'xd-draft-separator', 'aria-label': t('调整命令编辑器大小'),
      'aria-orientation': layout.narrow ? 'horizontal' : 'vertical', 'aria-valuemin': layout.narrow ? 20 : 280,
      'aria-valuemax': layout.narrow ? 80 : Math.max(280, size.width - 228), 'aria-valuenow': layout.narrow ? Math.round(layout.ratio * 100) : layout.width,
      onDoubleClick: () => persist(layout.narrow ? { ratio: 0.4 } : { width: 460 }),
      onPointerDown: event => { if (event.button !== 0) return; event.preventDefault(); drag.current = { x: event.clientX, y: event.clientY, width: layout.width, ratio: layout.ratio }; event.currentTarget.setPointerCapture?.(event.pointerId); },
      onPointerMove: resize, onPointerUp: () => { drag.current = null; }, onPointerCancel: () => { drag.current = null; },
      onKeyDown: event => {
        const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? -1 : 0;
        if (event.key === 'Home') { event.preventDefault(); persist(layout.narrow ? { ratio: 0.4 } : { width: 460 }); }
        if (delta) { event.preventDefault(); persist(layout.narrow ? { ratio: draftLayout(size.width, { ratio: layout.ratio + delta * 0.05 }).ratio } : { width: draftLayout(size.width, { width: layout.width + delta * 20 }).width }); }
      } }),
    layout.open && h('section', { className: 'xd-draft-editor', 'aria-label': t('命令编辑器'), onKeyDown: keyDown },
      h('header', { className: 'xd-draft-toolbar' }, h('strong', null, t('命令编辑器')),
        action('存为命令', () => onSaveCommand({ command: range.command, appendReturn: draft.appendReturn }), { disabled: !draft.loaded || !range.command || tooLong || busy }),
        action('清空', () => { store.edit({ text: '' }); pendingCaret.current = 0; focus(); }, { disabled: !draft.loaded || !draft.text })),
      h('div', { className: 'xd-draft-textarea-wrap' },
        h('div', { className: 'xd-draft-gutter', 'aria-hidden': true }, h('div', { style: { transform: 'translateY(' + (startLine * 20 - viewport.top) + 'px)' } },
          ...Array.from({ length: visibleLines }, (_, i) => h('div', { key: startLine + i }, startLine + i + 1)))),
        h('textarea', { ref: input, className: 'xd-draft-input', value: draft.text, readOnly: !draft.loaded, spellCheck: false, wrap: 'off',
          'aria-label': t('共享命令草稿'), placeholder: t('Enter 换行，Tab 缩进，Ctrl / ⌘ + Enter 发送'),
          onChange: event => { store.edit({ text: event.target.value }); rememberSelection(event); }, onSelect: rememberSelection,
          onScroll: event => setViewport({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight }) })),
      h('div', { className: 'xd-draft-options' }, checkbox('appendReturn', '每行回车'), checkbox('removeSent', '发送后删除已发送行')),
      h('div', { className: 'xd-draft-send' }, h('span', { title: targetLabel }, t('发送到：{0}', targetLabel || t('无可用目标'))),
        action(range.selected ? '发送选中' : '发送', submit, { disabled: !draft.loaded || !range.command || !canSend || sending || busy || tooLong, 'data-draft-send': true })),
      tooLong && h('p', { className: 'xd-draft-notice', role: 'status' }, t('单次最多发送 16384 个字符，请缩小选区；内容未截断。')),
      h('div', { className: 'xd-draft-status', role: 'status', 'aria-live': 'polite' },
        t(draft.loading && !draft.loaded ? '正在读取草稿…' : draft.saving ? '正在暂存…' : draft.dirty ? '草稿尚未保存' : draft.loaded ? '草稿已在本机暂存' : '草稿尚未载入')),
      h('p', { className: 'xd-draft-notice' }, t('本机自动暂存，不同步。请勿输入密码、令牌或私钥。')),
      (draft.error || error) && h('div', { className: 'xd-draft-error', role: 'alert' }, h('span', null, t(draft.error || error)),
        draft.error && action('重新读取并重试', () => { void store.retry(); }),
        draft.remote && action('将未保存内容追加到已保存草稿', () => store.merge()))));
}
