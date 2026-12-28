// Optional real-browser smoke test. It emulates only the host slot/layout contract and uses a throwaway store.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const script of ['build.mjs', 'verify.mjs', 'verify-stage02.mjs', 'verify-stage02-fixes.mjs', 'verify-stage02-catalog.mjs', 'verify-stage02-jump.mjs', 'verify-stage02-keys.mjs','verify-stage02-live.mjs','verify-stage02-concurrency.mjs','verify-stage02-credentials.mjs','verify-stage02-validation.mjs', 'verify-stage02-key-rotation.mjs', 'verify-stage02-matrix.mjs', 'verify-stage02-import.mjs', 'verify-stage02-interactions.mjs', 'verify-stage02-gates.mjs', 'verify-stage03-extensions.mjs', 'verify-stage01-accessibility.mjs', 'verify-stage01-multiwindow.mjs', 'verify-stage01-close.mjs', 'verify-stage01-scope.mjs', 'verify-stage01-settings.mjs', 'verify-stage06-workbench.mjs', 'verify-stage06-sessions.mjs', 'verify-tideglass-visual.mjs']) {
  const result = spawnSync(process.execPath, [path.join(here, script)], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
