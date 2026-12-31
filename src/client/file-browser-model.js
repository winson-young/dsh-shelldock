/** SFTP file browser helpers and UI for Stage 04.1 (FILE-01) and Stage 04.2 (FILE-02). Paths, sorting, filtering and browsing state are session-scoped; the address bar preference is global. */

import { getLanguage, hostMessage, t } from './i18n.js';
import { FILE_TYPE_LABELS } from './transfer-dialog.js';
import { directorySession, LISTING_TTL } from './directory-cache.js';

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
  if (raw.includes('\0')) throw Object.assign(new Error(t("远端路径包含无效字符")), { code: 'INVALID_PATH' });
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
  const root = all[0], current = all[all.length - 1];
  let used = width([root, current]) + 42; // reserve the overflow button
  if (used > limit) return { visible: [current], overflow: all.slice(0, -1) };
  // Keep a contiguous suffix so the menu always represents one gap after root.
  let first = all.length - 1;
  while (first > 1) {
    const cost = crumbWidth(all[first - 1]) + 8;
    if (used + cost > limit) break;
    used += cost;
    first -= 1;
  }
  return { visible: [root, ...all.slice(first)], overflow: all.slice(1, first) };
}
export function fileBrowserErrorMessage(error) {
  const code = error && error.code, message = (error && error.message) || String(error || t("未知错误"));
  if (code === 'NOT_CONNECTED') return { title: t("SSH 连接已断开"), detail: t("无法读取远端目录；请重新连接后再试。"), message };
  if (code === 'SFTP_PERMISSION_DENIED') return { title: t("无权限读取此远端目录"), detail: t("请使用地址栏或“上一级”前往其他目录。"), message };
  if (code === 'SFTP_NOT_FOUND') return { title: t("远端目录不存在"), detail: t("请检查路径后重试。"), message };
  if (code === 'SFTP_NOT_DIRECTORY') return { title: t("此路径不是可读取的目录"), detail: t("请检查路径后重试。"), message };
  if (code === 'INVALID_PATH') return { title: t("远端路径无效"), detail: t("请输入有效的绝对路径或以当前目录为基准的相对路径。"), message };
  if (code === 'SFTP_UNAVAILABLE') return { title: t("远端 SFTP 不可用"), detail: t("该 SSH 会话无法提供 SFTP 文件服务；终端仍可使用。"), message };
  return { title: t("远端文件读取失败"), detail: '', message };
}

/** Stage 04.3 (FILE-06): validate names before any mutation request, matching the SFTP server guard. */
export function remoteEntryNameError(name) {
  if (typeof name !== 'string' || !name.trim()) return t("名称不能为空。");
  if (name === '.' || name === '..') return t("名称不能是 . 或 ..。");
  if (name.includes('/') || name.includes('\\')) return t("名称不能包含 / 或 \\。");
  if (/[\u0000-\u001f\u007f]/.test(name)) return t("名称不能包含控制字符。");
  const bytes = typeof TextEncoder === 'function' ? new TextEncoder().encode(name).length : name.length;
  if (bytes > 255) return t("名称超过 255 字节上限。");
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
export const EDITOR_STATE_LABELS = Object.freeze({ get editing() { return t("等待保存"); }, get uploading() { return t("回传中"); }, get uploaded() { return t("已回传"); }, get conflict() { return t("冲突"); }, get error() { return t("失败"); }, get ended() { return t("已结束"); } });
const EDITOR_SYNC_LABELS = { get saved() { return t("本地已保存"); }, get queued() { return t("等待上传"); }, get uploading() { return t("上传中"); }, get uploaded() { return t("已同步"); }, get error() { return t("失败 · 需处理"); } };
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
    if (session.managed && session.cleanup?.removed) return t("已结束 · 本地副本已清除");
    if (session.managed && session.localMissing) return t("已结束 · 本地缺失");
    if (session.managed && session.cleanup?.preserved && session.dirty) return t("已结束 · 未同步修改已保留");
    if (session.cleanup?.preserved) return session.recoveryPending ? t("已结束（本地已保留·远端待清理）") : t("已结束（本地已保留）");
    const localFailed = session.cleanup && session.cleanup.removed === false;
    if (session.recoveryPending === true) return localFailed ? t("已结束（清理失败·远端待清理）") : t("已结束（远端待清理）");
    return localFailed ? t("已结束（清理失败）") : t("已结束");
  }
  if (session.localMissing) return state === 'conflict' ? t("冲突 · 本地缺失") : state === 'error' ? t("失败 · 本地缺失") : t("本地缺失");
  if (state === 'conflict' && session.conflict?.code === 'EDITOR_FORMAT_CHANGED') return t("格式变化待确认");
  if (state === 'conflict' && session.conflict?.formatChange) return t("远端冲突 · 格式变化待确认");
  if (state === 'offline') return session.autoRetry ? t("离线 · 等待重试") : t("离线 · 需手动重试");
  const label = (session.syncState && EDITOR_SYNC_LABELS[state]) || EDITOR_STATE_LABELS[state] || String(state || t("未知状态"));
  if (session.pendingSave && state === 'uploading') return label + t(" · 新版待回传");
  if (state === 'uploaded') return label + (session.lastUpload?.nonAtomic ? t(" · 非原子") : '') + (session.recoveryPending ? t("（待清理）") : '');
  return label;
}
export function externalEditorMessage(session) {
  if (!session) return '';
  const state = editorSyncState(session);
  if (state === 'ended') {
    const cleanup = session.cleanup || {};
    if (cleanup.shared) return t("本标签已结束编辑。其他标签仍在使用该副本，将继续监看。");
    const remotePending = session.recoveryPending === true ? t("上次回传的远端临时备份/恢复事务仍待重试清理，不会重新启动监视或再次回传本地内容。") : '';
    if (session.managed && cleanup.residual) return t("清除未完成。本地残留文件：{0}。请在宿主电脑上核对并处理。远端文件未改动。", cleanup.residual);
    if (session.managed && cleanup.removed) return t("已清除受管本地副本，远端文件未改动。") + remotePending;
    if (session.managed && cleanup.preserved) {
      const next = session.localMissing ? t("本地副本缺失，请核对原保存位置。远端文件未删除。")
        : session.dirty ? t("未同步修改已保留，请重新打开同一路径继续处理。")
          : session.canClear ? t("受管本地副本已保留，可重新打开或单独清除。") : t("受管本地副本已保留，可重新打开。");
      return t("已停止监视，未关闭外部编辑器。") + next + remotePending;
    }
    if (cleanup.preserved) return t("已结束编辑，本地副本和待上传信息已保留。已停止监看，不会继续上传。") + remotePending;
    if (cleanup.removed === true) return t("已结束编辑并清理临时副本。") + remotePending;
    if (cleanup.removed === false) return t("已结束编辑，但清理临时副本失败：{0}（临时目录已保留，可再次清理）。", hostMessage(cleanup.error?.message || '') || t("未知原因")) + remotePending;
    return t("已结束编辑。") + remotePending;
  }
  if (session.localMissing) {
    const detail = hostMessage(session.conflict?.message || session.error?.message || '') || (session.recoveryPending ? t("远端临时备份仍待清理。") : '');
    return t("本地副本缺失，不会删除远端文件。请把文件保存回原位置，或结束编辑。") + detail;
  }
  if (state === 'conflict') {
    const conflict = session.conflict;
    const detail = hostMessage(conflict?.message || '');
    if (conflict?.code === 'EDITOR_FORMAT_CHANGED') return detail || t("本地文本格式已变化，自动回传已暂停。请查看差异后再决定是否回传。");
    if (conflict?.formatChange) return detail + t(" 远端存在冲突，本地文本格式也已变化。请同时核对两项风险。");
    return detail || t("远端内容在打开后已变化，未回传；本地副本保留。");
  }
  if (state === 'offline') {
    const detail = hostMessage(session.error?.message || '') || (session.dirty ? t("本地修改已保存，尚未确认同步。") : t("同步结果尚未确认。"));
    return detail + (session.autoRetry
      ? t("仅在重连同一已保存连接后自动重试。将先核对远端，只同步本地最新保存的版本。")
      : t("不会自动重试，请恢复连接后手动重试。"));
  }
  if (state === 'error') {
    const detail = hostMessage(session.error?.message || '') || (session.dirty ? t("同步失败，本地副本保留。") : t("同步失败。"));
    if (session.error?.code === 'EDITOR_AUTH_FAILED') return detail + t(" 不会自动重试。请核对鉴权凭据，重新连接后手动重试。");
    if (session.error?.code === 'EDITOR_PERMISSION_DENIED') return detail + t(" 不会自动重试。请确认写入权限后手动重试。");
    if (session.canFallback) return detail + t(" 已暂停自动回传。请优先恢复原子写入条件后重试，或确认风险后仅本次使用非原子回传。");
    return detail;
  }
  if (state === 'saved') return t("修改已保存到本地副本，尚未上传到远端。");
  if (state === 'queued') return t("最新保存的版本正在等待上传，上传前将核对远端内容。");
  if (state === 'uploading' && session.pendingSave) return t("当前回传完成后，将核对并回传最新保存的版本。");
  if (state === 'uploading') return t("正在把保存后的本地副本回传到远端原路径…");
  if (state === 'uploaded' && session.recoveryPending === true) return t("远端内容已发布，临时备份清理待重试；不会再次回传本地内容。请保持连接后重试清理。") + (session.uploadedAt ? t("最近回传：{0}", session.uploadedAt) : '');
  if (state === 'uploaded' && session.lastUpload?.mode === 'recovery') return t("已核对远端内容与本地保存的版本一致，未重复回传。继续观察后续保存。");
  if (state === 'uploaded') return t("已回传远端并更新基线，继续观察后续保存。") + (session.uploadedAt ? t("最近回传：{0}", session.uploadedAt) : '');
  return t("等待外部编辑器保存到磁盘。内容变化后约 {0} 毫秒内没有新修改，就会尝试自动回传。", session.debounceMs || 500);
}
// Listing metadata can rule out editing, never authorize it. The host rechecks the actual bytes.
function editorFileBlockReason(type, entry) {
  if (type !== 'file') return t("只有远端普通文件可以用外部编辑器打开。请查看文件信息，或下载可用的普通文件");
  if (remoteSize(entry) > 2 * 1024 * 1024) return t("列表大小超过外部编辑上限 2 MiB，请改用只读查看或下载");
  return '';
}

export function externalEditorOpenBlockReason(selectedEntries) {
  const entries = Array.isArray(selectedEntries) ? selectedEntries.filter(Boolean) : [];
  if (entries.length === 0) return t("请先选中一个远端普通文件");
  if (entries.length > 1) return t("一次只能用外部编辑器打开一个文件（当前选中 {0} 项）", entries.length);
  const entry = entries[0];
  if (entry.type === 'directory') return t("文件夹不能用外部编辑器打开");
  if (entry.type === 'symlink' || entry.broken === true) {
    const reason = t("符号链接不能用外部编辑器打开（不跟随链接目标）");
    const targetReason = !entry.broken && entry.targetType && editorFileBlockReason(entry.targetType, entry);
    return targetReason ? reason + ' · ' + targetReason : reason;
  }
  return editorFileBlockReason(entry.type, entry);
}

/** Use the same eligibility check for the toolbar, its menu and the action itself. */
export function canDownloadSelection(entries) {
  return entries.length > 0 && entries.every(entry => entry && !entry.broken &&
    (!entry.type || entry.type === 'file' || entry.type === 'directory'));
}

/** Keep the opt-in target bound to the exact link and target shown in the menu. */
export function externalEditorLinkSelection(selected, dir) {
  const entry = selected.length === 1 ? selected[0] : null;
  if (entry?.type !== 'symlink' || entry.broken || typeof entry.linkTarget !== 'string' || !entry.linkTarget) return null;
  if (entry.targetType && editorFileBlockReason(entry.targetType, entry)) return null;
  return { remotePath: joinRemotePath(dir, entry.name), linkTarget: entry.linkTarget };
}
export function externalEditorConflictActions(session) {
  const conflict = session?.conflict;
  if (session?.state !== 'conflict' || !conflict?.token) return [];
  const missing = Boolean(session.localMissing || !conflict.localSha);
  return [
    { action: 'saveAs', label: t("另存副本"), disabled: missing },
    { action: 'reload', label: t("保留远端并重载本地…"), disabled: conflict.canReload !== true },
    { action: 'overwrite', label: conflict.remoteMissing ? t("重新创建远端文件…") : t("覆盖远端…"), disabled: missing || conflict.canOverwrite !== true, className: 'danger' },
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
    ? t("已另存本地冲突副本「{0}」。远端和基线未更改，会话仍处于冲突状态。", session.backup.name)
    : t("未确认另存成功，请重新查看差异。") + externalEditorMessage(session);
  if (action === 'revealBackup') return t("已请求在运行 ShellDock 的宿主电脑上定位备份。");
  if (action === 'restoreBackup') return savedPreviousVersion(session, previousSession)
    ? t("已将远端前版另存为宿主私有文件「{0}」。未改动远端或受管副本，可定位备份查看。", session.backup.name)
    : t("未确认前版另存成功，请核对同步详情。");
  if (action === 'clear') return state === 'ended' && session.cleanup?.removed === true
    ? t("已清除受管本地副本，远端文件未改动。")
    : t("未确认清除成功。") + (hostMessage(session.cleanup?.error?.message || '') || externalEditorMessage(session));
  if (action === 'fallback') return state === 'uploaded' && session.lastUpload?.nonAtomic === true
    ? t("已按确认完成非原子回传。") + externalEditorMessage(session)
    : t("未确认非原子回传成功。") + externalEditorMessage(session);
  if (action === 'overwrite') {
    if (state === 'uploaded' && session.lastUpload?.mode === 'recovery') return externalEditorMessage(session);
    if (state === 'uploaded' && previousSession?.conflict?.remoteMissing) return t("已用本地副本重新创建远端文件，并更新基线。");
    if (state === 'uploaded') return t("已按确认用本地副本覆盖远端原路径，并更新基线。");
    if (state === 'conflict' && session.conflict?.code === 'EDITOR_VERIFY_MISMATCH') return t("覆盖结果尚未确认。") + externalEditorMessage(session);
    if (state === 'conflict') return t("未覆盖远端：会话处于冲突状态。") + externalEditorMessage(session);
    if (state === 'error') return t("覆盖失败：{0}", externalEditorMessage(session));
    return t("覆盖尚未确认成功（当前状态：{0}）。", label) + externalEditorMessage(session);
  }
  if (action === 'reload') {
    if (state === 'editing') return t("已用远端当前内容重写本地副本并更新基线。请在外部编辑器中重新加载文件，避免把旧缓冲区写回。");
    if (state === 'conflict') return t("重新载入未完成，会话仍处于冲突状态：{0}", externalEditorMessage(session));
    if (state === 'error') return t("重新载入失败：{0}", externalEditorMessage(session));
    return t("重新载入尚未确认成功（当前状态：{0}）。", label) + externalEditorMessage(session);
  }
  if (action === 'retry') {
    if (state === 'uploaded' || state === 'ended') {
      const outcome = externalEditorRetryOutcome(session, previousSession);
      if (outcome === 'cleanup') return t("已清理上次回传留下的临时备份；远端内容保持此前已确认的回传结果，未再次回传本地内容，也未改写基线。");
      if (outcome === 'cleanup-ended') return t("已清理上次回传留下的远端临时备份并完成恢复事务；编辑保持已结束，未重启监视，也未再次回传本地内容。");
      if (outcome === 'recovery') return t("已确认上次已提交的回传内容与本地保存的版本一致，未再次回传本地内容。");
      if (outcome === 'pending-cleanup') return (state === 'ended' ? t("远端临时备份清理仍待重试，编辑保持已结束；不会再次回传本地内容或重启监视。") : t("本地内容已回传并发布，但临时备份清理仍待重试；不会再次回传本地内容。"));
      if (state === 'uploaded') return t("已重新回传并更新基线。");
    }
    if (state === 'conflict' && session.conflict?.formatChange) return externalEditorMessage(session);
    if (state === 'conflict') return t("重试前重新检查发现远端或本地基线已变化：已转为冲突状态，未覆盖远端。");
    if (state === 'error') return t("重试仍未成功：{0}", externalEditorMessage(session));
    if (state === 'offline') return t("重试结果尚未确认。") + externalEditorMessage(session);
    return t("重试尚未回传成功（当前状态：{0}）。", label) + externalEditorMessage(session);
  }
  if (action === 'cleanup') {
    if (state === 'ended' && session.cleanup?.preserved) return externalEditorMessage(session);
    if (state === 'ended' && session.cleanup && session.cleanup.removed === true) return t("已清理临时副本。");
    if (state === 'ended' && session.cleanup && session.cleanup.removed === false) return t("清理临时副本失败：{0}（临时目录仍保留，可再次清理）。", hostMessage(session.cleanup.error?.message || '') || t("未知原因"));
    return t("清理结果未确认（当前状态：{0}）。", label) + (state === 'ended' ? externalEditorMessage(session) : t("未收到临时副本已删除的确认。"));
  }
  if (state === 'ended') return externalEditorMessage(session);
  if (action === 'end') return t("结束编辑尚未确认成功（当前状态：{0}）。", label) + externalEditorMessage(session);
  return t("操作结果未确认（当前状态：{0}）。", label) + externalEditorMessage(session);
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
  if (session.localMissing && !cleanupOnly) return t("请先恢复本地副本");
  if (session.retryBlockedReason) return session.retryBlockedReason;
  if (session.disconnected) return t("所属连接已断开，请先在原标签重新连接再重试。");
  if (session.canRetry === false || (state === 'offline' && !session.canRetry)) return t("暂时无法重试，请先恢复连接或等待当前操作完成。");
  return '';
}
/** Pure editor action descriptors shared by the hook and unit tests; busy disabling stays in the UI hook. */
export function externalEditorSessionActions(session) {
  if (!session) return [];
  const state = editorSyncState(session); const list = [];
  if (state === 'conflict') {
    list.push({ action: 'review', label: t("查看差异 / 处理冲突"), className: 'primary', title: t("只读比较本地副本与远端内容，选择如何处理冲突") });
  }
  if (session.backup?.id) list.push({ action: 'revealBackup', label: t("定位备份"), title: t("在宿主电脑上定位「{0}」", session.backup.name) });
  if (session.previousVersion?.id) list.push({ action: 'restoreBackup', label: t("另存远端前版…"), title: t("从私有备份中恢复前版到独立本地文件，不改动远端或受管副本") });
  if (state !== 'conflict' && session.canFallback === true && session.local?.sha256) list.push({ action: 'fallback', label: t("非原子回传…"), className: 'danger', title: t("先备份远端，再对本次保存降级回传，可能短暂中断访问") });
  const cleanupOnly = session.recoveryPending === true && (state === 'uploaded' || state === 'ended');
  if (state === 'error' || state === 'offline' || cleanupOnly) {
    const blockedReason = editorRetryBlockedReason(session, state, cleanupOnly);
    list.push({
      action: 'retry', label: cleanupOnly ? t("重试清理") : t("重试回传"), className: cleanupOnly ? 'ghost' : 'primary', disabled: Boolean(blockedReason),
      title: blockedReason || (cleanupOnly
        ? (state === 'ended' ? t("仅重新检查并清理远端临时备份或恢复事务；编辑保持已结束，不会重启监视或再次回传本地内容") : t("仅重新检查并清理已回传内容留下的临时备份或恢复事务；不会再次回传本地内容"))
        : t("重新读取远端基线后重试回传（远端已变化会转为冲突）")),
    });
  }
  if (state === 'ended') {
    if (!session.managed && session.cleanup?.removed === false && !session.cleanup.preserved) list.push({ action: 'cleanup', label: t("再次清理"), title: t("重新尝试删除本次本地临时副本目录") });
  } else {
    const waiting = Boolean(session.pendingSave && (!session.syncState || state === 'uploading'));
    list.push({ action: 'end', label: session.managed ? t("结束监视") : t("结束编辑"), disabled: waiting, title: waiting ? t("请等待当前上传完成") : t("结束本标签的编辑，不关闭外部编辑器。最后一个标签结束后将停止监看和自动重试。") + (session.managed ? t("保留受管副本。") : '') });
  }
  if (session.managed && session.canClear === true && session.local?.sha256) list.push({ action: 'clear', label: t("清除本地副本…"), className: 'danger', title: t("仅删除宿主上的受管副本及可清理备份，不删除远端文件") });
  return list;
}

/** An open failure may happen after the server already created a temporary copy; never promise it did not. */
export function externalEditorOpenFailure(errorText, code) {
  const detail = t("打开失败：{0}", errorText ? String(errorText) : t("未知错误"));
  return typeof code === 'string' && code.startsWith('EDITOR_') ? detail + t(" 可改用只读查看或下载支持的普通文件。") : detail;
}

/** Stage 04.2 (FILE-02): one pure ordering/filtering model shared by the controller, UI and tests. */
export const FILE_SORT_COLUMNS = Object.freeze(['name', 'size', 'type', 'mtime', 'permissions']);
const FILE_SORT_KEYS = new Set(FILE_SORT_COLUMNS);
export function normalizeFileLocale(locale) {
  return String(locale ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'zh';
}
export function documentFileLocale() {
  return normalizeFileLocale(getLanguage());
}
const fileCollators = new Map();
function fileCollator(locale) {
  const key = normalizeFileLocale(locale);
  if (!fileCollators.has(key)) fileCollators.set(key, new Intl.Collator(key === 'en' ? 'en' : 'zh-CN', { sensitivity: 'base', usage: 'sort' }));
  return fileCollators.get(key);
}
// Presentation/navigation only. Never promote a link to a real folder for mutations.
export function isDirectoryLike(entry) {
  return entry?.type === 'directory' || (entry?.type === 'symlink' && !entry.broken && entry.targetType === 'directory');
}
export function fileTypeLabel(entry, locale = getLanguage()) {
  if (entry?.type === 'other') return normalizeFileLocale(locale) === 'en' ? 'Special file' : '特殊文件';
  const kind = isDirectoryLike(entry) ? 'directory' : entry && entry.broken === true ? 'broken' : entry && entry.type === 'symlink' ? 'symlink' : 'file';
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
export function compareRemoteEntries(a, b, sort = { key: 'name', dir: 'asc' }, locale = getLanguage()) {
  const key = FILE_SORT_KEYS.has(sort && sort.key) ? sort.key : 'name'; const direction = sort && sort.dir === 'desc' ? -1 : 1;
  const aDirectory = isDirectoryLike(a), bDirectory = isDirectoryLike(b);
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
export function sortRemoteEntries(entries, sort = { key: 'name', dir: 'asc' }, locale = getLanguage()) {
  return (Array.isArray(entries) ? entries : []).slice().sort((a, b) => compareRemoteEntries(a, b, sort, locale));
}
export function remoteNameMatches(name, query) {
  const needle = String(query ?? '').toLowerCase(); return needle === '' || String(name ?? '').toLowerCase().includes(needle);
}
export function filterRemoteEntries(entries, query, showHidden = true) {
  const needle = String(query ?? '');
  return (Array.isArray(entries) ? entries : []).filter(entry =>
    (showHidden || !entry?.name?.startsWith('.')) && (!needle || remoteNameMatches(entry?.name, needle)));
}
/** First click on a different column is ascending; clicking the active column flips it. */
export function nextFileSort(sort, key) {
  if (!FILE_SORT_KEYS.has(key)) return sort;
  if (sort && sort.key === key) return { key, dir: sort.dir === 'desc' ? 'asc' : 'desc' };
  return { key, dir: 'asc' };
}

const CONTROLLERS = new Map();
function fileControllerKey(sessionId, scopeKey) { return JSON.stringify([sessionId, scopeKey || 'primary']); }
export function getFileBrowserController(api, sessionId, scopeKey) {
  if (!sessionId || typeof api !== 'function') return null;
  const key = fileControllerKey(sessionId, scopeKey);
  let entry = CONTROLLERS.get(key); if (!entry || entry.api !== api || entry.sessionId !== sessionId) { try { entry?.controller.dispose(); } catch {} entry = { api, sessionId, scopeKey: String(scopeKey || 'primary'), controller: createFileBrowserController({ api, sessionId, controllerKey: key }) }; CONTROLLERS.set(key, entry); }
  return entry.controller;
}
export function disposeFilePane(sessionId, paneId) {
  if (sessionId && paneId) CONTROLLERS.get(fileControllerKey(sessionId, paneId))?.controller.dispose();
}
export function invalidateFileBrowser(sessionId, reason = t("SSH 连接已断开")) {
  for (const [key, entry] of [...CONTROLLERS.entries()]) {
    if (!sessionId || entry.sessionId === sessionId) entry.controller.invalidate(reason);
  }
}

export function createFileBrowserController({ api, sessionId, locale, getLocale, debounceMs = 250, timers, controllerKey } = {}) {
  const timerApi = timers || { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) };
  let state = { visit: 0, refreshing: false, partial: false, activeIndex: -1, status: 'idle', path: '', inputPath: '', data: null, error: null, selectedNames: [], activeName: null, treeItems: [], treeLoading: [], disconnected: false, sort: { key: 'name', dir: 'asc' }, locale: normalizeFileLocale(typeof getLocale === 'function' ? getLocale() : (locale ?? documentFileLocale())), searchOpen: false, searchText: '', filter: '', visibleEntries: [] };
  const listeners = new Set(); let generation = 0; let active = true; let disposed = false; let filterTimer = null;
  const expanded = new Set(['/']); const loaded = new Set(); const loading = new Map();
  const ancestorLinks = new Map(); const listedLinks = new Map();
  const session = directorySession(api, sessionId);
  const pane = { changed, disconnect };
  session.panes.add(pane);
  let request, safeRequest, loadedAt, treeDirty = true;
  state.recentPaths = [];
  state.showHidden = true;
  const indexes = new Map();
  // Only committed SFTP listings enter this pane’s history, never a stale response or a refresh.
  let history = [], historyIndex = -1;
  function visitHistory(index) {
    if (!history[index] || state.status === 'loading') return Promise.resolve(false);
    return navigate(history[index], { historyIndex: index });
  }
  const visibleEntriesOf = snapshot => sortRemoteEntries(filterRemoteEntries(snapshot.data?.entries, snapshot.filter, snapshot.showHidden), snapshot.sort, snapshot.locale);
  const cancelFilterTimer = () => { if (filterTimer !== null) { timerApi.clearTimeout(filterTimer); filterTimer = null; } };
  const childrenOf = parent => {
    const children = new Set([...(ancestorLinks.get(parent) || []), ...(listedLinks.get(parent) || [])]);
    if (!state.showHidden) for (const child of children) if (child.includes('/.')) children.delete(child);
    return Array.from(children).sort((a, b) => a.localeCompare(b));
  };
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
  function notify() { for (const listener of listeners) { try { listener(state); } catch {} } }
  const publish = patch => {
    if (disposed) return;
    const previous = state;
    state = { ...state, ...patch };
    state.canBack = historyIndex > 0 || (historyIndex >= 0 && state.status === 'error');
    state.canForward = historyIndex + 1 < history.length;
    const visibilityChanged = state.showHidden !== previous.showHidden;
    if (treeDirty || previous.path !== state.path || visibilityChanged) {
      state.treeItems = buildTreeItems(); state.treeLoading = Array.from(loading.keys());
      treeDirty = false;
    }
    // Selection and draft input do not change the ordered rows. A new listing always does.
    if (state.data !== previous.data || state.sort !== previous.sort || state.locale !== previous.locale || state.filter !== previous.filter || visibilityChanged) {
      state.visibleEntries = visibleEntriesOf(state);
      indexes.clear();
      state.visibleEntries.forEach((entry, index) => indexes.set(entry.name, index));
      if (visibilityChanged || state.filter !== previous.filter) {
        state.selectedNames = state.selectedNames.filter(name => indexes.has(name));
        if (!indexes.has(state.activeName)) state.activeName = null;
      }
    }
    state.activeIndex = indexes.get(state.activeName) ?? -1;
    notify();
  };
  const applyListing = (canonical, entries, keepExpansion = false) => {
    treeDirty = true;
    // The listing supersedes paths inferred from earlier visits (including deleted children).
    ancestorLinks.delete(canonical);
    if (!keepExpansion) { addAncestorChain(canonical); expandAncestors(canonical); }
    loaded.add(canonical);
    const childLinks = new Set();
    for (const entry of entries || []) if (entry?.type === 'directory') {
      const child = joinRemotePath(canonical, entry.name);
      childLinks.add(child);
      if (!keepExpansion) expanded.add(canonical);
    }
    listedLinks.set(canonical, childLinks);
  };
  function commitFilter(query, extra = {}) {
    publish({ ...extra, filter: query });
  }
  function setShowHidden(showHidden) {
    if (active && typeof showHidden === 'boolean' && showHidden !== state.showHidden) publish({ showHidden });
  }
  function recordVisit(data, options) {
    const { path: canonical, entries } = data;
    loadedAt = Date.now();
    applyListing(canonical, entries, options.background);
    if (history[options.historyIndex] === canonical) historyIndex = options.historyIndex;
    else if (canonical !== history[historyIndex]) {
      history.splice(historyIndex + 1, history.length, canonical);
      if (history.length > 100) history.shift();
      historyIndex = history.length - 1;
    }
    return [canonical, ...state.recentPaths.filter(path => path !== canonical)].slice(0, 20);
  }

  function cancelSafe() {
    safeRequest?.release();
    safeRequest = null;
  }

  // Follow, places and reverse lookup never publish previews or cached guesses.
  // A failed probe leaves even the old filter, address draft and history untouched.
  async function navigateSafe(path, { revealName, locate = false, signal, onError } = {}) {
    if (!active || signal?.aborted) return false;
    cancelSafe();
    let task;
    const abort = () => { if (safeRequest === task) cancelSafe(); };
    try {
      if (typeof path !== 'string' || !path || path.includes('\0')) throw { code: 'INVALID_PATH' };
      // A leading ./ is an explicit SFTP home lookup, not relative to the displayed folder.
      const target = path === '.' || path.startsWith('./') ? path : resolveRemotePath(path, state.path);
      task = safeRequest = session.read(target);
      signal?.addEventListener('abort', abort, { once: true });
      let data, fallback = false;
      try { data = await task.promise; }
      catch (error) {
        // Both probes belong to the same intent. Never fall back after a manual
        // navigation or let cancellation of an old probe cancel its replacement.
        const name = path.slice(path.lastIndexOf('/') + 1);
        if (!locate || revealName != null || !name || name === '.' || name === '..' || safeRequest !== task || signal?.aborted) throw error;
        fallback = true; revealName = name;
        task = safeRequest = session.read(target.slice(0, target.lastIndexOf('/')) || '/');
        data = await task.promise;
      }
      if (!data || safeRequest !== task || signal?.aborted) return false;
      if (revealName != null && !data.entries.some(entry => entry.name === revealName && (!fallback || entry.type !== 'directory'))) {
        onError?.({ code: 'SFTP_NOT_FOUND' });
        return false;
      }
      // Supersede any still-loading home lookup only once the destination is confirmed.
      const token = ++generation;
      request?.release(); request = null;
      editorBaseline = null; cancelFilterTimer(); cancelParent();
      const recentPaths = recordVisit(data, {});
      publish({ status: 'ready', visit: state.visit + 1, path: data.path, inputPath: data.path, data, recentPaths,
        error: null, refreshing: false, partial: false, uploadPath: data.path, searchOpen: false, searchText: '', filter: '',
        showHidden: state.showHidden || Boolean(revealName?.startsWith('.')),
        selectedNames: revealName == null ? [] : [revealName], activeName: revealName ?? null });
      if (token === generation) scheduleParent();
      return true;
    } catch (error) {
      if ((!task || safeRequest === task) && !signal?.aborted) onError?.(error);
      return false;
    } finally {
      signal?.removeEventListener('abort', abort);
      if (safeRequest === task) safeRequest = null;
    }
  }

  async function navigate(target, options = {}) {
    if (!active) return false;
    cancelSafe();
    const { preserveSearch, preserveSelection, revealName, background, editor } = options;
    if (!editor) editorBaseline = null;
    const token = ++generation;
    cancelParent();
    const previous = request; request = null;
    const raw = target === undefined || target === null ? '' : String(target);
    let requestPath = raw; let resolved = state.path || '';
    try {
      if (raw === '' && !state.path) { requestPath = ''; resolved = ''; }
      else if (raw === '' && state.path) requestPath = state.path;
      else if (raw === '' || state.path) { resolved = resolveRemotePath(raw, state.path || '/'); requestPath = resolved; }
      if (requestPath.startsWith('/')) { requestPath = resolveRemotePath(requestPath, '/'); resolved = requestPath; }
    } catch (error) {
      previous?.release();
      const patch = { status: 'error', refreshing: false, partial: false, data: null, error: { code: error.code || 'INVALID_PATH', message: error.message }, inputPath: raw };
      if (!preserveSelection) { patch.selectedNames = []; patch.activeName = null; }
      if (!preserveSearch) { cancelFilterTimer(); Object.assign(patch, { searchOpen: false, searchText: '', filter: '' }); }
      publish(patch); return false;
    }
    if (!preserveSearch) cancelFilterTimer();
    // Keep a same-path consumer attached until the replacement has joined.
    const joining = previous && !options.force && previous.path === requestPath;
    if (!joining) previous?.release();
    // Refresh never reads a cache entry. Keep the mounted snapshot beneath the
    // read-only progress indicator so short prefixes cannot collapse the viewport.
    const retain = options.force && preserveSelection && state.status === 'ready' && !state.partial && state.path === requestPath;
    const hit = retain ? state.data : !options.force && !background && session.peek(requestPath);
    const patch = { status: 'loading', path: resolved, inputPath: requestPath || raw, data: null, error: null, refreshing: false, partial: false, uploadPath: retain ? state.uploadPath : null };
    if (!preserveSelection) { patch.selectedNames = []; patch.activeName = null; }
    if (!preserveSearch) Object.assign(patch, { searchOpen: false, searchText: '', filter: '' });
    if (hit) Object.assign(patch, { status: 'ready', data: hit, refreshing: true });
    if (!background) publish({ ...patch, visit: state.visit + 1 });
    else if (!editor) publish({ refreshing: true });
    if (token !== generation) { if (joining) previous.release(); return false; }
    const preview = data => {
      if (token !== generation || !data.path) return;
      publish({ status: 'ready', path: data.path, inputPath: state.inputPath === patch.inputPath ? data.path : state.inputPath, data, refreshing: true, partial: true });
    };
    try {
      const task = session.read(requestPath, hit || background ? null : preview, null, options.force);
      if (joining) previous.release();
      if (token === generation) request = task;
      else task.release();
      const data = await task.promise;
      if (token !== generation || !data) return false;
      const { path: canonical, entries } = data;
      const recentPaths = recordVisit(data, options);
      const showHidden = state.showHidden || Boolean(revealName?.startsWith('.') && entries.some(entry => entry.name === revealName));
      let selectedNames = []; let activeName = null;
      if (revealName != null || preserveSelection || state.activeName || state.selectedNames.length) {
        const visibleNames = new Set(filterRemoteEntries(entries, state.filter, showHidden).map(entry => entry.name));
        if (revealName != null) { if (visibleNames.has(revealName)) { selectedNames = [revealName]; activeName = revealName; } }
        else { selectedNames = state.selectedNames.filter(name => visibleNames.has(name)); activeName = state.activeName && visibleNames.has(state.activeName) ? state.activeName : (selectedNames[0] || null); }
      }
      const inputPath = background || state.inputPath !== patch.inputPath ? state.inputPath : canonical;
      publish({ status: 'ready', path: canonical, inputPath, data, recentPaths, error: null, showHidden, selectedNames, activeName, refreshing: false, partial: false, uploadPath: canonical });
      if (token === generation) scheduleParent();
      return true;
    } catch (error) {
      if (token !== generation) return false;
      if (editor && !['NOT_CONNECTED', 'SFTP_PERMISSION_DENIED', 'SFTP_NOT_FOUND', 'SFTP_NOT_DIRECTORY'].includes(error?.code)) return false;
      loaded.delete(resolved); ancestorLinks.delete(resolved); listedLinks.delete(resolved); treeDirty = true;
      publish({ status: 'error', path: resolved, inputPath: requestPath || raw, data: null, refreshing: false, partial: false,
        error: { code: error?.code || 'REQUEST_FAILED', message: error?.message || String(error) }, selectedNames: [], activeName: null });
      return false;
    } finally {
      if (token === generation) request = null;
    }
  }
  async function loadTreeDirectory(path, batch = false) {
    if (!active || loading.has(path)) return false;
    const hit = session.peek(path, LISTING_TTL);
    if (hit) { applyListing(path, hit.entries, batch); if (!batch) publish({}); return true; }
    const task = session.read(path);
    loading.set(path, task); treeDirty = true;
    if (!batch) publish({});
    try {
      const data = await task.promise;
      if (!data || loading.get(path) !== task) return false;
      applyListing(path, data.entries, batch);
      return true;
    } catch { return false; } // Tree expansion is retryable, navigation reports the error.
    finally {
      if (loading.get(path) === task) {
        loading.delete(path); treeDirty = true;
        if (!batch) publish({});
      }
    }
  }
  // A merge may touch many expanded directories. Bound additional reads and
  // rebuild the tree once, without reopening branches collapsed in the meantime.
  async function reloadTree(paths) {
    if (!paths.size) return;
    const queue = paths.values();
    async function worker() {
      for (const path of queue) {
        if (!active) return;
        if (expanded.has(path) && (state.showHidden || !path.includes('/.'))) await loadTreeDirectory(path, true);
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, paths.size) }, worker));
    if (active && treeDirty) publish({});
  }
  function toggleTree(path) {
    if (!active || (!state.showHidden && path.includes('/.'))) return;
    treeDirty = true;
    if (expanded.delete(path)) { publish({}); return; }
    expanded.add(path);
    if (!loaded.has(path) || !session.peek(path, LISTING_TTL)) void loadTreeDirectory(path);
    else publish({});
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
  function refresh() { return navigate(state.path || '', { force: true, preserveSearch: true, preserveSelection: true }); }

  function revalidate() {
    if (!active || state.status !== 'ready' || state.refreshing || request || safeRequest || Date.now() - loadedAt < LISTING_TTL) return Promise.resolve(false);
    return navigate(state.path, { background: true, preserveSearch: true, preserveSelection: true });
  }

  let prefetchEnabled = true, parentTimer = null, warmParent = false;
  function cancelParent() {
    if (parentTimer !== null) timerApi.clearTimeout(parentTimer);
    parentTimer = null;
  }
  function scheduleParent() {
    cancelParent();
    if (!active || !warmParent || state.status !== 'ready' || state.refreshing || state.path === '/') return;
    parentTimer = timerApi.setTimeout(() => {
      parentTimer = null;
      void prefetch(remoteParent(state.path));
    }, 800);
  }
  function setPrefetchEnabled(enabled) {
    prefetchEnabled = warmParent = Boolean(enabled);
    if (!prefetchEnabled) session.cancelPrefetch(pane);
    scheduleParent();
  }
  async function prefetch(path) {
    if (!prefetchEnabled || !active || state.status !== 'ready' || state.refreshing || typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return false;
    cancelParent();
    const target = resolveRemotePath(path);
    return target !== state.path && session.prefetch(pane, target);
  }

  // All panes poll the same receipts. Consume each version once and invalidate even
  // a cached directory that no pane is displaying at the moment.
  const { editorReceipts } = session;
  async function afterEditorSync(sessions) {
    if (!active || state.status !== 'ready') return;
    const ids = new Set(sessions.map(session => session?.id));
    for (const id of editorReceipts.keys()) if (!ids.has(id)) editorReceipts.delete(id);
    const parents = new Set();
    for (const item of sessions) {
      const path = item?.resolvedLinkTarget || item?.remotePath;
      if (!path || !item.id) continue;
      const upload = item.lastUpload?.verified === true ? item.lastUpload : null;
      if (!upload && !item.reloadedAt) continue;
      const receipt = JSON.stringify([path, upload?.at, upload?.sha256, item.reloadedAt]);
      if (editorReceipts.get(item.id) === receipt) continue;
      editorReceipts.set(item.id, receipt);
      const name = path.slice(path.lastIndexOf('/') + 1);
      const parent = remoteParent(path);
      const data = parent === state.path ? state.data : session.peek(parent);
      if (!matchesBaseline(data?.entries.find(item => item.name === name), item.baseline)) parents.add(parent);
    }
    if (parents.size) return session.change(pane, { parents, roots: new Set(), editor: true });
  }
  let editorBaseline = null;
  async function refreshEditor() {
    // Keep the last confirmed snapshot on a transient editor refresh failure,
    // but do not act on it while the remote metadata is being checked.
    editorBaseline ??= state;
    publish({ refreshing: true });
    const pending = state;
    // Retry a transient list failure once, never a superseded request or the upload itself.
    for (let attempt = 0; attempt < 2; attempt++) {
      const refreshListing = navigate(state.path, { preserveSearch: true, preserveSelection: true, background: true, editor: true });
      const token = generation;
      const success = await refreshListing;
      if (token !== generation) return;
      if (success || state.status === 'error') { editorBaseline = null; return success; }
    }
    const confirmed = editorBaseline; editorBaseline = null;
    if (state === pending) { state = confirmed; notify(); }
    else publish({ refreshing: false });
    loadedAt = 0;
    return false;
  }
  function up() { return navigate(remoteParent(state.path || '/')); }
  function applyMutationResult(name) { return afterCreate({ name }); }
  async function reveal(names) {
    const target = names[0];
    const currentQuery = state.searchOpen ? state.searchText : state.filter; const clearsFilter = currentQuery !== '' && !remoteNameMatches(target, currentQuery);
    if (clearsFilter) cancelFilterTimer();
    else if (state.searchOpen && state.searchText !== state.filter) { cancelFilterTimer(); commitFilter(state.searchText); }
    const work = navigate(state.path, { force: true, preserveSearch: !clearsFilter, preserveSelection: true, revealName: target });
    const token = generation;
    if (!await work || token !== generation) return false;
    const visible = names.filter(name => indexes.has(name));
    if (visible.length > 1 || visible[0] !== target) selectNames(visible, visible[0]);
    return visible.length > 0;
  }
  function rewriteTreePaths(rewrite) {
    // Rewrite once against the original paths, even for a -> b, b -> c.
    // Listings under both names are invalidated below, never copied across.
    history = history.map(rewrite);
    state = { ...state, recentPaths: [...new Set(state.recentPaths.map(rewrite))] };
    const paths = Array.from(expanded, rewrite);
    expanded.clear();
    for (const path of paths) expanded.add(path);
  }
  function pruneHistory(removed) {
    const keep = path => {
      for (let dir = path; dir && dir !== '/'; dir = remoteParent(dir)) if (removed.has(dir)) return false;
      return true;
    };
    historyIndex = history.slice(0, historyIndex + 1).filter(keep).length - 1;
    history = history.filter(keep);
    state = { ...state, recentPaths: state.recentPaths.filter(keep) };
  }
  // Invalidate tree tasks by identity (a replacement may already be loading when
  // the old task settles). Only reload the current table or a visible tree parent.
  async function changed(change, matches, source) {
    const { parents, removed, relocations, names, editor, operation } = change;
    const rewrite = path => {
      if (relocations?.size) for (let root = path; root && root !== '/'; root = remoteParent(root)) {
        if (relocations.has(root)) return relocations.get(root) + path.slice(root.length);
      }
      return path;
    };
    if (safeRequest && matches(safeRequest.path)) cancelSafe();
    const current = state.path;
    const reload = operation
      ? state.treeItems.filter(row => row.expanded && matches(row.path) && (loaded.has(row.path) || loading.has(row.path))).map(row => rewrite(row.path))
      : [...parents].filter(path => (loaded.has(path) && expanded.has(path)) || loading.has(path));
    for (const [path, task] of loading) if (matches(path)) { task.release(); loading.delete(path); }
    if (editor && parents.has(current) && state.status === 'ready' && (!state.refreshing || editorBaseline)) return refreshEditor();
    for (const path of loaded) if (matches(path)) loaded.delete(path);
    if (relocations?.size) rewriteTreePaths(rewrite);
    if (removed) pruneHistory(removed);
    for (const path of expanded) if (removed?.has(path)) expanded.delete(path);
    for (const links of [ancestorLinks, listedLinks]) {
      for (const [path, children] of links) {
        if (matches(path)) links.delete(path);
        else if (removed) for (const child of children) if (removed.has(child)) children.delete(child);
      }
    }
    treeDirty = true;
    const nextPath = rewrite(current);
    if (operation) {
      // A move may change several expanded branches in the same pane as the
      // table. The table supplies its own listing; other panes share reads.
      const updateTable = state.status !== 'idle' && (matches(current) || matches(request?.path));
      const paths = new Set(reload);
      if (updateTable) paths.delete(nextPath);
      else if (current) addAncestorChain(current);
      let table = true;
      if (current !== nextPath) table = navigate(nextPath, { preserveSearch: true, preserveSelection: true });
      else if (updateTable) table = source && names?.length && parents.has(current) ? reveal(names) : refresh();
      else publish({});
      const [success] = await Promise.all([table, reloadTree(paths)]);
      return success;
    }
    if (current !== nextPath) return navigate(nextPath, { preserveSearch: true, preserveSelection: true });
    if (removed) {
      let next = current;
      for (let path = current; path && path !== '/'; path = remoteParent(path)) if (removed.has(path)) next = remoteParent(path);
      if (current !== next) return navigate(next);
    }
    if (state.status !== 'idle' && (matches(current) || matches(request?.path))) {
      if (source && names?.length && parents.has(current)) return reveal(names);
      return refresh();
    }
    if (current) addAncestorChain(current);
    if (!editor) {
      const parent = reload.find(path => !removed?.has(path));
      if (parent) return loadTreeDirectory(parent);
    }
    publish({});
    return true;
  }
  async function afterCreate({ dir, name } = {}) {
    if (!active || !name) return false;
    return afterUpload({ dir, roots: [name] });
  }
  async function afterUpload({ dir, roots = [] } = {}) {
    if (!active || disposed) return false;
    const target = String(dir || state.path || '/');
    const names = Array.from(new Set((Array.isArray(roots) ? roots : []).map(String).filter(name => name && !name.includes('/'))));
    const paths = names.length ? names.map(name => joinRemotePath(target, name)) : [target];
    return session.change(pane, { parents: new Set([target]), roots: new Set(paths), names });
  }
  async function afterRename({ dir, oldName, newName } = {}) {
    if (!active || disposed || !dir || !oldName || !newName) return false;
    const parent = String(dir); const fromName = String(oldName); const toName = String(newName);
    const oldPath = joinRemotePath(parent, fromName); const newPath = joinRemotePath(parent, toName);
    return session.change(pane, { parents: new Set([parent]), roots: new Set([oldPath, newPath]), relocations: new Map([[oldPath, newPath]]), names: [toName] });
  }
  async function afterFileOperation(job, result) {
    if (!active || disposed || !job?.dir || !['move', 'rename', 'chmod'].includes(job.kind)) return false;
    const dir = resolveRemotePath(job.dir);
    const parents = new Set([dir]), roots = new Set(), relocations = new Map(), names = [];
    const move = job.kind === 'move', rename = job.kind === 'rename';
    // The drop target may be a symlink. Invalidate both the requested alias
    // and the canonical destination returned by the host.
    if (move && job.destination) parents.add(resolveRemotePath(job.destination));
    const destination = move && (result?.destination || job.destination);
    const target = destination ? resolveRemotePath(destination) : dir;
    parents.add(target);
    const validName = name => typeof name === 'string' && name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
    const invalidateName = name => {
      if (validName(name)) for (const parent of parents) roots.add(joinRemotePath(parent, name));
    };
    if (Array.isArray(job.names)) job.names.forEach(invalidateName);
    for (const item of Array.isArray(result?.items) ? result.items : []) {
      const oldName = item?.oldName ?? item?.name;
      const newName = rename ? item?.newName : oldName;
      invalidateName(oldName);
      if (rename) invalidateName(newName);
      const committed = (rename && item?.status === 'renamed') || (move && destination && item?.status === 'moved');
      if (!committed || !validName(oldName) || !validName(newName)) continue;
      relocations.set(joinRemotePath(dir, oldName), joinRemotePath(target, newName));
      if (rename) names.push(newName);
    }
    return session.change(pane, { parents, roots, relocations, names, operation: true });
  }
  async function afterDelete({ targets = [], result } = {}) {
    if (!active || disposed) return false;
    const removed = new Set(Array.isArray(result && result.deleted) ? result.deleted : []);
    const roots = new Set([...targets, ...removed]);
    const parents = new Set(Array.from(roots, remoteParent));
    if (!parents.size) parents.add(state.path);
    return session.change(pane, { parents, roots, removed });
  }
  function selectNames(names, activeName) {
    if (!state.data) return;
    publish({ selectedNames: Array.from(new Set(names)).filter(name => indexes.has(name)), activeName: indexes.has(activeName) ? activeName : null });
  }
  function clickEntry(entry, { toggle = false, range = false } = {}) {
    if (!state.data || !entry) return; const entries = state.visibleEntries; if (!indexes.has(entry.name)) return; const names = state.selectedNames.slice(); const currentActive = state.activeName;
    if (range && currentActive) { const a = state.activeIndex, b = indexes.get(entry.name); if (a >= 0 && b >= 0) { const slice = entries.slice(Math.min(a, b), Math.max(a, b) + 1).map(item => item.name); return selectNames(toggle ? names.concat(slice) : slice, entry.name); } }
    if (toggle) { const exists = names.includes(entry.name); return selectNames(exists ? names.filter(name => name !== entry.name) : names.concat(entry.name), entry.name); }
    // A double click fires two click events before dblclick. Do not redraw the same selection twice.
    if (currentActive === entry.name && names.length === 1 && names[0] === entry.name) return;
    publish({ selectedNames: [entry.name], activeName: entry.name });
  }
  function keyboardMove(index, key, count) {
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return null; if (!count) return null;
    if (key === 'Home') return 0; if (key === 'End') return count - 1; return Math.max(0, Math.min(count - 1, index + (key === 'ArrowDown' ? 1 : -1)));
  }
  function detach() {
    active = false; generation += 1; cancelFilterTimer(); cancelParent();
    cancelSafe();
    request?.release(); request = null;
    for (const task of loading.values()) task.release();
    loading.clear(); session.detach(pane);
    if (CONTROLLERS.get(controllerKey)?.controller === controller) CONTROLLERS.delete(controllerKey);
  }
  function disconnect(reason) {
    detach();
    ancestorLinks.clear(); listedLinks.clear(); loaded.clear(); history = []; historyIndex = -1; treeDirty = true;
    publish({ status: 'error', path: '', data: null, recentPaths: [], selectedNames: [], activeName: null, inputPath: '', refreshing: false, partial: false,
      error: { code: 'NOT_CONNECTED', message: reason || t("SSH 连接已断开") }, disconnected: true, searchOpen: false, searchText: '', filter: '' });
  }
  function invalidate(reason) { if (active) for (const other of [...session.panes]) other.disconnect(reason); }
  function ensureLoaded() { if (active && !safeRequest && state.status === 'idle') return navigate(''); return Promise.resolve(); }
  function dispose() { if (active) detach(); disposed = true; listeners.clear(); }
  const controller = {
    isActive: () => active && !disposed,
    getSnapshot: () => state, subscribe(listener) { listeners.add(listener); listener(state); return () => listeners.delete(listener); },
    back: () => visitHistory(state.status === 'error' ? historyIndex : historyIndex - 1),
    forward: () => visitHistory(historyIndex + 1),
    navigateSafe, setShowHidden, afterFileOperation,
    ensureLoaded, navigate, refresh, revalidate, prefetch, setPrefetchEnabled, afterEditorSync, up, toggleTree, toggleSort, setLocale, openSearch, closeSearch, submitSearch, setSearchText, blurSearch, applyMutationResult, afterCreate, afterUpload, afterRename, afterDelete, clickEntry, keyboardMove, selectNames, setInput(value) { if (active) publish({ inputPath: String(value ?? '') }); }, invalidate, dispose,
    visibleEntries() { return state.visibleEntries.slice(); },
    selectedEntries() {
      const { selectedNames, visibleEntries } = state;
      if (!selectedNames.length) return [];
      if (selectedNames.length * 4 < visibleEntries.length) {
        return selectedNames.map(name => indexes.get(name)).filter(index => index !== undefined)
          .sort((a, b) => a - b).map(index => visibleEntries[index]);
      }
      const selected = new Set(selectedNames);
      return visibleEntries.filter(entry => selected.has(entry.name));
    },
  }; return controller;
}

export { editorSyncState, editorCleanupPending, editorStatusIcon, matchesBaseline, remoteSize };
