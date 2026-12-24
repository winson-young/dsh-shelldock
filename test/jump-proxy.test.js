import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { EventEmitter } from 'node:events'
import ssh2 from 'ssh2'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
class MemoryCredentials {
  constructor() { this.records = new Map() }
  async readRecord(key) { return this.records.has(key) ? structuredClone(this.records.get(key)) : undefined }
  async describeRecord(key) { const record = this.records.get(key); return { configured: !!record, ...(record ? { kind: record.kind } : {}), writable: true } }
  async modifyRecord(key, update) { const next = await update(this.records.has(key) ? structuredClone(this.records.get(key)) : undefined); if (next !== undefined) this.records.set(key, structuredClone(next)) }
  async deleteRecord(key) { this.records.delete(key) }
}
test('a configured jump forwards a carrier to the independent HTTP proxy and only the target SSH client owns the tunnel stream', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-jump-proxy-'))
  const store = openShellDockStore({ dataDir:dir })
  const credentials = new MemoryCredentials()
  const proxySockets = new Set()
  const request = { host:null, port:null }
  const upstreamSockets = new Set()
  const track = socket => { track.all.add(socket); socket.on('error', () => {}); socket.on('close', () => track.all.delete(socket)); return socket }
  track.all = new Set()
  const ssh = new ssh2.Server({ hostKeys:[ssh2.utils.generateKeyPairSync('rsa', { bits:2048 }).private] }, client => {
    client.on('error', () => {})
    client.on('authentication', context => { if (context.method === 'password' && context.username === 'alice' && context.password === 'target-secret') return context.accept(); context.reject(['password']) })
  })
  await new Promise(resolve => ssh.listen(0, '127.0.0.1', resolve))
  const targetPort = ssh.address().port
  const proxy = net.createServer(client => {
    proxySockets.add(client); client.on('error', () => {}); client.on('close', () => proxySockets.delete(client))
    let buffer = Buffer.alloc(0)
    const onData = chunk => {
      buffer = Buffer.concat([buffer,chunk]); const end = buffer.indexOf('\r\n\r\n'); if (end < 0) return
      const match = /^CONNECT ([^ ]+) HTTP\/1\.[01]\r\n/.exec(buffer.subarray(0,end).toString('latin1')); if (!match) return client.destroy()
      const at = match[1].lastIndexOf(':'); request.host = match[1].slice(0,at); request.port = Number(match[1].slice(at+1)); client.removeListener('data',onData)
      const upstream = track(net.connect({ host:request.host, port:request.port })); upstream.once('connect', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.pipe(client); client.pipe(upstream) }); upstream.once('error', () => client.destroy())
    }
    client.on('data',onData)
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const forwardCalls = []; let fakeClients = 0; let fakeSock = null; let targetClients = 0; let serviceDisposed = false
  const factory = () => { if (fakeClients++ % 2 === 0) { const client = new EventEmitter(); client.closed = false; client.forwardOut = (sourceAddress, sourcePort, destinationHost, destinationPort, callback) => { forwardCalls.push({ sourceAddress, sourcePort, destinationHost, destinationPort }); fakeSock = track(net.connect({ host:destinationHost, port:destinationPort })); queueMicrotask(() => fakeSock.once('connect', () => callback(null,fakeSock)).once('error', error => callback(error))) }; client.connect = config => { client.config = config; queueMicrotask(() => { if (client.closed) return; if (client.closed || serviceDisposed) return; client.emit('ready') }) }; const stop = () => { if (client.closed) return; client.closed = true; fakeSock?.destroy(); queueMicrotask(() => client.emit('close')) }; client.end = stop; client.destroy = stop; return client } targetClients++; return new ssh2.Client() }
  const service = createConnectionService({ store, getCredentials:() => credentials, sshClientFactory:factory, readyTimeout:2000 })
  t.after(async () => { serviceDisposed = true; await service.dispose(); for (const socket of track.all) socket.destroy(); await new Promise(resolve => proxy.close(resolve)); await new Promise(resolve => ssh.close(resolve)); store.close(); fs.rmSync(dir, { recursive:true, force:true }) })
  const outer = await service.saveHost({ name:'Outer', address:'outer.bastion.test', port:22, username:'ops', authType:'password', credential:{ mode:'set', value:'jump-secret' } })
  const target = await service.saveHost({ name:'Target', address:'127.0.0.1', port:targetPort, username:'alice', authType:'password', credential:{ mode:'none' }, options:{ jump:{ hostId:outer.id }, proxy:{ mode:'http', host:'127.0.0.1', port:proxy.address().port } } })
  let challenge; await assert.rejects(service.connect({ id:target.id, password:'target-secret' }), error => { challenge = error; return error.code === 'HOST_KEY_UNKNOWN' })
  assert.deepEqual(forwardCalls, [{ sourceAddress:'127.0.0.1', sourcePort:0, destinationHost:'127.0.0.1', destinationPort:proxy.address().port }]); assert.deepEqual(request,{ host:'127.0.0.1', port:targetPort }); assert.equal(targetClients,1); assert.equal(service.getSessions().length,0)
  await service.trustHostKey({ challengeId:challenge.details.challengeId })
  const session = await service.connect({ id:target.id, password:'target-secret' })
  assert.deepEqual(session.proxy,{ mode:'http', host:'127.0.0.1', port:proxy.address().port }); assert.equal(session.jumps.length,1); assert.equal(forwardCalls.length,2); assert.equal(targetClients,2); assert.equal(service.getSessions().length,1); assert.ok(!JSON.stringify(session).includes('target-secret')); assert.ok(!JSON.stringify(session).includes('jump-secret'))
  await service.disconnect({ sessionId:session.sessionId }); assert.equal(service.getSessions().length,0)
})