/** DeepSeek Harness Host face: authenticated local API. Secrets stay in DSH credential records, never in SQLite. */
import { openShellDockStore, resolveDataDir } from './src/host/storage.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from './src/host/api.js'
import { createConnectionService } from './src/host/connections.js'
import { createTerminalService } from './src/host/terminal.js'
import { createTransferService } from './src/host/transfers.js'
import { createMonitorService } from './src/host/monitor.js'
export const inject = ['webServer']
export const name = 'shelldock'

export function apply(ctx) {
  ctx.effect(() => {
    const dataDir = resolveDataDir()
    const store = openShellDockStore({ dataDir })
    let disposeRoute
    let terminal = null
    let transfers = null
    let monitor = null
    let connections = null
    try {
      // Resolve lazily: a temporarily absent DSH credential service must fail closed, not prevent metadata access.
      connections = createConnectionService({ store, getCredentials: () => typeof ctx.get === 'function' ? ctx.get('credentials') : undefined })
      terminal = createTerminalService({ connections, logger: ctx.logger })
      transfers = createTransferService({ connections, logger: ctx.logger })
      try { transfers.setConcurrency(store.settingsSnapshot().values['transfer.concurrent']) } catch {}
      try { const values = store.settingsSnapshot().values; transfers.setDownloadPreferences({ directory: values['transfer.downloadDirectory'], askDownloadLocation: values['transfer.askDownloadLocation'] }) } catch {}
      monitor = createMonitorService({ connections, logger: ctx.logger })
      const handler = createApiHandler({ store, connections, terminal, transfers, monitor, logger: ctx.logger })
      try { disposeRoute = ctx.webServer.register({ kind: 'prefix', path: SHELLDOCK_API_PREFIX, auth: 'required', handler }) }
      catch (error) { handler.dispose(); throw error }
      return async () => {
        try { disposeRoute?.() } finally {
          const editorClosed = handler.dispose()
          try { terminal?.dispose() } catch {}
          try { monitor?.dispose() } catch {}
          try { void transfers?.dispose?.() } catch {}
          try { void connections?.dispose?.() } catch {}
          // Keep SQLite open for the last save, even if its debounce timer had not fired.
          try { await editorClosed } finally { store.close() }
        }
      }
    } catch (error) {
      try { terminal?.dispose() } catch {}
      try { monitor?.dispose() } catch {}
      try { void transfers?.dispose?.() } catch {}
      try { void connections?.dispose?.() } catch {}
      store.close()
      throw error
    }
  }, 'shelldock: SQLite store and authenticated local API')
}
export { openShellDockStore, resolveDataDir } from './src/host/storage.js'
