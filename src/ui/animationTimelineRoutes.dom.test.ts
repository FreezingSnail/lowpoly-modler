// @vitest-environment jsdom
/**
 * M08 rail/path UI (1.14): equal-distance stations, speed/acceleration
 * readback, deterministic selection/jump-to-station, session-local disclosure
 * and one-undo path-to-keys bake via the existing 1.17 catalog commands.
 */
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationClip } from '../editor/animationTypes'
import type {
  BezierDistanceKey,
  BezierPathRecord,
} from '../editor/bezierRoutes'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { validateEditBatch } from '../scripting/editDsl'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import {
  AnimationTimelineController,
  type RouteCatalogEditHostProps,
} from './animationTimelineController'
import AnimationTimelineTracks from './AnimationTimelineTracks'
import type { AnimationTimelineProps } from './animationTimelineTypes'
import { buildTimelineRouteRows, ROUTE_STATION_INTERVALS } from './animationTimelineRows'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function straightRoute(
  id: string,
  lengthMeters: number,
  distanceCurve?: readonly BezierDistanceKey[],
): BezierPathRecord {
  return {
    version: 1,
    id,
    name: `Rail ${id}`,
    closed: false,
    space: 'world',
    anchors: [
      {
        id: 'a0',
        position: { x: 0, y: 0, z: 0 },
        handleIn: { x: 0, y: 0, z: 0 },
        handleOut: { x: lengthMeters / 3, y: 0, z: 0 },
      },
      {
        id: 'a1',
        position: { x: lengthMeters, y: 0, z: 0 },
        handleIn: { x: (lengthMeters * 2) / 3, y: 0, z: 0 },
        handleOut: { x: lengthMeters, y: 0, z: 0 },
      },
    ],
    ...(distanceCurve === undefined ? {} : { distanceCurve }),
  }
}

function routeDocument(
  routes: readonly BezierPathRecord[],
  extras: Partial<{
    readonly clip: AnimationClip
    readonly endFrame: number
    readonly pathConstraints: ProjectDocument['pathConstraints']
    readonly cameraRigs: ProjectDocument['cameraRigs']
  }> = {},
): { document: ProjectDocument; clip: AnimationClip } {
  const endFrame = extras.endFrame ?? 120
  const clip: AnimationClip = extras.clip ?? {
    id: 'clip-rail',
    name: 'Rail pass',
    endFrame,
    loop: false,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: endFrame, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        ],
      },
    ],
  }
  const document = createProject({
    parts: [createPart({ id: 'part-door', name: 'Door' })],
    cameras: [
      {
        id: 'camera-hero',
        name: 'Hero',
        position: { x: 0, y: 1, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
      },
    ],
    clips: [clip],
    ...(routes.length === 0 ? {} : { bezierRoutes: [...routes] }),
    ...(extras.pathConstraints === undefined ? {} : { pathConstraints: extras.pathConstraints }),
    ...(extras.cameraRigs === undefined ? {} : { cameraRigs: extras.cameraRigs }),
  })
  return { document, clip }
}

function controllerProps(
  document: ProjectDocument,
  clip: AnimationClip,
  overrides: Partial<AnimationTimelineProps & RouteCatalogEditHostProps> = {},
): AnimationTimelineProps {
  return {
    document,
    activeClip: clip,
    selectedNodeId: 'part-door',
    selectedNodeName: 'Door',
    selectedNodeEditable: true,
    selectedScale: null,
    frame: 0,
    playing: false,
    staged: false,
    autoKey: false,
    onToggleAutoKey: vi.fn(),
    onCreateClip: vi.fn(),
    onRenameClip: vi.fn(),
    onDeleteClip: vi.fn(),
    onSelectClip: vi.fn(),
    onSelectNode: vi.fn(),
    onScrub: vi.fn(),
    onTogglePlay: vi.fn(),
    onToggleLoop: vi.fn(),
    onCloseLoop: vi.fn(),
    vertexSnapEnabled: false,
    onToggleVertexSnap: vi.fn(),
    onSetLength: vi.fn(),
    onSetKey: vi.fn(),
    onMoveKey: vi.fn(),
    onDeleteKey: vi.fn(),
    ...(overrides as Partial<AnimationTimelineProps>),
  }
}

function mountTracks(controller: AnimationTimelineController): {
  host: HTMLDivElement
  rerender: () => void
} {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const rerender = () => {
    act(() => {
      root.render(createElement(AnimationTimelineTracks, { controller }))
    })
  }
  rerender()
  return {
    host,
    rerender: () => {
      controller.syncProps(controller.timelineProps)
      rerender()
    },
  }
}

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

function press(element: Element, key: string): void {
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    )
  })
}

describe('M08 rail/path display model', () => {
  it('returns no route rows for legacy documents (byte-identical track markup)', () => {
    const { document, clip } = routeDocument([])
    expect(buildTimelineRouteRows(document, clip)).toEqual([])
    const controller = new AnimationTimelineController(controllerProps(document, clip))
    const markup = renderToStaticMarkup(
      createElement(AnimationTimelineTracks, { controller }),
    )
    expect(markup).not.toContain('data-animation-route-band')
    expect(markup).not.toContain('data-animation-row-kind="route"')
  })

  it('spaces equal-distance ticks evenly and reads back constant speed/zero acceleration', () => {
    const route = straightRoute('route-straight', 12)
    const { document, clip } = routeDocument([route])
    const [row] = buildTimelineRouteRows(document, clip)

    expect(row).toBeDefined()
    expect(row.stations).toHaveLength(ROUTE_STATION_INTERVALS + 1)
    expect(row.spacingMeters).toBeCloseTo(1, 9)
    for (let index = 1; index < row.stations.length; index += 1) {
      expect(row.stations[index].distanceMeters - row.stations[index - 1].distanceMeters)
        .toBeCloseTo(1, 6)
    }
    // 120 frames at the authored 24 fps = 5 s → 12 m / 5 s = 2.40 m/s.
    expect(row.speedLabel).toBe('2.40 m/s')
    expect(row.accelerationLabel).toBe('0.00 m/s²')
    for (const station of row.stations.slice(1, -1)) {
      expect(station.speedMetersPerSecond).toBeCloseTo(2.4, 6)
      expect(station.accelerationMetersPerSecondSquared).toBeCloseTo(0, 6)
    }
    expect(row.stations[0].stationary).toBe(true)
    expect(row.stations[row.stations.length - 1].stationary).toBe(true)
    expect(row.stations.map((station) => station.frame)).toEqual([
      0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120,
    ])
  })

  it('reads back varying speed and positive acceleration from an eased distance curve', () => {
    const route = straightRoute('route-eased', 12, [
      { id: 'd0', timeSeconds: 0, distanceMeters: 0, easing: 'ease-in' },
      { id: 'd1', timeSeconds: 5, distanceMeters: 12 },
    ])
    const { document, clip } = routeDocument([route])
    const [row] = buildTimelineRouteRows(document, clip)

    expect(row.stations).toHaveLength(ROUTE_STATION_INTERVALS + 1)
    for (let index = 1; index < row.stations.length; index += 1) {
      expect(row.stations[index].distanceMeters - row.stations[index - 1].distanceMeters)
        .toBeCloseTo(1, 6)
    }
    const speeds = row.stations.map((station) => station.speedMetersPerSecond)
    expect(speeds[10]).toBeGreaterThan(speeds[2])
    expect(row.accelerationLabel).not.toBe('0.00 m/s²')
    expect(row.speedLabel).toContain('–')
    // Ease-in: slow start consumes more frames for early equal-distance ticks.
    const frameGaps = row.stations
      .slice(1)
      .map((station, index) => station.frame - row.stations[index].frame)
    expect(frameGaps[0]).toBeGreaterThan(frameGaps[frameGaps.length - 1])
  })

  it('clips the route span to referencing constraint/rig frames', () => {
    const route = straightRoute('route-span', 12)
    const { document, clip } = routeDocument([route], {
      pathConstraints: [
        {
          version: 1,
          id: 'constraint-1',
          subjectId: 'part-door',
          clipId: 'clip-rail',
          pathRouteId: 'route-span',
          pathStartFrame: 24,
          pathEndFrame: 96,
        },
      ],
    })
    const [row] = buildTimelineRouteRows(document, clip)
    expect(row.startFrame).toBe(24)
    expect(row.endFrame).toBe(96)
    expect(row.referenceIds).toEqual(['constraint-1'])
    expect(row.stations[0].frame).toBe(24)
    expect(row.stations[row.stations.length - 1].frame).toBe(96)
  })
})

describe('M08 rail/path UI (DOM)', () => {
  it('renders route rows/ticks with speed/acceleration readback and session-local disclosure', () => {
    const route = straightRoute('route-ui', 12)
    const { document, clip } = routeDocument([route])
    const controller = new AnimationTimelineController(controllerProps(document, clip))
    const { host, rerender } = mountTracks(controller)
    const before = JSON.stringify(document)

    expect(host.querySelector('[data-animation-route-band]')?.getAttribute('data-animation-route-count'))
      .toBe('1')
    const row = host.querySelector('[data-animation-row-kind="route"]')
    expect(row?.getAttribute('data-animation-route-id')).toBe('route-ui')
    expect(row?.getAttribute('data-animation-route-speed')).toBe('2.40 m/s')
    expect(row?.getAttribute('data-animation-route-acceleration')).toBe('0.00 m/s²')
    expect(row?.getAttribute('data-animation-route-tick-spacing')).toBe('1')
    const stations = [...host.querySelectorAll('[data-animation-route-station]')]
    expect(stations).toHaveLength(ROUTE_STATION_INTERVALS + 1)
    expect(stations.map((element) => Number(element.getAttribute('data-animation-route-station-frame'))))
      .toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120])
    expect(stations[3].getAttribute('data-animation-route-station-speed')).toBe('2.4')
    expect(stations[3].getAttribute('aria-label')).toContain('speed 2.40 m/s')

    const disclosure = host.querySelector<HTMLButtonElement>('[data-animation-route-disclosure]')!
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    click(disclosure)
    rerender()
    expect(controller.isRouteCollapsed('route-ui')).toBe(true)
    expect(host.querySelector('[data-animation-route-station]')).toBeNull()
    expect(host.querySelector('[data-animation-route-disclosure]')?.getAttribute('aria-expanded'))
      .toBe('false')
    expect(JSON.stringify(document)).toBe(before)
    act(() => {
      createRoot(host).unmount()
    })
  })

  it('selects and jumps to stations deterministically by click and keyboard', () => {
    const route = straightRoute('route-stations', 12)
    const { document, clip } = routeDocument([route])
    const onScrub = vi.fn()
    const controller = new AnimationTimelineController(
      controllerProps(document, clip, { onScrub }),
    )
    const { host, rerender } = mountTracks(controller)
    const station = (index: number): HTMLButtonElement => {
      const found = host.querySelector<HTMLButtonElement>(
        `[data-animation-route-station][data-animation-route-station-index="${index}"]`,
      )
      if (found === null) throw new Error(`station ${index} not rendered`)
      return found
    }

    click(station(6))
    expect(controller.selectedRouteId).toBe('route-stations')
    expect(controller.selectedRouteStationIndex).toBe(6)
    expect(controller.selectedRouteStation?.frame).toBe(60)
    expect(onScrub).toHaveBeenLastCalledWith(60)
    rerender()
    expect(station(6).getAttribute('aria-pressed')).toBe('true')
    expect(
      host.querySelector('[data-animation-row-kind="route"]')?.getAttribute('data-animation-route-selected'),
    ).toBe('true')

    press(station(6), 'ArrowRight')
    expect(controller.selectedRouteStationIndex).toBe(7)
    expect(onScrub).toHaveBeenLastCalledWith(70)
    rerender()
    press(station(7), 'Home')
    expect(controller.selectedRouteStationIndex).toBe(0)
    expect(onScrub).toHaveBeenLastCalledWith(0)
    rerender()
    press(station(0), 'End')
    expect(controller.selectedRouteStationIndex).toBe(ROUTE_STATION_INTERVALS)
    expect(onScrub).toHaveBeenLastCalledWith(120)
    rerender()
    press(station(ROUTE_STATION_INTERVALS), 'Enter')
    expect(controller.selectedRouteStationIndex).toBe(ROUTE_STATION_INTERVALS)
    expect(onScrub).toHaveBeenLastCalledWith(120)

    // Determinism: same station again always scrubs the same frame.
    controller.selectRouteStation('route-stations', 6)
    expect(onScrub).toHaveBeenLastCalledWith(60)
    act(() => {
      createRoot(host).unmount()
    })
  })

  it('bakes a route through existing 1.17 catalog commands as one undo step', () => {
    const route = straightRoute('route-bake', 12)
    const { document, clip } = routeDocument([route])
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const onRouteCatalogEdit = vi.fn((commands) => {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: session.revision,
        commands,
      })
      expect(result.ok).toBe(true)
    })
    const controller = new AnimationTimelineController(
      controllerProps(document, clip, {
        selectedCameraId: 'camera-hero',
        onRouteCatalogEdit: onRouteCatalogEdit as never,
      }),
    )
    const { host, rerender } = mountTracks(controller)
    const bakeButton = host.querySelector<HTMLButtonElement>('[data-animation-route-bake]')!
    expect(bakeButton.disabled).toBe(false)

    const plan = controller.routeBakePlan('route-bake')
    expect(plan.ok).toBe(true)
    expect(validateEditBatch({ dslVersion: 1, baseRevision: 0, commands: [...plan.commands] }))
      .toEqual([])
    expect(plan.commands.map((command) => command.type)).toEqual([
      'create-camera-rig',
      'bake-camera-rig',
    ])

    click(bakeButton)
    expect(onRouteCatalogEdit).toHaveBeenCalledTimes(1)
    expect(session.document.cameraRigs).toHaveLength(1)
    expect(session.document.cameraRigs?.[0]).toMatchObject({
      profile: 'rail',
      cameraId: 'camera-hero',
      clipId: 'clip-rail',
      position: { kind: 'path', routeId: 'route-bake' },
      aim: { kind: 'path-tangent', routeId: 'route-bake' },
    })
    const heroTrack = session.document.clips[0].cameraTracks?.find(
      (track) => track.cameraId === 'camera-hero',
    )
    expect((heroTrack?.keys.length ?? 0)).toBeGreaterThan(1)
    rerender()
    expect(host.querySelector('[data-animation-route-status]')?.textContent)
      .toContain('Cmd/Ctrl+Z to undo')

    // One undo restores the original document byte-for-byte.
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(JSON.stringify(document))
    act(() => {
      createRoot(host).unmount()
    })
  })

  it('reuses an existing rail rig and falls back to the one-undo clip edit bridge', () => {
    const route = straightRoute('route-existing', 12)
    const rig = {
      version: 1 as const,
      id: 'rig-rail-existing',
      name: 'Existing rail',
      cameraId: 'camera-hero',
      clipId: 'clip-rail',
      profile: 'rail' as const,
      startFrame: 0,
      endFrame: 120,
      position: { kind: 'path' as const, routeId: 'route-existing' },
      aim: { kind: 'path-tangent' as const, routeId: 'route-existing' },
      lens: { kind: 'saved' as const },
      shift: { kind: 'saved' as const },
    }
    const { document, clip } = routeDocument([route], { cameraRigs: [rig] })
    const catalogEdit = vi.fn()
    const controller = new AnimationTimelineController(
      controllerProps(document, clip, {
        selectedCameraId: 'camera-hero',
        onRouteCatalogEdit: catalogEdit as never,
      }),
    )
    const plan = controller.routeBakePlan('route-existing')
    expect(plan.usesExistingRig).toBe(true)
    expect(plan.commands.map((command) => command.type)).toEqual(['bake-camera-rig'])

    // Without the catalog seam, the existing applyClipEdit bridge bakes in one undo.
    const session = new EditorSession(document)
    const applyClipEdit = vi.fn((edit) => {
      session.apply(edit)
    })
    const fallback = new AnimationTimelineController(
      controllerProps(document, clip, {
        selectedCameraId: 'camera-hero',
        applyClipEdit,
      }),
    )
    expect(fallback.bakeRouteToKeys('route-existing')).toBe(true)
    expect(applyClipEdit).toHaveBeenCalledTimes(1)
    expect(
      session.document.clips[0].cameraTracks?.find(
        (track) => track.cameraId === 'camera-hero',
      )?.keys.length,
    ).toBeGreaterThan(1)
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(JSON.stringify(document))
  })

  it('disables the bake trigger with a reason when no saved camera exists', () => {
    const route = straightRoute('route-no-camera', 12)
    const { document, clip } = routeDocument([route])
    const noCamera = createProject({
      parts: document.parts,
      clips: [clip],
      bezierRoutes: [route],
    })
    const controller = new AnimationTimelineController(
      controllerProps(noCamera, clip),
    )
    expect(controller.routeBakeReason('route-no-camera'))
      .toBe('Select a saved camera before baking a route to keys')
    expect(controller.bakeRouteToKeys('route-no-camera')).toBe(false)
    expect(controller.routeStatus)
      .toBe('Select a saved camera before baking a route to keys')
  })

  it('prunes session-local route disclosure/selection when a route is deleted', () => {
    const route = straightRoute('route-prune', 12)
    const { document, clip } = routeDocument([route])
    const props = controllerProps(document, clip)
    const controller = new AnimationTimelineController(props)
    controller.toggleRouteCollapsed('route-prune')
    controller.selectRouteStation('route-prune', 4)
    expect(controller.selectedRouteId).toBe('route-prune')

    const nextProps = controllerProps(routeDocument([]).document, clip)
    controller.syncProps(nextProps)
    expect(controller.collapsedRouteIds.size).toBe(0)
    expect(controller.selectedRouteId).toBeNull()
    expect(controller.selectedRouteStationIndex).toBeNull()
    expect(controller.routeRows).toEqual([])
  })
})
