/**
 * StrictMode DOM harness for the real AgentSessionPanel.
 *
 * Run through `run-agent-session-strictmode.mjs`; the runner loads this page in
 * the development Vite server and in installed Chrome. The mock ACP service
 * keeps the probe independent of the Tauri core while React StrictMode still
 * performs its development setup/cleanup/setup replay.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import AgentSessionPanel, {
  type SceneBindingSource,
} from '../../../src/ui/AgentSessionPanel'
import type {
  AcpEvent,
  AcpProfilesView,
  AcpSessionInfo,
  AgentProfileView,
  DesktopAcpService,
  PromptStarted,
} from '../../../src/scripting/desktopAcpClient'
import type { DesktopSceneClientState } from '../../../src/scripting/desktopSceneClient'

const checks: string[] = []

function check(condition: unknown, label: string): asserts condition {
  if (!condition) {
    throw new Error(`Check failed: ${label}`)
  }
  checks.push(label)
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function waitFor<T>(
  read: () => T | null | false | undefined,
  label: string,
  timeout = 8000,
): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = read()
    if (value !== null && value !== undefined && value !== false) {
      return value
    }
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function finish(status: 'pass' | 'fail', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail, null, 2)
  }
  document.body.dataset.result = status
  document.title = `ACP StrictMode ${status}`
}

const profiles: AgentProfileView[] = [
  {
    id: 'opencode',
    displayName: 'OpenCode',
    executable: '/mock/opencode',
    args: ['acp'],
    available: true,
  },
  {
    id: 'other',
    displayName: 'Other harness',
    executable: '/mock/other',
    args: ['acp'],
    available: true,
  },
]

const profilesView: AcpProfilesView = {
  workspace: '/mock/workspace',
  profiles,
}

const startCalls: Array<{
  binding: { registrationId: string; projectGeneration: number }
  profileId: string
  workspace: string | undefined
  consent: boolean
}> = []
const stopCalls: Array<{
  binding: { registrationId: string; projectGeneration: number }
  sessionId: string
}> = []
let profilesCalls = 0
let subscribeCalls = 0

const service = {
  profiles: async () => {
    profilesCalls += 1
    return profilesView
  },
  chooseExecutable: async (profileId: string) =>
    profiles.find((profile) => profile.id === profileId) ?? null,
  subscribe: async (binding, _onEvent: (event: AcpEvent) => void) => {
    subscribeCalls += 1
    return binding
  },
  start: async (binding, profileId: string, workspace: string | undefined, consent: boolean) => {
    startCalls.push({ binding, profileId, workspace, consent })
    const profile =
      profiles.find((candidate) => candidate.id === profileId) ?? profiles[0]
    const info: AcpSessionInfo = {
      sessionId: 'session-1',
      profileId: profile.id,
      displayName: profile.displayName,
      workspace: workspace ?? profilesView.workspace,
    }
    return info
  },
  setConfig: async () => {},
  prompt: async (_binding, sessionId: string): Promise<PromptStarted> => ({
    sessionId,
    turnId: 'turn-1',
  }),
  cancel: async () => {},
  permission: async () => {},
  stop: async (binding, sessionId: string) => {
    stopCalls.push({ binding, sessionId })
  },
} satisfies DesktopAcpService

let sceneState: DesktopSceneClientState = {
  status: 'ready',
  registrationId: 'registration-1',
  projectGeneration: 1,
  projectName: 'Harness project',
  pending: [],
  activeGrant: null,
  error: null,
}
const sceneListeners = new Set<(state: DesktopSceneClientState) => void>()

const scene: SceneBindingSource = {
  getState: () => sceneState,
  subscribe(listener) {
    sceneListeners.add(listener)
    return () => {
      sceneListeners.delete(listener)
    }
  },
}

function updateScene(patch: Partial<DesktopSceneClientState>): void {
  sceneState = { ...sceneState, ...patch }
  for (const listener of sceneListeners) {
    listener(sceneState)
  }
}

function consentInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>('[data-agent-session-consent]')
}

function consentLabel(): HTMLLabelElement | null {
  return document.querySelector<HTMLLabelElement>('.agent-session-consent')
}

function startButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>('[data-agent-session-start]')
}

function profileSelect(): HTMLSelectElement | null {
  return document.querySelector<HTMLSelectElement>('[data-agent-session-profile]')
}

async function selectHarness(profileId: string): Promise<void> {
  const select = await waitFor(profileSelect, 'harness selector')
  select.value = profileId
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

async function main(): Promise<void> {
  const rootElement = document.getElementById('root')
  check(rootElement !== null, 'React root exists')
  const root = createRoot(rootElement)

  root.render(
    <StrictMode>
      <AgentSessionPanel scene={scene} service={service} />
    </StrictMode>,
  )

  await waitFor(
    () => document.querySelector('[data-agent-session-panel]'),
    'panel mount',
  )

  const profilePath = await waitFor(
    () => document.querySelector('[data-agent-session-profile-path]'),
    'profile path',
  )
  await waitFor(
    () => profilePath.textContent?.includes('/mock/opencode'),
    'profiles after StrictMode replay',
  )
  check(
    profilePath.textContent?.includes('/mock/opencode') === true,
    'profiles loaded after StrictMode replay',
  )
  check(profilesCalls > 0, 'mock profiles were requested')
  check(subscribeCalls > 0, 'mock subscription was established')
  check(
    document.querySelector('[data-agent-session-readout]')?.textContent === 'Idle',
    'panel status is idle',
  )

  check((await waitFor(consentInput, 'consent checkbox')).checked === false, 'consent starts unchecked')
  check((await waitFor(startButton, 'start button')).disabled === true, 'start disabled without consent')

  ;(await waitFor(consentLabel, 'consent label')).click()
  await waitFor(() => consentInput()?.checked === true, 'label click checks consent')
  await waitFor(() => startButton()?.disabled === false, 'start enabled with consent')
  check(startCalls.length === 0, 'start is not invoked by consent alone')

  ;(await waitFor(consentInput, 'consent checkbox')).click()
  await waitFor(() => consentInput()?.checked === false, 'checkbox click clears consent')
  check((await waitFor(startButton, 'start button')).disabled === true, 'start disabled after clearing consent')

  ;(await waitFor(consentLabel, 'consent label')).click()
  await waitFor(() => consentInput()?.checked === true, 'consent checked before project change')
  updateScene({ projectGeneration: 2 })
  await waitFor(() => consentInput()?.checked === false, 'project generation clears consent')
  check((await waitFor(startButton, 'start button')).disabled === true, 'start disabled after project change')

  ;(await waitFor(consentLabel, 'consent label')).click()
  await waitFor(() => consentInput()?.checked === true, 'consent checked before harness change')
  await selectHarness('other')
  await waitFor(() => consentInput()?.checked === false, 'harness change clears consent')
  check((await waitFor(startButton, 'start button')).disabled === true, 'start disabled after harness change')

  await selectHarness('opencode')
  await waitFor(
    () =>
      document
        .querySelector('[data-agent-session-profile-path]')
        ?.textContent?.includes('/mock/opencode'),
    'selected harness restored',
  )
  ;(await waitFor(consentLabel, 'consent label')).click()
  await waitFor(() => startButton()?.disabled === false, 'start enabled before launch')
  ;(await waitFor(startButton, 'start button')).click()
  await waitFor(() => startCalls.length === 1, 'start call')

  const start = startCalls[0]
  check(start.binding.registrationId === 'registration-1', 'start uses current registration')
  check(start.binding.projectGeneration === 2, 'start uses current project generation')
  check(start.profileId === 'opencode', 'start uses current harness')
  check(start.workspace === '/mock/workspace', 'start uses current workspace')
  check(start.consent === true, 'start forwards explicit consent')

  await waitFor(
    () => document.querySelector('[data-agent-session-workspace]'),
    'session workspace after launch',
  )

  root.unmount()
  await waitFor(() => stopCalls.length === 1, 'unmount stops active child')
  check(stopCalls[0].binding.projectGeneration === 2, 'stop uses current project generation')
  check(stopCalls[0].sessionId === 'session-1', 'stop targets the active child')

  finish('pass', {
    checks,
    profilesCalls,
    subscribeCalls,
    start: startCalls[0],
    stop: stopCalls[0],
  })
}

void main().catch((error: unknown) => {
  finish('fail', {
    message: error instanceof Error ? error.message : String(error),
    checks,
    profilesCalls,
    subscribeCalls,
    startCalls,
    stopCalls,
    body: document.body.innerText.slice(0, 1200),
  })
})
