/**
 * D7 (`lowpoly-modler-5pss.6.7`): exact Unreal host detection.
 *
 * Host availability is never inferred from TypeScript/Node tests. Every probe
 * records the exact command or filesystem check it ran and the observed
 * result; when no editor binary is found the status is `UNAVAILABLE` and no
 * engine, importer or plugin version is claimed.
 *
 * Injectable `runner` and `exists` seams keep detection pure for tests while
 * `createSystemRunner()` uses the real process on the host.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'

export const UNREAL_DETECTION_VERSION = 'unreal-probe-detect@1'

export function createSystemRunner() {
  return (command, args = [], options = {}) => {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      timeout: options.timeout ?? 15000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (result.error !== undefined && result.error !== null) {
      return {
        status: null,
        stdout: result.stdout ?? '',
        stderr: String(result.error.message ?? result.error),
        timedOut: result.error.code === 'ETIMEDOUT',
      }
    }
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      timedOut: result.timedOut === true,
    }
  }
}

function isExecutablePath(path, exists) {
  if (typeof path !== 'string' || path === '' || !exists(path)) return false
  return true
}

function candidateBinaries(env, platform, home) {
  const out = []
  const push = (source, target) => {
    if (typeof target === 'string' && target !== '' && !out.some((e) => e.target === target)) {
      out.push({ source, target })
    }
  }
  push('env:UNREAL_EDITOR_CMD', env.UNREAL_EDITOR_CMD)
  push('env:UNREAL_EDITOR', env.UNREAL_EDITOR)
  push('env:UE_EDITOR_CMD', env.UE_EDITOR_CMD)
  push('env:UNREAL_ENGINE_ROOT', env.UNREAL_ENGINE_ROOT
    ? `${env.UNREAL_ENGINE_ROOT}/Engine/Binaries/${platform === 'win32' ? 'Win64' : platform === 'darwin' ? 'Mac' : 'Linux'}/UnrealEditor-Cmd${platform === 'win32' ? '.exe' : ''}`
    : undefined)

  const binDir = platform === 'win32' ? 'Win64' : platform === 'darwin' ? 'Mac' : 'Linux'
  const suffix = platform === 'win32' ? '.exe' : ''
  const roots = []
  if (platform === 'darwin') {
    roots.push('/Applications/Epic Games', '/Applications', `${home}/Epic Games`, '/Users/Shared/Epic Games')
  } else if (platform === 'win32') {
    roots.push('C:/Program Files/Epic Games', 'C:/Program Files (x86)/Epic Games', `${home}/Epic Games`)
  } else {
    roots.push('/opt', '/opt/unreal', `${home}/UnrealEngine`, `${home}/Epic Games`)
  }
  const versions = ['UE_5.6', 'UE_5.5', 'UE_5.4', 'UE_5.3', 'UE_5.2', 'UE_5.1', 'UE_5.0', 'UE_4.27']
  for (const root of roots) {
    for (const version of versions) {
      push('candidate-install-root', `${root}/${version}/Engine/Binaries/${binDir}/UnrealEditor-Cmd${suffix}`)
    }
  }
  if (platform === 'darwin') {
    push('candidate-app-bundle', '/Applications/Unreal Editor.app/Contents/MacOS/UnrealEditor-Cmd')
    push('candidate-app-bundle', '/Applications/UnrealEngine.app/Contents/MacOS/UnrealEditor-Cmd')
  }
  return out
}

function parseVersionFromBuildJson(text) {
  try {
    const data = JSON.parse(text)
    if (data === null || typeof data !== 'object') return null
    const major = data.MajorVersion
    const minor = data.MinorVersion
    const patch = data.PatchVersion
    if (typeof major !== 'number' || typeof minor !== 'number') return null
    return {
      engineVersion: `${major}.${minor}.${typeof patch === 'number' ? patch : 0}`,
      buildVersion: typeof data.BuildVersion === 'string' ? data.BuildVersion : null,
      branchName: typeof data.BranchName === 'string' ? data.BranchName : null,
      source: 'Engine/Build/Build.version',
    }
  } catch {
    return null
  }
}

function firstNonEmptyLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return null
}

/**
 * Detect an Unreal Editor + pinned import path. Returns a plain JSON-safe
 * evidence record with every probe command and its exact outcome.
 */
export function detectUnrealHost(options = {}) {
  const env = options.env ?? process.env
  const runner = options.runner ?? createSystemRunner()
  const exists = options.exists ?? existsSync
  const readFile = options.readFile ?? null
  const platform = options.platform ?? process.platform
  const home = options.homedir ?? homedir()
  const checks = []
  const record = (entry) => {
    checks.push({ ...entry })
    return entry
  }

  // 1. Explicit environment pin.
  let found = null
  for (const key of ['UNREAL_EDITOR_CMD', 'UNREAL_EDITOR', 'UE_EDITOR_CMD']) {
    const value = env[key]
    if (typeof value !== 'string' || value.trim() === '') {
      record({ method: 'env-pin', command: `env ${key}`, result: 'unset' })
      continue
    }
    const ok = isExecutablePath(value, exists)
    record({
      method: 'env-pin',
      command: `test -f "${value}"`,
      result: ok ? 'found' : 'missing',
      target: value,
    })
    if (ok && found === null) found = { target: value, source: `env:${key}` }
  }

  // 1b. Engine root pin.
  if (typeof env.UNREAL_ENGINE_ROOT === 'string' && env.UNREAL_ENGINE_ROOT.trim() !== '') {
    record({ method: 'env-pin', command: 'env UNREAL_ENGINE_ROOT', result: 'set', target: env.UNREAL_ENGINE_ROOT })
  } else {
    record({ method: 'env-pin', command: 'env UNREAL_ENGINE_ROOT', result: 'unset' })
  }

  // 2. PATH lookup (via shell so `command -v` builtin resolves correctly).
  if (found === null) {
    for (const name of ['UnrealEditor-Cmd', 'UnrealEditor', 'UE5Editor']) {
      const command = platform === 'win32' ? `where ${name}` : `command -v ${name}`
      const res = platform === 'win32'
        ? runner('cmd.exe', ['/c', command])
        : runner('/bin/sh', ['-c', command])
      const line = firstNonEmptyLine(res.stdout)
      const ok = res.status === 0 && line !== null
      record({
        method: 'path',
        command,
        result: ok ? 'found' : 'missing',
        target: line,
        status: res.status,
        stderr: res.stderr.trim() || null,
      })
      if (ok && line !== null && found === null) found = { target: line, source: `path:${name}` }
    }
  }

  // 3. Known installation roots.
  if (found === null) {
    const candidates = candidateBinaries(env, platform, home)
    for (const candidate of candidates) {
      if (!isExecutablePath(candidate.target, exists)) continue
      record({
        method: 'install-root',
        command: `test -f "${candidate.target}"`,
        result: 'found',
        target: candidate.target,
        source: candidate.source,
      })
      found = { target: candidate.target, source: candidate.source }
      break
    }
    if (found === null) {
      record({
        method: 'install-root',
        command: `test -f <${candidates.length} candidate UnrealEditor-Cmd paths>`,
        result: 'missing',
        checkedCount: candidates.length,
        sampleTargets: candidates.slice(0, 4).map((c) => c.target),
      })
    }
  }

  // 4. macOS Spotlight fallback (bounded; never blocks indefinitely).
  if (found === null && platform === 'darwin' && options.spotlight !== false) {
    const res = runner('mdfind', ['-name', 'UnrealEditor-Cmd'], { timeout: 10000 })
    const lines = String(res.stdout ?? '').split(/\r?\n/u).map((l) => l.trim()).filter((l) => l !== '' && exists(l))
    record({
      method: 'spotlight',
      command: 'mdfind -name UnrealEditor-Cmd',
      result: res.status === 0 && lines.length > 0 ? 'found' : 'missing',
      status: res.status,
      matches: lines.slice(0, 10),
      stderr: res.stderr.trim() || null,
      timedOut: res.timedOut === true,
    })
    if (lines.length > 0 && isExecutablePath(lines[0], exists)) {
      found = { target: lines[0], source: 'spotlight' }
    }
  }

  const base = {
    detectionVersion: UNREAL_DETECTION_VERSION,
    platform,
    checks,
    editorPath: null,
    editorCmdPath: null,
    version: null,
    pythonPlugin: null,
    importPath: null,
  }

  if (found === null) {
    return {
      ...base,
      status: 'UNAVAILABLE',
      reason: 'No Unreal Editor / UnrealEditor-Cmd binary found via env pins, PATH, installation roots or Spotlight. Host import/replay remains UNVERIFIED.',
    }
  }

  const editorCmdPath = found.target
  const engineRoot = editorCmdPath
    .replace(/\/Engine\/Binaries\/(Mac|Win64|Linux)\/UnrealEditor-Cmd(\.exe)?$/u, '')
    .replace(/\\Engine\\Binaries\\(Mac|Win64|Linux)\\UnrealEditor-Cmd(\.exe)?$/u, '')
  const editorPath = editorCmdPath.replace(/UnrealEditor-Cmd(\.exe)?$/u, 'UnrealEditor$1')

  let version = null
  const versionCmd = `${editorCmdPath} -version`
  const versionRun = runner(editorCmdPath, ['-version'], { timeout: 15000 })
  const versionLine = firstNonEmptyLine(versionRun.stdout)
  record({
    method: 'editor-version',
    command: versionCmd,
    result: versionRun.status === 0 && versionLine !== null ? 'ok' : 'failed',
    status: versionRun.status,
    stdout: versionLine,
    stderr: versionRun.stderr.trim() || null,
  })
  if (versionLine !== null) version = { engineVersion: versionLine, source: 'UnrealEditor-Cmd -version' }

  const buildVersionPath = `${engineRoot}/Engine/Build/Build.version`
  if (readFile !== null && exists(buildVersionPath)) {
    try {
      const parsed = parseVersionFromBuildJson(readFile(buildVersionPath))
      if (parsed !== null) {
        version = { ...(version ?? {}), ...parsed, rawVersionLine: version?.engineVersion ?? null }
        record({ method: 'build-version-file', command: `read ${buildVersionPath}`, result: 'ok', version: parsed })
      } else {
        record({ method: 'build-version-file', command: `read ${buildVersionPath}`, result: 'unparseable' })
      }
    } catch (e) {
      record({ method: 'build-version-file', command: `read ${buildVersionPath}`, result: 'error', error: e instanceof Error ? e.message : String(e) })
    }
  }

  const pythonPluginPaths = [
    `${engineRoot}/Engine/Plugins/Experimental/PythonScriptPlugin/PythonScriptPlugin.uplugin`,
    `${engineRoot}/Engine/Plugins/Editor/PythonScriptPlugin/PythonScriptPlugin.uplugin`,
  ].filter((p) => exists(p))
  const pythonPlugin = pythonPluginPaths.length > 0
    ? { available: true, descriptor: pythonPluginPaths[0], calibrationStatus: 'detected-on-disk' }
    : { available: false, descriptor: null, calibrationStatus: 'not-detected' }
  record({
    method: 'python-plugin',
    command: `test -f <${pythonPluginPaths.length > 0 ? pythonPluginPaths[0] : 'PythonScriptPlugin.uplugin'}>`,
    result: pythonPlugin.available ? 'found' : 'missing',
  })

  const interchangePaths = [
    `${engineRoot}/Engine/Plugins/Interchange`,
    `${engineRoot}/Engine/Plugins/Interchange/Runtime`,
  ]
  const legacyGltfPath = `${engineRoot}/Engine/Plugins/Editor/GLTFImporter`
  const interchangeAvailable = interchangePaths.some((p) => exists(p))
  const legacyGltfAvailable = exists(legacyGltfPath)
  const importPath = {
    preferred: interchangeAvailable ? 'interchange-gltf' : legacyGltfAvailable ? 'legacy-gltf-asset-import-task' : 'unresolved',
    interchangeAvailable,
    legacyGltfAvailable,
    pin: interchangeAvailable
      ? 'Interchange glTF translator (pinned in UE Python template with AssetImportTask fallback)'
      : legacyGltfAvailable
        ? 'Legacy GLTFImporter via AssetImportTask'
        : 'No glTF importer plugin detected on disk; import path must be resolved inside the editor',
  }
  record({
    method: 'import-path',
    command: `test -d <Interchange|GLTFImporter plugin dirs>`,
    result: importPath.preferred,
    interchangeAvailable,
    legacyGltfAvailable,
  })

  return {
    ...base,
    status: 'AVAILABLE',
    editorPath,
    editorCmdPath,
    detectedSource: found.source,
    version,
    pythonPlugin,
    importPath,
    reason: 'Unreal Editor binary detected; actual import/replay verification requires a passing probe report.',
  }
}
