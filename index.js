/** DeepSeek Harness Host face: one authenticated local API, no UI or credentials here. */
import { openShellDockStore, resolveDataDir } from './src/host/storage.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from './src/host/api.js'
export const inject = ['webServer']
export const name = 'shelldock'

export function apply(ctx) {
  ctx.effect(() => {
    const dataDir = resolveDataDir()
    const store = openShellDockStore({ dataDir })
    let disposeRoute
    try {
      disposeRoute = ctx.webServer.register({ kind: 'prefix', path: SHELLDOCK_API_PREFIX, auth: 'required', handler: createApiHandler({ store, logger: ctx.logger }) })
    } catch (error) { store.close(); throw error }
    return () => { try { disposeRoute?.() } finally { store.close() } }
  }, 'shelldock: SQLite store and authenticated local API')
}
export { openShellDockStore, resolveDataDir } from './src/host/storage.js'
