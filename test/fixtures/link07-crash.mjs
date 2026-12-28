// Child process only. Kill without dispose/close, including inside an uncommitted WAL transaction.
import fs from 'node:fs'
import path from 'node:path'
import { FakeSftp } from './editor-sftp.js'
import { openShellDockStore } from '../../src/host/storage.js'
import { createManagedWorkspace } from '../../src/host/managed-workspace.js'
import { createExternalEditorService } from '../../src/host/external-editor.js'
import { replaceRemoteFile } from '../../src/host/transfer-kernel.js'

const [dir, phase, hostId, remote] = process.argv.slice(2)
const store = openShellDockStore({ dataDir: dir })
const workspace = createManagedWorkspace({ store })
const server = new FakeSftp().put(remote, 'base')
const client = { destroyed: false, sftp: cb => cb(null, server.channel()) }
function crash() {
  fs.writeFileSync(path.join(dir, 'remote-after-crash'), server.value(remote))
  process.kill(process.pid, 'SIGKILL')
}
const set = workspace.setPending
workspace.setPending = input => {
  const result = set(input)
  if (phase === 'rollback' && input.state === 'queued') {
    store.db.exec("BEGIN IMMEDIATE; DELETE FROM workspace_pending; UPDATE workspace_sync SET generation=999;")
    crash()
  }
  if (input.state === phase && (phase !== 'uploading' || input.attemptSha)) crash()
  return result
}
const service = createExternalEditorService({
  workspace, connections: { getSessionHostId: () => hostId, getSessionClient: () => client },
  launch: async () => ({ pid: 1234 }), exposeLocalPaths: true, debounceMs: 40,
  uploadCopy: async options => {
    const result = await replaceRemoteFile(options)
    if (phase === 'newer') fs.writeFileSync(session.localPath, 'newer')
    if (phase === 'published' || phase === 'newer') crash()
    return result
  },
})
const { session } = await service.open({ sessionId: 'S1', path: remote })
if (phase === 'offline') client.destroyed = true
if (phase === 'conflict' || phase === 'remoteOnly') server.put(remote, 'third')
if (phase !== 'remoteOnly') fs.writeFileSync(session.localPath, 'saved')
if (phase === 'remoteOnly' || phase === 'debounce') crash()
setTimeout(() => { throw new Error('Crash phase not reached: ' + phase) }, 7000)
