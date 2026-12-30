import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { ImportError, parseImportText } from './connection-import.js'
import { decodeImportBytes, readSources, ROW_LIMIT, SOURCE_LIMIT } from './import-source.js'
import { parseOpenSSH } from './import-openssh.js'
import { parseTables } from './import-table.js'
import { parseClientSessions } from './import-clients.js'
import { expandXshell } from './import-xts.js'

function invalid(message) { throw new ImportError('INVALID_IMPORT', message, 400) }

function readDefaultConfig(home) {
  // Only a fixed, explicitly requested file. Include never grants host filesystem access.
  const file = path.join(home, '.ssh', 'config')
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > SOURCE_LIMIT) throw new Error()
    const bytes = fs.readFileSync(file)
    if (bytes.length > SOURCE_LIMIT) throw new Error()
    return [{ path:'config', bytes }]
  } catch { invalid('默认 SSH 配置不存在、无法读取或过大，请手动选择文件') }
}

function parseXshell(files) {
  const rows = []
  for (const file of expandXshell(files)) {
    const source = file.source || file.path
    if (rows.length >= ROW_LIMIT) { rows.push({ source, line:1, invalid:'超过 10000 行上限；本行及后续内容未读取' }); break }
    if (file.invalid) { rows.push({ source, line:1, invalid:file.invalid }); continue }
    let row
    try { row = parseClientSessions([file], 'xshell').rows[0] }
    catch (error) {
      if (!(error instanceof ImportError)) throw error
      row = { line:1, invalid:error.message }
    }
    if (row) rows.push({ ...row, source })
  }
  return { format:'xshell', rows }
}

function parseJsonFiles(files) {
  const result = { format:'json', rows:[], ignoredColumnCount:0, secretColumnCount:0 }
  for (const {path:source, bytes} of files) {
    try {
      const data = parseImportText({ filename:'hosts.json', text:decodeImportBytes(bytes) })
      result.secretColumnCount += data.secretColumnCount
      result.ignoredColumnCount += data.ignoredColumnCount
      for (const row of data.rows) {
        if (result.rows.length >= ROW_LIMIT) { result.rows.push({source, line:row.line, invalid:'超过 10000 行上限；本行及后续内容未读取'}); return result }
        result.rows.push({ ...row, source })
      }
    } catch (err) {
      if (!(err instanceof ImportError)) throw err
      result.rows.push({source, line:1, invalid:err.message})
    }
  }
  return result
}

export function parseBatch(raw, { home = os.homedir(), username } = {}) {
  const passwords = new WeakMap()
  // Keep the old text-only API metadata-only, including when a password column exists.
  if (!raw?.files && !raw?.source && !raw?.defaultConfig) return { parsed:parseImportText(raw), passwords, legacy:true }
  if (typeof raw.defaultUsername !== 'undefined' && (typeof raw.defaultUsername !== 'string' || raw.defaultUsername.length > 128 || /[\s@]/.test(raw.defaultUsername))) invalid('默认用户名无效')
  const source = raw.source
  if (raw.defaultConfig && (raw.defaultConfig !== true || source !== 'openssh' || raw.files != null)) invalid('默认配置只能用于 OpenSSH')
  const files = raw.defaultConfig ? readDefaultConfig(home) : readSources(raw.files)
  let parsed
  if (source === 'table') parsed = parseTables(files, { onPassword:(row, value) => passwords.set(row, value) })
  else if (source === 'json') parsed = parseJsonFiles(files)
  else if (source === 'xshell') parsed = parseXshell(files)
  else if (source === 'finalshell') parsed = parseClientSessions(files, source)
  else if (source === 'openssh') {
    let local = username
    if (!local) { try { local = os.userInfo().username } catch { local = '' } }
    parsed = parseOpenSSH(files, { entry:raw.entry, home, username:raw.defaultUsername || local })
  } else invalid('请选择支持的导入来源')
  if (!parsed.rows.length) invalid('没有找到对应的连接配置，请核对来源和所选文件')
  if (parsed.rows.length > ROW_LIMIT) {
    const {source, line} = parsed.rows[ROW_LIMIT]
    parsed.rows.splice(ROW_LIMIT, Infinity, {source, line, invalid:'超过 10000 行上限；本行及后续内容未读取'})
  }
  return { parsed, passwords, legacy:false, fallback:raw.defaultUsername || '' }
}
