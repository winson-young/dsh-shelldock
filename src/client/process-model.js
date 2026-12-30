// A recycled PID is not an identity. Rows without a start tick are display-only.
export function identity(row) {
  return row?.startTime == null ? null : `${row.pid}:${row.startTime}`
}

export const DEFAULT_SORT = { key: 'cpu', descending: true }
export const PAGE_SIZE = 100
export function sortBy(sort, key) {
  return { key, descending: sort.key === key ? !sort.descending : key === 'rssBytes' || key === 'cpu' }
}

export function processPage(entries, { query, sort, selection, page, owner }) {
  const needle = query.trim().toLowerCase()
  const rows = entries.filter(row => owner ? identity(row) === owner : !needle || [row.name, row.command, row.user].some(value => value?.toLowerCase().includes(needle)))
  const { key, descending } = sort
  rows.sort((a, b) => {
    const x = a[key], y = b[key]
    if (x == null || y == null) return (x == null) - (y == null) || a.pid - b.pid
    const cmp = typeof x === 'number' ? x - y : x.localeCompare(y)
    return (descending ? -cmp : cmp) || a.pid - b.pid
  })
  const count = rows.length, pages = Math.max(1, Math.ceil(count / PAGE_SIZE))
  const index = selection ? rows.findIndex(row => identity(row) === selection) : -1
  const current = index >= 0 ? Math.floor(index / PAGE_SIZE) : Math.min(page, pages - 1)
  const start = current * PAGE_SIZE
  return { count, pages, current, selected: rows[index], rows: rows.slice(start, start + PAGE_SIZE) }
}

export { createPoller } from './tool-poll.js'
