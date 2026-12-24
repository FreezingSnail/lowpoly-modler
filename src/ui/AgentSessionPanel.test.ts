import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopAcpState } from '../scripting/desktopAcpClient'
import {
  guidedCapabilities,
  invalidCapabilities,
  isolatedCapabilities,
  roleFilteredCapabilities,
  standardCapabilities,
} from './agentAccess'
import {
  AgentSessionPanelView,
  shouldStickToBottom,
  type AgentSessionPanelViewProps,
} from './AgentSessionPanel'

function snapshot(overrides: Partial<DesktopAcpState> = {}): DesktopAcpState {
  return {
    status: 'idle',
    binding: { registrationId: 'registration-1', projectGeneration: 3 },
    profiles: [
      {
        id: 'opencode',
        displayName: 'OpenCode',
        executable: '/opt/opencode',
        args: ['acp'],
        available: true,
      },
    ],
    workspace: '/app/agent-workspace',
    selectedProfileId: 'opencode',
    session: null,
    turnId: null,
    transcript: [],
    tools: [],
    pendingPermission: null,
    permissionSubmitting: false,
    diagnostics: [],
    error: null,
    profilesLoading: false,
    configOptions: [],
    configSubmitting: false,
    specialist: null,
    consent: false,
    ...overrides,
  }
}

function render(overrides: Partial<DesktopAcpState> = {}) {
  const callbacks = {
    onConfigure: vi.fn(),
    onStart: vi.fn(),
    onPrompt: vi.fn(),
    onCancel: vi.fn(),
    onStop: vi.fn(),
    onPermission: vi.fn(),
    onSelectProfile: vi.fn(),
    onSelectModel: vi.fn(),
    onConsent: vi.fn(),
  }
  const props: AgentSessionPanelViewProps = {
    snapshot: snapshot(overrides),
    projectName: 'Test project',
    ...callbacks,
  }
  const markup = renderToStaticMarkup(createElement(AgentSessionPanelView, props))
  return { markup, callbacks }
}

describe('agent session panel view', () => {
  it('shows grouped model choices for a ready session', () => {
    const { markup } = render({
      status: 'ready',
      session: { sessionId: 'session-1', profileId: 'opencode', displayName: 'OpenCode', workspace: '/workspace' },
      configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'b', options: [{ name: 'Provider', options: [{ value: 'a', name: 'Model A' }, { value: 'b', name: 'Model B' }] }] }],
    })
    expect(markup).toContain('aria-label="Model"')
    expect(markup).toContain('Model B')
    expect(markup).toContain('selected')
    expect(markup.indexOf('aria-label="Model"')).toBeLessThan(
      markup.indexOf('data-agent-session-controls'),
    )
    expect(markup.indexOf('aria-label="Model"')).toBeLessThan(
      markup.indexOf('data-agent-session-transcript'),
    )
    const details =
      markup.match(/<details[^>]*data-agent-session-details[^>]*>/)?.[0] ?? ''
    expect(details).not.toContain('open')
  })

  it('reflects the consent state in the Allow checkbox', () => {
    const unchecked =
      render().markup.match(/<input[^>]*data-agent-session-consent[^>]*>/)?.[0] ?? ''
    expect(unchecked).not.toContain('checked')

    const checked =
      render({ consent: true }).markup.match(
        /<input[^>]*data-agent-session-consent[^>]*>/,
      )?.[0] ?? ''
    expect(checked).toContain('checked')
  })

  it('requires explicit project consent before enabling a start', () => {
    const { markup } = render()
    expect(markup).toContain('OpenCode')
    expect(markup).toContain('data-agent-session-start')
    expect(markup).toContain('data-agent-session-configure')
    expect(markup).toContain('data-agent-session-consent')
    expect(markup).toContain('Allow OpenCode to inspect and edit Test project')
    expect(markup).toContain('inspect_scene')
    expect(markup).toContain('apply_edits')
    const start = markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).toContain('disabled')
    expect(markup).toContain('role="status"')
    expect(markup).toContain('aria-live="polite"')

    const consented = render({ consent: true })
    const enabled =
      consented.markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(enabled).not.toContain('disabled')
  })

  it('offers an executable recovery path when the harness is missing', () => {
    const { markup } = render({
      profiles: [
        {
          id: 'opencode',
          displayName: 'OpenCode',
          executable: '/missing/opencode',
          args: ['acp'],
          available: false,
          problem: '/missing/opencode was not found.',
        },
      ],
    })
    expect(markup).toContain('data-agent-session-missing')
    expect(markup).toContain('Choose its installed absolute path')
    expect(markup).toContain('data-agent-session-configure')
    const start = markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).toContain('disabled')
  })

  it('renders a streaming transcript, merged tool status and cancel plus stop controls', () => {
    const { markup } = render({
      status: 'prompting',
      turnId: 'turn-1',
      session: {
        sessionId: 'session-1',
        profileId: 'opencode',
        displayName: 'OpenCode',
        workspace: '/app/agent-workspace',
      },
      transcript: [
        { id: 'user-1', role: 'user', text: 'Hello' },
        { id: 'agent-1', role: 'agent', text: 'Partial <script>' },
      ],
      tools: [
        {
          toolCallId: 'tool-1',
          title: 'Echo input',
          kind: 'read',
          status: 'inProgress',
        },
      ],
    })
    expect(markup).toContain('role="log"')
    expect(markup).toContain('data-agent-session-message="agent"')
    expect(markup).toContain('data-tool-status="inProgress"')
    expect(markup).toContain('Echo input')
    expect(markup).toContain('data-agent-session-cancel')
    expect(markup).toContain('data-agent-session-stop')
    expect(markup).toContain('data-agent-session-input')
    expect(markup).toContain('&lt;script&gt;')
    expect(markup).not.toContain('<script>')
  })

  it('formats streamed reply text and preserves a partial code block', () => {
    const { markup } = render({
      status: 'prompting',
      transcript: [
        { id: 'user-1', role: 'user', text: 'Check *this* part' },
        { id: 'thought-1', role: 'thought', text: 'Looking up the part' },
        {
          id: 'agent-1',
          role: 'agent',
          text: '## Scene inspected\n\n1. Read **revision 2**\n2. Call `apply_edits`\n\n```json\n{ "partId": "<box>"',
        },
      ],
    })
    expect(markup).toContain('Check *this* part')
    expect(markup).toContain('data-agent-session-message="thought"><summary')
    expect(markup).toContain('<h4>Scene inspected</h4>')
    expect(markup).toContain('<ol start="1">')
    expect(markup).toContain('<li>Read <strong>revision 2</strong></li>')
    expect(markup).toContain('<li>Call <code>apply_edits</code></li>')
    expect(markup).toContain('<pre><code>{ &quot;partId&quot;: &quot;&lt;box&gt;&quot;</code></pre>')
  })

  it('shows exact permission titles and option IDs without auto-granting', () => {
    const { markup } = render({
      status: 'prompting',
      turnId: 'turn-1',
      session: {
        sessionId: 'session-1',
        profileId: 'opencode',
        displayName: 'OpenCode',
        workspace: '/app/agent-workspace',
      },
      pendingPermission: {
        permissionId: 'permission-1',
        toolCallId: 'tool-1',
        title: 'Echo input',
        turnId: 'turn-1',
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allowOnce' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'rejectOnce' },
        ],
      },
    })
    expect(markup).toContain('data-agent-session-permission')
    expect(markup).toContain('data-agent-session-option-id="allow-once"')
    expect(markup).toContain('data-agent-session-option-id="reject-once"')
    expect(markup).toContain('Allow once')
    expect(markup).toContain('Reject once')
    expect(markup).toContain('data-agent-session-permission-cancel')
    expect(markup).not.toContain('checked')
  })

  it('renders bounded specialist mode, role, stage, revision, findings and cancellation', () => {
    const { markup } = render({
      status: 'ready',
      session: {
        sessionId: 'session-1',
        profileId: 'opencode',
        displayName: 'OpenCode',
        workspace: '/app/agent-workspace',
      },
      specialist: {
        mode: 'role-filtered',
        role: 'animation',
        roleConfigured: true,
        activeRole: 'animation',
        stage: 'reviewer',
        revision: 11,
        findings: [
          {
            code: 'sampled-pose',
            severity: 'warning',
            ownerRole: 'geometry',
            affectedIds: ['part-window'],
          },
        ],
        cancelled: true,
        resumeAvailable: true,
      },
    })
    expect(markup).toContain('data-agent-session-specialist')
    expect(markup).toContain('data-specialist-mode="role-filtered"')
    expect(markup).toContain('data-specialist-role="animation"')
    expect(markup).toContain('data-specialist-role-configured="true"')
    expect(markup).toContain('data-specialist-stage="reviewer"')
    expect(markup).toContain('data-specialist-revision="11"')
    expect(markup).toContain('Role-filtered specialist')
    expect(markup).toContain('Role: animation')
    expect(markup).toContain('Stage: reviewer')
    expect(markup).toContain('Revision: 11')
    expect(markup).toContain('data-agent-session-finding')
    expect(markup).toContain('data-finding-code="sampled-pose"')
    expect(markup).toContain('data-finding-owner-role="geometry"')
    expect(markup).toContain('part-window')
    expect(markup).toContain('data-agent-session-specialist-cancelled')
    expect(markup).toContain('Turn cancelled.')
    expect(markup).toContain('resume from a fresh summary')
  })

  it('keeps unconfigured sessions free of specialist status UI', () => {
    const { markup } = render()
    expect(markup).not.toContain('data-agent-session-specialist')
  })

  it('surfaces the in-app compact standard profile, capability matrix and absent roles', () => {
    const { markup } = render({
      capabilities: standardCapabilities('compact'),
      consent: true,
    })
    expect(markup).toContain('data-agent-session-capabilities')
    expect(markup).toContain('data-session-capability-profile="compact"')
    expect(markup).toContain('data-session-capability-mode="standard"')
    expect(markup).toContain('data-session-capability-configuration="unconfigured"')
    expect(markup).toContain('data-session-capability-enforcement="none"')
    expect(markup).toContain('data-session-capability-review="false"')
    expect(markup).toContain('data-session-capability-writer="single-native-grant"')
    expect(markup).toContain('In-app compact (22-tool catalog)')
    expect(markup).toContain('Advertised tools (22)')
    expect(markup).toContain('review_model')
    expect(markup).toContain(
      'absent roles: director, blockout, geometry, surface, animation, cinematographer, sequence-director, reviewer',
    )
    expect(markup).toContain('data-agent-session-capability-matrix')
    expect(markup).toContain('data-agent-session-role="director"')
    expect(markup).toContain('data-agent-session-role="reviewer"')
    expect(markup).toContain('data-role-read-only="true"')
    expect(markup).toContain('data-agent-session-startup-guidance')
    const start =
      markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).not.toContain('disabled')
  })

  it('surfaces guided single-context capabilities as guidance only with review available', () => {
    const { markup } = render({
      capabilities: guidedCapabilities('compact'),
      consent: true,
    })
    expect(markup).toContain('data-session-capability-mode="staged-single-context"')
    expect(markup).toContain('data-session-capability-enforcement="guidance-only"')
    expect(markup).toContain('data-session-capability-review="true"')
    expect(markup).toContain('data-session-capability-writer="single-native-grant"')
    expect(markup).toContain('Advertised tools (26)')
    expect(markup).toContain('specialist_review')
    expect(markup).toContain('with the trusted guided single-context config')
    expect(markup).toContain('role-filtered contexts are absent')
    const start =
      markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).not.toContain('disabled')
  })

  it('surfaces restricted role enforcement, narrowed tools and delegated writer ownership', () => {
    const { markup } = render({
      capabilities: roleFilteredCapabilities('compact', 'geometry'),
      consent: true,
    })
    expect(markup).toContain('data-session-capability-mode="role-filtered"')
    expect(markup).toContain('data-session-capability-role="geometry"')
    expect(markup).toContain('data-session-capability-enforcement="role-enforced"')
    expect(markup).toContain('data-session-capability-writer="one-delegated-writer"')
    expect(markup).toContain('Role-filtered specialist ACP (geometry)')
    expect(markup).toContain('Active role: geometry')
    expect(markup).toContain('with the trusted geometry role config')
    expect(markup).toContain('Advertised tools (16)')
    const advertised =
      markup.match(
        /<p[^>]*data-agent-session-advertised-tools=""><\/p>/,
      )?.[0] ?? ''
    if (advertised.length > 0) {
      expect(advertised).not.toContain('style_parts')
    }
    const advertisedSection =
      markup.slice(
        markup.indexOf('data-agent-session-advertised-tools'),
        markup.indexOf('data-agent-session-absent-roles'),
      )
    expect(advertisedSection).not.toContain('style_parts')
    expect(advertisedSection).toContain('build_assembly')
    const director = markup.match(/<li[^>]*data-agent-session-role="director"[^>]*>/)?.[0] ?? ''
    expect(director).toContain('data-role-export-authorized="true"')
    const reviewer =
      markup.match(/<li[^>]*data-agent-session-role="reviewer"[^>]*>/)?.[0] ?? ''
    expect(reviewer).toContain('data-role-read-only="true"')
    const start =
      markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).not.toContain('disabled')
  })

  it('surfaces the optional cinematographer role and camera-only capability row', () => {
    const { markup } = render({
      capabilities: roleFilteredCapabilities('compact', 'cinematographer'),
      consent: true,
    })
    expect(markup).toContain('data-session-capability-mode="role-filtered"')
    expect(markup).toContain('data-session-capability-role="cinematographer"')
    expect(markup).toContain('data-session-capability-enforcement="role-enforced"')
    expect(markup).toContain('data-session-capability-writer="one-delegated-writer"')
    expect(markup).toContain('Active role: cinematographer')
    expect(markup).toContain('with the trusted cinematographer role config')
    expect(markup).toContain('data-agent-session-role="cinematographer"')
    const camera =
      markup.match(
        /<li[^>]*data-agent-session-role="cinematographer"[^>]*>/,
      )?.[0] ?? ''
    expect(camera).toContain('data-role-authoring="true"')
    expect(camera).toContain('data-role-export-authorized="false"')
    const advertisedSection =
      markup.slice(
        markup.indexOf('data-agent-session-advertised-tools'),
        markup.indexOf('data-agent-session-absent-roles'),
      )
    expect(advertisedSection).toContain('apply_edits')
    expect(advertisedSection).not.toContain('export_scene')
    expect(advertisedSection).not.toContain('save_project')
  })

  it('explains isolated host orchestration safely and blocks a single-session launch', () => {
    const { markup } = render({
      capabilities: isolatedCapabilities('compact'),
      consent: true,
    })
    expect(markup).toContain('data-session-capability-mode="isolated-specialists"')
    expect(markup).toContain('data-session-capability-enforcement="host-orchestrated"')
    expect(markup).toContain('data-session-capability-review="true"')
    expect(markup).toContain(
      'data-session-capability-writer="host-coordinated-one-writer"',
    )
    expect(markup).toContain('data-session-capability-host-orchestration="true"')
    expect(markup).toContain('data-session-capability-launchable="false"')
    expect(markup).toContain('Isolated specialists (mode C; host orchestrated)')
    expect(markup).toContain('none — no single session is launched')
    expect(markup).toContain('data-agent-session-unsupported-host')
    expect(markup).toContain('Host orchestration required')
    expect(markup).toContain('fresh role-configured contexts')
    expect(markup).toContain('Single-session launch is unsupported')
    const start =
      markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).toContain('disabled')
  })

  it('surfaces invalid specialist config as a safe fail-closed error and blocks launch', () => {
    const { markup } = render({
      capabilities: invalidCapabilities(
        'compact',
        'invalid_specialist_config',
        'The trusted specialist configuration is missing, invalid or contains unsupported fields.',
      ),
      consent: true,
    })
    expect(markup).toContain('data-session-capability-configuration="invalid"')
    expect(markup).toContain('data-agent-session-config-error')
    expect(markup).toContain('invalid_specialist_config')
    expect(markup).toContain('fails closed')
    expect(markup).not.toContain('credentials')
    expect(markup).not.toContain('specialist-config.json')
    expect(markup).not.toContain('/private/')
    const start =
      markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).toContain('disabled')
  })

  it('keeps project consent required even for configured guided capabilities', () => {
    const { markup } = render({
      capabilities: guidedCapabilities('compact'),
      consent: false,
    })
    const start =
      markup.match(/<button[^>]*data-agent-session-start[^>]*>/)?.[0] ?? ''
    expect(start).toContain('disabled')
    expect(markup).toContain('Allow OpenCode to inspect and edit Test project')
  })

  it('shows a readable failure and a deliberate restart action', () => {
    const { markup } = render({
      status: 'failed',
      error: 'agent_exited: OpenCode exited during the prompt.',
    })
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('OpenCode exited during the prompt.')
    expect(markup).toContain('Restart session')
    expect(markup).toContain('data-agent-session-start')
  })

  it('renders a stopped child without a stale prompt composer', () => {
    const { markup } = render({ status: 'stopped' })
    expect(markup).toContain('The child session ended.')
    expect(markup).toContain('Restart session')
    expect(markup).not.toContain('data-agent-session-input')
  })

  it('only follows output while the reader is already at the bottom', () => {
    expect(
      shouldStickToBottom({ scrollTop: 400, scrollHeight: 500, clientHeight: 100 }),
    ).toBe(true)
    expect(
      shouldStickToBottom({ scrollTop: 100, scrollHeight: 500, clientHeight: 100 }),
    ).toBe(false)
    expect(
      shouldStickToBottom({ scrollTop: 380, scrollHeight: 500, clientHeight: 100 }),
    ).toBe(true)
  })
})
