import { identity } from './process-model.js'

export const columns = ['pid', 'name', 'localIp', 'localPort', 'proto', 'remoteCount', 'connectionCount', 'upBps', 'downBps', 'upBytes', 'downBytes']
export const DEFAULT_SORT = { key:'connectionCount', descending:true }
const PAGE_SIZE = 100
const collator = new Intl.Collator(undefined, { numeric:true, sensitivity:'base' })

export function sortBy(previous, key) {
  return { key, descending:previous.key === key ? !previous.descending : columns.indexOf(key) >= 5 }
}

function matches(row, term) {
  if (!term) return true
  const has = value => value != null && String(value).toLowerCase().includes(term)
  const endpoint = (ip, port) => ip && (has(ip + ':' + port) || (ip.includes(':') && has(`[${ip}]:${port}`)))
  return has(row.name) || has(row.pid) || has(row.proto) || endpoint(row.localIp, row.localPort) ||
    row.connections.some(c => endpoint(c.remoteIp, c.remotePort)) || row.extraPeers?.some(has)
}

export function networkPage(entries, { query = '', page = 0, selection, owner, sort = DEFAULT_SORT } = {}) {
  const term = query.trim().toLowerCase()
  const rows = entries.filter(row => owner ? identity(row) === owner : matches(row, term))
  const { key, descending } = sort
  rows.sort((a, b) => {
    const x = a[key], y = b[key]
    if (x == null || y == null) return Number(x == null) - Number(y == null)
    const order = typeof x === 'number' ? x - y : collator.compare(x, y)
    return (descending ? -order : order) || collator.compare(a.id, b.id)
  })
  const index = selection ? rows.findIndex(row => row.id === selection) : -1
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const current = index < 0 ? Math.min(page, pages - 1) : Math.floor(index / PAGE_SIZE)
  const start = current * PAGE_SIZE
  return { rows:rows.slice(start, start + PAGE_SIZE), count:rows.length, pages, current, selected:rows[index] }
}
