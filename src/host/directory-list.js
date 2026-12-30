/** SFTP v3 directory reads. ssh2's string overload drains the whole directory;
 * the handle overload returns one NAME packet at a time. */
function entryType(mode) {
  const kind = (typeof mode === 'number' ? mode : 0) & 0o170000
  if (kind === 0o040000) return 'directory'
  if (kind === 0o120000) return 'symlink'
  return kind === 0o100000 || kind === 0 ? 'file' : 'other'
}

// FILE-02 uses this hint only for display/sorting. A target that exists but is
// unreadable (EACCES etc.) is not a broken link; only a missing or looping target is.
function isMissingSymlinkTarget(error) {
  const code = error?.code
  if (code === 3 || code === 'EACCES' || code === 'EPERM') return false
  if (code === 2 || code === 40 || code === 'ENOENT' || code === 'ELOOP') return true
  return /no such file|not exist|does not exist|too many levels|symbolic link loop|ELOOP|ENOENT/i.test(String(error?.message || ''))
}

function call(sftp, signal, method, ...args) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const finish = (error, value) => {
      signal.removeEventListener('abort', abort)
      if (error) reject(error); else resolve(value)
    }
    try {
      // Even on cancellation, attempt CLOSE before discarding the channel.
      if (method !== 'close') signal.throwIfAborted()
      sftp[method](...args, finish)
      if (signal.aborted) abort()
    } catch (error) { finish(error) }
  })
}

function itemFor({ filename, attrs }) {
  attrs ??= {}
  const type = entryType(attrs.mode)
  return {
    name: filename,
    type,
    // A link’s lstat size is the length of its target string, not a file size.
    size: type === 'symlink' ? null : Number.isFinite(attrs.size) ? attrs.size : 0,
    mtime: Number.isFinite(attrs.mtime) ? new Date(attrs.mtime * 1000).toISOString() : null,
    permissions: (Number(attrs.mode) & 0o7777).toString(8).padStart(3, '0'),
  }
}

// At most four links (eight SFTP requests) across ALL batches in this listing.
// Only the final snapshot waits for metadata; READDIR remains independent.
function linkProbes(run, path, signal) {
  const queue = []
  const workers = Array(4).fill(null)
  let next = 0
  async function probe(slot) {
    while (!signal.aborted && next < queue.length) {
      const item = queue[next++]
      const targetPath = path.replace(/\/+$/, '') + '/' + item.name
      const [link, target] = await Promise.allSettled([
        run('readlink', targetPath), run('stat', targetPath),
      ])
      if (link.status === 'fulfilled') item.linkTarget = link.value
      if (target.status === 'fulfilled') {
        item.targetType = entryType(target.value?.mode)
        if (item.targetType === 'file' && Number.isFinite(target.value?.size)) item.size = target.value.size
      } else if (isMissingSymlinkTarget(target.reason)) item.broken = true
    }
    workers[slot] = null
  }
  return {
    add(batch) {
      for (const item of batch) if (item.type === 'symlink') queue.push(item)
      for (let i = 0; i < workers.length && next < queue.length && !signal.aborted; i++) {
        if (!workers[i]) workers[i] = probe(i)
      }
    },
    finish() { return Promise.all(workers) },
  }
}

async function readPackets(sftp, run, handle, consume) {
  // ssh2 normally strips dot entries. Request the raw packet so an all-dot
  // packet cannot be confused with an empty list used as EOF by some adapters.
  const options = sftp.readdir.length >= 3 ? [{ full: true }] : []
  for (;;) {
    let packet
    try {
      packet = await run('readdir', handle, ...options)
    } catch (error) {
      if (error?.code === 1 || error?.code === 'EOF') return
      throw error
    }
    if (packet === false || packet?.length === 0) return
    await consume(packet)
  }
}

export async function readDirectory(sftp, requested, onBatch, signal) {
  const run = (method, ...args) => call(sftp, signal, method, ...args)
  const handles = typeof sftp.opendir === 'function' && typeof sftp.close === 'function'
  // Both operations are read-only, against the same unmodified path. Resolve
  // the display path on the same round trip as opening the directory.
  const [resolved, opened] = await Promise.allSettled([
    run('realpath', requested), handles && run('opendir', requested),
  ])
  const handle = opened.status === 'fulfilled' && handles ? opened.value : undefined
  const entries = []
  let path, probes
  try {
    if (resolved.status === 'rejected') throw resolved.reason
    path = resolved.value
    if (typeof path !== 'string' || !path) throw new Error('远端 SFTP 未能解析当前目录路径')
    if (!path.startsWith('/')) path = '/' + path.replace(/^\.\//, '')
    if (opened.status === 'rejected') throw opened.reason
    probes = linkProbes(run, path, signal)
    async function consume(packet) {
      const batch = []
      for (const entry of packet) {
        if (!entry || entry.filename === '.' || entry.filename === '..') continue
        const item = itemFor(entry)
        batch.push(item)
        entries.push(item)
      }
      if (!batch.length) return
      if (onBatch) await onBatch({
        type: 'batch', path,
        entries: batch.map(item => item.type === 'symlink' ? { ...item, pending: true } : item),
      }, signal)
      probes.add(batch)
    }
    if (handles) await readPackets(sftp, run, handle, consume)
    else await consume(await run('readdir', path))
  } catch (error) {
    // Preserve a REALPATH/READDIR denial even when cleanup also fails.
    if (handle != null) await run('close', handle).catch(() => {})
    throw error
  }
  if (handle != null) await run('close', handle)
  await probes.finish()
  signal.throwIfAborted()
  const folder = entry => entry.type === 'directory' || entry.targetType === 'directory'
  entries.sort((a, b) => folder(b) - folder(a) || a.name.localeCompare(b.name))
  return { path, entries }
}
