/** Launch only a ShellDock-resolved local download through OS process APIs; never accept a path or shell command from HTTP. */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** Build argv for the current desktop; opening and revealing are distinct actions. */
export function localOpenCommand(target, action = 'open', platform = process.platform) {
  if (!['open', 'reveal'].includes(action)) throw new TypeError('action must be open or reveal')
  const resolved = fs.realpathSync(target)
  const stats = fs.statSync(resolved)
  if (action === 'reveal') {
    if (platform === 'win32') return { command: 'explorer.exe', args: ['/select,' + resolved] }
    if (platform === 'darwin') return { command: 'open', args: ['-R', resolved] }
    return { command: 'xdg-open', args: [stats.isDirectory() ? resolved : path.dirname(resolved)] }
  }
  if (platform === 'win32') return { command: 'explorer.exe', args: [resolved] }
  if (platform === 'darwin') return { command: 'open', args: [resolved] }
  return { command: 'xdg-open', args: [resolved] }
}

export function createLocalOpener({ platform = process.platform, spawnImpl = spawn } = {}) {
  return function openLocalTarget(target, action = 'open') {
    return new Promise((resolve, reject) => {
      let command, args
      try { ({ command, args } = localOpenCommand(target, action, platform)) }
      catch (error) { error.code ||= 'LOCAL_OPEN_FAILED'; error.status ||= 409; error.message = '本机项目不可用：' + (error.message || error); reject(error); return }
      let child
      try { child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true }) }
      catch (cause) { reject(Object.assign(new Error('无法启动打开或定位操作：' + (cause?.message || cause)), { code: 'LOCAL_OPEN_FAILED', status: 502, cause })); return }
      let settled = false
      const fail = cause => { if (settled) return; settled = true; reject(Object.assign(new Error('无法启动打开或定位操作：' + (cause?.message || cause)), { code: 'LOCAL_OPEN_FAILED', status: 502, cause })) }
      if (!child || typeof child.once !== 'function') { fail(new Error('launcher did not return a process handle')); return }
      child.once('error', fail)
      child.once('spawn', () => { if (settled) return; settled = true; try { child.unref?.() } catch { /* ignore */ } resolve({ action, target, launched: true }) })
    })
  }
}

export const openLocalTarget = createLocalOpener()
