/** Adapter over DSH's credential records. No local fallback and no value ever enters SQLite. */
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export class CredentialError extends Error {
  constructor(code, message, status = 503, cause) { super(message, cause ? { cause } : undefined); this.name = 'CredentialError'; this.code = code; this.status = status }
}
export function credentialKey(hostId) {
  if (typeof hostId !== 'string' || !ID.test(hostId)) throw new CredentialError('INVALID_HOST_ID', '主机 id 无效', 400)
  return `shelldock/host-${hostId.toLowerCase()}`
}
export function createCredentialVault(getService) {
  function service() {
    let candidate; try { candidate = typeof getService === 'function' ? getService() : getService } catch (error) { throw new CredentialError('CREDENTIAL_SERVICE_UNAVAILABLE', 'DSH 安全凭据服务不可用；ShellDock 不会以明文降级保存', 503, error) }
    if (!candidate || typeof candidate.modifyRecord !== 'function' || typeof candidate.readRecord !== 'function' || typeof candidate.deleteRecord !== 'function') throw new CredentialError('CREDENTIAL_SERVICE_UNAVAILABLE', 'DSH 安全凭据服务不可用；ShellDock 不会以明文降级保存', 503)
    return candidate
  }
  function available() { try { service(); return true } catch { return false } }
  const unavailable = (message, error) => new CredentialError('CREDENTIAL_SERVICE_UNAVAILABLE', message, 503, error)
  async function probe() { try { await service().readRecord(credentialKey('00000000-0000-4000-8000-000000000000')); return true } catch { return false } }
  async function read(hostId) {
    let record; try { record = await service().readRecord(credentialKey(hostId)) } catch (error) { if (error instanceof CredentialError) throw error; throw unavailable('无法读取 DSH 凭据服务；请检查服务状态后重试', error) } if (record === undefined || record === null) return undefined
    const payload = record.kind === 'grant' ? record.payload : undefined
    if (!payload || payload.owner !== 'shelldock' || typeof payload.secret !== 'string' || !['password', 'privateKeyPassphrase'].includes(payload.authType)) throw new CredentialError('CREDENTIAL_RECORD_INVALID', '已保存的凭据记录格式无效，请在连接编辑器中替换或清除', 422)
    return { kind: 'grant', payload: { owner: 'shelldock', authType: payload.authType, secret: payload.secret } }
  }
  async function write(hostId, authType, secret) {
    if (!['password', 'privateKeyPassphrase'].includes(authType) || typeof secret !== 'string' || !secret) throw new CredentialError('INVALID_CREDENTIAL', '凭据内容无效', 400)
    try { await service().modifyRecord(credentialKey(hostId), async () => ({ kind: 'grant', payload: { owner: 'shelldock', authType, secret } })) } catch (error) { if (error instanceof CredentialError) throw error; throw new CredentialError('CREDENTIAL_STORE_FAILED', 'DSH 凭据服务写入失败；连接配置未保存', 503, error) }
  }
  async function remove(hostId) { try { await service().deleteRecord(credentialKey(hostId)) } catch (error) { if (error instanceof CredentialError) throw error; throw new CredentialError('CREDENTIAL_STORE_FAILED', 'DSH 凭据服务清除失败；连接配置未保存', 503, error) } }
  async function describe(hostId) { const record = await read(hostId); return { configured: !!record, authType: record?.payload.authType || null } }
  async function restore(hostId, previous) { if (previous) await write(hostId, previous.payload.authType, previous.payload.secret); else await remove(hostId) }
  return { available, probe, read, write, remove, describe, restore }
}
export const vaultInternals = { ID }
