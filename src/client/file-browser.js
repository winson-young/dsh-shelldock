/** SFTP file browser helpers and UI for Stage 04.1 (FILE-01) and Stage 04.2 (FILE-02). Paths, sorting, filtering and browsing state are session-scoped; the address bar preference is global. */

import { ConflictDialog } from './transfer-dialog.js';
import { collectSelectedFiles, collectDirectoryHandle, collectDataTransfer, collectClipboardItems } from './upload-source.js';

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

/** Stage 04.3 (FILE-06): validate names before any mutation request, matching the SFTP server guard. */
export function remoteEntryNameError(name) {
  if (typeof name !== 'string' || !name.trim()) return '名称不能为空。';
  if (name === '.' || name === '..') return '名称不能是 . 或 ..。';
  if (name.includes('/') || name.includes('\\')) return '名称不能包含 / 或 \\。';
  if (/[\u0000-\u001f\u007f]/.test(name)) return '名称不能包含控制字符。';
  const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(name).length : name.length;
  if (bytes > 255) return '名称超过 255 字节上限。';
  return '';
}

/** F2 selects only the extension-less stem (or the whole directory name). */
export function renameSelectionRange(name, type = 'file') {
  const text = String(name ?? '');
  if (type === 'directory') return { start: 0, end: text.length };
  const dot = text.lastIndexOf('.');
  return { start: 0, end: dot > 0 ? dot : text.length };
}

/** Stage 04.2 (FILE-02): one pure ordering/filtering model shared by the controller, UI and tests. */
export const FILE_SORT_COLUMNS = Object.freeze(['name', 'size', 'type', 'mtime', 'permissions']);
const FILE_SORT_KEYS = new Set(FILE_SORT_COLUMNS);
const FILE_TYPE_LABELS = {
  zh: { directory: '文件夹', file: '文件', symlink: '链接', broken: '失效链接' },
  en: { directory: 'Folder', file: 'File', symlink: 'Link', broken: 'Broken link' },
};
export function normalizeFileLocale(locale) {
  return String(locale ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'zh';
}
export function documentFileLocale() {
  const doc = typeof document !== 'undefined' ? document : null;
  return normalizeFileLocale(doc && doc.documentElement && doc.documentElement.lang);
}
function fileCollator(locale) { return new Intl.Collator(normalizeFileLocale(locale) === 'en' ? 'en' : 'zh-CN', { sensitivity: 'base', usage: 'sort' }); }
export function fileTypeLabel(entry, locale = 'zh-CN') {
  const kind = entry && entry.type === 'directory' ? 'directory' : entry && entry.broken === true ? 'broken' : entry && entry.type === 'symlink' ? 'symlink' : 'file';
  return FILE_TYPE_LABELS[normalizeFileLocale(locale)][kind];
}
function compareNames(a, b, locale) {
  const x = String(a ?? ''), y = String(b ?? ''); const primary = fileCollator(locale).compare(x, y);
  if (primary) return primary; return x < y ? -1 : x > y ? 1 : 0;
}
function remoteSize(entry) { const value = entry && entry.size !== null && entry.size !== undefined && entry.size !== '' ? Number(entry.size) : NaN; return Number.isFinite(value) ? value : null; }
function remoteMtime(entry) {
  const raw = entry && entry.mtime; if (raw === null || raw === undefined || raw === '') return null;
  const value = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : Date.parse(String(raw)); return Number.isFinite(value) ? value : null;
}
function remotePermissionBits(entry) {
  const raw = entry && entry.permissions !== undefined && entry.permissions !== null && entry.permissions !== '' ? entry.permissions : entry && entry.mode;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw & 0o777;
  if (typeof raw === 'string' && /^[0-7]{1,4}$/.test(raw.trim())) return parseInt(raw.trim(), 8);
  return null;
}
function compareOptionalNumbers(a, b, direction) {
  if (a === null || b === null) { if (a === b) return 0; return a === null ? 1 : -1; }
  return (a - b) * direction;
}
/** Directories stay first for every column; only the size column pins broken links after regular files. Ties use case-insensitive names. */
export function compareRemoteEntries(a, b, sort = { key: 'name', dir: 'asc' }, locale = 'zh-CN') {
  const key = FILE_SORT_KEYS.has(sort && sort.key) ? sort.key : 'name'; const direction = sort && sort.dir === 'desc' ? -1 : 1;
  const aDirectory = Boolean(a && a.type === 'directory'), bDirectory = Boolean(b && b.type === 'directory');
  if (aDirectory !== bDirectory) return aDirectory ? -1 : 1;
  if (key === 'name') return compareNames(a && a.name, b && b.name, locale) * direction;
  if (key === 'size') {
    if (aDirectory) return compareNames(a.name, b.name, locale);
    const aBroken = Boolean(a && a.broken === true), bBroken = Boolean(b && b.broken === true);
    if (aBroken !== bBroken) return aBroken ? 1 : -1;
    if (aBroken) return compareNames(a.name, b.name, locale);
    return compareOptionalNumbers(remoteSize(a), remoteSize(b), direction) || compareNames(a.name, b.name, locale);
  }
  if (key === 'type') {
    const primary = fileCollator(locale).compare(fileTypeLabel(a, locale), fileTypeLabel(b, locale)) * direction;
    return primary || compareNames(a && a.name, b && b.name, locale);
  }
  if (key === 'mtime') return compareOptionalNumbers(remoteMtime(a), remoteMtime(b), direction) || compareNames(a && a.name, b && b.name, locale);
  if (key === 'permissions') return compareOptionalNumbers(remotePermissionBits(a), remotePermissionBits(b), direction) || compareNames(a && a.name, b && b.name, locale);
  return 0;
}
export function sortRemoteEntries(entries, sort = { key: 'name', dir: 'asc' }, locale = 'zh-CN') {
  return (Array.isArray(entries) ? entries : []).slice().sort((a, b) => compareRemoteEntries(a, b, sort, locale));
}
export function remoteNameMatches(name, query) {
  const needle = String(query ?? '').toLowerCase(); return needle === '' || String(name ?? '').toLowerCase().includes(needle);
}
export function filterRemoteEntries(entries, query) {
  const needle = String(query ?? ''); return (Array.isArray(entries) ? entries : []).filter(entry => remoteNameMatches(entry && entry.name, needle));
}
/** First click on a different column is ascending; clicking the active column flips it. */
export function nextFileSort(sort, key) {
  if (!FILE_SORT_KEYS.has(key)) return sort;
  if (sort && sort.key === key) return { key, dir: sort.dir === 'desc' ? 'asc' : 'desc' };
  return { key, dir: 'asc' };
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

export function createFileBrowserController({ api, sessionId, locale, getLocale, debounceMs = 250, timers } = {}) {
  const timerApi = timers || { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) };
  let state = { status: 'idle', path: '', inputPath: '', data: null, error: null, selectedNames: [], activeName: null, treeItems: [], treeLoading: [], disconnected: false, sort: { key: 'name', dir: 'asc' }, locale: normalizeFileLocale(typeof getLocale === 'function' ? getLocale() : (locale ?? documentFileLocale())), searchOpen: false, searchText: '', filter: '', visibleEntries: [] };
  const listeners = new Set(); let generation = 0; let treeGeneration = 0; let active = true; let disposed = false; let filterTimer = null;
  const expanded = new Set(['/']); const loaded = new Set(); const loading = new Set();
  const ancestorLinks = new Map(); const listedLinks = new Map();
  const visibleEntriesOf = snapshot => sortRemoteEntries(filterRemoteEntries((snapshot.data && snapshot.data.entries) || [], snapshot.filter), snapshot.sort, snapshot.locale);
  const cancelFilterTimer = () => { if (filterTimer !== null) { timerApi.clearTimeout(filterTimer); filterTimer = null; } };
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
  const publish = patch => { if (disposed) return; state = { ...state, ...patch }; state.treeItems = buildTreeItems(); state.treeLoading = Array.from(loading); state.visibleEntries = visibleEntriesOf(state); for (const listener of listeners) { try { listener(state); } catch {} } };
  const applyListing = (canonical, entries) => {
    addAncestorChain(canonical); expandAncestors(canonical); loaded.add(canonical);
    const childLinks = new Set(); for (const entry of entries || []) if (entry && entry.type === 'directory') { const child = joinRemotePath(canonical, entry.name); childLinks.add(child); addAncestorChain(child); expanded.add(canonical); }
    listedLinks.set(canonical, childLinks);
  };
  function commitFilter(query, extra = {}) {
    const matching = new Set(filterRemoteEntries((state.data && state.data.entries) || [], query).map(entry => entry.name));
    const selectedNames = state.selectedNames.filter(name => matching.has(name));
    const activeName = state.activeName && matching.has(state.activeName) ? state.activeName : null;
    publish({ ...extra, filter: query, selectedNames, activeName });
  }
  async function navigate(target, options = {}) {
    if (!active || disposed) return false; const preserveSearch = options.preserveSearch === true; const preserveSelection = options.preserveSelection === true; const revealName = options.revealName === undefined || options.revealName === null ? null : String(options.revealName);
    const raw = target === undefined || target === null ? '' : String(target);
    let requestPath = raw; let resolved = state.path || '';
    try {
      if (raw === '' && !state.path) { requestPath = ''; resolved = ''; }
      else if (raw === '' && state.path) requestPath = state.path;
      else if (raw === '' || state.path) { resolved = resolveRemotePath(raw, state.path || '/'); requestPath = resolved; }
      if (requestPath.startsWith('/')) { requestPath = resolveRemotePath(requestPath, '/'); resolved = requestPath; }
    } catch (error) {
      generation += 1; const patch = { status: 'error', data: null, error: { code: error.code || 'INVALID_PATH', message: error.message }, inputPath: raw };
      if (!preserveSelection) { patch.selectedNames = []; patch.activeName = null; }
      if (!preserveSearch) { cancelFilterTimer(); Object.assign(patch, { searchOpen: false, searchText: '', filter: '' }); }
      publish(patch); return false;
    }
    if (!preserveSearch) cancelFilterTimer();
    const token = ++generation; const patch = { status: 'loading', path: resolved, inputPath: requestPath || raw, data: null, error: null };
    if (!preserveSelection) { patch.selectedNames = []; patch.activeName = null; }
    if (!preserveSearch) Object.assign(patch, { searchOpen: false, searchText: '', filter: '' });
    publish(patch);
    try {
      const res = await api('/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(requestPath));
      if (token !== generation || !active || disposed) return false; const canonical = res && res.path || resolved || '/'; const entries = Array.isArray(res && res.entries) ? res.entries : [];
      applyListing(canonical, entries);
      const visibleNames = new Set(visibleEntriesOf({ data: { entries }, filter: state.filter, sort: state.sort, locale: state.locale }).map(entry => entry.name));
      let selectedNames = []; let activeName = null;
      if (revealName !== null) { if (visibleNames.has(revealName)) { selectedNames = [revealName]; activeName = revealName; } }
      else if (preserveSelection) { selectedNames = state.selectedNames.filter(name => visibleNames.has(name)); activeName = state.activeName && visibleNames.has(state.activeName) ? state.activeName : (selectedNames[0] || null); }
      publish({ status: 'ready', path: canonical, inputPath: canonical, data: { ...(res || {}), path: canonical, entries }, error: null, selectedNames, activeName }); return true;
    } catch (error) {
      if (token !== generation || !active || disposed) return false; publish({ status: 'error', path: resolved, inputPath: requestPath || raw, data: null, error: { code: error && error.code || 'REQUEST_FAILED', message: (error && error.message) || String(error) }, selectedNames: [], activeName: null }); return false;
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
  function toggleSort(key) { if (!active || disposed) return; const sort = nextFileSort(state.sort, key); if (sort === state.sort || (sort.key === state.sort.key && sort.dir === state.sort.dir)) return; publish({ sort }); }
  function setLocale(value) { if (!active || disposed) return; const next = normalizeFileLocale(value); if (next !== state.locale) publish({ locale: next }); }
  function openSearch() { if (!active || disposed || state.searchOpen) return; publish({ searchOpen: true }); }
  function closeSearch() { if (!active || disposed) return; cancelFilterTimer(); commitFilter('', { searchOpen: false, searchText: '' }); }
  function submitSearch() { if (!active || disposed) return; cancelFilterTimer(); commitFilter(state.searchText); }
  function setSearchText(value) {
    if (!active || disposed) return; const text = String(value ?? ''); cancelFilterTimer();
    if (text === '') { commitFilter('', { searchOpen: true, searchText: '' }); return; }
    publish(state.searchOpen ? { searchText: text } : { searchOpen: true, searchText: text });
    filterTimer = timerApi.setTimeout(() => { filterTimer = null; if (active && !disposed) commitFilter(state.searchText); }, debounceMs);
  }
  function blurSearch() { if (active && !disposed && state.searchOpen && state.searchText === '') closeSearch(); }
  function refresh() { return navigate(state.path || '', { preserveSearch: true, preserveSelection: true }); }
  function up() { return navigate(remoteParent(state.path || '/')); }
  async function applyMutationResult(name) {
    if (!active || disposed) return false; const target = name === undefined || name === null ? '' : String(name); if (!target) return false;
    const currentQuery = state.searchOpen ? state.searchText : state.filter; const clearsFilter = currentQuery !== '' && !remoteNameMatches(target, currentQuery);
    if (clearsFilter) cancelFilterTimer();
    else if (state.searchOpen && state.searchText !== state.filter) { cancelFilterTimer(); commitFilter(state.searchText); }
    const before = state.path; await navigate(before, { preserveSearch: !clearsFilter, preserveSelection: false, revealName: target });
    return Boolean(active && !disposed && state.status === 'ready' && state.path === before && state.selectedNames.includes(target));
  }
  function rewriteTreePaths(oldPath, newPath) {
    const rewrite = value => value === oldPath ? newPath : value.startsWith(oldPath + '/') ? newPath + value.slice(oldPath.length) : value;
    const rewriteSet = set => { const next = new Set(); for (const value of set) next.add(rewrite(value)); set.clear(); for (const value of next) set.add(value); };
    const rewriteLinks = map => {
      const next = new Map();
      for (const [key, children] of map) {
        const nextKey = rewrite(key); if (!next.has(nextKey)) next.set(nextKey, new Set());
        const target = next.get(nextKey); for (const child of children) target.add(rewrite(child));
      }
      map.clear(); for (const [key, children] of next) map.set(key, children);
    };
    for (const set of [expanded, loaded, loading]) rewriteSet(set);
    rewriteLinks(ancestorLinks); rewriteLinks(listedLinks); addAncestorChain(newPath);
  }
  async function reloadTreeDirectory(targetPath) {
    if (!active || disposed || !targetPath) return false;
    const token = treeGeneration; loading.add(targetPath); publish({});
    try {
      const res = await api('/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(targetPath));
      if (token !== treeGeneration || !active || disposed) return false;
      const canonical = res && res.path || targetPath; const entries = Array.isArray(res && res.entries) ? res.entries : [];
      applyListing(canonical, entries);
      if (canonical !== targetPath) { loaded.add(targetPath); listedLinks.set(targetPath, new Set(entries.filter(entry => entry.type === 'directory').map(entry => joinRemotePath(targetPath, entry.name)))); }
      return true;
    } catch { return false; }
    finally { loading.delete(targetPath); if (active && !disposed) publish({}); }
  }
  async function afterCreate({ dir, name } = {}) {
    if (!active || disposed) return false;
    const target = name === undefined || name === null ? '' : String(name); if (!target) return false;
    const parent = String(dir || state.path || '/');
    if (parent === state.path) return applyMutationResult(target);
    if (loaded.has(parent)) await reloadTreeDirectory(parent);
    return Boolean(active && !disposed);
  }
  async function afterUpload({ dir, roots = [] } = {}) {
    if (!active || disposed) return false;
    const target = String(dir || state.path || '/');
    const names = Array.from(new Set((Array.isArray(roots) ? roots : []).map(String).filter(name => name && !name.includes('/'))));
    if (target === state.path) {
      if (!names.length) return refresh();
      if (state.searchOpen && state.searchText !== state.filter) await applyMutationResult(names[0]);
      else await navigate(state.path, { preserveSearch: true, preserveSelection: false, revealName: names[0] });
      if (!active || disposed || state.status !== 'ready') return false;
      const visible = names.filter(name => state.visibleEntries.some(entry => entry.name === name));
      if (!visible.length) { await applyMutationResult(names[0]); return state.selectedNames.length > 0; }
      selectNames(visible, visible[0]); return true;
    }
    if (loaded.has(target)) await reloadTreeDirectory(target);
    return Boolean(active && !disposed);
  }
  async function afterRename({ dir, oldName, newName } = {}) {
    if (!active || disposed || !dir || !oldName || !newName) return false;
    const parent = String(dir); const fromName = String(oldName); const toName = String(newName);
    const oldPath = joinRemotePath(parent, fromName); const newPath = joinRemotePath(parent, toName);
    if (oldPath !== newPath) rewriteTreePaths(oldPath, newPath);
    const current = state.path || '/';
    if (current === oldPath || current.startsWith(oldPath + '/')) {
      const next = current === oldPath ? newPath : newPath + current.slice(oldPath.length);
      return navigate(next, { preserveSearch: true, preserveSelection: true });
    }
    if (parent === current) return applyMutationResult(toName);
    if (loaded.has(parent)) return reloadTreeDirectory(parent);
    return Boolean(active && !disposed);
  }
  async function afterDelete({ targets = [], result } = {}) {
    if (!active || disposed) return false;
    const removed = new Set(Array.isArray(result && result.deleted) ? result.deleted : []);
    for (const target of removed) {
      expanded.delete(target); loaded.delete(target); loading.delete(target);
      for (const map of [ancestorLinks, listedLinks]) for (const key of Array.from(map.keys())) if (key === target || key.startsWith(target + '/')) map.delete(key);
    }
    for (const map of [ancestorLinks, listedLinks]) for (const children of map.values()) for (const target of removed) children.delete(target);
    const current = state.path || '/'; let firstRemoved = null; let cursor = current;
    while (cursor && cursor !== '/') { if (removed.has(cursor)) firstRemoved = cursor; cursor = remoteParent(cursor); }
    if (firstRemoved) return navigate(remoteParent(firstRemoved));
    return refresh();
  }
  function selectNames(names, activeName) {
    if (!state.data) return; const valid = new Set(state.visibleEntries.map(entry => entry.name)); publish({ selectedNames: Array.from(new Set(names)).filter(name => valid.has(name)), activeName: activeName && valid.has(activeName) ? activeName : null });
  }
  function clickEntry(entry, { toggle = false, range = false } = {}) {
    if (!state.data || !entry) return; const entries = state.visibleEntries; if (!entries.some(item => item.name === entry.name)) return; const names = state.selectedNames.slice(); const currentActive = state.activeName;
    if (range && currentActive) { const a = entries.findIndex(item => item.name === currentActive), b = entries.findIndex(item => item.name === entry.name); if (a >= 0 && b >= 0) { const slice = entries.slice(Math.min(a, b), Math.max(a, b) + 1).map(item => item.name); return selectNames(toggle ? names.concat(slice) : slice, entry.name); } }
    if (toggle) { const exists = names.includes(entry.name); return selectNames(exists ? names.filter(name => name !== entry.name) : names.concat(entry.name), entry.name); }
    selectNames([entry.name], entry.name);
  }
  function keyboardMove(index, key, count) {
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return null; if (!count) return null;
    if (key === 'Home') return 0; if (key === 'End') return count - 1; return Math.max(0, Math.min(count - 1, index + (key === 'ArrowDown' ? 1 : -1)));
  }
  function invalidate(reason) { if (!active && state.disconnected) return; active = false; cancelFilterTimer(); generation += 1; treeGeneration += 1; loading.clear(); publish({ status: 'error', data: null, selectedNames: [], activeName: null, inputPath: '', error: { code: 'NOT_CONNECTED', message: reason || 'SSH 连接已断开' }, disconnected: true, searchOpen: false, searchText: '', filter: '' }); }
  function ensureLoaded() { if (active && state.status === 'idle') { const p = navigate(''); return p; } return Promise.resolve(); }
  function dispose() { cancelFilterTimer(); disposed = true; active = false; generation += 1; treeGeneration += 1; listeners.clear(); CONTROLLERS.delete(sessionId); }
    const controller = {
    getSnapshot: () => state, subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    ensureLoaded, navigate, refresh, up, toggleTree, toggleSort, setLocale, openSearch, closeSearch, submitSearch, setSearchText, blurSearch, applyMutationResult, afterCreate, afterUpload, afterRename, afterDelete, clickEntry, keyboardMove, selectNames, setInput(value) { if (active) publish({ inputPath: String(value ?? '') }); }, invalidate, dispose,
    visibleEntries() { return state.visibleEntries.slice(); },
    selectedEntries() { const selected = new Set(state.selectedNames); return state.visibleEntries.filter(entry => selected.has(entry.name)); },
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

function DirectoryTree({ h, controller, snapshot, onTreeContextMenu, dragTarget, onTreeDragOver, onTreeDragLeave, onTreeDrop }) {
  return h('aside', { className: 'xd-dir-pane', 'aria-label': '远端目录树' }, h('div', { className: 'xd-dir-head' }, h('strong', null, '目录'), h('span', { className: 'xd-dim' }, ' / ')),
    h('ul', { className: 'xd-tree', role: 'tree', 'aria-label': '远端目录树' }, snapshot.treeItems.map(item => h('li', { key: item.path, role: 'treeitem', tabIndex: -1, 'aria-level': item.depth + 1, 'aria-expanded': item.expanded, 'aria-selected': item.current, className: 'xd-tree-row' + (item.current ? ' current' : '') + (dragTarget === item.path ? ' xd-drop-target' : ''), 'data-tree-path': item.path, 'data-drop-target': dragTarget === item.path ? 'true' : undefined, style: { paddingLeft: (5 + item.depth * 13) + 'px' }, onContextMenu: event => onTreeContextMenu && onTreeContextMenu(event, item), onDragOver: event => onTreeDragOver && onTreeDragOver(event, item), onDragLeave: event => onTreeDragLeave && onTreeDragLeave(event, item), onDrop: event => onTreeDrop && onTreeDrop(event, item) },
      h('button', { type: 'button', className: 'xd-tree-toggle', 'aria-label': (item.expanded ? '折叠目录 ' : '展开目录 ') + item.path, disabled: !item.canExpand && !item.loading, title: item.loading ? '正在读取…' : item.expanded ? '折叠' : '展开', onClick: () => controller.toggleTree(item.path) }, item.loading ? '…' : item.canExpand ? (item.expanded ? '▾' : '▸') : '·'),
      h('button', { type: 'button', className: 'xd-tree-name', title: item.path, 'aria-current': item.current ? 'location' : undefined, onClick: () => controller.navigate(item.path) }, item.label)))),
    snapshot.status === 'ready' ? null : h('div', { className: 'xd-tree-status xd-dim', role: 'status' }, snapshot.status === 'loading' ? '正在同步目录树…' : '目录树仅显示已验证的目录。'));
}

function formatFileMtime(value) {
  if (value === null || value === undefined || value === '') return '—'; const date = value instanceof Date ? value : new Date(value); if (!Number.isFinite(date.getTime())) return '—';
  const pad = number => String(number).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

const FILE_SORT_HEADERS = [['name', '名称'], ['size', '大小'], ['type', '类型'], ['mtime', '修改时间'], ['permissions', '权限']];
const DELETE_TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const TRANSFER_TERMINAL = new Set(['done', 'failed', 'cancelled']);

function FileContextMenu({ h, R, menu, onClose, onAction }) {
  const ref = R.useRef(null); const closeRef = R.useRef(onClose); closeRef.current = onClose;
  R.useEffect(() => {
    const first = ref.current?.querySelector('[role="menuitem"]:not(:disabled)'); try { first?.focus?.({ preventScroll: true }) } catch { first?.focus?.() }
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
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']; if (!keys.includes(event.key) || !ref.current) return;
    const items = Array.from(ref.current.querySelectorAll('[role="menuitem"]:not(:disabled)')); if (!items.length) return;
    event.preventDefault(); const index = items.indexOf(document.activeElement); let next = index;
    if (event.key === 'ArrowDown') next = (index + 1 + items.length) % items.length; else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length; else if (event.key === 'Home') next = 0; else next = items.length - 1;
    items[next]?.focus?.();
  };
  return h('div', { ref, className: 'xd-context-menu', role: 'menu', 'aria-label': menu.kind === 'tree' ? '目录树操作' : menu.kind === 'upload' ? '上传操作' : '当前目录操作', 'data-context-kind': menu.kind, style: { left: left + 'px', top: top + 'px' }, onContextMenu: event => event.preventDefault(), onKeyDown: move },
    menu.items.map(item => h('button', { key: item.id, type: 'button', role: 'menuitem', className: 'xd-context-item' + (item.danger ? ' danger' : ''), disabled: Boolean(item.disabled), onClick: () => onAction(item.id) }, item.label)));
}

function EntryDialog({ h, R, dialog, entries, currentPath, api, sessionId, controller, onClose, onDone }) {
  const rename = dialog.mode === 'rename';
  const [value, setValue] = R.useState(rename ? dialog.oldName : ''); const [error, setError] = R.useState(''); const [busy, setBusy] = R.useState(false);
  const inputRef = R.useRef(null); const mounted = R.useRef(true);
  R.useEffect(() => () => { mounted.current = false; }, []);
  R.useEffect(() => {
    const timer = setTimeout(() => { const input = inputRef.current; if (!input) return; input.focus(); if (rename) { const range = renameSelectionRange(dialog.oldName, dialog.type); try { input.setSelectionRange(range.start, range.end); } catch { /* selection is best effort */ } } else input.select?.(); }, 0);
    return () => clearTimeout(timer);
  }, []);
  function requestClose() { if (!busy) onClose(); }
  function validate(name) {
    const invalid = remoteEntryNameError(name); if (invalid) return invalid; if (dialog.dir !== currentPath) return '';
    if (entries.some(entry => entry.name === name && !(rename && name === dialog.oldName))) return '同一目录已存在「' + name + '」；未覆盖任何内容。';
    return '';
  }
  async function submit(event) {
    event.preventDefault(); if (busy) return; const name = value; const invalid = validate(name);
    if (invalid) { setError(invalid); inputRef.current?.focus(); return; }
    setError(''); setBusy(true);
    let result;
    try {
      if (rename) result = await api('/files/rename', { method: 'POST', body: { sessionId, dir: dialog.dir, oldName: dialog.oldName, newName: name } });
      else result = await api('/files/create', { method: 'POST', body: { sessionId, dir: dialog.dir, name, kind: dialog.mode === 'create-dir' ? 'directory' : 'file' } });
    } catch (err) { if (!mounted.current) return; setBusy(false); setError(errorText(err)); setTimeout(() => { if (mounted.current) inputRef.current?.focus(); }, 0); return; }
    if (!mounted.current) return;
    try { if (rename) await controller.afterRename({ dir: dialog.dir, oldName: dialog.oldName, newName: name }); else await controller.afterCreate({ dir: dialog.dir, name }); } catch { /* a refresh failure must not turn a committed mutation into an apparent failure */ }
    if (!mounted.current) return;
    const note = rename ? (result && result.unchanged ? '名称未变：' + name + '。' : '已重命名「' + dialog.oldName + '」为「' + name + '」。') : (dialog.mode === 'create-dir' ? '已新建文件夹：' : '已新建文件：') + name + '。';
    onDone(note);
  }
  const kindLabel = rename ? '重命名项目' : dialog.mode === 'create-dir' ? '新建文件夹' : '新建文件';
  const title = rename ? (dialog.source === 'tree' ? '重命名文件夹' : '重命名项目') : kindLabel; const actionLabel = rename ? '保存' : dialog.mode === 'create-dir' ? '创建文件夹' : '创建文件';
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay', 'data-dialog-kind': dialog.mode, onMouseDown: event => { if (event.target === event.currentTarget) requestClose(); } },
    h('div', { className: 'sd-dialog small xd-file-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-entry-dialog-title', 'aria-describedby': 'xd-entry-dialog-desc', onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); requestClose(); } } },
      h('header', { className: 'sd-dialog-head' }, h('div', null, h('span', { id: 'xd-entry-dialog-title' }, title)), h('button', { type: 'button', className: 'sd-iconbtn', onClick: requestClose, disabled: busy, 'aria-label': '关闭' + kindLabel + '对话框' }, '✕')),
      h('form', { className: 'sd-dialog-body xd-file-dialog-body', onSubmit: submit },
        h('p', { id: 'xd-entry-dialog-desc', className: 'xd-dialog-desc' }, rename ? '在「' + dialog.dir + '」中重命名「' + dialog.oldName + '」；仅改变名称，不覆盖其他项目。' : '在「' + dialog.dir + '」中新建' + (dialog.mode === 'create-dir' ? '文件夹' : '文件') + '；不会覆盖已有项目。'),
        h('label', { className: 'sd-field xd-dialog-field' }, '名称', h('input', { ref: inputRef, className: 'sd-input', 'aria-label': '名称', value, autoComplete: 'off', spellCheck: false, 'aria-invalid': Boolean(error), 'aria-describedby': error ? 'xd-entry-dialog-error' : 'xd-entry-dialog-hint', onChange: event => setValue(event.target.value), disabled: busy })),
        error ? h('div', { id: 'xd-entry-dialog-error', className: 'xd-error-inline xd-dialog-error', role: 'alert' }, error) : null,
        h('p', { id: 'xd-entry-dialog-hint', className: 'xd-dialog-hint' }, rename ? 'Esc 取消；名称不合法或与同目录现有项目重名时不会发送请求。' : 'Esc 取消；名称不能包含 / 或 \\，且不会覆盖同名项目。'),
        h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost', onClick: requestClose, disabled: busy }, '取消'), h('button', { type: 'submit', className: 'sd-btn primary xd-dialog-submit', disabled: busy }, busy ? '处理中…' : actionLabel)))));
}

function deleteResultNotice(job, task) {
  const deleted = Number.isFinite(task.deletedCount) ? task.deletedCount : (task.deleted || []).length; const remaining = Array.from(task.remaining || []); const failed = Array.from(task.failed || []); const selected = job.rootPaths.length || job.names.length;
  const remainingNames = remaining.slice(0, 4).map(path => path.slice(path.lastIndexOf('/') + 1)).join('、') + (remaining.length > 4 ? ' 等' : '');
  if (task.status === 'cancelled') {
    return remaining.length === 0
      ? { kind: 'cancelled', status: 'cancelled', title: '删除已结束（收到取消请求）', text: '已删除 ' + deleted + ' 项；取消请求到达时已没有未完成的选中项目。已删除内容不会回滚。' }
      : { kind: 'cancelled', status: 'cancelled', title: '删除已取消', text: '已删除 ' + deleted + ' 项；' + remaining.length + ' 个选中项目未完成/保留。已发出的删除请求已结束，未完成的项目不会删除；已删除内容不会回滚。' + (remainingNames ? '未完成/保留：' + remainingNames + '。' : '') };
  }
  if (task.status === 'failed' || failed.length > 0 || remaining.length > 0) {
    const first = (failed[0] && failed[0].message) || '服务器未删除部分项目';
    return { kind: 'failed', status: 'failed', title: '删除部分失败', text: '已删除 ' + deleted + ' 项；仍有 ' + remaining.length + ' 个选中项目未删除，记录到 ' + failed.length + ' 个错误。首个错误：' + first + (remainingNames ? '未删除/保留：' + remainingNames + '。' : '') };
  }
  return { kind: 'success', status: 'completed', title: '删除完成', text: '已删除 ' + deleted + ' 项（' + selected + ' 个选中项目）。', detail: job.includesDirectory ? '所选文件夹已连同内容递归删除，未回滚。' : '' };
}

function DeleteDialog({ h, R, job, api, sessionId, controller, pollMs = 70, onClose, onFinished }) {
  const [phase, setPhase] = R.useState('confirm'); const [task, setTask] = R.useState(null); const [cancelBusy, setCancelBusy] = R.useState(false); const [error, setError] = R.useState(''); const [cancelError, setCancelError] = R.useState('');
  const mounted = R.useRef(true); const runRef = R.useRef(0);
  R.useEffect(() => () => { mounted.current = false; runRef.current += 1; }, []);
  const uncertainNotice = () => ({ kind: 'uncertain', status: 'uncertain', title: '删除结果未知', text: (error || '无法确认删除任务的最终状态。') + ' 已请求重新读取当前目录；已发出的删除请求可能已经生效，不会自动回滚，请核对剩余项目。' });
  const dismiss = () => { if (phase === 'confirm') onClose(null); else if (phase === 'error') onClose(uncertainNotice()); };
  async function follow(jobId, first) {
    const run = ++runRef.current; let latest = first;
    try {
      for (;;) {
        if (!mounted.current || runRef.current !== run) return; setTask(latest); if (DELETE_TERMINAL.has(latest.status)) break;
        await new Promise(resolve => setTimeout(resolve, pollMs)); if (!mounted.current || runRef.current !== run) return;
        const response = await api('/files/delete-status?sessionId=' + encodeURIComponent(sessionId) + '&taskId=' + encodeURIComponent(jobId)); latest = response.task;
      }
      await controller.afterDelete({ targets: job.rootPaths, result: latest }); if (!mounted.current || runRef.current !== run) return;
      onFinished(deleteResultNotice(job, latest));
    } catch (err) {
      if (!mounted.current || runRef.current !== run) return; setError('无法确认删除任务的最终状态：' + errorText(err) + '。'); setPhase('error');
      try { await controller.refresh(); } catch { /* retain the error and let the user inspect the listing */ }
    }
  }
  async function start() {
    if (phase !== 'confirm') return; setError(''); setPhase('running'); let created;
    try { created = await api('/files/delete', { method: 'POST', body: { sessionId, dir: job.dir, names: job.names } }); }
    catch (err) { if (!mounted.current) return; setPhase('confirm'); setError('删除请求未被服务器接受：' + errorText(err)); return; }
    if (!mounted.current) return; const initial = created && created.task;
    if (!initial) { setPhase('error'); setError('服务器未返回删除任务状态；未自动重试。'); return; }
    setTask(initial); await follow(initial.id, initial);
  }
  async function requestCancel() {
    if (!task || cancelBusy || task.cancelRequested || DELETE_TERMINAL.has(task.status)) return;
    setCancelBusy(true); setCancelError('');
    try { const response = await api('/files/delete-cancel', { method: 'POST', body: { sessionId, taskId: task.id } }); if (!mounted.current) return; if (response && response.task) setTask(response.task); }
    catch (err) { if (mounted.current) setCancelError('取消请求未送达：' + errorText(err) + '；删除可能仍在继续。'); }
    finally { if (mounted.current) setCancelBusy(false); }
  }
  const deletedCount = task ? task.deletedCount : 0; const remainingCount = task ? task.remaining.length : job.rootPaths.length; const terminal = task && DELETE_TERMINAL.has(task.status);
  const title = phase === 'confirm' ? '确认删除' : phase === 'error' ? '删除结果未知' : task && task.cancelRequested ? '正在取消删除' : '正在删除';
  const header = h('header', { className: 'sd-dialog-head' }, h('div', null, h('span', { id: 'xd-delete-title' }, title)), phase === 'running' ? null : h('button', { type: 'button', className: 'sd-iconbtn', onClick: dismiss, 'aria-label': phase === 'error' ? '关闭删除状态提示' : '关闭删除确认对话框' }, '✕'));
  let body;
  if (phase === 'confirm') {
    body = h(R.Fragment, null,
      h('div', { className: 'sd-dialog-body xd-file-dialog-body' },
        h('p', { id: 'xd-delete-desc', className: 'xd-dialog-desc' }, '将删除「' + job.dir + '」中的以下 ' + job.rootPaths.length + ' 个选中项目：'),
        h('ul', { className: 'xd-dialog-targets', 'aria-label': '待删除项目' }, job.names.map((name, index) => h('li', { key: name }, job.targets && job.targets[index] && job.targets[index].type === 'directory' ? '文件夹 ' : '', name))),
        job.includesDirectory ? h('p', { className: 'xd-dialog-danger' }, '将递归删除所选文件夹及其中的全部内容，且不可恢复。') : null,
        job.includesSymlink ? h('p', { className: 'xd-dialog-symlink' }, '符号链接只删除链接本身，不跟随或删除链接目标的内容。') : null,
        job.includesDirectory ? null : h('p', { className: 'xd-dialog-danger' }, '所选项目删除后不可恢复。'),
        h('p', { className: 'xd-dialog-hint' }, '此时尚未发送删除请求。取消不会删除任何内容。'),
        error ? h('div', { className: 'xd-error-inline xd-dialog-error', role: 'alert' }, error) : null),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost', autoFocus: true, onClick: () => onClose(null) }, '取消'), h('button', { type: 'button', className: 'sd-btn danger xd-delete-confirm', disabled: false, onClick: start }, '删除')));
  } else if (phase === 'running') {
    body = h(R.Fragment, null,
      h('div', { className: 'sd-dialog-body xd-file-dialog-body', 'aria-busy': 'true' },
        h('p', { className: 'xd-dialog-desc' }, task && task.cancelRequested ? '正在取消：等待已经发出的删除请求结束，不再发出新的删除请求；已删除内容不会回滚。' : '正在删除所选项目；等待 SFTP 操作完成。'),
        h('div', { className: 'xd-delete-progress', role: 'status', 'aria-live': 'polite' }, h('strong', null, '已删除 ' + deletedCount + ' 项'), h('span', null, '选中 ' + job.rootPaths.length + ' 项，尚余 ' + remainingCount + ' 项顶层目标 · 进行中请求 ' + ((task && task.stats && task.stats.active) || 0) + (task && task.failedCount ? ' · 错误 ' + task.failedCount + ' 个' : ''))),
        cancelError ? h('div', { className: 'xd-error-inline xd-dialog-error', role: 'alert', style: { marginTop: '9px' } }, cancelError) : null),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('span', { className: 'xd-dialog-hint', style: { marginRight: 'auto' } }, '取消只停止后续队列；已发出的请求和已删除内容不会回滚。'), h('button', { type: 'button', className: 'sd-btn ghost xd-delete-cancel', disabled: !task || cancelBusy || Boolean(task.cancelRequested) || terminal, onClick: requestCancel }, terminal ? '正在更新目录…' : cancelBusy ? '正在发送取消…' : task && task.cancelRequested ? '正在取消…' : '取消删除')));
  } else {
    body = h(R.Fragment, null,
      h('div', { className: 'sd-dialog-body xd-file-dialog-body' }, h('p', { className: 'xd-dialog-error', role: 'alert' }, error), h('p', { className: 'xd-dialog-hint' }, '已请求重新读取当前目录。请关闭此提示并核对远端项目；系统不会自动重试，也不会声称删除成功。')),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn primary xd-delete-dismiss-error', onClick: dismiss }, '关闭并核对目录')));
  }
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay', 'data-delete-phase': phase, onMouseDown: event => { if (event.target === event.currentTarget) dismiss(); } },
    h('div', { className: 'sd-dialog small xd-file-dialog xd-delete-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-delete-title', 'aria-describedby': phase === 'confirm' ? 'xd-delete-desc' : undefined, 'aria-busy': phase === 'running' ? 'true' : undefined, onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); } } }, header, body));
}

export function uploadResultNotice(task) {
  const raw = task || {}; const state = raw.state; const items = Array.from(raw.items || []);
  const skipped = Math.max(Number(raw.skippedCount) || 0, items.filter(item => item && item.status === 'skipped').length);
  const failed = Array.from(raw.failedItems || []); const err = raw.error;
  // 服务端保留相对目标目录的清单路径；界面同时给出远端绝对路径，避免同名文件难以辨认。
  const failureRoot = raw.direction === 'upload' && typeof raw.remotePath === 'string' && raw.remotePath.startsWith('/') ? raw.remotePath : '';
  const failures = failed.map(item => {
    const rawPath = item && item.path !== undefined && item.path !== null ? String(item.path) : '';
    const path = rawPath && failureRoot && !rawPath.startsWith('/') ? joinRemotePath(failureRoot, rawPath) : (rawPath || '未命名项目');
    return { path, code: String((item && item.code) || 'TRANSFER_FAILED'), message: String((item && item.message) || '传输失败') };
  });
  const doneFiles = items.filter(item => item && item.kind === 'file' && item.status === 'done').length;
  const createdDirs = items.filter(item => item && item.kind === 'directory' && item.status === 'created').length;
  const mergedDirs = items.filter(item => item && item.kind === 'directory' && item.status === 'merged').length;
  const countText = '本次任务已确认写入 ' + doneFiles + ' 个文件、创建 ' + createdDirs + ' 个文件夹' + (mergedDirs ? '、沿用 ' + mergedDirs + ' 个已有文件夹' : '') + '；';
  if (state === 'done' && failures.length === 0) {
    let text = skipped > 0 ? '上传已完成；已跳过 ' + skipped + ' 个同名文件并保留目标旧版，其余项目已写入远端。' : '上传已完成，远端目录已刷新。';
    if (raw.conflictPolicy === 'skip') text += ' 本次采用跳过策略：同名文件保留，目标独有内容保留；同名文件夹仍合并。';
    else if (raw.conflictPolicy === 'overwrite') text += ' 本次采用覆盖策略：同名文件由本次内容替换；同名文件夹合并，目标独有内容保留。';
    return { status: 'completed', title: '上传完成', text: countText + text, failures };
  }
  if (state === 'failed' || failures.length > 0) {
    let detail = err ? ((err.code ? err.code + ' · ' : '') + (err.message || '')) : (failures[0] && (failures[0].code + ' · ' + failures[0].message)) || '服务器未完成上传';
    if (err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED') detail = '目标在上传前发生变化，出现了新的同名冲突；本次未覆盖新目标。请到传输页重试，届时会重新检查并确认当前目标';
    return { status: 'failed', title: '上传失败或部分失败', text: countText + '本次上传未完全成功：' + (skipped > 0 ? '跳过 ' + skipped + ' 个同名文件并保留目标旧版；' : '') + (err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED' ? '' : '记录到 ' + failures.length + ' 个失败项；') + detail + '。失败/类型不符的冲突目标不会被替换，已发出的其他写入不会自动回滚；请核对远端内容后在传输页重试。', failures };
  }
  if (state === 'cancelled') {
    const recorded = Number(raw.transferred) || 0; const planned = Number(raw.size) || 0;
    return { status: 'cancelled', title: '上传已取消', text: countText + (skipped > 0 ? '跳过 ' + skipped + ' 个同名文件并保留目标旧版；' : '') + '任务在完成前收到取消请求，已记录接收 ' + recorded + (planned ? ' / ' + planned : '') + ' 字节。已发布或已写入的内容不会回滚；未完成项目可能只写入临时分块或尚未开始，不会冒充成功。请核对远端内容。', failures };
  }
  return { status: 'unknown', title: '上传结果未知', text: '未能识别传输任务的最终状态；请到传输页核对，系统不会自动重复提交。', failures };
}


export function LocalDirectoryPicker({ h, R, api, initialPath, onCancel, onSelect }) {
  const [go, setGo] = R.useState(String(initialPath || '')); const [directory, setDirectory] = R.useState(''); const [parent, setParent] = R.useState(''); const [entries, setEntries] = R.useState([]);
  const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(true); const [pathKnown, setPathKnown] = R.useState(false);
  const generation = R.useRef(0); const rootRef = R.useRef(null); const inputRef = R.useRef(null); const dirtyRef = R.useRef(false);
  const join = (base, name) => { const separator = base.includes('\\') ? '\\' : '/'; return base.replace(/[\\/]+$/, '') + separator + name; };
  const load = async value => { const ticket = ++generation.current; const requested = String(value || ''); setLoading(true); setError(''); try { const data = await api('/local-files' + (requested ? '?directory=' + encodeURIComponent(requested) : '')); if (ticket !== generation.current) return; setDirectory(data.directory); setGo(data.directory); dirtyRef.current = false; setParent(data.parent || ''); setEntries(Array.from(data.entries || [])); setPathKnown(true); if (data.truncated) setError('此目录条目较多，仅显示前一部分；仍可直接输入完整目录路径并确认。'); } catch (cause) { if (ticket !== generation.current) return; setDirectory(''); setParent(''); setEntries([]); setPathKnown(false); setError(errorText(cause)); } finally { if (ticket === generation.current) setLoading(false); } };
  R.useEffect(() => { dirtyRef.current = false; void load(initialPath || ''); return () => { generation.current += 1; }; }, []);
  R.useEffect(() => { setTimeout(() => inputRef.current?.focus(), 0); }, []);
  const drop = () => { generation.current += 1; onCancel(); };
  const candidate = go.trim(); const absolute = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(candidate); const canChoose = Boolean(candidate && absolute && !loading);
  const choose = () => { if (!canChoose) return; generation.current += 1; onSelect(candidate); };
  const submit = event => { event.preventDefault(); if (!candidate || loading) return; dirtyRef.current = false; void load(candidate); };
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay xd-directory-overlay', 'data-directory-picker': 'true', onMouseDown: event => { if (event.target === event.currentTarget) drop(); } },
    h('div', { ref: rootRef, className: 'sd-dialog xd-directory-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择下载目录', onKeyDown: event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); drop(); } } },
      h('header', { className: 'sd-dialog-head' }, '选择下载目录'),
      h('div', { className: 'sd-dialog-body xd-directory-body' },
        h('p', { className: 'xd-dialog-desc' }, '选择远端项目下载到哪个本机目录。进入此对话框只读取本机目录；取消不会加入队列，也不会创建文件、文件夹或目录。'),
        h('form', { className: 'xd-directory-path', onSubmit: submit }, h('button', { type: 'button', className: 'sd-btn ghost', disabled: !parent || loading, onClick: () => { dirtyRef.current = false; void load(parent); } }, '上一级'), h('input', { ref: inputRef, type: 'text', className: 'sd-input xd-directory-input', 'aria-label': '本机目标目录路径', value: go, spellCheck: false, autoComplete: 'off', onChange: event => { dirtyRef.current = true; setGo(event.target.value); setPathKnown(false); } }), h('button', { type: 'submit', className: 'sd-btn ghost xd-directory-go', disabled: loading || !candidate }, '查看目录')),
        h('p', { className: 'xd-directory-current', 'aria-live': 'polite' }, loading ? '正在读取本机目录…' : directory ? '当前已查看：' + directory : '此路径当前无法列出；仍可确认使用它，下载开始时由服务端递归创建（若可写）。'),
        error ? h('div', { className: 'sd-banner error xd-directory-error', role: 'alert' }, error) : null,
        h('div', { className: 'xd-directory-list', role: 'listbox', 'aria-label': '本机目录内容', 'aria-busy': loading ? 'true' : 'false' },
          !loading && entries.length === 0 ? h('div', { className: 'xd-directory-empty' }, pathKnown ? '此目录为空，可选择它。' : '无法列出目录内容。') : null,
          entries.map(entry => entry.kind === 'directory' ? h('button', { key: entry.name, type: 'button', className: 'xd-directory-entry', role: 'option', 'aria-selected': 'false', title: join(directory, entry.name), disabled: loading, onClick: () => { dirtyRef.current = false; void load(join(directory, entry.name)); } }, '📁 ', entry.name, ' /') : (entry.kind === 'file' ? h('div', { key: entry.name, className: 'xd-directory-file', role: 'option', 'aria-disabled': 'true' }, '📄 ', entry.name) : null))),
        h('p', { className: 'xd-dialog-hint' }, '目标目录必须为绝对路径。确认后才会加入下载队列；已经存在同名项目时先展示冲突决策，取消不会创建下载文件或文件夹。')),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost xd-directory-cancel', onClick: drop }, '取消'), h('button', { type: 'button', className: 'sd-btn primary xd-directory-confirm', disabled: !canChoose, onClick: choose }, '选择此目录'))));
}

export function FilesTool({ h, R, api, sessionId, settings, notify }) {
  const controller = getFileBrowserController(api, sessionId);
  const [snapshot, setSnapshot] = R.useState(() => controller ? controller.getSnapshot() : { status: 'error', error: { code: 'NOT_CONNECTED', message: '缺少 SSH 会话' }, data: null, selectedNames: [], activeName: null, treeItems: [], inputPath: '', path: '', sort: { key: 'name', dir: 'asc' }, locale: 'zh', searchOpen: false, searchText: '', filter: '', visibleEntries: [] });
  const fileRef = R.useRef(null); const folderRef = R.useRef(null); const uploadButtonRef = R.useRef(null); const uploadRunRef = R.useRef(false); const uploadOpRef = R.useRef(null); const mountedRef = R.useRef(true); const pasteHandlerRef = R.useRef(null);
  const [busy, setBusy] = R.useState(''); const [conflictRequest, setConflictRequest] = R.useState(null); const [uploadNotice, setUploadNotice] = R.useState(null); const [uploadProgress, setUploadProgress] = R.useState(null);
  const [uploadActivity, setUploadActivity] = R.useState(null); const [dragTarget, setDragTarget] = R.useState(null); const [cancelBusy, setCancelBusy] = R.useState(false); const [uploadCancelError, setUploadCancelError] = R.useState('');
  const [menu, setMenu] = R.useState(null); const [entryDialog, setEntryDialog] = R.useState(null); const [deleteJob, setDeleteJob] = R.useState(null); const [deleteNotice, setDeleteNotice] = R.useState(null);
  const [downloadPicker, setDownloadPicker] = R.useState(null); const [downloadConflicts, setDownloadConflicts] = R.useState(null); const [downloadBusy, setDownloadBusy] = R.useState(false);
  const downloadButtonRef = R.useRef(null); const downloadToButtonRef = R.useRef(null); const downloadLockRef = R.useRef(false);
  R.useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  R.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onPaste = event => { if (pasteHandlerRef.current) pasteHandlerRef.current(event); };
    document.addEventListener('paste', onPaste); return () => document.removeEventListener('paste', onPaste);
  }, []);
  const menuSeqRef = R.useRef(0); const dialogSeqRef = R.useRef(0); const deleteSeqRef = R.useRef(0);
  const wrapRef = R.useRef(null); const savedScrollRef = R.useRef({ path: null, top: 0 });
  const searchBoxRef = R.useRef(null); const searchInputRef = R.useRef(null); const searchButtonRef = R.useRef(null); const wasSearchOpenRef = R.useRef(false);
  R.useEffect(() => { if (!controller) return undefined; const unsubscribe = controller.subscribe(setSnapshot); controller.ensureLoaded(); return unsubscribe; }, [controller]);
  R.useEffect(() => {
    if (!controller) return undefined; const syncLocale = () => controller.setLocale(documentFileLocale()); syncLocale();
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return undefined;
    const observer = new MutationObserver(syncLocale); observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] }); return () => observer.disconnect();
  }, [controller]);
  R.useEffect(() => {
    if (snapshot.searchOpen && !wasSearchOpenRef.current) { searchInputRef.current?.focus(); searchInputRef.current?.select?.(); }
    wasSearchOpenRef.current = Boolean(snapshot.searchOpen);
  }, [snapshot.searchOpen]);
  R.useEffect(() => {
    if (!controller || !snapshot.searchOpen) return undefined;
    const onPointerDown = event => { const box = searchBoxRef.current; if (box && box.contains(event.target)) return; controller.blurSearch(); };
    document.addEventListener('pointerdown', onPointerDown, true); return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [controller, snapshot.searchOpen, snapshot.searchText]);
  const revealActiveRow = () => {
    const wrap = wrapRef.current; const activeName = snapshot.activeName; if (!wrap || !activeName) return;
    const row = Array.from(wrap.querySelectorAll('tbody tr')).find(item => item.getAttribute('data-file-name') === activeName);
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  R.useEffect(() => {
    if (snapshot.status !== 'ready') return; const wrap = wrapRef.current; if (!wrap) return; const saved = savedScrollRef.current;
    if (saved.path === snapshot.path && Number.isFinite(saved.top)) wrap.scrollTop = saved.top; revealActiveRow();
  }, [snapshot.status, snapshot.filter]);
  R.useEffect(() => { if (snapshot.status === 'ready') revealActiveRow(); }, [snapshot.sort && snapshot.sort.key, snapshot.sort && snapshot.sort.dir]);
  if (!controller) return h('div', { className: 'xd-tool xd-files' }, h('div', { className: 'sd-banner error', role: 'status' }, '远端文件读取失败：缺少 SSH 会话'));
  const loading = snapshot.status === 'loading' || snapshot.status === 'idle'; const errorInfo = snapshot.error ? fileBrowserErrorMessage(snapshot.error) : null; const entries = (snapshot.data && snapshot.data.entries) || []; const visibleEntries = snapshot.visibleEntries || [];
  const selectedEntries = controller.selectedEntries(); const selectedEntry = selectedEntries.length === 1 ? selectedEntries[0] : null;
  const downloadableEntries = selectedEntries.filter(entry => entry && entry.broken !== true && (!entry.type || entry.type === 'file' || entry.type === 'directory'));
  const canDownload = selectedEntries.length > 0 && downloadableEntries.length === selectedEntries.length;
  const closeSearchAndFocus = () => { controller.closeSearch(); setTimeout(() => searchButtonRef.current?.focus(), 0); };
  const onSearchKeyDown = event => {
    if (event.key === 'Enter') { event.preventDefault(); controller.submitSearch(); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSearchAndFocus(); }
  };
  const finishUploadIssue = (title, text) => { const notice = { status: 'error', title, text }; if (mountedRef.current) { setUploadNotice(notice); notify(title + '：' + text, 'error'); } };
  const releaseUpload = () => { uploadRunRef.current = false; uploadOpRef.current = null; if (fileRef.current) fileRef.current.value = ''; if (folderRef.current) folderRef.current.value = ''; if (mountedRef.current) { setBusy(''); setUploadActivity(null); setCancelBusy(false); setDragTarget(null); setTimeout(() => uploadButtonRef.current?.focus(), 0); } };
  const cancelLocalUpload = () => { const op = uploadOpRef.current; if (!op || op.cancelRequested || op.phase === 'committing' || op.phase === 'accepted') return; op.cancelRequested = true; setCancelBusy(true); op.activity = { ...op.activity, phase: 'cancelling' }; if (mountedRef.current) setUploadActivity({ ...op.activity }); try { op.controller.abort(); } catch { /* the request may already have finished */ } };
  const cancelQueuedUpload = async () => { const id = (uploadOpRef.current && uploadOpRef.current.taskId) || (uploadProgress && uploadProgress.id); const current = uploadProgress; if (!id || !current || !['queued', 'running'].includes(current.state) || current.cancelRequested || cancelBusy) return; setCancelBusy(true); setUploadCancelError(''); try { await api('/transfers/cancel', { method: 'POST', body: { id } }); if (mountedRef.current) setUploadProgress(prev => prev && prev.id === id ? { ...prev, cancelRequested: true } : prev); } catch (err) { if (mountedRef.current) setUploadCancelError('取消请求未送达：' + errorText(err) + '；任务可能仍在继续。'); } finally { if (mountedRef.current) setCancelBusy(false); } };
  const runStagedUpload = async (request, policy) => {
    if (!request || !Array.isArray(request.files)) { releaseUpload(); return; }
    const files = request.files, dir = request.dir, manifest = request.manifest; const roots = Array.from(new Set([...(request.roots || []), ...((request.source && request.source.roots) || [])]));
    const op = { controller: new AbortController(), cancelRequested: false, stageId: null, phase: 'creating', taskId: null, path: '', activity: { phase: 'creating', index: 0, total: files.length, path: '', sentBytes: 0, totalBytes: Number(request.source && request.source.totalBytes) || 0 } }; uploadOpRef.current = op;
    setConflictRequest(null); setUploadNotice(null); setUploadProgress(null); setUploadCancelError(''); setCancelBusy(false); setBusy('staging'); setUploadActivity({ ...op.activity });
    const syncActivity = patch => { op.activity = { ...op.activity, ...patch }; if (mountedRef.current) setUploadActivity({ ...op.activity }); };
    let stage = null, committed = false, commitAttempted = false, aborted = false, abortError = null;
    try {
      const created = await api('/transfers/upload-stage', { method: 'POST', body: { sessionId, remoteDir: dir, manifest, ...(policy ? { conflictPolicy: policy } : {}) } });
      stage = created && created.stage; if (!stage || !stage.id) throw Object.assign(new Error('服务器未返回上传暂存标识'), { code: 'STAGE_RESPONSE_INVALID' }); op.stageId = stage.id;
      if (op.cancelRequested) throw Object.assign(new Error('上传已在提交前取消'), { code: 'LOCAL_UPLOAD_CANCELLED' });
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]; if (op.cancelRequested) throw Object.assign(new Error('上传已在提交前取消'), { code: 'LOCAL_UPLOAD_CANCELLED' });
        op.path = file.path; syncActivity({ phase: 'writing', index: index + 1, path: file.path });
        await api('/transfers/upload-stage/file?stageId=' + encodeURIComponent(stage.id) + '&path=' + encodeURIComponent(file.path), { method: 'PUT', rawBody: file.file, headers: { 'Content-Type': 'application/octet-stream' }, signal: op.controller.signal });
        syncActivity({ sentBytes: op.activity.sentBytes + Number(file.size || 0) });
      }
      if (op.cancelRequested) throw Object.assign(new Error('上传已在提交前取消'), { code: 'LOCAL_UPLOAD_CANCELLED' });
      op.phase = 'committing'; syncActivity({ phase: 'committing', path: '' }); if (mountedRef.current) setBusy('uploading');
      commitAttempted = true;
      const result = await api('/transfers/upload-stage/commit', { method: 'POST', body: { stageId: stage.id, ...(policy ? { conflictPolicy: policy } : {}) } });
      committed = true; op.phase = 'accepted'; op.activity = { ...op.activity, phase: 'accepted' }; const transfer = result && (result.transfer || (Array.isArray(result.transfers) && result.transfers[0])); if (!transfer || !transfer.id) throw Object.assign(new Error('服务器未返回传输任务'), { code: 'TRANSFER_RESPONSE_INVALID' });
      op.taskId = transfer.id; if (mountedRef.current) { setUploadActivity({ ...op.activity }); setUploadProgress(transfer); }
      try { notify(policy === 'skip' ? '已确认跳过同名文件；其余可传输项目已加入队列。' : policy === 'overwrite' ? '已确认覆盖同名文件并合并文件夹；上传已加入队列。' : '上传已加入队列；将按当前冲突状态执行。', ''); } catch { /* a presentation notification never changes an accepted transfer */ }
      let latest = transfer;
      while (!TRANSFER_TERMINAL.has(latest.state)) {
        await new Promise(resolve => setTimeout(resolve, 80)); const listed = await api('/transfers/list'); const next = (listed.transfers || []).find(item => item.id === transfer.id);
        if (!next) throw Object.assign(new Error('传输队列中找不到刚提交的任务'), { code: 'TRANSFER_NOT_FOUND' }); latest = next;
        if (mountedRef.current) setUploadProgress(prev => ({ ...latest, cancelRequested: Boolean(latest.cancelRequested || (prev && prev.id === latest.id && prev.cancelRequested)) }));
      }
      if (mountedRef.current) { const notice = uploadResultNotice(latest); setUploadNotice(notice); if (notice.status === 'failed') notify('上传失败或部分失败：' + notice.text, 'error'); else if (notice.status === 'cancelled') notify('上传已取消：' + notice.text, ''); }
      try { await controller.afterUpload({ dir, roots }); } catch { /* the terminal status remains valid if refreshing the directory fails */ }
    } catch (err) {
      if (stage && !committed) { try { await api('/transfers/upload-stage/abort', { method: 'POST', body: { stageId: stage.id } }); aborted = true; } catch (cleanupError) { abortError = cleanupError; } }
      if (!mountedRef.current) return;
      if (commitAttempted || committed) {
        if (aborted) finishUploadIssue('上传未提交', '服务器已确认本次暂存未提交，传输任务未入队，也未修改远端目标。提交时未能完成：' + errorText(err) + '。');
        else { finishUploadIssue('上传提交结果未知', '无法确认提交是否已被服务器接受：' + errorText(err) + '。可能已在传输队列中；请到传输页核对，系统不会自动重复提交。'); void controller.refresh(); }
      } else if (op.cancelRequested && (aborted || (err && err.code === 'LOCAL_UPLOAD_CANCELLED' && !stage))) {
        const notice = { status: 'cancelled', title: '上传已取消', text: '本次上传已取消，没有提交传输任务，也没有修改远端目标。', failures: [] };
        if (aborted) notice.text = '本次私有暂存已丢弃；没有提交传输任务，也没有修改远端目标。'; setUploadNotice(notice); notify('上传已取消：' + notice.text, '');
      } else if (op.cancelRequested) { finishUploadIssue('上传取消，暂存清理未确认', '已停止读取本机文件，但服务器未确认清理本次私有暂存' + (abortError ? '：' + errorText(abortError) : '') + '。传输任务未提交，远端目标未修改；请核对服务状态后再试。'); }
      else if (aborted) { finishUploadIssue('无法完整读取本机文件，上传未提交', (op.path ? '读取或发送「' + op.path + '」失败：' : '上传暂存失败：') + errorText(err) + '。文件可能不可读、已移动、发生变化，或本机连接中断。服务器已清理本次暂存，未提交传输任务，未修改远端目标。'); }
      else { finishUploadIssue('上传未完成，暂存清理未确认', (op.path ? '读取或发送「' + op.path + '」失败：' : '上传暂存失败：') + errorText(err) + (abortError ? '；清理也失败：' + errorText(abortError) : '') + '。传输任务未提交，远端目标未修改；本次暂存可能仍留在私有目录，请核对服务状态后再试。'); }
    } finally {
      if (uploadOpRef.current === op) uploadOpRef.current = null; releaseUpload();
    }
  };
  const beginUpload = async (targetDir, collect) => {
    if (uploadRunRef.current) return; const now = controller.getSnapshot(); if (now.status !== 'ready' || !now.data || now.disconnected) return;
    const dir = targetDir || now.data.path || '.'; uploadRunRef.current = true; let keepLock = false, handedOff = false; setBusy('reading'); setUploadNotice(null); setUploadProgress(null); setUploadCancelError(''); setUploadActivity(null);
    try {
      let source; try { source = await collect(); }
      catch (err) { if (err && (err.name === 'AbortError' || err.code === 'SOURCE_PICK_CANCELLED')) return; if (mountedRef.current) finishUploadIssue('无法读取上传源', errorText(err)); return; }
      if (!mountedRef.current || !source || !Array.isArray(source.manifest) || !source.manifest.length) return;
      const manifest = source.manifest; if (mountedRef.current) setBusy('checking'); let preview;
      try { preview = await api('/transfers/conflicts', { method: 'POST', body: { sessionId, direction: 'upload', remoteDir: dir, manifest } }); }
      catch (err) { if (mountedRef.current) finishUploadIssue('上传前检查失败', '未能读取当前目标以检查冲突：' + errorText(err) + '。未发送任何暂存或写入请求，也未加入队列。'); return; }
      if (!mountedRef.current) return; const conflicts = Array.from((preview && preview.conflicts) || []); const skipConfirmation = Boolean(settings && settings['transfer.confirmOverwrite'] === false);
      if (preview && preview.hasConflicts && conflicts.length && !skipConfirmation) { setConflictRequest({ source, files: source.files, roots: source.roots, dir, manifest, conflicts, direction: 'upload' }); setBusy(''); keepLock = true; return; }
      handedOff = true; await runStagedUpload({ source, files: source.files, roots: source.roots, dir, manifest }, skipConfirmation ? 'overwrite' : undefined);
    } finally { if (!keepLock && !handedOff) releaseUpload(); }
  };
  const cancelUploadDecision = () => { uploadRunRef.current = false; uploadOpRef.current = null; setConflictRequest(null); setBusy(''); setUploadActivity(null); setCancelBusy(false); notify('已取消上传：没有暂存或写入任何内容，也没有加入传输队列。', ''); setTimeout(() => uploadButtonRef.current?.focus(), 0); };
  const uploadFiles = fileList => { const selected = fileList; return beginUpload(null, () => collectSelectedFiles(selected)); };
  const chooseUploadFiles = () => { if (!uploadUnavailable() && fileRef.current) fileRef.current.click(); };
  const chooseUploadFolder = () => { if (uploadUnavailable()) return; if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') { void beginUpload(null, async () => { let handle; try { handle = await window.showDirectoryPicker({ mode: 'read' }); } catch (error) { if (error && error.name === 'AbortError') return null; throw error; } return collectDirectoryHandle(handle); }); } else if (folderRef.current) folderRef.current.click(); };
  const pasteUpload = targetDir => { if (uploadUnavailable()) return; const clipboard = typeof navigator !== 'undefined' && navigator.clipboard; if (!clipboard || typeof clipboard.read !== 'function') { finishUploadIssue('无法读取剪贴板中的文件', '当前浏览器不提供读取剪贴板文件的接口。请复制文件后，在文件表按 Ctrl+V 或用上传按钮选择文件。'); return; } return beginUpload(targetDir || null, async () => { let items; try { items = await clipboard.read(); } catch (cause) { throw Object.assign(new Error('浏览器未允许读取剪贴板文件（' + errorText(cause) + '）。请允许剪贴板访问，或复制文件后在文件表按 Ctrl+V。'), { code: 'CLIPBOARD_READ_FAILED', cause }); } return collectClipboardItems(items); }); };
  const notifyDownloadProblem = (title, text) => { if (mountedRef.current) notify(title + '：' + text, 'error'); };
  const enqueueDownloadItems = async (items, destinationDir, policy) => {
    const added = []; let failure = null;
    for (const item of items) {
      try {
        const body = { sessionId, remotePath: item.remotePath, destinationDir, requiresPolicy: false }; if (policy) body.conflictPolicy = policy;
        const result = await api('/transfers/download', { method: 'POST', body }); const transfer = result && (result.transfer || (result.transfers && result.transfers[0])); if (!transfer || !transfer.id) throw Object.assign(new Error('服务器未返回下载任务'), { code: 'TRANSFER_RESPONSE_INVALID' }); added.push(item.name);
      } catch (err) { failure = err; break; }
    }
    if (failure && added.length) notifyDownloadProblem('下载仅部分加入队列', '已按顺序加入 ' + added.length + ' 项；其余项目未加入：' + errorText(failure) + '。已入队任务保留，不会自动撤回。请到传输页核对结果，未入队项目需重新发起下载。');
    else if (failure) notifyDownloadProblem('下载未加入队列', errorText(failure) + '。未创建下载文件或文件夹。');
    else notify('已加入下载队列：' + added.length + ' 项 → ' + destinationDir + '。' + (policy === 'overwrite' ? '已确认覆盖（同名文件夹合并、类型不符仍失败）。' : policy === 'skip' ? '已确认跳过同名文件（文件夹合并、类型不符仍失败）。' : '将按当前目标执行。') + '完成后可到传输页打开或定位本机文件。', '');
  };
  const queueDownloadItems = async (items, destinationDir) => {
    const conflicts = [];
    try {
      for (const item of items) {
        const preview = await api('/transfers/conflicts', { method: 'POST', body: { sessionId, direction: 'download', remotePath: item.remotePath, destinationDir } });
        for (const conflict of Array.from((preview && preview.conflicts) || [])) conflicts.push(conflict);
      }
    } catch (err) { notifyDownloadProblem('下载前冲突检查失败', errorText(err) + '。未加入任何下载任务，未写入本机目标。'); return; }
    if (!mountedRef.current) return;
    if (conflicts.length && (!settings || settings['transfer.confirmOverwrite'] !== false)) {
      setDownloadConflicts({ items, destinationDir, conflicts, direction: 'download' }); return;
    }
    await enqueueDownloadItems(items, destinationDir, conflicts.length ? 'overwrite' : undefined);
  };
  const startDownload = async (items, mode = 'standard') => {
    if (downloadLockRef.current || !items.length) return; downloadLockRef.current = true; setDownloadBusy(true);
    try {
      const answer = await api('/transfers/preferences'); const preferences = (answer && answer.preferences) || {}; const directory = typeof preferences.directory === 'string' ? preferences.directory : '';
      if (mode === 'choose' || preferences.askDownloadLocation) { if (mountedRef.current) setDownloadPicker({ items, initialPath: directory }); return; }
      if (!directory) throw Object.assign(new Error('服务器未解析默认下载目录'), { code: 'DOWNLOAD_DIRECTORY_UNAVAILABLE' });
      await queueDownloadItems(items, directory);
    } catch (err) { notifyDownloadProblem('无法开始下载', errorText(err) + '。未加入下载队列。'); }
    finally { downloadLockRef.current = false; if (mountedRef.current) setDownloadBusy(false); }
  };
  const downloadSelected = (mode = 'standard') => {
    if (downloadBusy || downloadPicker || downloadConflicts) return; const now = controller.getSnapshot(); if (now.status !== 'ready' || !now.data || now.disconnected) return;
    const entries = controller.selectedEntries(); if (!entries.length || entries.some(entry => !entry || entry.broken === true || (entry.type && entry.type !== 'file' && entry.type !== 'directory'))) return;
    const dir = currentDir(); const items = entries.map(entry => ({ name: entry.name, type: entry.type || 'file', remotePath: joinRemotePath(dir, entry.name) })); void startDownload(items, mode);
  };
  const downloadDirectoryFromTree = (path, mode) => { if (!path || path === '/' || downloadBusy || downloadPicker || downloadConflicts) return; const name = path.slice(path.lastIndexOf('/') + 1); void startDownload([{ name, type: 'directory', remotePath: path }], mode); };
  const chooseDownloadDestination = destinationDir => { const pending = downloadPicker; if (!pending) return; setDownloadPicker(null); if (downloadLockRef.current) return; downloadLockRef.current = true; setDownloadBusy(true); void (async () => { try { await queueDownloadItems(pending.items, String(destinationDir)); } finally { downloadLockRef.current = false; if (mountedRef.current) setDownloadBusy(false); } })(); };
  const cancelDownloadDestination = () => { setDownloadPicker(null); setTimeout(() => downloadButtonRef.current?.focus(), 0); notify('已取消下载：未加入队列，未创建任何下载文件、文件夹或目标目录。', ''); };
  const chooseDownloadConflict = policy => { const pending = downloadConflicts; setDownloadConflicts(null); if (!pending || downloadLockRef.current) return; downloadLockRef.current = true; setDownloadBusy(true); void (async () => { try { await enqueueDownloadItems(pending.items, pending.destinationDir, policy); } finally { downloadLockRef.current = false; if (mountedRef.current) setDownloadBusy(false); } })(); };
  const cancelDownloadConflict = () => { setDownloadConflicts(null); notify('已取消下载：未覆盖、合并或跳过任何本机目标，未加入队列，也未创建下载文件或文件夹。', ''); setTimeout(() => downloadButtonRef.current?.focus(), 0); };
  const currentDir = () => { const now = controller.getSnapshot(); return (now.data && now.data.path) || now.path || '/'; };
  const closeMenu = restoreFocus => { const trigger = menu && menu.trigger; setMenu(null); if (restoreFocus) setTimeout(() => { if (trigger && trigger.isConnected) trigger.focus?.(); }, 0); };
  const uploadUnavailable = () => Boolean(uploadRunRef.current || ['reading', 'checking', 'staging', 'uploading'].includes(busy) || downloadBusy || downloadPicker || downloadConflicts || loading || !snapshot.data || snapshot.disconnected || conflictRequest || entryDialog || deleteJob);
  const hasFilePayload = event => { const dt = event && event.dataTransfer; return Boolean(dt && Array.from(dt.types || []).includes('Files')); };
  const acceptDrag = (event, path) => {
    if (!hasFilePayload(event)) return; event.preventDefault(); event.stopPropagation();
    if (uploadUnavailable()) { if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'; setDragTarget(null); return; }
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; setDragTarget(previous => previous === path ? previous : path);
  };
  const leaveDrag = (event, path) => { if (event.currentTarget.contains(event.relatedTarget)) return; setDragTarget(previous => path === undefined || previous === path ? null : previous); };
  const dropUpload = (event, targetDir) => {
    if (!hasFilePayload(event)) return; event.preventDefault(); event.stopPropagation(); const dt = event.dataTransfer; setDragTarget(null); if (uploadUnavailable()) return;
    void beginUpload(targetDir || null, () => collectDataTransfer(dt));
  };
  pasteHandlerRef.current = event => {
    if (!event || event.defaultPrevented || menu || entryDialog || deleteJob || conflictRequest) return; const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) || (target && typeof target.closest === 'function' && target.closest('[role="dialog"],[role="alertdialog"]'))) return;
    const dt = event.clipboardData; if (!dt || (!Array.from(dt.types || []).includes('Files') && !(dt.files && dt.files.length))) return;
    event.preventDefault(); if (uploadUnavailable()) return; void beginUpload(null, () => collectDataTransfer(dt));
  };
  const openTableMenu = (event, entry) => {
    event.preventDefault(); event.stopPropagation(); const selectedBefore = controller.getSnapshot().selectedNames || [];
    if (entry && !selectedBefore.includes(entry.name)) controller.clickEntry(entry);
    const selected = controller.selectedEntries(); const items = [{ id: 'create-directory', label: '新建文件夹' }, { id: 'create-file', label: '新建文件' }, { id: 'paste', label: '粘贴', disabled: uploadUnavailable() }];
    if (selected.length === 1) items.push({ id: 'rename', label: '重命名' });
    if (selected.length > 0) { const valid = selected.every(entry => entry && entry.broken !== true && (!entry.type || entry.type === 'file' || entry.type === 'directory')); items.push({ id: 'download', label: '下载', disabled: !valid }, { id: 'download-to', label: '下载到…', disabled: !valid }, { id: 'delete', label: '删除', danger: true }); }
    setMenu({ key: ++menuSeqRef.current, kind: 'table', x: event.clientX, y: event.clientY, items, trigger: event.currentTarget });
  };
  const openTreeMenu = (event, item) => {
    event.preventDefault(); event.stopPropagation(); const path = item.path; const items = [{ id: 'create-directory', label: '新建文件夹' }, { id: 'create-file', label: '新建文件' }, { id: 'paste', label: '粘贴', disabled: uploadUnavailable() }];
    if (path !== '/') items.push({ id: 'download', label: '下载文件夹' }, { id: 'download-to', label: '下载文件夹到…' }, { id: 'rename', label: '重命名' }, { id: 'delete', label: '删除', danger: true });
    setMenu({ key: ++menuSeqRef.current, kind: 'tree', targetPath: path, x: event.clientX, y: event.clientY, items, trigger: event.currentTarget });
  };
  const openCurrentDirMenu = event => {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('tr[data-file-name],button,input,a,select,textarea,[role="dialog"],[role="alertdialog"]')) return;
    const now = controller.getSnapshot();
    if (now.status !== 'ready' || !now.data || now.disconnected || loading) return;
    event.preventDefault(); event.stopPropagation();
    setMenu({ key: ++menuSeqRef.current, kind: 'table', items: [{ id: 'create-directory', label: '新建文件夹' }, { id: 'create-file', label: '新建文件' }, { id: 'paste', label: '粘贴', disabled: uploadUnavailable() }], x: event.clientX, y: event.clientY, trigger: event.currentTarget });
  };
  const openUploadMenu = event => {
    event.preventDefault(); event.stopPropagation(); const unavailable = uploadUnavailable();
    setMenu({ key: ++menuSeqRef.current, kind: 'upload', items: [{ id: 'upload-files', label: '上传文件…', disabled: unavailable }, { id: 'upload-folder', label: '上传文件夹…', disabled: unavailable }, { id: 'paste', label: '粘贴', disabled: unavailable }], x: event.clientX, y: event.clientY, trigger: event.currentTarget });
  };
  const openRenameForEntry = entry => {
    const dir = currentDir(); setEntryDialog({ key: ++dialogSeqRef.current, mode: 'rename', source: 'table', dir, oldName: entry.name, type: entry.type || 'file' });
  };
  const requestTableDelete = (selected, dir) => {
    if (!selected.length) return; setDeleteNotice(null);
    setDeleteJob({ key: ++deleteSeqRef.current, source: 'table', dir, names: selected.map(entry => entry.name), rootPaths: selected.map(entry => joinRemotePath(dir, entry.name)), includesDirectory: selected.some(entry => entry.type === 'directory'), includesSymlink: selected.some(entry => entry.type === 'symlink'), targets: selected.map(entry => ({ name: entry.name, type: entry.type || 'file' })) });
  };
  const handleMenuAction = id => {
    const activeMenu = menu; if (!activeMenu) return; setMenu(null); const dir = currentDir();
    if (id === 'upload-files') { chooseUploadFiles(); return; }
    if (id === 'upload-folder') { chooseUploadFolder(); return; }
    if (id === 'paste') { void pasteUpload(activeMenu.kind === 'tree' ? activeMenu.targetPath : null); return; }
    if (id === 'download' || id === 'download-to') {
      const mode = id === 'download-to' ? 'choose' : 'standard';
      if (activeMenu.kind === 'tree') downloadDirectoryFromTree(activeMenu.targetPath, mode); else downloadSelected(mode);
      return;
    }
    if (id === 'create-directory' || id === 'create-file') {
      const targetDir = activeMenu.kind === 'tree' ? activeMenu.targetPath : dir;
      setEntryDialog({ key: ++dialogSeqRef.current, mode: id === 'create-directory' ? 'create-dir' : 'create-file', source: activeMenu.kind, dir: targetDir }); return;
    }
    if (id === 'rename') {
      if (activeMenu.kind === 'table') { const selected = controller.selectedEntries(); if (selected.length === 1) openRenameForEntry(selected[0]); return; }
      const targetPath = activeMenu.targetPath; if (!targetPath || targetPath === '/') return;
      setEntryDialog({ key: ++dialogSeqRef.current, mode: 'rename', source: 'tree', dir: remoteParent(targetPath), oldName: targetPath.slice(targetPath.lastIndexOf('/') + 1), type: 'directory' }); return;
    }
    if (id === 'delete') {
      if (activeMenu.kind === 'table') { requestTableDelete(controller.selectedEntries(), dir); return; }
      const targetPath = activeMenu.targetPath; if (!targetPath || targetPath === '/') return; const name = targetPath.slice(targetPath.lastIndexOf('/') + 1);
      setDeleteNotice(null); setDeleteJob({ key: ++deleteSeqRef.current, source: 'tree', dir: remoteParent(targetPath), names: [name], rootPaths: [targetPath], includesDirectory: true, includesSymlink: false, targets: [{ name, type: 'directory' }] });
    }
  };
  const onTableKeyDown = event => {
    if (event.defaultPrevented || menu || entryDialog || deleteJob) return; const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    if (event.key === 'F2') { if (selectedEntries.length === 1) { event.preventDefault(); openRenameForEntry(selectedEntries[0]); } return; }
    if ((event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.altKey) || (event.key === 'Backspace' && event.metaKey && !event.ctrlKey && !event.altKey)) { if (selectedEntries.length > 0) { event.preventDefault(); requestTableDelete(selectedEntries, currentDir()); } }
  };
  const onEntryDone = message => { setEntryDialog(null); if (message) notify(message, ''); };
  const onDeleteClose = notice => { setDeleteJob(null); if (notice) setDeleteNotice(notice); };
  const onDeleteFinished = notice => { setDeleteJob(null); setDeleteNotice(notice); };
  const onRowKeyDown = (event, entry, index) => {
    const next = controller.keyboardMove(index, event.key, visibleEntries.length);
    if (next !== null) { event.preventDefault(); const nextEntry = visibleEntries[next]; controller.selectNames([nextEntry.name], nextEntry.name); const row = event.currentTarget.parentElement?.querySelector('tr[data-file-index="' + next + '"]'); row?.focus(); return; }
    if (event.key === ' ' || event.key === 'Spacebar') { event.preventDefault(); controller.clickEntry(entry, { toggle: true }); return; }
    if (event.key === 'Enter') { event.preventDefault(); if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); else controller.clickEntry(entry); }
  };
  const focusIndex = Math.max(0, visibleEntries.findIndex(entry => entry.name === (snapshot.activeName || visibleEntries[0]?.name)));
  const sortState = snapshot.sort || { key: 'name', dir: 'asc' }; const sortDir = sortState.dir === 'desc' ? 'desc' : 'asc';
  const countText = snapshot.status === 'ready' ? (snapshot.filter ? '共 ' + entries.length + ' 项 · 匹配 ' + visibleEntries.length + ' 项' : '共 ' + entries.length + ' 项') : '';
  const localActivity = uploadActivity && uploadActivity.phase !== 'accepted' ? uploadActivity : null;
  const taskActive = busy === 'uploading' && uploadProgress && ['queued', 'running'].includes(uploadProgress.state) ? uploadProgress : null;
  const taskItems = taskActive ? (Array.isArray(taskActive.items) ? taskActive.items : []) : [];
  const taskDone = taskItems.filter(item => item.kind === 'file' && item.status === 'done').length;
  const taskCreated = taskItems.filter(item => item.kind === 'directory' && item.status === 'created').length;
  const taskMerged = taskItems.filter(item => item.kind === 'directory' && item.status === 'merged').length;
  const taskSize = Math.max(0, Number(taskActive && taskActive.size) || 0), taskBytes = Math.max(0, Number(taskActive && taskActive.transferred) || 0);
  const taskPercent = taskActive ? (taskActive.state === 'running' && taskSize === 0 ? 100 : Math.min(100, Math.round(taskBytes * 100 / Math.max(1, taskSize)))) : 0;
  const uploadButtonLabel = busy === 'reading' ? '读取上传源…' : busy === 'checking' ? '检查冲突…' : busy === 'staging' ? (uploadActivity && uploadActivity.phase === 'cancelling' ? '正在取消…' : uploadActivity && uploadActivity.phase === 'committing' ? '提交传输…' : '写入私有暂存…') : busy === 'uploading' ? (uploadProgress && uploadProgress.state === 'queued' ? '等待传输队列…' : uploadProgress && uploadProgress.state === 'running' ? '上传中 ' + taskPercent + '%' : '提交传输…') : '上传文件…';
  const localPhaseLabel = localActivity ? ({ creating: '正在创建私有暂存…', writing: '正在读取并写入私有暂存', cancelling: '正在取消并清理私有暂存…', committing: '正在提交到传输队列；此阶段等待服务器确认…' }[localActivity.phase] || '正在准备上传…') : '';
  return h('div', { className: 'xd-tool xd-files' + (dragTarget !== null ? ' xd-upload-dragging' : ''), 'data-upload-state': busy || 'idle', onDragOver: event => acceptDrag(event, currentDir()), onDragLeave: event => leaveDrag(event), onDrop: event => dropUpload(event, null) },
    h('div', { className: 'xd-toolbar xd-files-toolbar' },
      h('button', { type: 'button', className: 'sd-btn ghost xd-files-up', onClick: () => controller.up(), disabled: !snapshot.path || loading, title: '返回上级目录' }, '上一级'),
      h('button', { type: 'button', className: 'sd-btn ghost xd-files-refresh', onClick: () => controller.refresh(), disabled: loading }, loading ? '载入中…' : '刷新'),
      h(AddressBar, { h, R, controller, snapshot, settings }),
      snapshot.searchOpen ? h('div', { ref: searchBoxRef, className: 'xd-file-search', role: 'search', 'aria-label': '筛选当前目录文件名' },
        h('input', { ref: searchInputRef, type: 'text', className: 'sd-input xd-file-search-input', 'aria-label': '筛选当前目录文件名', placeholder: '筛选当前目录文件名…', value: snapshot.searchText || '', spellCheck: false, autoComplete: 'off', onChange: event => controller.setSearchText(event.target.value), onKeyDown: onSearchKeyDown, onBlur: event => { const box = event.currentTarget.closest('.xd-file-search'); if (box && !box.contains(event.relatedTarget)) controller.blurSearch(); } }),
        h('button', { type: 'button', className: 'sd-btn ghost xd-file-search-clear', 'aria-label': '清空筛选并收起搜索', title: '清空筛选并收起搜索（Esc）', onClick: closeSearchAndFocus }, '×'))
      : h('button', { ref: searchButtonRef, type: 'button', className: 'sd-btn ghost xd-files-search-toggle', 'aria-label': '搜索当前目录文件名', title: '筛选当前目录文件名', onClick: () => controller.openSearch() }, '搜索'),
      h('input', { ref: fileRef, type: 'file', multiple: true, className: 'xd-file-input', 'aria-label': '选择要上传的本机文件', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('input', { ref: folderRef, type: 'file', multiple: true, className: 'xd-folder-input', 'aria-label': '选择要上传的本机文件夹', webkitdirectory: '', directory: '', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('button', { ref: uploadButtonRef, type: 'button', className: 'sd-btn xd-files-upload', onClick: chooseUploadFiles, onContextMenu: openUploadMenu, disabled: uploadUnavailable(), 'aria-busy': ['reading', 'checking', 'staging', 'uploading'].includes(busy), title: '先只读检查同名冲突，确认后以原始文件流写入私有暂存，再提交传输队列；右键可选择上传文件或文件夹及粘贴' }, uploadButtonLabel),
      h('button', { type: 'button', className: 'sd-btn xd-files-upload-folder', onClick: chooseUploadFolder, disabled: uploadUnavailable(), title: '选择本机文件夹：递归保留多级目录与空目录，不跟随目录外内容' }, busy === 'uploading' ? '上传队列进行中…' : '上传文件夹…'),
      h('button', { ref: downloadButtonRef, type: 'button', className: 'sd-btn primary xd-files-download', onClick: () => downloadSelected('standard'), disabled: !canDownload || uploadUnavailable(), title: '下载所选的普通文件或文件夹（文件夹含子项与空目录）。有同名冲突时先确认，不修改未确认的本机目标' }, downloadBusy ? '检查下载目标…' : '下载所选'),
      h('button', { ref: downloadToButtonRef, type: 'button', className: 'sd-btn xd-files-download-to', onClick: () => downloadSelected('choose'), disabled: !canDownload || uploadUnavailable(), title: '右键另存：选择本机目标目录后检查冲突并加入下载队列；取消不会创建任何内容' }, '下载到…')),
    h('div', { className: 'xd-files-main' },
      h(DirectoryTree, { h, controller, snapshot, onTreeContextMenu: openTreeMenu, dragTarget, onTreeDragOver: (event, item) => acceptDrag(event, item.path), onTreeDragLeave: (event, item) => leaveDrag(event, item.path), onTreeDrop: (event, item) => dropUpload(event, item.path) }),
      h('section', { className: 'xd-files-pane' + (dragTarget !== null && dragTarget === currentDir() ? ' xd-drop-target' : ''), 'data-drop-target': dragTarget !== null && dragTarget === currentDir() ? 'true' : undefined, tabIndex: -1, 'aria-label': '当前会话文件', onContextMenu: openCurrentDirMenu, onDragOver: event => acceptDrag(event, currentDir()), onDragLeave: event => leaveDrag(event, currentDir()), onDrop: event => dropUpload(event, null) },
        h('div', { className: 'xd-files-current' }, h('strong', null, '当前目录'), h('code', { 'aria-label': '当前远端目录' }, snapshot.path || '等待远端解析…'), h('span', { className: 'xd-dim', 'aria-live': 'polite' }, countText)),
        deleteNotice ? h('div', { className: 'xd-delete-notice', role: 'status', 'data-delete-status': deleteNotice.status }, h('div', { className: 'xd-delete-notice-text' }, h('strong', null, deleteNotice.title + '：'), h('span', null, deleteNotice.text), deleteNotice.detail ? h('span', null, ' ' + deleteNotice.detail) : null), h('button', { type: 'button', className: 'sd-btn ghost xd-delete-notice-close', 'aria-label': '关闭删除结果提示', onClick: () => setDeleteNotice(null) }, '关闭')) : null,
        uploadNotice ? h('div', { className: 'xd-transfer-notice', role: uploadNotice.status === 'failed' || uploadNotice.status === 'error' || uploadNotice.status === 'uncertain' ? 'alert' : 'status', 'data-transfer-status': uploadNotice.status },
          h('div', { className: 'xd-transfer-notice-text' }, h('strong', null, uploadNotice.title + '：'), h('span', null, uploadNotice.text), uploadNotice.failures && uploadNotice.failures.length ? h('ul', { className: 'xd-upload-failures', 'aria-label': '上传失败项目' }, uploadNotice.failures.map((failure, index) => h('li', { key: (failure.path || 'item') + '-' + index, 'data-upload-failure-path': failure.path || '' }, h('code', null, failure.path || '（未知路径）'), ' ', h('span', { className: 'xd-upload-failure-code' }, failure.code || 'TRANSFER_FAILED'), ' — ', failure.message || '未能完成'))) : null),
          h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-notice-close', 'aria-label': '关闭上传结果提示', onClick: () => setUploadNotice(null) }, '关闭')) : null,
        localActivity ? h('div', { className: 'xd-upload-progress', role: 'status', 'aria-live': 'polite', 'data-upload-phase': localActivity.phase },
          h('div', { className: 'xd-upload-progress-head' }, h('strong', null, localPhaseLabel), localActivity.phase !== 'committing' ? h('button', { type: 'button', className: 'sd-btn ghost xd-upload-cancel', disabled: cancelBusy || localActivity.phase === 'cancelling', onClick: cancelLocalUpload }, cancelBusy || localActivity.phase === 'cancelling' ? '正在取消…' : '取消上传') : null),
          h('span', { className: 'xd-upload-progress-detail' }, localActivity.phase === 'writing' ? '第 ' + localActivity.index + ' / ' + localActivity.total + ' 个文件 · ' + localActivity.path + ' · 已读取 ' + fmtBytes(localActivity.sentBytes) + ' / ' + fmtBytes(localActivity.totalBytes) : localActivity.phase === 'cancelling' ? '正在中止读取并请求服务器丢弃本次私有暂存；未提交前不会写入远端目标。' : localActivity.phase === 'committing' ? '正在请求服务器接受已暂存的文件；此阶段不可取消，等待确认。' : '正在创建本次上传的私有暂存，尚未发送文件或写入远端目标。')) : null,
        taskActive ? h('div', { className: 'xd-upload-progress', role: 'status', 'aria-live': 'polite', 'data-upload-phase': taskActive.state, 'data-upload-task': taskActive.id },
          h('div', { className: 'xd-upload-progress-head' }, h('strong', null, taskActive.state === 'queued' ? '等待传输队列…' : taskActive.cancelRequested ? '正在取消上传…' : '正在上传到远端…'), h('button', { type: 'button', className: 'sd-btn ghost xd-upload-cancel', disabled: cancelBusy || taskActive.cancelRequested, onClick: cancelQueuedUpload }, cancelBusy ? '正在发送取消…' : taskActive.cancelRequested ? '正在取消…' : '取消上传')),
          h('progress', { className: 'xd-upload-progress-bar', max: Math.max(1, taskSize), value: taskActive.state === 'running' && taskSize === 0 ? 1 : Math.min(taskSize, taskBytes), 'aria-label': '上传字节进度' }),
          h('span', { className: 'xd-upload-progress-detail' }, '已接收 ' + taskBytes + ' / ' + taskSize + ' 字节（' + taskPercent + '%） · 已写入 ' + taskDone + ' 个文件、创建 ' + taskCreated + ' 个文件夹' + (taskMerged ? '、沿用 ' + taskMerged + ' 个已有文件夹' : '') + ' · 跳过 ' + (Number(taskActive.skippedCount) || 0) + ' 项 · 失败 ' + (Number(taskActive.failedCount) || 0) + ' 项。已发出的请求会完成；取消后不回滚已写入内容。'),
          uploadCancelError ? h('div', { className: 'sd-banner error xd-upload-cancel-error', role: 'alert' }, uploadCancelError) : null) : null,
        errorInfo ? h('div', { className: 'sd-banner error xd-files-error', role: 'status', 'data-error-code': snapshot.error.code }, h('strong', null, '远端文件读取失败：' + errorInfo.title), h('div', null, errorInfo.message), errorInfo.detail ? h('div', { className: 'xd-dim' }, errorInfo.detail) : null) : null,
        loading ? h('div', { className: 'xd-files-state xd-files-loading', role: 'status' }, '正在读取远端目录…旧目录内容已清除，等待 SFTP 响应。') : null,
        !loading && !errorInfo && snapshot.data && entries.length === 0 ? h('div', { className: 'xd-files-state xd-files-empty', role: 'status' }, '空目录：此目录下没有文件或子目录。') : null,
        !loading && !errorInfo && snapshot.data && entries.length > 0 && visibleEntries.length === 0 ? h('div', { className: 'xd-files-state xd-files-nomatch', role: 'status', 'data-filter': snapshot.filter },
          h('strong', null, '没有匹配的文件或文件夹'), h('span', null, '当前筛选：', h('code', null, snapshot.filter), '。按 Esc 或点 × 清空搜索并收起。')) : null,
        !loading && !errorInfo && snapshot.data && visibleEntries.length > 0 ? h('div', { ref: wrapRef, className: 'xd-tablewrap xd-files-tablewrap', onKeyDown: onTableKeyDown, onScroll: event => { savedScrollRef.current = { path: snapshot.path, top: event.currentTarget.scrollTop }; } }, h('table', { className: 'xd-table xd-files-table', 'aria-label': '远端目录内容', 'aria-multiselectable': 'true' },
          h('thead', null, h('tr', null, FILE_SORT_HEADERS.map(([key, label]) => { const active = sortState.key === key; const nextDirection = active && sortDir === 'asc' ? '降序' : '升序'; return h('th', { key, scope: 'col', className: 'xd-sort-col xd-sort-col-' + key, 'aria-sort': active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none' },
            h('button', { type: 'button', className: 'xd-sort-button' + (active ? ' active' : ''), 'data-sort-key': key, 'aria-label': '按' + label + '排序' + (active ? '（当前' + (sortDir === 'asc' ? '升序' : '降序') + '，点击切换为' + nextDirection + '）' : '，点击升序'), title: '按' + label + '排序，点击切换为' + nextDirection, onClick: () => controller.toggleSort(key) }, h('span', { className: 'xd-sort-label' }, label), active ? h('span', { className: 'xd-sort-arrow', 'aria-hidden': 'true' }, sortDir === 'asc' ? '↑' : '↓') : null)); }))),
          h('tbody', null, visibleEntries.map((entry, index) => { const selected = snapshot.selectedNames.includes(entry.name); const broken = entry.broken === true; return h('tr', { key: entry.name, tabIndex: index === focusIndex ? 0 : -1, 'data-file-name': entry.name, 'data-file-index': index, 'data-file-type': entry.type || 'file', 'data-broken': broken ? 'true' : undefined, 'aria-selected': selected, className: (selected ? 'xd-selected' : '') + (broken ? ' xd-broken' : ''), onClick: event => controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }), onContextMenu: event => openTableMenu(event, entry), onDoubleClick: () => { if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); }, onKeyDown: event => onRowKeyDown(event, entry, index) },
            h('td', null, h('button', { type: 'button', className: 'xd-filename', tabIndex: -1, title: entry.name + (broken ? '（失效链接）' : ''), onClick: event => { event.stopPropagation(); controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }); }, onDoubleClick: event => { event.stopPropagation(); if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); } }, entry.type === 'directory' ? '📁 ' : entry.type === 'symlink' ? '🔗 ' : '📄 ', entry.name, entry.linkTarget ? ' → ' + entry.linkTarget : '')),
            h('td', { className: 'xd-file-size' }, entry.type === 'directory' || broken ? '—' : fmtBytes(entry.size)), h('td', { className: 'xd-file-type' }, fileTypeLabel(entry, snapshot.locale)), h('td', { className: 'xd-file-mtime', title: entry.mtime ? String(entry.mtime) : undefined }, formatFileMtime(entry.mtime)), h('td', { className: 'xd-file-perms' }, entry.permissions || '—')); })))) : null,
        h('div', { className: 'xd-hint' }, '仅操作此 SSH 会话的 SFTP 目录；切换会话后各页保留目录。右键项目或目录树可新建、重命名、删除（/ 不可改名或删除）。选中后 F2 重命名，Delete（macOS ⌘⌫）删除。点列头排序，搜索仅筛选当前目录且不递归。双击目录或按 Enter 进入，Ctrl/⌘ 多选，Shift 连选。'))),
    h('div', { className: 'xd-hint xd-files-foot' }, '当前目录：' + ((snapshot.data && snapshot.data.path) || snapshot.path || '—') + ' · 上传/下载通过传输队列执行，不阻塞终端。'),
    menu ? h(FileContextMenu, { h, R, menu, onClose: closeMenu, onAction: handleMenuAction }) : null,
    entryDialog ? h(EntryDialog, { key: entryDialog.key, h, R, dialog: entryDialog, entries, currentPath: (snapshot.data && snapshot.data.path) || snapshot.path || '/', api, sessionId, controller, onClose: () => setEntryDialog(null), onDone: onEntryDone }) : null,
    deleteJob ? h(DeleteDialog, { key: deleteJob.key, h, R, job: deleteJob, api, sessionId, controller, onClose: onDeleteClose, onFinished: onDeleteFinished }) : null,
    downloadPicker ? h(LocalDirectoryPicker, { h, R, api, initialPath: downloadPicker.initialPath, onCancel: cancelDownloadDestination, onSelect: chooseDownloadDestination }) : null,
    downloadConflicts ? h(ConflictDialog, { h, R, conflicts: downloadConflicts.conflicts, direction: 'download', destinationDir: downloadConflicts.destinationDir, remoteDir: '', retry: false, onChoose: chooseDownloadConflict, onCancel: cancelDownloadConflict }) : null,
    conflictRequest ? h(ConflictDialog, { h, R, conflicts: conflictRequest.conflicts, direction: 'upload', remoteDir: conflictRequest.dir, retry: false, onChoose: policy => runStagedUpload(conflictRequest, policy), onCancel: cancelUploadDecision }) : null);
}
