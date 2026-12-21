import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Optional maintenance must never prevent startup or mask a test result.
export function maintainStorage(mode) {
  if (process.platform === 'win32' || process.env.MODLER_TARGET_GIB === '0') return
  const script = fileURLToPath(new URL('./dev_storage.py', import.meta.url))
  const result = spawnSync('python3', [script, mode], { stdio: 'inherit' })
  if (result.status !== 0) console.warn('Skipped storage maintenance', result.error?.message ?? '')
}
