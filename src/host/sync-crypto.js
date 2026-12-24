/** Whole-payload sync encryption (AES-256-GCM). Keys and plaintext never touch SQLite or disk here. */
import crypto from 'node:crypto'

export const SYNC_ENVELOPE_FORMAT = 'shelldock-sync'
export const SYNC_ENVELOPE_VERSION = 1
export const SYNC_ALGORITHM = 'aes-256-gcm'
export const SYNC_KEY_BYTES = 32
export const SYNC_NONCE_BYTES = 12
export const SYNC_TAG_BYTES = 16
export const SYNC_CONFLICT_POLICIES = Object.freeze(['ask', 'local', 'remote'])

export class SyncCryptoError extends Error {
  constructor(code, message, options) { super(message, options); this.name = 'SyncCryptoError'; this.code = code }
}

function keyBytes(key) {
  const isBytes = Buffer.isBuffer(key) || key instanceof Uint8Array
  if (!isBytes || key.length !== SYNC_KEY_BYTES) throw new SyncCryptoError('SYNC_INVALID_KEY', '同步密钥必须是外部传入的 32 字节（AES-256）原始密钥；本模块不保存密钥')
  return Buffer.from(key)
}

function aadBase64(context) {
  if (context === undefined || context === null) return ''
  if (typeof context === 'string') return Buffer.from(context, 'utf8').toString('base64url')
  if (Buffer.isBuffer(context) || context instanceof Uint8Array) return Buffer.from(context).toString('base64url')
  throw new SyncCryptoError('SYNC_INVALID_AAD', 'AAD 绑定上下文必须是文本或字节')
}

// The authenticated header binds format, version, algorithm, caller AAD context and the random nonce.
function canonicalAad({ version, algorithm, aad, nonce }) {
  return Buffer.from(SYNC_ENVELOPE_FORMAT + '|v' + version + '|' + algorithm + '|' + aad + '|' + nonce.toString('base64url'), 'utf8')
}

function authFailed() { return new SyncCryptoError('SYNC_AUTH_FAILED', '同步载荷认证失败：密钥不匹配、AAD 不一致或密文被篡改；未返回任何明文') }

function decodeBase64(value, label) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new SyncCryptoError('SYNC_FORMAT_INVALID', '同步密文格式无效：' + label + ' 不是规范的 Base64')
  return Buffer.from(value, 'base64')
}

/** Encrypt one complete payload. Returns a JSON envelope string; the caller's key is never included. */
export function encryptSyncPayload(data, key, options = {}) {
  const keyBuf = keyBytes(key)
  const plain = typeof data === 'string' ? Buffer.from(data, 'utf8') : (Buffer.isBuffer(data) || data instanceof Uint8Array) ? Buffer.from(data) : null
  if (!plain) throw new SyncCryptoError('SYNC_INVALID_PAYLOAD', '同步载荷必须是文本或二进制')
  const aad = aadBase64(options.aad)
  const nonce = crypto.randomBytes(SYNC_NONCE_BYTES)
  const header = { version: SYNC_ENVELOPE_VERSION, algorithm: SYNC_ALGORITHM, aad, nonce }
  const cipher = crypto.createCipheriv(SYNC_ALGORITHM, keyBuf, nonce, { authTagLength: SYNC_TAG_BYTES })
  cipher.setAAD(canonicalAad(header))
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({ format: SYNC_ENVELOPE_FORMAT, version: SYNC_ENVELOPE_VERSION, algorithm: SYNC_ALGORITHM, aad, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: tag.toString('base64') })
}

/** Authenticate and decrypt one envelope. Any mismatch throws SYNC_AUTH_FAILED without releasing plaintext. */
export function decryptSyncPayload(envelope, key, options = {}) {
  const keyBuf = keyBytes(key)
  let env = envelope
  if (typeof envelope === 'string') { try { env = JSON.parse(envelope) } catch { throw new SyncCryptoError('SYNC_FORMAT_INVALID', '同步密文不是有效的 JSON 封装') } }
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new SyncCryptoError('SYNC_FORMAT_INVALID', '同步密文封装必须是对象')
  if (env.format !== SYNC_ENVELOPE_FORMAT) throw new SyncCryptoError('SYNC_FORMAT_INVALID', '不是 ShellDock 同步密文封装')
  if (env.version !== SYNC_ENVELOPE_VERSION) throw new SyncCryptoError('SYNC_UNSUPPORTED_VERSION', '不支持的同步密文版本：' + String(env.version))
  if (env.algorithm !== SYNC_ALGORITHM) throw new SyncCryptoError('SYNC_FORMAT_INVALID', '不支持的同步加密算法：' + String(env.algorithm))
  const expectedAad = aadBase64(options.aad)
  if (typeof env.aad !== 'string' || env.aad !== expectedAad) throw authFailed()
  const nonce = decodeBase64(env.nonce, 'nonce'); if (nonce.length !== SYNC_NONCE_BYTES) throw new SyncCryptoError('SYNC_FORMAT_INVALID', '同步密文 nonce 长度无效')
  const tag = decodeBase64(env.tag, 'tag'); if (tag.length !== SYNC_TAG_BYTES) throw new SyncCryptoError('SYNC_FORMAT_INVALID', '同步密文认证标签长度无效')
  const ciphertext = decodeBase64(env.ciphertext, 'ciphertext')
  try {
    const decipher = crypto.createDecipheriv(SYNC_ALGORITHM, keyBuf, nonce, { authTagLength: SYNC_TAG_BYTES })
    decipher.setAAD(canonicalAad({ version: env.version, algorithm: env.algorithm, aad: env.aad, nonce }))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch { throw authFailed() }
}

/** Non-throwing structural check for an envelope. */
export function isSyncEnvelope(value) {
  let env = value
  if (typeof value === 'string') { try { env = JSON.parse(value) } catch { return false } }
  return Boolean(env && typeof env === 'object' && !Array.isArray(env) && env.format === SYNC_ENVELOPE_FORMAT && env.version === SYNC_ENVELOPE_VERSION && env.algorithm === SYNC_ALGORITHM && typeof env.aad === 'string' && typeof env.nonce === 'string' && typeof env.ciphertext === 'string' && typeof env.tag === 'string')
}

export function validateConflictPolicy(policy) {
  if (!SYNC_CONFLICT_POLICIES.includes(policy)) throw new SyncCryptoError('INVALID_CONFLICT_POLICY', '同步冲突策略必须是 ask、local 或 remote')
  return policy
}

/** Pure decision helper; identical content is never a conflict. Never mutates either side. */
export function resolveSyncConflict({ policy = 'ask', localSha256, remoteSha256 } = {}) {
  validateConflictPolicy(policy)
  if (typeof localSha256 !== 'string' || typeof remoteSha256 !== 'string' || !localSha256 || !remoteSha256) throw new SyncCryptoError('SYNC_CONFLICT_INPUT_INVALID', '冲突判定需要本地与远端的 SHA-256 摘要')
  if (localSha256 === remoteSha256) return { conflict: false, policy, action: 'none' }
  if (policy === 'local') return { conflict: true, policy, action: 'keep-local' }
  if (policy === 'remote') return { conflict: true, policy, action: 'take-remote' }
  return { conflict: true, policy, action: 'ask' }
}
