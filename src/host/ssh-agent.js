import net from 'node:net'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import ssh2 from 'ssh2'

const { OpenSSHAgent, BaseAgent, utils } = ssh2
const slash = String.fromCharCode(92)
const pipePrefix = slash + slash + '.' + slash + 'pipe' + slash
const isPipe = address => address.toLowerCase().startsWith(pipePrefix) && /^[A-Za-z0-9_. -]+$/.test(address.slice(pipePrefix.length))
const messages = {
  AGENT_ADDRESS_INVALID: 'SSH Agent 地址无效，请填写本机 socket 绝对路径或本地命名管道',
  AGENT_NOT_RUNNING: 'SSH Agent 未运行或默认地址不可用，请启动 Agent 并核对地址',
  AGENT_ADDRESS_NOT_FOUND: '指定的 SSH Agent 地址不存在或未监听，请核对 socket 或命名管道路径',
  AGENT_UNAVAILABLE: '无法访问 SSH Agent，请检查地址、权限和 Agent 状态',
  AGENT_TIMEOUT: 'SSH Agent 响应超时，请检查 Agent 是否等待确认后重试',
  AGENT_NO_KEYS: 'SSH Agent 未提供可用密钥，请先向 Agent 添加密钥',
  AGENT_SIGN_FAILED: 'SSH Agent 未能完成签名，请检查密钥是否已解锁或需要确认',
}
export class AgentError extends Error {
  constructor(code) { super(messages[code]); this.name = 'AgentError'; this.code = code; this.status = code === 'AGENT_ADDRESS_INVALID' ? 400 : code === 'AGENT_TIMEOUT' ? 504 : ['AGENT_NO_KEYS', 'AGENT_SIGN_FAILED'].includes(code) ? 422 : 503 }
}
const error = code => new AgentError(code)
export function validateAgentAddress(value = '') {
  if (typeof value !== 'string' || value.length > 2048) throw error('AGENT_ADDRESS_INVALID')
  const address = value.trim()
  if (/[\p{Cc}\p{Bidi_Control}]/u.test(value) || /[`$;|<>*?]/.test(address)) throw error('AGENT_ADDRESS_INVALID')
  if (!address) return ''
  if (isPipe(address) && !address.endsWith('\\..') && !address.endsWith('\\.')) return address
  if (address.startsWith('/') && !address.startsWith('//') && !address.includes('\\') && !address.split('/').some(part => part === '..')) return address
  throw error('AGENT_ADDRESS_INVALID')
}
function transportError(cause, explicit = false) {
  if (cause instanceof AgentError) return cause
  return error(['ENOENT', 'ECONNREFUSED', 'ENXIO'].includes(cause?.code) ? (explicit ? 'AGENT_ADDRESS_NOT_FOUND' : 'AGENT_NOT_RUNNING') : 'AGENT_UNAVAILABLE')
}

// Use only the OpenSSH agent protocol. Never invoke pageant, shell commands, or read key files.
export function createAgentService({ platform = process.platform, env = process.env, stat = fs.stat, connect = options => net.createConnection(options), timeoutMs = 5000 } = {}) {
  const deadline = Number.isFinite(timeoutMs) ? Math.min(30000, Math.max(10, timeoutMs)) : 5000
  async function resolveAddress(value) {
    let address = validateAgentAddress(value)
    if (!address) address = validateAgentAddress(env.SSH_AUTH_SOCK || (platform === 'win32' ? pipePrefix + 'openssh-ssh-agent' : ''))
    if (!address) throw error('AGENT_NOT_RUNNING')
    if (isPipe(address)) { if (platform !== 'win32') throw error('AGENT_ADDRESS_INVALID') }
    else {
      if (platform === 'win32') throw error('AGENT_ADDRESS_INVALID')
      let info
      try { info = await stat(address) } catch (cause) { throw transportError(cause, !!value) }
      if (!info.isSocket()) throw error('AGENT_ADDRESS_INVALID')
    }
    return address
  }

  class LocalAgent extends OpenSSHAgent {
    constructor(address, explicit) { super(address); this.explicit = explicit }
    getStream(callback) {
      let socket, timer, called = false, received = 0
      const done = (err, value) => { if (!called) { called = true; callback(err, value) } }
      try { socket = connect({ path:this.socketPath }) } catch (cause) { done(transportError(cause, this.explicit)); return }
      const stop = cause => { const err = transportError(cause, this.explicit); done(err); socket.destroy(err) }
      timer = setTimeout(() => stop(error('AGENT_TIMEOUT')), deadline)
      socket.once('connect', () => done(null, socket))
      socket.on('error', cause => done(transportError(cause, this.explicit)))
      socket.once('close', () => { clearTimeout(timer); done(error('AGENT_UNAVAILABLE')) })
      socket.on('data', chunk => { received += chunk.length; if (received > 1048576) stop(error('AGENT_UNAVAILABLE')) })
    }
  }

  class AuthAgent extends BaseAgent {
    constructor(delegate, keys) { super(); this.delegate = delegate; this.keys = keys; this.lastError = null }
    get signError() { return this.lastError }
    getIdentities(callback) { queueMicrotask(() => callback(null, this.keys.slice())) }
    sign(key, data, options, callback) {
      if (typeof options === 'function') { callback = options; options = undefined }
      this.delegate.sign(key, data, options, (cause, signature) => {
        if (cause) { this.lastError = cause instanceof AgentError ? cause : error('AGENT_SIGN_FAILED'); callback(this.lastError); return }
        callback(null, signature)
      })
    }
  }

  async function load(address) {
    const delegate = new LocalAgent(await resolveAddress(address), !!address?.trim())
    const keys = await new Promise((resolve, reject) => delegate.getIdentities((cause, raw) => {
      if (cause) { reject(transportError(cause)); return }
      if (!Array.isArray(raw) || raw.length > 256) { reject(error('AGENT_UNAVAILABLE')); return }
      const keys = raw.map(key => utils.parseKey(key)).filter(key => !(key instanceof Error) && !Array.isArray(key) && typeof key?.getPublicSSH === 'function')
      if (!keys.length) { reject(error('AGENT_NO_KEYS')); return }
      resolve(keys)
    }))
    return { delegate, keys }
  }
  return {
    async probe(address) {
      const { keys } = await load(address)
      return { keys:keys.map(key => ({ type:key.type, fingerprint:'SHA256:' + crypto.createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, ''), comment:String(key.comment || '').replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').slice(0, 512) })) }
    },
    async auth(address) { const { delegate, keys } = await load(address); return { agent:new AuthAgent(delegate, keys), agentForward:false } },
  }
}
