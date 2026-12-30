import chart from './harbor-map.webp'
import { getLanguage, t } from './i18n.js'

const icons = {
  add: 'M12 4v16M4 12h16',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  download: 'M12 3v12m-5-5 5 5 5-5M3 15v5h18v-5',
  server: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h1M6 17h1',
  next: 'M9 6l6 6-6 6',
  arrow: 'M3 12h17m-6-6 6 6-6 6',
  workspace: 'M3 4h18v16H3zM9 4v16m0-6h12',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
}

function icon(h, name, size = 18) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h('path', { d: icons[name] }))
}

// The chart is decorative: keep connection data out of the artwork.
function harbor(h) {
  const beacon = (x, y, radius, label) => h('g', { transform: `translate(${x} ${y})` },
    h('circle', { r: radius, opacity: .3 }),
    h('circle', { r: radius * .62, opacity: .45 }),
    h('circle', { r: radius * .32, opacity: .6 }),
    h('circle', { r: radius, className: 'sd-harbor-pulse' }),
    h('circle', { r: 6.5, strokeWidth: 1.5 }),
    h('circle', { r: 3.5, fill: 'currentColor', stroke: 'none' }),
    h('text', { y: label === 'LOCAL' ? 69 : -radius - 22, fill: 'currentColor', stroke: 'none' }, label))
  return h('div', { className: 'sd-harbor', 'aria-hidden': true },
    h('img', { src: chart, alt: '', draggable: false }),
    h('svg', { className: 'sd-harbor-route', viewBox: '0 0 960 470', fill: 'none', stroke: 'currentColor', textAnchor: 'middle' },
      h('path', { d: 'M95 373C210 349 188 227 354 208S514 119 640 96', strokeDasharray: '8 7', strokeWidth: 1.5 }),
      h('path', { d: 'M211 264l27-12-13 26-3-11z', fill: 'var(--sd-text)', stroke: 'none' }),
      h('g', { stroke: 'currentColor' }, beacon(95, 373, 37, 'LOCAL'), beacon(354, 208, 68, 'SSH')),
      h('g', { color: 'var(--sd-warn)', stroke: 'currentColor' }, beacon(640, 96, 45, 'SFTP'))),
    h('svg', { className: 'sd-harbor-compass', viewBox: '-54 -72 108 126', fill: 'currentColor' },
      h('text', { y: -58, fontSize: 12, textAnchor: 'middle' }, 'N'),
      h('circle', { r: 44, fill: 'none', stroke: 'currentColor', strokeWidth: 6, strokeDasharray: '1 2.84', opacity: .65 }),
      h('path', { d: 'M-32 0h64', stroke: 'currentColor' }),
      h('path', { d: 'M-7 0L0 35 7 0z', opacity: .6 }),
      h('path', { d: 'M-7 0L0-35 7 0z', fill: 'var(--sd-accent)' }),
      h('circle', { r: 3.5, fill: 'var(--sd-bg)' })))
}

function serverRow(h, host, onConnect, endpoint, mark) {
  const date = new Date(host.lastConnectAt)
  const locale = getLanguage()
  const stamp = host.lastConnectAt && Number.isFinite(date.getTime()) ? date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : ''
  return h('li', { key: host.id },
    h('button', { type: 'button', className: 'sd-welcome-server', onClick: () => onConnect(host),
      title: t('连接到 {0}', host.name) },
      h('span', { className: 'sd-welcome-glyph' }, icon(h, 'server', 21)),
      h('span', { className: 'sd-welcome-identity' },
        h('bdi', null, mark?.env === 'prod' && h('span', { className:'qh-env', 'data-env':'prod' }, t('生产环境')), host.name),
        h('small', { dir:'ltr', title:endpoint(host) }, endpoint(host))),
      stamp && h('time', { dateTime: date.toISOString(), title: t('上次连接：{0}', stamp) }, date.toLocaleDateString(locale)),
      icon(h, 'next', 15)))
}

export function Welcome({ h, hosts = [], marks = {}, onNew, onImport, onManager, onConnect, onWorkbench, onSearch, endpoint }) {
  const saved = hosts.filter(host => !host.deletedAt)
  const recent = saved.filter(host => host.lastConnectAt)
    .sort((a, b) => b.lastConnectAt.localeCompare(a.lastConnectAt))
  const first = !saved.length
  const title = first ? t('欢迎来到远港') : t('欢迎回到远港')
  const manager = h('button', { type: 'button', className: 'sd-welcome-link', onClick: () => onManager() }, t('全部服务器'), icon(h, 'arrow', 16))
  const search = h('button', { type: 'button', className: first ? 'sd-welcome-link' : 'sd-welcome-search', onClick: () => onSearch(),
    'aria-haspopup': 'dialog' }, icon(h, 'search', first ? 16 : 18), first ? t('命令面板') : t('搜索服务器、会话或操作'))
  const actions = h('div', { className: 'sd-welcome-actions' },
    h('button', { type: 'button', onClick: () => onNew() }, icon(h, 'add', 18), t('新建连接')),
    h('button', { type: 'button', onClick: () => onImport() }, icon(h, 'download', 17), t('导入连接')))
  return h('section', { className: 'sd-welcome', 'data-first': String(first), 'aria-label': title },
    harbor(h),
    h('div', { className: 'sd-welcome-scroll' },
      h('div', { className: 'sd-welcome-copy' },
        h('div', { className: 'sd-welcome-line' },
          h('span', { className: 'sd-welcome-kicker', lang: 'en' }, 'QUIET HARBOR'),
          h('button', { type: 'button', className: 'sd-welcome-link', onClick: () => onWorkbench() }, icon(h, 'workspace', 16), t('进入工作台'))),
        h('h2', null, title),
        first && h('p', null, t('新建 SSH 连接，或导入已有配置。')),
        first ? actions : search,
        h('div', { className: 'sd-welcome-line' },
          first ? search : h('h3', null, recent.length ? t('最近连接') : t('已保存的服务器')), manager),
        !first && h('ul', null, (recent.length ? recent : saved).slice(0, 3).map(host => serverRow(h, host, onConnect, endpoint, marks[host.id]))),
        !first && actions,
        first && h('div', { className: 'sd-welcome-hint' }, icon(h, 'lock', 15), t('首次连接时，请核对服务器指纹。')))))
}
