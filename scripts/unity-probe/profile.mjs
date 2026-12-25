/**
 * D6 (`lowpoly-modler-5pss.6.6`): pinned Unity host + importer profile and
 * host detection.
 *
 * This module is pure except for `detectUnityHost`, which accepts injectable
 * command/fs/runner dependencies so the exact detection commands can be
 * asserted in tests without a Unity installation.
 *
 * A pinned profile is a *candidate* until an actual licensed Unity host runs
 * the probe: editor version, importer package, render pipeline and resolved
 * package versions are recorded from the live editor in the probe report.
 * Host availability is never inferred from TypeScript tests.
 */

import { execFile } from 'node:child_process'
import { accessSync, existsSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const UNITY_PROBE_ADAPTER_VERSION = 'modler-unity-probe@1'
export const UNITY_PROBE_SCHEMA_VERSION = 1

export const EXIT_CODES = Object.freeze({
  PASS: 0,
  COMPARE_FAIL: 1,
  UNAVAILABLE: 2,
  IMPORT_FAIL: 3,
  USAGE: 4,
})

export const UNITY_PROBE_PROFILE = Object.freeze({
  adapterVersion: UNITY_PROBE_ADAPTER_VERSION,
  /** Candidate LTS pin; verified only when a host reports Application.unityVersion. */
  editorVersion: '2022.3.67f2',
  licenseRequirement: 'activated Personal/Pro/Enterprise license (batchmode requires a valid license)',
  importer: {
    packageId: 'com.unity.cloud.gltfast',
    version: '6.18.0',
    importerClass: 'GLTFast.GltfImport',
    cinematicAdapterScript: 'Assets/Editor/ModlerCinematicProbe.cs',
    timelinePackageId: 'com.unity.timeline',
    /** Editor-bundled package; resolved version is recorded by the live probe. */
    timelinePinnedVersion: null,
  },
  renderPipeline: 'built-in',
  renderPipelineNote: 'Built-in Render Pipeline: no SRP package pin, lowest version drift.',
  sourceConventions: Object.freeze({
    units: 'metres',
    axes: '+Y up, +Z toward viewer, right-handed (glTF export space)',
    cameraForward: 'local -Z',
    quaternions: 'XYZW, unit',
  }),
  unityConventions: Object.freeze({
    units: 'metres',
    axes: '+Y up, +Z forward, left-handed (Unity world space)',
    cameraForward: 'local +Z',
    positionConversion: '(x, y, z) glTF -> (x, y, -z) Unity',
    quaternionConversion: '(x, y, z, w) glTF -> (-x, -y, z, w) Unity',
    coneAngleUnit: 'degrees (Unity Light.spotAngle is the full outer cone angle = 2 x source half angle)',
    distanceUnit: 'metres',
    intensityCalibration: 'unverified (Unity light intensity is renderer-relative; K must be measured on a host)',
  }),
  fps: 24,
  retimeSeconds: 4,
  retimeFrames: 96,
  tolerances: Object.freeze({
    framingPixels: 1,
    aimDegrees: 0.1,
    eventTimingOutputSamples: 0.5,
    positionMeters: 1e-3,
  }),
})

/** Exact commands recorded verbatim in the UNAVAILABLE evidence. */
export const HOST_DETECTION_COMMANDS = Object.freeze([
  'which unity-editor unity Unity UnityHub unity-hub || true',
  'ls -la /Applications/Unity/Hub/Editor || true',
  'test -n "$UNITY_EDITOR_PATH" && command -v "$UNITY_EDITOR_PATH" || true',
  'ls -la "$HOME/Library/Application Support/Unity" 2>/dev/null || true',
  'env | grep -E "^(UNITY_LICENSE|UNITY_SERIAL|UNITY_EDITOR_PATH)=" || true',
])

export const UNITY_EXECUTE_METHOD = 'ModlerCinematicProbe.RunFromCommandLine'

/** Deterministic `Packages/manifest.json` for the disposable Unity project. */
export function buildManifestJson(profile = UNITY_PROBE_PROFILE) {
  return JSON.stringify({
    dependencies: {
      'com.unity.cloud.gltfast': profile.importer.version,
      'com.unity.burst': '1.8.30',
      'com.unity.collections': '2.6.8',
      'com.unity.mathematics': '1.3.3',
      'com.unity.modules.animation': '1.0.0',
      'com.unity.modules.jsonserialize': '1.0.0',
      'com.unity.modules.unitywebrequest': '1.0.0',
    },
  }, null, 2) + '\n'
}

export function buildProjectVersionTxt(profile = UNITY_PROBE_PROFILE) {
  return `m_EditorVersion: ${profile.editorVersion}\n`
}

/** Exact argv used for each batch-mode invocation. */
export function buildUnityInvocation({ executable, projectPath, configPath, reportPath, logPath }) {
  return [
    executable,
    '-batchmode',
    '-quit',
    '-nographics',
    '-projectPath', projectPath,
    '-executeMethod', UNITY_EXECUTE_METHOD,
    '-modlerProbeConfig', configPath,
    '-modlerProbeReport', reportPath,
    '-logFile', logPath,
  ]
}

async function defaultRunCommand(command, { env = process.env, cwd = process.cwd() } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('/bin/zsh', ['-lc', command], {
      env,
      cwd,
      maxBuffer: 1024 * 1024,
    })
    return { command, exitCode: 0, stdout: String(stdout).trim(), stderr: String(stderr).trim() }
  } catch (error) {
    return {
      command,
      exitCode: typeof error?.code === 'number' ? error.code : 1,
      stdout: String(error?.stdout ?? '').trim(),
      stderr: String(error?.stderr ?? error?.message ?? '').trim(),
    }
  }
}

function candidateExecutables({ env, profile, platform = process.platform }) {
  const out = []
  if (typeof env?.UNITY_EDITOR_PATH === 'string' && env.UNITY_EDITOR_PATH.trim() !== '') {
    out.push(env.UNITY_EDITOR_PATH.trim())
  }
  if (platform === 'darwin') {
    out.push(`/Applications/Unity/Hub/Editor/${profile.editorVersion}/Unity.app/Contents/MacOS/Unity`)
  } else if (platform === 'linux') {
    out.push(`/opt/unity/Editor/${profile.editorVersion}/Editor/Unity`)
    out.push('/opt/unity/Editor/Unity')
  } else if (platform === 'win32') {
    out.push(`C:\\Program Files\\Unity\\Hub\\Editor\\${profile.editorVersion}\\Editor\\Unity.exe`)
  }
  return out
}

/**
 * Detect a licensed, runnable Unity editor host.
 *
 * Returns `status: 'AVAILABLE'` only when an executable exists, is executable,
 * and answers `-batchmode -quit -version`. Recording detection commands and
 * their exact output is mandatory even on failure.
 */
export async function detectUnityHost(options = {}) {
  const {
    env = process.env,
    profile = UNITY_PROBE_PROFILE,
    platform = process.platform,
    unityOverride,
    runCommand = defaultRunCommand,
    fs = { existsSync, accessSync },
    cwd = process.cwd(),
  } = options

  const commands = []
  for (const command of HOST_DETECTION_COMMANDS) {
    commands.push(await runCommand(command, { env, cwd }))
  }

  const candidates = [
    ...(typeof unityOverride === 'string' && unityOverride.trim() !== '' ? [unityOverride.trim()] : []),
    ...candidateExecutables({ env, profile, platform }),
  ]
  // Also accept a name found on PATH by `which unity-editor ...`.
  const whichLine = commands[0]?.stdout ?? ''
  for (const name of ['unity-editor', 'unity', 'Unity']) {
    const match = whichLine.split(/\r?\n/u).map((s) => s.trim()).find((s) => s.endsWith(`/${name}`) || s.endsWith(`\\${name}`))
    if (match) candidates.push(match)
  }

  let executable = null
  let executableError = null
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) {
        executableError = `not found: ${candidate}`
        continue
      }
      fs.accessSync(candidate, 0o1) // X_OK
      executable = candidate
      break
    } catch (error) {
      executableError = `not executable: ${candidate} (${error instanceof Error ? error.message : String(error)})`
    }
  }

  const licenseEnv = Boolean(env?.UNITY_LICENSE || env?.UNITY_SERIAL)
  const licenseFiles = platform === 'darwin'
    ? [`${env?.HOME ?? ''}/Library/Application Support/Unity/Unity_lic.ulf`]
    : platform === 'win32'
      ? [`${env?.LOCALAPPDATA ?? ''}/Unity/Unity_lic.ulf`]
      : [`${env?.HOME ?? ''}/.local/share/unity3d/Unity/Unity_lic.ulf`]
  const licenseFile = licenseFiles.find((p) => p && fs.existsSync(p)) ?? null
  const license = {
    envPresent: licenseEnv,
    file: licenseFile,
    status: licenseEnv || licenseFile !== null ? 'INDICATED' : 'UNVERIFIED',
    note: 'Batchmode activation/license status is authoritative only when Unity executes the probe.',
  }

  if (executable === null) {
    return {
      status: 'UNAVAILABLE',
      reason: 'unity-editor-not-installed-or-not-executable',
      executable: null,
      editorVersion: null,
      license,
      commands,
      executableError,
      versionProbe: null,
    }
  }

  const versionCommand = [executable, '-batchmode', '-quit', '-nographics', '-version']
  let versionProbe
  try {
    const { stdout, stderr } = await execFileAsync(executable, ['-batchmode', '-quit', '-nographics', '-version'], {
      env,
      cwd,
      maxBuffer: 1024 * 1024,
    })
    versionProbe = {
      command: versionCommand.join(' '),
      exitCode: 0,
      stdout: String(stdout).trim(),
      stderr: String(stderr).trim(),
    }
  } catch (error) {
    versionProbe = {
      command: versionCommand.join(' '),
      exitCode: typeof error?.code === 'number' ? error.code : 1,
      stdout: String(error?.stdout ?? '').trim(),
      stderr: String(error?.stderr ?? error?.message ?? '').trim(),
    }
  }
  commands.push(versionProbe)

  const versionMatch = versionProbe.stdout.match(/\b(20\d\d\.\d+\.\d+[a-z]\d+)\b/u)
  const editorVersion = versionMatch?.[1] ?? null
  if (versionProbe.exitCode !== 0 || editorVersion === null) {
    return {
      status: 'UNAVAILABLE',
      reason: 'unity-editor-version-probe-failed',
      executable,
      editorVersion,
      license,
      commands,
      executableError: null,
      versionProbe,
    }
  }

  return {
    status: 'AVAILABLE',
    reason: 'editor-executable-and-version-confirmed',
    executable,
    editorVersion,
    license,
    commands,
    executableError: null,
    versionProbe,
  }
}

/** Bounded, path-redacted sample lines from a Unity log for evidence. */
export function sampleLogErrors(logText, limit = 12) {
  const lines = String(logText ?? '').split(/\r?\n/u)
  const matches = lines.filter((line) =>
    /\b(error CS\d+|Exception|License|UnityLicense|Failed to import|Import error|Assembly compilation failed|error:)\b/iu.test(line),
  )
  return matches.slice(0, limit).map((line) => line.replace(/\/[\w.\-/]+(?=\s|$)/gu, '<path>').trim().slice(0, 400))
}

export function readPackageManifestVersions(stagePath, readText = (p) => readFileSync(p, 'utf8')) {
  const manifestPath = `${stagePath}/Packages/manifest.json`
  try {
    const parsed = JSON.parse(readText(manifestPath))
    return { dependencies: parsed?.dependencies ?? null }
  } catch {
    return { dependencies: null }
  }
}
