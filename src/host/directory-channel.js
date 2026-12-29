// Keep at most one *idle*, read-only directory channel per SSH client. Never cache
// directory data or lend an active channel to another request (including writes).
const idle = new WeakMap()
const pools = new WeakMap()
const IDLE_MS = 60_000

function end(channel) {
  try { channel.end() } catch { /* already disconnected */ }
}

function park(client, channel) {
  if (idle.has(client) || !channel.once || !client.once || channel.readable === false) {
    end(channel)
    return
  }
  const timer = setTimeout(close, IDLE_MS)
  timer.unref()
  function take() {
    idle.delete(client)
    clearTimeout(timer)
    client.off('close', close)
    channel.off('close', take)
    channel.off('end', close)
    channel.off('error', close)
    return channel
  }
  function close() { end(take()) }
  client.once('close', close)
  channel.once('close', take)
  channel.once('end', close)
  channel.once('error', close)
  idle.set(client, { take, close })
}

// Do not occupy a server session slot needed by edits, mutations or transfers.
export function releaseIdleDirectory(client) {
  const slot = idle.get(client)
  if (!slot) return false
  slot.close()
  return true
}

export function openFreshSftp(client, callback) {
  releaseIdleDirectory(client)
  client.sftp(callback)
}

// Permit one spare while an earlier navigation is finishing. Waiting listings
// share a per-client queue, not an active SSH channel or cached directory data.
function reserve(pool, signal) {
  signal.throwIfAborted()
  if (pool.active < 2) { pool.active++; return }
  return new Promise((resolve, reject) => {
    function resume() {
      signal.removeEventListener('abort', cancel)
      resolve()
    }
    function cancel() {
      pool.waiters.delete(resume)
      reject(signal.reason)
    }
    pool.waiters.add(resume)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

function release(client, pool) {
  const [resume] = pool.waiters
  if (resume) {
    pool.waiters.delete(resume)
    resume()
  } else if (--pool.active === 0) {
    client.off?.('close', pool.close)
    pools.delete(client)
  }
}

function open(client, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const finish = (error, channel) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted && channel) end(channel)
      if (error) reject(error); else resolve(channel)
    }
    try { client.sftp(finish) } catch (error) { finish(error) }
  })
}

async function readChannel(client, read, signal, canRetry) {
  signal.throwIfAborted()
  const reused = idle.get(client)?.take()
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const channel = (attempt === 0 && reused) || await open(client, signal)
    const failed = new AbortController()
    const fail = () => failed.abort(new Error('SFTP session closed'))
    channel.once?.('close', fail)
    channel.once?.('end', fail)
    channel.once?.('error', fail)
    try {
      const active = AbortSignal.any([signal, failed.signal])
      active.throwIfAborted()
      const result = await read(channel, active)
      active.throwIfAborted()
      if (channel.readable === false) throw new Error('SFTP session closed')
      park(client, channel)
      return result
    } catch (error) {
      // Retry only a stale lease. Never repeat visible batches or access errors.
      const interrupted = failed.signal.aborted || error?.message === 'SFTP session closed'
        || error?.message === 'No response from server' || error?.code === 7
      failed.abort(error)
      end(channel)
      if (!reused || attempt || !interrupted || signal.aborted || !canRetry()) throw error
    } finally {
      channel.off?.('close', fail)
      channel.off?.('end', fail)
      channel.off?.('error', fail)
    }
  }
}

export async function withDirectorySftp(client, read, { signal, canRetry = () => true } = {}) {
  signal?.throwIfAborted()
  let pool = pools.get(client)
  if (!pool) {
    const closed = new AbortController()
    const close = () => closed.abort(new Error('SFTP session closed'))
    pool = { active: 0, waiters: new Set(), close, signal: closed.signal }
    client.once?.('close', close)
    pools.set(client, pool)
  }
  const lifetime = signal ? AbortSignal.any([signal, pool.signal]) : pool.signal
  await reserve(pool, lifetime)
  try {
    return await readChannel(client, read, lifetime, canRetry)
  } finally {
    release(client, pool)
  }
}
