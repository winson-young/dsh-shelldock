import { hostMessage, t } from './i18n.js';
import { commandLabel as commandName } from './command-library.js';
import { inspectInput } from './input-review.js';
import { templateNames } from './command-template.js';
import { ParameterDialog, SendDialog } from './command-use.js';
import { eligible, memberKey, targetKey, groupKey, selectedTargets, validSnapshot, queueCommand } from './command-targets.js';

const CURRENT = { mode:'current' };
function TargetDialog({ h, R, request, roster, stale, onCancel, onAccept }) {
  const { targets, cmd, editable } = request;
  const ref = R.useRef(null);
  const [selected, setSelected] = R.useState(() => new Set(request.chosen.map(memberKey)));
  const [verified, setVerified] = R.useState(false);
  R.useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    dialog.querySelector('.xd-command-cancel').focus();
    return () => dialog.close();
  }, []);
  const chosen = targets.filter(item => selected.has(memberKey(item)));
  const production = Boolean(cmd) && chosen.some(item => item.environmentKey === 'prod');
  const mismatch = stale || (selected.size > 0 && (chosen.length !== selected.size || !validSnapshot(chosen, roster)));
  const disabled = !chosen.length || mismatch || (production && !verified);
  const toggle = key => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key); else next.add(key);
    setSelected(next); setVerified(false);
  };
  return h('dialog', { className:'xd-command-preview', ref, 'aria-labelledby':'xd-command-title',
    onCancel:event => { event.preventDefault(); onCancel(); }, onKeyDown:event => event.stopPropagation() },
    h('header', null, h('strong', { id:'xd-command-title' }, cmd ? t('发送到 {0} 个会话？', chosen.length) : t('选择会话')),
      cmd && h('span', { className:'xd-dim' }, commandName(cmd))),
    cmd && h('pre', { className:'xd-command-code', tabIndex:0, dir:'ltr', 'aria-label':t('命令预览') }, cmd.command),
    cmd && h('p', null, cmd.appendReturn ? t('末行也会回车，命令可能立即执行。') : t('之前各行仍会执行，末行不回车。')),
    h('div', { className:'xd-command-targets', role:'group', 'aria-label':t('目标会话') }, targets.map((item, index) => {
      const key = memberKey(item), available = validSnapshot([item], roster);
      return h('label', { key:key + ':' + index },
        editable && h('input', { type:'checkbox', checked:selected.has(key), disabled:!available, onChange:() => toggle(key) }),
        h('span', { className:'xd-target-dot', 'data-ready':available, 'aria-hidden':true }, '●'),
        h('span', null, h('strong', null, item.label), h('small', null, item.detail),
          !available && h('small', { className:'xd-command-stale' }, item.reason || t('会话或分屏已变更，请重新预览'))));
    })),
    cmd && (request.source.sensitive || chosen.some(item => item.sensitive)) && h('p', null, t('敏感模式：本批次不记入历史。')),
    production && h('label', { className:'xd-production-check' }, h('input', { type:'checkbox', checked:verified, onChange:event => setVerified(event.target.checked) }), t('我已核对生产环境的目标和命令')),
    h('footer', null, h('span', { role:'status' }, chosen.length > 64 ? t('一次最多发送到 64 个会话。') : mismatch ? t('执行目标已变化，请重新选择会话。') : t('已选 {0} / {1}', chosen.length, targets.length)),
      h('button', { type:'button', className:'sd-btn ghost xd-command-cancel', onClick:onCancel }, t('取消')),
      h('button', { type:'button', className:'sd-btn primary xd-command-confirm', disabled, onClick:event => { if (!disabled && !(event?.detail > 1)) onAccept(chosen); } }, cmd ? t('确认发送') : t('应用选择'))));
}

function receipt(h, result, close) {
  const { results, label } = result;
  const sent = results.filter(item => item.ok).length;
  const summary = sent === results.length ? t('已发送到 {0} 个会话。', sent) : t('已发送 {0} / {1}。请检查未成功的终端，勿整批重发。', sent, results.length);
  const lines = results.map(item => '[' + item.label + '] ' + (item.ok ? t('已发送到焦点分屏') : item.error || t('执行失败')) +
    (item.historyFailed ? ' · ' + t('命令已发送，本机历史未保存。') : '') + ' · ' + item.detail);
  return h('div', { className:'xd-result', role:'status' },
    h('div', { className:'xd-result-head' }, h('strong', null, label), h('span', null, summary),
      h('button', { type:'button', className:'sd-iconbtn', 'aria-label':t('关闭运行结果'), onClick:close }, '×')),
    h('pre', { className:'xd-output', tabIndex:0 }, lines.join('\n')));
}

// This state belongs to one open Commands page, never to a host, setting or saved draft.
export function CommandActions({ h, R, api, sessionId, terminalId, paneKey = 'primary', onInsert, onDraft, onEscape, render,
  commandSnapshot, commandTargets:roster = [] }) {
  const [selection, setSelection] = R.useState(CURRENT);
  const [preview, setPreview] = R.useState(null), [result, setResult] = R.useState(null);
  const [busy, setBusy] = R.useState(false), [error, setError] = R.useState('');
  const lock = R.useRef(false), pending = R.useRef(null), confirmed = R.useRef(null);
  const mounted = R.useRef(true), dialog = R.useRef(null);
  R.useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; pending.current?.(false); pending.current = null; };
  }, []);
  const source = roster.find(item => eligible(item) && item.sessionId === sessionId && item.terminalId === terminalId && item.paneId === paneKey);
  const chosen = selectedTargets(roster, selection, source);
  const multi = selection.mode !== 'current';
  const identity = JSON.stringify([source && targetKey(source), selection.mode, groupKey(chosen)]);
  const canRun = Boolean(source && validSnapshot(chosen, roster));
  const canBatch = Boolean(source);
  const label = !multi ? source && [source.label, source.detail].filter(Boolean).join(' · ') :
    selection.mode === 'all' ? t('全部 · {0} 个会话', chosen.length) : t('已选 · {0} 个会话', chosen.length);
  const change = value => { confirmed.current = null; setSelection(value); };
  R.useEffect(() => {
    if (confirmed.current !== identity) confirmed.current = null;
    if (selection.mode !== 'selected') return;
    const keys = selection.keys.filter(key => roster.some(item => memberKey(item) === key));
    if (keys.length !== selection.keys.length) change(keys.length ? { mode:'selected', keys } : CURRENT);
  }, [identity, selection, roster]);
  const open = request => { dialog.current = request; setPreview(request); };
  const cancel = () => { open(null); pending.current?.(false); pending.current = null; };
  const stale = Boolean(preview && preview.identity !== identity);
  const run = async (request, targets) => {
    if (lock.current || !mounted.current || request.identity !== identity || !validSnapshot(targets, roster)) return;
    const { cmd, once } = request;
    const finish = pending.current; pending.current = null;
    lock.current = true; open(null); setBusy(true); setError(''); setResult(null);
    let success = false;
    try {
      const { results } = await queueCommand({ api, command:cmd.command, appendReturn:cmd.appendReturn,
        source:request.source, chosen:targets, selection:once ? null : selection, snapshot:commandSnapshot, guard:() => mounted.current });
      success = results.every(item => item.ok);
      if (!mounted.current) return;
      setResult({ results, label:commandName(cmd) });
      confirmed.current = success && multi && !once ? identity : null;
      const current = commandSnapshot().current;
      if (success && current && targetKey(current) === targetKey(request.source)) onEscape?.();
    } catch (err) {
      confirmed.current = null;
      setError(err.rawMessage ? hostMessage(err.rawMessage) : err.message);
    } finally { lock.current = false; setBusy(false); finish?.(success); }
  };
  const use = (cmd, action, previous) => {
    const once = action === 'batch', draft = action === 'send';
    if (lock.current || dialog.current && dialog.current !== previous) return;
    if ((action === 'run' || draft) && !canRun || once && !canBatch) return;
    const input = inspectInput(cmd.command);
    if (!input || !input.text.trim() || input.text.length > 16384) { setError(t('草稿为空、过长或包含不安全的控制字符，未发送。')); cancel(); return; }
    setError('');
    cmd = { ...cmd, command:input.text.replace(/(?<!\n)\n+$/, ''), appendReturn:cmd.appendReturn !== false };
    const targets = previous?.targets || (once ? roster : chosen);
    const request = { cmd, action, identity, source, targets, once, editable:once, chosen:targets.filter(eligible) };
    if (cmd.template) {
      try {
        const names = templateNames(cmd.command);
        if (!names.length) throw new Error(t('请在模板中添加 {{参数名}}。'));
        open({ ...request, type:'params', names });
      } catch (err) { setError(err.message); }
      return;
    }
    open(null);
    if (action === 'insert') { if (!input.multiline) onInsert?.(input.text); return; }
    if (action === 'draft') { onDraft(input.text); return; }
    const production = targets.some(item => item.environmentKey === 'prod');
    const review = draft || input.multiline || cmd.expanded || production;
    if (once || multi && (review || confirmed.current !== identity)) open({ ...request, type:'batch' });
    else if (review) open({ ...request, type:'single', production, destination:label });
    else void run(request, targets);
  };
  const send = cmd => {
    if (!canRun || lock.current || pending.current || dialog.current) return Promise.resolve(false);
    return new Promise(resolve => { pending.current = resolve; use({ ...cmd, name:t('命令草稿') }, 'send'); });
  };
  const pick = () => open({ type:'pick', identity, targets:roster, editable:true, chosen:selection.mode === 'selected' ? chosen : [] });
  const accept = targets => {
    if (dialog.current !== preview || stale) return;
    if (preview.type === 'pick') { change({ mode:'selected', keys:targets.map(memberKey) }); cancel(); }
    else void run(preview, targets);
  };
  return h('div', { className:'xd-tool xd-commands' },
    h('div', { className:'xd-send-scope', 'data-multi':multi },
      h('label', null, t('发送到'), h('select', { className:'sd-input', 'aria-label':t('发送到'), value:selection.mode, disabled:busy || !source,
        onChange:event => event.target.value === 'selected' ? pick() : change({ mode:event.target.value }) },
        h('option', { value:'current' }, t('当前会话')), h('option', { value:'all' }, t('全部会话')),
        h('option', { value:'selected' }, t('选择会话…')))),
      h('button', { type:'button', className:'sd-btn ghost', onClick:pick, disabled:busy || !source, title:t('选择会话') },
        multi ? label : t('勾选…')),
      h('small', { title:label || '' }, chosen.length > 64 ? t('一次最多发送到 64 个会话。') : multi ? t('仅本页 · 只发送到已就绪终端') : label || t('无可用目标'))),
    render({ onUse:use, onSend:send, busy, canRun, canBatch, canInsert:typeof onInsert === 'function', canSend:canRun, targetLabel:label }),
    preview?.type === 'params' && h(ParameterDialog, { h, R, request:preview, stale:preview.action !== 'draft' && stale, onCancel:cancel,
      onAccept:command => { if (dialog.current === preview && (!stale || preview.action === 'draft')) use({ ...preview.cmd, command, template:false, expanded:true }, preview.action, preview); } }),
    preview?.type === 'single' && h(SendDialog, { h, R, request:preview, stale:stale || !canRun, onCancel:cancel, onAccept:() => accept(preview.targets) }),
    (preview?.type === 'batch' || preview?.type === 'pick') && h(TargetDialog, { h, R, request:preview, roster, stale, onCancel:cancel, onAccept:accept }),
    error && h('div', { className:'sd-banner error', role:'alert' }, error),
    result && receipt(h, result, () => setResult(null)));
}
