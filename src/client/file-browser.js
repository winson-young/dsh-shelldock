/** SFTP file browser helpers and UI for Stage 04.1 (FILE-01). Paths and browsing state are session-scoped; the address bar preference is global. */

export function remoteParent(path) {
  const value = String(path || '/'); if (!value.startsWith('/') || value === '/') return '/';
  const trimmed = value.replace(/\/+$/, ''); const index = trimmed.lastIndexOf('/');
  return index <= 0 ? '/' : trimmed.slice(0, index);
}
export function joinRemotePath(dir, name) {
  const base = String(dir || '/').replace(/\/+$/, ''); return (base || '') + '/' + String(name || '');
}
export function resolveRemotePath(input, base = '/') {
  const raw = String(input ?? '');
  if (raw.includes('\0')) throw Object.assign(new Error('远端路径包含无效字符'), { code: 'INVALID_PATH' });
  if (raw === '') return base && String(base).startsWith('/') ? normalizeAbsolute(base) : '/';
  const prefix = raw.startsWith('/') ? '' : (String(base || '/').startsWith('/') ? String(base) : '/');
  return normalizeAbsolute(prefix + '/' + raw);
}
function normalizeAbsolute(path) {
  const parts = []; for (const part of String(path).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return '/' + parts.join('/');
}
export function breadcrumbSegments(path) {
  const canonical = normalizeAbsolute(path || '/'); if (canonical === '/') return [{ label: '/', path: '/' }];
  const segments = [{ label: '/', path: '/' }]; let current = '';
  for (const part of canonical.slice(1).split('/')) { current += '/' + part; segments.push({ label: part, path: current }); }
  return segments;
}
export function estimateTextWidth(text) {
  let width = 0; for (const ch of String(text || '')) width += ch.codePointAt(0) > 255 ? 13 : 7.5; return width;
}
function crumbWidth(segment) { return estimateTextWidth(segment.label) + 24; }
/** Keep root, current and (when possible) parent visible. Hidden middle ancestors remain available in the overflow menu. */
export function compactBreadcrumbs(segments, availableWidth) {
  const all = Array.isArray(segments) ? segments : []; const limit = Math.max(0, Number(availableWidth) || 0);
  const width = list => list.reduce((sum, item) => sum + crumbWidth(item) + 8, 0);
  if (all.length <= 2 || width(all) <= limit) return { visible: all.slice(), overflow: [] };
  const root = all[0], current = all[all.length - 1]; const middle = all.slice(1, -1); const overflowButton = 42;
  const parent = middle[middle.length - 1];
  const fixedWithParent = [root, parent, current];
  if (middle.length <= 1 && width(fixedWithParent) + overflowButton <= limit) return { visible: fixedWithParent, overflow: [] };
  if (width(fixedWithParent) + overflowButton <= limit) {
    const visible = [root, parent, current]; const overflow = []; let used = width(visible) + overflowButton;
    for (let i = middle.length - 2; i >= 0; i -= 1) { const seg = middle[i]; if (used + crumbWidth(seg) + 8 <= limit) { visible.splice(visible.length - 2, 0, seg); used += crumbWidth(seg) + 8; } else overflow.unshift(seg); }
    return { visible, overflow };
  }
  if (middle.length === 1 && width([root, current]) + overflowButton <= limit) return { visible: [root, current], overflow: [parent] };
  // The parent remains one click away in the overflow menu; root and current are never collapsed.
  if (width([root, current]) + overflowButton <= limit) return { visible: [root, current], overflow: middle.slice() };
  return { visible: all.length ? [current] : [], overflow: all.slice(0, -1) };
}
export function fileBrowserErrorMessage(error) {
  const code = error && error.code, message = (error && error.message) || String(error || '未知错误');
  if (code === 'NOT_CONNECTED') return { title: 'SSH 连接已断开', detail: '无法读取远端目录；请重新连接后再试。', message };
  if (code === 'SFTP_PERMISSION_DENIED') return { title: '无权限读取此远端目录', detail: '请使用地址栏或“上一级”前往其他目录。', message };
  if (code === 'SFTP_NOT_FOUND') return { title: '远端目录不存在', detail: '请检查路径后重试。', message };
  if (code === 'SFTP_NOT_DIRECTORY') return { title: '此路径不是可读取的目录', detail: '请检查路径后重试。', message };
  if (code === 'INVALID_PATH') return { title: '远端路径无效', detail: '请输入有效的绝对路径或以当前目录为基准的相对路径。', message };
  if (code === 'SFTP_UNAVAILABLE') return { title: '远端 SFTP 不可用', detail: '该 SSH 会话无法提供 SFTP 文件服务；终端仍可使用。', message };
  return { title: '远端文件读取失败', detail: '', message };
}

const CONTROLLERS = new Map();
export function getFileBrowserController(api, sessionId) {
  if (!sessionId || typeof api !== 'function') return null;
  let entry = CONTROLLERS.get(sessionId); if (!entry || entry.api !== api) { try { entry?.controller.dispose(); } catch {} entry = { api, controller: createFileBrowserController({ api, sessionId }) }; CONTROLLERS.set(sessionId, entry); }
  return entry.controller;
}
export function invalidateFileBrowser(sessionId, reason = 'SSH 连接已断开') {
  const entry = sessionId ? CONTROLLERS.get(sessionId) : null; if (entry) { entry.controller.invalidate(reason); CONTROLLERS.delete(sessionId); }
}

export function createFileBrowserController({ api, sessionId }) {
  let state = { status: 'idle', path: '', inputPath: '', data: null, error: null, selectedNames: [], activeName: null, treeItems: [], treeLoading: [], disconnected: false };
  const listeners = new Set(); let generation = 0; let treeGeneration = 0; let active = true; let disposed = false;
  const expanded = new Set(['/']); const loaded = new Set(); const loading = new Set();
  const ancestorLinks = new Map(); const listedLinks = new Map();
  const childrenOf = parent => { const set = new Set([...(ancestorLinks.get(parent) || []), ...(listedLinks.get(parent) || [])]); return Array.from(set).sort((a, b) => a.localeCompare(b)); };
  function addLink(map, parent, child) { if (!map.has(parent)) map.set(parent, new Set()); map.get(parent).add(child); }
  function addAncestorChain(path) { if (!path || path === '/') return; const parent = remoteParent(path); addLink(ancestorLinks, parent, path); expanded.add(parent); addAncestorChain(parent); }
  function expandAncestors(path) { let cursor = path; while (cursor && cursor !== '/') { expanded.add(remoteParent(cursor)); cursor = remoteParent(cursor); } expanded.add('/'); }
  function buildTreeItems() {
    const items = []; const visit = (path, depth) => {
      const childs = childrenOf(path); const isExpanded = expanded.has(path); const isLoading = loading.has(path); const canExpand = childs.length > 0 || !loaded.has(path);
      items.push({ path, label: path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1), depth, expanded: isExpanded, loading: isLoading, canExpand, current: path === state.path });
      if (isExpanded) for (const child of childs) visit(child, depth + 1);
    }; visit('/', 0); return items;
  }
  const publish = patch => { if (disposed) return; state = { ...state, ...patch }; state.treeItems = buildTreeItems(); state.treeLoading = Array.from(loading); for (const listener of listeners) { try { listener(state); } catch {} } };
  const applyListing = (canonical, entries) => {
    addAncestorChain(canonical); expandAncestors(canonical); loaded.add(canonical);
    const childLinks = new Set(); for (const entry of entries || []) if (entry && entry.type === 'directory') { const child = joinRemotePath(canonical, entry.name); childLinks.add(child); addAncestorChain(child); expanded.add(canonical); }
    listedLinks.set(canonical, childLinks);
  };
  async function navigate(target) {
    if (!active || disposed) return; const raw = target === undefined || target === null ? '' : String(target);
    let requestPath = raw; let resolved = state.path || '';
    try {
      if (raw === '' && !state.path) { requestPath = ''; resolved = ''; }
      else if (raw === '' && state.path) requestPath = state.path;
      else if (raw === '' || state.path) { resolved = resolveRemotePath(raw, state.path || '/'); requestPath = resolved; }
      if (requestPath.startsWith('/')) { requestPath = resolveRemotePath(requestPath, '/'); resolved = requestPath; }
    } catch (error) { generation += 1; publish({ status: 'error', data: null, selectedNames: [], activeName: null, error: { code: error.code || 'INVALID_PATH', message: error.message }, inputPath: raw }); return; }
    const token = ++generation; publish({ status: 'loading', path: resolved, inputPath: requestPath || raw, data: null, error: null, selectedNames: [], activeName: null });
    try {
      const res = await api('/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(requestPath));
      if (token !== generation || !active || disposed) return; const canonical = res && res.path || resolved || '/';
      applyListing(canonical, res && res.entries || []);
      publish({ status: 'ready', path: canonical, inputPath: canonical, data: { ...res, path: canonical, entries: res && res.entries || [] }, error: null, selectedNames: [], activeName: null });
    } catch (error) {
      if (token !== generation || !active || disposed) return; publish({ status: 'error', path: resolved, inputPath: requestPath || raw, data: null, error: { code: error && error.code || 'REQUEST_FAILED', message: (error && error.message) || String(error) }, selectedNames: [], activeName: null });
    }
  }
  async function loadTreeDirectory(path) {
    if (!active || disposed || loaded.has(path) || loading.has(path)) return; const token = treeGeneration; loading.add(path); publish({});
    try {
      const res = await api('/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(path));
      if (token !== treeGeneration || !active || disposed) return; const canonical = res && res.path || path; applyListing(path, res && res.entries || []); if (canonical !== path) { loaded.add(path); listedLinks.set(path, new Set((res && res.entries || []).filter(entry => entry.type === 'directory').map(entry => joinRemotePath(path, entry.name)))); }
    } catch { /* The right pane reports navigation errors; a failed tree expansion is retryable. */ }
    finally { loading.delete(path); if (active && !disposed) publish({}); }
  }
  function toggleTree(path) {
    if (!active) return; if (expanded.has(path)) { expanded.delete(path); publish({}); } else { expanded.add(path); publish({}); if (!loaded.has(path)) loadTreeDirectory(path); }
  }
  function refresh() { return navigate(state.path || ''); }
  function up() { return navigate(remoteParent(state.path || '/')); }
  function selectNames(names, activeName) {
    if (!state.data) return; const valid = new Set(state.data.entries.map(entry => entry.name)); publish({ selectedNames: Array.from(new Set(names)).filter(name => valid.has(name)), activeName: activeName && valid.has(activeName) ? activeName : null });
  }
  function clickEntry(entry, { toggle = false, range = false } = {}) {
    if (!state.data || !entry) return; const entries = state.data.entries; const names = state.selectedNames.slice(); const currentActive = state.activeName;
    if (range && currentActive) { const a = entries.findIndex(item => item.name === currentActive), b = entries.findIndex(item => item.name === entry.name); if (a >= 0 && b >= 0) { const slice = entries.slice(Math.min(a, b), Math.max(a, b) + 1).map(item => item.name); return selectNames(toggle ? names.concat(slice) : slice, entry.name); } }
    if (toggle) { const exists = names.includes(entry.name); return selectNames(exists ? names.filter(name => name !== entry.name) : names.concat(entry.name), entry.name); }
    selectNames([entry.name], entry.name);
  }
  function keyboardMove(index, key, count) {
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return null; if (!count) return null;
    if (key === 'Home') return 0; if (key === 'End') return count - 1; return Math.max(0, Math.min(count - 1, index + (key === 'ArrowDown' ? 1 : -1)));
  }
  function invalidate(reason) { if (!active && state.disconnected) return; active = false; generation += 1; treeGeneration += 1; loading.clear(); publish({ status: 'error', data: null, selectedNames: [], activeName: null, inputPath: '', error: { code: 'NOT_CONNECTED', message: reason || 'SSH 连接已断开' }, disconnected: true }); }
  function ensureLoaded() { if (active && state.status === 'idle') { const p = navigate(''); return p; } return Promise.resolve(); }
  function dispose() { disposed = true; active = false; generation += 1; treeGeneration += 1; listeners.clear(); CONTROLLERS.delete(sessionId); }
  const controller = {
    getSnapshot: () => state, subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    ensureLoaded, navigate, refresh, up, toggleTree, clickEntry, keyboardMove, selectNames, setInput(value) { if (active) publish({ inputPath: String(value ?? '') }); }, invalidate, dispose,
    selectedEntries() { const selected = new Set(state.selectedNames); return (state.data && state.data.entries || []).filter(entry => selected.has(entry.name)); },
  }; return controller;
}

function errorText(error) { return (error && error.message) || String(error); }
function fmtBytes(n) { const value = Number(n); if (!Number.isFinite(value) || value < 0) return '—'; if (value < 1024) return value + ' B'; const units = ['KB', 'MB', 'GB', 'TB']; let v = value / 1024, i = 0; while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; } return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[i]; }
function AddressBar({ h, R, controller, snapshot, settings }) {
  const style = settings && settings['general.addressBarStyle'] === 'breadcrumb' ? 'breadcrumb' : 'path';
  const [editing, setEditing] = R.useState(false); const [editValue, setEditValue] = R.useState(snapshot.path || '/'); const [menuOpen, setMenuOpen] = R.useState(false); const [width, setWidth] = R.useState(800);
  const barRef = R.useRef(null); const inputRef = R.useRef(null); const editRef = R.useRef(null);
  R.useEffect(() => { if (!editing) setEditValue(snapshot.path || '/'); }, [snapshot.path, editing]);
  R.useEffect(() => { if (style !== 'breadcrumb') { setMenuOpen(false); setEditing(false); return undefined; } const element = barRef.current; if (!element) return undefined; const measure = () => setWidth(Math.max(0, element.getBoundingClientRect().width)); measure(); let observer = null; if (typeof ResizeObserver === 'function') { observer = new ResizeObserver(measure); observer.observe(element); } window.addEventListener('resize', measure); return () => { observer?.disconnect(); window.removeEventListener('resize', measure); }; }, [style]);
  R.useEffect(() => { if (!menuOpen) return undefined; const close = event => { if (barRef.current && !barRef.current.contains(event.target)) setMenuOpen(false); }; const key = event => { if (event.key === 'Escape') { setMenuOpen(false); const button = barRef.current?.querySelector('.sd-crumb-overflow'); button?.focus(); } }; document.addEventListener('pointerdown', close); document.addEventListener('keydown', key); return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); }; }, [menuOpen]);
  function beginEdit() { setMenuOpen(false); setEditValue(snapshot.path || snapshot.inputPath || '/'); setEditing(true); setTimeout(() => { editRef.current?.focus(); editRef.current?.select?.(); }, 0); }
  function submit(value) { controller.navigate(value); }
  if (editing) return h('form', { className: 'xd-pathform sd-path-edit', onSubmit: event => { event.preventDefault(); setEditing(false); submit(editValue); } },
    h('input', { ref: editRef, className: 'sd-input xd-path-input', 'aria-label': '远端目录路径', value: editValue, spellCheck: false, onChange: event => setEditValue(event.target.value), onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); setEditing(false); setEditValue(snapshot.path || '/'); } }, onBlur: event => { if (!event.currentTarget.parentElement.contains(event.relatedTarget)) { setEditing(false); setEditValue(snapshot.path || '/'); } } }),
    h('button', { type: 'submit', className: 'sd-btn ghost' }, '转到'));
  if (style !== 'breadcrumb') return h('form', { className: 'xd-pathform', onSubmit: event => { event.preventDefault(); submit(snapshot.inputPath); } },
    h('input', { className: 'sd-input xd-path-input', 'aria-label': '远端目录路径', value: snapshot.inputPath, placeholder: '远端目录，例如 /home/user；可输入相对路径 ../x', spellCheck: false, onChange: event => controller.setInput(event.target.value) }),
    h('button', { type: 'submit', className: 'sd-btn ghost', disabled: snapshot.status === 'loading' }, '转到'));
  const segments = breadcrumbSegments(snapshot.path || snapshot.inputPath || '/'); const compact = compactBreadcrumbs(segments, Math.max(0, width - 42));
  const go = path => { setMenuOpen(false); controller.navigate(path); };
  return h('div', { ref: barRef, className: 'sd-address sd-address-breadcrumb', onDoubleClick: event => { if (!event.target.closest('button')) beginEdit(); } },
    h('nav', { className: 'sd-breadcrumb-list', 'aria-label': '远端目录路径（面包屑）' },
      compact.visible.map((segment, index) => h(R.Fragment, { key: segment.path },
        index > 0 ? h('span', { className: 'sd-crumb-sep', 'aria-hidden': true }, '/') : null,
        h('button', { type: 'button', className: 'sd-crumb' + (segment.path === snapshot.path ? ' current' : ''), title: segment.path, 'aria-current': segment.path === snapshot.path ? 'page' : undefined, onClick: () => go(segment.path) }, segment.label))),
      compact.overflow.length ? h(R.Fragment, null, h('span', { className: 'sd-crumb-sep', 'aria-hidden': true }, '/'), h('button', { type: 'button', className: 'sd-crumb-overflow', 'aria-label': '显示已折叠的上级目录', 'aria-haspopup': 'menu', 'aria-expanded': menuOpen, onClick: () => setMenuOpen(open => !open) }, '…'), menuOpen ? h('div', { className: 'sd-crumb-menu', role: 'menu', 'aria-label': '已折叠的上级目录' }, compact.overflow.map(segment => h('button', { key: segment.path, type: 'button', role: 'menuitem', title: segment.path, onClick: () => go(segment.path) }, segment.label))) : null) : null),
    h('button', { type: 'button', className: 'sd-address-edit', 'aria-label': '编辑远端路径', title: '编辑远端路径', onClick: beginEdit }, '✎'));
}

function DirectoryTree({ h, controller, snapshot }) {
  return h('aside', { className: 'xd-dir-pane', 'aria-label': '远端目录树' }, h('div', { className: 'xd-dir-head' }, h('strong', null, '目录'), h('span', { className: 'xd-dim' }, ' / ')),
    h('ul', { className: 'xd-tree', role: 'tree', 'aria-label': '远端目录树' }, snapshot.treeItems.map(item => h('li', { key: item.path, role: 'treeitem', 'aria-level': item.depth + 1, 'aria-expanded': item.expanded, 'aria-selected': item.current, className: 'xd-tree-row' + (item.current ? ' current' : ''), 'data-tree-path': item.path, style: { paddingLeft: (5 + item.depth * 13) + 'px' } },
      h('button', { type: 'button', className: 'xd-tree-toggle', 'aria-label': (item.expanded ? '折叠目录 ' : '展开目录 ') + item.path, disabled: !item.canExpand && !item.loading, title: item.loading ? '正在读取…' : item.expanded ? '折叠' : '展开', onClick: () => controller.toggleTree(item.path) }, item.loading ? '…' : item.canExpand ? (item.expanded ? '▾' : '▸') : '·'),
      h('button', { type: 'button', className: 'xd-tree-name', title: item.path, 'aria-current': item.current ? 'location' : undefined, onClick: () => controller.navigate(item.path) }, item.label)))),
    snapshot.status === 'ready' ? null : h('div', { className: 'xd-tree-status xd-dim', role: 'status' }, snapshot.status === 'loading' ? '正在同步目录树…' : '目录树仅显示已验证的目录。'));
}

export function FilesTool({ h, R, api, sessionId, settings, notify, confirmed }) {
  const controller = getFileBrowserController(api, sessionId);
  const [snapshot, setSnapshot] = R.useState(() => controller ? controller.getSnapshot() : { status: 'error', error: { code: 'NOT_CONNECTED', message: '缺少 SSH 会话' }, data: null, selectedNames: [], activeName: null, treeItems: [], inputPath: '', path: '' });
  const fileRef = R.useRef(null); const [busy, setBusy] = R.useState('');
  R.useEffect(() => { if (!controller) return undefined; const unsubscribe = controller.subscribe(setSnapshot); controller.ensureLoaded(); return unsubscribe; }, [controller]);
  if (!controller) return h('div', { className: 'xd-tool xd-files' }, h('div', { className: 'sd-banner error', role: 'status' }, '远端文件读取失败：缺少 SSH 会话'));
  const loading = snapshot.status === 'loading' || snapshot.status === 'idle'; const errorInfo = snapshot.error ? fileBrowserErrorMessage(snapshot.error) : null; const entries = (snapshot.data && snapshot.data.entries) || [];
  const selectedEntries = controller.selectedEntries(); const selectedEntry = selectedEntries.length === 1 ? selectedEntries[0] : null; const canDownload = Boolean(selectedEntry && selectedEntry.type !== 'directory');
  const uploadFiles = async fileList => {
    const files = Array.from(fileList || []); if (!files.length || !snapshot.data) return; setBusy('upload'); let queued = 0;
    try {
      for (const file of files) {
        const existing = entries.find(entry => entry.name === file.name && entry.type !== 'directory');
        if (existing && settings && settings['transfer.confirmOverwrite'] && !(confirmed && confirmed('覆盖远端文件？', '远端目录已存在同名文件「' + file.name + '」。覆盖后旧内容将被替换；取消则跳过此文件。'))) continue;
        const buffer = await file.arrayBuffer(); const bytes = new Uint8Array(buffer); let binary = ''; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        await api('/transfers/upload', { method: 'POST', body: { sessionId, name: file.name, remoteDir: snapshot.data.path || '.', dataBase64: btoa(binary) } }); queued += 1;
      }
      if (queued) { notify('已加入传输队列：' + queued + ' 个上传任务。可在传输页查看进度。', ''); setTimeout(() => { if (queued) controller.refresh(); }, 1500); }
    } catch (err) { notify('上传未加入队列：' + errorText(err), 'error'); }
    finally { setBusy(''); if (fileRef.current) fileRef.current.value = ''; }
  };
  const downloadSelected = async () => {
    if (!canDownload) return; setBusy('download');
    try { await api('/transfers/download', { method: 'POST', body: { sessionId, remotePath: joinRemotePath(snapshot.data.path || '.', selectedEntry.name), name: selectedEntry.name } }); notify('已加入下载队列：' + selectedEntry.name + '。完成后在传输页保存到本机。', ''); }
    catch (err) { notify('下载未加入队列：' + errorText(err), 'error'); } finally { setBusy(''); }
  };
  const onRowKeyDown = (event, entry, index) => {
    const next = controller.keyboardMove(index, event.key, entries.length);
    if (next !== null) { event.preventDefault(); const nextEntry = entries[next]; controller.selectNames([nextEntry.name], nextEntry.name); const row = event.currentTarget.parentElement?.querySelector('tr[data-file-index="' + next + '"]'); row?.focus(); return; }
    if (event.key === ' ' || event.key === 'Spacebar') { event.preventDefault(); controller.clickEntry(entry, { toggle: true }); return; }
    if (event.key === 'Enter') { event.preventDefault(); if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); else controller.clickEntry(entry); }
  };
  const focusIndex = Math.max(0, entries.findIndex(entry => entry.name === (snapshot.activeName || entries[0]?.name)));
  return h('div', { className: 'xd-tool xd-files' },
    h('div', { className: 'xd-toolbar xd-files-toolbar' },
      h('button', { type: 'button', className: 'sd-btn ghost xd-files-up', onClick: () => controller.up(), disabled: !snapshot.path || loading, title: '返回上级目录' }, '上一级'),
      h('button', { type: 'button', className: 'sd-btn ghost xd-files-refresh', onClick: () => controller.refresh(), disabled: loading }, loading ? '载入中…' : '刷新'),
      h(AddressBar, { h, R, controller, snapshot, settings }),
      h('input', { ref: fileRef, type: 'file', multiple: true, className: 'xd-file-input', 'aria-label': '选择要上传的本机文件', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('button', { type: 'button', className: 'sd-btn xd-files-upload', onClick: () => fileRef.current && fileRef.current.click(), disabled: busy === 'upload' || loading || !snapshot.data }, busy === 'upload' ? '读取文件…' : '上传文件…'),
      h('button', { type: 'button', className: 'sd-btn primary xd-files-download', onClick: downloadSelected, disabled: !canDownload || busy === 'download' }, '下载所选')),
    h('div', { className: 'xd-files-main' },
      h(DirectoryTree, { h, controller, snapshot }),
      h('section', { className: 'xd-files-pane', 'aria-label': '当前会话文件' },
        h('div', { className: 'xd-files-current' }, h('strong', null, '当前目录'), h('code', { 'aria-label': '当前远端目录' }, snapshot.path || '等待远端解析…'), h('span', { className: 'xd-dim' }, snapshot.status === 'ready' ? '共 ' + entries.length + ' 项' : '')),
        errorInfo ? h('div', { className: 'sd-banner error xd-files-error', role: 'status', 'data-error-code': snapshot.error.code }, h('strong', null, '远端文件读取失败：' + errorInfo.title), h('div', null, errorInfo.message), errorInfo.detail ? h('div', { className: 'xd-dim' }, errorInfo.detail) : null) : null,
        loading ? h('div', { className: 'xd-files-state xd-files-loading', role: 'status' }, '正在读取远端目录…旧目录内容已清除，等待 SFTP 响应。') : null,
        !loading && !errorInfo && snapshot.data && entries.length === 0 ? h('div', { className: 'xd-files-state xd-files-empty', role: 'status' }, '空目录：此目录下没有文件或子目录。') : null,
        !loading && !errorInfo && snapshot.data && entries.length > 0 ? h('div', { className: 'xd-tablewrap xd-files-tablewrap' }, h('table', { className: 'xd-table xd-files-table', 'aria-label': '远端目录内容', 'aria-multiselectable': 'true' },
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, '名称'), h('th', { scope: 'col' }, '大小'), h('th', { scope: 'col' }, '权限'), h('th', { scope: 'col' }, '修改时间'))),
          h('tbody', null, entries.map((entry, index) => { const selected = snapshot.selectedNames.includes(entry.name); return h('tr', { key: entry.name, tabIndex: index === focusIndex ? 0 : -1, 'data-file-name': entry.name, 'data-file-index': index, 'aria-selected': selected, className: selected ? 'xd-selected' : '', onClick: event => controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }), onDoubleClick: () => { if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); }, onKeyDown: event => onRowKeyDown(event, entry, index) },
            h('td', null, h('button', { type: 'button', className: 'xd-filename', tabIndex: -1, title: entry.name, onClick: event => { event.stopPropagation(); controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }); }, onDoubleClick: event => { event.stopPropagation(); if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); } }, entry.type === 'directory' ? '📁 ' : entry.type === 'symlink' ? '🔗 ' : '📄 ', entry.name, entry.linkTarget ? ' → ' + entry.linkTarget : '')),
            h('td', null, entry.type === 'directory' ? '—' : fmtBytes(entry.size)), h('td', null, entry.permissions || '—'), h('td', null, entry.mtime ? new Date(entry.mtime).toLocaleString() : '—')); })))) : null,
        h('div', { className: 'xd-hint' }, '仅浏览此 SSH 会话的 SFTP 目录；切换会话后各页保留目录。双击目录或按 Enter 进入，Ctrl/⌘ 多选，Shift 连选。'))),
    h('div', { className: 'xd-hint xd-files-foot' }, '当前目录：' + ((snapshot.data && snapshot.data.path) || snapshot.path || '—') + ' · 上传/下载通过传输队列执行，不阻塞终端。'));
}
