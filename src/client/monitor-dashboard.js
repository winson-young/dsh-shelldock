import { t } from './i18n.js';
import { formatBytes, formatDuration } from './tools.js';
import { plotSeries } from './monitor-series.js';
import { MONITOR_SECTIONS } from '../shared/monitor-sections.js';

const bytes = n => Number.isFinite(n) && n >= 0 ? formatBytes(Math.round(n)) : '—';
export const rate = n => Number.isFinite(n) && n >= 0 ? bytes(n) + '/s' : '—';
export const pct = n => Number.isFinite(n) ? n.toFixed(1) + '%' : '—';
const ms = n => Number.isFinite(n) ? n + ' ms' : '—';
const usage = item => bytes(item?.usedBytes) + ' / ' + bytes(item?.totalBytes);

export function sectionPicker(h, visibility, ref) {
  const labels = { load: t('运行时间和负载'), cpu: 'CPU', memory: t('内存'), swap: t('交换空间'),
    processes: t('进程'), network: t('网络'), latency: t('采样延迟'), disk: t('磁盘') };
  return h('fieldset', { className: 'xd-mon-picker', ref },
    h('legend', null, t('显示分区 · 本机所有主机共用')),
    MONITOR_SECTIONS.map(key => h('label', { key },
      h('input', { type: 'checkbox', checked: visibility.visible[key],
        onChange: e => visibility.change(key, e.currentTarget.checked) }), labels[key])));
}

export function systemInfo(h, sample, identity, open, copy) {
  return h('div', { className: 'xd-mon-identity' },
    h('div', { className: 'xd-monitor-id', title: identity }, identity),
    h('div', { className: 'xd-mon-copy' },
      copy && h('button', { type: 'button', className: 'sd-btn ghost', 'aria-haspopup':'dialog', onClick:copy }, t('选取诊断摘要')),
      h('button', { type: 'button', className: 'sd-btn ghost', disabled: !open, 'aria-haspopup': 'dialog', onClick: open }, t('系统信息'))));
}

function trace(h, history, keys, format, ceiling) {
  const { max, lines } = plotSeries(history, keys, ceiling);
  if (!lines.some(line => line.points.length)) return h('div', { className: 'xd-mon-empty' }, '—');
  return h('div', { className: 'xd-mon-trace' },
    h('span', null, format(max)),
    h('svg', { viewBox: '0 0 240 52', preserveAspectRatio: 'none', role: 'img',
      'aria-label': t('最近 120 秒，刻度 0 到 {0}，空缺表示没有读数', format(max)) },
      h('path', { d: 'M2 2H238M2 26H238M2 50H238M120 2V50', stroke: 'var(--sd-border)', strokeDasharray: '2 3' }),
      lines.map(({ key, path, points }, i) => h('g', { key, 'data-series': key, color: i ? 'var(--sd-accent2)' : 'var(--sd-accent)' },
        h('path', { d: path, stroke: 'currentColor', strokeWidth: 1.6, strokeDasharray: i ? '4 2' : undefined, fill: 'none', vectorEffect: 'non-scaling-stroke' }),
        // A single path also paints isolated readings, without a DOM node per poll.
        h('path', { d: points.map(([x, y]) => 'M' + x + ',' + y + 'h0').join(''), fill: 'none',
          stroke: 'currentColor', strokeLinecap: 'round', strokeWidth: 1.6, vectorEffect: 'non-scaling-stroke' }),
        points.length > 0 && h('circle', { cx: points.at(-1)[0], cy: points.at(-1)[1], r: 2, fill: 'currentColor' })))));
}

export function dashboard(h, sample, history, visible, stale, networkHistory = history, selector, diagnose) {
  const { memory, swap, network, disk, loadavg, topMemory } = sample || {};
  const point = history.at(-1) || {};
  const date = new Date(sample?.sampledAt);
  const time = Number.isFinite(date.getTime()) ? date.toLocaleString() : '—';
  const cards = [];
  function link(label, title, tool, key, row) {
    return h('button', { type:'button', className:'xd-diagnose', title, 'aria-label':title,
      onClick:() => diagnose(tool, row ? { key, pid:row.pid, startTime:row.startTime } : { key }) }, label);
  }
  function links(key) {
    if (!diagnose || stale || !sample) return null;
    if (key === 'cpu' || key === 'memory') {
      const label = key === 'cpu' ? t('按 CPU 查看进程') : t('按内存查看进程');
      return link(label, label, 'processes', key === 'cpu' ? 'cpu' : 'rssBytes');
    }
    if (key === 'network') return h('span', null,
      link(t('下载排行'), t('查看全部网卡的 TCP 连接，按下载速度排序'), 'network', 'downBps'),
      link(t('上传排行'), t('查看全部网卡的 TCP 连接，按上传速度排序'), 'network', 'upBps'));
  }
  function card(key, name, value, details, chart) {
    cards.push(h('section', { key, 'data-section': key, 'aria-label': name },
      h('div', { className: 'xd-mon-reading' }, h('strong', null, name), h('div', { className: 'sd-metric-value' }, value)),
      chart, details && h('div', { className: 'xd-mon-caption xd-mon-links' }, details, links(key))));
  }
  const pair = (a, b) => h('div', { className: 'xd-mon-pair' }, h('span', null, a), ' ', h('span', null, b));
  if (visible.cpu) card('cpu', 'CPU', pct(point.cpu), t('逻辑核数：{0}', sample?.cpuCount ?? '—'), trace(h, history, ['cpu'], pct, 100));
  if (visible.memory) card('memory', t('内存'), pct(point.memory), usage(memory), trace(h, history, ['memory'], pct, 100));
  if (visible.network) {
    const last = networkHistory.at(-1);
    const rates = pair('↓ ' + rate(last?.rx), '↑ ' + rate(last?.tx));
    card('network', t('网络'), selector || rates, t('接收 / 发送'),
      h('div', null, selector && rates, trace(h, networkHistory, ['rx', 'tx'], rate)));
  }
  if (visible.disk) card('disk', t('磁盘'), pair(t('读 {0}', rate(point.read)), t('写 {0}', rate(point.write))),
    t('根分区 /') + ' · ' + usage(disk) + ' · ' + pct(point.disk), trace(h, history, ['read', 'write'], rate));
  if (visible.load) card('load', t('1 分钟负载'), point.load ?? '—',
    t('运行时间 {0} · 5 / 15 分钟 {1} / {2}', formatDuration(sample?.uptimeSeconds), loadavg?.[1] ?? '—', loadavg?.[2] ?? '—'),
    trace(h, history, ['load'], n => String(n)));
  if (visible.swap) card('swap', t('交换空间'), pct(point.swap), swap?.totalBytes === 0 ? t('未配置交换空间') : usage(swap),
    trace(h, history, ['swap'], pct, 100));
  if (visible.latency) card('latency', t('采样延迟'), ms(point.latency), t('采样耗时（含远端执行）'), trace(h, history, ['latency'], ms));
  if (visible.processes) card('processes', t('内存占用前五 · RSS'), null, null,
    topMemory?.length ? h('ol', null, topMemory.map(p => {
      const label = p.pid + ' · ' + p.name;
      const target = diagnose && !stale && p.startTime != null;
      return h('li', { key:p.pid }, target ? link(label, t('定位进程 PID {0}', p.pid), 'processes', 'rssBytes', p)
        : h('span', { title:p.startTime == null ? t('缺少启动时间，无法核对进程身份。') : label }, label), h('b', null, bytes(p.rssBytes)));
    }))
      : h('div', { className: 'xd-mon-caption' }, sample && !topMemory ? t('无法读取进程，请检查 ps 和 awk 是否可用。') : '—'));
  const missing = (visible.cpu && point.cpu == null) || (visible.memory && point.memory == null) || (visible.swap && swap?.totalBytes == null)
    || (visible.disk && disk?.totalBytes == null) || (visible.load && (point.load == null || sample?.uptimeSeconds == null))
    || (visible.network && (sample?.interfaces ? !sample.interfaces.length : network?.rxBytes == null)) || (visible.latency && point.latency == null);
  const waiting = (visible.network && (networkHistory.at(-1)?.rx == null || networkHistory.at(-1)?.tx == null)) || (visible.disk && (point.read == null || point.write == null));
  return h('div', { className: 'xd-mon-dashboard' },
    sample && h('div', { className: 'xd-sample-at', 'data-stale': stale },
      stale ? t('上次有效采样 · {0} · 非实时', time) : t('Linux 采样 · {0}', time),
      cards.length > 0 && h('span', null, t('最近 120 秒'))),
    cards.length ? h('div', { className: 'xd-mon-grid' }, cards) : h('p', null, t('右键选择显示哪些内容，或使用“显示分区”。')),
    sample && missing && h('div', null, t('部分指标不可用，请检查读取权限和系统工具。')),
    sample && waiting && h('div', null, t('速率需两次可比较的读数；缺失时显示 —。')));
}
