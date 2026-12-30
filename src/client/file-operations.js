/** SFTP operations: inspect first, then commit the exact reviewed request once. */
import { hostMessage, t } from './i18n.js';
import { joinRemotePath, remoteEntryNameError } from './file-browser-model.js';
import { transferKindLabel, useProductionCheck } from './transfer-dialog.js';

const routes = { move: '/files/move', chmod: '/files/chmod', rename: '/files/rename-many' };
const defaults = { prefix: '', suffix: '', find: '', replace: '', numbered: false };
const octal = mode => (mode & 0o7777).toString(8).padStart(4, '0');
const message = error => hostMessage(error.rawMessage || error.message || String(error));

// Never enable a commit for a reordered, incomplete or unrelated preview.
function matchesRequest(data, kind, request) {
  if (!data?.ok) return false;
  if (kind === 'chmod') return Number.isInteger(data.mode) && data.mode >= 0 && ['file', 'directory'].includes(data.type);
  const move = kind === 'move';
  if (move && !data.destination?.startsWith('/')) return false;
  const expected = move ? request.names : request.changes;
  return Array.isArray(data.items) && data.items.length === expected.length && data.items.every((item, index) =>
    move ? item?.name === expected[index] : item?.oldName === expected[index].oldName && item.newName === expected[index].newName);
}

export function renameRows(names, rules, edits) {
  const counts = new Map();
  const rows = names.map((oldName, i) => {
    // Both sides are literals: '$&' must not become the matched substring.
    const name = rules.find ? oldName.split(rules.find).join(rules.replace) : oldName;
    const dot = name.lastIndexOf('.');
    const end = dot > 0 ? dot : name.length;
    const number = rules.numbered ? '-' + String(i + 1).padStart(String(names.length).length, '0') : '';
    const generated = rules.prefix + name.slice(0, end) + rules.suffix + number + name.slice(end);
    const newName = edits.get(oldName) ?? generated;
    counts.set(newName, (counts.get(newName) || 0) + 1);
    return { oldName, newName };
  });
  return rows.map(row => ({ ...row, error: remoteEntryNameError(row.newName) ||
    (counts.get(row.newName) > 1 ? t('新名称重复') : '') }));
}

function renameEditor(h, rows, rules, edits, change, items) {
  const reviewed = new Map(items?.map(item => [item.oldName, item]));
  const field = (key, label) => h('label', { className: 'xd-dialog-field' }, label,
    h('input', { className: 'sd-input', 'aria-label': label, spellCheck: false, maxLength: 255, value: rules[key],
      onChange: e => change({ ...rules, [key]: e.target.value }, edits) }));
  return h('div', { className: 'xd-op-rename' },
    h('div', { className: 'xd-op-fields' }, field('prefix', t('前缀')), field('suffix', t('后缀')),
      field('find', t('查找文字')), field('replace', t('替换为'))),
    h('label', { className: 'xd-op-sequence' }, h('input', { type: 'checkbox', checked: rules.numbered,
      onChange: e => change({ ...rules, numbered: e.target.checked }, edits) }), t('追加序号（从 1 开始）')),
    h('p', { className: 'xd-dialog-hint' }, t('先替换名称中的全部匹配文字，再在最后一个扩展名前插入后缀和序号。可逐项修改，手动输入优先。')),
    edits.size > 0 && h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => change(rules, new Map()) }, t('重置手动修改')),
    h('ul', { className: 'xd-op-list', 'aria-label': t('改名预览') }, rows.map(({ oldName, newName, error }) => {
      const item = reviewed.get(oldName);
      const issue = error || (item?.status === 'blocked' && (hostMessage(item.reason) || t('不可改名')));
      return h('li', { key: oldName, 'data-status': item?.status },
        h('code', null, oldName),
        h('input', { className: 'sd-input', value: newName, maxLength: 255, spellCheck: false, 'aria-label': t('「{0}」的新名称', oldName),
          'aria-invalid': !!issue, onChange: e => change(rules, new Map(edits).set(oldName, e.target.value)) }),
        issue ? h('span', { className: 'xd-op-reason' }, issue) : oldName === newName ? h('small', null, t('名称未变')) :
          item?.status === 'ready' && h('small', null, t('可改名')));
    })));
}

function permissions(h, current, mode, update) {
  const groups = [t('所有者'), t('用户组'), t('其他用户')];
  const rights = [t('读取'), t('写入'), t('执行')];
  return h('div', null,
    h('p', { className: 'xd-op-mode' }, t('当前权限：{0} → 新权限：{1}', octal(current.mode), octal((current.mode & 0o7000) | mode))),
    h('table', { className: 'xd-op-bits', 'aria-label': t('权限') },
      h('thead', null, h('tr', null, h('th', null, transferKindLabel(current.type)), ...rights.map(right => h('th', { key: right, scope: 'col' }, right)))),
      h('tbody', null, groups.map((group, i) => h('tr', { key: group }, h('th', { scope: 'row' }, group),
        ...rights.map((right, j) => {
          const bit = 0o400 >> (3 * i + j);
          return h('td', { key: right }, h('input', { type: 'checkbox', 'aria-label': group + ' · ' + right,
            checked: !!(mode & bit), onChange: () => update(mode ^ bit) }));
        }))))),
    h('p', { className: 'xd-dialog-hint' }, t('仅修改此项，保留 setuid、setgid 和 sticky 位。不会递归更改目录内容，也不会跟随符号链接。')));
}

function itemList(h, items) {
  const labels = { ready: t('可移动'), merge: t('将合并'), conflict: t('文件同名'), blocked: t('无法操作'),
    moved: t('已移动'), renamed: t('已改名'), skipped: t('已跳过'), partial: t('部分完成'), failed: t('失败') };
  return h('ul', { className: 'xd-op-list', 'aria-label': t('逐项明细') }, items.map(item => {
    const { name, type, targetType, status, reason, moved, skipped, failed } = item;
    return h('li', { key: name ?? item.oldName, 'data-status': status },
      h('code', null, name ?? item.oldName + ' → ' + item.newName),
      status && h('strong', null, labels[status]),
      type && h('small', null, transferKindLabel(type), targetType && ' → ' + transferKindLabel(targetType)),
      [moved, skipped, failed].some(Number.isInteger) && h('small', null, t('已移动 {0} · 跳过 {1} · 失败 {2}', moved || 0, skipped || 0, failed || 0)),
      reason && h('span', { className: 'xd-op-reason' }, hostMessage(reason)));
  }));
}

function useDialogFocus(R, dismiss, phase) {
  const dialog = R.useRef(null);
  const cancel = R.useRef(dismiss); cancel.current = dismiss;
  R.useEffect(() => {
    const root = dialog.current, doc = root?.ownerDocument;
    if (!doc) return;
    const previous = doc.activeElement;
    function onKey(event) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel.current(); return; }
      if (event.key !== 'Tab') return;
      const controls = root.querySelectorAll('button:enabled,input:enabled');
      const first = controls[0], last = controls[controls.length - 1];
      if (!first || !root.contains(doc.activeElement) || doc.activeElement === root || doc.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault(); ((event.shiftKey ? last : first) || root).focus();
      }
    }
    doc.addEventListener('keydown', onKey, true);
    return () => {
      doc.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected && !previous.disabled) previous.focus?.({ preventScroll: true });
    };
  }, []);
  R.useEffect(() => {
    const root = dialog.current;
    if (root && (root === root.ownerDocument.activeElement || !root.contains(root.ownerDocument.activeElement))) {
      (root.querySelector('input.sd-input:enabled, .xd-op-cancel:enabled') || root).focus({ preventScroll: true });
    }
  }, [phase]);
  return dialog;
}

export function FileOperations({ h, R, api, sessionId, job, environmentKey, environment, sessionName, onClose, onFinish }) {
  const { kind, names, dir } = job;
  const chmod = kind === 'chmod', move = kind === 'move', rename = kind === 'rename';
  const title = chmod ? t('修改权限') : move ? t('移动项目') : t('批量改名');
  const [destination, setDestination] = R.useState(job.destination || '');
  const [rules, setRules] = R.useState(defaults), [edits, setEdits] = R.useState(new Map());
  const [phase, setPhase] = R.useState('edit'), [plan, setPlan] = R.useState(null);
  const [result, setResult] = R.useState(null), [errors, setErrors] = R.useState({});
  const guard = R.useRef({ closed: false, busy: '', plan: null }).current;
  const reading = phase === 'reading', writing = phase === 'writing', busy = reading || writing;
  const tooMany = names.length > (chmod ? 1 : 128);
  const rows = rename && !tooMany ? renameRows(names, rules, edits) : [];
  const changes = rows.filter(row => row.newName !== row.oldName).map(({ oldName, newName }) => ({ oldName, newName }));
  const canRead = !tooMany && names.length > 0 && (move ? destination.startsWith('/') : chmod || (changes.length > 0 && !rows.some(row => row.error)));
  const items = plan?.data.items || [];
  const conflicts = move && items.some(item => item.status === 'merge' || item.status === 'conflict');
  const canWrite = plan && plan.request.sessionId === sessionId && plan.job === job && (chmod ? plan.mode !== (plan.data.mode & 0o777) :
    move ? items.some(item => ['ready', 'merge', 'conflict'].includes(item.status)) : items.every(item => item.status === 'ready'));
  const production = environmentKey === 'prod';
  const check = useProductionCheck(R, h, production && canWrite ? plan : null);
  const target = chmod ? joinRemotePath(dir, names[0]) : move ? result?.destination || plan?.data.destination || destination : dir;
  const dismiss = () => {
    if (guard.closed || guard.busy === 'writing') return;
    guard.closed = true; guard.reader?.abort(); onClose();
  };
  const dialog = useDialogFocus(R, dismiss, phase);
  function review(next) { guard.plan = next; setPlan(next); }
  function edit(change) {
    if (guard.closed || guard.busy || result) return;
    review(null); setErrors({}); change();
  }
  async function preview(keepErrors = false) {
    if (guard.closed || guard.busy || !canRead || result) return;
    const reader = guard.reader = new AbortController();
    guard.busy = 'reading'; setPhase('reading'); review(null);
    if (!keepErrors) setErrors({});
    const request = { sessionId, dir, ...(chmod ? { name: names[0] } : move ? { names, destination } : { changes }) };
    try {
      const data = await api(routes[kind], { method: 'POST', signal: reader.signal, body: move ? { ...request, policy: 'preview' } : request });
      if (guard.closed || reader.signal.aborted) return;
      if (chmod && data?.type === 'symlink') throw Error(t('不可修改符号链接的权限。'));
      if (!matchesRequest(data, kind, request) || !data.revision) {
        throw Error(t('预览不完整，请重新读取。'));
      }
      review({ job, request, data, mode: chmod ? data.mode & 0o777 : undefined });
    } catch (read) {
      if (!guard.closed && !reader.signal.aborted) setErrors(previous => ({ ...previous, read }));
    } finally {
      if (guard.reader === reader) {
        guard.reader = null; guard.busy = ''; if (!guard.closed) setPhase('edit');
      }
    }
  }
  R.useEffect(() => {
    guard.closed = false;
    if (chmod || (move && job.destination)) void preview();
    return () => {
      guard.closed = true;
      if (guard.reader) { guard.reader.abort(); guard.reader = null; guard.busy = ''; }
    };
  }, []);

  async function apply(policy) {
    // A ref protects the same event turn as well as the whole refresh, before React can disable buttons.
    if (guard.closed || guard.busy || !canWrite || plan !== guard.plan || check.blocked) return;
    guard.busy = 'writing'; setPhase('writing'); setErrors({});
    const body = { ...plan.request, revision: plan.data.revision, ...(move ? { policy } : chmod ? { mode: plan.mode } : {}) };
    let response = null; const issues = {};
    try {
      const data = await api(routes[kind], { method: 'POST', body });
      if (!matchesRequest(data, kind, body)) {
        throw Error(t('服务器未返回完整结果。'));
      }
      response = data;
    } catch (write) { issues.write = write; }
    try { await onFinish(move ? { ...job, destination: body.destination } : job, response); } catch (refresh) { issues.refresh = refresh; }
    if (guard.closed) return;
    guard.busy = ''; review(null); setErrors(issues); setResult(response); setPhase(response ? 'done' : 'edit');
    // Never infer a saved mode from a failed request. Re-read stat, without retrying the write.
    if (!response && chmod) await preview(true);
  }

  const button = (label, action, className, disabled = false) => h('button', { type: 'button', className: 'sd-btn ' + className, disabled, onClick: action }, label);
  const actions = [button(result ? t('关闭') : t('取消'), dismiss, 'ghost xd-op-cancel', writing)];
  if (!result && !tooMany) {
    if (!plan || !chmod && !canWrite) actions.push(button(chmod ? t('重新读取权限') : t('检查并预览'), () => preview(), 'primary xd-op-preview', busy || !canRead));
    if (plan && (chmod || canWrite)) {
      const disabled = busy || !canWrite || check.blocked;
      actions.push(button(chmod ? t('保存权限') : rename ? t('确认改名') : conflicts ? t('跳过同名文件并继续') : t('确认移动'),
        () => apply('skip'), 'primary xd-op-apply', disabled));
      if (conflicts) actions.push(button(t('覆盖并继续'), () => apply('overwrite'), 'danger xd-op-overwrite', disabled));
    }
  }
  const details = result ? result.items : plan?.data.items;
  const editor = chmod ? plan && permissions(h, plan.data, plan.mode, mode => review({ ...plan, mode })) :
    move ? h('label', { className: 'xd-dialog-field' }, t('目标目录（绝对路径）'),
      h('input', { className: 'sd-input xd-op-destination', spellCheck: false, maxLength: 4096, value: destination, placeholder: '/srv/data',
        onChange: e => edit(() => setDestination(e.target.value)) })) :
    renameEditor(h, rows, rules, edits, (rules, edits) => edit(() => { setRules(rules); setEdits(edits); }), details);
  return h('div', { className: 'sd-overlay2 xd-dialog-overlay', onMouseDown: e => { if (e.target === e.currentTarget) dismiss(); } },
    h('div', { ref: dialog, className: 'sd-dialog xd-file-dialog xd-op-dialog', role: 'dialog', tabIndex: -1, 'aria-modal': true,
      'aria-labelledby': 'xd-op-title', 'aria-describedby': 'xd-op-summary', 'data-kind': kind, 'data-phase': phase, onKeyDown: e => e.stopPropagation() },
      h('header', { className: 'sd-dialog-head' }, h('div', { id: 'xd-op-title' }, title),
        h('button', { className: 'sd-iconbtn', type: 'button', disabled: writing, 'aria-label': t('关闭{0}对话框', title), onClick: dismiss }, '✕')),
      h('div', { className: 'sd-dialog-body', 'aria-busy': busy },
        production && h('p', { className: 'xd-production-notice', 'data-environment': 'prod', title: t('环境：{0}', environment || t('生产环境')) },
          h('strong', null, t('生产环境')), sessionName && ' · ' + t('连接：{0}', sessionName), target && h('span', null, t('远端目标：{0}', target))),
        h('p', { id: 'xd-op-summary', className: 'xd-dialog-desc' }, chmod ? target : t('源目录：{0} · 已选 {1} 项', dir, names.length)),
        tooMany ? h('p', { className: 'xd-dialog-error', role: 'alert' }, chmod ? t('每次只能修改一项权限。') : t('一次最多处理 128 项，请分批选择。')) :
          !result && h('fieldset', { className: 'xd-op-editor', disabled: busy }, editor),
        move && target && (result || plan && target !== destination) && h('p', { className: 'xd-dialog-desc' }, t('远端目标：{0}', target)),
        !tooMany && (move || result && rename) && itemList(h, details || names.map(name => ({ name }))),
        conflicts && h('p', { className: 'xd-dialog-hint' }, t('同名文件夹都会合并。跳过保留双方的同名文件，覆盖用源文件替换目标文件。仅删除搬空的源目录，不替换同名链接或类型不符的项目。')),
        move && plan && items.some(item => item.status === 'blocked') && h('p', { className: 'xd-dialog-danger' }, t('无法操作的项目会留在原处，其余项目可继续移动。')),
        rename && plan && !canWrite && h('p', { className: 'xd-dialog-danger' }, t('请修正标出的名称，再重新检查。不会覆盖已有项目。')),
        result && h('p', { role: 'status', className: 'xd-op-result' }, chmod ? t('已保存权限：{0}', octal(result.mode)) :
          result.items.every(item => ['renamed', 'moved'].includes(item.status)) ? t('操作完成，共 {0} 项。', result.items.length) : t('部分项目未完成或已跳过。请核对逐项明细，已完成的操作不会回滚。')),
        errors.write && h('p', { role: 'alert', className: 'xd-dialog-error' }, t('未能确认操作结果：{0}。请核对远端状态，不会自动重试。', message(errors.write))),
        errors.refresh && h('p', { role: 'alert', className: 'xd-dialog-error' }, t('目录刷新失败：{0}', message(errors.refresh))),
        errors.read && h('p', { role: 'alert', className: 'xd-dialog-error' }, message(errors.read)),
        busy ? h('p', { role: 'status' }, reading ? t('正在读取远端状态…') : t('正在执行，请等待目录刷新…')) : check.control),
      h('footer', { className: 'sd-dialog-foot xd-dialog-actions' }, ...actions)));
}
