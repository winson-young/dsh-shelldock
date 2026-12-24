/** DeepSeek Harness Host face: authenticated local API. Secrets stay in DSH credential records, never in SQLite. */
import { openShellDockStore, resolveDataDir } from './src/host/storage.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from './src/host/api.js'
import { createConnectionService } from './src/host/connections.js'
export const inject = ['webServer']
export const name = 'shelldock'

export function apply(ctx) {
  ctx.effect(() => {
    const dataDir = resolveDataDir()
    const store = openShellDockStore({ dataDir })
    let disposeRoute
    try {
      // Resolve lazily: a temporarily absent DSH credential service must fail closed, not prevent metadata access.
      const connections = createConnectionService({ store, getCredentials: () => typeof ctx.get === 'function' ? ctx.get('credentials') : undefined })
      const handler = createApiHandler({ store, connections, logger: ctx.logger })
      try { disposeRoute = ctx.webServer.register({ kind: 'prefix', path: SHELLDOCK_API_PREFIX, auth: 'required', handler }) }
      catch (error) { handler.dispose(); throw error }
      return () => { try { disposeRoute?.() } finally { handler.dispose(); void connections.dispose(); store.close() } }
    } catch (error) { store.close(); throw error }
  }, 'shelldock: SQLite store and authenticated local API')
}
export { openShellDockStore, resolveDataDir } from './src/host/storage.js'
