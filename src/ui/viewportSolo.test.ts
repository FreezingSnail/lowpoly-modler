import { readFileSync } from 'node:fs'
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import type { ProjectDocument } from '../editor/document'
import { combinePartBounds } from '../viewport/frameSelection'
import {
  composeCaptureHiddenPartIds,
  composeViewportHiddenPartIds,
  evaluateSoloCandidate,
  reconcileSoloTarget,
  resolveStripFrameAction,
  soloAllowlistPartIds,
  soloDisplayName,
  soloTargetForNode,
  soloVisiblePartIds,
  workspaceAllowsSolo,
  type SoloTarget,
} from './viewportSolo'

function part(id: string, parentGroupId: string | null = null) {
  return {
    id,
    name: id,
    parentGroupId,
    pivot: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    mesh: { vertices: [0, 0, 0], faces: [] },
  }
}
function group(id: string, parentGroupId: string | null = null) {
  return {
    id,
    name: id,
    parentGroupId,
    pivot: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  }
}

/** Scene: character{ armL{ handL{ palm, finger } , cuff }, armR }, unrelatedHidden */
function fixture(): ProjectDocument {
  return {
    parts: [
      part('palm', 'handL'),
      part('finger', 'handL'),
      part('cuff', 'armL'),
      part('armR-part', 'armR'),
      part('unrelated-hidden'),
      part('loose'),
    ],
    groups: [
      group('character'),
      group('armL', 'character'),
      group('handL', 'armL'),
      group('armR', 'character'),
      group('emptyGroup'),
    ],
  } as unknown as ProjectDocument
}

const EXPLICIT = new Set(['finger', 'unrelated-hidden'])
const soloHand: SoloTarget = { kind: 'group', groupId: 'handL' }

describe('X2 solo layer', () => {
  it('nested group solo: descendants visible, siblings/ancestors-subtrees masked', () => {
    const doc = fixture()
    expect([...soloAllowlistPartIds(doc, soloHand)].sort()).toEqual([
      'finger',
      'palm',
    ])
    // finger stays explicitly hidden inside the solo subtree; cuff (sibling
    // subtree) and armR-part (other branch) are masked by solo only.
    expect(
      soloVisiblePartIds({ document: doc, explicitHiddenPartIds: EXPLICIT, soloTarget: soloHand }),
    ).toEqual(['palm'])
  })

  it('part solo shows only itself (subject to explicit hide)', () => {
    const doc = fixture()
    expect(
      soloVisiblePartIds({
        document: doc,
        explicitHiddenPartIds: EXPLICIT,
        soloTarget: { kind: 'part', partId: 'cuff' },
      }),
    ).toEqual(['cuff'])
    expect(
      soloVisiblePartIds({
        document: doc,
        explicitHiddenPartIds: EXPLICIT,
        soloTarget: { kind: 'part', partId: 'finger' },
      }),
    ).toEqual([])
  })

  it('exit restores the exact prior visible set; unrelated hidden stays hidden', () => {
    const doc = fixture()
    const before = soloVisiblePartIds({
      document: doc,
      explicitHiddenPartIds: EXPLICIT,
      soloTarget: null,
    })
    expect(before).toEqual(['palm', 'cuff', 'armR-part', 'loose'])
    const hiddenSolo = composeViewportHiddenPartIds({
      document: doc,
      explicitHiddenPartIds: EXPLICIT,
      soloTarget: soloHand,
    })
    expect(hiddenSolo.has('cuff')).toBe(true)
    const after = soloVisiblePartIds({
      document: doc,
      explicitHiddenPartIds: EXPLICIT,
      soloTarget: null,
    })
    expect(after).toEqual(before)
    // Solo/exit mutate neither the explicit set nor the document.
    expect([...EXPLICIT].sort()).toEqual(['finger', 'unrelated-hidden'])
    expect(doc.parts.map((p) => p.id)).toEqual([
      'palm', 'finger', 'cuff', 'armR-part', 'unrelated-hidden', 'loose',
    ])
  })

  it('rig isolation composes as intersection: rig-hidden wins inside solo, solo hides rig-visible outside', () => {
    const doc = fixture()
    const rig = new Set(['palm', 'armR-part'])
    expect(
      soloVisiblePartIds({
        document: doc,
        explicitHiddenPartIds: EXPLICIT,
        rigMeshHiddenPartIds: rig,
        soloTarget: soloHand,
      }),
    ).toEqual([]) // palm rig-hidden; finger explicit-hidden
    expect(
      soloVisiblePartIds({
        document: doc,
        explicitHiddenPartIds: EXPLICIT,
        rigMeshHiddenPartIds: rig,
        soloTarget: { kind: 'part', partId: 'cuff' },
      }),
    ).toEqual(['cuff'])
  })

  it('deleted or emptied solo targets auto-clear; unknown nodes cannot solo', () => {
    const doc = fixture()
    expect(reconcileSoloTarget(doc, soloHand)).toEqual(soloHand)
    expect(reconcileSoloTarget(doc, { kind: 'part', partId: 'gone' })).toBeNull()
    expect(reconcileSoloTarget(doc, { kind: 'group', groupId: 'gone' })).toBeNull()
    expect(reconcileSoloTarget(doc, { kind: 'group', groupId: 'emptyGroup' })).toBeNull()
    expect(reconcileSoloTarget(doc, null)).toBeNull()
    // After deletion from the document, solo no longer masks anything.
    const shrunk = {
      ...doc,
      parts: doc.parts.filter((p) => p.id !== 'palm' && p.id !== 'finger'),
    } as ProjectDocument
    expect(reconcileSoloTarget(shrunk, soloHand)).toBeNull()
    expect(soloTargetForNode(doc, 'palm')).toEqual({ kind: 'part', partId: 'palm' })
    expect(soloTargetForNode(doc, 'handL')).toEqual({ kind: 'group', groupId: 'handL' })
    expect(soloTargetForNode(doc, 'nope')).toBeNull()
    expect(soloTargetForNode(doc, null)).toBeNull()
  })

  it('captures ignore solo (Clean View / Output Monitor visibility set unchanged)', () => {
    expect([...composeCaptureHiddenPartIds(EXPLICIT, soloHand)].sort()).toEqual([
      'finger',
      'unrelated-hidden',
    ])
    expect(composeCaptureHiddenPartIds(EXPLICIT, soloHand)).toBe(EXPLICIT)
  })

  it('no-op solo keeps the explicit set referentially stable', () => {
    const doc = fixture()
    expect(
      composeViewportHiddenPartIds({ document: doc, explicitHiddenPartIds: EXPLICIT }),
    ).toBe(EXPLICIT)
  })
})

describe('F1/F5 solo guards', () => {
  const visible = new Set(['palm', 'cuff', 'armR-part', 'loose'])
  it('workspaceAllowsSolo blocks only Render', () => {
    expect(workspaceAllowsSolo('render')).toBe(false)
    for (const ws of ['model', 'animate', 'paint', 'shape', 'build']) {
      expect(workspaceAllowsSolo(ws)).toBe(true)
    }
  })

  it('evaluateSoloCandidate: render / no-target / empty / hidden / ok', () => {
    const doc = fixture()
    const base = { document: doc, workspace: 'model', visiblePartIds: visible }
    expect(evaluateSoloCandidate({ ...base, nodeId: 'handL', workspace: 'render' }))
      .toEqual({ ok: false, reason: 'render' })
    expect(evaluateSoloCandidate({ ...base, nodeId: null }))
      .toEqual({ ok: false, reason: 'no-target' })
    expect(evaluateSoloCandidate({ ...base, nodeId: 'gone' }))
      .toEqual({ ok: false, reason: 'no-target' })
    expect(evaluateSoloCandidate({ ...base, nodeId: 'emptyGroup' }))
      .toEqual({ ok: false, reason: 'empty' })
    // Fully-hidden target (finger is the only part of its solo) is refused.
    expect(evaluateSoloCandidate({ ...base, nodeId: 'finger' }))
      .toEqual({ ok: false, reason: 'hidden' })
    const ok = evaluateSoloCandidate({ ...base, nodeId: 'handL' })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.target).toEqual({ kind: 'group', groupId: 'handL' })
      expect([...ok.allowlist].sort()).toEqual(['finger', 'palm'])
    }
  })

  it('soloDisplayName uses the node display name, falling back to id', () => {
    const doc = fixture() as unknown as { groups: { id: string; name: string }[] }
    doc.groups.find((g) => g.id === 'handL')!.name = 'Left hand'
    expect(soloDisplayName(doc as unknown as ProjectDocument, { kind: 'group', groupId: 'handL' }))
      .toBe('Left hand')
    expect(soloDisplayName(fixture(), { kind: 'part', partId: 'palm' })).toBe('palm')
    expect(soloDisplayName(fixture(), { kind: 'part', partId: 'gone' })).toBe('gone')
  })
})

describe('X2 frame fallback + lost-hand demo', () => {
  it('resolves selection, falls back to scene without one, null when empty', () => {
    expect(resolveStripFrameAction({ hasSelectionBounds: true, hasSceneGeometry: true })).toBe('selection')
    expect(resolveStripFrameAction({ hasSelectionBounds: false, hasSceneGeometry: true })).toBe('scene')
    expect(resolveStripFrameAction({ hasSelectionBounds: false, hasSceneGeometry: false })).toBeNull()
    expect(resolveStripFrameAction({ hasSelectionBounds: true, hasSceneGeometry: false })).toBe('selection')
  })

  it('demo: offscreen hand is centered by the frame-selection bounds path', () => {
    // Hand parts live far off-origin (camera starts at origin looking at 0,0,0).
    const bounds = new Map<string, THREE.Box3>([
      ['palm', new THREE.Box3(new THREE.Vector3(40, 10, -20), new THREE.Vector3(44, 14, -16))],
      ['finger', new THREE.Box3(new THREE.Vector3(44, 14, -16), new THREE.Vector3(46, 16, -14))],
    ])
    const box = combinePartBounds(['palm', 'finger'], (id) => bounds.get(id) ?? null)
    expect(box).not.toBeNull()
    const center = box!.getCenter(new THREE.Vector3())
    // Camera frame target = bounds center: the hand, not the origin.
    expect(center).toEqual(new THREE.Vector3(43, 13, -17))
    // Deleted/hidden selection parts produce no bounds -> caller falls back.
    expect(combinePartBounds(['gone'], () => null)).toBeNull()
    expect(resolveStripFrameAction({ hasSelectionBounds: false, hasSceneGeometry: true })).toBe('scene')
  })

  it('F2: hidden/empty group selection falls back to scene bounds, never frame(null)', () => {
    // Hidden group: every member bounds missing -> selection bounds null,
    // so the resolver picks the scene, whose center is not the origin.
    const sceneBox = new THREE.Box3(
      new THREE.Vector3(-5, -5, -5),
      new THREE.Vector3(5, 15, 5),
    )
    const selectionBox = combinePartBounds(['palm', 'finger'], () => null)
    expect(selectionBox).toBeNull()
    expect(resolveStripFrameAction({
      hasSelectionBounds: selectionBox !== null,
      hasSceneGeometry: true,
    })).toBe('scene')
    expect(sceneBox.getCenter(new THREE.Vector3())).toEqual(new THREE.Vector3(0, 5, 0))
    // Viewport-level single fix (covers F key + strip button): fallback is
    // no longer group-gated, and frame() is unreachable with a null box.
    const viewport = readFileSync(
      new URL('../viewport/Viewport.tsx', import.meta.url),
      'utf8',
    )
    const focus = viewport.slice(
      viewport.indexOf('const focusSelectionNow'),
      viewport.indexOf('const getSelectionBoundsNow'),
    )
    expect(focus).not.toContain('groupId === null &&')
    expect(focus).toContain('box = documentScene.visibleBounds()')
    expect(focus).toContain('if (box === null || box.isEmpty())')
    expect(focus.indexOf('cameraRig.frame(box)')).toBeGreaterThan(
      focus.indexOf('if (box === null || box.isEmpty())'),
    )
    // Empty scene: visibleBounds() is null -> early return, camera untouched.
    expect(combinePartBounds([], () => sceneBox)).toBeNull()
  })

  it('App wiring: solo cleared on project replacement and Render entry/return, never persisted', () => {
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    const reset = app.slice(app.indexOf('const resetProjectScopedState'))
    expect(reset.slice(0, reset.indexOf('setLockedPartIds'))).toContain('setSoloTarget(null)')
    const render = app.slice(app.indexOf('const selectRenderWorkspace'))
    expect(render.slice(0, 1200)).toContain('setSoloTarget(null)')
    const ret = app.slice(app.indexOf('const returnFromRender'))
    expect(ret.slice(0, 600)).toContain('setSoloTarget(null)')
    // F1 central clear: ANY workspace transition touching Render clears solo.
    const central = app.slice(app.indexOf('const applyWorkspaceAction'))
    const centralClear = central.slice(central.indexOf('if (result.changed)'))
    expect(centralClear.slice(0, 800)).toContain("previousWorkspace === 'render'")
    expect(centralClear.slice(0, 800)).toContain("result.state.workspace === 'render'")
    expect(centralClear.slice(0, 800)).toContain('setSoloTarget(null)')
    // F1 defense effect + toggle guard + F3 resolver wiring.
    expect(app).toContain("workspaceState.workspace === 'render'")
    expect(app).toContain('workspaceAllowsSolo(workspaceState.workspace)')
    expect(app).toContain('resolveStripFrameAction')
    expect(app).toContain("getSelectionBounds?.()")
    expect(app).toContain('soloCandidate.ok')
    expect(app).toContain('Selection has no visible geometry — framed scene')
    // Solo state is useState only — no document/session write path.
    expect(app).toContain('composeViewportHiddenPartIds')
    expect(app).not.toMatch(/soloTarget[^)]*session\./)
  })

  it('existing F-key route is untouched (cameraGesture KeyF -> focus)', () => {
    const gesture = readFileSync(new URL('../viewport/cameraGesture.ts', import.meta.url), 'utf8')
    expect(gesture).toContain("input.code === 'KeyF'")
    expect(gesture).toContain("kind: 'focus'")
  })
})
