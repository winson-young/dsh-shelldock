/** Per-hop OpenSSH keepalive over the existing SSH transport, including forwarded sockets. */
export const KEEPALIVE_FAILURE_LIMIT = 3
export const KEEPALIVE_RESPONSE_TIMEOUT_MS = 15000

// ssh2 1.17.0: Protocol.ping() has no callback parameter. Like Client.sendKA,
// reserve one FIFO slot per GLOBAL_REQUEST, even if a previous probe timed out.
// Removing a sent request would route its late reply to an unrelated operation.
function ping(client, reply) {
  const callbacks = client._callbacks
  if (!Array.isArray(callbacks) || typeof client._protocol?.ping !== 'function') throw new Error('SSH keepalive unavailable')
  callbacks.push(reply)
  try { client._protocol.ping() } catch (error) {
    const index = callbacks.lastIndexOf(reply)
    if (index !== -1) callbacks.splice(index, 1)
    throw error
  }
}

export function createKeepalive({ client, intervalMs, timeoutMs = KEEPALIVE_RESPONSE_TIMEOUT_MS, maxFailures = KEEPALIVE_FAILURE_LIMIT, onTimeout, schedule = setTimeout, cancel = clearTimeout, onSend = null } = {}) {
  let active = false
  let timer = null
  let failures = 0
  let waiting = false
  let generation = 0

  function arm(fn, delay) {
    if (timer !== null) cancel(timer)
    timer = schedule(fn, delay)
    timer?.unref?.()
  }

  function stop() {
    active = waiting = false
    if (timer !== null) cancel(timer)
    timer = null
  }

  function expire() {
    timer = null
    if (!active || !waiting) return
    if (++failures < maxFailures) return send()
    stop()
    onTimeout?.({ failures })
  }

  function send() {
    if (!active) return
    const token = generation
    waiting = true
    arm(expire, Math.min(timeoutMs, intervalMs))
    try {
      ping(client, failed => {
        // Both REQUEST_SUCCESS (false) and REQUEST_FAILURE (true) prove liveness.
        // An Error from ssh2 draining the queue on close is not a reply.
        if (typeof failed !== 'boolean' || !waiting || token !== generation) return
        failures = 0
        waiting = false
        arm(send, intervalMs)
      })
    } catch { return /* A failed send follows the same bounded timeout path. */ }
    onSend?.({ failures })
  }

  return {
    start() {
      if (active || !Number.isFinite(intervalMs) || intervalMs <= 0) return false
      active = true
      generation++
      failures = 0
      arm(send, intervalMs)
      return true
    },
    stop,
    state: () => ({ active, waiting, failures, intervalMs }),
  }
}
