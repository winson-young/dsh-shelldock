import { t } from './i18n.js';

// The displayed name alone cannot distinguish reconnects, identical hosts or two panes.
export function sameInputTarget(a, b) {
  return Boolean(a && b && a.writer && a.writer === b.writer && a.terminalId &&
    a.terminalId === b.terminalId && a.sessionId === b.sessionId && a.hostId === b.hostId &&
    a.paneId === b.paneId && a.destination === b.destination && a.role === b.role);
}

export function inspectInput(value) {
  if (typeof value !== 'string' || !value) return null;
  const text = value.replace(/\r\n?|[\u2028\u2029]/g, '\n');
  // Never pass escape sequences (including bracketed-paste terminators) to the PTY.
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)) return null;
  return { text, multiline: text.includes('\n'), lines: text.split('\n').length };
}

function InputPreview({ h, R, request, close, stale }) {
  const ref = R.useRef(null);
  R.useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    dialog.querySelector('button').focus();
    return () => dialog.close();
  }, []);
  const { kind, target, input } = request;
  const title = kind === 'draft' ? t('预览多行草稿') : kind === 'shell' ? t('预览终端粘贴') : t('确认发送多行命令');
  return h('dialog', { ref, className: 'xd-input-preview', 'aria-label': title,
    onCancel: e => { e.preventDefault(); close(false); } },
    h('h3', null, title), h('p', null, target.destination),
    h('pre', { tabIndex: 0, dir: 'ltr' }, input.text),
    h('p', { role: 'status' }, stale ? t('目标已变化，已停止发送。') :
      t('{0} 行', input.lines) + ' · ' + (kind === 'draft' ? t('只放入草稿，不执行。') :
        kind === 'shell' && input.text.endsWith('\n') ? t('末尾包含换行，粘贴后可能立即执行。') : t('确认后内容会发往上方 Shell，可能立即执行。'))),
    h('footer', null, h('button', { type: 'button', className: 'sd-btn ghost', onClick: () => close(false) }, t('取消')),
      h('button', { type: 'button', className: 'sd-btn', disabled: stale, onClick: () => close(true) },
        kind === 'draft' ? t('放入草稿') : kind === 'shell' ? t('确认粘贴') : t('确认发送'))));
}

export function useInputReview({ h, R, target, writer, notify }) {
  const current = R.useRef(null);
  const [request, setRequest] = R.useState(null);
  R.useLayoutEffect(() => {
    current.current = target;
    return () => { current.current = null; };
  });
  const valid = snapshot => Boolean(snapshot && snapshot.writer === writer.current && sameInputTarget(snapshot, current.current));
  const review = (value, kind, accept, restore) => {
    if (!value || !valid(target)) return;
    const input = inspectInput(value);
    if (!input) { notify?.(t('输入含有不安全的控制字符，已阻止。'), 'error'); return; }
    const guard = () => valid(target);
    if (!input.multiline && !(kind === 'shell' && input.text.includes('\t'))) return accept(input.text, guard);
    setRequest({ target, input, kind, accept, restore, guard });
  };
  const close = confirm => {
    setRequest(null);
    if (!request.guard()) return;
    if (confirm) request.accept(request.input.text, request.guard);
    else request.restore?.();
  };
  return { review, preview: request && h(InputPreview, { h, R, request, close, stale: !valid(request.target) }) };
}
