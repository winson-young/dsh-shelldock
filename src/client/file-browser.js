/** SFTP file browser helpers and UI for Stage 04.1 (FILE-01) and Stage 04.2 (FILE-02). Paths, sorting, filtering and browsing state are session-scoped; the address bar preference is global. */

import { getLanguage, hostMessage, t } from './i18n.js';
import { FileView } from './file-view.js';
import { InlineRename, createRenameGesture } from './file-inline-rename.js';
import { transferQueue } from './transfer-queue.js';
import { captureUploadTarget } from './upload-target.js';
import { Places } from './file-places.js';
import { pathActions, pathDraft } from './file-link.js';
import { beginPathDrag, acceptsPathDrag, takeMoveDrop } from './terminal-path.js';
import { FileScan } from './file-scan.js';
import { FileOperations } from './file-operations.js';
import { ConflictDialog, useProductionCheck } from './transfer-dialog.js';
import { fileIconKind } from './file-icons.js';
import { collectSelectedFiles, collectDirectoryHandle, collectDataTransfer, collectClipboardItems } from './upload-source.js';
import { FILE_HEIGHT, TREE_HEIGHT, useRowWindow, useDirectoryDisplay, useDirectoryIntent, currentListing, canAct } from './directory-view.js';

export * from './file-browser-model.js';
import {
  isDirectoryLike, resolveRemotePath, remoteParent, joinRemotePath, breadcrumbSegments, compactBreadcrumbs,
  fileBrowserErrorMessage, remoteEntryNameError, renameSelectionRange, editorSyncState,
  editorCleanupPending, editorStatusIcon, showEditorInFiles, editorVisitBaseline,
  editorTimeHighlights, matchesBaseline, externalEditorStateLabel, externalEditorMessage,
  externalEditorOpenBlockReason, canDownloadSelection, externalEditorLinkSelection, externalEditorConflictActions,
  externalEditorActionNotice, externalEditorActionKind, externalEditorSessionActions, externalEditorOpenFailure,
  documentFileLocale, fileTypeLabel, remoteSize, getFileBrowserController,
} from './file-browser-model.js';

function errorText(error) { return (error && error.message) || String(error); }

export function productionFileNotice({ h, environmentKey, environment, sessionName, target, id }) {
  if (environmentKey !== 'prod') return null;
  return h('p', { id, className: 'xd-production-notice', 'data-environment': 'prod', title: t("环境：{0}", environment || t("生产环境")) },
    h('strong', null, t("生产环境")),
    sessionName ? ' · ' + t("连接：{0}", sessionName) : null,
    h('span', null, t("远端目标：{0}", target)));
}

// Keep local UI messages rerenderable without remounting dialogs or losing drafts.
function useLocalizedValue(R) {
  const [format, setFormat] = R.useState(null);
  const locale = getLanguage();
  const value = R.useMemo(() => format ? format() : null, [format, locale]);
  return [value, next => setFormat(() => next)];
}
function fmtBytes(n) { const value = Number(n); if (!Number.isFinite(value) || value < 0) return '—'; if (value < 1024) return value + ' B'; const units = ['KB', 'MB', 'GB', 'TB']; let v = value / 1024, i = 0; while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; } return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[i]; }
const FILE_GLYPHS = {
  back: 'M15 6l-6 6 6 6',
  forward: 'M9 6l6 6-6 6',
  up: 'M5 12l7-7 7 7M12 5v14',
  home: 'M3 10 12 3l9 7M5 9v11h5v-6h4v6h5V9',
  tree: 'M3 4h18v16H3zM9 4v16',
  refresh: 'M20 5v6h-6M20 11a8 8 0 1 0-1 5',
  search: 'M16 16l5 5M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0',
  upload: 'M5 15v5h14v-5M12 15V4M6 10l6-6 6 6',
  folder: 'M3 6V4h7l2 3h9v13H3zM12 17V10m-3 3 3-3 3 3',
  create: 'M4 12h16M12 4v16',
  view: 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
  edit: 'M4 16l-1 5 5-1 13-13-4-4zM14 6l4 4',
  close: 'M6 6l12 12M18 6L6 18',
  download: 'M3 15v5h18v-5M12 3v12m-6-6 6 6 6-6',
  save: 'M3 6V4h7l2 3h9v13H3zM12 10v7m-3-3 3 3 3-3',
  more: 'M4 12h.5m7.2 0h.6m7.2 0h.5',
  crumbs: 'M3 7l5 5-5 5m8-10 5 5-5 5M21 7v10',
  path: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
};
function fileGlyph(h, name) {
  return h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: name === 'more' ? 3 : 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: FILE_GLYPHS[name] }));
}

function AddressBar({ h, R, controller, snapshot, breadcrumb, moveTarget }) {
  const [editing, setEditing] = R.useState(false); const [editValue, setEditValue] = R.useState(snapshot.path || '/'); const [menuOpen, setMenuOpen] = R.useState(false); const [width, setWidth] = R.useState(800);
  const barRef = R.useRef(null); const editRef = R.useRef(null);
  R.useEffect(() => { if (!editing) setEditValue(snapshot.path || '/'); }, [snapshot.path, editing]);
  R.useEffect(() => { if (!breadcrumb) { setMenuOpen(false); setEditing(false); return undefined; } const element = barRef.current; if (!element) return undefined; const measure = () => setWidth(Math.max(0, element.getBoundingClientRect().width)); measure(); let observer = null; if (typeof ResizeObserver === 'function') { observer = new ResizeObserver(measure); observer.observe(element); } window.addEventListener('resize', measure); return () => { observer?.disconnect(); window.removeEventListener('resize', measure); }; }, [breadcrumb, editing]);
  R.useEffect(() => { if (!menuOpen) return undefined; const close = event => { if (barRef.current && !barRef.current.contains(event.target)) setMenuOpen(false); }; const key = event => { if (event.key === 'Escape') { setMenuOpen(false); const button = barRef.current?.querySelector('.sd-crumb-overflow'); button?.focus(); } }; document.addEventListener('pointerdown', close); document.addEventListener('keydown', key); return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); }; }, [menuOpen]);
  function beginEdit() { setMenuOpen(false); setEditValue(snapshot.path || snapshot.inputPath || '/'); setEditing(true); setTimeout(() => { editRef.current?.focus(); editRef.current?.select?.(); }, 0); }
  function submit(value) { controller.navigate(value); }
  if (editing) return h('form', { className: 'xd-pathform sd-path-edit', onSubmit: event => { event.preventDefault(); setEditing(false); submit(editValue); } },
    h('input', { ref: editRef, className: 'sd-input xd-path-input', 'aria-label': t("远端目录路径"), value: editValue, spellCheck: false, onChange: event => setEditValue(event.target.value), onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); setEditing(false); setEditValue(snapshot.path || '/'); } }, onBlur: event => { if (!event.currentTarget.parentElement.contains(event.relatedTarget)) { setEditing(false); setEditValue(snapshot.path || '/'); } } }),
    h('button', { type: 'submit', className: 'sd-btn ghost xd-icon-action', 'aria-label': t("转到"), title: t("转到") }, fileGlyph(h, 'forward')));
  if (!breadcrumb) return h('form', { className: 'xd-pathform', onSubmit: event => { event.preventDefault(); submit(snapshot.inputPath); } },
    h('input', { className: 'sd-input xd-path-input', 'aria-label': t("远端目录路径"), value: snapshot.inputPath, placeholder: t("远端目录，例如 /home/user；可输入相对路径 ../x"), spellCheck: false, onChange: event => controller.setInput(event.target.value) }),
    h('button', { type: 'submit', className: 'sd-btn ghost xd-icon-action', 'aria-label': t("转到"), title: t("转到"), disabled: snapshot.status === 'loading' }, fileGlyph(h, 'forward')));
  const segments = breadcrumbSegments(snapshot.path || snapshot.inputPath || '/'); const compact = compactBreadcrumbs(segments, Math.max(0, width - 42));
  const go = path => { setMenuOpen(false); controller.navigate(path); };
  const crumbs = compact.visible.slice();
  if (compact.overflow.length) crumbs.splice(crumbs[0]?.path === '/' ? 1 : 0, 0, null);
  return h('div', { ref: barRef, className: 'sd-address sd-address-breadcrumb', onDoubleClick: event => { if (!event.target.closest('button')) beginEdit(); } },
    h('nav', { className: 'sd-breadcrumb-list', 'aria-label': t("远端目录路径（面包屑）") },
      crumbs.map((segment, index) => h(R.Fragment, { key: segment?.path || 'overflow' },
        index > 0 ? h('span', { className: 'sd-crumb-sep', 'aria-hidden': true }, fileGlyph(h, 'forward')) : null,
        segment ? h('button', { type: 'button', className: 'sd-crumb' + (segment.path === snapshot.path ? ' current' : ''), title: segment.path, ...moveTarget(segment.path),
          'aria-current': segment.path === snapshot.path ? 'page' : undefined, onClick: () => go(segment.path) }, segment.label)
        : h('button', { type: 'button', className: 'sd-crumb-overflow', 'aria-label': t("显示已折叠的上级目录"), 'aria-haspopup': 'menu',
          'aria-expanded': menuOpen, onClick: () => setMenuOpen(open => !open) }, '…'))),
      menuOpen && compact.overflow.length > 0 ? h('div', { className: 'sd-crumb-menu', role: 'menu', 'aria-label': t("已折叠的上级目录") },
        compact.overflow.map(segment => h('button', { key: segment.path, type: 'button', role: 'menuitem', title: segment.path, ...moveTarget(segment.path), onClick: () => go(segment.path) }, segment.label))) : null),
    h('button', { type: 'button', className: 'sd-address-edit', 'aria-label': t("编辑远端路径"), title: t("编辑远端路径"), onClick: beginEdit }, fileGlyph(h, 'edit')));
}

function DirectoryTree({ h, R, controller, snapshot, showProgress, intent, onTreeContextMenu, startPathDrag, dragTarget, onTreeDragOver, onTreeDragLeave, onTreeDrop, rename, renameEditor }) {
  const ref = R.useRef(null);
  const rows = useRowWindow(R, ref, snapshot.treeItems.length, TREE_HEIGHT);
  const current = R.useMemo(() => snapshot.treeItems.findIndex(item => item.current), [snapshot.treeItems]);
  R.useLayoutEffect(() => { if (rows.virtual) rows.reveal(current); }, [current, snapshot.path]);
  return h('aside', { className: 'xd-dir-pane', 'aria-label': t("远端目录树") }, h('div', { className: 'xd-dir-head' }, h('strong', null, t("目录")), h('span', { className: 'xd-dim' }, ' / ')),
    h('ul', { ref, onScroll: rows.onScroll, className: 'xd-tree', role: 'tree', 'aria-label': t("远端目录树") }, rows.render(index => {
      const item = snapshot.treeItems[index];
      return h('li', { key: item.path,
        draggable: rename?.source !== 'tree' || joinRemotePath(rename.dir, rename.oldName) !== item.path, onDragStart: event => startPathDrag(event, [item.path]),
        onMouseEnter: event => intent.schedule(event, item.path), onMouseLeave: intent.cancel,
        onFocus: event => intent.schedule(event, item.path), onBlur: intent.cancel,
        role: 'treeitem', tabIndex: -1, 'aria-level': item.depth + 1, 'aria-expanded': item.expanded, 'aria-selected': item.current, className: 'xd-tree-row' + (item.current ? ' current' : '') + (dragTarget === item.path ? ' xd-drop-target' : ''), 'data-tree-path': item.path, 'data-drop-target': dragTarget === item.path ? 'true' : undefined, style: { paddingLeft: (5 + item.depth * 13) + 'px' }, onContextMenu: event => onTreeContextMenu && onTreeContextMenu(event, item), onDragOver: event => onTreeDragOver && onTreeDragOver(event, item), onDragLeave: event => onTreeDragLeave && onTreeDragLeave(event, item), onDrop: event => onTreeDrop && onTreeDrop(event, item) },
      h('button', { type: 'button', className: 'xd-tree-toggle', 'aria-label': item.expanded ? t("折叠目录 {0}", item.path) : t("展开目录 {0}", item.path), disabled: !item.canExpand && !item.loading, title: item.loading ? t("正在读取…") : item.expanded ? t("折叠") : t("展开"), onClick: () => controller.toggleTree(item.path) }, item.loading ? '…' : item.canExpand ? (item.expanded ? '▾' : '▸') : '·'),
      rename?.source === 'tree' && joinRemotePath(rename.dir, rename.oldName) === item.path ? renameEditor : h('button', { type: 'button', className: 'xd-tree-name', title: item.path, 'aria-current': item.current ? 'location' : undefined, onClick: () => controller.navigate(item.path) }, item.label));
    }, (start, height) => h('li', { key: 'gap:' + start, 'aria-hidden': true, role: 'presentation', style: { height } }))),
    snapshot.status === 'ready' || (!showProgress && !snapshot.error) ? null : h('div', { className: 'xd-tree-status xd-dim', role: 'status' }, snapshot.status === 'loading' ? t("正在同步目录树…") : t("目录树仅显示已验证的目录。")));
}

function formatFileMtime(value) {
  if (value === null || value === undefined || value === '') return '—'; const date = value instanceof Date ? value : new Date(value); if (!Number.isFinite(date.getTime())) return '—';
  const pad = number => String(number).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

const fileSortHeaders = () => [['name', t("名称")], ['size', t("大小")], ['type', t("类型")], ['mtime', t("修改时间")], ['permissions', t("权限")]];
const DELETE_TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const TRANSFER_TERMINAL = new Set(['done', 'failed', 'cancelled']);

function FileContextMenu({ h, R, menu, onClose, onAction }) {
  const ref = R.useRef(null); const closeRef = R.useRef(onClose); closeRef.current = onClose;
  R.useEffect(() => {
    const el = ref.current; const box = el?.getBoundingClientRect();
    // 文件页位于带合成变换的面板中，position:fixed 会相对该面板而不是视口定位。按实测矩形纠正到视口坐标，避免键盘菜单在右下角出现。
    if (el && box) {
      const wantedLeft = Math.max(4, Math.min(menu.x, window.innerWidth - 212)); const wantedTop = Math.max(4, Math.min(menu.y, window.innerHeight - menu.items.length * 34 - 20));
      el.style.left = (parseFloat(el.style.left || '0') + wantedLeft - box.left) + 'px';
      el.style.top = (parseFloat(el.style.top || '0') + wantedTop - box.top) + 'px';
    }
    const first = ref.current?.querySelector('[role="menuitem"]'); try { first?.focus?.({ preventScroll: true }) } catch { first?.focus?.() }
    const onPointer = event => { if (ref.current && !ref.current.contains(event.target)) closeRef.current?.(false); };
    const onKey = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeRef.current?.(true); } };
    const onScroll = () => closeRef.current?.(false);
    document.addEventListener('pointerdown', onPointer, true); document.addEventListener('keydown', onKey, true);
    // 菜单使用 fixed 视口坐标；延迟的布局刷新或树容器滚动不应卸载正在点击的菜单项。
    window.addEventListener('resize', onScroll);
    return () => { document.removeEventListener('pointerdown', onPointer, true); document.removeEventListener('keydown', onKey, true); window.removeEventListener('resize', onScroll); };
  }, [menu.key]);
  if (!menu) return null;
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024; const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 768;
  const left = Math.max(4, Math.min(menu.x, viewportWidth - 212)); const top = Math.max(4, Math.min(menu.y, viewportHeight - menu.items.length * 34 - 20));
  const move = event => {
    if (!ref.current) return;
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      const active = document.activeElement; if (active && active.getAttribute && active.getAttribute('aria-disabled') === 'true') { event.preventDefault(); event.stopPropagation(); active.focus?.(); } return;
    }
    if (!keys.includes(event.key)) return;
    const items = Array.from(ref.current.querySelectorAll('[role="menuitem"]')); if (!items.length) return;
    event.preventDefault(); const index = items.indexOf(document.activeElement); let next = index;
    if (event.key === 'ArrowDown') next = (index + 1 + items.length) % items.length; else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length; else if (event.key === 'Home') next = 0; else next = items.length - 1;
    items[next]?.focus?.();
  };
  return h('div', { ref, className: 'xd-context-menu', role: 'menu', 'aria-label': menu.kind === 'tree' ? t("目录树操作") : menu.kind === 'upload' ? t("上传操作") : t("当前目录操作"), 'data-context-kind': menu.kind, style: { left: left + 'px', top: top + 'px' }, onContextMenu: event => event.preventDefault(), onKeyDown: move },
    menu.items.map(item => {
      const disabled = Boolean(item.disabled); const reason = item.reason || (disabled ? t("当前暂不可用") : ''); const unavailable = disabled ? t("{0}（不可用：{1}）", item.label, reason) : '';
      return h('button', { key: item.id, type: 'button', role: 'menuitem', className: 'xd-context-item' + (item.danger ? ' danger' : ''), 'data-menu-item': item.id, 'aria-disabled': disabled ? 'true' : undefined, tabIndex: -1, title: disabled ? unavailable : (item.title || undefined), 'aria-label': disabled ? unavailable : undefined, onClick: event => { if (item.disabled) { event.preventDefault(); event.stopPropagation(); event.currentTarget.focus?.(); return; } onAction(item.id); } }, item.label);
    }));
}

function EntryDialog({ h, R, dialog, entries, currentPath, api, sessionId, controller, onClose, onDone }) {
  const rename = dialog.mode === 'rename';
  const [value, setValue] = R.useState(rename ? dialog.oldName : ''); const [error, setError] = useLocalizedValue(R); const [busy, setBusy] = R.useState(false);
  const inputRef = R.useRef(null); const mounted = R.useRef(true);
  R.useEffect(() => () => { mounted.current = false; }, []);
  R.useEffect(() => {
    const timer = setTimeout(() => { const input = inputRef.current; if (!input) return; input.focus(); if (rename) { const range = renameSelectionRange(dialog.oldName, dialog.type); try { input.setSelectionRange(range.start, range.end); } catch { /* selection is best effort */ } } else input.select?.(); }, 0);
    return () => clearTimeout(timer);
  }, []);
  function requestClose() { if (!busy) onClose(); }
  function validate(name) {
    const invalid = remoteEntryNameError(name); if (invalid) return invalid; if (dialog.dir !== currentPath) return '';
    if (entries.some(entry => entry.name === name && !(rename && name === dialog.oldName))) return t("同一目录已存在「{0}」；未覆盖任何内容。", name);
    return '';
  }
  async function submit(event) {
    event.preventDefault(); if (busy) return;
    if (!canAct(dialog.origin, controller.getSnapshot())) { onClose(); return; }
    const name = value; const invalid = validate(name);
    if (invalid) { setError(() => validate(name)); inputRef.current?.focus(); return; }
    setError(null); setBusy(true);
    let result;
    try {
      if (rename) result = await api('/files/rename', { method: 'POST', body: { sessionId, dir: dialog.dir, oldName: dialog.oldName, newName: name } });
      else result = await api('/files/create', { method: 'POST', body: { sessionId, dir: dialog.dir, name, kind: dialog.mode === 'create-dir' ? 'directory' : 'file' } });
    } catch (err) { if (!mounted.current) return; setBusy(false); setError(() => errorText(err)); setTimeout(() => { if (mounted.current) inputRef.current?.focus(); }, 0); return; }
    if (!mounted.current) return;
    try { if (rename) await controller.afterRename({ dir: dialog.dir, oldName: dialog.oldName, newName: name }); else await controller.afterCreate({ dir: dialog.dir, name }); } catch { /* a refresh failure must not turn a committed mutation into an apparent failure */ }
    if (!mounted.current) return;
    const note = rename ? (result && result.unchanged ? t("名称未变：{0}。", name) : t("已重命名「{0}」为「{1}」。", dialog.oldName, name)) : dialog.mode === 'create-dir' ? t("已新建文件夹：{0}。", name) : t("已新建文件：{0}。", name);
    onDone(note);
  }
  const kindLabel = rename ? t("重命名项目") : dialog.mode === 'create-dir' ? t("新建文件夹") : t("新建文件");
  const title = rename ? (dialog.source === 'tree' ? t("重命名文件夹") : t("重命名项目")) : kindLabel; const actionLabel = rename ? t("保存") : dialog.mode === 'create-dir' ? t("创建文件夹") : t("创建文件");
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay', 'data-dialog-kind': dialog.mode, onMouseDown: event => { if (event.target === event.currentTarget) requestClose(); } },
    h('div', { className: 'sd-dialog small xd-file-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-entry-dialog-title', 'aria-describedby': 'xd-entry-dialog-desc', onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); requestClose(); } } },
      h('header', { className: 'sd-dialog-head' }, h('div', null, h('span', { id: 'xd-entry-dialog-title' }, title)), h('button', { type: 'button', className: 'sd-iconbtn', onClick: requestClose, disabled: busy, 'aria-label': t("关闭{0}对话框", kindLabel) }, '✕')),
      h('form', { className: 'xd-entry-form', onSubmit: submit },
        h('div', { className: 'sd-dialog-body xd-file-dialog-body' },
          h('p', { id: 'xd-entry-dialog-desc', className: 'xd-dialog-desc' }, rename ? t("在「{0}」中重命名「{1}」；仅改变名称，不覆盖其他项目。", dialog.dir, dialog.oldName) : dialog.mode === 'create-dir' ? t("在「{0}」中新建文件夹；不会覆盖已有项目。", dialog.dir) : t("在「{0}」中新建文件；不会覆盖已有项目。", dialog.dir)),
          h('label', { className: 'sd-field xd-dialog-field' }, t("名称"), h('input', { ref: inputRef, className: 'sd-input', 'aria-label': t("名称"), value, autoComplete: 'off', spellCheck: false, 'aria-invalid': Boolean(error), 'aria-describedby': error ? 'xd-entry-dialog-error' : 'xd-entry-dialog-hint', onChange: event => setValue(event.target.value), disabled: busy })),
          error ? h('div', { id: 'xd-entry-dialog-error', className: 'xd-error-inline xd-dialog-error', role: 'alert' }, error) : null,
          h('p', { id: 'xd-entry-dialog-hint', className: 'xd-dialog-hint' }, rename ? t("Esc 取消；名称不合法或与同目录现有项目重名时不会发送请求。") : t("Esc 取消；名称不能包含 / 或 \\，且不会覆盖同名项目。"))),
        h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost', onClick: requestClose, disabled: busy }, t("取消")), h('button', { type: 'submit', className: 'sd-btn primary xd-dialog-submit', disabled: busy || !canAct(dialog.origin, controller.getSnapshot()) }, busy ? t("处理中…") : actionLabel)))));
}

function deleteResultNotice(job, task) {
  const deleted = Number.isFinite(task.deletedCount) ? task.deletedCount : (task.deleted || []).length; const remaining = Array.from(task.remaining || []); const failed = Array.from(task.failed || []); const selected = job.rootPaths.length || job.names.length;
  const remainingNames = remaining.slice(0, 4).map(path => path.slice(path.lastIndexOf('/') + 1)).join(t("、")) + (remaining.length > 4 ? t(" 等") : '');
  if (task.status === 'cancelled') {
    return remaining.length === 0
      ? { kind: 'cancelled', status: 'cancelled', title: t("删除已结束（收到取消请求）"), text: t("已删除 {0} 项；取消请求到达时已没有未完成的选中项目。已删除内容不会回滚。", deleted) }
      : { kind: 'cancelled', status: 'cancelled', title: t("删除已取消"), text: t("已删除 {0} 项；{1} 个选中项目未完成/保留。已发出的删除请求已结束，未完成的项目不会删除；已删除内容不会回滚。", deleted, remaining.length) + (remainingNames ? t("未完成/保留：{0}。", remainingNames) : '') };
  }
  if (task.status === 'failed' || failed.length > 0 || remaining.length > 0) {
    const first = hostMessage(failed[0] && failed[0].message || '') || t("服务器未删除部分项目");
    return { kind: 'failed', status: 'failed', title: t("删除部分失败"), text: t("已删除 {0} 项；仍有 {1} 个选中项目未删除，记录到 {2} 个错误。首个错误：{3}", deleted, remaining.length, failed.length, first) + (remainingNames ? t("未删除/保留：{0}。", remainingNames) : '') };
  }
  return { kind: 'success', status: 'completed', title: t("删除完成"), text: t("已删除 {0} 项（{1} 个选中项目）。", deleted, selected), detail: job.includesDirectory ? t("所选文件夹已连同内容递归删除，未回滚。") : '' };
}

export function DeleteDialog({ h, R, job, api, sessionId, controller, environmentKey, environment, sessionName, pollMs = 70, onClose, onFinished }) {
  const [phase, setPhase] = R.useState('confirm'); const [task, setTask] = R.useState(null); const [cancelBusy, setCancelBusy] = R.useState(false); const [error, setError] = useLocalizedValue(R); const [cancelError, setCancelError] = useLocalizedValue(R);
  const check = useProductionCheck(R, h, environmentKey === 'prod' ? job : null);
  const mounted = R.useRef(true); const runRef = R.useRef(0);
  R.useEffect(() => () => { mounted.current = false; runRef.current += 1; }, []);
  const uncertainNotice = () => ({ kind: 'uncertain', status: 'uncertain', title: t("删除结果未知"), text: (error || t("无法确认删除任务的最终状态。")) + t(" 已请求重新读取当前目录；已发出的删除请求可能已经生效，不会自动回滚，请核对剩余项目。") });
  const dismiss = () => { if (phase === 'confirm') onClose(null); else if (phase === 'error') onClose(uncertainNotice); };
  async function follow(jobId, first) {
    const run = ++runRef.current; let latest = first;
    try {
      for (;;) {
        if (!mounted.current || runRef.current !== run) return; setTask(latest); if (DELETE_TERMINAL.has(latest.status)) break;
        await new Promise(resolve => setTimeout(resolve, pollMs)); if (!mounted.current || runRef.current !== run) return;
        const response = await api('/files/delete-status?sessionId=' + encodeURIComponent(sessionId) + '&taskId=' + encodeURIComponent(jobId)); latest = response.task;
      }
      await controller.afterDelete({ targets: job.rootPaths, result: latest }); if (!mounted.current || runRef.current !== run) return;
      onFinished(() => deleteResultNotice(job, latest));
    } catch (err) {
      if (!mounted.current || runRef.current !== run) return; setError(() => t("无法确认删除任务的最终状态：{0}。", errorText(err))); setPhase('error');
      try { await controller.refresh(); } catch { /* retain the error and let the user inspect the listing */ }
    }
  }
  async function start() {
    if (phase !== 'confirm' || check.blocked) return;
    if (!canAct(job.origin, controller.getSnapshot())) { onClose(null); return; }
    setError(null); setPhase('running'); let created;
    try { created = await api('/files/delete', { method: 'POST', body: { sessionId, dir: job.dir, names: job.names } }); }
    catch (err) { if (!mounted.current) return; setPhase('confirm'); setError(() => t("删除请求未被服务器接受：{0}", errorText(err))); return; }
    if (!mounted.current) return; const initial = created && created.task;
    if (!initial) { setPhase('error'); setError(() => t("服务器未返回删除任务状态；未自动重试。")); return; }
    setTask(initial); await follow(initial.id, initial);
  }
  async function requestCancel() {
    if (!task || cancelBusy || task.cancelRequested || DELETE_TERMINAL.has(task.status)) return;
    setCancelBusy(true); setCancelError(null);
    try { const response = await api('/files/delete-cancel', { method: 'POST', body: { sessionId, taskId: task.id } }); if (!mounted.current) return; if (response && response.task) setTask(response.task); }
    catch (err) { if (mounted.current) setCancelError(() => t("取消请求未送达：{0}；删除可能仍在继续。", errorText(err))); }
    finally { if (mounted.current) setCancelBusy(false); }
  }
  const deletedCount = task ? task.deletedCount : 0; const remainingCount = task ? task.remaining.length : job.rootPaths.length; const terminal = task && DELETE_TERMINAL.has(task.status);
  const title = phase === 'confirm' ? t("确认删除") : phase === 'error' ? t("删除结果未知") : task && task.cancelRequested ? t("正在取消删除") : t("正在删除");
  const header = h('header', { className: 'sd-dialog-head' }, h('div', null, h('span', { id: 'xd-delete-title' }, title)), phase === 'running' ? null : h('button', { type: 'button', className: 'sd-iconbtn', onClick: dismiss, 'aria-label': phase === 'error' ? t("关闭删除状态提示") : t("关闭删除确认对话框") }, '✕'));
  let body;
  if (phase === 'confirm') {
    body = h(R.Fragment, null,
      h('div', { className: 'sd-dialog-body xd-file-dialog-body' },
        productionFileNotice({ h, environmentKey, environment, sessionName, target: job.dir, id: 'xd-delete-production' }),
        h('p', { id: 'xd-delete-desc', className: 'xd-dialog-desc' }, t("将删除「{0}」中的以下 {1} 个选中项目：", job.dir, job.rootPaths.length)),
        h('ul', { className: 'xd-dialog-targets', 'aria-label': t("待删除项目") }, job.names.map((name, index) => h('li', { key: name }, job.targets && job.targets[index] && job.targets[index].type === 'directory' ? t("文件夹 ") : '', name))),
        job.includesDirectory ? h('p', { className: 'xd-dialog-danger' }, t("将递归删除所选文件夹及其中的全部内容，且不可恢复。")) : null,
        job.includesSymlink ? h('p', { className: 'xd-dialog-symlink' }, t("符号链接只删除链接本身，不跟随或删除链接目标的内容。")) : null,
        job.includesDirectory ? null : h('p', { className: 'xd-dialog-danger' }, t("所选项目删除后不可恢复。")),
        h('p', { className: 'xd-dialog-hint' }, t("此时尚未发送删除请求。取消不会删除任何内容。")),
        check.control,
        error ? h('div', { className: 'xd-error-inline xd-dialog-error', role: 'alert' }, error) : null),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost', autoFocus: true, onClick: () => onClose(null) }, t("取消")), h('button', { type: 'button', className: 'sd-btn danger xd-delete-confirm', disabled: check.blocked || !canAct(job.origin, controller.getSnapshot()), onClick: start }, t("删除"))));
  } else if (phase === 'running') {
    body = h(R.Fragment, null,
      h('div', { className: 'sd-dialog-body xd-file-dialog-body', 'aria-busy': 'true' },
        h('p', { className: 'xd-dialog-desc' }, task && task.cancelRequested ? t("正在取消：等待已经发出的删除请求结束，不再发出新的删除请求；已删除内容不会回滚。") : t("正在删除所选项目；等待 SFTP 操作完成。")),
        h('div', { className: 'xd-delete-progress', role: 'status', 'aria-live': 'polite' }, h('strong', null, t("已删除 {0} 项", deletedCount)), h('span', null, t("选中 {0} 项，尚余 {1} 项顶层目标 · 进行中请求 {2}", job.rootPaths.length, remainingCount, task?.stats?.active || 0) + (task && task.failedCount ? t(" · 错误 {0} 个", task.failedCount) : ''))),
        cancelError ? h('div', { className: 'xd-error-inline xd-dialog-error', role: 'alert', style: { marginTop: '9px' } }, cancelError) : null),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('span', { className: 'xd-dialog-hint', style: { marginRight: 'auto' } }, t("取消只停止后续队列；已发出的请求和已删除内容不会回滚。")), h('button', { type: 'button', className: 'sd-btn ghost xd-delete-cancel', disabled: !task || cancelBusy || Boolean(task.cancelRequested) || terminal, onClick: requestCancel }, terminal ? t("正在更新目录…") : cancelBusy ? t("正在发送取消…") : task && task.cancelRequested ? t("正在取消…") : t("取消删除"))));
  } else {
    body = h(R.Fragment, null,
      h('div', { className: 'sd-dialog-body xd-file-dialog-body' }, h('p', { className: 'xd-dialog-error', role: 'alert' }, error), h('p', { className: 'xd-dialog-hint' }, t("已请求重新读取当前目录。请关闭此提示并核对远端项目；系统不会自动重试，也不会声称删除成功。"))),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn primary xd-delete-dismiss-error', onClick: dismiss }, t("关闭并核对目录"))));
  }
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay', 'data-delete-phase': phase, onMouseDown: event => { if (event.target === event.currentTarget) dismiss(); } },
    h('div', { className: 'sd-dialog small xd-file-dialog xd-delete-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-delete-title', 'aria-describedby': phase === 'confirm' ? 'xd-delete-desc' + (environmentKey === 'prod' ? ' xd-delete-production' : '') : undefined, 'aria-busy': phase === 'running' ? 'true' : undefined, onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); } } }, header, body));
}

function EditorSyncDetails({ h, session }) {
  const { hostId, generation, baseline, local, previousVersion, lastUpload } = session;
  if (!session.managed || session.cleanup?.removed || session.cleanup?.residual) return null;
  function version(label, data, missing = false) {
    return h('div', { className: 'xd-editor-version' }, h('strong', null, label),
      missing ? t(" · 缺失") : Number.isFinite(data?.size) ? t(" · {0} 字节", data.size) : null,
      Number.isFinite(data?.mtime) ? ' · ' + new Date(data.mtime * 1000).toLocaleString(getLanguage()) : null,
      !missing && data?.sha256 ? h('code', null, 'SHA-256 ' + data.sha256) : null);
  }
  return h('details', { className: 'xd-editor-details' },
    h('summary', null, t("同步详情 · 第 {0} 代", generation) + (session.dirty ? t(" · 有未同步修改") : '')),
    h('div', { className: 'xd-editor-path' }, t("连接 ID："), hostId, t(" · 远端路径："), session.remotePath),
    version(t("本地落盘副本"), local, session.localMissing),
    version(t("远端同步基线"), baseline),
    previousVersion ? version(t("远端前版备份 · 第 {0} 代", previousVersion.generation), previousVersion) : null,
    lastUpload?.nonAtomic ? h('div', { className: 'xd-editor-blocked' }, t("最近一次回传采用非原子替换。")) : null,
    h('div', null, t("跨文件替换不能保证保留硬链接关系、ACL、SELinux 标签或扩展属性。")));
}

/** Keep confirmation bound to the session snapshot shown when the button was pressed, not a later poll. */
export function externalEditorConfirmation(session, action, discard = false) {
  if (!session?.id || !externalEditorSessionActions(session).some(item => item.action === action && !item.disabled)) return null;
  const body = { id: session.id, action };
  if (action === 'restoreBackup') return {
    title: t("将远端前版另存到本地？"), label: t("确认另存前版"),
    description: t("将从宿主私有备份中取出第 {0} 代的远端前版，另存为独立文件。不会改动受管副本或远端文件。", session.previousVersion.generation),
    version: session.previousVersion, body: { ...body, backupId: session.previousVersion.id },
  };
  const confirmed = { ...body, confirm: true, expectedSha: session.local?.sha256 };
  if (action === 'fallback') return {
    title: t("确认非原子回传？"), label: t("接受风险并回传"), danger: true,
    description: t("仅本次降级：先备份当前远端文件，再用本地已保存版本替换。非原子操作可能使原路径短暂不可用，中断后可能需要手动恢复。无法保证保留硬链接关系、ACL、SELinux 标签或扩展属性。"),
    version: session.local, body: confirmed,
  };
  if (action === 'clear' && session.dirty && discard) return {
    title: t("放弃未同步的修改？"), label: t("丢弃修改并清除"), danger: true,
    description: t("本地已保存的修改尚未同步。继续将永久丢弃这些修改，不会上传，也不会改动远端文件。如需保留，请取消并先另存。"),
    version: session.local, body: { ...confirmed, discard: true },
  };
  if (action === 'clear') return {
    title: t("清除本地副本？"), label: session.dirty ? t("继续确认丢弃…") : t("确认清除"), danger: true,
    description: t("将删除宿主上的受管本地副本及可清理备份，不会改动远端文件。请先关闭编辑器中的该文件。") + (session.dirty ? t("还有未同步的修改，下一步需单独确认丢弃。") : ''),
    version: session.local, body: session.dirty ? null : confirmed,
  };
  return null;
}

function EditorHashes({ h, versions }) {
  const known = versions.filter(([, hash]) => hash);
  if (!known.length) return null;
  return h('details', { className: 'xd-editor-details xd-editor-hashes' },
    h('summary', null, t("版本详情 · SHA-256")),
    known.map(([label, hash]) => h('div', { key: label, className: 'xd-editor-version' }, label, h('code', null, hash))));
}

function EditorFormatChange({ h, conflict }) {
  const { before, after, changes } = conflict.formatChange;
  const presence = value => value ? t("有") : t("无");
  const endings = format => {
    if (format.eol === 'none') return t("无换行");
    if (format.eol === 'mixed') return t("混合（LF {0}、CRLF {1}、CR {2}）", format.lf, format.crlf, format.cr);
    return format.eol;
  };
  const row = (key, label, from, to) => h('div', { 'data-format-change': changes.includes(key) ? key : undefined },
    label, t("：{0} → {1}", from, to));
  const reordered = changes.includes('eol') && before.eol === 'mixed' && after.eol === 'mixed' &&
    before.lf === after.lf && before.crlf === after.crlf && before.cr === after.cr;
  return h('div', { id: 'xd-editor-format', className: 'xd-editor-format' },
    h('strong', null, conflict.formatReference === 'remote' ? t("文本格式：远端当前 → 本地已保存") : t("文本格式：上次同步基线 → 本地已保存")),
    row('bom', 'UTF-8 BOM', presence(before.bom), presence(after.bom)),
    row('eol', reordered ? t("换行顺序已变化") : t("换行符"), endings(before), endings(after)),
    row('trailing', t("文件末尾换行"), presence(before.trailing), presence(after.trailing)),
    conflict.canOverwrite === true ? t("仅确认本次保存。回传将按本地原始字节写入，不转换格式。") : t("当前版本不允许覆盖远端。"));
}

/** Compare only the reviewed versions; list polling carries no text or decision token. */
function EditorComparison({ h, session }) {
  const { conflict, baseline } = session;
  const { diff, localSha, localSize, remoteSha256, remoteSize, remoteMissing } = conflict;
  const version = (label, sha, size, missing) => {
    const change = missing ? t("缺失") : !sha || !baseline?.sha256 ? '' : sha === baseline.sha256 ? t("内容与基线相同") : t("内容已变化");
    return h('div', { className: 'xd-editor-version' },
      h('strong', null, label, change && ' · ' + change),
      !missing && Number.isFinite(size) ? t(" · {0} 字节", size) : null);
  };
  return h('div', { className: 'xd-editor-comparison' },
    h('p', { id: 'xd-editor-confirm-desc', className: 'xd-dialog-desc' }, externalEditorMessage(session)),
    baseline?.sha256 ? h('div', { className: 'xd-editor-version' }, t("上次同步基线"),
      Number.isFinite(baseline.size) ? t(" · {0} 字节", baseline.size) : null,
      Number.isFinite(baseline.mtime) ? ' · ' + new Date(baseline.mtime * 1000).toLocaleString(getLanguage()) : null) : null,
    version(t("本地已保存"), localSha, localSize, session.localMissing),
    version(t("远端当前"), remoteSha256, remoteSize, remoteMissing),
    conflict.formatChange ? h(EditorFormatChange, { h, conflict }) : null,
    h(EditorHashes, { h, versions: [
      [t("上次同步基线"), baseline?.sha256],
      [t("本地已保存"), !session.localMissing && localSha],
      [t("远端当前"), !remoteMissing && remoteSha256],
    ] }),
    diff?.summary ? h('p', { className: 'xd-dialog-desc' }, hostMessage(diff.summary)) : null,
    diff?.lines?.length ? h('div', { className: 'xd-editor-diff', role: 'region', 'aria-label': t("文本行差异"), tabIndex: 0 },
      diff.lines.map((line, index) => h('div', { key: index, 'data-side': line.side },
        h('span', null, line.side === 'local' ? t("本地 ") : t("远端 "), line.number), h('code', null, line.text)))) : null,
    diff?.truncated ? h('p', { className: 'xd-dialog-hint' }, t("仅显示部分差异，请核对完整文件后再选择。")) : null,
    h('p', { className: 'xd-dialog-hint' }, t("另存副本只在宿主电脑上保存独立的冲突文件，不上传、不更新基线。会话仍暂停回传，可再次查看差异。")));
}

export function EditorConfirmDialog({ h, R, sessionName, environmentKey, environment, request, onCancel, onConfirm }) {
  const [action, setAction] = R.useState(request.action || 'review');
  const ref = R.useRef(null); const cancelRef = R.useRef(null);
  const cancelFn = R.useRef(onCancel); cancelFn.current = onCancel;
  R.useEffect(() => {
    const previous = request.trigger;
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelFn.current(); return; }
      if (event.key !== 'Tab' || !ref.current) return;
      const controls = ref.current.querySelectorAll('button:not(:disabled),input:not(:disabled),summary,[tabindex="0"]');
      const first = controls[0], last = controls[controls.length - 1], active = document.activeElement;
      if (event.shiftKey && (active === first || !ref.current.contains(active))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (active === last || !ref.current.contains(active))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected && !previous.disabled) previous.focus({ preventScroll: true });
    };
  }, []);
  R.useEffect(() => { cancelRef.current?.focus({ preventScroll: true }); }, [action]);
  const { session } = request;
  const review = action === 'review', overwrite = action === 'overwrite';
  const check = useProductionCheck(R, h, environmentKey === 'prod' && (overwrite || action === 'fallback') ? request : null);
  const recreate = session.conflict?.remoteMissing;
  const format = (review || overwrite) && session.conflict?.formatChange;
  const formatOnly = session.conflict?.code === 'EDITOR_FORMAT_CHANGED';
  const blocked = check.blocked || (overwrite && !externalEditorConflictActions(session).some(item => item.action === 'overwrite' && !item.disabled));
  const choice = request.action && externalEditorConfirmation(session, request.action, action === 'discard');
  const danger = overwrite || choice?.danger;
  const remoteWarning = overwrite && format && !formatOnly && !recreate ? t("远端也已变化。覆盖会替换远端修改，不会自动合并。") : '';
  const title = choice?.title || (review ? (format ? externalEditorStateLabel(session) : t("查看差异 / 处理冲突"))
    : !overwrite ? t("确认重新载入远端内容？") : recreate ? t("确认重新创建远端文件？")
      : format ? t("确认按本地格式覆盖远端文件？") : t("确认覆盖远端文件？"));
  const label = choice?.label || (overwrite ? (recreate ? t("确认重新创建") : t("确认覆盖远端")) : t("确认重新载入"));
  const description = choice?.description || (overwrite
    ? (recreate ? t("远端文件已删除。将用已核对的本地副本在原路径重新创建远端文件。") : t("将先备份当前远端文件，再用已核对的本地副本覆盖远端。")) + t("写入前会再次检查；受服务器能力限制，改名时仍可能短暂中断访问或与其他写入冲突。")
    : t("将先备份本地已保存的修改，再用远端内容重写受管副本并更新基线。无法读取编辑器中尚未保存的修改，请先自行保留；完成后请在外部编辑器中重新加载文件。"));
  function accept(event) {
    if (blocked) return;
    if ((action === 'discard' || overwrite) && event.detail > 1) return; // A double-click is not a second confirmation.
    if (choice && !choice.body) setAction('discard');
    else onConfirm(request.action || action, action === 'discard');
  }
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay xd-editor-confirm-overlay', 'data-editor-confirm': action, onMouseDown: event => { if (event.target === event.currentTarget) onCancel(); } },
    h('div', { ref, className: 'sd-dialog xd-file-dialog ' + (review ? 'xd-editor-review-dialog' : 'small xd-editor-confirm-dialog'), role: review ? 'dialog' : 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-editor-confirm-title', 'aria-describedby': 'xd-editor-confirm-path xd-editor-confirm-desc' + (format ? ' xd-editor-format' : '') + (environmentKey === 'prod' && (overwrite || action === 'fallback') ? ' xd-editor-production' : ''), onKeyDown: event => event.stopPropagation() },
      h('header', { className: 'sd-dialog-head' }, h('span', { id: 'xd-editor-confirm-title' }, title), h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': t("取消并关闭对话框"), onClick: onCancel }, '✕')),
      h('div', { key: action, className: 'sd-dialog-body xd-file-dialog-body' },
        overwrite || action === 'fallback' ? productionFileNotice({ h, environmentKey, environment, sessionName, target: session.resolvedLinkTarget || session.remotePath, id: 'xd-editor-production' }) : null,
        h('div', { id: 'xd-editor-confirm-path', className: 'xd-editor-location' },
          sessionName || session.hostId ? h('strong', null, t("连接：{0}", sessionName || session.hostId)) : null,
          h('code', { className: 'xd-editor-path' }, session.remotePath, session.resolvedLinkTarget ? ' → ' + session.resolvedLinkTarget : '')),
        review ? h(EditorComparison, { h, session }) : h('p', { id: 'xd-editor-confirm-desc', className: danger ? 'xd-dialog-danger' : 'xd-dialog-desc' }, remoteWarning, description),
        overwrite && format ? h(EditorFormatChange, { h, conflict: session.conflict }) : null,
        choice ? h(EditorHashes, { h, versions: [[action === 'restoreBackup' ? t("远端前版备份 · 第 {0} 代", choice.version.generation) : t("本地落盘副本"), choice.version.sha256]] }) : null,
        check.control,
        h('p', { className: 'xd-dialog-hint' }, choice ? t("取消或按 Esc 不执行此操作。") : t("取消或按 Esc 不会写入任何文件，会话保持冲突状态。"))),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' },
        h('button', { ref: cancelRef, type: 'button', className: 'sd-btn ghost xd-editor-confirm-cancel', onClick: onCancel }, t("取消")),
        review ? externalEditorConflictActions(session).map(item => h('button', {
          key: item.action, type: 'button', className: 'sd-btn ' + (item.className || 'ghost'), 'data-editor-action': item.action, disabled: item.disabled,
          onClick: () => item.action === 'saveAs' ? onConfirm(item.action) : setAction(item.action),
        }, item.label)) : h('button', { type: 'button', className: 'sd-btn ' + (danger ? 'danger' : 'primary') + ' xd-editor-confirm-ok', disabled: blocked, onClick: accept }, label))));
}

/**
 * Stage 04.7 session state: polls only this connection's sessions (/editor/list is scoped by
 * the host) and mutates only through the explicit actions. Remounting the page or switching
 * tool pages never ends a session or the external editor process.
 */
export function useExternalEditorSessions({ R, h, api, sessionId, notify, fallbackFocus, fileVisit, pollIntervalMs = 700 }) {
  const say = (text, kind) => { try { notify?.(text, kind || '') } catch { /* presentation never changes session state */ } };
  const [received, setSessions] = R.useState(null);
  const sessions = received?.list || [];
  const initial = received?.visit === fileVisit ? received?.initial : null;
  const [busy, setBusy] = R.useState(''); const [confirm, setConfirm] = R.useState(null); const [tick, setTick] = R.useState(0);
  const seq = R.useRef(0); const mounted = R.useRef(true);
  const returnFocus = R.useRef(null);
  R.useEffect(() => {
    if (busy || confirm || !returnFocus.current) return;
    const { trigger, card } = returnFocus.current;
    returnFocus.current = null;
    if (document.activeElement !== document.body && document.activeElement !== trigger) return;
    const target = trigger?.isConnected && !trigger.disabled ? trigger : card?.querySelector('.xd-editor-state');
    (target?.isConnected ? target : fallbackFocus?.current)?.focus({ preventScroll: true });
  }, [busy, confirm, tick]);
  R.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  R.useEffect(() => {
    if (!api || !sessionId) return undefined;
    let alive = true; let timer = null;
    const poll = async () => {
      if (!alive) return;
      try {
        const res = await api('/editor/list?sessionId=' + encodeURIComponent(sessionId));
        if (!alive) return;
        const list = Array.isArray(res && res.sessions) ? res.sessions : [];
        // Only the first fresh poll can seed a visit. Never reuse pre-refresh receipts.
        setSessions(previous => ({ list, visit: fileVisit, initial: fileVisit === undefined ? null
          : previous?.visit === fileVisit ? previous.initial : editorVisitBaseline(list) }));
        if (list.some(item => item && item.state !== 'ended')) timer = setTimeout(poll, pollIntervalMs);
      } catch { if (alive) timer = setTimeout(poll, Math.max(pollIntervalMs, 1500)); }
    };
    void poll();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [api, sessionId, tick, fileVisit]);
  const merge = session => {
    if (!session || !session.id) return;
    setSessions(previous => {
      const next = (previous?.list || []).filter(item => item.id !== session.id); next.push(session);
      next.sort((a, b) => String(a.createdAt || '') < String(b.createdAt || '') ? -1 : String(a.createdAt || '') > String(b.createdAt || '') ? 1 : 0);
      return { ...previous, list: next };
    });
  };
  async function open({ remotePath, linkTarget } = {}) {
    if (!remotePath || busy) return;
    setBusy('open:' + remotePath);
    try {
      const res = await api('/editor/open', { method: 'POST', body: { sessionId, path: remotePath, ...(linkTarget ? { linkTarget } : {}) } });
      if (res && res.session) merge(res.session);
      const opened = res && res.reused ? t("已复用现有外部编辑会话") : t("已用外部编辑器打开本地副本");
      say(t("{0}：{1}。编辑器在宿主电脑上运行。启动成功只表示已交付副本并开始监看，不保证保存一定回传成功。记录和结束编辑请到「传输」。", opened, remotePath), '');
    } catch (error) { say(externalEditorOpenFailure(errorText(error), error?.code), 'error'); }
    finally { if (mounted.current) { setBusy(''); setTick(value => value + 1); } }
  }
  async function run(session, action, trigger, discard = false) {
    if (!session?.id || busy) return;
    const body = { id: session.id, action };
    if (['clear', 'restoreBackup', 'fallback'].includes(action)) {
      if (session !== confirm?.session || action !== confirm.action) return;
      const choice = externalEditorConfirmation(session, action, discard);
      if (!choice?.body) return;
      Object.assign(body, choice.body);
    } else if (['overwrite', 'reload', 'saveAs'].includes(action)) {
      if (session !== confirm?.session || !externalEditorConflictActions(session).some(item => item.action === action && !item.disabled)) return;
      body.confirm = true; body.conflictToken = session.conflict.token;
    } else if (action === 'revealBackup') body.backupId = session.backup.id;
    setBusy(session.id);
    try {
      const { session: updated } = await api('/editor/action', { method: 'POST', body });
      if (!mounted.current) return;
      if (updated?.id !== session.id) throw new Error(t("没有收到当前会话的操作结果，请核对会话状态。"));
      if (action === 'review') {
        if (externalEditorConflictActions(updated).length) setConfirm({ key: ++seq.current, session: updated, trigger });
        else say(t("当前冲突无法比较，请核对会话状态。") + externalEditorMessage(updated), 'error');
        return;
      }
      merge(updated);
      const kind = externalEditorActionKind(action, updated, session);
      const stale = body.conflictToken && kind === 'error' && updated.state === 'conflict';
      say(externalEditorActionNotice(action, updated, session) + (stale ? t("请重新查看差异后再选择。") : ''), kind);
    } catch (error) {
      if (!mounted.current) return;
      const updated = error?.details?.session;
      if (updated?.id === session.id) merge(updated);
      const stale = body.conflictToken && (error?.status === 409 || updated?.state === 'conflict');
      say(t("外部编辑操作未完成：{0}", errorText(error)) + (stale ? t("请重新查看差异后再选择。") : ''), 'error');
    } finally {
      if (mounted.current) { setBusy(''); setTick(value => value + 1); }
    }
  }
  function request(session, action, trigger) {
    if (!session || busy || confirm) return;
    if (externalEditorConfirmation(session, action)) { setConfirm({ key: ++seq.current, session, trigger, action }); return; }
    if (fallbackFocus) returnFocus.current = { trigger, card: trigger?.closest('[data-editor-session]') };
    void run(session, action, trigger);
  }
  function cancelConfirm() { setConfirm(null); say(confirm?.action ? t("已取消，未执行此操作。") : t("已取消：未覆盖远端，也未改写本地副本；会话保持冲突状态。"), ''); }
  function acceptConfirm(action, discard) {
    if (!confirm) return;
    const { trigger, session } = confirm;
    returnFocus.current = { trigger, card: trigger?.closest('[data-editor-session]') };
    setConfirm(null); void run(session, action, trigger, discard);
  }
  function residualNotice(session) {
    const recovery = session.recovery || session.error;
    const paths = [recovery?.residualPart, recovery?.residualBackup].filter(Boolean);
    return paths.length ? h('div', { className: 'xd-editor-blocked', role: 'status' },
      t("远端残留："), paths.join(t("、")), t("。请先核对恢复状态，不要直接删除。")) : null;
  }
  function buttons(session) {
    return externalEditorSessionActions(session).map(item => h('button', { key: item.action, type: 'button', className: 'sd-btn ' + (item.className || 'ghost') + ' xd-editor-action', 'data-editor-action': item.action, disabled: Boolean(busy || item.disabled), title: item.title || item.label, onClick: event => request(session, item.action, event.currentTarget) }, item.label));
  }
  const byPath = new Map();
  for (const item of sessions) {
    if (!item?.remotePath) continue;
    if (item.state !== 'ended' || (item.managed && item.cleanup?.preserved && !byPath.has(item.remotePath))) byPath.set(item.remotePath, item);
  }
  const panelView = (history = false, sessionName = '') => {
    const cards = history ? sessions : sessions.filter(showEditorInFiles);
    if (!cards.length) return null;
    const conflicts = cards.filter(session => editorSyncState(session) === 'conflict');
    const formats = conflicts.filter(session => session.conflict?.code === 'EDITOR_FORMAT_CHANGED').length;
    return h('div', { className: 'xd-editor-panel', role: 'region', 'aria-label': sessionName ? t("外部编辑器会话：{0}", sessionName) : t("外部编辑器会话"), 'data-editor-count': cards.length },
      h('div', { className: 'xd-editor-overview' },
        h('strong', null, t("外部编辑"), ' · ', cards.length),
        conflicts.length > formats ? h('span', { className: 'xd-editor-conflicts' }, t("冲突 {0}", conflicts.length - formats)) : null,
        formats ? h('span', { className: 'xd-editor-conflicts' }, t("格式变化待确认 {0}", formats)) : null,
        h('details', { className: 'xd-editor-scope-note', 'data-editor-scope-note': '' },
          h('summary', null, t("宿主机副本")),
          t("宿主机（不是浏览器所在设备）· 离线、冲突或失败时保留本地副本。"), ' ',
          t("启动不代表回传成功。仅保护已落盘的内容，未保存的修改由编辑器恢复。"))),
      cards.map(session => h('div', { key: session.id, role: 'group', 'aria-label': (session.hostId ? t("连接 {0} · ", session.hostId) : '') + session.remotePath, className: 'xd-editor-session xd-editor-' + editorSyncState(session), 'data-editor-session': session.id, 'data-editor-state': session.state, 'data-editor-sync-state': editorSyncState(session), 'data-editor-dirty': session.dirty, 'data-cleanup-pending': editorCleanupPending(session) || undefined, 'data-local-missing': session.localMissing || undefined, 'data-editor-path': session.remotePath },
        h('div', { className: 'xd-editor-head' }, sessionName ? h('span', { className: 'xd-editor-session-name', 'data-editor-session-name': '' }, sessionName) : null, h('strong', { className: 'xd-editor-name', title: session.filename || session.remotePath }, session.filename || session.remotePath), h('span', { className: 'xd-editor-state', role: 'status', tabIndex: -1, 'aria-atomic': true }, editorStatusIcon(h, session), externalEditorStateLabel(session)), h('code', { className: 'xd-editor-path', title: session.remotePath }, session.remotePath)),
        h('div', { className: 'xd-editor-message', role: 'status' }, externalEditorMessage(session)),
        history && session.lastUpload?.verified && session.lastUpload.at && editorSyncState(session) !== 'uploaded'
          ? h('div', { className: 'xd-editor-path' }, t("最近同步："), new Date(session.lastUpload.at).toLocaleString(getLanguage())) : null,
        residualNotice(session),
        session.resolvedLinkTarget ? h('div', { className: 'xd-editor-path' }, t("编辑链接目标："), session.resolvedLinkTarget) : null,
        h(EditorSyncDetails, { h, session }),
        session.backup?.id ? h('div', { className: 'xd-editor-backup' }, session.backup.kind === 'saveAs' ? t("另存的冲突副本") : session.backup.kind === 'remote' ? t("覆盖前的远端备份") : t("重载前的本地备份"), t("：{0} · {1} 字节", session.backup.name, session.backup.size)) : null,
        session.retryBlockedReason ? h('div', { className: 'xd-editor-blocked', role: 'status', 'data-editor-blocked': 'retry' }, session.retryBlockedReason) : null,
        h('div', { className: 'xd-editor-actions' }, buttons(session)))));
  };
  return { sessions, initial, byPath, busy, confirm, open, run, request, merge, buttons, panelView, cancelConfirm, acceptConfirm };
}

/** The transfer queue is global; editor actions and receipts are scoped to this connection. */
export function EditorSessionsPane({ h, R, api, sessionId, notify, history = false, sessionName = '', environmentKey = '', environment = '' }) {
  const editor = useExternalEditorSessions({ R, h, api, sessionId, notify });
  const panel = editor.panelView(history, sessionName);
  const dialog = editor.confirm ? h(EditorConfirmDialog, { key: editor.confirm.key, h, R, sessionName, environmentKey, environment, request: editor.confirm, onCancel: editor.cancelConfirm, onConfirm: editor.acceptConfirm }) : null;
  if (!history) return h(R.Fragment, null, panel, dialog);
  return panel || dialog ? h('section', { className: 'xd-files xd-editor-history', 'aria-label': t("当前连接的外部编辑记录") },
    h('strong', null, t("外部编辑 · 当前连接") + (sessionName ? ' · ' + sessionName : '')), panel, dialog) : null;
}

export function uploadResultNotice(task) {
  const raw = task || {}; const state = raw.state; const items = Array.from(raw.items || []);
  const skipped = Math.max(Number(raw.skippedCount) || 0, items.filter(item => item && item.status === 'skipped').length);
  const failed = Array.from(raw.failedItems || []); const err = raw.error;
  // 服务端保留相对目标目录的清单路径；界面同时给出远端绝对路径，避免同名文件难以辨认。
  const failureRoot = raw.direction === 'upload' && typeof raw.remotePath === 'string' && raw.remotePath.startsWith('/') ? raw.remotePath : '';
  const failures = failed.map(item => {
    const rawPath = item && item.path !== undefined && item.path !== null ? String(item.path) : '';
    const path = rawPath && failureRoot && !rawPath.startsWith('/') ? joinRemotePath(failureRoot, rawPath) : (rawPath || t("未命名项目"));
    return { path, code: String((item && item.code) || 'TRANSFER_FAILED'), message: String(hostMessage(item?.message || '') || t("传输失败")) };
  });
  const doneFiles = items.filter(item => item && item.kind === 'file' && item.status === 'done').length;
  const createdDirs = items.filter(item => item && item.kind === 'directory' && item.status === 'created').length;
  const mergedDirs = items.filter(item => item && item.kind === 'directory' && item.status === 'merged').length;
  const countText = t("本次任务已确认写入 {0} 个文件、创建 {1} 个文件夹{2}；", doneFiles, createdDirs, mergedDirs ? t("、沿用 {0} 个已有文件夹", mergedDirs) : '');
  if (state === 'done' && failures.length === 0) {
    let text = skipped > 0 ? t("上传已完成；已跳过 {0} 个同名文件并保留目标旧版，其余项目已写入远端。", skipped) : t("上传已完成，远端目录已刷新。");
    if (raw.conflictPolicy === 'skip') text += t(" 本次采用跳过策略：同名文件保留，目标独有内容保留；同名文件夹仍合并。");
    else if (raw.conflictPolicy === 'overwrite') text += t(" 本次采用覆盖策略：同名文件由本次内容替换；同名文件夹合并，目标独有内容保留。");
    return { status: 'completed', title: t("上传完成"), text: countText + text, failures };
  }
  if (state === 'failed' || failures.length > 0) {
    let detail = err ? ((err.code ? err.code + ' · ' : '') + (hostMessage(err.message || '') || '')) : (failures[0] && (failures[0].code + ' · ' + failures[0].message)) || t("服务器未完成上传");
    if (err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED') detail = t("目标在上传前发生变化，出现了新的同名冲突；本次未覆盖新目标。请到传输页重试，届时会重新检查并确认当前目标");
    return { status: 'failed', title: t("上传失败或部分失败"), text: countText + t("本次上传未完全成功：") + (skipped > 0 ? t("跳过 {0} 个同名文件并保留目标旧版；", skipped) : '') + (err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED' ? '' : t("记录到 {0} 个失败项；", failures.length)) + detail + t("。失败/类型不符的冲突目标不会被替换，已发出的其他写入不会自动回滚；请核对远端内容后在传输页重试。"), failures };
  }
  if (state === 'cancelled') {
    const recorded = Number(raw.transferred) || 0; const planned = Number(raw.size) || 0;
    return { status: 'cancelled', title: t("上传已取消"), text: countText + (skipped > 0 ? t("跳过 {0} 个同名文件并保留目标旧版；", skipped) : '') + t("任务在完成前收到取消请求，已记录接收 {0} 字节。已发布或已写入的内容不会回滚；未完成项目可能只写入临时分块或尚未开始，不会冒充成功。请核对远端内容。", recorded + (planned ? ' / ' + planned : '')), failures };
  }
  return { status: 'unknown', title: t("上传结果未知"), text: t("未能识别传输任务的最终状态；请到传输页核对，系统不会自动重复提交。"), failures };
}


export function LocalDirectoryPicker({ h, R, api, initialPath, onCancel, onSelect }) {
  const [go, setGo] = R.useState(String(initialPath || '')); const [directory, setDirectory] = R.useState(''); const [parent, setParent] = R.useState(''); const [entries, setEntries] = R.useState([]);
  const [error, setError] = useLocalizedValue(R); const [loading, setLoading] = R.useState(true); const [pathKnown, setPathKnown] = R.useState(false);
  const generation = R.useRef(0); const rootRef = R.useRef(null); const inputRef = R.useRef(null); const dirtyRef = R.useRef(false);
  const join = (base, name) => { const separator = base.includes('\\') ? '\\' : '/'; return base.replace(/[\\/]+$/, '') + separator + name; };
  const load = async value => { const ticket = ++generation.current; const requested = String(value || ''); setLoading(true); setError(null); try { const data = await api('/local-files' + (requested ? '?directory=' + encodeURIComponent(requested) : '')); if (ticket !== generation.current) return; setDirectory(data.directory); setGo(data.directory); dirtyRef.current = false; setParent(data.parent || ''); setEntries(Array.from(data.entries || [])); setPathKnown(true); if (data.truncated) setError(() => t("此目录条目较多，仅显示前一部分；仍可直接输入完整目录路径并确认。")); } catch (cause) { if (ticket !== generation.current) return; setDirectory(''); setParent(''); setEntries([]); setPathKnown(false); setError(() => errorText(cause)); } finally { if (ticket === generation.current) setLoading(false); } };
  R.useEffect(() => { dirtyRef.current = false; void load(initialPath || ''); return () => { generation.current += 1; }; }, []);
  R.useEffect(() => { setTimeout(() => inputRef.current?.focus(), 0); }, []);
  const drop = () => { generation.current += 1; onCancel(); };
  const candidate = go.trim(); const absolute = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(candidate); const canChoose = Boolean(candidate && absolute && !loading);
  const choose = () => { if (!canChoose) return; generation.current += 1; onSelect(candidate); };
  const submit = event => { event.preventDefault(); if (!candidate || loading) return; dirtyRef.current = false; void load(candidate); };
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay xd-directory-overlay', 'data-directory-picker': 'true', onMouseDown: event => { if (event.target === event.currentTarget) drop(); } },
    h('div', { ref: rootRef, className: 'sd-dialog xd-directory-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t("选择下载目录"), onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); drop(); } } },
      h('header', { className: 'sd-dialog-head' }, t("选择下载目录")),
      h('div', { className: 'sd-dialog-body xd-directory-body' },
        h('p', { className: 'xd-dialog-desc' }, t("选择远端项目下载到哪个本机目录。进入此对话框只读取本机目录；取消不会加入队列，也不会创建文件、文件夹或目录。")),
        h('form', { className: 'xd-directory-path', onSubmit: submit }, h('button', { type: 'button', className: 'sd-btn ghost', disabled: !parent || loading, onClick: () => { dirtyRef.current = false; void load(parent); } }, t("上一级")), h('input', { ref: inputRef, type: 'text', className: 'sd-input xd-directory-input', 'aria-label': t("本机目标目录路径"), value: go, spellCheck: false, autoComplete: 'off', onChange: event => { dirtyRef.current = true; setGo(event.target.value); setPathKnown(false); } }), h('button', { type: 'submit', className: 'sd-btn ghost xd-directory-go', disabled: loading || !candidate }, t("查看目录"))),
        h('p', { className: 'xd-directory-current', 'aria-live': 'polite' }, loading ? t("正在读取本机目录…") : directory ? t("当前已查看：{0}", directory) : t("此路径当前无法列出；仍可确认使用它，下载开始时由服务端递归创建（若可写）。")),
        error ? h('div', { className: 'sd-banner error xd-directory-error', role: 'alert' }, error) : null,
        h('div', { className: 'xd-directory-list', role: 'listbox', 'aria-label': t("本机目录内容"), 'aria-busy': loading ? 'true' : 'false' },
          !loading && entries.length === 0 ? h('div', { className: 'xd-directory-empty' }, pathKnown ? t("此目录为空，可选择它。") : t("无法列出目录内容。")) : null,
          entries.map(entry => entry.kind === 'directory' ? h('button', { key: entry.name, type: 'button', className: 'xd-directory-entry', 'data-file-icon': 'folder', role: 'option', 'aria-selected': 'false', title: join(directory, entry.name), disabled: loading, onClick: () => { dirtyRef.current = false; void load(join(directory, entry.name)); } }, entry.name, ' /') : (entry.kind === 'file' ? h('div', { key: entry.name, className: 'xd-directory-file', 'data-file-icon': fileIconKind(entry.name, entry.kind), role: 'option', 'aria-disabled': 'true' }, entry.name) : null))),
        h('p', { className: 'xd-dialog-hint' }, t("目标目录必须为绝对路径。确认后才会加入下载队列；已经存在同名项目时先展示冲突决策，取消不会创建下载文件或文件夹。"))),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost xd-directory-cancel', onClick: drop }, t("取消")), h('button', { type: 'button', className: 'sd-btn primary xd-directory-confirm', disabled: !canChoose, onClick: choose }, t("选择此目录")))));
}

function FileRow({ h, entry, index, tabIndex, selected, editorSession, highlighted, sessionId, locale, handlers, intent, directory, dropActive, renameEditor }) {
  const broken = entry.broken === true;
  return h('tr', { tabIndex, 'aria-rowindex': index + 2, 'data-file-name': entry.name, 'data-file-index': index,
    'data-file-type': entry.type || 'file', 'data-broken': broken || undefined, 'aria-busy': entry.pending || undefined,
    'data-editor-state': editorSession?.state, 'data-editor-sync-state': editorSyncState(editorSession), 'aria-selected': selected,
    className: (selected ? 'xd-selected' : '') + (broken ? ' xd-broken' : '') + (editorSession ? ' xd-editing' : ''),
    'data-move-target': dropActive || undefined,
    onDragOver: directory ? event => handlers.current.over(event, directory) : undefined,
    onDragLeave: directory ? event => handlers.current.leave(event, directory) : undefined,
    onDrop: directory ? event => handlers.current.drop(event, directory) : undefined,
    draggable: !entry.pending && !renameEditor, onDragStart: event => handlers.current.drag(event, entry),
    onMouseEnter: event => intent.schedule(event, directory), onMouseLeave: intent.cancel,
    onFocus: event => intent.schedule(event, directory), onBlur: intent.cancel,
    onClick: event => handlers.current.click(event, entry),
    onDoubleClick: () => handlers.current.enter(entry),
    onContextMenu: event => handlers.current.menu(event, entry),
    onKeyDown: event => handlers.current.key(event, entry, index),
  },
  h('td', null, renameEditor || h('button', { type: 'button', className: 'xd-filename', 'data-file-icon': fileIconKind(entry.name, entry.type, broken),
    tabIndex: -1, title: entry.name + (broken ? t('（失效链接）') : entry.linkTarget ? ' → ' + entry.linkTarget : '') }, entry.name, entry.type === 'symlink' ? h('span', { className: 'xd-link-target' }, ' → ' + (entry.linkTarget || '?')) : null),
    editorSession ? h('span', { className: 'xd-editor-mark', 'data-editor-state': editorSession.state, 'data-editor-sync-state': editorSyncState(editorSession),
      'data-local-missing': editorSession.localMissing || undefined, 'data-editor-session': editorSession.id,
      title: t("外部编辑状态：{0} · {1} · {2}", externalEditorStateLabel(editorSession), editorSession.hostId || sessionId, editorSession.remotePath),
    }, editorStatusIcon(h, editorSession), t("外部编辑 · ") + (editorCleanupPending(editorSession) && !editorSession.localMissing ? t("待清理") : externalEditorStateLabel(editorSession)),
    editorSession.hostId ? h('span', { className: 'sd-sr-only' }, t("，连接 {0}，远端路径 {1}", editorSession.hostId, editorSession.remotePath)) : null) : null),
  h('td', { className: 'xd-file-size' }, isDirectoryLike(entry) || entry.size == null || broken || entry.pending ? '—' : fmtBytes(entry.size)),
  h('td', { className: 'xd-file-type' }, entry.pending ? t('正在读取…') : fileTypeLabel(entry, locale)),
  h('td', { className: 'xd-file-mtime' + (highlighted ? ' xd-mtime-updated' : ''),
    'aria-label': highlighted ? t('{0}，本次外部编辑已同步', formatFileMtime(entry.mtime)) : undefined,
    title: entry.mtime ? String(entry.mtime) : undefined }, formatFileMtime(entry.mtime)),
  h('td', { className: 'xd-file-perms' }, entry.permissions || '—'));
}

function DirectoryTable({ h, R, controller, snapshot, frozen, intent, wrapRef, sessionId, editorByPath, highlights, onTableKeyDown, startPathDrag, openTableMenu, openView, remoteOver, remoteDrop, leaveDrag, dragTarget, openRenameForEntry, rename, renameEditor }) {
  const { visibleEntries, selectedNames, activeName, path, visit, filter, sort } = snapshot;
  const active = snapshot.activeIndex ?? (activeName ? visibleEntries.findIndex(item => item.name === activeName) : -1);
  const names = R.useMemo(() => new Set(selectedNames), [selectedNames]);
  const Row = R.useMemo(() => R.memo?.(FileRow) || FileRow, [R]);
  const pendingFocus = R.useRef(null);
  const initialMount = R.useRef(true);
  const handlers = R.useRef(null);
  const renameGesture = R.useMemo(() => createRenameGesture(), []);
  R.useEffect(() => { renameGesture.reset(); return renameGesture.reset; }, [renameGesture, path, visit, snapshot.data, filter, sort, frozen]);
  const rows = useRowWindow(R, wrapRef, visibleEntries.length, FILE_HEIGHT, {
    owner: controller, path: JSON.stringify([path, filter]), pinned: active, partial: snapshot.partial,
  });
  const focusIndex = active < 0 ? rows.first : active;
  const current = () => !frozen && currentListing(snapshot, controller.getSnapshot());
  const enter = entry => {
    renameGesture.reset();
    if (!current() || rename || entry.pending || entry.broken) return;
    if (isDirectoryLike(entry)) controller.navigate(joinRemotePath(path, entry.name));
    else if (entry.type === 'symlink' && entry.targetType === 'file' && entry.linkTarget && !entry.linkTarget.includes('\0')) {
      const target = resolveRemotePath(entry.linkTarget, path);
      void controller.navigateSafe(remoteParent(target), { revealName: target.slice(target.lastIndexOf('/') + 1) });
    }
    else openView(entry);
  };
  const onRowKeyDown = (event, entry, index) => {
    renameGesture.reset();
    if (!current()) return;
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect();
      openTableMenu({ preventDefault() {}, stopPropagation() {}, clientX: rect.left + 8, clientY: rect.bottom, currentTarget: event.currentTarget }, entry); return;
    }
    const next = controller.keyboardMove(index, event.key, visibleEntries.length);
    if (next !== null) {
      event.preventDefault();
      const nextEntry = visibleEntries[next];
      pendingFocus.current = nextEntry.name;
      controller.selectNames([nextEntry.name], nextEntry.name);
      return;
    }
    if (event.key === ' ' || event.key === 'Spacebar') { event.preventDefault(); controller.clickEntry(entry, { toggle: true }); return; }
    if (event.key === 'Enter') { event.preventDefault(); if (isDirectoryLike(entry) || entry.type === 'file' || entry.targetType === 'file') enter(entry); else controller.clickEntry(entry); }
  };
  // Keep callbacks fresh without invalidating all memoized cells on selection changes.
  R.useLayoutEffect(() => {
    handlers.current = {
      click(event, entry) {
        if (!current() || rename) return;
        const sole = names.size === 1 && names.has(entry.name);
        if (event.target.closest?.('.xd-filename') && !entry.pending) {
          renameGesture.click(joinRemotePath(path, entry.name), event, sole, () => {
            const latest = controller.getSnapshot();
            if (current() && latest.selectedNames.length === 1 && latest.selectedNames[0] === entry.name) openRenameForEntry(entry);
          });
        } else renameGesture.reset();
        controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey });
      },
      drag(event, entry) {
        renameGesture.reset();
        if (!current() || rename || entry.pending) return event.preventDefault();
        const entries = names.has(entry.name) ? controller.selectedEntries() : [entry];
        startPathDrag(event, entries.map(item => joinRemotePath(path, item.name)), entries.map(item => item.name));
      },
      enter, menu: (event, entry) => { renameGesture.reset(); openTableMenu(event, entry); }, key: onRowKeyDown,
      over: remoteOver, drop: remoteDrop, leave: leaveDrag,
    };
  });
  R.useLayoutEffect(() => {
    if (frozen) return;
    // Returning to a pane restores its viewport even if the user scrolled away from the selection.
    if (!initialMount.current || !rows.hasPosition) rows.reveal(active);
    initialMount.current = false;
    if (pendingFocus.current && pendingFocus.current === activeName) {
      wrapRef.current?.querySelector('tr[data-file-index="' + active + '"]')?.focus({ preventScroll: true });
    }
    pendingFocus.current = null;
  }, [path, visit, active, activeName, filter, sort?.key, sort?.dir]);
  const sortState = snapshot.sort || { key: 'name', dir: 'asc' }; const sortDir = sortState.dir === 'desc' ? 'desc' : 'asc';
  return h('div', { ref: wrapRef, className: 'xd-tablewrap xd-files-tablewrap', 'data-virtual': rows.virtual || undefined,
    inert: frozen || undefined, 'aria-hidden': frozen || undefined, onScroll: rows.onScroll, onKeyDown: onTableKeyDown },
    h('table', { className: 'xd-table xd-files-table', 'aria-label': t('远端目录内容'), 'aria-multiselectable': 'true', 'aria-rowcount': visibleEntries.length + 1 },
      h('thead', null, h('tr', null, fileSortHeaders().map(([key, label]) => { const active = sortState.key === key; const nextDirection = active && sortDir === 'asc' ? t("降序") : t("升序"); return h('th', { key, scope: 'col', className: 'xd-sort-col xd-sort-col-' + key, 'aria-sort': active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none' },
        h('button', { type: 'button', className: 'xd-sort-button' + (active ? ' active' : ''), 'data-sort-key': key, 'aria-label': active ? t("按{0}排序（当前{1}，点击切换为{2}）", label, sortDir === 'asc' ? t("升序") : t("降序"), nextDirection) : t("按{0}排序，点击升序", label), title: t("按{0}排序，点击切换为{1}", label, nextDirection), onClick: () => current() && controller.toggleSort(key) }, h('span', { className: 'xd-sort-label' }, label), active ? h('span', { className: 'xd-sort-arrow', 'aria-hidden': 'true' }, sortDir === 'asc' ? '↑' : '↓') : null)); }))),
      h('tbody', null, rows.render(index => {
        const entry = visibleEntries[index];
        const absolute = joinRemotePath(path, entry.name);
        const session = editorByPath.get(absolute);
        const editorSession = showEditorInFiles(session) ? session : null;
        return h(Row, { key: absolute, h, entry, index, intent,
          directory: !frozen && !entry.pending && isDirectoryLike(entry) ? absolute : null, dropActive: dragTarget === absolute, tabIndex: index === focusIndex ? 0 : -1, selected: names.has(entry.name),
          editorSession, highlighted: !editorSession && matchesBaseline(entry, highlights.get(absolute)), sessionId, locale: snapshot.locale, handlers,
          renameEditor: rename?.source === 'table' && rename.dir === path && rename.oldName === entry.name ? renameEditor : null });
      }, (start, height) => h('tr', { key: 'gap:' + start, className: 'xd-row-gap', 'aria-hidden': true },
        h('td', { colSpan: 5, style: { height } }))))));
}

// Only the in-memory drag payload may select remote sources. The browser
// carries a one-use token, never arbitrary source paths supplied by a drop.
export function planDrop(source, snapshot, destination) {
  if (!canAct(snapshot) || source.dir !== snapshot.path || source.visit !== snapshot.visit ||
      source.data !== snapshot.data || !source.names.length || source.names.length > 128) return null;
  const visible = new Set(snapshot.visibleEntries.filter(entry => !entry.pending).map(entry => entry.name));
  if (!source.names.every(name => visible.has(name))) return null;
  return { kind: 'move', dir: source.dir, names: source.names, destination };
}

export function FilesTool({ h, R, api, sessionId, activeSession, settings, notify, followCwd, onFollowChange, onInsert, locateRequest, onLocated, sessionName = '', environmentKey = '', environment = '', paneKey = 'primary', paneCwd = '' }) {
  const editRestriction = activeSession?.quickTarget ? t('外部编辑需要已保存的连接，临时连接可使用下载。') : '';
  const controller = getFileBrowserController(api, sessionId, paneKey);
  const preferCrumbs = settings?.['general.addressBarStyle'] !== 'path';
  const [breadcrumb, setBreadcrumb] = R.useState(preferCrumbs);
  R.useEffect(() => setBreadcrumb(preferCrumbs), [preferCrumbs]);
  const filesRef = R.useRef(null);
  const [size, setSize] = R.useState('compact');
  const [treeOverride, setTreeOverride] = R.useState(null);
  // Keep all file columns visible by default. Manual choice wins in this pane.
  const treeVisible = treeOverride ?? (size === 'wide');
  R.useLayoutEffect(() => {
    const element = filesRef.current;
    if (!element) return;
    const measure = () => setSize(element.clientWidth < 390 ? 'small' : element.clientWidth < 660 ? 'compact' : 'wide');
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [snapshot, setSnapshot] = R.useState(() => controller ? controller.getSnapshot() : { status: 'error', error: { code: 'NOT_CONNECTED', message: t("缺少 SSH 会话") }, data: null, selectedNames: [], activeName: null, treeItems: [], inputPath: '', path: '', sort: { key: 'name', dir: 'asc' }, locale: 'zh', searchOpen: false, searchText: '', filter: '', visibleEntries: [] });
  const fileRef = R.useRef(null); const folderRef = R.useRef(null); const uploadButtonRef = R.useRef(null); const uploadRunRef = R.useRef(false); const uploadOpRef = R.useRef(null); const mountedRef = R.useRef(true); const pasteHandlerRef = R.useRef(null);
  const [busy, setBusy] = R.useState(''); const [conflictRequest, setConflictRequest] = R.useState(null); const [uploadNotice, setUploadNotice] = useLocalizedValue(R); const [uploadProgress, setUploadProgress] = R.useState(null);
  const [uploadActivity, setUploadActivity] = R.useState(null); const [dragTarget, setDragTarget] = R.useState(null); const [cancelBusy, setCancelBusy] = R.useState(false); const [uploadCancelError, setUploadCancelError] = useLocalizedValue(R);
  const [view, setView] = R.useState(null);
  const [dropIssue, setDropIssue] = R.useState('');
  const [operation, setOperation] = R.useState(null);
  R.useLayoutEffect(() => { setView(null); setOperation(null); }, [controller]);
  const [menu, setMenu] = R.useState(null); const [entryDialog, setEntryDialog] = R.useState(null); const [deleteJob, setDeleteJob] = R.useState(null); const [deleteNotice, setDeleteNotice] = useLocalizedValue(R);
  R.useLayoutEffect(() => {
    if (entryDialog?.mode === 'rename' && !canAct(entryDialog.origin, snapshot)) setEntryDialog(null);
  }, [controller, snapshot, entryDialog]);
  const [downloadPicker, setDownloadPicker] = R.useState(null); const [downloadConflicts, setDownloadConflicts] = R.useState(null); const [downloadBusy, setDownloadBusy] = R.useState(false);
  const downloadButtonRef = R.useRef(null); const moreButtonRef = R.useRef(null); const downloadLockRef = R.useRef(false);
  // Stage 04.7: external editor sessions are owned by the host service, so a remount or a
  // tool-page switch only re-reads them; it never ends a session or the external editor.
  const refreshRef = R.useRef(null);
  const editor = useExternalEditorSessions({ R, h, api, sessionId, notify, fallbackFocus: refreshRef, fileVisit: snapshot.visit });
  const highlights = editorTimeHighlights(editor.sessions, editor.initial, snapshot.path);
  R.useEffect(() => {
    if (!editor.initial || snapshot.status !== 'ready') return;
    if (snapshot.refreshing || snapshot.partial) return;
    controller?.afterEditorSync(editor.sessions).then(ok => {
      if (ok === false && mountedRef.current) notify?.(t("外部编辑已同步，但文件列表更新失败。请点击「刷新」核对修改时间。"), 'error');
    });
  }, [controller, editor.initial, editor.sessions, snapshot.status, snapshot.refreshing, snapshot.partial, notify]);
  R.useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  R.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onPaste = event => { if (pasteHandlerRef.current) pasteHandlerRef.current(event); };
    document.addEventListener('paste', onPaste); return () => document.removeEventListener('paste', onPaste);
  }, []);
  const menuSeqRef = R.useRef(0); const dialogSeqRef = R.useRef(0); const deleteSeqRef = R.useRef(0);
  const wrapRef = R.useRef(null);
  const pickerOrigin = R.useRef(null);
  const { listing, loading, pending, showProgress } = useDirectoryDisplay(R, snapshot);
  R.useLayoutEffect(() => { setMenu(null); setDragTarget(null); }, [snapshot.visit, snapshot.data, snapshot.filter, snapshot.showHidden, pending]);
  const intent = useDirectoryIntent(R, controller, settings?.['transfer.prefetch'] !== false);
  const searchBoxRef = R.useRef(null); const searchInputRef = R.useRef(null); const searchButtonRef = R.useRef(null); const wasSearchOpenRef = R.useRef(false);
  R.useLayoutEffect(() => controller?.subscribe(setSnapshot), [controller]);
  R.useLayoutEffect(() => {
    if (!controller || !locateRequest || locateRequest.sessionId !== sessionId || locateRequest.paneId !== paneKey) return;
    const abort = new AbortController();
    void controller.navigateSafe(locateRequest.path, {
      locate: true, signal: abort.signal,
      onError: () => notify?.(t('未找到所选路径或没有访问权限。'), 'error'),
    }).then(() => { if (!abort.signal.aborted) onLocated(locateRequest); });
    return () => abort.abort();
  }, [controller, sessionId, paneKey, locateRequest, onLocated]);
  const locale = documentFileLocale();
  R.useLayoutEffect(() => { controller?.setLocale(locale); setMenu(null); }, [controller, locale]);
  R.useEffect(() => {
    if (snapshot.searchOpen && !wasSearchOpenRef.current) { searchInputRef.current?.focus(); searchInputRef.current?.select?.(); }
    wasSearchOpenRef.current = Boolean(snapshot.searchOpen);
  }, [snapshot.searchOpen]);
  R.useEffect(() => {
    if (!controller || !snapshot.searchOpen) return undefined;
    const onPointerDown = event => { const box = searchBoxRef.current; if (box && box.contains(event.target)) return; controller.blurSearch(); };
    document.addEventListener('pointerdown', onPointerDown, true); return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [controller, snapshot.searchOpen, snapshot.searchText]);

  if (!controller) return h('div', { className: 'xd-tool xd-files' }, h('div', { className: 'sd-banner error', role: 'status' }, t("远端文件读取失败：缺少 SSH 会话")));
  const errorInfo = snapshot.error ? fileBrowserErrorMessage(snapshot.error) : null; const entries = (snapshot.data && snapshot.data.entries) || []; const visibleEntries = snapshot.visibleEntries || [];
  const selectedEntries = controller.selectedEntries(); const selectedEntry = selectedEntries.length === 1 ? selectedEntries[0] : null;
  const ready = !operation && canAct(snapshot) && !selectedEntries.some(entry => entry.pending);
  const actionable = () => ready && canAct(snapshot, controller.getSnapshot());
  const canDownload = canDownloadSelection(selectedEntries);
  const clearSelection = () => {
    controller.selectNames([], snapshot.activeName);
    wrapRef.current?.querySelector('tr[data-file-index][tabindex="0"]')?.focus();
  };
  const focusTransferAction = ref => setTimeout(() => (ref.current || moreButtonRef.current)?.focus(), 0);
  const closeSearchAndFocus = () => { controller.closeSearch(); setTimeout(() => searchButtonRef.current?.focus(), 0); };
  const onSearchKeyDown = event => {
    if (event.key === 'Enter') { event.preventDefault(); controller.submitSearch(); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSearchAndFocus(); }
  };
  const finishUploadIssue = (format, state = 'failed') => {
    if (mountedRef.current) setUploadNotice(() => ({ status: 'error', ...format() }));
    const { title, text } = format();
    const message = t('{0}：{1}', title, text);
    if (uploadRunRef.current) uploadRunRef.current.finish(state, message);
    notify(message, 'error');
  };
  const cancelChangedUpload = upload => {
    const reason = t('连接已断开，本次上传已取消。请重新连接后再试。');
    upload.finish('cancelled', reason);
    notify(t('上传已取消：{0}', reason), 'error');
  };
  const releaseUpload = expected => {
    if (expected && uploadRunRef.current?.owner !== expected) return;
    const advance = uploadRunRef.current?.advance;
    if (uploadRunRef.current) uploadRunRef.current.release();
    uploadRunRef.current = false; uploadOpRef.current = null;
    if (fileRef.current) fileRef.current.value = ''; if (folderRef.current) folderRef.current.value = '';
    if (mountedRef.current) { setBusy(''); setUploadActivity(null); setCancelBusy(false); setDragTarget(null); focusTransferAction(uploadButtonRef); }
    advance?.();
  };
  const cancelLocalUpload = () => {
    const op = uploadOpRef.current; if (!op || op.cancelRequested || op.phase === 'committing' || op.phase === 'accepted') return;
    op.cancelRequested = true; op.activity = { ...op.activity, phase: 'cancelling' };
    uploadRunRef.current.update({ state: 'cancelling', cancel: null });
    if (mountedRef.current) { setCancelBusy(true); setUploadActivity({ ...op.activity }); }
    op.controller.abort();
  };
  const cancelQueuedUpload = async () => { const id = (uploadOpRef.current && uploadOpRef.current.taskId) || (uploadProgress && uploadProgress.id); const current = uploadProgress; if (!id || !current || !['queued', 'running'].includes(current.state) || current.cancelRequested || cancelBusy) return; setCancelBusy(true); setUploadCancelError(null); try { await api('/transfers/cancel', { method: 'POST', body: { id } }); if (mountedRef.current) setUploadProgress(prev => prev && prev.id === id ? { ...prev, cancelRequested: true } : prev); } catch (err) { if (mountedRef.current) setUploadCancelError(() => t("取消请求未送达：{0}；任务可能仍在继续。", errorText(err))); } finally { if (mountedRef.current) setCancelBusy(false); } };
  const runStagedUpload = async (request, policy) => {
    const upload = uploadRunRef.current;
    if (!upload || uploadOpRef.current) return;
    if (!request || !controller.isActive() || controller.getSnapshot().disconnected || !Array.isArray(request.files)) {
      if (mountedRef.current) setConflictRequest(null);
      cancelChangedUpload(upload); releaseUpload(); return;
    }
    const files = request.files, dir = request.dir, manifest = request.manifest; const roots = Array.from(new Set([...(request.roots || []), ...((request.source && request.source.roots) || [])]));
    const op = { controller: new AbortController(), cancelRequested: false, stageId: null, phase: 'creating', taskId: null, path: '', activity: { phase: 'creating', index: 0, total: files.length, path: '', sentBytes: 0, totalBytes: Number(request.source && request.source.totalBytes) || 0 } }; uploadOpRef.current = op;
    upload.update({ state: 'creating', review: null, cancel: cancelLocalUpload });
    if (mountedRef.current) { setConflictRequest(null); setUploadNotice(null); setUploadProgress(null); setUploadCancelError(null); setCancelBusy(false); setBusy('staging'); setUploadActivity({ ...op.activity }); }
    const syncActivity = patch => {
      op.activity = { ...op.activity, ...patch };
      upload.update({ state: op.activity.phase, transferred: op.activity.sentBytes, cancel: op.activity.phase === 'writing' ? cancelLocalUpload : null });
      if (mountedRef.current) setUploadActivity({ ...op.activity });
    };
    let stage = null, committed = false, commitAttempted = false, aborted = false, abortError = null;
    try {
      const created = await api('/transfers/upload-stage', { method: 'POST', body: { sessionId, remoteDir: dir, manifest, ...(policy ? { conflictPolicy: policy } : {}) } });
      stage = created && created.stage; if (!stage || !stage.id) throw Object.assign(new Error(t("服务器未返回上传暂存标识")), { code: 'STAGE_RESPONSE_INVALID' }); op.stageId = stage.id;
      if (op.cancelRequested) throw Object.assign(new Error(t("上传已在提交前取消")), { code: 'LOCAL_UPLOAD_CANCELLED' });
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]; if (op.cancelRequested) throw Object.assign(new Error(t("上传已在提交前取消")), { code: 'LOCAL_UPLOAD_CANCELLED' });
        op.path = file.path; syncActivity({ phase: 'writing', index: index + 1, path: file.path });
        await api('/transfers/upload-stage/file?stageId=' + encodeURIComponent(stage.id) + '&path=' + encodeURIComponent(file.path), { method: 'PUT', rawBody: file.file, headers: { 'Content-Type': 'application/octet-stream' }, signal: op.controller.signal });
        syncActivity({ sentBytes: op.activity.sentBytes + Number(file.size || 0) });
      }
      if (op.cancelRequested) throw Object.assign(new Error(t("上传已在提交前取消")), { code: 'LOCAL_UPLOAD_CANCELLED' });
      op.phase = 'committing'; syncActivity({ phase: 'committing', path: '' }); if (mountedRef.current) setBusy('uploading');
      commitAttempted = true;
      const result = await api('/transfers/upload-stage/commit', { method: 'POST', body: { stageId: stage.id, ...(policy ? { conflictPolicy: policy } : {}) } });
      committed = true; op.phase = 'accepted'; op.activity = { ...op.activity, phase: 'accepted' }; const transfer = result && (result.transfer || (Array.isArray(result.transfers) && result.transfers[0])); if (!transfer || !transfer.id) throw Object.assign(new Error(t("服务器未返回传输任务")), { code: 'TRANSFER_RESPONSE_INVALID' });
      upload.accept(transfer);
      op.taskId = transfer.id; if (mountedRef.current) { setUploadActivity({ ...op.activity }); setUploadProgress(transfer); }
      try { notify(policy === 'skip' ? t("已确认跳过同名文件；其余可传输项目已加入队列。") : policy === 'overwrite' ? t("已确认覆盖同名文件并合并文件夹；上传已加入队列。") : t("上传已加入队列；将按当前冲突状态执行。"), ''); } catch { /* a presentation notification never changes an accepted transfer */ }
      let latest = transfer;
      while (!TRANSFER_TERMINAL.has(latest.state)) {
        await new Promise(resolve => setTimeout(resolve, 80)); const listed = await api('/transfers/list'); const next = (listed.transfers || []).find(item => item.id === transfer.id);
        if (!next) throw Object.assign(new Error(t("传输队列中找不到刚提交的任务")), { code: 'TRANSFER_NOT_FOUND' }); latest = next;
        if (mountedRef.current) setUploadProgress(prev => ({ ...latest, cancelRequested: Boolean(latest.cancelRequested || (prev && prev.id === latest.id && prev.cancelRequested)) }));
      }
      if (mountedRef.current) { const notice = uploadResultNotice(latest); setUploadNotice(() => uploadResultNotice(latest)); if (notice.status === 'failed') notify(t("上传失败或部分失败：{0}", notice.text), 'error'); else if (notice.status === 'cancelled') notify(t("上传已取消：{0}", notice.text), ''); }
      try { await controller.afterUpload({ dir, roots }); } catch { /* the terminal status remains valid if refreshing the directory fails */ }
    } catch (err) {
      if (stage && !committed) { try { await api('/transfers/upload-stage/abort', { method: 'POST', body: { stageId: stage.id } }); aborted = true; } catch (cleanupError) { abortError = cleanupError; } }
      if (commitAttempted || committed) {
        if (aborted) finishUploadIssue(() => ({ title: t("上传未提交"), text: t("服务器已确认本次暂存未提交，传输任务未入队，也未修改远端目标。提交时未能完成：{0}。", errorText(err)) }));
        else { finishUploadIssue(() => ({ title: t("上传提交结果未知"), text: t("无法确认提交是否已被服务器接受：{0}。可能已在传输队列中；请到传输页核对，系统不会自动重复提交。", errorText(err)) }), 'uncertain'); void controller.refresh(); }
      } else if (op.cancelRequested && (aborted || (err && err.code === 'LOCAL_UPLOAD_CANCELLED' && !stage))) {
        const cancelled = () => ({ status: 'cancelled', title: t("上传已取消"), text: aborted ? t("本次私有暂存已丢弃；没有提交传输任务，也没有修改远端目标。") : t("本次上传已取消，没有提交传输任务，也没有修改远端目标。"), failures: [] });
        upload.finish('cancelled', cancelled().text);
        if (mountedRef.current) setUploadNotice(cancelled); notify(t("上传已取消：{0}", cancelled().text), '');
      } else if (op.cancelRequested) { finishUploadIssue(() => ({ title: t("上传取消，暂存清理未确认"), text: t("已停止读取本机文件，但服务器未确认清理本次私有暂存") + (abortError ? t("：{0}", errorText(abortError)) : '') + t("。传输任务未提交，远端目标未修改；请核对服务状态后再试。") })); }
      else if (aborted) { finishUploadIssue(() => ({ title: t("无法完整读取本机文件，上传未提交"), text: (op.path ? t("读取或发送「{0}」失败：", op.path) : t("上传暂存失败：")) + errorText(err) + t("。文件可能不可读、已移动、发生变化，或本机连接中断。服务器已清理本次暂存，未提交传输任务，未修改远端目标。") })); }
      else { finishUploadIssue(() => ({ title: t("上传未完成，暂存清理未确认"), text: (op.path ? t("读取或发送「{0}」失败：", op.path) : t("上传暂存失败：")) + errorText(err) + (abortError ? t("；清理也失败：{0}", errorText(abortError)) : '') + t("。传输任务未提交，远端目标未修改；本次暂存可能仍留在私有目录，请核对服务状态后再试。") })); }
    } finally {
      if (uploadOpRef.current === op) uploadOpRef.current = null; releaseUpload();
    }
  };
  const prepareUpload = async (dir, captured, upload, advance) => {
    uploadRunRef.current = { ...upload, advance, owner: upload };
    let keepLock = false, handedOff = false;
    upload.update({ state: 'reading', cancel: null });
    if (mountedRef.current) { setBusy('reading'); setUploadNotice(null); setUploadProgress(null); setUploadCancelError(null); setUploadActivity(null); }
    try {
      if (!controller.isActive() || controller.getSnapshot().disconnected) return cancelChangedUpload(upload);
      let source; try { const result = await captured; if (result.error) throw result.error; source = result.source; }
      catch (err) {
        if (err && (err.name === 'AbortError' || err.code === 'SOURCE_PICK_CANCELLED')) return upload.finish('cancelled', t('本次上传已取消，没有提交传输任务，也没有修改远端目标。'));
        finishUploadIssue(() => ({ title: t('无法读取上传源'), text: errorText(err) })); return;
      }
      if (!source || !Array.isArray(source.manifest) || !source.manifest.length) return upload.finish('cancelled', t('本次上传已取消，没有提交传输任务，也没有修改远端目标。'));
      upload.update({ state: 'checking', name: source.roots?.[0] || source.manifest[0].path, size: source.totalBytes });
      if (!controller.isActive() || controller.getSnapshot().disconnected) return cancelChangedUpload(upload);
      const manifest = source.manifest; if (mountedRef.current) setBusy('checking'); let preview;
      try { preview = await api('/transfers/conflicts', { method: 'POST', body: { sessionId, direction: 'upload', remoteDir: dir, manifest } }); }
      catch (err) { finishUploadIssue(() => ({ title: t("上传前检查失败"), text: t("未能读取当前目标以检查冲突：{0}。未发送任何暂存或写入请求，也未加入队列。", errorText(err)) })); return; }
      if (!controller.isActive() || controller.getSnapshot().disconnected) return cancelChangedUpload(upload);
      const conflicts = Array.from((preview && preview.conflicts) || []); const skipConfirmation = Boolean(settings && settings['transfer.confirmOverwrite'] === false);
      const request = { source, files: source.files, roots: source.roots, dir, manifest, conflicts, direction: 'upload' };
      if (preview && preview.hasConflicts && conflicts.length && !skipConfirmation) {
        // The same explicit decision remains available on Transfers after leaving Files.
        keepLock = true;
        upload.update({ state: 'review', review: { conflicts, production: environmentKey === 'prod', sessionName,
          onChoose: policy => uploadRunRef.current?.owner === upload ? runStagedUpload(request, policy) : undefined,
          onCancel: () => { if (uploadRunRef.current?.owner === upload) cancelUploadDecision(); } } });
        if (mountedRef.current) { setConflictRequest(request); setBusy(''); }
        else notify(t('发现同名项目：选择处理方式'), '');
        return;
      }
      handedOff = true; await runStagedUpload(request, skipConfirmation ? 'overwrite' : undefined);
    } finally { if (!keepLock && !handedOff) releaseUpload(); }
  };
  const inbox = transferQueue(api).uploadInbox(controller);
  const beginUpload = (targetDir, collect, origin = snapshot) => {
    const dir = captureUploadTarget(origin, controller.getSnapshot(), targetDir);
    if (!dir || !controller.isActive()) { notify(t('目标目录尚未就绪，请等目录加载完成后再拖入。'), 'error'); return; }
    if (inbox.full) { notify(t('已有 16 批上传正在处理或等待，请稍后再拖入。'), 'error'); return; }
    const upload = transferQueue(api).beginUpload(sessionId, dir);
    const waiting = inbox.busy;
    if (waiting) upload.update({ state: 'queued' });
    const job = inbox.submit({
      capture: () => {
        // collect runs in the drop event stack; only its result may wait in FIFO.
        const source = collect();
        return Promise.resolve(source).then(value => {
          if (value?.manifest?.length) upload.update({ name: value.roots?.[0] || value.manifest[0].path, size: value.totalBytes });
          return value;
        });
      },
      start: (captured, advance) => prepareUpload(dir, captured, upload, advance),
      onCancel: () => upload.finish('cancelled', t('已取消等待中的上传，未写入远端。')),
      onError: error => { upload.finish('failed', errorText(error)); releaseUpload(upload); },
    });
    if (waiting) {
      upload.update({ cancel: () => job.cancel() });
      notify(t('已接收上传，排队等待 → {0}。可到传输页查看或取消。', dir), '');
    }
    return job.done;
  };
  const cancelUploadDecision = () => {
    if (mountedRef.current) setConflictRequest(null);
    const reason = t('已取消上传：没有暂存或写入任何内容，也没有加入传输队列。');
    if (uploadRunRef.current) uploadRunRef.current.finish('cancelled', reason);
    releaseUpload(); notify(reason, '');
  };
  const uploadFiles = selected => {
    const origin = pickerOrigin.current;
    pickerOrigin.current = null;
    return beginUpload(null, () => collectSelectedFiles(selected), origin || snapshot);
  };
  const pickUpload = input => { if (input && !uploadUnavailable() && actionable()) { pickerOrigin.current = snapshot; input.click(); } };
  const chooseUploadFiles = () => pickUpload(fileRef.current);
  const chooseUploadFolder = () => { if (uploadUnavailable()) return; if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') { void beginUpload(null, async () => { let handle; try { handle = await window.showDirectoryPicker({ mode: 'read' }); } catch (error) { if (error && error.name === 'AbortError') return null; throw error; } return collectDirectoryHandle(handle); }); } else pickUpload(folderRef.current); };
  const pasteUpload = targetDir => { if (uploadUnavailable()) return; const clipboard = typeof navigator !== 'undefined' && navigator.clipboard; if (!clipboard || typeof clipboard.read !== 'function') { finishUploadIssue(() => ({ title: t("无法读取剪贴板中的文件"), text: t("当前浏览器不提供读取剪贴板文件的接口。请复制文件后，在文件表按 Ctrl+V 或用上传按钮选择文件。") })); return; } return beginUpload(targetDir || null, async () => { let items; try { items = await clipboard.read(); } catch (cause) { throw Object.assign(new Error(t("浏览器未允许读取剪贴板文件（{0}）。请允许剪贴板访问，或复制文件后在文件表按 Ctrl+V。", errorText(cause))), { code: 'CLIPBOARD_READ_FAILED', cause }); } return collectClipboardItems(items); }); };
  const notifyDownloadProblem = (title, text) => { if (mountedRef.current) notify(t("{0}：{1}", title, text), 'error'); };
  const enqueueDownloadItems = async (items, destinationDir, policy) => {
    const added = []; let failure = null;
    for (const item of items) {
      try {
        const body = { sessionId, remotePath: item.remotePath, destinationDir, requiresPolicy: false }; if (policy) body.conflictPolicy = policy;
        const result = await api('/transfers/download', { method: 'POST', body }); const transfer = result && (result.transfer || (result.transfers && result.transfers[0])); if (!transfer || !transfer.id) throw Object.assign(new Error(t("服务器未返回下载任务")), { code: 'TRANSFER_RESPONSE_INVALID' }); added.push(item.name);
      } catch (err) { failure = err; break; }
    }
    if (failure && added.length) notifyDownloadProblem(t("下载仅部分加入队列"), t("已按顺序加入 {0} 项；其余项目未加入：{1}。已入队任务保留，不会自动撤回。请到传输页核对结果，未入队项目需重新发起下载。", added.length, errorText(failure)));
    else if (failure) notifyDownloadProblem(t("下载未加入队列"), errorText(failure) + t("。未创建下载文件或文件夹。"));
    else notify(t("已加入下载队列：{0} 项 → {1}。", added.length, destinationDir) + (policy === 'overwrite' ? t("已确认覆盖（同名文件夹合并、类型不符仍失败）。") : policy === 'skip' ? t("已确认跳过同名文件（文件夹合并、类型不符仍失败）。") : t("将按当前目标执行。")) + t("完成后可到传输页打开或定位本机文件。"), '');
  };
  const queueDownloadItems = async (items, destinationDir) => {
    const conflicts = [];
    try {
      for (const item of items) {
        const preview = await api('/transfers/conflicts', { method: 'POST', body: { sessionId, direction: 'download', remotePath: item.remotePath, destinationDir } });
        for (const conflict of Array.from((preview && preview.conflicts) || [])) conflicts.push(conflict);
      }
    } catch (err) { notifyDownloadProblem(t("下载前冲突检查失败"), errorText(err) + t("。未加入任何下载任务，未写入本机目标。")); return; }
    if (!mountedRef.current || !actionable()) return;
    if (conflicts.length && (!settings || settings['transfer.confirmOverwrite'] !== false)) {
      setDownloadConflicts({ origin: snapshot, items, destinationDir, conflicts, direction: 'download' }); return;
    }
    await enqueueDownloadItems(items, destinationDir, conflicts.length ? 'overwrite' : undefined);
  };
  const startDownload = async (items, mode = 'standard') => {
    if (downloadLockRef.current || !items.length) return; downloadLockRef.current = true; setDownloadBusy(true);
    try {
      const answer = await api('/transfers/preferences'); const preferences = (answer && answer.preferences) || {}; const directory = typeof preferences.directory === 'string' ? preferences.directory : '';
      if (!mountedRef.current || !actionable()) return;
      if (mode === 'choose' || preferences.askDownloadLocation) { if (mountedRef.current) setDownloadPicker({ origin: snapshot, items, initialPath: directory }); return; }
      if (!directory) throw Object.assign(new Error(t("服务器未解析默认下载目录")), { code: 'DOWNLOAD_DIRECTORY_UNAVAILABLE' });
      await queueDownloadItems(items, directory);
    } catch (err) { notifyDownloadProblem(t("无法开始下载"), errorText(err) + t("。未加入下载队列。")); }
    finally { downloadLockRef.current = false; if (mountedRef.current) setDownloadBusy(false); }
  };
  const downloadSelected = (mode = 'standard') => {
    if (downloadBusy || downloadPicker || downloadConflicts || !actionable()) return;
    const entries = controller.selectedEntries(); if (!canDownloadSelection(entries)) return;
    const dir = currentDir(); const items = entries.map(entry => ({ name: entry.name, type: entry.type || 'file', remotePath: joinRemotePath(dir, entry.name) })); void startDownload(items, mode);
  };
  const downloadDirectoryFromTree = (path, mode) => { if (!path || path === '/' || downloadBusy || downloadPicker || downloadConflicts) return; const name = path.slice(path.lastIndexOf('/') + 1); void startDownload([{ name, type: 'directory', remotePath: path }], mode); };
  const chooseDownloadDestination = destinationDir => { const pending = downloadPicker; if (!pending) return; setDownloadPicker(null); if (!canAct(pending.origin, controller.getSnapshot()) || downloadLockRef.current) return; downloadLockRef.current = true; setDownloadBusy(true); void (async () => { try { await queueDownloadItems(pending.items, String(destinationDir)); } finally { downloadLockRef.current = false; if (mountedRef.current) setDownloadBusy(false); } })(); };
  const cancelDownloadDestination = () => { setDownloadPicker(null); focusTransferAction(downloadButtonRef); notify(t("已取消下载：未加入队列，未创建任何下载文件、文件夹或目标目录。"), ''); };
  const chooseDownloadConflict = policy => { const pending = downloadConflicts; setDownloadConflicts(null); if (!pending || !canAct(pending.origin, controller.getSnapshot()) || downloadLockRef.current) return; downloadLockRef.current = true; setDownloadBusy(true); void (async () => { try { await enqueueDownloadItems(pending.items, pending.destinationDir, policy); } finally { downloadLockRef.current = false; if (mountedRef.current) setDownloadBusy(false); } })(); };
  const cancelDownloadConflict = () => { setDownloadConflicts(null); notify(t("已取消下载：未覆盖、合并或跳过任何本机目标，未加入队列，也未创建下载文件或文件夹。"), ''); focusTransferAction(downloadButtonRef); };
  const currentDir = () => { const now = controller.getSnapshot(); return (now.data && now.data.path) || now.path || '/'; };
  const closeMenu = restoreFocus => { const trigger = menu && menu.trigger; setMenu(null); if (restoreFocus) setTimeout(() => { if (trigger && trigger.isConnected) trigger.focus?.(); }, 0); };
  const uploadUnavailable = () => Boolean(uploadRunRef.current || ['reading', 'checking', 'staging', 'uploading'].includes(busy) || downloadBusy || downloadPicker || downloadConflicts || !ready || conflictRequest || view || entryDialog || deleteJob);
  const uploadUnavailableReason = () => t("当前有目录加载、上传、下载、连接暂不可用或对话框/确认操作正在进行，请稍后重试");
  const hasFilePayload = event => { const dt = event && event.dataTransfer; return Boolean(dt && (Array.from(dt.types || []).includes('Files') || Array.from(dt.items || []).some(item => item.kind === 'file') || dt.files?.length)); };
  const externalDropReason = event => {
    if (event?.target?.closest?.('[role="dialog"], [role="alertdialog"], .sd-overlay2, .xd-context-menu, .xd-places-panel') ||
        menu || view || operation || entryDialog || deleteJob || downloadPicker || downloadConflicts || conflictRequest || editor.confirm || rename) {
      return t('请先关闭菜单、编辑或确认窗口，再拖入文件。');
    }
    if (!controller.isActive() || controller.getSnapshot().disconnected) return t('连接已断开，请重新连接后再拖入。');
    if (!captureUploadTarget(snapshot, controller.getSnapshot())) return t('目标目录尚未就绪，请等目录加载完成后再拖入。');
    if (inbox.full) return t('已有 16 批上传正在处理或等待，请稍后再拖入。');
    return '';
  };
  const remoteDrop = (event, destination) => {
    if (!acceptsPathDrag(event, sessionId, paneKey)) return false;
    setDragTarget(null);
    const source = takeMoveDrop(event, sessionId, paneKey);
    if (!source || !destination || destination === source.dir || uploadUnavailable()) return true;
    const job = planDrop(source, controller.getSnapshot(), destination);
    if (job) setOperation(job); else notify?.(t('拖动期间文件列表已变化，请重新选择。'), 'error');
    return true;
  };
  const remoteOver = (event, destination) => {
    if (!acceptsPathDrag(event, sessionId, paneKey)) return false;
    event.preventDefault(); event.stopPropagation();
    const active = !uploadUnavailable() && destination && destination !== currentDir();
    event.dataTransfer.dropEffect = active ? 'move' : 'none';
    setDragTarget(active ? destination : null);
    return true;
  };
  const moveTarget = path => ({
    onDragOver: event => acceptDrag(event, path), onDragLeave: event => leaveDrag(event, path),
    onDrop: event => dropUpload(event, path),
    'data-move-target': path && dragTarget === path || undefined,
  });
  const acceptDrag = (event, path) => {
    if (remoteOver(event, path)) return;
    if (!hasFilePayload(event)) return; event.preventDefault(); event.stopPropagation();
    const reason = externalDropReason(event); setDropIssue(reason);
    if (reason) { if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'; setDragTarget(null); return; }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; setDragTarget(previous => previous === path ? previous : path);
  };
  const leaveDrag = (event, path) => { if (event.currentTarget.contains(event.relatedTarget)) return; setDragTarget(previous => path === undefined || previous === path ? null : previous); };
  const dropUpload = (event, targetDir) => {
    if (remoteDrop(event, targetDir)) return;
    if (!hasFilePayload(event)) return; event.preventDefault(); event.stopPropagation(); const dt = event.dataTransfer; setDragTarget(null);
    const reason = externalDropReason(event); setDropIssue(reason);
    if (reason) { notify(reason, 'error'); return; }
    return beginUpload(targetDir || null, () => collectDataTransfer(dt));
  };
  pasteHandlerRef.current = event => {
    if (!event || event.defaultPrevented || view || menu || entryDialog || deleteJob || conflictRequest) return; const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) || (target && typeof target.closest === 'function' && target.closest('[role="dialog"],[role="alertdialog"]'))) return;
    const dt = event.clipboardData; if (!dt || (!Array.from(dt.types || []).includes('Files') && !(dt.files && dt.files.length))) return;
    event.preventDefault(); if (uploadUnavailable()) return; void beginUpload(null, () => collectDataTransfer(dt));
  };
  const viewable = entry => entry?.type === 'file' && !entry.pending;
  const openView = entry => {
    if (actionable() && viewable(entry)) setView({ controller, path: joinRemotePath(currentDir(), entry.name) });
  };
  const externalEditorPath = entry => joinRemotePath(currentDir(), entry && entry.name);
  const editorByPath = editor.byPath;
  const openExternalEditor = entry => {
    if (!actionable() || entry?.pending) return;
    const reason = externalEditorOpenBlockReason([entry]);
    if (reason) { notify(t("无法用外部编辑器打开：{0}。未创建临时副本。", reason), 'error'); return; }
    void editor.open({ remotePath: externalEditorPath(entry) });
  };
  const editorLimit = t("仅支持不超过 2 MiB、全文无 NUL 的有效 UTF-8 普通文件。宿主会重新核验。");
  const editorHint = editorLimit + t("把该远端文件读入运行 ShellDock 的宿主电脑私有本地副本（不是浏览器设备），用外部编辑器打开并开始监看；启动成功不表示已回传，保存后会尝试自动回传原路径，冲突或失败时本地副本保留");
  const editBlocked = editRestriction || externalEditorOpenBlockReason(selectedEntries);
  const createActions = () => [{ id: 'create-directory', label: t("新建文件夹") }, { id: 'create-file', label: t("新建文件") }];
  const openCreateMenu = event => {
    if (!actionable()) return;
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    setMenu({ key: ++menuSeqRef.current, kind: 'table', items: createActions(), x: rect.left, y: rect.bottom, trigger });
  };
  const startPathDrag = (event, paths, names) => {
    if (!actionable()) return event.preventDefault();
    if (names?.length > 128) { event.preventDefault(); notify?.(t('一次最多处理 128 项'), 'error'); return; }
    const source = names ? { names, visit: snapshot.visit, dir: currentDir(), data: snapshot.data } : null;
    if (beginPathDrag(event, sessionId, paneKey, paths, source)) return;
    event.preventDefault();
    notify?.(t('路径含控制字符或过长，无法安全插入。'), 'error');
  };
  const runPathAction = async (id, paths) => {
    if (id === 'copy-path') {
      try { await navigator.clipboard.writeText(paths.join('\n')); notify?.(t('已复制绝对路径。')); }
      catch { notify?.(t('无法写入剪贴板。'), 'error'); }
      return;
    }
    const enterDirectory = id === 'cd-path';
    let text;
    try { text = pathDraft(paths, enterDirectory); }
    catch { notify?.(t('路径含控制字符或过长，无法安全插入。'), 'error'); return; }
    onInsert(text, { sessionId, paneId: paneKey, enterDirectory });
  };
  const exploreActions = (folder = true) => [
    { id: 'scan', label: t('搜索名称或路径') },
    { id: 'hidden', label: snapshot.showHidden ? t('隐藏点文件') : t('显示点文件') },
    ...(folder ? [{ id: 'size', label: t('统计目录大小') }] : []),
  ];
  const operationActions = selected => {
    const items = [];
    if (selected.length === 1 && ['file', 'directory'].includes(selected[0].type)) items.push({ id: 'chmod', label: t('修改权限') });
    const limit = selected.length > 128 ? { disabled: true, reason: t('一次最多处理 128 项') } : {};
    if (selected.length > 1) items.push({ id: 'rename-many', label: t('批量改名'), ...limit });
    if (selected.length) items.push({ id: 'move', label: t('移动到…'), ...limit });
    return items;
  };
  const openTableMenu = (event, entry) => {
    event.preventDefault(); event.stopPropagation(); if (!actionable() || entry?.pending) return;
    const selectedBefore = controller.getSnapshot().selectedNames || [];
    if (entry && !selectedBefore.includes(entry.name)) controller.clickEntry(entry);
    const selected = controller.selectedEntries(); const uploadBlocked = uploadUnavailable(); const uploadReason = uploadBlocked ? uploadUnavailableReason() : '';
    const link = externalEditorLinkSelection(selected, currentDir());
    const items = createActions();
    items.push(...exploreActions(!selected.length || (selected.length === 1 && selected[0].type === 'directory')), ...operationActions(selected));
    // The selection toolbar replaces Upload and New; keep both available from More.
    if (!entry && selected.length) items.push(
      { id: 'upload-files', label: t("上传文件…"), disabled: uploadBlocked, reason: uploadReason },
      { id: 'upload-folder', label: t("上传文件夹…"), disabled: uploadBlocked, reason: uploadReason });
    items.push({ id: 'paste', label: t("粘贴"), disabled: uploadBlocked, reason: uploadReason });
    const paths = pathActions(currentDir(), selected);
    items.push(...paths.items);
    if (selected.length === 1 && viewable(selected[0])) items.push({ id: 'view', label: t('只读查看') });
    if (selected.length > 0) {
      const reason = externalEditorOpenBlockReason(selected);
      const editorReason = editRestriction || reason || (editor.busy ? t("另有外部编辑操作正在进行，请稍后再试") : '');
      items.push({ id: 'external-edit', label: t("用外部编辑器打开"), disabled: Boolean(editorReason), title: editorReason || editorHint, ...(editorReason ? { reason: editorReason } : {}) });
    }
    if (link && !editRestriction) items.push({ id: 'external-edit-target', label: t("编辑链接目标：{0}", link.linkTarget), disabled: Boolean(editor.busy), title: editorLimit + t("用外部编辑器打开并回传到链接目标「{0}」，不替换链接本身", link.linkTarget) });
    if (selected.length === 1) items.push({ id: 'rename', label: t("重命名") });
    if (selected.length > 0) { const valid = canDownloadSelection(selected); const invalidReason = valid ? '' : t("仅可下载未失效的普通文件或文件夹，所选项目包含失效链接或其他类型"); const downloadBlocked = valid ? {} : { disabled: true, reason: invalidReason, title: t("下载（不可用：{0}）", invalidReason) }; items.push({ id: 'download', label: t("下载"), ...downloadBlocked }, { id: 'download-to', label: t("下载到…"), ...downloadBlocked }, { id: 'delete', label: t("删除"), danger: true }); }
    const rect = !entry && event.currentTarget.getBoundingClientRect();
    setMenu({ key: ++menuSeqRef.current, kind: 'table', selection: true, x: rect ? rect.left : event.clientX, y: rect ? rect.bottom : event.clientY, items, paths: paths.paths, link, trigger: event.currentTarget });
  };
  const openTreeMenu = (event, item) => {
    event.preventDefault(); event.stopPropagation(); if (!actionable()) return;
    const path = item.path; const uploadBlocked = uploadUnavailable(); const uploadReason = uploadBlocked ? uploadUnavailableReason() : ''; const items = [...createActions(), { id: 'paste', label: t("粘贴"), disabled: uploadBlocked, ...(uploadBlocked ? { reason: uploadReason, title: t("粘贴（不可用：{0}）", uploadReason) } : {}) }];
    const paths = pathActions(path, []);
    items.push(...paths.items);
    items.push(...exploreActions());
    if (path !== '/') items.push(...operationActions([{ type: 'directory' }]));
    if (path !== '/') items.push({ id: 'download', label: t("下载文件夹") }, { id: 'download-to', label: t("下载文件夹到…") }, { id: 'rename', label: t("重命名") }, { id: 'delete', label: t("删除"), danger: true });
    setMenu({ key: ++menuSeqRef.current, kind: 'tree', targetPath: path, x: event.clientX, y: event.clientY, items, paths: paths.paths, trigger: event.currentTarget });
  };
  const openCurrentDirMenu = event => {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('tr[data-file-name],button,input,a,select,textarea,[role="dialog"],[role="alertdialog"]')) return;
    if (!actionable()) return;
    event.preventDefault(); event.stopPropagation();
    const uploadBlocked = uploadUnavailable(); const uploadReason = uploadBlocked ? uploadUnavailableReason() : '';
    const paths = pathActions(currentDir(), []);
    setMenu({ key: ++menuSeqRef.current, kind: 'table', paths: paths.paths, items: [...createActions(), ...exploreActions(), ...paths.items, { id: 'paste', label: t("粘贴"), disabled: uploadBlocked, ...(uploadBlocked ? { reason: uploadReason, title: t("粘贴（不可用：{0}）", uploadReason) } : {}) }], x: event.clientX, y: event.clientY, trigger: event.currentTarget });
  };
  const openUploadMenu = event => {
    event.preventDefault(); event.stopPropagation(); if (!actionable()) return;
    const unavailable = uploadUnavailable(); const reason = unavailable ? uploadUnavailableReason() : '';
    const item = (id, label) => ({ id, label, disabled: unavailable, ...(unavailable ? { reason, title: t("{0}（不可用：{1}）", label, reason) } : {}) });
    setMenu({ key: ++menuSeqRef.current, kind: 'upload', items: [item('upload-files', t("上传文件…")), item('upload-folder', t("上传文件夹…")), item('paste', t("粘贴"))], x: event.clientX, y: event.clientY, trigger: event.currentTarget });
  };
  const openRenameForEntry = entry => {
    if (!actionable() || uploadUnavailable() || entry.pending) return;
    controller.selectNames([entry.name], entry.name);
    const dir = currentDir(); setEntryDialog({ origin: snapshot, key: ++dialogSeqRef.current, mode: 'rename', source: 'table', dir, oldName: entry.name, type: entry.type || 'file' });
  };
  const requestTableDelete = (selected, dir) => {
    if (!selected.length) return; setDeleteNotice(null);
    setDeleteJob({ origin: snapshot, key: ++deleteSeqRef.current, source: 'table', dir, names: selected.map(entry => entry.name), rootPaths: selected.map(entry => joinRemotePath(dir, entry.name)), includesDirectory: selected.some(entry => entry.type === 'directory'), includesSymlink: selected.some(entry => entry.type === 'symlink'), targets: selected.map(entry => ({ name: entry.name, type: entry.type || 'file' })) });
  };
  const handleMenuAction = id => {
    const activeMenu = menu; if (!activeMenu || !actionable()) return; setMenu(null); const dir = currentDir();
    if (id === 'hidden') { controller.setShowHidden(!snapshot.showHidden); return; }
    if (id === 'scan' || id === 'size') {
      const selected = controller.selectedEntries();
      const folder = id === 'size' && activeMenu.selection && selected.length === 1 && selected[0].type === 'directory';
      const path = activeMenu.targetPath || (folder ? joinRemotePath(dir, selected[0].name) : dir);
      setOperation({ kind: id === 'size' ? 'size' : 'search', path, showHidden: snapshot.showHidden }); return;
    }
    if (['chmod', 'move', 'rename-many'].includes(id)) {
      const path = activeMenu.targetPath;
      const names = path ? [path.slice(path.lastIndexOf('/') + 1)] : controller.selectedEntries().map(item => item.name);
      if (!names.length || names.length > 128 || path === '/') return;
      setOperation({ kind: id === 'rename-many' ? 'rename' : id, dir: path ? remoteParent(path) : dir, names }); return;
    }
    if (['copy-path', 'insert-path', 'cd-path'].includes(id)) { void runPathAction(id, activeMenu.paths); return; }
    if (id === 'upload-files') { chooseUploadFiles(); return; }
    if (id === 'upload-folder') { chooseUploadFolder(); return; }
    if (id === 'paste') { void pasteUpload(activeMenu.kind === 'tree' ? activeMenu.targetPath : null); return; }
    if (id === 'view') {
      const selected = controller.selectedEntries();
      if (selected.length === 1) openView(selected[0]);
      return;
    }
    if (id === 'external-edit-target') {
      const link = externalEditorLinkSelection(controller.selectedEntries(), dir);
      if (!link || link.remotePath !== activeMenu.link?.remotePath || link.linkTarget !== activeMenu.link.linkTarget) {
        notify(t("链接或选中项目已变化，请重新核对目标。"), 'error'); return;
      }
      void editor.open(link); return;
    }
    if (id === 'external-edit') {
      const selected = controller.selectedEntries(); const reason = externalEditorOpenBlockReason(selected);
      if (reason) { notify(t("无法用外部编辑器打开：{0}。未创建临时副本。", reason), 'error'); return; }
      void openExternalEditor(selected[0]); return;
    }
    if (id === 'download' || id === 'download-to') {
      const mode = id === 'download-to' ? 'choose' : 'standard';
      if (activeMenu.kind === 'tree') downloadDirectoryFromTree(activeMenu.targetPath, mode); else downloadSelected(mode);
      return;
    }
    if (id === 'create-directory' || id === 'create-file') {
      const targetDir = activeMenu.kind === 'tree' ? activeMenu.targetPath : dir;
      setEntryDialog({ origin: snapshot, key: ++dialogSeqRef.current, mode: id === 'create-directory' ? 'create-dir' : 'create-file', source: activeMenu.kind, dir: targetDir }); return;
    }
    if (id === 'rename') {
      if (activeMenu.kind === 'table') { const selected = controller.selectedEntries(); if (selected.length === 1) openRenameForEntry(selected[0]); return; }
      const targetPath = activeMenu.targetPath; if (!targetPath || targetPath === '/') return;
      setEntryDialog({ origin: snapshot, key: ++dialogSeqRef.current, mode: 'rename', source: 'tree', dir: remoteParent(targetPath), oldName: targetPath.slice(targetPath.lastIndexOf('/') + 1), type: 'directory' }); return;
    }
    if (id === 'delete') {
      if (activeMenu.kind === 'table') { requestTableDelete(controller.selectedEntries(), dir); return; }
      const targetPath = activeMenu.targetPath; if (!targetPath || targetPath === '/') return; const name = targetPath.slice(targetPath.lastIndexOf('/') + 1);
      setDeleteNotice(null); setDeleteJob({ origin: snapshot, key: ++deleteSeqRef.current, source: 'tree', dir: remoteParent(targetPath), names: [name], rootPaths: [targetPath], includesDirectory: true, includesSymlink: false, targets: [{ name, type: 'directory' }] });
    }
  };
  const onTableKeyDown = event => {
    if (!currentListing(snapshot, controller.getSnapshot()) || event.defaultPrevented || menu || entryDialog || deleteJob) return; const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (event.key === 'Escape' && selectedEntries.length) { event.preventDefault(); event.stopPropagation(); clearSelection(); return; }
    if (!actionable()) return;
    if (event.key === 'F2') { if (selectedEntries.length === 1) { event.preventDefault(); openRenameForEntry(selectedEntries[0]); } else if (selectedEntries.length > 1 && selectedEntries.length <= 128) { event.preventDefault(); setOperation({ kind: 'rename', dir: currentDir(), names: selectedEntries.map(item => item.name) }); } return; }
    if ((event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.altKey) || (event.key === 'Backspace' && event.metaKey && !event.ctrlKey && !event.altKey)) { if (selectedEntries.length > 0) { event.preventDefault(); requestTableDelete(selectedEntries, currentDir()); } }
  };
  const onEntryDone = message => { setEntryDialog(previous => previous?.key === entryDialog?.key ? null : previous); if (message) notify(message, ''); };
  const rename = entryDialog?.mode === 'rename' ? entryDialog : null;
  const renameEditor = rename ? h(InlineRename, { key: rename.key, h, R, request: rename, api, sessionId, controller, onClose: () => setEntryDialog(previous => previous?.key === rename.key ? null : previous), onDone: onEntryDone }) : null;
  const onDeleteClose = notice => { setDeleteJob(null); if (notice) setDeleteNotice(notice); };
  const onDeleteFinished = notice => { setDeleteJob(null); setDeleteNotice(notice); };

  const countText = snapshot.status === 'ready' ? (snapshot.filter || !snapshot.showHidden ? t("共 {0} 项 · 匹配 {1} 项", entries.length, visibleEntries.length) : t("共 {0} 项", entries.length)) : '';
  const localActivity = uploadActivity && uploadActivity.phase !== 'accepted' ? uploadActivity : null;
  const taskActive = busy === 'uploading' && uploadProgress && ['queued', 'running'].includes(uploadProgress.state) ? uploadProgress : null;
  const taskItems = taskActive ? (Array.isArray(taskActive.items) ? taskActive.items : []) : [];
  const taskDone = taskItems.filter(item => item.kind === 'file' && item.status === 'done').length;
  const taskCreated = taskItems.filter(item => item.kind === 'directory' && item.status === 'created').length;
  const taskMerged = taskItems.filter(item => item.kind === 'directory' && item.status === 'merged').length;
  const taskSize = Math.max(0, Number(taskActive && taskActive.size) || 0), taskBytes = Math.max(0, Number(taskActive && taskActive.transferred) || 0);
  const taskPercent = taskActive ? (taskActive.state === 'running' && taskSize === 0 ? 100 : Math.min(100, Math.round(taskBytes * 100 / Math.max(1, taskSize)))) : 0;
  const uploadButtonLabel = busy === 'reading' ? t("读取上传源…") : busy === 'checking' ? t("检查冲突…") : busy === 'staging' ? (uploadActivity && uploadActivity.phase === 'cancelling' ? t("正在取消…") : uploadActivity && uploadActivity.phase === 'committing' ? t("提交传输…") : t("写入私有暂存…")) : busy === 'uploading' ? (uploadProgress && uploadProgress.state === 'queued' ? t("等待传输队列…") : uploadProgress && uploadProgress.state === 'running' ? t("上传中 {0}%", taskPercent) : t("提交传输…")) : t("上传文件…");
  const localPhaseLabel = localActivity ? ({ creating: t("正在创建私有暂存…"), writing: t("正在读取并写入私有暂存"), cancelling: t("正在取消并清理私有暂存…"), committing: t("正在提交到传输队列；此阶段等待服务器确认…") }[localActivity.phase] || t("正在准备上传…")) : '';
  const iconButton = (name, label, onClick, options = {}) => h('button', {
    type: 'button', className: 'sd-btn ghost xd-icon-action xd-files-' + name, 'aria-label': label, title: label, onClick, ...options,
  }, fileGlyph(h, name));
  const progress = !loading && showProgress ? snapshot.partial ? t('正在读取目录…已显示 {0} 项', visibleEntries.length) : t('正在刷新目录…') : '';
  const closeOperation = () => { setOperation(null); setTimeout(() => moreButtonRef.current?.focus?.(), 0); };
  return h('div', { ref: filesRef, className: 'xd-tool xd-files' + (dragTarget !== null ? ' xd-upload-dragging' : ''), 'data-upload-state': busy || 'idle', onDragOver: event => acceptDrag(event, currentDir()), onDragLeave: event => leaveDrag(event), onDrop: event => dropUpload(event, null) },
    dropIssue ? h('div', { className: 'sd-banner error xd-drop-issue', role: 'status' }, dropIssue) : null,
    h('div', { className: 'xd-toolbar xd-files-toolbar' },
      h('div', { className: 'xd-files-navigation', role: 'group', 'aria-label': t("目录导航与搜索") },
        iconButton('tree', treeVisible ? t("收起目录树") : t("展开目录树"), () => setTreeOverride(!treeVisible), { 'aria-expanded': treeVisible }),
        iconButton('back', t("后退"), controller.back, { disabled: !snapshot.canBack || loading }),
        iconButton('forward', t("前进"), controller.forward, { disabled: !snapshot.canForward || loading }),
        iconButton('up', t("上一级"), () => controller.up(), { ...moveTarget(remoteParent(snapshot.path)), disabled: !snapshot.path || loading, title: t("返回上级目录") }),
        iconButton('home', t('返回远端主目录'), () => controller.navigateSafe('.', { onError: () => notify?.(t('无法打开远端主目录。'), 'error') }), { disabled: loading }),
        h(Places, { h, R, controller, snapshot, activeSession, followCwd, onFollowChange, paneCwd, notify, locating: Boolean(locateRequest) }),
        h(AddressBar, { h, R, controller, snapshot, breadcrumb, moveTarget }),
        iconButton(breadcrumb ? 'path' : 'crumbs', breadcrumb ? t("切换到路径输入") : t("切换到面包屑"), () => setBreadcrumb(!breadcrumb)),
        iconButton('refresh', loading && showProgress ? t("载入中…") : t("刷新"), () => controller.refresh(), { ref: refreshRef, disabled: loading }),
        snapshot.searchOpen ? h('div', { ref: searchBoxRef, className: 'xd-file-search', role: 'search', 'aria-label': t("筛选当前目录文件名") },
          h('input', { ref: searchInputRef, type: 'text', className: 'sd-input xd-file-search-input', 'aria-label': t("筛选当前目录文件名"), placeholder: t("筛选当前目录文件名…"), value: snapshot.searchText || '', spellCheck: false, autoComplete: 'off', onChange: event => controller.setSearchText(event.target.value), onKeyDown: onSearchKeyDown, onBlur: event => { const box = event.currentTarget.closest('.xd-file-search'); if (box && !box.contains(event.relatedTarget)) controller.blurSearch(); } }),
          h('button', { type: 'button', className: 'sd-btn ghost xd-icon-action xd-file-search-clear', 'aria-label': t("清空筛选并收起搜索"), title: t("清空筛选并收起搜索（Esc）"), onClick: closeSearchAndFocus }, fileGlyph(h, 'close')))
        : h('button', { ref: searchButtonRef, type: 'button', className: 'sd-btn ghost xd-icon-action xd-files-search-toggle', 'aria-label': t("搜索当前目录文件名"), title: t("筛选当前目录文件名"), onClick: () => controller.openSearch() }, fileGlyph(h, 'search'))),
      h('input', { ref: fileRef, type: 'file', multiple: true, className: 'xd-file-input', 'aria-label': t("选择要上传的本机文件"), style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('input', { ref: folderRef, type: 'file', multiple: true, className: 'xd-folder-input', 'aria-label': t("选择要上传的本机文件夹"), webkitdirectory: '', directory: '', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('div', { className: 'xd-file-actions', 'data-mode': selectedEntries.length ? 'selection' : 'directory' },
        environmentKey === 'prod' ? h('span', { className: 'xd-production-badge', 'data-environment': 'prod', title: t("环境：{0}", environment || t("生产环境")) }, t("生产环境")) : null,
        !selectedEntries.length ? h('div', { className: 'xd-directory-actions' },
          h('div', { className: 'xd-files-transfers', role: 'group', 'aria-label': t("上传") },
            h('button', { ref: uploadButtonRef, type: 'button', className: 'sd-btn xd-files-upload', onClick: chooseUploadFiles,
              onContextMenu: openUploadMenu, disabled: uploadUnavailable(), 'aria-busy': Boolean(busy), 'aria-label': uploadButtonLabel,
              title: t("先只读检查同名冲突，确认后以原始文件流写入私有暂存，再提交传输队列；右键可选择上传文件或文件夹及粘贴") },
            fileGlyph(h, 'upload'), h('span', null, busy ? uploadButtonLabel : t("上传"))),
            iconButton('folder', t("上传文件夹…"), chooseUploadFolder, { disabled: uploadUnavailable(), className: 'sd-btn ghost xd-icon-action xd-files-upload-folder',
              title: t("上传文件夹…") + ' · ' + t("选择本机文件夹：递归保留多级目录与空目录，不跟随目录外内容") })),
          h('button', { type: 'button', className: 'sd-btn xd-files-create', 'aria-haspopup': 'menu', disabled: !ready, onClick: openCreateMenu,
            'aria-label': t("新建"), title: t("新建") }, fileGlyph(h, 'create'), h('span', null, t("新建"))),
        ) : h('div', { className: 'xd-selection-actions' },
          h('div', { className: 'xd-selection-info' },
            iconButton('close', t("清除选择"), clearSelection, { title: t("清除选择") + ' (Esc)', className: 'sd-btn ghost xd-icon-action xd-files-clear-selection' }),
            h('span', { role: 'status', 'aria-atomic': true }, t("已选 {0} 项", selectedEntries.length))),
          viewable(selectedEntry) ? h('button', { type: 'button', className: 'sd-btn ghost xd-files-view',
            title: t('只读查看'), 'aria-label': t('只读查看'), disabled: !ready, onClick: () => openView(selectedEntry) },
            fileGlyph(h, 'view'), h('span', null, t('只读查看'))) : null,
          viewable(selectedEntry) ? h('button', { type: 'button', className: 'sd-btn ghost xd-files-edit',
            title: editBlocked || editorHint, 'aria-label': editBlocked ? t("{0}（不可用：{1}）", t("外部编辑"), editBlocked) : t("外部编辑"), disabled: !!editBlocked || !ready || Boolean(editor.busy), onClick: () => openExternalEditor(selectedEntry) },
            fileGlyph(h, 'edit'), h('span', null, t("外部编辑"))) : null,
          canDownload ? h('div', { className: 'xd-files-transfers', role: 'group', 'aria-label': t("下载") },
            h('button', { type: 'button', ref: downloadButtonRef, className: 'sd-btn ghost xd-files-download',
              'aria-label': downloadBusy ? t("检查下载目标…") : t("下载所选"), disabled: uploadUnavailable(), onClick: () => downloadSelected('standard'),
              title: t("下载所选的普通文件或文件夹（文件夹含子项与空目录）。有同名冲突时先确认，不修改未确认的本机目标") },
              fileGlyph(h, 'download'), h('span', null, t("下载"))),
            iconButton('save', t("下载到…"), () => downloadSelected('choose'), { disabled: uploadUnavailable(),
              className: 'sd-btn ghost xd-icon-action xd-files-download-to', title: t("下载到…") + ' · ' + t("右键另存：选择本机目标目录后检查冲突并加入下载队列；取消不会创建任何内容") })) : null),
        iconButton('more', t("更多文件操作"), event => openTableMenu(event, null), { ref: moreButtonRef, 'aria-haspopup': 'menu', disabled: !ready }))),
    h('div', { className: 'xd-files-main' },
      treeVisible ? h(DirectoryTree, { h, R, controller, snapshot, showProgress, intent, startPathDrag, onTreeContextMenu: openTreeMenu, dragTarget, onTreeDragOver: (event, item) => acceptDrag(event, item.path), onTreeDragLeave: (event, item) => leaveDrag(event, item.path), onTreeDrop: (event, item) => dropUpload(event, item.path), rename, renameEditor }) : null,
      h('section', { className: 'xd-files-pane' + (dragTarget !== null && dragTarget === currentDir() ? ' xd-drop-target' : ''), 'aria-busy': pending, 'data-drop-target': dragTarget !== null && dragTarget === currentDir() ? 'true' : undefined, tabIndex: -1, 'aria-label': t("当前会话文件"), onContextMenu: openCurrentDirMenu, onDragOver: event => acceptDrag(event, currentDir()), onDragLeave: event => leaveDrag(event, currentDir()), onDrop: event => dropUpload(event, null) },
        editor.panelView(false, sessionName),
        deleteNotice ? h('div', { className: 'xd-delete-notice', role: 'status', 'data-delete-status': deleteNotice.status }, h('div', { className: 'xd-delete-notice-text' }, h('strong', null, deleteNotice.title + t("：")), h('span', null, deleteNotice.text), deleteNotice.detail ? h('span', null, ' ' + deleteNotice.detail) : null), h('button', { type: 'button', className: 'sd-btn ghost xd-delete-notice-close', 'aria-label': t("关闭删除结果提示"), onClick: () => setDeleteNotice(null) }, t("关闭"))) : null,
        uploadNotice ? h('div', { className: 'xd-transfer-notice', role: uploadNotice.status === 'failed' || uploadNotice.status === 'error' || uploadNotice.status === 'uncertain' ? 'alert' : 'status', 'data-transfer-status': uploadNotice.status },
          h('div', { className: 'xd-transfer-notice-text' }, h('strong', null, uploadNotice.title + t("：")), h('span', null, uploadNotice.text), uploadNotice.failures && uploadNotice.failures.length ? h('ul', { className: 'xd-upload-failures', 'aria-label': t("上传失败项目") }, uploadNotice.failures.map((failure, index) => h('li', { key: (failure.path || 'item') + '-' + index, 'data-upload-failure-path': failure.path || '' }, h('code', null, failure.path || t("（未知路径）")), ' ', h('span', { className: 'xd-upload-failure-code' }, failure.code || 'TRANSFER_FAILED'), ' — ', failure.message || t("未能完成")))) : null),
          h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-notice-close', 'aria-label': t("关闭上传结果提示"), onClick: () => setUploadNotice(null) }, t("关闭"))) : null,
        localActivity ? h('div', { className: 'xd-upload-progress', role: 'status', 'aria-live': 'polite', 'data-upload-phase': localActivity.phase },
          h('div', { className: 'xd-upload-progress-head' }, h('strong', null, localPhaseLabel), localActivity.phase !== 'committing' ? h('button', { type: 'button', className: 'sd-btn ghost xd-upload-cancel', disabled: cancelBusy || localActivity.phase === 'cancelling', onClick: cancelLocalUpload }, cancelBusy || localActivity.phase === 'cancelling' ? t("正在取消…") : t("取消上传")) : null),
          h('span', { className: 'xd-upload-progress-detail' }, localActivity.phase === 'writing' ? t("第 {0} / {1} 个文件 · {2} · 已读取 {3} / {4}", localActivity.index, localActivity.total, localActivity.path, fmtBytes(localActivity.sentBytes), fmtBytes(localActivity.totalBytes)) : localActivity.phase === 'cancelling' ? t("正在中止读取并请求服务器丢弃本次私有暂存；未提交前不会写入远端目标。") : localActivity.phase === 'committing' ? t("正在请求服务器接受已暂存的文件；此阶段不可取消，等待确认。") : t("正在创建本次上传的私有暂存，尚未发送文件或写入远端目标。"))) : null,
        taskActive ? h('div', { className: 'xd-upload-progress', role: 'status', 'aria-live': 'polite', 'data-upload-phase': taskActive.state, 'data-upload-task': taskActive.id },
          h('div', { className: 'xd-upload-progress-head' }, h('strong', null, taskActive.state === 'queued' ? t("等待传输队列…") : taskActive.cancelRequested ? t("正在取消上传…") : t("正在上传到远端…")), h('button', { type: 'button', className: 'sd-btn ghost xd-upload-cancel', disabled: cancelBusy || taskActive.cancelRequested, onClick: cancelQueuedUpload }, cancelBusy ? t("正在发送取消…") : taskActive.cancelRequested ? t("正在取消…") : t("取消上传"))),
          h('progress', { className: 'xd-upload-progress-bar', max: Math.max(1, taskSize), value: taskActive.state === 'running' && taskSize === 0 ? 1 : Math.min(taskSize, taskBytes), 'aria-label': t("上传字节进度") }),
          h('span', { className: 'xd-upload-progress-detail' }, t("已接收 {0} / {1} 字节（{2}%） · 已写入 {3} 个文件、创建 {4} 个文件夹{5} · 跳过 {6} 项 · 失败 {7} 项。已发出的请求会完成；取消后不回滚已写入内容。", taskBytes, taskSize, taskPercent, taskDone, taskCreated, taskMerged ? t("、沿用 {0} 个已有文件夹", taskMerged) : '', Number(taskActive.skippedCount) || 0, Number(taskActive.failedCount) || 0)),
          uploadCancelError ? h('div', { className: 'sd-banner error xd-upload-cancel-error', role: 'alert' }, uploadCancelError) : null) : null,
        errorInfo ? h('div', { className: 'sd-banner error xd-files-error', role: 'status', 'data-error-code': snapshot.error.code }, h('strong', null, t("远端文件读取失败：{0}", errorInfo.title)), h('div', null, errorInfo.message), errorInfo.detail ? h('div', { className: 'xd-dim' }, errorInfo.detail) : null) : null,
        loading && showProgress ? h('div', { className: 'xd-files-state xd-files-loading', role: 'status' }, t("正在读取远端目录…旧目录内容已清除，等待 SFTP 响应。")) : null,
        !pending && !errorInfo && snapshot.data && entries.length === 0 ? h('div', { className: 'xd-files-state xd-files-empty', role: 'status' }, t("空目录：此目录下没有文件或子目录。")) : null,
        !pending && !errorInfo && snapshot.data && entries.length > 0 && visibleEntries.length === 0 ? h('div', { className: 'xd-files-state xd-files-nomatch', role: 'status', 'data-filter': snapshot.filter },
          h('strong', null, t("没有匹配的文件或文件夹")), !snapshot.filter && !snapshot.showHidden ? h('button', { className: 'sd-btn ghost', onClick: () => controller.setShowHidden(true) }, t('仅有隐藏项，点此显示')) : h('span', null, t("当前筛选："), h('code', null, snapshot.filter), t("。按 Esc 或点 × 清空搜索并收起。"))) : null,
        !errorInfo && listing?.visibleEntries?.length ? h(DirectoryTable, { h, R, controller, snapshot: listing, frozen: loading,
          intent, wrapRef, sessionId, editorByPath, highlights, onTableKeyDown, startPathDrag, openTableMenu, openView, remoteOver: acceptDrag, remoteDrop: dropUpload, leaveDrag, dragTarget, openRenameForEntry, rename, renameEditor }) : null,
        pending && !listing?.visibleEntries?.length && !(loading && showProgress) ? h('div', { className: 'xd-files-placeholder', 'aria-hidden': true }) : null,
        h('div', { className: 'xd-files-current' },
          h('span', { className: 'xd-dim', 'aria-live': 'polite' }, progress || countText),
          h('strong', null, 'SFTP'),
          h('code', { 'aria-label': t("当前远端目录"), title: snapshot.path || undefined }, snapshot.path || t("等待远端解析…"))),
        h('details', { className: 'xd-hint xd-files-help' },
          h('summary', null, t("文件操作与快捷键")),
          h('div', null, t("双击或按 Enter 进入目录。点列头排序，搜索只筛选当前目录。")),
          h('div', null, t("Ctrl/⌘ 多选，Shift 连选，Esc 清除选择。右键文件或目录树可新建、重命名、删除。")),
          h('div', null, t('拖到目录、上一级或面包屑可预览移动；更多操作中可搜索子目录或切换点文件。')),
          h('div', null, t('选中文件名后稍停再点一次、F2 或右键重命名，可原地修改。Enter 保存，Esc 取消。')),
          h('div', null, t("F2 重命名，Delete（macOS ⌘⌫）删除。根目录不可改名或删除。")),
          h('div', null, t("外部编辑同步后，修改时间会变色，刷新或离开目录后恢复。到「传输」查看记录、结束编辑或管理副本。"))))),
    operation && (operation.kind === 'search' || operation.kind === 'size'
      ? h(FileScan, { h, R, api, sessionId, controller, job: operation, onClose: closeOperation, notify })
      : h(FileOperations, { h, R, api, sessionId, job: operation, environmentKey, environment, sessionName, onClose: closeOperation,
          onFinish: async (job, result) => {
            if (await controller.afterFileOperation(job, result) === false) notify?.(t('文件列表刷新失败，请重新载入核对。'), 'error');
          } })),
    view && view.controller === controller ? h(FileView, { R, api, sessionId, sessionName, path: view.path, onClose: () => setView(null) }) : null,
    menu ? h(FileContextMenu, { h, R, menu, onClose: closeMenu, onAction: handleMenuAction }) : null,
    entryDialog && !rename ? h(EntryDialog, { key: entryDialog.key, h, R, dialog: entryDialog, entries, currentPath: (snapshot.data && snapshot.data.path) || snapshot.path || '/', api, sessionId, controller, onClose: () => setEntryDialog(null), onDone: onEntryDone }) : null,
    deleteJob ? h(DeleteDialog, { key: deleteJob.key, h, R, job: deleteJob, api, sessionId, controller, environmentKey, environment, sessionName, onClose: onDeleteClose, onFinished: onDeleteFinished }) : null,
    downloadPicker ? h(LocalDirectoryPicker, { h, R, api, initialPath: downloadPicker.initialPath, onCancel: cancelDownloadDestination, onSelect: chooseDownloadDestination }) : null,
    downloadConflicts ? h(ConflictDialog, { h, R, conflicts: downloadConflicts.conflicts, direction: 'download', destinationDir: downloadConflicts.destinationDir, remoteDir: '', retry: false, onChoose: chooseDownloadConflict, onCancel: cancelDownloadConflict }) : null,
    conflictRequest ? h(ConflictDialog, { h, R, conflicts: conflictRequest.conflicts, direction: 'upload', remoteDir: conflictRequest.dir, contextNotice: productionFileNotice({ h, environmentKey, environment, sessionName, target: conflictRequest.dir, id: 'xd-upload-production' }), retry: false, onChoose: policy => runStagedUpload(conflictRequest, policy), onCancel: cancelUploadDecision }) : null,
    editor.confirm
      ? h(EditorConfirmDialog, { key: editor.confirm.key, h, R, sessionName, environmentKey, environment, request: editor.confirm, onCancel: editor.cancelConfirm, onConfirm: editor.acceptConfirm })
      : null);
}
