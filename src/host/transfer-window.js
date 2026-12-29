import { performance } from 'node:perf_hooks'

export const TRANSFER_CHUNK_BYTES = 64 * 1024
export const MAX_TRANSFER_BUFFERS = 64

// One process-wide pool, not one per task/file. FIFO handoff prevents a busy
// channel from recapturing every released slot while other channels wait.
const free = []
const waiting = []
let allocated = 0

async function acquireBuffer() {
  if (free.length) return free.pop()
  if (allocated < MAX_TRANSFER_BUFFERS) {
    const buffer = Buffer.allocUnsafe(TRANSFER_CHUNK_BYTES)
    allocated++
    return buffer
  }
  return new Promise(resolve => waiting.push(resolve))
}

function releaseBuffer(buffer) {
  if (waiting.length) waiting.shift()(buffer)
  else free.push(buffer)
}

function windowLimit(config, direction) {
  switch (config?.mode) {
    case 'compatible': return 1
    case 'conservative': return 4
    case 'fast': return 32
    case 'custom': {
      const value = config[direction]
      if (Number.isInteger(value)) return Math.max(1, Math.min(MAX_TRANSFER_BUFFERS, value))
      break
    }
  }
  return direction === 'download' ? 32 : 16
}

// A controller lives for the entire manifest. Compare goodput and mean remote
// response time across groups of completions. Do not count throttle waits as
// server latency or raise the window indefinitely on a throughput plateau.
export function createTransferWindow(direction, hooks, now = () => performance.now()) {
  const config = hooks.performance
  const configured = windowLimit(config, direction)
  const limit = config?.limited ? Math.min(4, configured) : configured
  const auto = !config?.mode || config.mode === 'auto'
  let width = auto ? Math.min(limit, configured / 4) : limit
  let previous
  let since = now()
  let count = 0, bytes = 0, latency = 0
  let steady = 0
  hooks.onWindow?.(width)

  function setWidth(value) {
    const next = Math.min(limit, Math.max(1, value))
    if (next !== width) {
      width = next
      hooks.onWindow?.(width)
    }
  }

  function reset(time) {
    since = time
    count = bytes = latency = 0
  }

  return {
    get width() { return width },
    sample(size, responseMs) {
      if (!auto) return
      bytes += size
      latency += responseMs
      if (++count < Math.max(8, width * 2)) return
      const time = now()
      const rate = bytes / Math.max(1, time - since)
      const delay = latency / count
      if (previous && (rate < previous.rate * 0.75 || (delay > previous.delay * 1.5 + 2 && rate < previous.rate * 1.05))) {
        setWidth(Math.floor(width * 0.75))
        steady = 0
      } else if (!previous || rate > previous.rate * 1.05 || ++steady >= 3) {
        setWidth(width + Math.max(1, Math.floor(width / 4)))
        steady = 0
      }
      previous = { rate, delay }
      reset(time)
    },
    failed() {
      if (!auto) return
      // Back off for subsequent files. A failed WRITE may have reached the
      // server: never replay the request or silently restart the file.
      setWidth(Math.floor(width / 2))
      previous = undefined
      steady = 0
      reset(now())
    },
  }
}

// Keep only O(window) promises. The first error closes admission immediately;
// the caller may close the handle / unlink the part only after every worker exits.
export function runBounded(count, capacity, work) {
  const controller = new AbortController()
  return new Promise((resolve, reject) => {
    let next = 0, active = 0, stopped = false, failure
    const check = () => { if (stopped) throw failure }
    function pump() {
      while (!stopped && next < count && active < capacity()) {
        active++
        run(next++)
      }
      if (!active) {
        if (stopped) reject(failure)
        else resolve()
      }
    }
    async function run(index) {
      try { await work(index, check, controller.signal) }
      catch (error) {
        if (!stopped) {
          stopped = true
          failure = error
          controller.abort(error)
        }
      } finally {
        active--
        pump()
      }
    }
    pump()
  })
}

export async function transferChunks(size, window, hooks, copy) {
  const chunks = Math.ceil(size / TRANSFER_CHUNK_BYTES)
  try {
    await runBounded(chunks, () => window.width, async (index, check, signal) => {
      const position = index * TRANSFER_CHUNK_BYTES
      const length = Math.min(TRANSFER_CHUNK_BYTES, size - position)
      let responseMs = 0
      const checkpoint = async () => {
        check()
        await hooks.checkpoint()
        check()
      }
      const request = async send => {
        await checkpoint()
        const start = performance.now()
        const result = await send()
        responseMs += performance.now() - start
        return result
      }
      // Reserve once per logical block before acquiring scarce buffers. A
      // short reply only consumes the remainder of this same reservation.
      if (hooks.throttle) {
        await checkpoint()
        await hooks.throttle(length, signal)
        await checkpoint()
      }
      const buffer = await acquireBuffer()
      try {
        await checkpoint()
        await copy(buffer, length, position, request, checkpoint)
        await checkpoint()
        await hooks.onBytes(length)
        window.sample(length, responseMs)
      } finally { releaseBuffer(buffer) }
    })
  } catch (error) {
    if (error?.code !== 'TRANSFER_CANCELLED') window.failed()
    throw error
  }
  return { bytes: size, chunks }
}
