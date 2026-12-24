/**
 * Godot process runner: the injectable seam between orchestration and
 * the real binary. Production uses child_process spawnSync; tests inject
 * fakes returning canned stdout/status (success, refusal, garbage).
 */
import { spawnSync } from 'node:child_process'

export function createSystemRunner() {
  return (bin, args, options = {}) => {
    const result = spawnSync(bin, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.error != null) {
      return { status: null, stdout: '', stderr: String(result.error.message ?? result.error) }
    }
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }
}

/** First non-empty line of `--version` output, trimmed. */
export function parseEngineVersion(stdout) {
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return null
}

/** Parse a lit.gd marker line (`GODOT_LIT_JSON:{...}`). */
export function parseGodotLitReport(stdout) {
  const marker = 'GODOT_LIT_JSON:'
  let found = null
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const index = line.indexOf(marker)
    if (index !== -1) {
      found = line.slice(index + marker.length).trim()
    }
  }
  if (found === null || found === '') return null
  try {
    const parsed = JSON.parse(found)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Parse the pair.gd marker line (`GODOT_PAIR_JSON:{...}`). */
export function parseGodotPairReport(stdout) {
  const marker = 'GODOT_PAIR_JSON:'
  let found = null
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const index = line.indexOf(marker)
    if (index !== -1) {
      found = line.slice(index + marker.length).trim()
    }
  }
  if (found === null || found === '') return null
  try {
    const parsed = JSON.parse(found)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Parse the report.gd marker line (`GODOT_REPORT_JSON:{...}`). */
export function parseGodotReport(stdout) {
  const marker = 'GODOT_REPORT_JSON:'
  let found = null
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const index = line.indexOf(marker)
    if (index !== -1) {
      found = line.slice(index + marker.length).trim()
    }
  }
  if (found === null || found === '') return null
  try {
    const parsed = JSON.parse(found)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
