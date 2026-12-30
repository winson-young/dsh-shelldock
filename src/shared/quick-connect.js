// Shared by the browser and host. Never interpret a target as a URL or shell command.
function ipv4(address) {
  const parts = address.split('.')
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)
}

function ipv6(address) {
  if (!/^[0-9a-f:.]+$/i.test(address) || !address.includes(':')) return false
  let value = address
  if (value.includes('.')) {
    const boundary = value.lastIndexOf(':')
    if (!ipv4(value.slice(boundary + 1))) return false
    value = value.slice(0, boundary + 1) + '0:0'
  }
  const halves = value.split('::')
  if (halves.length > 2) return false
  const groups = halves.flatMap(half => half ? half.split(':') : [])
  if (!groups.every(group => /^[0-9a-f]{1,4}$/i.test(group))) return false
  return halves.length === 2 ? groups.length < 8 : groups.length === 8
}

function hostname(address) {
  if (!address || address.length > 253) return false
  // Numeric-only and legacy hexadecimal IPv4 forms must not reach resolver coercion.
  if (address.split('.').every(part => /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(part))) return ipv4(address)
  return address.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

export function parseQuickTarget(text) {
  if (typeof text !== 'string' || text.length > 384 || /[^\x21-\x7e]/.test(text)) return null
  const match = /^([a-z0-9_][a-z0-9_.-]{0,63})@(?:\[([^\[\]]+)\]|([^:@\[\]]+))(?::([1-9][0-9]{0,4}))?$/i.exec(text)
  if (!match) return null
  const [, username, literal, name, portText] = match
  const address = (literal || name).toLowerCase()
  if (literal ? !ipv6(address) : !hostname(address)) return null
  const port = portText ? Number(portText) : 22
  if (port > 65535) return null
  return { username, address, port, target: `${username}@${literal ? `[${address}]` : address}:${port}` }
}
