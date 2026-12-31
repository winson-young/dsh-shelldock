// A confirmed destination survives list revalidation. Entry mutations still use
// the stricter canAct guard; cached previews and frozen old rows are not targets.
export function captureUploadTarget(origin, current, targetDir) {
  if (!origin || !current || origin.disconnected || current.disconnected ||
      origin.status !== 'ready' || current.status !== 'ready' ||
      origin.visit !== current.visit || origin.path !== current.path ||
      !origin.uploadPath || origin.uploadPath !== origin.path ||
      current.uploadPath !== current.path) return null;
  const path = targetDir || origin.uploadPath;
  return typeof path === 'string' && path.startsWith('/') && !path.includes('\0') ? path : null;
}
