/** Live session monitor panel. CPU / memory / network throughput plus host identity; poll cadence follows the saved monitor.refreshMs setting immediately. */
import { formatBytes } from './tools.js';
export function MonitorPanel({ h, R, api, activeSession, settings, onStatus, compact = false }) {
  const [sample, setSample] = R.useState(null);
  const [error, setError] = R.useState('');
  const sessionId = activeSession && activeSession.sessionId;
  const connected = activeSession && activeSession.status === 'connected' && sessionId;
  const interval = Number(settings['monitor.refreshMs']) || 2000;
  R.useEffect(() => {
    let alive = true; let timer = null; let inFlight = false; setSample(null); setError('');
    if (!connected) { onStatus && onStatus({ active: false, label: activeSession ? (activeSession.status === 'connecting' ? '监控：等待会话连接' : '监控未连接，无遥测数据') : '监控未连接，无遥测数据' }); return () => { alive = false; }; }
    const tick = async () => {
      if (!inFlight && !document.hidden) {
        inFlight = true;
        try { const res = await api('/monitor/sample?sessionId=' + encodeURIComponent(sessionId)); if (!alive) return; const next = res.sample || res; setSample(next); setError(next && next.available === false ? (next.reason || '远端暂不提供遥测') : ''); onStatus && onStatus({ active: Boolean(next && next.available !== false), label: next && next.available !== false ? '监控采样中 · ' + (next.hostname || activeSession.title || '') : '监控数据不可用' }); }
        catch (err) { if (alive) { setError(err && err.message ? err.message : String(err)); onStatus && onStatus({ active: false, label: '监控采样失败' }); } }
        finally { inFlight = false; }
      }
      if (alive) timer = setTimeout(tick, interval);
    };
    tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [api, connected, sessionId, interval]);
  const pct = n => Number.isFinite(Number(n)) ? Number(n).toFixed(1) : '—';
  const available = connected && sample && sample.available !== false;
  const cpu = available ? pct(sample.cpuPercent) : '—';
  const mem = available && sample.memory ? pct(sample.memory.percent) : '—';
  const net = available && sample.network ? compact ? '↓ ' + formatBytes(sample.network.rxBps || 0) + '/s  ↑ ' + formatBytes(sample.network.txBps || 0) + '/s' : '↓ ' + formatBytes(sample.network.rxBps || 0) + '/s\n↑ ' + formatBytes(sample.network.txBps || 0) + '/s' : '—';
  const ips = sample && Array.isArray(sample.ips) ? sample.ips.filter(Boolean).join(', ') : '';
  const identity = connected ? ((sample && sample.hostname) || activeSession.title || '远端主机') + ' · ' + (ips || 'IP 获取中…') : (activeSession ? activeSession.title + ' · ' + (activeSession.username || '') + '@' + (activeSession.address || '') : '尚未连接 · 无会话监控');
  return h('div', { className: 'xd-monitor' + (compact ? ' xd-compact' : ''), role: 'group', 'aria-label': '当前会话监控 ' + (available ? 'CPU ' + cpu + '%，内存 ' + mem + '%，网络 ' + net : '无遥测') },
    h('div', { className: 'sd-metrics xd-metrics' },
      h('div', { className: 'sd-metric xd-cpu-metric' }, h('div', { className: 'sd-metric-label' }, 'CPU'), h('div', { className: 'sd-metric-value' }, cpu, h('small', null, '%'))),
      h('div', { className: 'sd-metric xd-mem-metric' }, h('div', { className: 'sd-metric-label' }, '内存'), h('div', { className: 'sd-metric-value' }, mem, h('small', null, '%'))),
      h('div', { className: 'sd-metric xd-net-metric' }, h('div', { className: 'sd-metric-label' }, compact ? '网络' : '网络 ↓ / ↑'), h('div', { className: 'sd-metric-value xd-netvalue' }, net))),
    h('div', { className: 'xd-monitor-id', title: identity }, connected ? (error ? '监控异常：' + error : identity) : identity));
}
