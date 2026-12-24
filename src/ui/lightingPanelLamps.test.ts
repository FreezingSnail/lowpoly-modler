// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createLampPanelHandlers } from '../editor/lampAuthoring'
import { documentTypedLights } from '../editor/typedLights'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { resolveLightingControlValues } from './lightingControls'
import LightingPanel from './LightingPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function podFixture(): ProjectDocument {
  const pod = createGroup({
    id: 'grp-pod',
    name: 'Pod',
    parentGroupId: null,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 2, z: 3 },
    },
  })
  const hull = createPart({
    id: 'part-hull',
    name: 'Hull',
    parentGroupId: 'grp-pod',
    transform: { ...createIdentityTransform() },
  })
  return createProject({
    groups: [pod],
    parts: [hull],
    presentation: {
      pointLights: [
        {
          id: 'point-1',
          color: [255, 180, 90],
          position: { x: 0, y: 5, z: 0 },
          intensity: 2,
          range: 6,
        },
      ],
    },
    clips: [
      {
        id: 'clip-chase',
        name: 'Chase',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'grp-pod',
            keys: [
              { frame: 0, position: { x: 1, y: 2, z: 3 }, rotation: IDENTITY },
              { frame: 24, position: { x: 11, y: 2, z: 3 }, rotation: IDENTITY },
            ],
          },
        ],
      },
    ],
  })
}

interface Harness {
  container: HTMLElement
  rerender(document: ProjectDocument): void
  unmount(): void
}

function mount(
  session: EditorSession,
  handlers: ReturnType<typeof createLampPanelHandlers>,
): Harness {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = (doc: ProjectDocument): void => {
    root.render(
      createElement(LightingPanel, {
        values: resolveLightingControlValues(doc.presentation),
        ditheredLighting: true,
        disabled: false,
        onPatch: vi.fn(),
        initiallyOpen: true,
        typedLights: doc.lights ?? [],
        lampNodeOptions: [
          { id: 'grp-pod', label: 'Pod' },
          { id: 'part-hull', label: 'Hull' },
        ],
        lampActiveClipId: 'clip-chase',
        lampSampleFrame: 12,
        ...handlers,
      }),
    )
  }
  act(() => render(session.document))
  return {
    container,
    rerender: (doc) => act(() => render(doc)),
    unmount: () => act(() => root.unmount()),
  }
}

function click(element: HTMLElement): void {
  act(() => {
    element.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    )
  })
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function query<T extends HTMLElement>(
  container: HTMLElement,
  selector: string,
): T {
  const element = container.querySelector<T>(selector)
  if (element === null) throw new Error(`missing ${selector}`)
  return element
}

describe('LightingPanel lamp edits through App host handlers (R04 repair)', () => {
  it('drives create → intensity patch → key on the pod fixture, deep-equal to the DSL batch', () => {
    const session = new EditorSession(podFixture())
    const handlers = createLampPanelHandlers(session, {
      getSampleFrame: () => ({ clipId: 'clip-chase', frame: 12 }),
    })
    const harness = mount(session, handlers)
    try {
      // No lamps yet: creation row is present, no lamp rows.
      expect(
        harness.container.querySelector('[data-typed-lamp-add="spot"]'),
      ).not.toBeNull()
      click(
        query<HTMLButtonElement>(
          harness.container,
          '[data-typed-lamp-add="spot"]',
        ),
      )
      expect(documentTypedLights(session.document)).toHaveLength(1)
      const lampId = documentTypedLights(session.document)[0]!.id
      harness.rerender(session.document)

      // Intensity edit through the panel input patches the authored lamp.
      const intensity = query<HTMLInputElement>(
        harness.container,
        `[data-typed-lamp-intensity="${lampId}"]`,
      )
      setInputValue(intensity, '9')
      const lamp = documentTypedLights(session.document)[0]!
      expect(lamp.intensity).toBe(9)
      harness.rerender(session.document)

      // Key button writes the light lane at the sample frame.
      click(
        query<HTMLButtonElement>(
          harness.container,
          `[data-typed-lamp-key-intensity="${lampId}"]`,
        ),
      )
      const lane = session.document.clips[0]?.propertyTracks?.find(
        (entry) => entry.targetKind === 'light',
      )
      expect(lane).toEqual({
        targetKind: 'light',
        targetId: lampId,
        property: 'intensity',
        keys: [{ frame: 12, value: 9 }],
      })

      // DSL equivalent on a fresh session: deep-equal lights + lanes.
      const dslSession = new EditorSession(podFixture())
      const api = createLiveEditorApi({
        session: dslSession,
        getPartViewState: () => createPartViewState({}),
      })
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-lamp', lampId, kind: 'spot' },
          { type: 'patch-lamp', lampId, intensity: 9 },
          {
            type: 'set-property-key',
            clipId: 'clip-chase',
            targetKind: 'light',
            targetId: lampId,
            property: 'intensity',
            frame: 12,
            value: 9,
          },
        ],
      })
      expect(result.ok).toBe(true)
      expect(documentTypedLights(session.document)).toEqual(
        documentTypedLights(dslSession.document),
      )
      expect(session.document.clips[0]?.propertyTracks).toEqual(
        dslSession.document.clips[0]?.propertyTracks,
      )
    } finally {
      harness.unmount()
    }
  })

  it('App.tsx actually supplies the lamp wiring (source seam)', () => {
    const appSource = readFileSync('src/App.tsx', 'utf8')
    expect(appSource).toContain('createLampPanelHandlers')
    expect(appSource).toContain('typedLights: document.lights ?? []')
    expect(appSource).toContain('lampInspectionSummary')
    expect(appSource).toContain('buildLampInspection')
  })
})
