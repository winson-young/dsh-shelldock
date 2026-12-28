/** ShellDock remote tool pages: files, transfers, tunnels, processes, network, commands. Plain React.createElement so the harness bundle stays dependency-free. */

import { FilesTool as FileBrowser, invalidateFileBrowser, EditorSessionsPane } from './file-browser.js';
import { ConflictDialog } from './transfer-dialog.js';

export function formatBytes(n) {
  const value = Number(n); if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return value + ' B';
  const units = ['KB', 'MB', 'GB', 'TB']; let v = value / 1024; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return v.toFixed(v >= 100 ? 0 : 1) + ' ' + units[i];
}
export function formatRate(bps) { return formatBytes(bps); }
export function joinRemote(dir, name) {
  if (!name) return dir;
  if (dir === '/' ) return '/' + name;
  if (dir === '') return name;
  return dir.replace(/[\\/]+$/, '') + '/' + name;
}
export function parentRemote(dir) {
  if (!dir || dir === '/' || dir === '.') return '';
  const trimmed = dir.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (idx <= 0) return trimmed.startsWith('/') ? '/' : '';
  if (/^[A-Za-z]:[\\/]/.test(trimmed) && idx === 2) return trimmed.slice(0, 3);
  return trimmed.slice(0, idx);
}
export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer); const chunk = 0x8000; let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function errorText(error) { return (error && error.message) || String(error); }

function stateLabel(state) { return state === 'queued' ? '排队中' : state === 'running' ? '传输中' : state === 'done' ? '已完成' : state === 'failed' ? '失败' : state === 'cancelled' ? '已取消' : String(state || '等待'); }
export function normalizeTransfer(raw) {
  const t = raw || {}; const direction = t.direction || t.kind || (t.remotePath && !t.remoteDir ? 'download' : 'upload');
  const total = Number(t.totalBytes ?? t.size ?? t.bytesTotal ?? t.total ?? 0) || 0;
  const transferred = Number(t.transferredBytes ?? t.bytesTransferred ?? t.loaded ?? t.transferred ?? (t.progress && t.progress.transferred) ?? 0) || 0;
  const state = t.state || t.status || 'queued';
  const percent = total > 0 ? Math.max(0, Math.min(100, Math.round(transferred * 100 / total))) : (state === 'done' ? 100 : 0);
  const items = Array.isArray(t.items) ? t.items : []; const failedRoot = direction === 'upload' && typeof t.remotePath === 'string' && t.remotePath.startsWith('/') ? t.remotePath : '';
  const failedItems = Array.isArray(t.failedItems) ? t.failedItems.map(failure => {
    const rawPath = failure && failure.path !== undefined && failure.path !== null ? String(failure.path) : '';
    return rawPath && failedRoot && !rawPath.startsWith('/') ? { ...failure, path: joinRemote(failedRoot, rawPath) } : failure;
  }) : [];
  return { id: t.id || t.transferId, name: t.name || t.filename || (t.remotePath ? String(t.remotePath).split('/').pop() : '未命名'), direction, state, total, transferred, percent, error: (t.error && typeof t.error === 'object' ? (t.error.code ? t.error.code + ' · ' : '') + (t.error.message || '') : t.error) || t.errorMessage || '', sessionId: t.sessionId, remotePath: t.remotePath, raw: t, items, failedItems, cancelRequested: Boolean(t.cancelRequested) };
}
const TRANSFER_VIEWS = new WeakMap();
function transferView(api) { let view = TRANSFER_VIEWS.get(api); if (!view) { view = { items: [], loaded: false }; TRANSFER_VIEWS.set(api, view); } return view; }
export function formatDuration(seconds) { if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return '—'; const s = Math.max(0, Math.ceil(Number(seconds))); if (s < 60) return s + ' 秒'; const m = Math.floor(s / 60); if (m < 60) return m + ' 分 ' + String(s % 60).padStart(2, '0') + ' 秒'; return Math.floor(m / 60) + ' 小时 ' + String(m % 60).padStart(2, '0') + ' 分'; }
export function transferSpeedText(raw) { const speed = raw && raw.bytesPerSecond; return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 ? formatBytes(speed) + '/s' : '速度计算中…'; }
export function transferEtaText(raw) { if (!raw) return 'ETA —'; if (raw.state === 'done') return 'ETA 已完成'; if (raw.state === 'queued') return 'ETA 等待队列'; if (raw.state === 'running') return raw.etaSeconds === null || raw.etaSeconds === undefined ? 'ETA 估算中…' : 'ETA 约 ' + formatDuration(raw.etaSeconds); return 'ETA —'; }
function TransfersTool({ h, R, api, activeSession, notify, settings, sessionNames = {} }) {
  const view = transferView(api);
  const [items, setItems] = R.useState(() => view.items); const [error, setError] = R.useState(''); const [conflict, setConflict] = R.useState(null); const [retryBusyId, setRetryBusyId] = R.useState(''); const [cancellingId, setCancellingId] = R.useState(''); const [actionError, setActionError] = R.useState(''); const [localBusy, setLocalBusy] = R.useState(''); const retryLockRef = R.useRef(false); const cancelLockRef = R.useRef('');
  const load = R.useCallback(async () => { try { const res = await api('/transfers/list'); const next = (res.transfers || []).map(normalizeTransfer); view.items = next; view.loaded = true; setItems(next); setError(''); } catch (err) { setError(errorText(err)); } }, [api, view]);
  R.useEffect(() => { let alive = true; let timer = null; const tick = async () => { await load(); if (alive) timer = setTimeout(tick, 800); }; tick(); return () => { alive = false; clearTimeout(timer); }; }, [load]);
  const cancel = async id => { if (cancelLockRef.current) return; cancelLockRef.current = id; setCancellingId(id); setActionError(''); try { await api('/transfers/cancel', { method: 'POST', body: { id } }); await load(); } catch (err) { setActionError('取消请求未送达：' + errorText(err) + '；任务可能仍在继续，已发出的请求不会撤销。'); } finally { cancelLockRef.current = ''; setCancellingId(''); } };
  const conflictFromError = (id, err) => {
    if (err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED' && err.details && Array.isArray(err.details.conflicts) && err.details.conflicts.length) {
      const entry = view.items.find(item => item.id === id); const direction = err.details.direction || (entry && entry.direction) || 'upload';
      setConflict({ id, direction, remoteDir: (entry && entry.remotePath) || '', destinationDir: (entry && entry.raw && entry.raw.destinationDir) || '', conflicts: err.details.conflicts }); return true;
    } return false;
  };
  // Always preview the live target first with no policy. A previous decision is never reused for a later attempt.
  const retry = async id => {
    if (retryLockRef.current) return; const entry = view.items.find(item => item.id === id);
    if (entry && entry.raw.connected === false) { setActionError(entry.raw.retryBlockedReason || '所属连接已断开，请重新连接后再重试。'); return; }
    retryLockRef.current = true; setRetryBusyId(id); setActionError('');
    try { await api('/transfers/retry', { method: 'POST', body: { id } }); await load(); }
    catch (err) { if (!conflictFromError(id, err)) setActionError(err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED' ? '目标存在同名冲突，但服务器没有返回可核对的冲突清单；未重试。' : '未能重新加入队列：' + errorText(err)); }
    finally { retryLockRef.current = false; setRetryBusyId(''); }
  };
  const chooseRetry = async policy => {
    const request = conflict; if (!request || retryLockRef.current) return; retryLockRef.current = true; setConflict(null); setRetryBusyId(request.id); setActionError('');
    try { await api('/transfers/retry', { method: 'POST', body: { id: request.id, conflictPolicy: policy } }); if (typeof notify === 'function') notify(policy === 'skip' ? '已确认跳过同名文件；已重新加入队列。' : '已确认覆盖同名文件并合并文件夹；已重新加入队列。', ''); await load(); }
    catch (err) { if (!conflictFromError(request.id, err)) setActionError('未能按所选方式重试：' + errorText(err)); }
    finally { retryLockRef.current = false; setRetryBusyId(''); }
  };
  const cancelRetry = () => { setConflict(null); if (typeof notify === 'function') notify('已取消重试；没有改动目标项目，原任务保持原状态。', ''); };
  const openLocal = async (t, action) => { if (localBusy) return; const key = t.id + ':' + action; setLocalBusy(key); setActionError(''); try { const res = await api('/transfers/local-open', { method: 'POST', body: { id: t.id, action } }); if (typeof notify === 'function') notify((action === 'reveal' ? '已在文件夹中定位：' : '已请求打开：') + ((res.target && res.target.path) || t.raw.localPath || t.name), ''); } catch (err) { setActionError((action === 'reveal' ? '无法在文件夹中定位：' : '无法用关联程序打开：') + errorText(err) + '。本机位置：' + (t.raw.localPath || '未知') + '。可改用“在文件夹中显示”定位该项目。'); } finally { setLocalBusy(''); } };
  const activeCount = items.filter(t => t.state === 'running').length; const queuedCount = items.filter(t => t.state === 'queued').length; const limit = (settings && settings['transfer.concurrent']) || 2;
  return h('div', { className: 'xd-tool xd-transfers', 'data-transfer-counts': activeCount + ':' + queuedCount },
    h('div', { className: 'xd-toolbar xd-queue-summary' }, h('span', { className: 'xd-dim', title: '可在选项中心调整并发上限（1–4），独立任务按最小并发执行。' }, '全部会话 · 进行中 ' + activeCount + ' · 排队 ' + queuedCount + ' · 共 ' + items.length + ' 个 · 并发上限 ' + limit), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load }, '刷新')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '传输队列读取失败：' + error) : null,
    actionError ? h('div', { className: 'sd-banner error xd-transfer-action-error', role: 'alert' }, actionError) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': '传输队列' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, '方向'), h('th', { scope: 'col' }, '项目'), h('th', { scope: 'col' }, '状态与会话'), h('th', { scope: 'col' }, '进度、速度与 ETA'), h('th', { scope: 'col' }, '操作'))),
      h('tbody', null, items.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, '暂无传输任务。可在“文件”页下载远端文件/文件夹，或上传本机文件。')) : items.map(t => {
        const raw = t.raw; const disconnected = raw.connected === false; const retryDisabled = Boolean(retryBusyId) || disconnected; const active = ['queued', 'running'].includes(t.state); const localReady = t.direction === 'download' && t.state === 'done' && Boolean(raw.localPath);
        return h('tr', { key: t.id, className: 'xd-transfer-row xd-transfer-' + t.state, 'data-transfer-id': t.id, 'data-transfer-status': t.state, 'data-transfer-direction': t.direction, 'data-transfer-session': t.sessionId || '', 'data-connected': disconnected ? 'false' : 'true' },
          h('td', { className: 'xd-transfer-direction' }, t.direction === 'download' ? '↓ 下载' : '↑ 上传'),
          h('td', { className: 'xd-name' }, t.name, h('div', { className: 'xd-dim xd-transfer-path' }, t.direction === 'download' ? (t.remotePath || '') : (raw.destinationDir || raw.remotePath || ''))),
          h('td', { className: 'xd-transfer-state' }, stateLabel(t.state), t.sessionId ? h('div', { className: 'xd-transfer-session-name', 'data-transfer-session-name': '' }, sessionNames[t.sessionId] || t.sessionId) : null, disconnected ? h('div', { className: 'xd-transfer-offline' }, '所属连接已断开') : null, t.cancelRequested ? h('div', { className: 'xd-dim xd-transfer-cancel-pending' }, '取消已请求；已发出的请求先收尾，不回滚已写入内容') : null, t.error ? h('div', { className: 'xd-error-inline', role: 'status' }, t.error) : null, t.failedItems.length ? h('ul', { className: 'xd-transfer-failures', 'aria-label': '失败项目明细' }, t.failedItems.map((failure, index) => h('li', { key: (failure.path || 'item') + '-' + index, 'data-failure-path': failure.path || '' }, h('code', null, failure.path || '（未知路径）'), ' · ' + (failure.code || 'TRANSFER_FAILED') + ' · ' + (failure.message || '未能完成')))) : null),
          h('td', { className: 'xd-transfer-progress' }, h('progress', { max: 100, value: t.percent, 'aria-label': t.name + ' 传输进度', style: { width: '90px', verticalAlign: 'middle' } }), ' ' + t.percent + '%', t.total ? h('div', { className: 'xd-dim' }, formatBytes(t.transferred) + ' / ' + formatBytes(t.total)) : null, t.state === 'running' || t.state === 'done' ? h('div', { className: 'xd-transfer-rate', 'data-bytes-per-second': raw.bytesPerSecond == null ? '' : String(raw.bytesPerSecond), 'data-eta-seconds': raw.etaSeconds == null ? '' : String(raw.etaSeconds) }, transferSpeedText(raw) + ' · ' + transferEtaText(raw)) : h('div', { className: 'xd-transfer-rate xd-dim' }, transferEtaText(raw)), raw.skippedCount ? h('div', { className: 'xd-transfer-skipped' }, '跳过 ' + raw.skippedCount + ' 个同名文件（保留旧版）') : null, raw.failedCount ? h('div', { className: 'xd-transfer-failed-count' }, '失败 ' + raw.failedCount + ' 项') : null, t.items.length ? h('div', { className: 'xd-transfer-item-counts xd-dim' }, '已确认写入 ' + t.items.filter(item => item.kind === 'file' && item.status === 'done').length + ' 个文件、创建 ' + t.items.filter(item => item.kind === 'directory' && item.status === 'created').length + ' 个文件夹' + (t.items.some(item => item.kind === 'directory' && item.status === 'merged') ? '、沿用 ' + t.items.filter(item => item.kind === 'directory' && item.status === 'merged').length + ' 个已有文件夹' : '')) : null, raw.destinationDir ? h('div', { className: 'xd-dim xd-transfer-destination' }, '本机目标：' + raw.destinationDir) : null),
          h('td', { className: 'xd-transfer-actions' }, active ? h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-cancel', disabled: Boolean(cancellingId), onClick: () => cancel(t.id) }, cancellingId === t.id ? '正在发送取消…' : t.cancelRequested ? '正在取消…' : '取消') : null,
            localReady ? h('span', { className: 'xd-transfer-local-actions' }, h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-open', 'data-local-action': 'open', disabled: Boolean(localBusy), onClick: () => openLocal(t, 'open') }, localBusy === t.id + ':open' ? '正在打开…' : '打开'), h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-reveal', 'data-local-action': 'reveal', disabled: Boolean(localBusy), onClick: () => openLocal(t, 'reveal') }, localBusy === t.id + ':reveal' ? '正在定位…' : '在文件夹中显示')) : null,
            t.state === 'failed' || t.state === 'cancelled' ? h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-retry', title: disconnected ? (raw.retryBlockedReason || '所属连接已断开，请重新连接后再重试。') : '重新读取当前目标后再确认处理方式', disabled: retryDisabled, onClick: () => retry(t.id) }, retryBusyId === t.id ? '检查目标…' : '重试') : null, disconnected && (t.state === 'failed' || t.state === 'cancelled') ? h('div', { className: 'xd-dim xd-retry-blocked' }, raw.retryBlockedReason || '所属连接已断开，请重新连接后再重试。') : null))
      })))),
    activeSession?.sessionId ? h(EditorSessionsPane, { key: activeSession.sessionId, h, R, api, sessionId: activeSession.sessionId, notify, history: true, sessionName: sessionNames[activeSession.sessionId] || '' }) : null,
    conflict ? h(ConflictDialog, { h, R, conflicts: conflict.conflicts, direction: conflict.direction, remoteDir: conflict.remoteDir, destinationDir: conflict.destinationDir, retry: true, onChoose: chooseRetry, onCancel: cancelRetry }) : null);
}
function TunnelsTool({ h }) {
  return h('div', { className: 'xd-tool xd-placeholder', role: 'note' }, h('strong', null, '端口转发 · 能力边界'), h('p', null, '隧道页保留在六页工具中，查看入口始终可用。本地端口转发、远程转发、动态代理及其生命周期管理属于后续阶段范围，当前版本不建立任何转发规则，也不展示虚假隧道。'), h('p', { className: 'xd-dim' }, '现有 SSH 会话的终端、文件、传输、监控与进程网络视图不受影响。'));
}

function ProcessesTool({ h, R, api, sessionId }) {
  const [entries, setEntries] = R.useState([]); const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(false); const [at, setAt] = R.useState(null);
  const load = R.useCallback(async () => { if (!sessionId) return; setLoading(true); try { const res = await api('/processes?sessionId=' + encodeURIComponent(sessionId)); setEntries(res.entries || []); setAt(res.sampledAt || Date.now()); setError(''); } catch (err) { setError(errorText(err)); } finally { setLoading(false); } }, [api, sessionId]);
  R.useEffect(() => { setEntries([]); if (sessionId) load(); }, [sessionId, load]);
  return h('div', { className: 'xd-tool xd-processes' }, h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, entries.length + ' 个远端进程' + (at ? ' · 采样于 ' + new Date(at).toLocaleTimeString() : '')), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load, disabled: loading }, loading ? '采样中…' : '刷新进程快照')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '进程快照读取失败：' + error) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': '远端进程快照' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'PID'), h('th', { scope: 'col' }, '用户'), h('th', { scope: 'col' }, 'CPU%'), h('th', { scope: 'col' }, '内存%'), h('th', { scope: 'col' }, '命令'))), h('tbody', null, entries.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, loading ? '正在读取远端进程…' : '暂无进程数据；已连接后可刷新。')) : entries.map(p => h('tr', { key: String(p.pid) + String(p.command || '') }, h('td', null, String(p.pid)), h('td', null, p.user || '—'), h('td', null, p.cpu === undefined ? '—' : Number(p.cpu).toFixed(1)), h('td', null, p.mem === undefined ? '—' : Number(p.mem).toFixed(1)), h('td', { className: 'xd-name' }, p.command || p.name || '')))))));
}

function NetworkTool({ h, R, api, sessionId }) {
  const [entries, setEntries] = R.useState([]); const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(false); const [at, setAt] = R.useState(null);
  const load = R.useCallback(async () => { if (!sessionId) return; setLoading(true); try { const res = await api('/network?sessionId=' + encodeURIComponent(sessionId)); setEntries(res.entries || []); setAt(res.sampledAt || Date.now()); setError(''); } catch (err) { setError(errorText(err)); } finally { setLoading(false); } }, [api, sessionId]);
  R.useEffect(() => { setEntries([]); if (sessionId) load(); }, [sessionId, load]);
  return h('div', { className: 'xd-tool xd-network' }, h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, entries.length + ' 条远端网络连接摘要' + (at ? ' · 采样于 ' + new Date(at).toLocaleTimeString() : '')), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load, disabled: loading }, loading ? '采样中…' : '刷新网络连接')),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '网络连接读取失败：' + error) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': '远端网络连接' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, '协议'), h('th', { scope: 'col' }, '本地地址'), h('th', { scope: 'col' }, '远端地址'), h('th', { scope: 'col' }, '状态'), h('th', { scope: 'col' }, '进程'))), h('tbody', null, entries.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, loading ? '正在读取远端网络连接…' : entries.length ? '' : '暂无连接摘要；已连接后可刷新。')) : entries.map((c, i) => h('tr', { key: String(i) }, h('td', null, c.proto || '—'), h('td', { className: 'xd-name' }, c.local || '—'), h('td', { className: 'xd-name' }, c.remote || '—'), h('td', null, c.state || '—'), h('td', null, c.process || '—')))))));
}

const DEFAULT_COMMANDS = [
  { name: '系统信息', command: 'uname -a' },
  { name: '磁盘使用', command: 'df -h' },
  { name: '内存概览', command: 'free -m' },
  { name: '当前用户', command: 'whoami' },
];
const COMMANDS_KEY = 'shelldock.quickCommands.v1';
function loadCommands() { try { const raw = JSON.parse(window.localStorage.getItem(COMMANDS_KEY) || 'null'); if (Array.isArray(raw)) return raw.filter(x => x && typeof x.name === 'string' && typeof x.command === 'string').slice(0, 50); } catch {} return DEFAULT_COMMANDS.map(x => ({ ...x })); }
function CommandsTool({ h, R, api, sessionId, onInsert, terminalId = null, onRunAll = null, paneCount = 1 }) {
  const [commands, setCommands] = R.useState(loadCommands); const [name, setName] = R.useState(''); const [command, setCommand] = R.useState(''); const [result, setResult] = R.useState(null); const [busy, setBusy] = R.useState(''); const [error, setError] = R.useState('');
  const persist = next => { setCommands(next); try { window.localStorage.setItem(COMMANDS_KEY, JSON.stringify(next)); } catch {} };
  const add = event => { event.preventDefault(); const n = name.trim(), c = command.trim(); if (!n || !c) return; persist([...commands, { name: n, command: c }]); setName(''); setCommand(''); };
  const run = async cmd => { if (!sessionId) return; setBusy(cmd.command); setError(''); try { const body = { sessionId, command: cmd.command }; if (paneCount > 1 && terminalId) body.terminalId = terminalId; const res = await api('/commands/run', { method: 'POST', body }); const routed = res.routed === 'pane'; setResult({ ...res, label: cmd.name, command: cmd.command, code: routed ? '—' : res.code, stdout: routed ? '已发送到焦点分屏；命令在交互式终端中运行，请到分屏查看输出。' : res.stdout }); } catch (err) { setError(errorText(err)); } finally { setBusy(''); } };
  const runAll = async cmd => { if (typeof onRunAll !== 'function') return; setBusy(cmd.command); setError(''); try { const out = await onRunAll(cmd.command); const list = out && Array.isArray(out.results) ? out.results : []; const lines = []; const errs = []; let failed = 0; for (const item of list) { if (!item.ok) { failed += 1; errs.push('[' + item.label + '] ' + (item.error || '执行失败')); continue; } const res = item.res || {}; if (res.routed === 'pane') { lines.push('[' + item.label + '] 已发送到焦点分屏'); continue; } lines.push('[' + item.label + ']' + (res.code === null || res.code === undefined ? '' : ' 退出码 ' + res.code)); if (res.stdout) lines.push(res.stdout); if (res.stderr) errs.push('[' + item.label + '] ' + res.stderr); } lines.unshift('已发送到 ' + list.length + ' 个会话' + (failed ? '，其中 ' + failed + ' 个失败' : '') + '。'); setResult({ label: cmd.name + ' · 全部会话', command: cmd.command, code: failed ? '—' : 0, stdout: lines.join('\n'), stderr: errs.join('\n'), allSessions: list.length }); } catch (err) { setError(errorText(err)); } finally { setBusy(''); } };
  return h('div', { className: 'xd-tool xd-commands' },
    h('div', { className: 'xd-quicklist', role: 'list', 'aria-label': '快捷命令' }, commands.map((cmd, index) => h('div', { key: index, className: 'xd-quickrow', role: 'listitem' }, h('button', { type: 'button', className: 'sd-btn', disabled: !sessionId || Boolean(busy), onClick: () => run(cmd), title: cmd.command }, busy === cmd.command ? '执行中…' : '运行 ' + cmd.name), h('button', { type: 'button', className: 'sd-btn ghost xd-command-all', 'data-command-all': cmd.name, disabled: typeof onRunAll !== 'function' || Boolean(busy), title: '在全部已连接会话的焦点分屏各执行一次', onClick: () => runAll(cmd) }, '全部会话'), h('button', { type: 'button', className: 'sd-btn ghost xd-command-insert', 'data-command-insert': cmd.name, disabled: typeof onInsert !== 'function', title: '放入命令输入框，不会自动发送', onClick: () => onInsert?.(cmd.command) }, '放入命令输入框'), h('code', { className: 'xd-quickcmd' }, cmd.command), h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': '删除快捷命令 ' + cmd.name, onClick: () => persist(commands.filter((_, i) => i !== index)) }, '×')))),
    h('form', { className: 'xd-quickadd', onSubmit: add }, h('input', { className: 'sd-input', 'aria-label': '快捷命令名称', placeholder: '名称', value: name, onChange: event => setName(event.target.value), maxLength: 40 }), h('input', { className: 'sd-input xd-quickadd-cmd', 'aria-label': '快捷命令内容', placeholder: '要执行的命令，例如 uptime', value: command, onChange: event => setCommand(event.target.value), maxLength: 2000, spellCheck: false }), h('button', { type: 'submit', className: 'sd-btn ghost', disabled: !name.trim() || !command.trim() }, '添加快捷命令')),
    h('div', { className: 'xd-hint' }, paneCount > 1 ? '当前有 ' + paneCount + ' 个分屏：运行、放入命令输入框与快捷发送只作用于焦点分屏；“全部会话”会在每个已连接会话的焦点分屏各发送一次。' : '快捷命令通过当前 SSH 会话执行并返回退出码与标准输出；“全部会话”会在每个已连接会话的焦点分屏各发送一次；完整交互式操作请使用右上终端。'),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, '命令执行失败：' + error) : null,
    result ? h('div', { className: 'xd-result' }, h('div', { className: 'xd-result-head' }, h('strong', null, result.label || ''), h('code', null, result.command || ''), h('span', { className: 'sd-pill' }, '退出码 ' + (result.code === null || result.code === undefined ? '—' : result.code))), h('pre', { className: 'xd-output', tabIndex: 0, 'aria-label': '命令输出' }, (result.stdout || '') + (result.stderr ? (result.stdout ? '\n' : '') + '[stderr]\n' + result.stderr : '') || '（无输出）')) : null);
}

export function execDisabledNotice(h, label) {
  return h('div', { className: 'xd-tool xd-placeholder', role: 'status' },
    h('strong', null, label + '已停用 · 此主机的 exec 通道已关闭'),
    h('p', null, '如需使用，请在连接编辑器中启用“exec 通道（服务器监控）”并重新连接。终端和 SFTP 仍可使用。'));
}

function SessionUnavailable(props) {
  const { h, R, tool, activeSession } = props; const sid = activeSession.sessionId;
  R.useEffect(() => { invalidateFileBrowser(sid, activeSession.status === 'disconnected' ? 'SSH 连接已断开，旧目录结果已清除。' : 'SSH 连接未就绪'); }, [sid, activeSession.status]);
  if (tool.id === 'files' && ['disconnected', 'failed', 'connecting'].includes(activeSession.status)) {
    const disconnected = activeSession.status === 'disconnected', failed = activeSession.status === 'failed';
    const title = disconnected ? '文件 · SSH 连接已断开' : failed ? '文件 · 连接失败，无法读取远端目录' : '文件 · 正在建立 SSH 连接';
    const text = disconnected ? '旧目录已隐藏，不会把缓存或上次结果当作实时读取成功；请重新连接此会话，再从新的 SFTP 通道浏览。' : failed ? '文件浏览需要已连接的 SSH 会话；请修正连接问题后重试。' : '连接完成后才会读取此会话的 SFTP 目录；当前不显示任何旧目录内容。';
    // Stage 04.7: external editor sessions are host-owned, so they stay readable while the
    // SFTP listing is unavailable; retry is disabled with the disconnect reason until reconnect.
    return h('div', { className: 'xd-tool xd-files xd-files-unavailable', 'data-session-status': activeSession.status },
      h('div', { role: 'status' }, h('strong', null, title), h('p', null, text)),
      sid ? h(EditorSessionsPane, { key: sid, h, R, api: props.api, sessionId: sid, notify: props.notify, sessionName: props.sessionName || '' }) : null);
  }
  return h('div', { className: 'xd-tool xd-placeholder', role: 'status' }, h('strong', null, tool.label + ' · 等待已连接的 SSH 会话'), h('p', null, tool.hint + '。建立连接后此页自动载入当前会话的数据；尚未连接时不会展示模拟内容。'));
}

export function ToolsPane(props) {
  const { h, tool, activeSession } = props; const sid = activeSession && activeSession.sessionId; const connected = activeSession && activeSession.status === 'connected';
  if (tool.id === 'transfers') return h(TransfersTool, props);
  if (tool.id === 'tunnels') return h(TunnelsTool, props);
  // 命令页的“放入命令输入框”只编辑当前终端草稿，不依赖 SSH 连接或 exec 通道；
  // 断线、连接失败、exec 禁用或尚未连接时仍可使用，运行按钮仅在有可用会话时启用。
  if (tool.id === 'commands' && !(connected && sid && activeSession.execEnabled === true)) {
    const execDisabled = connected && sid && activeSession.execEnabled !== true;
    return h('div', { className: 'xd-tool xd-commands-wrap' }, execDisabled ? execDisabledNotice(h, tool.label) : null, h(CommandsTool, { ...props, key: execDisabled ? 'commands-disabled' : 'commands-offline', sessionId: undefined }));
  }
  if (!connected || !sid) {
    if (sid) return h(SessionUnavailable, props);
    return h('div', { className: 'xd-tool xd-placeholder', role: 'status' }, h('strong', null, tool.label + ' · 等待已连接的 SSH 会话'), h('p', null, tool.hint + '。建立连接后此页自动载入当前会话的数据；尚未连接时不会展示模拟内容。'));
  }
  if (tool.id === 'files') { const paneKey = props.paneKey || 'primary'; return h(FileBrowser, { ...props, key: sid + ':' + paneKey, sessionId: sid, paneKey, paneCwd: props.paneCwd || '' }); }
  if (activeSession.execEnabled !== true && ['processes', 'network', 'commands'].includes(tool.id)) {
    return execDisabledNotice(h, tool.label);
  }
  const bound = { ...props, key: sid, sessionId: sid };
  if (tool.id === 'processes') return h(ProcessesTool, bound);
  if (tool.id === 'network') return h(NetworkTool, bound);
  if (tool.id === 'commands') return h(CommandsTool, bound);
  return h('div', { className: 'xd-tool xd-placeholder' }, tool.label + ' · 此工具页暂无内容。');
}
