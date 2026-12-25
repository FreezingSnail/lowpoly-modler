import { describe, expect, it } from 'vitest'
import { detectUnrealHost, UNREAL_DETECTION_VERSION } from './detect.mjs'

const EMPTY_ENV = { PATH: '/usr/bin:/bin' }

function fakeRunner(table = {}) {
  const calls = []
  return {
    calls,
    run: (command, args = []) => {
      const key = `${command} ${args.join(' ')}`.trim()
      calls.push(key)
      const hit = Object.entries(table).find(([pattern]) => key.startsWith(pattern))
      return hit?.[1] ?? { status: 1, stdout: '', stderr: 'command not found' }
    },
  }
}

describe('Unreal D7 exact host detection', () => {
  it('reports UNAVAILABLE with exact checks and no claimed engine version', () => {
    const fake = fakeRunner({
      '/bin/sh -c command -v UnrealEditor-Cmd': { status: 1, stdout: '', stderr: '' },
      '/bin/sh -c command -v UnrealEditor': { status: 1, stdout: '', stderr: '' },
      '/bin/sh -c command -v UE5Editor': { status: 1, stdout: '', stderr: '' },
      'mdfind -name UnrealEditor-Cmd': { status: 0, stdout: '', stderr: '' },
    })
    const result = detectUnrealHost({
      env: EMPTY_ENV,
      runner: fake.run,
      exists: () => false,
      platform: 'darwin',
      homedir: () => '/Users/probe',
    })
    expect(result.status).toBe('UNAVAILABLE')
    expect(result.detectionVersion).toBe(UNREAL_DETECTION_VERSION)
    expect(result.version).toBeNull()
    expect(result.editorPath).toBeNull()
    expect(result.importPath).toBeNull()
    expect(result.pythonPlugin).toBeNull()
    expect(result.checks.some((c) => c.command === 'command -v UnrealEditor-Cmd')).toBe(true)
    expect(result.checks.some((c) => c.command === 'mdfind -name UnrealEditor-Cmd')).toBe(true)
    expect(result.checks.some((c) => c.method === 'install-root' && c.result === 'missing')).toBe(true)
    expect(result.reason).toContain('UNVERIFIED')
  })

  it('records exact editor version, build file, Python plugin and import path when available', () => {
    const cmd = '/Applications/Epic Games/UE_5.5/Engine/Binaries/Mac/UnrealEditor-Cmd'
    const buildFile = '/Applications/Epic Games/UE_5.5/Engine/Build/Build.version'
    const interchange = '/Applications/Epic Games/UE_5.5/Engine/Plugins/Interchange'
    const pythonPlugin = '/Applications/Epic Games/UE_5.5/Engine/Plugins/Experimental/PythonScriptPlugin/PythonScriptPlugin.uplugin'
    const fake = fakeRunner({
      [`${cmd} -version`]: { status: 0, stdout: '5.5.4-12345678+++UE5+Release-5.5\n', stderr: '' },
    })
    const result = detectUnrealHost({
      env: { UNREAL_EDITOR_CMD: cmd },
      runner: fake.run,
      exists: (p) => [cmd, buildFile, interchange, pythonPlugin].includes(p),
      readFile: () => JSON.stringify({ MajorVersion: 5, MinorVersion: 5, PatchVersion: 4, BuildVersion: '5.5.4-12345678', BranchName: 'Release-5.5' }),
      platform: 'darwin',
      homedir: () => '/Users/probe',
    })
    expect(result.status).toBe('AVAILABLE')
    expect(result.editorCmdPath).toBe(cmd)
    expect(result.editorPath).toBe(cmd.replace('UnrealEditor-Cmd', 'UnrealEditor'))
    expect(result.version).toMatchObject({
      engineVersion: '5.5.4',
      buildVersion: '5.5.4-12345678',
      branchName: 'Release-5.5',
      source: 'Engine/Build/Build.version',
    })
    expect(result.pythonPlugin).toMatchObject({ available: true, calibrationStatus: 'detected-on-disk' })
    expect(result.importPath.preferred).toBe('interchange-gltf')
    expect(result.checks.some((c) => c.method === 'editor-version' && c.result === 'ok')).toBe(true)
  })

  it('falls back to legacy GLTFImporter pin when Interchange is absent', () => {
    const cmd = '/opt/unreal/UE_5.3/Engine/Binaries/Linux/UnrealEditor-Cmd'
    const legacy = '/opt/unreal/UE_5.3/Engine/Plugins/Editor/GLTFImporter'
    const fake = fakeRunner({
      [`${cmd} -version`]: { status: 0, stdout: '5.3.2\n', stderr: '' },
    })
    const result = detectUnrealHost({
      env: { UNREAL_EDITOR_CMD: cmd },
      runner: fake.run,
      exists: (p) => [cmd, legacy].includes(p),
      platform: 'linux',
      homedir: () => '/home/probe',
    })
    expect(result.status).toBe('AVAILABLE')
    expect(result.importPath.preferred).toBe('legacy-gltf-asset-import-task')
    expect(result.pythonPlugin.available).toBe(false)
  })
})
