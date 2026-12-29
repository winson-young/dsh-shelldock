/** Live session monitor panel. CPU / memory / network throughput plus host identity; poll cadence follows the saved monitor.refreshMs setting immediately. */
import { hostMessage, t } from './i18n.js';
import { execDisabledNotice, formatBytes } from './tools.js';
export function MonitorPanel({ h, R, api, activeSession, settings, onStatus, onJump, compact = false }) {
  const [result, setResult] = R.useState(null);
  const sessionId = activeSession?.sessionId;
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
    const tick = async () => {
      if (signal.aborted) return;
      if (!document.hidden) {
        try {
          const res = await api('/monitor/sample?sessionId=' + encodeURIComponent(sessionId), { signal });
          if (signal.aborted) return;
          const sample = res.sample || res;
          const active = sample.available !== false;
          setResult({ sessionId, sample });
          const host = sample.hostname || activeSession.title || '';
          onStatus?.({ active, get label() { return active ? t('监控采样中 · {0}', host) : t('监控数据不可用'); } });
        } catch (err) {
          if (signal.aborted) return;
          const error = err?.message || String(err);
          const rawMessage = err?.rawMessage;
          setResult({ sessionId, rawMessage, error, code: err?.code });
          onStatus?.({ active: false, get label() { return rawMessage ? hostMessage(rawMessage) : error; } });
          if (err?.code === 'EXEC_DISABLED' || err?.code === 'NOT_CONNECTED') return;
        }
      }
      if (!signal.aborted) timer = setTimeout(tick, interval);
    };
    tick();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, activeSession?.status, connected, disabled, sessionId, interval]);
  const current = connected && result?.sessionId === sessionId ? result : null;
  if (disabled || current?.code === 'EXEC_DISABLED') return execDisabledNotice(h, t('监控'));
  const sample = current?.sample;
  const error = sample?.available === false ? (sample.reason ? hostMessage(sample.reason) : t('远端暂不提供遥测'))
    : current?.rawMessage ? hostMessage(current.rawMessage) : current?.error;
  const pct = n => Number.isFinite(Number(n)) ? Number(n).toFixed(1) : '—';
  const available = connected && sample && sample.available !== false;
  const cpu = available ? pct(sample.cpuPercent) : '—';
  const mem = available && sample.memory ? pct(sample.memory.percent) : '—';
  const net = available && sample.network ? compact ? '↓ ' + formatBytes(sample.network.rxBps || 0) + '/s  ↑ ' + formatBytes(sample.network.txBps || 0) + '/s' : '↓ ' + formatBytes(sample.network.rxBps || 0) + '/s\n↑ ' + formatBytes(sample.network.txBps || 0) + '/s' : '—';
  const ips = sample && Array.isArray(sample.ips) ? sample.ips.filter(Boolean).join(', ') : '';
  const identity = connected ? ((sample && sample.hostname) || activeSession.title || t('远端主机')) + ' · ' + (ips || t('IP 获取中…')) : (activeSession ? activeSession.title + ' · ' + (activeSession.username || '') + '@' + (activeSession.address || '') : t('尚未连接 · 无会话监控'));
  return h('div', { className: 'xd-monitor' + (compact ? ' xd-compact' : ''), role: 'group', 'aria-label': available ? t('当前会话监控 CPU {0}%，内存 {1}%，网络 {2}', cpu, mem, net) : t('当前会话监控 无遥测') },
    h('div', { className: 'sd-metrics xd-metrics' },
      h('div', { className: 'sd-metric xd-cpu-metric' }, h('div', { className: 'sd-metric-label' }, 'CPU'), h('div', { className: 'sd-metric-value' }, cpu, h('small', null, '%'))),
      h('div', { className: 'sd-metric xd-mem-metric' }, h('div', { className: 'sd-metric-label' }, t('内存')), h('div', { className: 'sd-metric-value' }, mem, h('small', null, '%'))),
      h('div', { className: 'sd-metric xd-net-metric' }, h('div', { className: 'sd-metric-label' }, compact ? t('网络') : t('网络 ↓ / ↑')), h('div', { className: 'sd-metric-value xd-netvalue' }, net))),
    h('div', { className: 'xd-monitor-id', title: identity }, connected ? (error ? t('监控异常：{0}', error) : identity) : identity),
    onJump ? h('div', { className: 'xd-monitor-jumps', role: 'group', 'aria-label': t('从监控跳转到工具页') },
      h('button', { type: 'button', className: 'sd-btn ghost', 'data-monitor-jump': 'processes', onClick: () => onJump('processes') }, t('查看进程')),
      h('button', { type: 'button', className: 'sd-btn ghost', 'data-monitor-jump': 'network', onClick: () => onJump('network') }, t('查看网络'))) : null);
}
