/** Live session monitor panel. CPU / memory / network throughput plus host identity; poll cadence follows the saved monitor.refreshMs setting immediately. */
import { hostMessage, t } from './i18n.js';
import { execDisabledNotice, formatBytes, formatDuration } from './tools.js';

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

// Tab-owned cache keys are replaced on reconnect. Nothing persists in settings or storage.
const snapshots = new WeakMap();
const bytes = n => Number.isFinite(n) && n >= 0 ? formatBytes(Math.round(n)) : '—';
const rate = n => Number.isFinite(n) && n >= 0 ? bytes(n) + '/s' : '—';
const usage = item => bytes(item?.usedBytes) + ' / ' + bytes(item?.totalBytes);

function sampleInfo(h, sample, stale) {
  const date = new Date(sample.sampledAt);
  const time = Number.isFinite(date.getTime()) ? date.toLocaleString() : '—';
  const { memory, swap, disk, loadavg, topMemory, network } = sample;
  const missing = [sample.cpuPercent, memory?.percent, swap?.totalBytes, disk?.totalBytes, sample.uptimeSeconds, network?.rxBytes, ...(loadavg || [])].some(v => v == null) || !topMemory;
  const row = (name, value) => h('div', null, h('dt', null, name), h('dd', null, value));
  return h('div', { className: 'xd-sample' },
    h('div', { className: 'xd-sample-at', 'data-stale': stale }, stale ? t('上次有效采样 · {0} · 非实时', time) : t('Linux 采样 · {0}', time)),
    h('dl', null,
      row(t('逻辑核数 / 运行时间'), (sample.cpuCount ?? '—') + ' / ' + formatDuration(sample.uptimeSeconds)),
      row(t('负载（1 / 5 / 15 分钟）'), (loadavg || []).map(n => n ?? '—').join(' · ') || '—'),
      row(t('已用 / 总内存'), usage(memory)),
      row('Swap', swap?.totalBytes === 0 ? t('未配置交换空间') : usage(swap)),
      row(t('根分区 /'), usage(disk) + (disk?.percent == null ? '' : ' · ' + disk.percent + '%')),
      row(t('块设备读 / 写'), rate(disk?.readBps) + ' · ' + rate(disk?.writeBps)),
      row(t('采样耗时（含远端执行）'), sample.latencyMs == null ? '—' : sample.latencyMs + ' ms')),
    h('details', null, h('summary', null, t('内存占用前五 · RSS')),
      topMemory?.length ? h('dl', null, topMemory.map(p => h('div', { key: p.pid }, h('dt', null, p.pid + ' · ' + p.name), h('dd', null, bytes(p.rssBytes)))))
        : t('无法读取进程，请检查 ps 和 awk 是否可用。')),
    missing && h('div', null, t('部分指标不可用，请检查读取权限和系统工具。')),
    (network?.rxBps == null || disk?.readBps == null) && h('div', null, t('速率需两次可比较的读数；缺失时显示 —。')));
}

export function MonitorPanel({ h, R, api, activeSession, settings, onStatus, onJump, compact = false }) {
  const [trigger, setTrigger] = R.useState(null);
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
    let cpuTrace = [], memTrace = [];
    const syncVisibility = () => {
      const hidden = document.hidden || !visible;
      if (signal.aborted || paused === hidden) return;
      paused = hidden;
      if (!paused) { tick(); return; }
      clearTimeout(timer);
      cpuTrace = []; memTrace = [];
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
          cpuTrace = appendReading(cpuTrace, sample.cpuPercent);
          memTrace = appendReading(memTrace, sample.memory?.percent);
          const entry = { sessionId, hostId, sample, cpuTrace, memTrace };
          if (tabCache) snapshots.set(tabCache, entry);
          setResult(entry);
        } else {
          cpuTrace = []; memTrace = [];
          stopped = sample.retry === false;
          setResult({ sessionId, hostId, failed: true, rawMessage: sample.reason });
        }
        const host = sample.hostname || activeSession.title || '';
        onStatus?.({ active, get label() { return active ? t('监控采样中 · {0}', host) : t('监控数据不可用'); } });
      } catch (err) {
        if (signal.aborted || paused) return;
        cpuTrace = []; memTrace = [];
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
  const cpuTrace = snapshot?.cpuTrace || [], memTrace = snapshot?.memTrace || [];
  const cpu = cpuTrace.at(-1)?.toFixed(1) ?? '—';
  const mem = memTrace.at(-1)?.toFixed(1) ?? '—';
  const down = '↓ ' + rate(sample?.network?.rxBps);
  const up = '↑ ' + rate(sample?.network?.txBps);
  const ips = Array.isArray(sample?.ips) ? sample.ips.filter(Boolean).join(', ') : '';
  const host = sample?.hostname || activeSession?.title || t('远端主机');
  const identity = activeSession ? host + ' · ' + (ips || activeSession.address || t('IP 不可用')) : t('尚未连接 · 无会话监控');
  const pct = value => value === '—' ? value : value + '%';
  const label = available ? t('当前会话监控 CPU {0}，内存 {1}，网络 {2}', pct(cpu), pct(mem), down + ' ' + up)
    : blocked ? t('此主机的 exec 通道已关闭，监控已停用') : !connected && stale ? t('已断开 · 非实时')
    : error ? t('监控暂不可用') : current?.stale ? t('监控已暂停')
    : connected ? t('正在采样…') : t('监控未连接，无遥测数据');
  const open = Boolean(trigger);
  const jump = tool => { setTrigger(null); trigger.focus({ preventScroll: true }); onJump(tool); };
  return h('div', { ref: anchor, className: 'xd-monitor-summary', 'data-live': Boolean(available), 'data-compact': compact },
    h('button', { type: 'button', className: 'xd-monitor-trigger', title: label, 'aria-label': label, 'aria-haspopup': 'dialog',
      'aria-expanded': open, 'data-error': Boolean((error || stale) && !blocked), onClick: e => setTrigger(open ? null : e.currentTarget) },
      h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M1 10h4l3-7 4 14 3-7h4', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', strokeLinecap: 'round' })),
      available ? h('span', { className: 'xd-monitor-cpu' }, 'CPU ', h('b', null, cpu === '—' ? cpu : cpu + '%'))
        : h('span', { className: 'xd-monitor-state' }, blocked ? t('监控已停用') : error || connected || stale ? label : t('监控')),
      available && h('span', { className: 'xd-monitor-mem' }, t('内存'), ' ', h('b', null, mem === '—' ? mem : mem + '%')),
      available && h('span', { className: 'xd-monitor-rates' }, down, '  ', up)),
    open && h(MonitorDetails, { h, R, trigger, setTrigger, label },
      h('div', { className: 'xd-monitor-id', title: identity }, blocked ? host : identity),
      !blocked && error && h('div', { className: 'xd-monitor-id', 'data-error': true }, t('监控异常：{0}', error)),
      blocked ? execDisabledNotice(h, t('监控')) : sample ? h('div', { className: 'sd-metrics xd-metrics' },
        metric(h, 'xd-cpu-metric', 'CPU', cpuTrace, cpu),
        metric(h, 'xd-mem-metric', t('内存'), memTrace, mem),
        h('div', { className: 'sd-metric xd-net-metric', title: t('网络 ↓ / ↑') },
          h('div', { className: 'sd-metric-value xd-netvalue' }, h('span', null, down), h('span', null, up))))
        : connected && !error && h('div', null, label),
      sample && sampleInfo(h, sample, stale),
      onJump && h('div', { className: 'xd-monitor-jumps', role: 'group', 'aria-label': t('从监控跳转到工具页') },
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看进程'), 'data-monitor-jump': 'processes', onClick: () => jump('processes') }, t('进程')),
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看网络'), 'data-monitor-jump': 'network', onClick: () => jump('network') }, t('网络')))));
}
