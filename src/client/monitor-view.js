/** The footer owns polling; only an explicit system information request starts a separate exec. */
import { hostMessage, t } from './i18n.js';
import { execDisabledNotice } from './tools.js';
import { appendSample } from './monitor-series.js';
import { allVisible } from './monitor-visibility.js';
import { dashboard, sectionPicker, systemInfo, rate, pct } from './monitor-dashboard.js';
import { InterfacePicker, projectNetwork, resolveInterfaces } from './monitor-network.js';
import { SystemDialog } from './monitor-system.js';
import { DiagnosticSummary } from './diagnostic-summary.js';

// The popup is a sibling of its trigger in tab order. Paint it in the top layer so
// the dock and the terminal never clip it, even when the host panel is resized.
function MonitorDetails({ h, R, trigger, setTrigger, picking, visibility, stale, label, children }) {
  const picker = R.useRef(null), toggle = R.useRef(null);
  const ref = R.useRef(null);
  R.useLayoutEffect(() => {
    const popup = ref.current;
    const root = trigger.closest('.sd-root');
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      const left = Math.max(bounds.left, 0) + 8;
      const right = Math.min(bounds.right, window.innerWidth) - 8;
      const width = Math.min(636, Math.max(0, right - left));
      const bottom = Math.min(anchor.top, window.innerHeight) - 6;
      popup.style.width = width + 'px';
      popup.style.left = Math.max(left, Math.min(anchor.left, right - width)) + 'px';
      popup.style.bottom = window.innerHeight - bottom + 'px';
      popup.style.maxHeight = Math.max(0, bottom - Math.max(0, bounds.top) - 8) + 'px';
    };
    const dismiss = event => {
      if (!popup.contains(event.target) && !trigger.contains(event.target)) setTrigger(null);
    };
    const escape = event => {
      if (event.key !== 'Escape') return;
      const menu = popup.querySelector('.xd-mon-nics details[open]');
      if (menu) { event.preventDefault(); event.stopPropagation(); menu.open = false; menu.querySelector('summary').focus(); return; }
      event.preventDefault(); event.stopPropagation();
      if (picker.current) {
        setTrigger({ trigger, picking: false }); toggle.current.focus(); return;
      }
      setTrigger(null); trigger.focus({ preventScroll: true });
    };
    place();
    popup.showPopover?.();
    popup.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(root); observer.observe(trigger);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
      document.removeEventListener('keydown', escape, true);
      if (popup.isConnected) popup.hidePopover?.();
    };
  }, [trigger, setTrigger]);
  R.useLayoutEffect(() => {
    if (picking) { ref.current.scrollTop = 0; picker.current.querySelector('input')?.focus(); }
  }, [picking]);
  return h('section', { ref, className: 'xd-monitor', popover: 'manual', role: 'dialog', tabIndex: -1, 'aria-label': label },
    h('div', { className: 'xd-monitor-heading' },
      h('strong', { 'data-stale': stale }, stale ? t('当前会话监控 · 非实时') : t('当前会话监控')),
      h('button', { ref: toggle, className: 'sd-btn ghost', type: 'button', 'aria-expanded': picking,
        onClick: () => setTrigger({ trigger, picking: !picking }) }, visibility.saving ? t('保存中…') : t('显示分区')),
      h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': t('关闭监控详情'), onClick: () => { setTrigger(null); trigger.focus({ preventScroll: true }); } },
        h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', 'aria-hidden': true },
          h('path', { d: 'M5 5l10 10M15 5L5 15', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' })))),
    picking && sectionPicker(h, visibility, picker),
    visibility.error && h('div', { className: 'xd-mon-pref-error', role: 'alert' },
      visibility.error === 'save' ? t('未能确认显示设置已保存。') : t('无法读取显示设置。'),
      h('button', { type: 'button', className: 'sd-btn ghost', onClick: visibility.refresh }, t('重新读取'))),
    children);
}

// Tab-owned cache keys are replaced on reconnect. Nothing persists in settings or storage.
const snapshots = new WeakMap();

export function MonitorPanel({ h, R, api, activeSession, record, reloadCatalog, settings, onStatus, onJump, onDiagnose, notify, compact = false, visibility = { visible: allVisible } }) {
  const [popup, setTrigger] = R.useState(null);
  const trigger = popup?.trigger;
  const [result, setResult] = R.useState(null);
  const sessionId = activeSession?.sessionId;
  const hostId = activeSession?.hostId;
  const connected = activeSession?.status === 'connected' && Boolean(sessionId);
  const disabled = connected && activeSession.execEnabled !== true;
  const tabCache = activeSession?.screenCache;
  const [anchor] = R.useState({ current: null });
  const interval = Number(settings['monitor.refreshMs']) || 2000;
  R.useEffect(() => {
    setResult(null);
    // A system dialog belongs to the session that opened it, not the next active tab.
    if (popup?.system && (popup.system !== sessionId || popup.hostId !== hostId || !connected || disabled)) setTrigger(null);
    if (popup?.summary && (popup.sessionId !== sessionId || popup.hostId !== hostId || disabled)) setTrigger(null);
    if (!connected || disabled) {
      const status = activeSession?.status;
      // The parent keeps the status between samples. Translate on read, without restarting polling.
      onStatus?.({ active: false, get label() { return disabled ? t('此主机的 exec 通道已关闭，监控已停用')
        : status === 'connecting' ? t('监控：等待会话连接') : t('监控未连接，无遥测数据'); } });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer;
    let busy = false, stopped = false, paused = false;
    let visible = !anchor.current || typeof IntersectionObserver === 'undefined';
    const previous = snapshots.get(tabCache);
    let history = previous?.sessionId === sessionId && previous.hostId === hostId ? previous.history : [];
    let split = true;
    const syncVisibility = () => {
      const hidden = document.hidden || !visible;
      if (signal.aborted || paused === hidden) return;
      paused = hidden;
      if (!paused) { tick(); return; }
      clearTimeout(timer);
      split = true;
      setResult(last => last?.sample ? { ...last, stale: true } : last);
    };
    const tick = async () => {
      if (signal.aborted || stopped || busy || paused) return;
      busy = true;
      const started = Date.now();
      try {
        const res = await api('/monitor/sample?sessionId=' + encodeURIComponent(sessionId), { signal });
        if (signal.aborted || paused) return;
        const sample = res.sample || res;
        const active = sample.available === true;
        if (active) {
          history = appendSample(history, sample, interval, split);
          split = false;
          const entry = { sessionId, hostId, sample, history };
          if (tabCache) snapshots.set(tabCache, entry);
          setResult(entry);
        } else {
          split = true;
          stopped = sample.retry === false;
          setResult({ sessionId, hostId, failed: true, rawMessage: sample.reason });
        }
        const host = sample.hostname || activeSession.title || '';
        onStatus?.({ active, get label() { return active ? t('监控采样中 · {0}', host) : t('监控数据不可用'); } });
      } catch (err) {
        if (signal.aborted || paused) return;
        split = true;
        const error = err?.message || String(err), rawMessage = err?.rawMessage;
        setResult({ sessionId, hostId, failed: true, rawMessage, error, code: err?.code });
        onStatus?.({ active: false, get label() { return rawMessage ? hostMessage(rawMessage) : error; } });
        stopped = err?.code === 'EXEC_DISABLED' || err?.code === 'NOT_CONNECTED';
      } finally {
        busy = false;
        if (!signal.aborted && !stopped && !paused) {
          const elapsed = Date.now() - started;
          timer = setTimeout(tick, elapsed >= 0 && elapsed < interval ? interval - elapsed : interval);
        }
      }
    };
    document.addEventListener?.('visibilitychange', syncVisibility);
    let observer;
    if (!visible) {
      observer = new IntersectionObserver(entries => { visible = entries.at(-1).isIntersecting; syncVisibility(); });
      observer.observe(anchor.current);
    }
    syncVisibility();
    tick();
    return () => {
      document.removeEventListener?.('visibilitychange', syncVisibility);
      observer?.disconnect(); clearTimeout(timer); controller.abort();
    };
  }, [api, activeSession?.status, connected, disabled, sessionId, hostId, tabCache, interval]);
  const matches = entry => sessionId && entry?.sessionId === sessionId && entry.hostId === hostId;
  const current = matches(result) ? result : null;
  const saved = snapshots.get(tabCache);
  const blocked = disabled || current?.code === 'EXEC_DISABLED';
  const snapshot = !blocked && (current?.sample ? current : matches(saved) ? saved : null);
  const sample = snapshot?.sample;
  const error = current?.failed && (current.rawMessage ? hostMessage(current.rawMessage) : current.error || t('远端暂不提供遥测'));
  const available = Boolean(connected && sample && current?.sample && !current.stale);
  const stale = Boolean(sample && !available);
  const history = snapshot?.history || [];
  const latest = history.at(-1);
  const cpu = pct(latest?.cpu), mem = pct(latest?.memory);
  const hostRecord = hostId && record?.id === hostId && !record.deletedAt ? record : null;
  const model = Array.isArray(sample?.interfaces) ? resolveInterfaces(sample.interfaces, hostRecord?.options?.monitorInterfaces) : null;
  const networkHistory = model ? projectNetwork(history, model.effective) : history;
  const down = '↓ ' + rate(networkHistory.at(-1)?.rx);
  const up = '↑ ' + rate(networkHistory.at(-1)?.tx);
  const ips = Array.isArray(sample?.ips) ? sample.ips.filter(Boolean).join(', ') : '';
  const host = sample?.hostname || activeSession?.title || t('远端主机');
  const identity = activeSession ? host + ' · ' + (ips || activeSession.address || t('IP 不可用')) : t('尚未连接 · 无会话监控');
  const { visible } = visibility;
  const summary = [visible.cpu && 'CPU ' + cpu, visible.memory && t('内存') + ' ' + mem,
    visible.network && t('网络') + ' ' + down + ' ' + up].filter(Boolean);
  const label = available ? summary.length === 3 ? t('当前会话监控 CPU {0}，内存 {1}，网络 {2}', cpu, mem, down + ' ' + up)
    : [t('当前会话监控'), ...summary].join(' · ')
    : blocked ? t('此主机的 exec 通道已关闭，监控已停用') : !connected && stale ? t('已断开 · 非实时')
    : error ? t('监控暂不可用') : current?.stale ? t('监控已暂停')
    : connected ? t('正在采样…') : t('监控未连接，无遥测数据');
  const open = Boolean(trigger);
  const canRead = connected && !blocked;
  const system = popup?.system === sessionId && popup?.hostId === hostId && canRead;
  const openSystem = () => { trigger.focus({ preventScroll: true }); setTrigger({ system: sessionId, hostId }); };
  const jump = tool => { setTrigger(null); trigger.focus({ preventScroll: true }); onJump(tool); };
  const preview = popup?.summary && matches(popup) && !blocked;
  const copy = () => {
    trigger.focus({ preventScroll: true });
    setTrigger({ sessionId, hostId, stale, summary:{ kind:'monitor', sample, point:latest, networkPoint:networkHistory.at(-1), visible } });
  };
  const diagnose = (tool, target) => {
    setTrigger(null); trigger.focus({ preventScroll: true });
    onDiagnose(sessionId, tool, target);
  };
  const choose = e => {
    e.preventDefault(); e.stopPropagation();
    setTrigger({ trigger: trigger || e.currentTarget.querySelector('.xd-monitor-trigger'), picking: true });
  };
  return h('div', { ref: anchor, className: 'xd-monitor-summary', 'data-live': available, 'data-compact': compact,
    onContextMenu: system || preview ? undefined : choose, onKeyDown: e => { if (system || preview) return; if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) choose(e); } },
    h('button', { type: 'button', className: 'xd-monitor-trigger', title: label, 'aria-label': label, 'aria-haspopup': 'dialog',
      'aria-expanded': open, 'data-error': Boolean((error || stale) && !blocked), onClick: e => setTrigger(open ? null : { trigger: e.currentTarget, picking: false }) },
      h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M1 10h4l3-7 4 14 3-7h4', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', strokeLinecap: 'round' })),
      available && visible.cpu && h('span', { className: 'xd-monitor-cpu' }, 'CPU ', h('b', null, cpu)),
      !available && h('span', { className: 'xd-monitor-state' }, blocked ? t('监控已停用') : error || connected || stale ? label : t('监控')),
      available && visible.memory && h('span', { className: 'xd-monitor-mem' }, t('内存'), ' ', h('b', null, mem)),
      available && visible.network && h('span', { className: 'xd-monitor-rates' }, down, '  ', up),
      available && !summary.length && h('span', null, t('监控'))),
    open && h(MonitorDetails, { h, R, trigger, setTrigger, stale, label, picking: popup.picking, visibility },
      systemInfo(h, sample, identity, canRead ? openSystem : undefined, sample && Object.values(visible).some(Boolean) ? copy : undefined),
      !blocked && error && h('div', { className: 'xd-monitor-id', 'data-error': true }, t('监控异常：{0}', error)),
      blocked ? execDisabledNotice(h, t('监控')) : !sample && connected && !error && h('div', null, label),
      dashboard(h, sample, history, visible, stale, networkHistory,
        model && h(InterfacePicker, { h, R, key: sessionId, model, host: hostRecord, api, reloadCatalog, truncated: sample.interfacesTruncated }), available && onDiagnose ? diagnose : undefined),
      onJump && h('div', { className: 'xd-monitor-jumps', role: 'group', 'aria-label': t('从监控跳转到工具页') },
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看进程'), 'data-monitor-jump': 'processes', onClick: () => jump('processes') }, t('进程')),
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看网络'), 'data-monitor-jump': 'network', onClick: () => jump('network') }, t('网络')))),
    preview && h(DiagnosticSummary, { h, R, key:sessionId, source:popup.summary, stale:stale || popup.stale, notify, onClose:() => setTrigger(null) }),
    system && h(SystemDialog, { h, R, api, key: sessionId, sessionId, title: activeSession.title, onClose: () => setTrigger(null) }));
}
