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

export function MonitorPanel({ h, R, api, activeSession, settings, onStatus, onJump, compact = false }) {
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
  if (disabled || current?.code === 'EXEC_DISABLED') return execDisabledNotice(h, t('监控'));
  const sample = current?.sample;
  const error = sample?.available === false ? (sample.reason ? hostMessage(sample.reason) : t('远端暂不提供遥测'))
    : current?.rawMessage ? hostMessage(current.rawMessage) : current?.error;
  const available = connected && sample && sample.available !== false;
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
  return h('div', { className: 'xd-monitor' + (compact ? ' xd-compact' : ''), role: 'group', 'aria-label': available ? t('当前会话监控 CPU {0}%，内存 {1}%，网络 {2}', cpu, mem, down + ' ' + up) : t('当前会话监控 无遥测') },
    h('div', { className: 'sd-metrics xd-metrics' },
      metric(h, 'xd-cpu-metric', 'CPU', cpuTrace, cpu),
      metric(h, 'xd-mem-metric', t('内存'), memTrace, mem),
      h('div', { className: 'sd-metric xd-net-metric', title: t('网络 ↓ / ↑') },
        h('div', { className: 'sd-metric-value xd-netvalue' }, h('span', null, down), h('span', null, up)))),
    h('div', { className: 'xd-monitor-footer' },
      h('div', { className: 'xd-monitor-id', title: identity, 'data-error': !!error }, identity),
      onJump ? h('div', { className: 'xd-monitor-jumps', role: 'group', 'aria-label': t('从监控跳转到工具页') },
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看进程'), 'data-monitor-jump': 'processes', onClick: () => onJump('processes') }, t('进程')),
        h('button', { type: 'button', className: 'sd-btn ghost', 'aria-label': t('查看网络'), 'data-monitor-jump': 'network', onClick: () => onJump('network') }, t('网络'))) : null));
}
