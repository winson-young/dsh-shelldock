import { EventEmitter } from 'node:events'

const defaultMode = node => node.kind === 'directory' ? 0o040755 : node.kind === 'symlink' ? 0o120777 : 0o100644
const attrs = node => ({ mtime: node.mtime, mode: node.mode ?? defaultMode(node), size: node.bytes?.length || 0, ...(node.uid !== undefined ? { uid: node.uid } : {}), ...(node.gid !== undefined ? { gid: node.gid } : {}), isDirectory: () => node.kind === 'directory', isFile: () => node.kind === 'file', isSymbolicLink: () => node.kind === 'symlink' })
const gone = () => Object.assign(new Error('No such file'), { code: 2, level: 'server' })

/** In-memory SFTP fixture for the editor service: real readFile/lstat semantics and injectable failures. */
export class FakeSftp {
  constructor() { this.nodes = new Map([['/', { kind: 'directory' }]]); this.handles = new Map(); this.next = 1; this.failures = new Map(); this.prefixFailures = []; this.whereFailures = []; this.afterFailures = []; this.calls = []; this.afterRead = null; this.afterOpenRead = null; this.user = { uid: 1000, gid: 1000 } }
  ensureParents(target) { const parts = target.split('/').filter(Boolean); let at = ''; for (let i = 0; i < parts.length - 1; i += 1) { at += '/' + parts[i]; if (!this.nodes.has(at)) this.nodes.set(at, { kind: 'directory' }) } }
  put(target, value, meta = {}) { this.ensureParents(target); this.nodes.set(target, { kind: 'file', bytes: Buffer.from(value), mode: meta.mode ?? 0o100644, uid: meta.uid ?? this.user.uid, gid: meta.gid ?? this.user.gid }); return this }
  dir(target) { this.ensureParents(target); this.nodes.set(target, { kind: 'directory' }); return this }
  link(target) { this.nodes.set(target, { kind: 'symlink' }); return this }
  remove(target) { this.nodes.delete(target); return this }
  value(target) { return this.nodes.get(target)?.bytes }
  names(directory) { const prefix = directory + '/'; return [...this.nodes.keys()].filter(key => key.startsWith(prefix) && !key.slice(prefix.length).includes('/')).map(key => key.slice(prefix.length)).sort() }
  fail(method, target, code) { this.failures.set(method + ' ' + target, code); return this }
  failPrefix(method, prefix, code) { this.prefixFailures.push([method, prefix, code]); return this }
  /** Fail only when the method's arguments match, so a rollback rename keeps working. */
  failWhere(method, predicate, code) { this.whereFailures.push([method, predicate, code]); return this }
  /** Apply the operation on the server, then lose the response (ambiguous transport failure). */
  failAfter(method, predicate, code) { this.afterFailures.push([method, predicate, code]); return this }
  clearFailures() { this.failures.clear(); this.prefixFailures = []; this.whereFailures = []; this.afterFailures = []; return this }
  methods() { return this.calls.map(call => call[0]) }
  channel() {
    const channel = new EventEmitter(); const self = this
    const call = (method, args, cb) => {
      self.calls.push([method, ...args]); const target = args[0]
      const node = typeof target === 'string' ? self.nodes.get(target) : null
      const missing = () => { const error = gone(); error.message += ': ' + method + ' ' + String(target); return error }
      const injected = self.failures.get(method + ' ' + target)
        ?? self.prefixFailures.find(([name, prefix]) => name === method && typeof target === 'string' && target.startsWith(prefix))?.[2]
        ?? self.whereFailures.find(([name, predicate]) => name === method && predicate(args))?.[2]
      if (injected !== undefined) return queueMicrotask(() => cb(Object.assign(new Error(method + ' failed: ' + target), { code: injected })))
      const respond = () => {
        if (method === 'lstat') return node ? cb(null, attrs(node)) : cb(missing())
        if (method === 'readFile') { if (!node || node.kind !== 'file') return cb(missing()); return cb(null, Buffer.from(node.bytes)) }
        if (method === 'open') {
          const flag = args[1]
          if (!flag.includes('w') && !flag.includes('x')) { if (!node || node.kind !== 'file') return cb(missing()); const handle = 'r' + self.next++; self.handles.set(handle, { path: target, node, mode: 'r' }); if (self.afterOpenRead) self.afterOpenRead(handle, target, self); return cb(null, handle) }
          if (node && flag.includes('x')) return cb(Object.assign(new Error('File exists'), { code: 4 }))
          self.ensureParents(target); self.nodes.set(target, { kind: 'file', bytes: Buffer.alloc(0), mode: args[2]?.mode ?? 0o600, uid: self.user.uid, gid: self.user.gid }); const handle = 'w' + self.next++; self.handles.set(handle, { path: target, mode: 'w' }); const lost = self.afterFailures.find(([name, predicate]) => name === 'open' && predicate(args)); return cb(lost ? Object.assign(new Error(method + ' response lost: ' + target), { code: lost[2] }) : null, lost ? undefined : handle)
        }
        if (method === 'write') {
          const [handle, buffer, offset, length, position] = args; const entry = self.handles.get(handle)
          if (!entry || entry.mode !== 'w') return cb(Object.assign(new Error('Bad handle'), { code: 4 }))
          const item = self.nodes.get(entry.path); const end = position + length
          if (item.bytes.length < end) { const grown = Buffer.alloc(end); item.bytes.copy(grown); item.bytes = grown }
          buffer.copy(item.bytes, position, offset, offset + length); return cb(null, length)
        }
        if (method === 'fstat') { const entry = self.handles.get(args[0]); const item = entry && (entry.node || self.nodes.get(entry.path)); return item ? cb(null, attrs(item)) : cb(missing()) }
        if (method === 'read') {
          const [handle, buffer, , length, position] = args; const entry = self.handles.get(handle); const item = entry && (entry.node || self.nodes.get(entry.path))
          if (!item || item.kind !== 'file') return cb(missing())
          const take = Math.max(0, Math.min(length, item.bytes.length - position)); if (take) item.bytes.copy(buffer, 0, position, position + take); if (take && self.afterRead) self.afterRead(item, self, take); return cb(null, take)
        }
        if (method === 'close') { if (!self.handles.has(args[0])) return cb(Object.assign(new Error('Bad handle'), { code: 4 })); self.handles.delete(args[0]); return cb(null) }
        if (method === 'mkdir') { if (node) return cb(Object.assign(new Error('Already exists'), { code: 4 })); self.ensureParents(target); self.nodes.set(target, { kind: 'directory' }); return cb(null) }
        if (method === 'rename' || method === 'ext_openssh_rename') {
          const dest = args[1]; if (!node) return cb(gone()); if (method === 'rename' && self.nodes.has(dest)) return cb(Object.assign(new Error('Target exists'), { code: 4 }))
          self.nodes.set(dest, node); self.nodes.delete(target)
          const after = self.afterFailures.find(([name, predicate]) => name === method && predicate(args))
          return cb(after ? Object.assign(new Error(method + ' response lost: ' + target), { code: after[2] }) : null)
        }
        if (method === 'unlink') { if (!node) return cb(missing()); if (node.kind === 'directory') return cb(Object.assign(new Error('Is directory'), { code: 4 })); self.nodes.delete(target); return cb(null) }
        if (method === 'setstat') {
          if (!node) return cb(missing())
          const update = args[1] || {}
          if (update.mode !== undefined) node.mode = (node.mode & ~0o7777) | (update.mode & 0o7777)
          if (update.uid !== undefined) node.uid = update.uid
          if (update.gid !== undefined) node.gid = update.gid
          return cb(null)
        }
        if (method === 'readdir') { if (!node || node.kind !== 'directory') return cb(missing()); return cb(null, self.names(target).map(filename => ({ filename }))) }
        cb(new Error('Unexpected SFTP method ' + method))
      }
      queueMicrotask(respond)
    }
    for (const method of ['lstat', 'readFile', 'open', 'fstat', 'read', 'write', 'close', 'mkdir', 'rename', 'ext_openssh_rename', 'unlink', 'readdir', 'setstat']) channel[method] = (...args) => { const cb = args.pop(); call(method, args, cb) }
    channel.end = () => channel.emit('close')
    channel.destroy = () => channel.emit('close')
    return channel
  }
}
