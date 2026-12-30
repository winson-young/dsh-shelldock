/** ShellDock remote tool pages: files, transfers, tunnels, processes, network, commands. Plain React.createElement so the harness bundle stays dependency-free. */

import { getLanguage, hostMessage, t } from './i18n.js';
import { FilesTool as FileBrowser, invalidateFileBrowser, EditorSessionsPane, productionFileNotice } from './file-browser.js';
import { ConflictDialog } from './transfer-dialog.js';
import { useCommandLibrary } from './command-store.js';
import { CommandLibrary, commandLabel as commandName } from './command-library.js';
import { CommandDraftLayout } from './command-draft.js';
import { inspectInput } from './input-review.js';
import { templateNames } from './command-template.js';
import { ParameterDialog, SendDialog } from './command-use.js';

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
function errorText(error) { return error?.rawMessage ? hostMessage(error.rawMessage) : error?.message || String(error); }

function errorState(error) { return error?.rawMessage ? { rawMessage: error.rawMessage } : errorText(error); }
function stateLabel(state) { return state === 'queued' ? t('排队中') : state === 'running' ? t('传输中') : state === 'done' ? t('已完成') : state === 'failed' ? t('失败') : state === 'cancelled' ? t('已取消') : String(state || t('等待')); }
export function normalizeTransfer(raw) {
  const transfer = raw || {}; const direction = transfer.direction || transfer.kind || (transfer.remotePath && !transfer.remoteDir ? 'download' : 'upload');
  const total = Number(transfer.totalBytes ?? transfer.size ?? transfer.bytesTotal ?? transfer.total ?? 0) || 0;
  const transferred = Number(transfer.transferredBytes ?? transfer.bytesTransferred ?? transfer.loaded ?? transfer.transferred ?? (transfer.progress && transfer.progress.transferred) ?? 0) || 0;
  const state = transfer.state || transfer.status || 'queued';
  const percent = total > 0 ? Math.max(0, Math.min(100, Math.round(transferred * 100 / total))) : (state === 'done' ? 100 : 0);
  const items = Array.isArray(transfer.items) ? transfer.items : []; const failedRoot = direction === 'upload' && typeof transfer.remotePath === 'string' && transfer.remotePath.startsWith('/') ? transfer.remotePath : '';
  const failedItems = Array.isArray(transfer.failedItems) ? transfer.failedItems.map(failure => {
    const rawPath = failure && failure.path !== undefined && failure.path !== null ? String(failure.path) : '';
    return rawPath && failedRoot && !rawPath.startsWith('/') ? { ...failure, path: joinRemote(failedRoot, rawPath) } : failure;
  }) : [];
  return {
    id: transfer.id || transfer.transferId, direction, state, total, transferred, percent,
    // Rows are cached between polls. Resolve only the built-in fallback and host error on read.
    get name() { return transfer.name || transfer.filename || (transfer.remotePath ? String(transfer.remotePath).split('/').pop() : t('未命名')); },
    get error() {
      const message = transfer.error && typeof transfer.error === 'object' ? transfer.error.message : transfer.error;
      return (transfer.error?.code ? transfer.error.code + ' · ' : '') + hostMessage(message || transfer.errorMessage || '');
    },
    sessionId: transfer.sessionId, remotePath: transfer.remotePath, raw: transfer, items, failedItems, cancelRequested: Boolean(transfer.cancelRequested),
  };
}
const TRANSFER_VIEWS = new WeakMap();
function transferView(api) { let view = TRANSFER_VIEWS.get(api); if (!view) { view = { items: [], loaded: false }; TRANSFER_VIEWS.set(api, view); } return view; }
export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return '—';
  const s = Math.max(0, Math.ceil(Number(seconds)));
  if (s < 60) return t('{0} 秒', s);
  const m = Math.floor(s / 60);
  if (m < 60) return t('{0} 分 {1} 秒', m, String(s % 60).padStart(2, '0'));
  return t('{0} 小时 {1} 分', Math.floor(m / 60), String(m % 60).padStart(2, '0'));
}
export function transferSpeedText(raw) { const speed = raw && raw.bytesPerSecond; return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 ? formatBytes(speed) + '/s' : t('速度计算中…'); }
export function transferEtaText(raw) { if (!raw) return 'ETA —'; if (raw.state === 'done') return t('ETA 已完成'); if (raw.state === 'queued') return t('ETA 等待队列'); if (raw.state === 'running') return raw.etaSeconds === null || raw.etaSeconds === undefined ? t('ETA 估算中…') : t('ETA 约 {0}', formatDuration(raw.etaSeconds)); return 'ETA —'; }
function transferCounts(items) {
  const files = items.filter(item => item.kind === 'file' && item.status === 'done').length;
  const created = items.filter(item => item.kind === 'directory' && item.status === 'created').length;
  const merged = items.filter(item => item.kind === 'directory' && item.status === 'merged').length;
  return t('已确认写入 {0} 个文件、创建 {1} 个文件夹', files, created) + (merged ? t('、沿用 {0} 个已有文件夹', merged) : '');
}
function TransfersTool({ h, R, api, activeSession, environmentKey, environment, notify, settings, sessionNames = {}, productionTargets = {} }) {
  const view = transferView(api);
  const [items, setItems] = R.useState(() => view.items); const [error, setError] = R.useState(''); const [conflict, setConflict] = R.useState(null); const [retryBusyId, setRetryBusyId] = R.useState(''); const [cancellingId, setCancellingId] = R.useState(''); const [actionError, setActionError] = R.useState(''); const [localBusy, setLocalBusy] = R.useState(''); const retryLockRef = R.useRef(false); const cancelLockRef = R.useRef('');
  const load = R.useCallback(async () => { try { const res = await api('/transfers/list'); const next = (res.transfers || []).map(normalizeTransfer); view.items = next; view.loaded = true; setItems(next); setError(''); } catch (err) { setError(errorState(err)); } }, [api, view]);
  R.useEffect(() => { let alive = true; let timer = null; const tick = async () => { await load(); if (alive) timer = setTimeout(tick, 800); }; tick(); return () => { alive = false; clearTimeout(timer); }; }, [load]);
  const cancel = async id => { if (cancelLockRef.current) return; cancelLockRef.current = id; setCancellingId(id); setActionError(''); try { await api('/transfers/cancel', { method: 'POST', body: { id } }); await load(); } catch (err) { setActionError({ text: () => t('取消请求未送达：{0}；任务可能仍在继续，已发出的请求不会撤销。', errorText(err)) }); } finally { cancelLockRef.current = ''; setCancellingId(''); } };
  const conflictFromError = (id, err) => {
    if (err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED' && err.details && Array.isArray(err.details.conflicts) && err.details.conflicts.length) {
      const entry = view.items.find(item => item.id === id); const direction = err.details.direction || (entry && entry.direction) || 'upload';
      setConflict({ id, sessionId:err.details.sessionId || entry?.sessionId, direction, remoteDir: (entry && entry.remotePath) || '', destinationDir: (entry && entry.raw && entry.raw.destinationDir) || '', conflicts: err.details.conflicts }); return true;
    } return false;
  };
  // Always preview the live target first with no policy. A previous decision is never reused for a later attempt.
  const retry = async id => {
    if (retryLockRef.current) return; const entry = view.items.find(item => item.id === id);
    if (entry && entry.raw.connected === false) { setActionError({ text: () => hostMessage(entry.raw.retryBlockedReason || '') || t('所属连接已断开，请重新连接后再重试。') }); return; }
    retryLockRef.current = true; setRetryBusyId(id); setActionError('');
    try { await api('/transfers/retry', { method: 'POST', body: { id } }); await load(); }
    catch (err) { if (!conflictFromError(id, err)) setActionError({ text: () => err && err.code === 'CONFLICT_CONFIRMATION_REQUIRED' ? t('目标存在同名冲突，但服务器没有返回可核对的冲突清单；未重试。') : t('未能重新加入队列：{0}', errorText(err)) }); }
    finally { retryLockRef.current = false; setRetryBusyId(''); }
  };
  const chooseRetry = async policy => {
    const request = conflict; if (!request || retryLockRef.current) return; retryLockRef.current = true; setConflict(null); setRetryBusyId(request.id); setActionError('');
    try { await api('/transfers/retry', { method: 'POST', body: { id: request.id, conflictPolicy: policy } }); if (typeof notify === 'function') notify(policy === 'skip' ? t('已确认跳过同名文件；已重新加入队列。') : t('已确认覆盖同名文件并合并文件夹；已重新加入队列。'), ''); await load(); }
    catch (err) { if (!conflictFromError(request.id, err)) setActionError({ text: () => t('未能按所选方式重试：{0}', errorText(err)) }); }
    finally { retryLockRef.current = false; setRetryBusyId(''); }
  };
  const cancelRetry = () => { setConflict(null); if (typeof notify === 'function') notify(t('已取消重试；没有改动目标项目，原任务保持原状态。'), ''); };
  const openLocal = async (transfer, action) => {
    if (localBusy) return;
    setLocalBusy(transfer.id + ':' + action); setActionError('');
    try {
      const res = await api('/transfers/local-open', { method: 'POST', body: { id: transfer.id, action } });
      const path = res.target?.path || transfer.raw.localPath || transfer.name;
      if (typeof notify === 'function') notify(action === 'reveal' ? t('已在文件夹中定位：{0}', path) : t('已请求打开：{0}', path), '');
    } catch (err) {
      setActionError({ text: () => action === 'reveal'
        ? t('无法在文件夹中定位：{0}。本机位置：{1}。可改用“在文件夹中显示”定位该项目。', errorText(err), transfer.raw.localPath || t('未知'))
        : t('无法用关联程序打开：{0}。本机位置：{1}。可改用“在文件夹中显示”定位该项目。', errorText(err), transfer.raw.localPath || t('未知')) });
    } finally { setLocalBusy(''); }
  };
  const [scope, setScope] = R.useState('all');
  const currentOnly = scope === 'current' && Boolean(activeSession?.sessionId);
  const visible = currentOnly ? items.filter(item => item.sessionId === activeSession.sessionId) : items;
  const activeCount = visible.filter(item => item.state === 'running').length;
  const queuedCount = visible.filter(item => item.state === 'queued').length;
  const limit = settings?.['transfer.concurrent'] || 2;
  return h('div', { className: 'xd-tool xd-transfers', 'data-transfer-counts': activeCount + ':' + queuedCount },
    h('div', { className: 'xd-toolbar xd-queue-heading' },
      h('strong', null, t('传输队列')),
      h('select', { className: 'sd-input xd-queue-scope', 'aria-label': t('传输队列范围'), value: currentOnly ? 'current' : 'all', onChange: event => setScope(event.target.value) },
        h('option', { value: 'all' }, t('全部会话')),
        h('option', { value: 'current', disabled: !activeSession?.sessionId }, t('当前会话'))),
      h('button', { type: 'button', className: 'sd-btn ghost', onClick: load }, t('刷新'))),
    h('div', { className: 'xd-queue-summary xd-dim', role: 'status', title: t('可在选项中心调整并发上限（1–4），独立任务按最小并发执行。') },
      currentOnly ? t('当前会话 · 进行中 {0} · 排队 {1} · 共 {2} 个 · 全局并发上限 {3}', activeCount, queuedCount, visible.length, limit)
        : t('全部会话 · 进行中 {0} · 排队 {1} · 共 {2} 个 · 并发上限 {3}', activeCount, queuedCount, visible.length, limit)),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, t('传输队列读取失败：{0}', errorText(error))) : null,
    actionError ? h('div', { className: 'sd-banner error xd-transfer-action-error', role: 'alert' }, actionError.text()) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': t('传输队列') }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('方向')), h('th', { scope: 'col' }, t('项目')), h('th', { scope: 'col' }, t('状态与会话')), h('th', { scope: 'col' }, t('进度、速度与 ETA')), h('th', { scope: 'col' }, t('操作')))),
      h('tbody', null, visible.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim xd-queue-empty' },
        !view.loaded ? (error ? '—' : t('正在读取传输队列…')) : currentOnly ? t('当前会话没有传输任务。') : t('暂无传输任务。可在“文件”页下载远端文件/文件夹，或上传本机文件。'))) : visible.map(transfer => {
        const raw = transfer.raw; const disconnected = raw.connected === false; const retryDisabled = Boolean(retryBusyId) || disconnected; const active = ['queued', 'running'].includes(transfer.state); const localReady = transfer.direction === 'download' && transfer.state === 'done' && Boolean(raw.localPath);
        const done = transfer.state === 'done';
        const finished = done && raw.finishedAt ? new Date(raw.finishedAt) : null;
        const rate = transferSpeedText(raw) + ' · ' + transferEtaText(raw)
        + (raw.requestWindow && transfer.state === 'running' ? ' · ' + t('并发窗口：{0}', raw.requestWindow) : '');
        return h('tr', { key: transfer.id, className: 'xd-transfer-row xd-transfer-' + transfer.state, 'data-transfer-id': transfer.id, 'data-transfer-status': transfer.state, 'data-transfer-direction': transfer.direction, 'data-transfer-session': transfer.sessionId || '', 'data-connected': disconnected ? 'false' : 'true' },
          h('td', { className: 'xd-transfer-direction' }, transfer.direction === 'download' ? t('↓ 下载') : t('↑ 上传')),
          h('td', { className: 'xd-name' }, h('strong', { className: 'xd-transfer-title' }, transfer.name),
            h('div', { className: 'xd-dim xd-transfer-path' }, transfer.remotePath || '')),
          h('td', { className: 'xd-transfer-state' },
            h('span', { className: 'xd-transfer-label' }, done ? '✓ ' : '', stateLabel(transfer.state), active && transfer.total ? ' · ' + transfer.percent + '%' : ''),
            transfer.sessionId ? h('div', { className: 'xd-transfer-session-name', 'data-transfer-session-name': '' }, sessionNames[transfer.sessionId] || transfer.sessionId) : null,
            disconnected ? h('div', { className: 'xd-transfer-offline' }, t('所属连接已断开')) : null,
            transfer.cancelRequested ? h('div', { className: 'xd-dim xd-transfer-cancel-pending' }, t('取消已请求；已发出的请求先收尾，不回滚已写入内容')) : null,
            transfer.error ? h('div', { className: 'xd-error-inline', role: 'status' }, transfer.error) : null,
            transfer.failedItems.length ? h('ul', { className: 'xd-transfer-failures', 'aria-label': t('失败项目明细') }, transfer.failedItems.map((failure, index) => h('li', { key: (failure.path || 'item') + '-' + index, 'data-failure-path': failure.path || '' }, h('code', null, failure.path || t('（未知路径）')), ' · ' + (failure.code || 'TRANSFER_FAILED') + ' · ' + (hostMessage(failure.message || '') || t('未能完成'))))) : null),
          h('td', { className: 'xd-transfer-progress' },
            active ? h('progress', { max: 100, value: transfer.total || transfer.state === 'queued' ? transfer.percent : undefined, 'aria-label': t('{0} 传输进度', transfer.name) }) : null,
            h('div', { className: 'xd-transfer-stats' },
              transfer.total || transfer.transferred ? h('span', null, formatBytes(transfer.transferred) + (transfer.total && (!done || transfer.total !== transfer.transferred) ? ' / ' + formatBytes(transfer.total) : '')) : null,
              transfer.state === 'running' || done ? h('span', { className: 'xd-transfer-rate', 'data-bytes-per-second': raw.bytesPerSecond ?? '', 'data-eta-seconds': raw.etaSeconds ?? '', title: rate },
                finished && Number.isFinite(finished.getTime()) ? h('time', { dateTime: raw.finishedAt, title: finished.toLocaleString(getLanguage()) + ' · ' + rate }, finished.toLocaleTimeString(getLanguage(), { hour: '2-digit', minute: '2-digit' })) : rate) : null),
            raw.skippedCount ? h('div', { className: 'xd-transfer-skipped' }, t('跳过 {0} 个同名文件（保留旧版）', raw.skippedCount)) : null, raw.failedCount ? h('div', { className: 'xd-transfer-failed-count' }, t('失败 {0} 项', raw.failedCount)) : null, transfer.items.length ? h('div', { className: 'xd-transfer-item-counts xd-dim' }, transferCounts(transfer.items)) : null, raw.destinationDir ? h('div', { className: 'xd-dim xd-transfer-destination' }, t('本机目标：{0}', raw.destinationDir)) : null),
          h('td', { className: 'xd-transfer-actions' }, active ? h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-cancel', disabled: Boolean(cancellingId) || transfer.cancelRequested, onClick: () => cancel(transfer.id) }, cancellingId === transfer.id ? t('正在发送取消…') : transfer.cancelRequested ? t('正在取消…') : t('取消')) : null,
            localReady ? h('span', { className: 'xd-transfer-local-actions' }, h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-open', 'data-local-action': 'open', disabled: Boolean(localBusy), onClick: () => openLocal(transfer, 'open') }, localBusy === transfer.id + ':open' ? t('正在打开…') : t('打开')), h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-reveal', 'data-local-action': 'reveal', disabled: Boolean(localBusy), onClick: () => openLocal(transfer, 'reveal') }, localBusy === transfer.id + ':reveal' ? t('正在定位…') : t('在文件夹中显示'))) : null,
            transfer.state === 'failed' || transfer.state === 'cancelled' ? h('button', { type: 'button', className: 'sd-btn ghost xd-transfer-retry', title: disconnected ? (hostMessage(raw.retryBlockedReason || '') || t('所属连接已断开，请重新连接后再重试。')) : t('重新读取当前目标后再确认处理方式'), disabled: retryDisabled, onClick: () => retry(transfer.id) }, retryBusyId === transfer.id ? t('检查目标…') : t('重试')) : null, disconnected && (transfer.state === 'failed' || transfer.state === 'cancelled') ? h('div', { className: 'xd-dim xd-retry-blocked' }, hostMessage(raw.retryBlockedReason || '') || t('所属连接已断开，请重新连接后再重试。')) : null))
      })))),
    activeSession?.sessionId ? h(EditorSessionsPane, { key: activeSession.sessionId, h, R, api, sessionId: activeSession.sessionId, notify, environmentKey, environment, history: true, sessionName: sessionNames[activeSession.sessionId] || '' }) : null,
    // Retry may belong to a background tab, never use the focused server's mark.
    conflict ? h(ConflictDialog, { h, R, conflicts: conflict.conflicts, direction: conflict.direction, remoteDir: conflict.remoteDir, destinationDir: conflict.destinationDir, retry: true, contextNotice: conflict.direction === 'upload' && productionTargets[conflict.sessionId] ? productionFileNotice({ h, environmentKey:'prod', sessionName:productionTargets[conflict.sessionId], target:conflict.remoteDir }) : null, onChoose: chooseRetry, onCancel: cancelRetry }) : null);
}
function TunnelsTool({ h }) {
  return h('div', { className: 'xd-tool xd-placeholder', role: 'note' }, h('strong', null, t('端口转发 · 能力边界')), h('p', null, t('隧道页保留在六页工具中，查看入口始终可用。本地端口转发、远程转发、动态代理及其生命周期管理属于后续阶段范围，当前版本不建立任何转发规则，也不展示虚假隧道。')), h('p', { className: 'xd-dim' }, t('现有 SSH 会话的终端、文件、传输、监控与进程网络视图不受影响。')));
}

function ProcessesTool({ h, R, api, sessionId }) {
  const [entries, setEntries] = R.useState([]); const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(false); const [at, setAt] = R.useState(null);
  const load = R.useCallback(async () => { if (!sessionId) return; setLoading(true); try { const res = await api('/processes?sessionId=' + encodeURIComponent(sessionId)); setEntries(res.entries || []); setAt(res.sampledAt || Date.now()); setError(''); } catch (err) { setError(errorState(err)); } finally { setLoading(false); } }, [api, sessionId]);
  R.useEffect(() => { setEntries([]); if (sessionId) load(); }, [sessionId, load]);
  return h('div', { className: 'xd-tool xd-processes' }, h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, t('{0} 个远端进程', entries.length) + (at ? t(' · 采样于 {0}', new Date(at).toLocaleTimeString(getLanguage())) : '')), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load, disabled: loading }, loading ? t('采样中…') : t('刷新进程快照'))),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, t('进程快照读取失败：{0}', errorText(error))) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': t('远端进程快照') }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'PID'), h('th', { scope: 'col' }, t('用户')), h('th', { scope: 'col' }, 'CPU%'), h('th', { scope: 'col' }, t('内存%')), h('th', { scope: 'col' }, t('命令')))), h('tbody', null, entries.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, loading ? t('正在读取远端进程…') : t('暂无进程数据；已连接后可刷新。'))) : entries.map(p => h('tr', { key: String(p.pid) + String(p.command || '') }, h('td', null, String(p.pid)), h('td', null, p.user || '—'), h('td', null, p.cpu === undefined ? '—' : Number(p.cpu).toFixed(1)), h('td', null, p.mem === undefined ? '—' : Number(p.mem).toFixed(1)), h('td', { className: 'xd-name' }, p.command || p.name || '')))))));
}

function NetworkTool({ h, R, api, sessionId }) {
  const [entries, setEntries] = R.useState([]); const [error, setError] = R.useState(''); const [loading, setLoading] = R.useState(false); const [at, setAt] = R.useState(null);
  const load = R.useCallback(async () => { if (!sessionId) return; setLoading(true); try { const res = await api('/network?sessionId=' + encodeURIComponent(sessionId)); setEntries(res.entries || []); setAt(res.sampledAt || Date.now()); setError(''); } catch (err) { setError(errorState(err)); } finally { setLoading(false); } }, [api, sessionId]);
  R.useEffect(() => { setEntries([]); if (sessionId) load(); }, [sessionId, load]);
  return h('div', { className: 'xd-tool xd-network' }, h('div', { className: 'xd-toolbar' }, h('span', { className: 'xd-dim' }, t('{0} 条远端网络连接摘要', entries.length) + (at ? t(' · 采样于 {0}', new Date(at).toLocaleTimeString(getLanguage())) : '')), h('button', { type: 'button', className: 'sd-btn ghost', onClick: load, disabled: loading }, loading ? t('采样中…') : t('刷新网络连接'))),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, t('网络连接读取失败：{0}', errorText(error))) : null,
    h('div', { className: 'xd-tablewrap' }, h('table', { className: 'xd-table', 'aria-label': t('远端网络连接') }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('协议')), h('th', { scope: 'col' }, t('本地地址')), h('th', { scope: 'col' }, t('远端地址')), h('th', { scope: 'col' }, t('状态')), h('th', { scope: 'col' }, t('进程')))), h('tbody', null, entries.length === 0 ? h('tr', null, h('td', { colSpan: 5, className: 'xd-dim' }, loading ? t('正在读取远端网络连接…') : entries.length ? '' : t('暂无连接摘要；已连接后可刷新。'))) : entries.map((c, i) => h('tr', { key: String(i) }, h('td', null, c.proto || '—'), h('td', { className: 'xd-name' }, c.local || '—'), h('td', { className: 'xd-name' }, c.remote || '—'), h('td', null, c.state || '—'), h('td', null, c.process || '—')))))));
}

function commandResult({ cmd, response, sessions }) {
  const label = commandName(cmd);
  if (!sessions) {
    const routed = response.routed === 'pane';
    return { label, command: cmd.command, code: routed ? '—' : response.code, stderr: response.stderr,
      stdout: routed ? t('已发送到焦点分屏；命令在交互式终端中运行，请到分屏查看输出。') : response.stdout };
  }
  const lines = []; const errs = []; let failed = 0;
  for (const item of sessions) {
    const prefix = '[' + [item.label, item.detail].filter(Boolean).join(' · ') + ']';
    if (!item.ok) { failed += 1; errs.push(prefix + ' ' + (item.error || t('执行失败'))); continue; }
    const res = item.res || {};
    if (res.routed === 'pane') { lines.push(prefix + t(' 已发送到焦点分屏')); continue; }
    lines.push(prefix + (res.code == null ? '' : ' ' + t('退出码 {0}', res.code)));
    if (res.stdout) lines.push(res.stdout);
    if (res.stderr) errs.push(prefix + ' ' + res.stderr);
  }
  lines.unshift(failed ? t('已发送到 {0} 个会话，其中 {1} 个失败。', sessions.length, failed) : t('已发送到 {0} 个会话。', sessions.length));
  return { label: t('{0} · 所选会话', label), command: cmd.command, code: failed || sessions.some(item => item.res?.routed === 'pane' || item.res?.code !== 0) ? '—' : 0, stdout: lines.join('\n'), stderr: errs.join('\n') };
}

function CommandPreview({ h, R, cmd, targets, commandTargets, onCancel, onConfirm }) {
  const ref = R.useRef(null);
  const [selected, setSelected] = R.useState(() => new Set(targets.filter(target => !target.blocked).map(target => target.sessionId)));
  R.useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    dialog.querySelector('.xd-command-cancel').focus();
    return () => dialog.close();
  }, []);
  // Keep the selected snapshot intact. Silently dropping a stale target would
  // turn the confirmed operation into a different, partial batch.
  const live = new Map(commandTargets.map(item => [item.sessionId, item]));
  const available = target => {
    const item = live.get(target.sessionId);
    return !target.blocked && item && !item.blocked && item.paneId === target.paneId &&
      item.terminalId === target.terminalId && item.label === target.label && item.detail === target.detail;
  };
  const chosen = targets.filter(target => selected.has(target.sessionId));
  const stale = chosen.length !== selected.size || chosen.some(target => !available(target));
  const canConfirm = !stale && chosen.length > 0;
  const toggle = id => setSelected(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return h('dialog', { className: 'xd-command-preview', ref, 'aria-labelledby': 'xd-command-title', 'aria-describedby': 'xd-command-description',
    onCancel: event => { event.preventDefault(); onCancel(); }, onKeyDown: event => event.stopPropagation() },
    h('header', null, h('strong', { id: 'xd-command-title' }, t('确认批量执行')),
      h('span', { className: 'xd-dim' }, commandName(cmd))),
    h('pre', { className: 'xd-command-code', tabIndex: 0, 'aria-label': t('命令预览') }, cmd.command),
    h('p', { id: 'xd-command-description' }, t('请核对命令和执行通道。每个勾选的目标只执行一次。')),
    h('div', { className: 'xd-command-targets', role: 'group', 'aria-label': t('目标会话') }, targets.map(target => {
      const valid = available(target);
      return h('label', { key: target.sessionId },
        h('input', { type: 'checkbox', checked: selected.has(target.sessionId), disabled: !valid, onChange: () => toggle(target.sessionId) }),
        h('span', null, h('strong', null, target.label), target.detail ? h('small', null, target.detail) : null,
          valid ? null : h('small', { className: 'xd-command-stale' }, target.blocked ? t('分屏尚未就绪，请稍后重新预览') : t('会话或分屏已变更，请重新预览'))));
    })),
    h('footer', null, h('span', { role: 'status' }, stale ? t('执行目标已变化，请重新选择会话。') : t('已选 {0} / {1}', chosen.length, targets.length)),
      h('button', { type: 'button', className: 'sd-btn ghost xd-command-cancel', onClick: onCancel }, t('取消')),
      h('button', { type: 'button', className: 'sd-btn primary xd-command-confirm', disabled: !canConfirm, onClick: () => { if (canConfirm) onConfirm(cmd, chosen); } }, t('确认执行'))));
}

// Keep the send controller independent from the lifetime of the library and draft editors.
export function CommandActions({ h, R, api, sessionId, onInsert, onDraft, render, terminalId = null, onRunAll = null, commandTargets = [], paneCount = 1, paneKey = 'primary', environmentKey, sessionName }) {
  const [lastRun, setResult] = R.useState(null);
  const [busy, setBusy] = R.useState(false), [error, setError] = R.useState('');
  const [preview, setPreview] = R.useState(null);
  const runLock = R.useRef(false), pending = R.useRef(null);
  R.useEffect(() => () => { pending.current?.(false); pending.current = null; }, []);
  const live = commandTargets.find(target => !target.blocked && target.sessionId === sessionId &&
    target.paneId === paneKey && target.terminalId === terminalId);
  const canRun = Boolean(sessionId && (paneCount <= 1 || (terminalId && live)));
  const canBatch = typeof onRunAll === 'function' && commandTargets.length > 0;
  const destination = live ? [live.label, live.detail].filter(Boolean).join(' · ') : sessionName || sessionId || '';
  const identity = JSON.stringify([sessionId, terminalId, paneKey, paneCount, environmentKey, destination]);
  const stale = preview && preview.identity !== identity;
  const cancel = () => { setPreview(null); pending.current?.(false); pending.current = null; };
  const run = async (cmd, chosen, draft = false) => {
    if (runLock.current || (chosen ? !chosen.length || !canBatch : !canRun)) return;
    const appendReturn = cmd.appendReturn !== false;
    runLock.current = true; setPreview(null); setBusy(true); setError(''); setResult(null);
    const finish = pending.current; pending.current = null;
    let ok = false;
    try {
      if (chosen) {
        const out = await onRunAll(cmd.command, chosen, { appendReturn });
        if (!out?.results?.length) throw new Error(t('没有可用的目标会话，未执行命令。'));
        setResult({ identity, cmd, sessions: out.results });
      } else {
        const body = { sessionId, command: cmd.command, appendReturn };
        if ((paneCount > 1 || !appendReturn || draft) && !live?.terminalId) throw new Error(t('分屏尚未就绪，请稍后重新预览'));
        if (paneCount > 1 || !appendReturn || draft) body.terminalId = terminalId;
        const response = await api('/commands/run', { method: 'POST', body });
        ok = response.routed === 'pane' ? response.terminalId === terminalId : !draft && response.code === 0;
        setResult({ identity, cmd, response });
      }
    } catch (err) { setError(errorState(err)); }
    finally { runLock.current = false; setBusy(false); finish?.(ok); }
  };
  const use = (cmd, action, snapshot = null) => {
    if (runLock.current || pending.current || (action === 'run' && !canRun) || (action === 'batch' && !canBatch)) return;
    const input = inspectInput(cmd.command);
    if (!input || !input.text.trim()) { setError(t('输入含有不安全的控制字符，已阻止。')); return; }
    cmd = { ...cmd, command:input.text.replace(/\n+$/, ''), appendReturn:cmd.appendReturn !== false };
    const route = paneCount > 1 || !cmd.appendReturn ? destination : [sessionName, t('独立执行通道')].filter(Boolean).join(' · ');
    const request = { identity, destination:route, production:environmentKey === 'prod', targets:snapshot || commandTargets, cmd, action };
    setError('');
    if (cmd.template) {
      try {
        const names = templateNames(cmd.command);
        if (!names.length) throw new Error(t('请在模板中添加 {{参数名}}。'));
        setPreview({ ...request, type:'params', names });
      } catch (err) { setError(errorState(err)); }
      return;
    }
    setPreview(null);
    if (action === 'insert') { if (!input.multiline) onInsert?.(input.text); return; }
    if (action === 'draft') { onDraft(input.text); return; }
    if (action === 'batch') { setPreview({ ...request, type:'batch' }); return; }
    if (input.multiline || cmd.expanded || request.production) { setPreview({ ...request, type:'single' }); return; }
    void run(cmd);
  };
  const send = cmd => {
    if (!canRun || !live?.terminalId || runLock.current || pending.current || preview) return Promise.resolve(false);
    const input = inspectInput(cmd.command);
    if (!input || !input.text.trim() || input.text.length > 16384) { setError(t('草稿为空、过长或包含不安全的控制字符，未发送。')); return Promise.resolve(false); }
    return new Promise(resolve => {
      pending.current = resolve;
      setPreview({ type:'single', draft:true, identity, destination, production:environmentKey === 'prod',
        cmd:{ ...cmd, name:t('命令草稿'), command:input.text } });
    });
  };
  const result = lastRun?.identity === identity ? commandResult(lastRun) : null;
  return h('div', { className: 'xd-tool xd-commands' },
    render({ onUse:use, onSend:send, busy, canRun, canBatch, canInsert:typeof onInsert === 'function', canSend:canRun && Boolean(live?.terminalId), targetLabel:destination }),
    preview?.type === 'params' && h(ParameterDialog, { h, R, request:preview, stale:preview.action !== 'draft' && stale, onCancel:cancel,
      onAccept:command => use({ ...preview.cmd, command, template:false, expanded:true }, preview.action, preview.targets) }),
    preview?.type === 'single' && h(SendDialog, { h, R, request:preview, stale:stale || !canRun, onCancel:cancel,
      onAccept:() => { if (!stale) void run(preview.cmd, null, preview.draft); } }),
    preview?.type === 'batch' && h(CommandPreview, { h, R, ...preview, commandTargets, onCancel:cancel, onConfirm:run }),
    error ? h('div', { className: 'sd-banner error', role: 'status' }, t('命令执行失败：{0}', errorText(error))) : null,
    result ? h('div', { className: 'xd-result' }, h('div', { className: 'xd-result-head' }, h('strong', null, result.label || ''), h('code', null, result.command || ''), h('button', { type:'button', className:'sd-iconbtn', 'aria-label':t('关闭运行结果'), onClick:() => setResult(null) }, '×'), h('span', { className: 'sd-pill' }, t('退出码 {0}', result.code ?? '—'))), h('pre', { className: 'xd-output', tabIndex: 0, 'aria-label': t('命令输出') }, (result.stdout || '') + (result.stderr ? (result.stdout ? '\n' : '') + '[stderr]\n' + result.stderr : '') || t('（无输出）'))) : null);
}

function CommandsTool(props) {
  const { h, R, api, draftRequest, onDraftConsumed, onEscape } = props;
  const { library, error, save, refresh } = useCommandLibrary(R, api);
  const [seed, setSeed] = R.useState(null), [addition, setAddition] = R.useState(null);
  const [reset, setReset] = R.useState(false);
  const request = draftRequest || addition;
  const banner = error && h('div', { className:'sd-banner error', role:'alert' }, error.message,
    h('button', { type:'button', className:'sd-btn', onClick:refresh }, t('重新读取')),
    error.uninitialized && h('button', { type:'button', className:'sd-btn', onClick:() => {
      if (!reset) setReset(true); else save({ groups:[], commands:[] }).catch(() => setReset(false));
    } }, reset ? t('确认使用空库，保留旧浏览器数据') : t('跳过旧库迁移…')));
  const render = controls => h(R.Fragment, null, banner, h(CommandDraftLayout, { h, R, api, onEscape, request,
    onConsumed:() => draftRequest ? onDraftConsumed?.(draftRequest.nonce) : setAddition(null),
    onSend:controls.onSend, canSend:controls.canSend, targetLabel:controls.targetLabel, busy:controls.busy,
    onSaveCommand:cmd => setSeed({ ...cmd, nonce:crypto.randomUUID() }),
    renderLibrary:editorButton => library ? h(CommandLibrary, { h, R, library, save, ...controls, seed, onSeedUsed:() => setSeed(null), editorButton })
      : h('div', { className:'xd-hint' }, editorButton, error ? t('命令库暂不可用。') : t('正在读取命令库…')) }));
  return h(CommandActions, { ...props, render, onDraft:text => setAddition({ text, nonce:crypto.randomUUID() }) });
}

export function execDisabledNotice(h, label) {
  return h('div', { className: 'xd-tool xd-placeholder', role: 'status' },
    h('strong', null, t('{0}已停用 · 此主机的 exec 通道已关闭', label)),
    h('p', null, t('如需使用，请在连接编辑器中启用“exec 通道（服务器监控）”并重新连接。终端和 SFTP 仍可使用。')));
}

function SessionUnavailable(props) {
  const { h, R, tool, activeSession } = props; const sid = activeSession.sessionId;
  R.useEffect(() => { invalidateFileBrowser(sid, activeSession.status === 'disconnected' ? t('SSH 连接已断开，旧目录结果已清除。') : t('SSH 连接未就绪')); }, [sid, activeSession.status]);
  if (tool.id === 'files' && ['disconnected', 'failed', 'connecting'].includes(activeSession.status)) {
    const disconnected = activeSession.status === 'disconnected', failed = activeSession.status === 'failed';
    const title = disconnected ? t('文件 · SSH 连接已断开') : failed ? t('文件 · 连接失败，无法读取远端目录') : t('文件 · 正在建立 SSH 连接');
    const text = disconnected ? t('旧目录已隐藏，不会把缓存或上次结果当作实时读取成功；请重新连接此会话，再从新的 SFTP 通道浏览。') : failed ? t('文件浏览需要已连接的 SSH 会话；请修正连接问题后重试。') : t('连接完成后才会读取此会话的 SFTP 目录；当前不显示任何旧目录内容。');
    // Stage 04.7: external editor sessions are host-owned, so they stay readable while the
    // SFTP listing is unavailable; retry is disabled with the disconnect reason until reconnect.
    return h('div', { className: 'xd-tool xd-files xd-files-unavailable', 'data-session-status': activeSession.status },
      h('div', { role: 'status' }, h('strong', null, title), h('p', null, text)),
      sid ? h(EditorSessionsPane, { key: sid, h, R, api: props.api, sessionId: sid, notify: props.notify, environmentKey: props.environmentKey, environment: props.environment, sessionName: props.sessionName || '' }) : null);
  }
  return h('div', { className: 'xd-tool xd-placeholder', role: 'status' }, h('strong', null, t('{0} · 等待已连接的 SSH 会话', t(tool.label))), h('p', null, t('{0}。建立连接后此页自动载入当前会话的数据；尚未连接时不会展示模拟内容。', t(tool.hint))));
}

export function ToolsPane(props) {
  const { h, tool, activeSession } = props; const sid = activeSession && activeSession.sessionId; const connected = activeSession && activeSession.status === 'connected';
  if (tool.id === 'transfers') return h(TransfersTool, props);
  if (tool.id === 'tunnels') return h(TunnelsTool, props);
  // 命令页的“放入命令输入框”只编辑当前终端草稿，不依赖 SSH 连接或 exec 通道；
  // 断线、连接失败、exec 禁用或尚未连接时仍可使用，运行按钮仅在有可用会话时启用。
  if (tool.id === 'commands' && !(connected && sid && activeSession.execEnabled === true)) {
    const execDisabled = connected && sid && activeSession.execEnabled !== true;
    return h('div', { className: 'xd-tool xd-commands-wrap' }, execDisabled ? execDisabledNotice(h, t(tool.label)) : null, h(CommandsTool, { ...props, key: execDisabled ? 'commands-disabled' : 'commands-offline', sessionId: undefined }));
  }
  if (!connected || !sid) {
    if (sid) return h(SessionUnavailable, props);
    return h('div', { className: 'xd-tool xd-placeholder', role: 'status' }, h('strong', null, t('{0} · 等待已连接的 SSH 会话', t(tool.label))), h('p', null, t('{0}。建立连接后此页自动载入当前会话的数据；尚未连接时不会展示模拟内容。', t(tool.hint))));
  }
  if (tool.id === 'files') { const paneKey = props.paneKey || 'primary'; return h(FileBrowser, { ...props, key: sid + ':' + paneKey, sessionId: sid, paneKey, paneCwd: props.paneCwd || '' }); }
  if (activeSession.execEnabled !== true && ['processes', 'network', 'commands'].includes(tool.id)) {
    return execDisabledNotice(h, t(tool.label));
  }
  const bound = { ...props, key: sid, sessionId: sid };
  if (tool.id === 'processes') return h(ProcessesTool, bound);
  if (tool.id === 'network') return h(NetworkTool, bound);
  if (tool.id === 'commands') return h(CommandsTool, bound);
  return h('div', { className: 'xd-tool xd-placeholder' }, t('{0} · 此工具页暂无内容。', t(tool.label)));
}
