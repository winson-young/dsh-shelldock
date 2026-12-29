import { StringDecoder } from 'node:string_decoder'
import iconv from 'iconv-lite'

// Each PTY owns its decoder: a character can span any number of SSH packets.
export function createDecoder(encoding) {
  return encoding === 'utf-8' ? new StringDecoder('utf8') : iconv.getDecoder(encoding)
}

export function encodeInput(encoding, data) {
  return encoding === 'utf-8' ? Buffer.from(data, 'utf8') : iconv.encode(data, encoding, { defaultCharByte: 0x3f })
}
