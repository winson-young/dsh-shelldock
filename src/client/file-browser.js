/** SFTP file browser helpers and UI for Stage 04.1 (FILE-01) and Stage 04.2 (FILE-02). Paths, sorting, filtering and browsing state are session-scoped; the address bar preference is global. */

import { ConflictDialog } from './transfer-dialog.js';
import { fileIconKind } from './file-icons.js';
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

/** Stage 04.7 (EXT-01/AC6): pure external-editor labels and entry gates shared by UI and tests. */
export const EDITOR_STATE_LABELS = Object.freeze({ editing: '等待保存', uploading: '回传中', uploaded: '已回传', conflict: '冲突', error: '失败', ended: '已结束' });
const EDITOR_SYNC_LABELS = { ...EDITOR_STATE_LABELS, saved: '本地已保存', queued: '等待上传', uploading: '上传中', uploaded: '已同步', error: '失败 · 需处理' };
// A newer local save may be pending even when the previous upload has a receipt.
function editorSyncState(session) { return session?.syncState || session?.state; }
const EDITOR_ICONS = { editing: '✎', saved: '✓', queued: '◷', uploading: '↑', uploaded: '✓', offline: 'Ⅱ', error: '!', conflict: '⇄', ended: '■' };
function editorCleanupPending(session) {
  return editorSyncState(session) === 'uploaded' && (session.recoveryPending || session.lastUpload?.cleanupPending);
}
function editorStatusIcon(h, session) {
  const icon = session.localMissing || editorCleanupPending(session) ? '!' : EDITOR_ICONS[editorSyncState(session)] || '·';
  return h('span', { 'aria-hidden': true }, icon + ' ');
}
// Successful sessions stay manageable in Transfers, not as permanent file decorations.
export function showEditorInFiles(session) {
  if (!session) return false;
  if (session.localMissing || session.recoveryPending || session.dirty || session.pendingSave || session.error || session.conflict) return true;
  const state = editorSyncState(session);
  if (state === 'ended') return Boolean(session.cleanup?.error || session.cleanup?.residual || (session.cleanup?.removed === false && !session.cleanup.preserved));
  if (state === 'uploaded') return Boolean(session.lastUpload?.cleanupPending);
  return true;
}

function uploadKey(session) {
  const upload = session.lastUpload;
  return upload?.verified === true && upload.mode !== 'recovery' ? JSON.stringify([upload.at, upload.sha256]) : null;
}

// Capture only the first poll of a directory visit. Background listings, sorting and
// filtering keep this baseline; refresh, navigation and remount start a new visit.
export function editorVisitBaseline(sessions) {
  return new Map(sessions.map(session => [session.id, uploadKey(session)]));
}

export function editorTimeHighlights(sessions, initial, path) {
  const result = new Map();
  if (!initial) return result;
  for (const session of sessions) {
    const target = session.resolvedLinkTarget || session.remotePath;
    const key = uploadKey(session);
    if (editorSyncState(session) !== 'uploaded' || showEditorInFiles(session) || !target || remoteParent(target) !== path || !key || key === initial.get(session.id)) continue;
    result.set(target, session.baseline);
  }
  return result;
}

function matchesBaseline(entry, baseline) {
  return Boolean(entry && Number.isFinite(baseline?.mtime) && remoteMtime(entry) === baseline.mtime * 1000 && entry.size === baseline.size);
}

export function externalEditorStateLabel(session) {
  if (!session) return '';
  const state = editorSyncState(session);
  if (state === 'ended') {
    if (session.managed && session.cleanup?.removed) return '已结束 · 本地副本已清除';
    if (session.managed && session.localMissing) return '已结束 · 本地缺失';
    if (session.managed && session.cleanup?.preserved && session.dirty) return '已结束 · 未同步修改已保留';
    if (session.cleanup?.preserved) return session.recoveryPending ? '已结束（本地已保留·远端待清理）' : '已结束（本地已保留）';
    const localFailed = session.cleanup && session.cleanup.removed === false;
    if (session.recoveryPending === true) return localFailed ? '已结束（清理失败·远端待清理）' : '已结束（远端待清理）';
    return localFailed ? '已结束（清理失败）' : '已结束';
  }
  if (session.localMissing) return state === 'conflict' ? '冲突 · 本地缺失' : state === 'error' ? '失败 · 本地缺失' : '本地缺失';
  if (state === 'offline') return session.autoRetry ? '离线 · 等待重试' : '离线 · 需手动重试';
  const label = (session.syncState ? EDITOR_SYNC_LABELS : EDITOR_STATE_LABELS)[state] || String(state || '未知状态');
  if (session.pendingSave && state === 'uploading') return label + ' · 新版待回传';
  if (state === 'uploaded') return label + (session.lastUpload?.nonAtomic ? ' · 非原子' : '') + (session.recoveryPending ? '（待清理）' : '');
  return label;
}
export function externalEditorMessage(session) {
  if (!session) return '';
  const state = editorSyncState(session);
  if (state === 'ended') {
    const cleanup = session.cleanup || {};
    if (cleanup.shared) return '本标签已结束编辑。其他标签仍在使用该副本，将继续监看。';
    const remotePending = session.recoveryPending === true ? '上次回传的远端临时备份/恢复事务仍待重试清理，不会重新启动监视或再次回传本地内容。' : '';
    if (session.managed && cleanup.residual) return '清除未完成。本地残留文件：' + cleanup.residual + '。请在宿主电脑上核对并处理。远端文件未改动。';
    if (session.managed && cleanup.removed) return '已清除受管本地副本，远端文件未改动。' + remotePending;
    if (session.managed && cleanup.preserved) {
      const next = session.localMissing ? '本地副本缺失，请核对原保存位置。远端文件未删除。'
        : session.dirty ? '未同步修改已保留，请重新打开同一路径继续处理。'
          : '受管本地副本已保留，可重新打开' + (session.canClear ? '或单独清除。' : '。');
      return '已停止监视，未关闭外部编辑器。' + next + remotePending;
    }
    if (cleanup.preserved) return '已结束编辑，本地副本和待上传信息已保留。已停止监看，不会继续上传。' + remotePending;
    if (cleanup.removed === true) return '已结束编辑并清理临时副本。' + remotePending;
    if (cleanup.removed === false) return '已结束编辑，但清理临时副本失败：' + ((cleanup.error && cleanup.error.message) || '未知原因') + '（临时目录已保留，可再次清理）。' + remotePending;
    return '已结束编辑。' + remotePending;
  }
  if (session.localMissing) {
    const detail = session.conflict?.message || session.error?.message || (session.recoveryPending ? '远端临时备份仍待清理。' : '');
    return '本地副本缺失，不会删除远端文件。请把文件保存回原位置，或结束编辑。' + detail;
  }
  if (state === 'conflict') return (session.conflict && session.conflict.message) || '远端内容在打开后已变化，未回传；本地副本保留。';
  if (state === 'offline') {
    const detail = session.error?.message || (session.dirty ? '本地修改已保存，尚未确认同步。' : '同步结果尚未确认。');
    return detail + (session.autoRetry
      ? '仅在重连同一已保存连接后自动重试。将先核对远端，只同步本地最新保存的版本。'
      : '不会自动重试，请恢复连接后手动重试。');
  }
  if (state === 'error') {
    const detail = session.error?.message || (session.dirty ? '同步失败，本地副本保留。' : '同步失败。');
    if (session.error?.code === 'EDITOR_AUTH_FAILED') return detail + ' 不会自动重试。请核对鉴权凭据，重新连接后手动重试。';
    if (session.error?.code === 'EDITOR_PERMISSION_DENIED') return detail + ' 不会自动重试。请确认写入权限后手动重试。';
    if (session.canFallback) return detail + ' 已暂停自动回传。请优先恢复原子写入条件后重试，或确认风险后仅本次使用非原子回传。';
    return detail;
  }
  if (state === 'saved') return '修改已保存到本地副本，尚未上传到远端。';
  if (state === 'queued') return '最新保存的版本正在等待上传，上传前将核对远端内容。';
  if (state === 'uploading' && session.pendingSave) return '当前回传完成后，将核对并回传最新保存的版本。';
  if (state === 'uploading') return '正在把保存后的本地副本回传到远端原路径…';
  if (state === 'uploaded' && session.recoveryPending === true) return '远端内容已发布，临时备份清理待重试；不会再次回传本地内容。请保持连接后重试清理。' + (session.uploadedAt ? '最近回传：' + String(session.uploadedAt) : '');
  if (state === 'uploaded' && session.lastUpload?.mode === 'recovery') return '已核对远端内容与本地保存的版本一致，未重复回传。继续观察后续保存。';
  if (state === 'uploaded') return '已回传远端并更新基线，继续观察后续保存。' + (session.uploadedAt ? '最近回传：' + String(session.uploadedAt) : '');
  return '等待外部编辑器保存到磁盘。内容变化后约 ' + (session.debounceMs || 500) + ' 毫秒内没有新修改，就会尝试自动回传。';
}
/** The menu entry refuses folder / multi-select / symlink / non-regular targets and explains why. */
export function externalEditorOpenBlockReason(selectedEntries) {
  const entries = Array.isArray(selectedEntries) ? selectedEntries.filter(Boolean) : [];
  if (entries.length === 0) return '请先选中一个远端普通文件';
  if (entries.length > 1) return '一次只能用外部编辑器打开一个文件（当前选中 ' + entries.length + ' 项）';
  const entry = entries[0];
  if (entry.type === 'directory') return '文件夹不能用外部编辑器打开';
  if (entry.type === 'symlink' || entry.broken === true) return '符号链接不能用外部编辑器打开（不跟随链接目标）';
  if (entry.type && entry.type !== 'file') return '只有远端普通文件可以用外部编辑器打开';
  return '';
}
/** Keep the opt-in target bound to the exact link and target shown in the menu. */
export function externalEditorLinkSelection(selected, dir) {
  const entry = selected.length === 1 ? selected[0] : null;
  if (entry?.type !== 'symlink' || entry.broken || entry.targetType === 'directory' || typeof entry.linkTarget !== 'string' || !entry.linkTarget) return null;
  return { remotePath: joinRemotePath(dir, entry.name), linkTarget: entry.linkTarget };
}
export function externalEditorConflictActions(session) {
  const conflict = session?.conflict;
  if (session?.state !== 'conflict' || !conflict?.token) return [];
  const missing = Boolean(session.localMissing || !conflict.localSha);
  return [
    { action: 'saveAs', label: '另存副本', disabled: missing },
    { action: 'reload', label: '保留远端并重载本地…', disabled: conflict.canReload !== true },
    { action: 'overwrite', label: conflict.remoteMissing ? '重新创建远端文件…' : '覆盖远端…', disabled: missing || conflict.canOverwrite !== true, className: 'danger' },
  ];
}
function savedConflictCopy(session, previous) {
  const backup = session?.backup;
  return session?.state === 'conflict' && backup?.kind === 'saveAs' && backup.id && backup.id !== previous?.backup?.id;
}
function savedPreviousVersion(session, previous) {
  const backup = session?.backup;
  return backup?.kind === 'remote' && backup.id && backup.id !== previous?.backup?.id && backup.sha256 && backup.sha256 === previous?.previousVersion?.sha256;
}
/** Retry outcomes: a pending committed backup is cleanup-only; 'recovery' confirms bytes committed before a lost response. */
export function externalEditorRetryOutcome(session, previousSession) {
  const state = editorSyncState(session);
  const previousCleanupOnly = previousSession?.recoveryPending === true && ['uploaded', 'ended'].includes(editorSyncState(previousSession));
  if (state === 'ended') {
    if (session.recoveryPending === true) return 'pending-cleanup';
    return previousCleanupOnly ? 'cleanup-ended' : 'unsuccessful';
  }
  if (state !== 'uploaded') return 'unsuccessful';
  if (session.recoveryPending === true) return 'pending-cleanup';
  if (previousCleanupOnly) return 'cleanup';
  if (session.lastUpload && session.lastUpload.mode === 'recovery') return 'recovery';
  return 'uploaded';
}
export function externalEditorActionNotice(action, session, previousSession = null) {
  const state = editorSyncState(session);
  const label = externalEditorStateLabel(session);
  if (action === 'saveAs') return savedConflictCopy(session, previousSession)
    ? '已另存本地冲突副本「' + session.backup.name + '」。远端和基线未更改，会话仍处于冲突状态。'
    : '未确认另存成功，请重新查看差异。' + externalEditorMessage(session);
  if (action === 'revealBackup') return '已请求在运行 ShellDock 的宿主电脑上定位备份。';
  if (action === 'restoreBackup') return savedPreviousVersion(session, previousSession)
    ? '已将远端前版另存为宿主私有文件「' + session.backup.name + '」。未改动远端或受管副本，可定位备份查看。'
    : '未确认前版另存成功，请核对同步详情。';
  if (action === 'clear') return state === 'ended' && session.cleanup?.removed === true
    ? '已清除受管本地副本，远端文件未改动。'
    : '未确认清除成功。' + (session.cleanup?.error?.message || externalEditorMessage(session));
  if (action === 'fallback') return state === 'uploaded' && session.lastUpload?.nonAtomic === true
    ? '已按确认完成非原子回传。' + externalEditorMessage(session)
    : '未确认非原子回传成功。' + externalEditorMessage(session);
  if (action === 'overwrite') {
    if (state === 'uploaded' && session.lastUpload?.mode === 'recovery') return externalEditorMessage(session);
    if (state === 'uploaded' && previousSession?.conflict?.remoteMissing) return '已用本地副本重新创建远端文件，并更新基线。';
    if (state === 'uploaded') return '已按确认用本地副本覆盖远端原路径，并更新基线。';
    if (state === 'conflict' && session.conflict?.code === 'EDITOR_VERIFY_MISMATCH') return '覆盖结果尚未确认。' + externalEditorMessage(session);
    if (state === 'conflict') return '未覆盖远端：会话处于冲突状态。' + externalEditorMessage(session);
    if (state === 'error') return '覆盖失败：' + externalEditorMessage(session);
    return '覆盖尚未确认成功（当前状态：' + label + '）。' + externalEditorMessage(session);
  }
  if (action === 'reload') {
    if (state === 'editing') return '已用远端当前内容重写本地副本并更新基线。请在外部编辑器中重新加载文件，避免把旧缓冲区写回。';
    if (state === 'conflict') return '重新载入未完成，会话仍处于冲突状态：' + externalEditorMessage(session);
    if (state === 'error') return '重新载入失败：' + externalEditorMessage(session);
    return '重新载入尚未确认成功（当前状态：' + label + '）。' + externalEditorMessage(session);
  }
  if (action === 'retry') {
    if (state === 'uploaded' || state === 'ended') {
      const outcome = externalEditorRetryOutcome(session, previousSession);
      if (outcome === 'cleanup') return '已清理上次回传留下的临时备份；远端内容保持此前已确认的回传结果，未再次回传本地内容，也未改写基线。';
      if (outcome === 'cleanup-ended') return '已清理上次回传留下的远端临时备份并完成恢复事务；编辑保持已结束，未重启监视，也未再次回传本地内容。';
      if (outcome === 'recovery') return '已确认上次已提交的回传内容与本地保存的版本一致，未再次回传本地内容。';
      if (outcome === 'pending-cleanup') return (state === 'ended' ? '远端临时备份清理仍待重试，编辑保持已结束；不会再次回传本地内容或重启监视。' : '本地内容已回传并发布，但临时备份清理仍待重试；不会再次回传本地内容。');
      if (state === 'uploaded') return '已重新回传并更新基线。';
    }
    if (state === 'conflict') return '重试前重新检查发现远端或本地基线已变化：已转为冲突状态，未覆盖远端。';
    if (state === 'error') return '重试仍未成功：' + externalEditorMessage(session);
    if (state === 'offline') return '重试结果尚未确认。' + externalEditorMessage(session);
    return '重试尚未回传成功（当前状态：' + label + '）。' + externalEditorMessage(session);
  }
  if (action === 'cleanup') {
    if (state === 'ended' && session.cleanup?.preserved) return externalEditorMessage(session);
    if (state === 'ended' && session.cleanup && session.cleanup.removed === true) return '已清理临时副本。';
    if (state === 'ended' && session.cleanup && session.cleanup.removed === false) return '清理临时副本失败：' + ((session.cleanup.error && session.cleanup.error.message) || '未知原因') + '（临时目录仍保留，可再次清理）。';
    return '清理结果未确认（当前状态：' + label + '）。' + (state === 'ended' ? externalEditorMessage(session) : '未收到临时副本已删除的确认。');
  }
  if (state === 'ended') return externalEditorMessage(session);
  if (action === 'end') return '结束编辑尚未确认成功（当前状态：' + label + '）。' + externalEditorMessage(session);
  return '操作结果未确认（当前状态：' + label + '）。' + externalEditorMessage(session);
}
/** Toast severity for an editor action: only a server-confirmed terminal state clears the error style. */
export function externalEditorActionKind(action, session, previousSession = null) {
  const state = editorSyncState(session);
  if (action === 'saveAs') return savedConflictCopy(session, previousSession) ? '' : 'error';
  if (action === 'revealBackup') return '';
  if (action === 'restoreBackup') return savedPreviousVersion(session, previousSession) ? '' : 'error';
  if (action === 'clear') return state === 'ended' && session.cleanup?.removed === true ? '' : 'error';
  if (action === 'fallback') return state === 'uploaded' && session.lastUpload?.nonAtomic === true && !session.recoveryPending ? '' : 'error';
  if (action === 'overwrite') return state === 'uploaded' ? '' : 'error';
  if (action === 'retry') return (state === 'uploaded' || state === 'ended') && session.recoveryPending !== true ? '' : 'error';
  if (action === 'reload') return state === 'editing' ? '' : 'error';
  if (action === 'cleanup') return state === 'ended' && session.cleanup && session.cleanup.removed === true ? '' : 'error';
  if (action === 'end') {
    if (state !== 'ended') return 'error';
    return session.cleanup?.removed === false && !session.cleanup.preserved ? 'error' : '';
  }
  return state === 'error' || state === 'offline' || state === 'conflict' ? 'error' : '';
}
function editorRetryBlockedReason(session, state, cleanupOnly) {
  if (session.localMissing && !cleanupOnly) return '请先恢复本地副本';
  if (session.retryBlockedReason) return session.retryBlockedReason;
  if (session.disconnected) return '所属连接已断开，请先在原标签重新连接再重试。';
  if (session.canRetry === false || (state === 'offline' && !session.canRetry)) return '暂时无法重试，请先恢复连接或等待当前操作完成。';
  return '';
}
/** Pure editor action descriptors shared by the hook and unit tests; busy disabling stays in the UI hook. */
export function externalEditorSessionActions(session) {
  if (!session) return [];
  const state = editorSyncState(session); const list = [];
  if (state === 'conflict') {
    list.push({ action: 'review', label: '查看差异 / 处理冲突', className: 'primary', title: '只读比较本地副本与远端内容，选择如何处理冲突' });
  }
  if (session.backup?.id) list.push({ action: 'revealBackup', label: '定位备份', title: '在宿主电脑上定位「' + session.backup.name + '」' });
  if (session.previousVersion?.id) list.push({ action: 'restoreBackup', label: '另存远端前版…', title: '从私有备份中恢复前版到独立本地文件，不改动远端或受管副本' });
  if (session.canFallback === true && session.local?.sha256) list.push({ action: 'fallback', label: '非原子回传…', className: 'danger', title: '先备份远端，再对本次保存降级回传，可能短暂中断访问' });
  const cleanupOnly = session.recoveryPending === true && (state === 'uploaded' || state === 'ended');
  if (state === 'error' || state === 'offline' || cleanupOnly) {
    const blockedReason = editorRetryBlockedReason(session, state, cleanupOnly);
    list.push({
      action: 'retry', label: cleanupOnly ? '重试清理' : '重试回传', className: cleanupOnly ? 'ghost' : 'primary', disabled: Boolean(blockedReason),
      title: blockedReason || (cleanupOnly
        ? (state === 'ended' ? '仅重新检查并清理远端临时备份或恢复事务；编辑保持已结束，不会重启监视或再次回传本地内容' : '仅重新检查并清理已回传内容留下的临时备份或恢复事务；不会再次回传本地内容')
        : '重新读取远端基线后重试回传（远端已变化会转为冲突）'),
    });
  }
  if (state === 'ended') {
    if (!session.managed && session.cleanup?.removed === false && !session.cleanup.preserved) list.push({ action: 'cleanup', label: '再次清理', title: '重新尝试删除本次本地临时副本目录' });
  } else {
    const waiting = Boolean(session.pendingSave && (!session.syncState || state === 'uploading'));
    list.push({ action: 'end', label: session.managed ? '结束监视' : '结束编辑', disabled: waiting, title: waiting ? '请等待当前上传完成' : '结束本标签的编辑，不关闭外部编辑器。最后一个标签结束后将停止监看和自动重试。' + (session.managed ? '保留受管副本。' : '') });
  }
  if (session.managed && session.canClear === true && session.local?.sha256) list.push({ action: 'clear', label: '清除本地副本…', className: 'danger', title: '仅删除宿主上的受管副本及可清理备份，不删除远端文件' });
  return list;
}

/** An open failure may happen after the server already created a temporary copy; never promise it did not. */
export function externalEditorOpenFailure(errorText) {
  return '打开失败：' + (errorText ? String(errorText) : '未知错误');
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
const fileCollators = new Map();
function fileCollator(locale) {
  const key = normalizeFileLocale(locale);
  if (!fileCollators.has(key)) fileCollators.set(key, new Intl.Collator(key === 'en' ? 'en' : 'zh-CN', { sensitivity: 'base', usage: 'sort' }));
  return fileCollators.get(key);
}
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
function fileControllerKey(sessionId, scopeKey) { return String(sessionId) + ':' + String(scopeKey || 'primary'); }
export function getFileBrowserController(api, sessionId, scopeKey) {
  if (!sessionId || typeof api !== 'function') return null;
  const key = fileControllerKey(sessionId, scopeKey);
  let entry = CONTROLLERS.get(key); if (!entry || entry.api !== api || entry.sessionId !== sessionId) { try { entry?.controller.dispose(); } catch {} entry = { api, sessionId, scopeKey: String(scopeKey || 'primary'), controller: createFileBrowserController({ api, sessionId, controllerKey: key }) }; CONTROLLERS.set(key, entry); }
  return entry.controller;
}
export function invalidateFileBrowser(sessionId, reason = 'SSH 连接已断开') {
  for (const [key, entry] of [...CONTROLLERS.entries()]) {
    if (!sessionId || entry.sessionId === sessionId || key === sessionId || (typeof key === 'string' && key.startsWith(sessionId + ':'))) { try { entry.controller.invalidate(reason); } catch {} CONTROLLERS.delete(key); }
  }
}

export function createFileBrowserController({ api, sessionId, locale, getLocale, debounceMs = 250, timers, controllerKey } = {}) {
  const timerApi = timers || { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) };
  let state = { visit: 0, status: 'idle', path: '', inputPath: '', data: null, error: null, selectedNames: [], activeName: null, treeItems: [], treeLoading: [], disconnected: false, sort: { key: 'name', dir: 'asc' }, locale: normalizeFileLocale(typeof getLocale === 'function' ? getLocale() : (locale ?? documentFileLocale())), searchOpen: false, searchText: '', filter: '', visibleEntries: [] };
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
  const publish = patch => {
    if (disposed) return;
    const previous = state;
    state = { ...state, ...patch };
    state.treeItems = buildTreeItems(); state.treeLoading = Array.from(loading);
    // Selection and draft input do not change the ordered rows. A new listing always does.
    if (state.data !== previous.data || state.sort !== previous.sort || state.locale !== previous.locale || state.filter !== previous.filter) {
      state.visibleEntries = visibleEntriesOf(state);
    }
    for (const listener of listeners) { try { listener(state); } catch {} }
  };
  const applyListing = (canonical, entries, keepExpansion = false) => {
    if (!keepExpansion) { addAncestorChain(canonical); expandAncestors(canonical); }
    loaded.add(canonical);
    const childLinks = new Set();
    for (const entry of entries || []) if (entry?.type === 'directory') {
      const child = joinRemotePath(canonical, entry.name);
      childLinks.add(child);
      if (!keepExpansion) { addAncestorChain(child); expanded.add(canonical); }
    }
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
    const background = options.background === true;
    if (!background) publish({ ...patch, visit: state.visit + 1 });
    try {
      const res = await api('/files/list?sessionId=' + encodeURIComponent(sessionId) + '&path=' + encodeURIComponent(requestPath));
      if (token !== generation || !active || disposed) return false; const canonical = res && res.path || resolved || '/'; const entries = Array.isArray(res && res.entries) ? res.entries : [];
      if (background && canonical !== state.path) return false;
      applyListing(canonical, entries, background);
      let selectedNames = []; let activeName = null;
      if (revealName !== null || preserveSelection) {
        const visibleNames = new Set(filterRemoteEntries(entries, state.filter).map(entry => entry.name));
        if (revealName !== null) { if (visibleNames.has(revealName)) { selectedNames = [revealName]; activeName = revealName; } }
        else { selectedNames = state.selectedNames.filter(name => visibleNames.has(name)); activeName = state.activeName && visibleNames.has(state.activeName) ? state.activeName : (selectedNames[0] || null); }
      }
      publish({ status: 'ready', path: canonical, inputPath: background ? state.inputPath : canonical, data: { ...(res || {}), path: canonical, entries }, error: null, selectedNames, activeName }); return true;
    } catch (error) {
      if (background || token !== generation || !active || disposed) return false; publish({ status: 'error', path: resolved, inputPath: requestPath || raw, data: null, error: { code: error && error.code || 'REQUEST_FAILED', message: (error && error.message) || String(error) }, selectedNames: [], activeName: null }); return false;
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
  // The editor can outlive the files pane. Consume each confirmed change once per
  // controller, not once per poll or mount. Re-list rather than replaying an old
  // receipt over a more recent change from another client.
  const editorReceipts = new Map();
  async function afterEditorSync(sessions) {
    if (!active || disposed || state.status !== 'ready') return;
    const ids = new Set(sessions.map(session => session?.id));
    for (const id of editorReceipts.keys()) if (!ids.has(id)) editorReceipts.delete(id);
    let changed = false;
    for (const session of sessions) {
      const path = session?.resolvedLinkTarget || session?.remotePath;
      if (!path || !session.id || remoteParent(path) !== state.path) continue;
      const upload = session.lastUpload?.verified === true ? session.lastUpload : null;
      if (!upload && !session.reloadedAt) continue;
      const receipt = JSON.stringify([upload?.at, upload?.sha256, session.reloadedAt]);
      if (editorReceipts.get(session.id) === receipt) continue;
      editorReceipts.set(session.id, receipt);
      const name = path.slice(path.lastIndexOf('/') + 1);
      const entry = state.data.entries.find(item => item.name === name);
      const baseline = session.baseline;
      if (!matchesBaseline(entry, baseline)) changed = true;
    }
    if (!changed) return;
    // Retry a transient list failure once, never a superseded request or the upload itself.
    for (let attempt = 0; attempt < 2; attempt++) {
      const refreshListing = navigate(state.path, { preserveSearch: true, preserveSelection: true, background: true });
      const token = generation;
      if (await refreshListing) return true;
      if (token !== generation) return;
    }
    return false;
  }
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
    const current = state.path || '/';
    // Trust the current listing over cached ancestors. Tree-only parents may not have been listed yet.
    const isDirectory = listedLinks.get(parent)?.has(oldPath) || (parent !== current && ancestorLinks.get(parent)?.has(oldPath));
    if (oldPath !== newPath && isDirectory) rewriteTreePaths(oldPath, newPath);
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
    // A double click fires two click events before dblclick. Do not redraw the same selection twice.
    if (currentActive === entry.name && names.length === 1 && names[0] === entry.name) return;
    publish({ selectedNames: [entry.name], activeName: entry.name });
  }
  function keyboardMove(index, key, count) {
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return null; if (!count) return null;
    if (key === 'Home') return 0; if (key === 'End') return count - 1; return Math.max(0, Math.min(count - 1, index + (key === 'ArrowDown' ? 1 : -1)));
  }
  function invalidate(reason) { if (!active && state.disconnected) return; active = false; cancelFilterTimer(); generation += 1; treeGeneration += 1; loading.clear(); publish({ status: 'error', data: null, selectedNames: [], activeName: null, inputPath: '', error: { code: 'NOT_CONNECTED', message: reason || 'SSH 连接已断开' }, disconnected: true, searchOpen: false, searchText: '', filter: '' }); }
  function ensureLoaded() { if (active && state.status === 'idle') { const p = navigate(''); return p; } return Promise.resolve(); }
  function dispose() { cancelFilterTimer(); disposed = true; active = false; generation += 1; treeGeneration += 1; listeners.clear(); CONTROLLERS.delete(controllerKey || sessionId); }
    const controller = {
    getSnapshot: () => state, subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    ensureLoaded, navigate, refresh, afterEditorSync, up, toggleTree, toggleSort, setLocale, openSearch, closeSearch, submitSearch, setSearchText, blurSearch, applyMutationResult, afterCreate, afterUpload, afterRename, afterDelete, clickEntry, keyboardMove, selectNames, setInput(value) { if (active) publish({ inputPath: String(value ?? '') }); }, invalidate, dispose,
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
  return h('div', { ref, className: 'xd-context-menu', role: 'menu', 'aria-label': menu.kind === 'tree' ? '目录树操作' : menu.kind === 'upload' ? '上传操作' : '当前目录操作', 'data-context-kind': menu.kind, style: { left: left + 'px', top: top + 'px' }, onContextMenu: event => event.preventDefault(), onKeyDown: move },
    menu.items.map(item => {
      const disabled = Boolean(item.disabled); const reason = item.reason || (disabled ? '当前暂不可用' : ''); const unavailable = disabled ? item.label + '（不可用：' + reason + '）' : '';
      return h('button', { key: item.id, type: 'button', role: 'menuitem', className: 'xd-context-item' + (item.danger ? ' danger' : ''), 'data-menu-item': item.id, 'aria-disabled': disabled ? 'true' : undefined, tabIndex: -1, title: disabled ? unavailable : (item.title || undefined), 'aria-label': disabled ? unavailable : undefined, onClick: event => { if (item.disabled) { event.preventDefault(); event.stopPropagation(); event.currentTarget.focus?.(); return; } onAction(item.id); } }, item.label);
    }));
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

function EditorSyncDetails({ h, session }) {
  const { hostId, generation, baseline, local, previousVersion, lastUpload } = session;
  if (!session.managed || session.cleanup?.removed || session.cleanup?.residual) return null;
  function version(label, data, missing = false) {
    return h('div', { className: 'xd-editor-version' }, h('strong', null, label),
      missing ? ' · 缺失' : Number.isFinite(data?.size) ? ' · ' + data.size + ' 字节' : null,
      Number.isFinite(data?.mtime) ? ' · ' + new Date(data.mtime * 1000).toLocaleString() : null,
      !missing && data?.sha256 ? h('code', null, 'SHA-256 ' + data.sha256) : null);
  }
  return h('details', { className: 'xd-editor-details' },
    h('summary', null, '同步详情 · 第 ' + generation + ' 代' + (session.dirty ? ' · 有未同步修改' : '')),
    h('div', { className: 'xd-editor-path' }, '连接 ID：', hostId, ' · 远端路径：', session.remotePath),
    version('本地落盘副本', local, session.localMissing),
    version('远端同步基线', baseline),
    previousVersion ? version('远端前版备份 · 第 ' + previousVersion.generation + ' 代', previousVersion) : null,
    lastUpload?.nonAtomic ? h('div', { className: 'xd-editor-blocked' }, '最近一次回传采用非原子替换。') : null,
    h('div', null, '跨文件替换不能保证保留硬链接关系、ACL、SELinux 标签或扩展属性。'));
}

/** Keep confirmation bound to the session snapshot shown when the button was pressed, not a later poll. */
export function externalEditorConfirmation(session, action, discard = false) {
  if (!session?.id || !externalEditorSessionActions(session).some(item => item.action === action && !item.disabled)) return null;
  const body = { id: session.id, action };
  if (action === 'restoreBackup') return {
    title: '将远端前版另存到本地？', label: '确认另存前版',
    description: '将从宿主私有备份中取出第 ' + session.previousVersion.generation + ' 代的远端前版，另存为独立文件。不会改动受管副本或远端文件。',
    version: session.previousVersion, body: { ...body, backupId: session.previousVersion.id },
  };
  const confirmed = { ...body, confirm: true, expectedSha: session.local?.sha256 };
  if (action === 'fallback') return {
    title: '确认非原子回传？', label: '接受风险并回传', danger: true,
    description: '仅本次降级：先备份当前远端文件，再用本地已保存版本替换。非原子操作可能使原路径短暂不可用，中断后可能需要手动恢复。无法保证保留硬链接关系、ACL、SELinux 标签或扩展属性。',
    version: session.local, body: confirmed,
  };
  if (action === 'clear' && session.dirty && discard) return {
    title: '放弃未同步的修改？', label: '丢弃修改并清除', danger: true,
    description: '本地已保存的修改尚未同步。继续将永久丢弃这些修改，不会上传，也不会改动远端文件。如需保留，请取消并先另存。',
    version: session.local, body: { ...confirmed, discard: true },
  };
  if (action === 'clear') return {
    title: '清除本地副本？', label: session.dirty ? '继续确认丢弃…' : '确认清除', danger: true,
    description: '将删除宿主上的受管本地副本及可清理备份，不会改动远端文件。请先关闭编辑器中的该文件。' + (session.dirty ? '还有未同步的修改，下一步需单独确认丢弃。' : ''),
    version: session.local, body: session.dirty ? null : confirmed,
  };
  return null;
}

/** Compare only the reviewed versions; list polling carries no text or decision token. */
function EditorComparison({ h, session }) {
  const { conflict, baseline } = session;
  const { diff, localSha, localSize, remoteSha256, remoteSize, remoteMissing } = conflict;
  const version = (label, sha, size, missing) => {
    const change = missing ? '缺失' : !sha || !baseline?.sha256 ? '' : sha === baseline.sha256 ? '内容与基线相同' : '内容已变化';
    return h('div', { className: 'xd-editor-version' },
      h('strong', null, label, change && ' · ' + change),
      !missing && Number.isFinite(size) ? ' · ' + size + ' 字节' : null,
      !missing && sha ? h('code', null, 'SHA-256 ' + sha) : null);
  };
  return h('div', { className: 'xd-editor-comparison' },
    h('p', { id: 'xd-editor-confirm-desc', className: 'xd-dialog-desc' }, externalEditorMessage(session)),
    baseline?.sha256 ? h('div', { className: 'xd-editor-version' }, '上次同步基线',
      Number.isFinite(baseline.size) ? ' · ' + baseline.size + ' 字节' : null,
      Number.isFinite(baseline.mtime) ? ' · ' + new Date(baseline.mtime * 1000).toLocaleString() : null,
      h('code', null, 'SHA-256 ' + baseline.sha256)) : null,
    version('本地已保存', localSha, localSize, session.localMissing),
    version('远端当前', remoteSha256, remoteSize, remoteMissing),
    diff?.summary ? h('p', { className: 'xd-dialog-desc' }, diff.summary) : null,
    diff?.lines?.length ? h('div', { className: 'xd-editor-diff', role: 'region', 'aria-label': '文本行差异', tabIndex: 0 },
      diff.lines.map((line, index) => h('div', { key: index, 'data-side': line.side },
        h('span', null, line.side === 'local' ? '本地 ' : '远端 ', line.number), h('code', null, line.text)))) : null,
    diff?.truncated ? h('p', { className: 'xd-dialog-hint' }, '仅显示部分差异，请核对完整文件后再选择。') : null,
    h('p', { className: 'xd-dialog-hint' }, '另存副本只在宿主电脑上保存独立的冲突文件，不上传、不更新基线。会话仍暂停回传，可再次查看差异。'));
}

function EditorConfirmDialog({ h, R, request, onCancel, onConfirm }) {
  const [action, setAction] = R.useState(request.action || 'review');
  const ref = R.useRef(null); const cancelRef = R.useRef(null);
  const cancelFn = R.useRef(onCancel); cancelFn.current = onCancel;
  R.useEffect(() => {
    const previous = request.trigger;
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelFn.current(); return; }
      if (event.key !== 'Tab' || !ref.current) return;
      const controls = ref.current.querySelectorAll('button:not(:disabled),[tabindex="0"]');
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
  const recreate = session.conflict?.remoteMissing;
  const choice = request.action && externalEditorConfirmation(session, request.action, action === 'discard');
  const danger = overwrite || choice?.danger;
  const title = choice?.title || (review ? '查看差异 / 处理冲突' : overwrite ? (recreate ? '确认重新创建远端文件？' : '确认覆盖远端文件？') : '确认重新载入远端内容？');
  const label = choice?.label || (overwrite ? (recreate ? '确认重新创建' : '确认覆盖远端') : '确认重新载入');
  const description = choice?.description || (overwrite
    ? (recreate ? '远端文件已删除。将用已核对的本地副本在原路径重新创建远端文件。' : '将先备份当前远端文件，再用已核对的本地副本覆盖远端。') + '写入前会再次检查；受服务器能力限制，改名时仍可能短暂中断访问或与其他写入冲突。'
    : '将先备份本地已保存的修改，再用远端内容重写受管副本并更新基线。无法读取编辑器中尚未保存的修改，请先自行保留；完成后请在外部编辑器中重新加载文件。');
  function accept(event) {
    if (action === 'discard' && event.detail > 1) return; // A double-click on Continue is not consent to discard.
    if (choice && !choice.body) setAction('discard');
    else onConfirm(request.action || action, action === 'discard');
  }
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay xd-editor-confirm-overlay', 'data-editor-confirm': action, onMouseDown: event => { if (event.target === event.currentTarget) onCancel(); } },
    h('div', { ref, className: 'sd-dialog xd-file-dialog ' + (review ? 'xd-editor-review-dialog' : 'small xd-editor-confirm-dialog'), role: review ? 'dialog' : 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-editor-confirm-title', 'aria-describedby': 'xd-editor-confirm-path xd-editor-confirm-desc', onKeyDown: event => event.stopPropagation() },
      h('header', { className: 'sd-dialog-head' }, h('span', { id: 'xd-editor-confirm-title' }, title), h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': '取消并关闭对话框', onClick: onCancel }, '✕')),
      h('div', { key: action, className: 'sd-dialog-body xd-file-dialog-body' },
        h('code', { id: 'xd-editor-confirm-path', className: 'xd-editor-path' }, session.hostId ? '连接 ' + session.hostId + ' · ' : '', session.remotePath, session.resolvedLinkTarget ? ' → ' + session.resolvedLinkTarget : ''),
        review ? h(EditorComparison, { h, session }) : h('p', { id: 'xd-editor-confirm-desc', className: danger ? 'xd-dialog-danger' : 'xd-dialog-desc' }, description),
        choice ? h('code', { className: 'xd-editor-path' }, 'SHA-256 ', choice.version.sha256) : null,
        h('p', { className: 'xd-dialog-hint' }, choice ? '取消或按 Esc 不执行此操作。' : '取消或按 Esc 不会写入任何文件，会话保持冲突状态。')),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' },
        h('button', { ref: cancelRef, type: 'button', className: 'sd-btn ghost xd-editor-confirm-cancel', onClick: onCancel }, '取消'),
        review ? externalEditorConflictActions(session).map(item => h('button', {
          key: item.action, type: 'button', className: 'sd-btn ' + (item.className || 'ghost'), 'data-editor-action': item.action, disabled: item.disabled,
          onClick: () => item.action === 'saveAs' ? onConfirm(item.action) : setAction(item.action),
        }, item.label)) : h('button', { type: 'button', className: 'sd-btn ' + (danger ? 'danger' : 'primary') + ' xd-editor-confirm-ok', onClick: accept }, label))));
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
      const opened = res && res.reused ? '已复用现有外部编辑会话' : '已用外部编辑器打开本地副本';
      say(opened + '：' + remotePath + '。编辑器在宿主电脑上运行。启动成功只表示已交付副本并开始监看，不保证保存一定回传成功。记录和结束编辑请到「传输」。', '');
    } catch (error) { say(externalEditorOpenFailure(errorText(error)), 'error'); }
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
      if (updated?.id !== session.id) throw new Error('没有收到当前会话的操作结果，请核对会话状态。');
      if (action === 'review') {
        if (externalEditorConflictActions(updated).length) setConfirm({ key: ++seq.current, session: updated, trigger });
        else say('当前冲突无法比较，请核对会话状态。' + externalEditorMessage(updated), 'error');
        return;
      }
      merge(updated);
      const kind = externalEditorActionKind(action, updated, session);
      const stale = body.conflictToken && kind === 'error' && updated.state === 'conflict';
      say(externalEditorActionNotice(action, updated, session) + (stale ? '请重新查看差异后再选择。' : ''), kind);
    } catch (error) {
      if (!mounted.current) return;
      const updated = error?.details?.session;
      if (updated?.id === session.id) merge(updated);
      const stale = body.conflictToken && (error?.status === 409 || updated?.state === 'conflict');
      say('外部编辑操作未完成：' + errorText(error) + (stale ? '请重新查看差异后再选择。' : ''), 'error');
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
  function cancelConfirm() { setConfirm(null); say(confirm?.action ? '已取消，未执行此操作。' : '已取消：未覆盖远端，也未改写本地副本；会话保持冲突状态。', ''); }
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
      '远端残留：', paths.join('、'), '。请先核对恢复状态，不要直接删除。') : null;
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
    return cards.length === 0 ? null : h('div', { className: 'xd-editor-panel', role: 'region', 'aria-label': '外部编辑器会话' + (sessionName ? '：' + sessionName : ''), 'data-editor-count': cards.length },
      h('details', { className: 'xd-editor-scope-note', 'data-editor-scope-note': '' },
        h('summary', null, '宿主机（不是浏览器所在设备）· 离线、冲突或失败时保留本地副本。'),
        '启动不代表回传成功。仅保护已落盘的内容，未保存的修改由编辑器恢复。'),
      cards.map(session => h('div', { key: session.id, role: 'group', 'aria-label': (session.hostId ? '连接 ' + session.hostId + ' · ' : '') + session.remotePath, className: 'xd-editor-session xd-editor-' + editorSyncState(session), 'data-editor-session': session.id, 'data-editor-state': session.state, 'data-editor-sync-state': editorSyncState(session), 'data-editor-dirty': session.dirty, 'data-cleanup-pending': editorCleanupPending(session) || undefined, 'data-local-missing': session.localMissing || undefined, 'data-editor-path': session.remotePath },
        h('div', { className: 'xd-editor-head' }, sessionName ? h('span', { className: 'xd-editor-session-name', 'data-editor-session-name': '' }, sessionName) : null, h('strong', { className: 'xd-editor-name', title: session.filename || session.remotePath }, session.filename || session.remotePath), h('span', { className: 'xd-editor-state', role: 'status', tabIndex: -1, 'aria-atomic': true }, editorStatusIcon(h, session), externalEditorStateLabel(session)), h('code', { className: 'xd-editor-path', title: session.remotePath }, session.remotePath)),
        h('div', { className: 'xd-editor-message', role: 'status' }, externalEditorMessage(session)),
        history && session.lastUpload?.verified && session.lastUpload.at && editorSyncState(session) !== 'uploaded'
          ? h('div', { className: 'xd-editor-path' }, '最近同步：', new Date(session.lastUpload.at).toLocaleString()) : null,
        residualNotice(session),
        session.resolvedLinkTarget ? h('div', { className: 'xd-editor-path' }, '编辑链接目标：', session.resolvedLinkTarget) : null,
        h(EditorSyncDetails, { h, session }),
        session.backup?.id ? h('div', { className: 'xd-editor-backup' }, session.backup.kind === 'saveAs' ? '另存的冲突副本' : session.backup.kind === 'remote' ? '覆盖前的远端备份' : '重载前的本地备份', '：', session.backup.name, ' · ', session.backup.size, ' 字节') : null,
        session.retryBlockedReason ? h('div', { className: 'xd-editor-blocked', role: 'status', 'data-editor-blocked': 'retry' }, session.retryBlockedReason) : null,
        h('div', { className: 'xd-editor-actions' }, buttons(session)))));
  };
  return { sessions, initial, byPath, busy, confirm, open, run, request, merge, buttons, panelView, cancelConfirm, acceptConfirm };
}

/** The transfer queue is global; editor actions and receipts are scoped to this connection. */
export function EditorSessionsPane({ h, R, api, sessionId, notify, history = false, sessionName = '' }) {
  const editor = useExternalEditorSessions({ R, h, api, sessionId, notify });
  const panel = editor.panelView(history, sessionName);
  const dialog = editor.confirm ? h(EditorConfirmDialog, { key: editor.confirm.key, h, R, request: editor.confirm, onCancel: editor.cancelConfirm, onConfirm: editor.acceptConfirm }) : null;
  if (!history) return h(R.Fragment, null, panel, dialog);
  return panel || dialog ? h('section', { className: 'xd-files xd-editor-history', 'aria-label': '当前连接的外部编辑记录' },
    h('strong', null, '外部编辑 · 当前连接' + (sessionName ? ' · ' + sessionName : '')), panel, dialog) : null;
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
          entries.map(entry => entry.kind === 'directory' ? h('button', { key: entry.name, type: 'button', className: 'xd-directory-entry', 'data-file-icon': 'folder', role: 'option', 'aria-selected': 'false', title: join(directory, entry.name), disabled: loading, onClick: () => { dirtyRef.current = false; void load(join(directory, entry.name)); } }, entry.name, ' /') : (entry.kind === 'file' ? h('div', { key: entry.name, className: 'xd-directory-file', 'data-file-icon': fileIconKind(entry.name, entry.kind), role: 'option', 'aria-disabled': 'true' }, entry.name) : null))),
        h('p', { className: 'xd-dialog-hint' }, '目标目录必须为绝对路径。确认后才会加入下载队列；已经存在同名项目时先展示冲突决策，取消不会创建下载文件或文件夹。')),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, h('button', { type: 'button', className: 'sd-btn ghost xd-directory-cancel', onClick: drop }, '取消'), h('button', { type: 'button', className: 'sd-btn primary xd-directory-confirm', disabled: !canChoose, onClick: choose }, '选择此目录'))));
}

export function FilesTool({ h, R, api, sessionId, settings, notify, sessionName = '', paneKey = 'primary', paneCwd = '' }) {
  const controller = getFileBrowserController(api, sessionId, paneKey);
  const paneCwdRef = R.useRef(paneCwd || '');
  paneCwdRef.current = paneCwd || '';
  const [snapshot, setSnapshot] = R.useState(() => controller ? controller.getSnapshot() : { status: 'error', error: { code: 'NOT_CONNECTED', message: '缺少 SSH 会话' }, data: null, selectedNames: [], activeName: null, treeItems: [], inputPath: '', path: '', sort: { key: 'name', dir: 'asc' }, locale: 'zh', searchOpen: false, searchText: '', filter: '', visibleEntries: [] });
  const fileRef = R.useRef(null); const folderRef = R.useRef(null); const uploadButtonRef = R.useRef(null); const uploadRunRef = R.useRef(false); const uploadOpRef = R.useRef(null); const mountedRef = R.useRef(true); const pasteHandlerRef = R.useRef(null);
  const [busy, setBusy] = R.useState(''); const [conflictRequest, setConflictRequest] = R.useState(null); const [uploadNotice, setUploadNotice] = R.useState(null); const [uploadProgress, setUploadProgress] = R.useState(null);
  const [uploadActivity, setUploadActivity] = R.useState(null); const [dragTarget, setDragTarget] = R.useState(null); const [cancelBusy, setCancelBusy] = R.useState(false); const [uploadCancelError, setUploadCancelError] = R.useState('');
  const [menu, setMenu] = R.useState(null); const [entryDialog, setEntryDialog] = R.useState(null); const [deleteJob, setDeleteJob] = R.useState(null); const [deleteNotice, setDeleteNotice] = R.useState(null);
  const [downloadPicker, setDownloadPicker] = R.useState(null); const [downloadConflicts, setDownloadConflicts] = R.useState(null); const [downloadBusy, setDownloadBusy] = R.useState(false);
  const downloadButtonRef = R.useRef(null); const downloadToButtonRef = R.useRef(null); const downloadLockRef = R.useRef(false);
  // Stage 04.7: external editor sessions are owned by the host service, so a remount or a
  // tool-page switch only re-reads them; it never ends a session or the external editor.
  const refreshRef = R.useRef(null);
  const editor = useExternalEditorSessions({ R, h, api, sessionId, notify, fallbackFocus: refreshRef, fileVisit: snapshot.visit });
  const highlights = editorTimeHighlights(editor.sessions, editor.initial, snapshot.path);
  R.useEffect(() => {
    if (!editor.initial || snapshot.status !== 'ready') return;
    controller?.afterEditorSync(editor.sessions).then(ok => {
      if (ok === false && mountedRef.current) notify?.('外部编辑已同步，但文件列表更新失败。请点击「刷新」核对修改时间。', 'error');
    });
  }, [controller, editor.initial, editor.sessions, snapshot.status, notify]);
  R.useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  R.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onPaste = event => { if (pasteHandlerRef.current) pasteHandlerRef.current(event); };
    document.addEventListener('paste', onPaste); return () => document.removeEventListener('paste', onPaste);
  }, []);
  const menuSeqRef = R.useRef(0); const dialogSeqRef = R.useRef(0); const deleteSeqRef = R.useRef(0);
  const wrapRef = R.useRef(null); const savedScrollRef = R.useRef({ path: null, top: 0 });
  // Paint a screenful first. Keep the full sorted model for search, selection and keyboard navigation.
  const [paintedVisit, setPaintedVisit] = R.useState(null);
  const pendingFocus = R.useRef(null);
  const firstRows = 64;
  const deferRows = snapshot.status === 'ready' && snapshot.visibleEntries.length > firstRows &&
    paintedVisit !== snapshot.visit && !snapshot.activeName &&
    !(savedScrollRef.current.path === snapshot.path && savedScrollRef.current.top > 0);
  R.useEffect(() => {
    if (!deferRows) return undefined;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setPaintedVisit(snapshot.visit));
    });
    return () => cancelAnimationFrame(frame);
  }, [deferRows, snapshot.visit]);
  R.useLayoutEffect(() => {
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target && target.visit === snapshot.visit && target.name === snapshot.activeName) {
      wrapRef.current?.querySelector('tr[data-file-index="' + target.index + '"]')?.focus();
    }
  }, [snapshot.visit, snapshot.activeName]);
  const searchBoxRef = R.useRef(null); const searchInputRef = R.useRef(null); const searchButtonRef = R.useRef(null); const wasSearchOpenRef = R.useRef(false);
  R.useEffect(() => { if (!controller) return undefined; const unsubscribe = controller.subscribe(setSnapshot); const current = controller.getSnapshot(); if (current.status === 'idle') { const cwd = paneCwdRef.current; if (cwd) void controller.navigate(cwd); else controller.ensureLoaded(); } return unsubscribe; }, [controller]);
  R.useEffect(() => {
    if (!controller || !paneCwd) return;
    const current = controller.getSnapshot();
    if (current.status === 'ready' && current.path && current.path !== paneCwd) {
      const trim = value => String(value || '').replace(/\/+$/, '') || '/';
      if (trim(current.path) !== trim(paneCwd)) void controller.navigate(paneCwd);
    }
  }, [controller, paneCwd]);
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
  const uploadUnavailableReason = () => '当前有目录加载、上传、下载、连接暂不可用或对话框/确认操作正在进行，请稍后重试';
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
  const externalEditorPath = entry => joinRemotePath(currentDir(), entry && entry.name);
  const editorByPath = editor.byPath;
  const openExternalEditor = entry => {
    const reason = externalEditorOpenBlockReason([entry]);
    if (reason) { notify('无法用外部编辑器打开：' + reason + '。未创建临时副本。', 'error'); return; }
    void editor.open({ remotePath: externalEditorPath(entry) });
  };
  const openTableMenu = (event, entry) => {
    event.preventDefault(); event.stopPropagation(); const selectedBefore = controller.getSnapshot().selectedNames || [];
    if (entry && !selectedBefore.includes(entry.name)) controller.clickEntry(entry);
    const selected = controller.selectedEntries(); const uploadBlocked = uploadUnavailable(); const uploadReason = uploadBlocked ? uploadUnavailableReason() : '';
    const link = externalEditorLinkSelection(selected, currentDir());
    const items = [{ id: 'create-directory', label: '新建文件夹' }, { id: 'create-file', label: '新建文件' }, { id: 'paste', label: '粘贴', disabled: uploadBlocked, ...(uploadBlocked ? { reason: uploadReason, title: '粘贴（不可用：' + uploadReason + '）' } : {}) }];
    if (selected.length > 0) {
      const reason = externalEditorOpenBlockReason(selected);
      const editorReason = reason || (editor.busy ? '另有外部编辑操作正在进行，请稍后再试' : '');
      items.push({ id: 'external-edit', label: '用外部编辑器打开', disabled: Boolean(editorReason), title: editorReason || '把该远端文件读入运行 ShellDock 的宿主电脑私有本地副本（不是浏览器设备），用外部编辑器打开并开始监看；启动成功不表示已回传，保存后会尝试自动回传原路径，冲突或失败时本地副本保留', ...(editorReason ? { reason: editorReason } : {}) });
    }
    if (link) items.push({ id: 'external-edit-target', label: '编辑链接目标：' + link.linkTarget, disabled: Boolean(editor.busy), title: '用外部编辑器打开并回传到链接目标「' + link.linkTarget + '」，不替换链接本身' });
    if (selected.length === 1) items.push({ id: 'rename', label: '重命名' });
    if (selected.length > 0) { const valid = selected.every(entry => entry && entry.broken !== true && (!entry.type || entry.type === 'file' || entry.type === 'directory')); const invalidReason = valid ? '' : '仅可下载未失效的普通文件或文件夹，所选项目包含失效链接或其他类型'; const downloadBlocked = valid ? {} : { disabled: true, reason: invalidReason, title: '下载（不可用：' + invalidReason + '）' }; items.push({ id: 'download', label: '下载', ...downloadBlocked }, { id: 'download-to', label: '下载到…', ...downloadBlocked }, { id: 'delete', label: '删除', danger: true }); }
    setMenu({ key: ++menuSeqRef.current, kind: 'table', x: event.clientX, y: event.clientY, items, link, trigger: event.currentTarget });
  };
  const openTreeMenu = (event, item) => {
    event.preventDefault(); event.stopPropagation(); const path = item.path; const uploadBlocked = uploadUnavailable(); const uploadReason = uploadBlocked ? uploadUnavailableReason() : ''; const items = [{ id: 'create-directory', label: '新建文件夹' }, { id: 'create-file', label: '新建文件' }, { id: 'paste', label: '粘贴', disabled: uploadBlocked, ...(uploadBlocked ? { reason: uploadReason, title: '粘贴（不可用：' + uploadReason + '）' } : {}) }];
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
    const uploadBlocked = uploadUnavailable(); const uploadReason = uploadBlocked ? uploadUnavailableReason() : '';
    setMenu({ key: ++menuSeqRef.current, kind: 'table', items: [{ id: 'create-directory', label: '新建文件夹' }, { id: 'create-file', label: '新建文件' }, { id: 'paste', label: '粘贴', disabled: uploadBlocked, ...(uploadBlocked ? { reason: uploadReason, title: '粘贴（不可用：' + uploadReason + '）' } : {}) }], x: event.clientX, y: event.clientY, trigger: event.currentTarget });
  };
  const openUploadMenu = event => {
    event.preventDefault(); event.stopPropagation(); const unavailable = uploadUnavailable(); const reason = unavailable ? uploadUnavailableReason() : '';
    const item = (id, label) => ({ id, label, disabled: unavailable, ...(unavailable ? { reason, title: label + '（不可用：' + reason + '）' } : {}) });
    setMenu({ key: ++menuSeqRef.current, kind: 'upload', items: [item('upload-files', '上传文件…'), item('upload-folder', '上传文件夹…'), item('paste', '粘贴')], x: event.clientX, y: event.clientY, trigger: event.currentTarget });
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
    if (id === 'external-edit-target') {
      const link = externalEditorLinkSelection(controller.selectedEntries(), dir);
      if (!link || link.remotePath !== activeMenu.link?.remotePath || link.linkTarget !== activeMenu.link.linkTarget) {
        notify('链接或选中项目已变化，请重新核对目标。', 'error'); return;
      }
      void editor.open(link); return;
    }
    if (id === 'external-edit') {
      const selected = controller.selectedEntries(); const reason = externalEditorOpenBlockReason(selected);
      if (reason) { notify('无法用外部编辑器打开：' + reason + '。未创建临时副本。', 'error'); return; }
      void openExternalEditor(selected[0]); return;
    }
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
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      event.preventDefault(); event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect();
      openTableMenu({ preventDefault() {}, stopPropagation() {}, clientX: rect.left + 8, clientY: rect.bottom, currentTarget: event.currentTarget }, entry); return;
    }
    const next = controller.keyboardMove(index, event.key, visibleEntries.length);
    if (next !== null) {
      event.preventDefault();
      const nextEntry = visibleEntries[next];
      const row = event.currentTarget.parentElement?.querySelector('tr[data-file-index="' + next + '"]');
      if (!row) pendingFocus.current = { visit: snapshot.visit, index: next, name: nextEntry.name };
      controller.selectNames([nextEntry.name], nextEntry.name);
      row?.focus(); return;
    }
    if (event.key === ' ' || event.key === 'Spacebar') { event.preventDefault(); controller.clickEntry(entry, { toggle: true }); return; }
    if (event.key === 'Enter') { event.preventDefault(); if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); else controller.clickEntry(entry); }
  };
  const renderedEntries = deferRows ? visibleEntries.slice(0, firstRows) : visibleEntries;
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
      h('div', { className: 'xd-files-navigation', role: 'group', 'aria-label': '目录导航与搜索' },
        h('button', { type: 'button', className: 'sd-btn ghost xd-files-up', onClick: () => controller.up(), disabled: !snapshot.path || loading, title: '返回上级目录' }, '上一级'),
        h('button', { type: 'button', className: 'sd-btn ghost xd-files-refresh', ref: refreshRef, onClick: () => controller.refresh(), disabled: loading }, loading ? '载入中…' : '刷新'),
        h(AddressBar, { h, R, controller, snapshot, settings }),
        snapshot.searchOpen ? h('div', { ref: searchBoxRef, className: 'xd-file-search', role: 'search', 'aria-label': '筛选当前目录文件名' },
          h('input', { ref: searchInputRef, type: 'text', className: 'sd-input xd-file-search-input', 'aria-label': '筛选当前目录文件名', placeholder: '筛选当前目录文件名…', value: snapshot.searchText || '', spellCheck: false, autoComplete: 'off', onChange: event => controller.setSearchText(event.target.value), onKeyDown: onSearchKeyDown, onBlur: event => { const box = event.currentTarget.closest('.xd-file-search'); if (box && !box.contains(event.relatedTarget)) controller.blurSearch(); } }),
          h('button', { type: 'button', className: 'sd-btn ghost xd-file-search-clear', 'aria-label': '清空筛选并收起搜索', title: '清空筛选并收起搜索（Esc）', onClick: closeSearchAndFocus }, '×'))
        : h('button', { ref: searchButtonRef, type: 'button', className: 'sd-btn ghost xd-files-search-toggle', 'aria-label': '搜索当前目录文件名', title: '筛选当前目录文件名', onClick: () => controller.openSearch() }, '搜索')),
      h('input', { ref: fileRef, type: 'file', multiple: true, className: 'xd-file-input', 'aria-label': '选择要上传的本机文件', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('input', { ref: folderRef, type: 'file', multiple: true, className: 'xd-folder-input', 'aria-label': '选择要上传的本机文件夹', webkitdirectory: '', directory: '', style: { display: 'none' }, onChange: event => uploadFiles(event.target.files) }),
      h('div', { className: 'xd-files-transfers', role: 'group', 'aria-label': '上传与下载' },
        h('button', { ref: uploadButtonRef, type: 'button', className: 'sd-btn xd-files-upload', onClick: chooseUploadFiles, onContextMenu: openUploadMenu, disabled: uploadUnavailable(), 'aria-busy': ['reading', 'checking', 'staging', 'uploading'].includes(busy), title: '先只读检查同名冲突，确认后以原始文件流写入私有暂存，再提交传输队列；右键可选择上传文件或文件夹及粘贴' }, uploadButtonLabel),
        h('button', { type: 'button', className: 'sd-btn xd-files-upload-folder', onClick: chooseUploadFolder, disabled: uploadUnavailable(), title: '选择本机文件夹：递归保留多级目录与空目录，不跟随目录外内容' }, busy === 'uploading' ? '上传队列进行中…' : '上传文件夹…'),
        h('button', { ref: downloadButtonRef, type: 'button', className: 'sd-btn primary xd-files-download', onClick: () => downloadSelected('standard'), disabled: !canDownload || uploadUnavailable(), title: '下载所选的普通文件或文件夹（文件夹含子项与空目录）。有同名冲突时先确认，不修改未确认的本机目标' }, downloadBusy ? '检查下载目标…' : '下载所选'),
        h('button', { ref: downloadToButtonRef, type: 'button', className: 'sd-btn xd-files-download-to', onClick: () => downloadSelected('choose'), disabled: !canDownload || uploadUnavailable(), title: '右键另存：选择本机目标目录后检查冲突并加入下载队列；取消不会创建任何内容' }, '下载到…'))),
    h('div', { className: 'xd-files-main' },
      h(DirectoryTree, { h, controller, snapshot, onTreeContextMenu: openTreeMenu, dragTarget, onTreeDragOver: (event, item) => acceptDrag(event, item.path), onTreeDragLeave: (event, item) => leaveDrag(event, item.path), onTreeDrop: (event, item) => dropUpload(event, item.path) }),
      h('section', { className: 'xd-files-pane' + (dragTarget !== null && dragTarget === currentDir() ? ' xd-drop-target' : ''), 'data-drop-target': dragTarget !== null && dragTarget === currentDir() ? 'true' : undefined, tabIndex: -1, 'aria-label': '当前会话文件', onContextMenu: openCurrentDirMenu, onDragOver: event => acceptDrag(event, currentDir()), onDragLeave: event => leaveDrag(event, currentDir()), onDrop: event => dropUpload(event, null) },
        h('div', { className: 'xd-files-current' }, h('strong', null, '当前目录'), h('code', { 'aria-label': '当前远端目录', title: snapshot.path || undefined }, snapshot.path || '等待远端解析…'), h('span', { className: 'xd-dim', 'aria-live': 'polite' }, countText)),
        editor.panelView(false, sessionName),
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
          h('tbody', null, renderedEntries.map((entry, index) => { const selected = snapshot.selectedNames.includes(entry.name); const broken = entry.broken === true; const path = joinRemotePath(snapshot.data.path, entry.name);
            const session = editorByPath.get(path);
            const editorSession = showEditorInFiles(session) ? session : null;
            const highlighted = !editorSession && matchesBaseline(entry, highlights.get(path));
            return h('tr', { key: entry.name, tabIndex: index === focusIndex ? 0 : -1, 'data-file-name': entry.name, 'data-file-index': index, 'data-file-type': entry.type || 'file', 'data-broken': broken ? 'true' : undefined, 'data-editor-state': editorSession?.state, 'data-editor-sync-state': editorSyncState(editorSession), 'aria-selected': selected, className: (selected ? 'xd-selected' : '') + (broken ? ' xd-broken' : '') + (editorSession ? ' xd-editing' : ''), onClick: event => controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }), onContextMenu: event => openTableMenu(event, entry), onDoubleClick: () => { if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); }, onKeyDown: event => onRowKeyDown(event, entry, index) },
            h('td', null, h('button', { type: 'button', className: 'xd-filename', 'data-file-icon': fileIconKind(entry.name, entry.type, broken), tabIndex: -1, title: entry.name + (broken ? '（失效链接）' : ''), onClick: event => { event.stopPropagation(); controller.clickEntry(entry, { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey }); }, onDoubleClick: event => { event.stopPropagation(); if (entry.type === 'directory') controller.navigate(joinRemotePath(snapshot.data.path, entry.name)); } }, entry.name, entry.linkTarget ? ' → ' + entry.linkTarget : ''),
              editorSession ? h('span', { className: 'xd-editor-mark', 'data-editor-state': editorSession.state, 'data-editor-sync-state': editorSyncState(editorSession),
                'data-local-missing': editorSession.localMissing || undefined, 'data-editor-session': editorSession.id,
                title: '外部编辑状态：' + externalEditorStateLabel(editorSession) + ' · ' + (editorSession.hostId || sessionId) + ' · ' + editorSession.remotePath,
              }, editorStatusIcon(h, editorSession), '外部编辑 · ' + (editorCleanupPending(editorSession) && !editorSession.localMissing ? '待清理' : externalEditorStateLabel(editorSession)),
              editorSession.hostId ? h('span', { className: 'sd-sr-only' }, '，连接 ' + editorSession.hostId + '，远端路径 ' + editorSession.remotePath) : null) : null),
            h('td', { className: 'xd-file-size' }, entry.type === 'directory' || broken ? '—' : fmtBytes(entry.size)), h('td', { className: 'xd-file-type' }, fileTypeLabel(entry, snapshot.locale)), h('td', { className: 'xd-file-mtime' + (highlighted ? ' xd-mtime-updated' : ''), 'aria-label': highlighted ? formatFileMtime(entry.mtime) + '，本次外部编辑已同步' : undefined, title: entry.mtime ? String(entry.mtime) : undefined }, formatFileMtime(entry.mtime)), h('td', { className: 'xd-file-perms' }, entry.permissions || '—')); })))) : null,
        h('details', { className: 'xd-hint xd-files-help' },
          h('summary', null, '文件操作与快捷键'),
          h('div', null, '双击或按 Enter 进入目录。点列头排序，搜索只筛选当前目录。'),
          h('div', null, 'Ctrl/⌘ 多选，Shift 连选。右键文件或目录树可新建、重命名、删除。'),
          h('div', null, 'F2 重命名，Delete（macOS ⌘⌫）删除。根目录不可改名或删除。'),
          h('div', null, '外部编辑同步后，修改时间会变色，刷新或离开目录后恢复。到「传输」查看记录、结束编辑或管理副本。')))),
    menu ? h(FileContextMenu, { h, R, menu, onClose: closeMenu, onAction: handleMenuAction }) : null,
    entryDialog ? h(EntryDialog, { key: entryDialog.key, h, R, dialog: entryDialog, entries, currentPath: (snapshot.data && snapshot.data.path) || snapshot.path || '/', api, sessionId, controller, onClose: () => setEntryDialog(null), onDone: onEntryDone }) : null,
    deleteJob ? h(DeleteDialog, { key: deleteJob.key, h, R, job: deleteJob, api, sessionId, controller, onClose: onDeleteClose, onFinished: onDeleteFinished }) : null,
    downloadPicker ? h(LocalDirectoryPicker, { h, R, api, initialPath: downloadPicker.initialPath, onCancel: cancelDownloadDestination, onSelect: chooseDownloadDestination }) : null,
    downloadConflicts ? h(ConflictDialog, { h, R, conflicts: downloadConflicts.conflicts, direction: 'download', destinationDir: downloadConflicts.destinationDir, remoteDir: '', retry: false, onChoose: chooseDownloadConflict, onCancel: cancelDownloadConflict }) : null,
    conflictRequest ? h(ConflictDialog, { h, R, conflicts: conflictRequest.conflicts, direction: 'upload', remoteDir: conflictRequest.dir, retry: false, onChoose: policy => runStagedUpload(conflictRequest, policy), onCancel: cancelUploadDecision }) : null,
    editor.confirm
      ? h(EditorConfirmDialog, { key: editor.confirm.key, h, R, request: editor.confirm, onCancel: editor.cancelConfirm, onConfirm: editor.acceptConfirm })
      : null);
}
