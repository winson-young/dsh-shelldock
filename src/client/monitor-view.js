/** Live session monitor panel. CPU / memory / network throughput plus host identity; poll cadence follows the saved monitor.refreshMs setting immediately. */
import { hostMessage, t } from './i18n.js';
import { execDisabledNotice, formatBytes } from './tools.js';

// A point is one real poll. Break the trace on a missing reading rather than drawing a zero.
const TRACE_LENGTH = 48;
function appendReading(history, value) {
  return Number.isFinite(value) && value >= 0 && value <= 100
    ? [...history.slice(1 - TRACE_LENGTH), value] : [];
}

function metric(h, className, label, readings, display) {
  const last = readings.at(-1);
  const points = readings.length > 1 ? readings.map((value, i) => (100 * i / (readings.length - 1)) + ',' + (100 - value)).join(' ') : '';
  return h('div', { className: 'sd-metric ' + className },
    h('div', { className: 'sd-metric-label' }, label),
    h('div', { className: 'sd-metric-value' }, display, last == null ? null : h('small', null, '%')),
    h('div', { className: 'xd-trace', 'aria-hidden': true },
      readings.length > 1 ? h('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none' },
        h('polygon', { points: '0,100 ' + points + ' 100,100', fill: 'currentColor', fillOpacity: 0.11 }),
        h('polyline', { points, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke' })) : null,
      last == null ? null : h('span', { style: { top: (100 - last) + '%' } })));
}

// The popup is a sibling of its trigger in tab order. Paint it in the top layer so
// the dock and the terminal never clip it, even when the host panel is resized.
function MonitorDetails({ h, R, trigger, setTrigger, label, children }) {
  const ref = R.useRef(null);
  R.useLayoutEffect(() => {
    const popup = ref.current;
    const root = trigger.closest('.sd-root');
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      const left = Math.max(bounds.left, 0) + 8;
      const right = Math.min(bounds.right, window.innerWidth) - 8;
      const width = Math.min(344, Math.max(0, right - left));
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
      event.preventDefault(); event.stopPropagation();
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
  return h('section', { ref, className: 'xd-monitor', popover: 'manual', role: 'dialog', tabIndex: -1, 'aria-label': label },
    h('div', { className: 'xd-monitor-heading' },
      h('strong', null, t('当前会话监控')),
      h('button', { type: 'button', className: 'sd-iconbtn', 'aria-label': t('关闭监控详情'), onClick: () => { setTrigger(null); trigger.focus({ preventScroll: true }); } },
        h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', 'aria-hidden': true },
          h('path', { d: 'M5 5l10 10M15 5L5 15', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' })))),
    children);
}

export function MonitorPanel({ h, R, api, activeSession, settings, onStatus, onJump, compact = false }) {
  const [trigger, setTrigger] = R.useState(null);
  const [result, setResult] = R.useState(null);
  const sessionId = activeSession?.sessionId;
  const hostId = activeSession?.hostId;
  const connected = activeSession?.status === 'connected' && Boolean(sessionId);
  const disabled = connected && activeSession.execEnabled !== true;
  const interval = Number(settings['monitor.refreshMs']) || 2000;
  R.useEffect(() => {
    setResult(null);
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
    let cpuTrace = [];
    let memTrace = [];
    const tick = async () => {
      if (signal.aborted) return;
      if (document.hidden) {
        cpuTrace = []; memTrace = [];
      } else {
        try {
          const res = await api('/monitor/sample?sessionId=' + encodeURIComponent(sessionId), { signal });
          if (signal.aborted) return;
          const sample = res.sample || res;
          const active = sample.available !== false;
          cpuTrace = appendReading(cpuTrace, active ? sample.cpuPercent : null);
          memTrace = appendReading(memTrace, active && sample.memory?.totalBytes !== 0 ? sample.memory?.percent : null);
          setResult({ sessionId, hostId, sample, cpuTrace, memTrace });
          const host = sample.hostname || activeSession.title || '';
          onStatus?.({ active, get label() { return active ? t('监控采样中 · {0}', host) : t('监控数据不可用'); } });
        } catch (err) {
          if (signal.aborted) return;
          const error = err?.message || String(err);
          const rawMessage = err?.rawMessage;
          cpuTrace = []; memTrace = [];
          setResult({ sessionId, hostId, rawMessage, error, code: err?.code });
          onStatus?.({ active: false, get label() { return rawMessage ? hostMessage(rawMessage) : error; } });
          if (err?.code === 'EXEC_DISABLED' || err?.code === 'NOT_CONNECTED') return;
        }
      }
      if (!signal.aborted) timer = setTimeout(tick, interval);
    };
    tick();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, activeSession?.status, connected, disabled, sessionId, hostId, interval]);
  const current = connected && result?.sessionId === sessionId && result.hostId === hostId ? result : null;
  const blocked = disabled || current?.code === 'EXEC_DISABLED';
  const sample = current?.sample;
  const error = sample?.available === false ? (sample.reason ? hostMessage(sample.reason) : t('远端暂不提供遥测'))
    : current?.rawMessage ? hostMessage(current.rawMessage) : current?.error;
  const available = connected && !blocked && sample && sample.available !== false;
  const cpuTrace = current?.cpuTrace || [];
  const memTrace = current?.memTrace || [];
  const cpu = cpuTrace.at(-1)?.toFixed(1) ?? '—';
  const mem = memTrace.at(-1)?.toFixed(1) ?? '—';
  const rate = n => available && Number.isFinite(n) && n >= 0 ? formatBytes(n) + '/s' : '—';
  const down = '↓ ' + rate(sample?.network?.rxBps);
  const up = '↑ ' + rate(sample?.network?.txBps);
  const ips = Array.isArray(sample?.ips) ? sample.ips.filter(Boolean).join(', ') : '';
  const host = sample?.hostname || activeSession?.title || t('远端主机');
  const identity = error ? t('监控异常：{0}', error) : !activeSession ? t('尚未连接 · 无会话监控')
    : connected ? host + ' · ' + (ips || t('IP 获取中…'))
    : [host, [activeSession.username, activeSession.address].filter(Boolean).join('@')].filter(Boolean).join(' · ');
  const label = available ? t('当前会话监控 CPU {0}%，内存 {1}%，网络 {2}', cpu, mem, down + ' ' + up)
    : blocked ? t('此主机的 exec 通道已关闭，监控已停用') : error ? t('监控暂不可用')
    : connected ? t('正在采样…') : t('监控未连接，无遥测数据');
  const open = Boolean(trigger);
  const jump = tool => { setTrigger(null); trigger.focus({ preventScroll: true }); onJump(tool); };
  return h('div', { className: 'xd-monitor-summary', 'data-live': Boolean(available), 'data-compact': compact },
    h('button', { type: 'button', className: 'xd-monitor-trigger', title: label, 'aria-label': label, 'aria-haspopup': 'dialog',
      'aria-expanded': open, 'data-error': Boolean(error && !blocked), onClick: e => setTrigger(open ? null : e.currentTarget) },
      h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M1 10h4l3-7 4 14 3-7h4', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', strokeLinecap: 'round' })),
      available ? h('span', { className: 'xd-monitor-cpu' }, 'CPU ', h('b', null, cpu === '—' ? cpu : cpu + '%'))
        : h('span', { className: 'xd-monitor-state' }, blocked ? t('监控已停用') : error ? t('监控暂不可用') : connected ? label : t('监控')),
      available && h('span', { className: 'xd-monitor-mem' }, t('内存'), ' ', h('b', null, mem === '—' ? mem : mem + '%')),
      available && h('span', { className: 'xd-monitor-rates' }, down, '  ', up)),
    open && h(MonitorDetails, { h, R, trigger, setTrigger, label },
      h('div', { className: 'xd-monitor-id', title: identity, 'data-error': !!error }, blocked ? host : identity),
      blocked ? execDisabledNotice(h, t('监控')) : available ? h('div', { className: 'sd-metrics xd-metrics' },
        metric(h, 'xd-cpu-metric', 'CPU', cpuTrace, cpu),
        metric(h, 'xd-mem-metric', t('内存'), memTrace, mem),
        h('div', { className: 'sd-metric xd-net-metric', title: t('网络 ↓ / ↑') },
          h('div', { className: 'sd-metric-value xd-netvalue' }, h('span', null, down), h('span', null, up))))
        : connected && !error && h('div', null, label),
      onJump && h('div', { className: 'xd-monitor-jumps', role: 'group', 'aria-label': t('从监控跳转到工具页') },
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看进程'), 'data-monitor-jump': 'processes', onClick: () => jump('processes') }, t('进程')),
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看网络'), 'data-monitor-jump': 'network', onClick: () => jump('network') }, t('网络')))));
}
