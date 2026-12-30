/** FILE-14 conflict decision dialog shared by uploads and failed-transfer retries. It only presents the live preview; the caller performs every mutation after an explicit choice. */

import { getLanguage, t } from './i18n.js';

// Acknowledgment belongs to the current operation, never to the tab or the host.
export function useProductionCheck(R, h, operation) {
  const [confirmed, setConfirmed] = R.useState(null);
  const blocked = !!operation && confirmed !== operation;
  const control = operation ? h('label', { className: 'xd-production-check' },
    h('input', { type: 'checkbox', checked: !blocked, onChange: event => setConfirmed(event.target.checked ? operation : null) }),
    t('我已核对生产环境的服务器和目标路径')) : null;
  return { blocked, control };
}

// Sorting needs an explicit locale. A single file is “File”, unlike the “Files” tool tab.
export const FILE_TYPE_LABELS = {
  zh: { directory: '文件夹', file: '文件', symlink: '链接', broken: '失效链接' },
  en: { directory: 'Folder', file: 'File', symlink: 'Link', broken: 'Broken link' },
};

export function transferKindLabel(kind) {
  if (kind === 'file') return FILE_TYPE_LABELS[getLanguage() === 'en' ? 'en' : 'zh'].file;
  if (kind === 'directory') return t("文件夹");
  if (kind === 'symlink') return t("符号链接");
  return kind === undefined || kind === null || kind === '' ? t("未知类型") : t("其他类型（{0}）", String(kind));
}

export function conflictActionLabel(action) {
  if (action === 'replace') return t("覆盖同名文件");
  if (action === 'merge') return t("合并同名文件夹");
  if (action === 'mismatch') return t("类型不符");
  return t("未知冲突");
}

export function summarizeConflicts(conflicts) {
  const counts = { replace: 0, merge: 0, mismatch: 0, other: 0, total: Array.isArray(conflicts) ? conflicts.length : 0 };
  for (const item of Array.from(conflicts || [])) { if (item && Object.hasOwn(counts, item.action) && item.action !== 'total') counts[item.action] += 1; else counts.other += 1; }
  return counts;
}

export function conflictImpactText(action) {
  if (action === 'replace') return t("同名文件：选择“覆盖”会替换目标旧内容；选择“跳过”会保留目标旧内容。");
  if (action === 'merge') return t("同名文件夹：覆盖与跳过都会合并，只写入本次项目并保留目标独有内容；不会清空整个文件夹。");
  if (action === 'mismatch') return t("类型不符：文件与文件夹类型不一致，本次该项将明确失败；绝不替换或删除目标，其他项目不受影响。");
  return t("此项冲突类型未知，不会把它当作可安全覆盖的项目。");
}

export function ConflictDialog({ h, R, conflicts, direction = 'upload', remoteDir = '', destinationDir = '', retry = false, contextNotice = null, onChoose, onCancel }) {
  // The live preview owns these paths. Older retry snapshots may only carry a direction; an absent destination is never invented here.
  const items = Array.from(conflicts || []); const counts = summarizeConflicts(items); const upload = direction !== 'download';
  const check = useProductionCheck(R, h, upload && contextNotice ? conflicts : null);
  const dialogRef = R.useRef(null); const primaryRef = R.useRef(null); const chosenRef = R.useRef(false);
  const cancelRef = R.useRef(onCancel); cancelRef.current = onCancel; const chooseRef = R.useRef(onChoose); chooseRef.current = onChoose;
  R.useEffect(() => {
    const previous = typeof document !== 'undefined' ? document.activeElement : null;
    try { primaryRef.current?.focus?.({ preventScroll: true }); } catch { primaryRef.current?.focus?.(); }
    const onKey = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelRef.current?.(); return; }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const buttons = Array.from(dialogRef.current.querySelectorAll('button:not(:disabled),input:not(:disabled)')); if (!buttons.length) return;
      const first = buttons[0], last = buttons[buttons.length - 1], active = document.activeElement;
      if (event.shiftKey && (active === first || !dialogRef.current.contains(active))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (active === last || !dialogRef.current.contains(active))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); if (previous && previous.isConnected && !previous.disabled) { try { previous.focus({ preventScroll: true }); } catch { /* focus restoration is best effort */ } } };
  }, []);
  if (!items.length) return null;
  const choose = policy => { if (chosenRef.current || (policy === 'overwrite' && check.blocked)) return; chosenRef.current = true; chooseRef.current?.(policy); };
  const cancel = () => { if (chosenRef.current) return; chosenRef.current = true; cancelRef.current?.(); };
  const location = upload ? (remoteDir ? t("远端目录「{0}」", remoteDir) : t("远端目标目录")) : (destinationDir ? t("本机目录「{0}」", destinationDir) : t("下载目标位置"));
  const sourceRole = upload ? t("本次上传来源") : t("远端来源"); const targetRole = upload ? t("远端目标") : t("本机目标");
  const description = retry
    ? t("重试前已重新读取当前目标，以下是最新的冲突。选择后才开始重试；取消不会修改目标，也不会重启原任务。")
    : t("{0}已有与本次{1}同名的项目。进入决策前尚未覆盖、合并或跳过任何目标，也尚未写入{1}内容。", location, upload ? t("上传") : t("下载"));
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay xd-conflict-overlay', 'data-conflict-direction': direction, 'data-conflict-retry': retry ? 'true' : 'false', onMouseDown: event => { if (event.target === event.currentTarget) cancel(); } },
    h('div', { ref: dialogRef, className: 'sd-dialog small xd-file-dialog xd-transfer-conflict-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'xd-conflict-title', 'aria-describedby': contextNotice ? 'xd-conflict-notice xd-conflict-desc' : 'xd-conflict-desc', onKeyDown: event => event.stopPropagation() },
      h('header', { className: 'sd-dialog-head' }, h('div', null, h('span', { id: 'xd-conflict-title' }, retry ? t("重试前再次检查：发现同名冲突") : t("发现同名项目：选择处理方式"))), h('button', { type: 'button', className: 'sd-iconbtn xd-conflict-close', 'aria-label': t("取消并关闭冲突决策"), onClick: cancel }, '✕')),
      h('div', { className: 'sd-dialog-body xd-file-dialog-body' },
        contextNotice && h('div', { id: 'xd-conflict-notice' }, contextNotice),
        h('p', { id: 'xd-conflict-desc', className: 'xd-dialog-desc' }, description),
        h('p', { className: 'xd-conflict-summary', 'aria-label': t("冲突摘要") }, t("共 {0} 项冲突：覆盖同名文件 {1} 项 · 合并同名文件夹 {2} 项 · 类型不符 {3} 项{4}。", counts.total, counts.replace, counts.merge, counts.mismatch, counts.other ? t(" · 其他 {0} 项", counts.other) : '')),
        h('ul', { className: 'xd-conflict-list', 'aria-label': t("逐项冲突与类型") }, items.map((item, index) => {
          const action = item && item.action; const path = (item && item.path) || t("未命名项目"); const sourceKind = transferKindLabel(item && item.sourceKind); const targetKind = transferKindLabel(item && item.targetKind);
          return h('li', { key: String(index) + ':' + path, 'data-conflict-action': String(action || 'unknown'), 'data-conflict-path': path },
            h('div', { className: 'xd-conflict-item-head' }, h('code', { className: 'xd-conflict-path' }, path), h('span', { className: 'xd-conflict-badge xd-conflict-badge-' + String(action || 'unknown') }, conflictActionLabel(action))),
            h('div', { className: 'xd-conflict-kinds' }, t("{0}：{1} → {2}：{3}", sourceRole, sourceKind, targetRole, targetKind)),
            h('div', { className: 'xd-conflict-impact' }, conflictImpactText(action)));
        })),
        h('p', { className: 'xd-dialog-hint xd-conflict-matrix' }, t("覆盖：替换同名文件；跳过：保留同名文件旧版；两种继续方式都会合并同名文件夹并保留目标独有内容。类型不符在两种方式下都会失败且不替换目标。取消：不写入、不入队、不重试。")),
        check.control || h('p', { className: 'xd-dialog-hint' }, t("默认焦点在“覆盖并继续”；按 Esc、点遮罩或“取消”会取消本次操作，而不是确认覆盖。"))),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions xd-conflict-actions' },
        h('button', { ref: check.control ? primaryRef : null, type: 'button', className: 'sd-btn ghost xd-conflict-cancel', onClick: cancel }, t("取消")),
        h('button', { type: 'button', className: 'sd-btn xd-conflict-skip', title: t("跳过策略：保留同名文件；同名文件夹仍合并；类型不符项失败不替换目标"), onClick: () => choose('skip') }, t("跳过同名文件并继续")),
        h('button', { ref: check.control ? null : primaryRef, disabled: check.blocked, type: 'button', className: 'sd-btn primary xd-conflict-overwrite', title: t("覆盖策略：替换同名文件；同名文件夹合并；类型不符项失败不替换目标"), onClick: () => choose('overwrite') }, t("覆盖并继续")))));
}
