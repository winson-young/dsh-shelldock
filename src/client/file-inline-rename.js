import { t } from './i18n.js';
import { remoteEntryNameError, renameSelectionRange } from './file-browser-model.js';
import { canAct } from './directory-view.js';

// Defer the second isolated click so a following native double-click can win.
export function createRenameGesture({ schedule = setTimeout, cancel = clearTimeout, delay = 450, now = Date.now } = {}) {
  let last = null, timer = null;
  const reset = () => { if (timer !== null) cancel(timer); timer = null; last = null; };
  return { reset, click(key, event, selected, rename) {
    const previous = last, at = now(); reset();
    if (event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.detail !== 1) return;
    last = { key, at };
    if (selected && previous?.key === key && at - previous.at >= 500) {
      timer = schedule(() => { timer = null; last = null; rename(); }, delay);
    }
  } };
}

export function inlineRenameError(name, request, snapshot) {
  const invalid = remoteEntryNameError(name);
  if (invalid) return invalid;
  if (snapshot.data?.path === request.dir && snapshot.data.entries.some(entry => entry.name === name && name !== request.oldName)) {
    return t("同一目录已存在「{0}」；未覆盖任何内容。", name);
  }
  return '';
}

export function InlineRename({ h, R, request, api, sessionId, controller, onClose, onDone }) {
  const [value, setValue] = R.useState(request.oldName);
  const [error, setError] = R.useState('');
  const [busy, setBusy] = R.useState(false);
  const input = R.useRef(null), mounted = R.useRef(false), saving = R.useRef(false), closed = R.useRef(false), composing = R.useRef(false);
  R.useEffect(() => {
    mounted.current = true;
    input.current?.focus();
    const range = renameSelectionRange(request.oldName, request.type);
    input.current?.setSelectionRange(range.start, range.end);
    return () => { mounted.current = false; };
  }, []);
  const close = () => { if (saving.current || closed.current) return; closed.current = true; onClose(); };
  const submit = async () => {
    if (saving.current || closed.current || composing.current) return;
    const snapshot = controller.getSnapshot();
    if (!canAct(request.origin, snapshot)) { close(); return; }
    const invalid = inlineRenameError(value, request, snapshot);
    if (invalid) { setError(invalid); input.current?.focus(); return; }
    if (value === request.oldName) { close(); return; }
    saving.current = true; setBusy(true); setError('');
    try {
      await api('/files/rename', { method: 'POST', body: { sessionId, dir: request.dir, oldName: request.oldName, newName: value } });
    } catch (err) {
      saving.current = false;
      if (mounted.current) { setBusy(false); setError(err.message || String(err)); input.current?.focus(); }
      return;
    }
    closed.current = true;
    try { await controller.afterRename({ dir: request.dir, oldName: request.oldName, newName: value }); } catch { /* committed names must not be submitted again */ }
    onDone(t("已重命名「{0}」为「{1}」。", request.oldName, value));
  };
  const stop = event => event.stopPropagation();
  return h('span', { className: 'xd-inline-rename', 'data-inline-rename': request.oldName, onClick: stop, onDoubleClick: stop, onContextMenu: stop, onPointerDown: stop, onDragStart: event => { event.preventDefault(); event.stopPropagation(); } },
    h('input', { ref: input, className: 'sd-input xd-inline-rename-input', value, 'aria-label': t('重命名项目'), 'aria-invalid': Boolean(error), 'aria-describedby': error ? 'xd-inline-rename-error-' + request.key : undefined, title: t('Enter 保存，Esc 取消；点击其他位置保存。'), disabled: busy, autoComplete: 'off', spellCheck: false,
      onChange: event => { setValue(event.target.value); setError(''); },
      onCompositionStart: () => { composing.current = true; }, onCompositionEnd: () => { composing.current = false; },
      onKeyDown: event => {
        event.stopPropagation();
        if (event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || composing.current) return;
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Enter') { event.preventDefault(); void submit(); }
      }, onBlur: () => { void submit(); } }),
    error ? h('span', { className: 'xd-inline-rename-error', id: 'xd-inline-rename-error-' + request.key, role: 'alert' }, error) : null);
}
