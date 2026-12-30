// A recycled PID is not an identity. Rows without a start tick are display-only.
export function identity(row) {
  return row?.startTime == null ? null : `${row.pid}:${row.startTime}`
}

export const DEFAULT_SORT = { key: 'cpu', descending: true }
export const PAGE_SIZE = 100
export function sortBy(sort, key) {
  return { key, descending: sort.key === key ? !sort.descending : key === 'rssBytes' || key === 'cpu' }
}

export function processPage(entries, { query, sort, selection, page }) {
  const needle = query.trim().toLowerCase()
  const rows = entries.filter(row => !needle || [row.name, row.command, row.user].some(value => value?.toLowerCase().includes(needle)))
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

// One request per visible mount. Invalidating its token also protects against
// fetch shims which resolve successfully after abort or a quick tab switch.
export function createPoller(read, publish) {
  let active = false, pending, timer
  async function refresh() {
    if (!active || pending) return
    clearTimeout(timer)
    const token = pending = new AbortController()
    const began = Date.now()
    publish({ loading: true })
    const timeout = setTimeout(() => {
      if (pending !== token) return
      pending = null
      token.abort()
      publish({ loading: false, stale: true, error: 'MONITOR_TIMEOUT' })
      timer = setTimeout(refresh, 2000)
    }, 15000)
    token.signal.addEventListener('abort', () => clearTimeout(timeout), { once:true })
    try {
      const data = await read(token.signal)
      if (token.signal.aborted) return
      if (!Array.isArray(data?.entries) || !Number.isFinite(Date.parse(data.sampledAt))) throw Object.assign(new Error(), { code: 'PROCESS_INVALID_OUTPUT' })
      publish({ data, stale: false, loading: false, error: null })
    } catch (error) {
      if (!token.signal.aborted) publish({ stale: true, loading: false, error: error?.code || 'FAILED' })
    } finally {
      clearTimeout(timeout)
      if (token === pending) {
        pending = null
        timer = setTimeout(refresh, Math.max(500, 2000 - (Date.now() - began)))
      }
    }
  }
  function visible(next) {
    if (next === active) return
    active = next
    if (active) return refresh()
    clearTimeout(timer)
    pending?.abort()
    pending = null
  }
  return { refresh, visible }
}
