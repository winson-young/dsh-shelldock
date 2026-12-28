// Keep at most one *idle*, read-only directory channel per SSH client. Never cache
// directory data or lend an active channel to another request (including writes).
const idle = new WeakMap()
const IDLE_MS = 8000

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

export async function withDirectorySftp(client, read, fresh = false) {
  const reused = !fresh && idle.get(client)?.take()
  const channel = reused || await new Promise((resolve, reject) => {
    client.sftp((error, sftp) => error ? reject(error) : resolve(sftp))
  })
  let failed = false
  const markFailed = () => { failed = true }
  channel.once?.('close', markFailed)
  channel.once?.('error', markFailed)
  try {
    const result = await read(channel)
    if (failed || channel.readable === false) throw new Error('SFTP session closed')
    park(client, channel)
    return result
  } catch (error) {
    // ssh2 rejects outstanding requests on EOF. Decide before our own end()
    // can emit close synchronously. Never replay a directory permission error.
    const interrupted = failed || error?.message === 'SFTP session closed' || error?.message === 'No response from server' || error?.code === 7
    end(channel)
    if (reused && interrupted) return withDirectorySftp(client, read, true)
    throw error
  } finally {
    channel.off?.('close', markFailed)
    channel.off?.('error', markFailed)
  }
}
