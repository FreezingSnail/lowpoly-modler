import { describe, expect, it } from 'vitest'
import {
  bevelEdgeControlState,
  canHoverShapeFace,
  CoalescedFrameScheduler,
  cutFaceControlState,
  edgeLengthControlState,
  faceShadingControlState,
  formatBevelWidthValue,
  formatCutFacePercent,
  formatEdgeLengthValue,
  HoverPointerQueue,
  insetFaceControlState,
  parseBevelWidthValue,
  parseCutFacePercent,
  parseEdgeLengthValue,
  pivotDisplayCacheKey,
  selectedCornersMovable,
  SHAPE_FACE_ACTIONS,
  shapeOverlayVisibility,
  type FrameClock,
} from './shapeSelection'

describe('shape overlay visibility', () => {
  it('starts Faces with direct surface targets and the whole-face pull', () => {
    expect(shapeOverlayVisibility(false)).toEqual({
      faceMarkers: false,
      cornerTargets: false,
      cornerHandles: false,
      faceHover: true,
      facePull: true,
    })
  })

  it('reveals the existing point controls in Edit Points', () => {
    expect(shapeOverlayVisibility(true)).toEqual({
      faceMarkers: false,
      cornerTargets: true,
      cornerHandles: true,
      faceHover: false,
      facePull: false,
    })
  })
})

describe('face sizing actions', () => {
  it('names the visible sizing steps and keeps their existing factors', () => {
    expect(SHAPE_FACE_ACTIONS).toEqual([
      { id: 'shrink', label: 'Shrink Face', factor: 0.85 },
      { id: 'grow', label: 'Grow Face', factor: 1.18 },
    ])
  })
})

describe('Inset Face control', () => {
  it('shows beside the sizing actions for exactly one selected face', () => {
    expect(
      insetFaceControlState({
        selectedFaceCount: 1,
        pointEditing: false,
        partLocked: false,
      }),
    ).toEqual({
      visible: true,
      disabled: false,
      hint: 'Inset a 25% border and keep the center selected for Pull Face',
    })
  })

  it('hides with no face, multiple faces, or Edit Points', () => {
    const base = { pointEditing: false, partLocked: false }
    expect(
      insetFaceControlState({ ...base, selectedFaceCount: 0 }).visible,
    ).toBe(false)
    expect(
      insetFaceControlState({ ...base, selectedFaceCount: 2 }).visible,
    ).toBe(false)
    expect(
      insetFaceControlState({
        selectedFaceCount: 1,
        pointEditing: true,
        partLocked: false,
      }).visible,
    ).toBe(false)
  })

  it('disables with a locked-part reason', () => {
    const control = insetFaceControlState({
      selectedFaceCount: 1,
      pointEditing: false,
      partLocked: true,
    })
    expect(control.visible).toBe(true)
    expect(control.disabled).toBe(true)
    expect(control.hint).toBe('Locked part · unlock it to inset')
  })
})

describe('Edge Length control', () => {
  const base = {
    pointEditing: true,
    partLocked: false,
    edgeFormed: true,
    currentLength: 2,
    requestedLength: 1,
  }

  it('enables Apply for a formed edge with a new positive length', () => {
    const control = edgeLengthControlState(base)
    expect(control.visible).toBe(true)
    expect(control.canApply).toBe(true)
    expect(control.disabled).toBe(false)
    expect(control.fieldDisabled).toBe(false)
    expect(control.currentLength).toBe(2)
    expect(control.draftLength).toBe('2')
    expect(control.hint).toContain('midpoint')
  })

  it('hides outside Edit Points', () => {
    const control = edgeLengthControlState({ ...base, pointEditing: false })
    expect(control.visible).toBe(false)
    expect(control.canApply).toBe(false)
    expect(control.disabled).toBe(true)
  })

  it('disables Apply and the field on locked geometry', () => {
    const control = edgeLengthControlState({ ...base, partLocked: true })
    expect(control.visible).toBe(true)
    expect(control.disabled).toBe(true)
    expect(control.canApply).toBe(false)
    expect(control.fieldDisabled).toBe(true)
    expect(control.hint).toBe('Locked part · unlock it to resize an edge')
  })

  it('disables Apply while a gesture is active', () => {
    const control = edgeLengthControlState({ ...base, isEditing: true })
    expect(control.disabled).toBe(true)
    expect(control.fieldDisabled).toBe(true)
    expect(control.hint).toContain('Finish the current edit')
  })

  it('asks for two points on one edge when the selection forms none', () => {
    const control = edgeLengthControlState({
      ...base,
      edgeFormed: false,
      currentLength: null,
      requestedLength: null,
    })
    expect(control.disabled).toBe(true)
    expect(control.fieldDisabled).toBe(true)
    expect(control.currentLength).toBeNull()
    expect(control.draftLength).toBeNull()
    expect(control.hint).toBe('Select two points on one edge')
  })

  it('requires a positive draft and a changed value', () => {
    const invalid = edgeLengthControlState({ ...base, requestedLength: null })
    expect(invalid.disabled).toBe(true)
    expect(invalid.fieldDisabled).toBe(false)
    expect(invalid.hint).toBe('Enter a positive edge length')

    const unchanged = edgeLengthControlState({
      ...base,
      requestedLength: 2,
    })
    expect(unchanged.disabled).toBe(true)
    expect(unchanged.hint).toBe('Edge length unchanged')
  })

  it('parses and formats dock drafts', () => {
    expect(parseEdgeLengthValue('1')).toBe(1)
    expect(parseEdgeLengthValue(' 2.5 ')).toBe(2.5)
    expect(parseEdgeLengthValue('')).toBeNull()
    expect(parseEdgeLengthValue('0')).toBeNull()
    expect(parseEdgeLengthValue('-1')).toBeNull()
    expect(parseEdgeLengthValue('abc')).toBeNull()
    expect(parseEdgeLengthValue('Infinity')).toBeNull()
    expect(formatEdgeLengthValue(2)).toBe('2')
    expect(formatEdgeLengthValue(0.5)).toBe('0.5')
  })
})

describe('face shading control', () => {
  const base = {
    pointEditing: false,
    partLocked: false,
    hasPart: true,
    hasFaceSelection: true,
    hasFaces: true,
  }

  it('enables face-scope shading in Faces mode', () => {
    const control = faceShadingControlState(base)
    expect(control.visible).toBe(true)
    expect(control.disabled).toBe(false)
    expect(control.wholePartScope).toBe(false)
  })

  it('labels whole-part scope when no faces are selected', () => {
    const control = faceShadingControlState({
      ...base,
      hasFaceSelection: false,
    })
    expect(control.wholePartScope).toBe(true)
    expect(control.disabled).toBe(false)
    expect(control.hint).toContain('whole part')
  })

  it('hides in Edit Points and disables when locked, editing, or scopeless', () => {
    expect(
      faceShadingControlState({ ...base, pointEditing: true }).visible,
    ).toBe(false)
    expect(faceShadingControlState({ ...base, partLocked: true })).toMatchObject({
      visible: true,
      disabled: true,
    })
    expect(
      faceShadingControlState({ ...base, partLocked: true }).hint,
    ).toContain('Locked part')
    expect(faceShadingControlState({ ...base, isEditing: true }).disabled).toBe(true)
    expect(faceShadingControlState({ ...base, hasPart: false })).toMatchObject({
      disabled: true,
      wholePartScope: false,
    })
    expect(faceShadingControlState({ ...base, hasFaces: false }).disabled).toBe(true)
  })
})

describe('Cut Face control', () => {
  const base = {
    selectedFaceCount: 1,
    pointEditing: false,
    partLocked: false,
  }

  it('shows for exactly one selected face in Faces mode', () => {
    const control = cutFaceControlState(base)
    expect(control.visible).toBe(true)
    expect(control.disabled).toBe(false)
    expect(control.hint).toContain('opposite edges')
  })

  it('hides with no face, multiple faces, or Edit Points', () => {
    expect(cutFaceControlState({ ...base, selectedFaceCount: 0 }).visible).toBe(false)
    expect(cutFaceControlState({ ...base, selectedFaceCount: 2 }).visible).toBe(false)
    expect(cutFaceControlState({ ...base, pointEditing: true }).visible).toBe(false)
  })

  it('disables with a locked-part or gesture reason', () => {
    const locked = cutFaceControlState({ ...base, partLocked: true })
    expect(locked.visible).toBe(true)
    expect(locked.disabled).toBe(true)
    expect(locked.hint).toBe('Locked part · unlock it to cut a face')

    const editing = cutFaceControlState({ ...base, isEditing: true })
    expect(editing.disabled).toBe(true)
    expect(editing.hint).toContain('Finish the current edit')
  })

  it('parses and formats percent drafts in the 5%-95% control range', () => {
    expect(parseCutFacePercent('50')).toBe(0.5)
    expect(parseCutFacePercent(' 5 ')).toBe(0.05)
    expect(parseCutFacePercent('95')).toBe(0.95)
    expect(parseCutFacePercent('4.9')).toBeNull()
    expect(parseCutFacePercent('95.1')).toBeNull()
    expect(parseCutFacePercent('')).toBeNull()
    expect(parseCutFacePercent('abc')).toBeNull()
    expect(formatCutFacePercent(0.5)).toBe('50')
    expect(formatCutFacePercent(0.05)).toBe('5')
  })
})

describe('Bevel Edge control', () => {
  const base = {
    pointEditing: true,
    partLocked: false,
    edgeFormed: true,
  }

  it('shows in Edit Points for a formed edge', () => {
    const control = bevelEdgeControlState(base)
    expect(control.visible).toBe(true)
    expect(control.disabled).toBe(false)
    expect(control.hint).toContain('paintable strip')
  })

  it('hides in Faces mode', () => {
    expect(bevelEdgeControlState({ ...base, pointEditing: false }).visible).toBe(false)
  })

  it('disables with locked, gesture, and non-edge reasons', () => {
    const locked = bevelEdgeControlState({ ...base, partLocked: true })
    expect(locked.visible).toBe(true)
    expect(locked.disabled).toBe(true)
    expect(locked.hint).toBe('Locked part · unlock it to bevel an edge')

    const editing = bevelEdgeControlState({ ...base, isEditing: true })
    expect(editing.disabled).toBe(true)
    expect(editing.hint).toContain('Finish the current edit')

    const noEdge = bevelEdgeControlState({ ...base, edgeFormed: false })
    expect(noEdge.disabled).toBe(true)
    expect(noEdge.hint).toBe('Select two points on one convex edge')
  })

  it('parses and formats width drafts', () => {
    expect(parseBevelWidthValue('0.25')).toBe(0.25)
    expect(parseBevelWidthValue(' 2 ')).toBe(2)
    expect(parseBevelWidthValue('0')).toBeNull()
    expect(parseBevelWidthValue('-1')).toBeNull()
    expect(parseBevelWidthValue('')).toBeNull()
    expect(parseBevelWidthValue('abc')).toBeNull()
    expect(formatBevelWidthValue(0.25)).toBe('0.25')
    expect(formatBevelWidthValue(0.123456789)).toBe('0.123457')
  })
})

describe('shape hover gating', () => {
  it('tracks hover only in Faces while no drag is active', () => {
    expect(
      canHoverShapeFace({
        shapeMode: true,
        pointEditing: false,
        dragging: false,
      }),
    ).toBe(true)
    expect(
      canHoverShapeFace({
        shapeMode: true,
        pointEditing: true,
        dragging: false,
      }),
    ).toBe(false)
    expect(
      canHoverShapeFace({
        shapeMode: true,
        pointEditing: false,
        dragging: true,
      }),
    ).toBe(false)
    expect(
      canHoverShapeFace({
        shapeMode: false,
        pointEditing: false,
        dragging: false,
      }),
    ).toBe(false)
  })
})

describe('selected corner movability', () => {
  it('keeps handles while every selected corner is visible', () => {
    expect(selectedCornersMovable([], new Set())).toBe(true)
    expect(selectedCornersMovable(['a', 'b'], new Set(['c']))).toBe(true)
  })

  it('disables handles when any selected corner is occluded', () => {
    expect(selectedCornersMovable(['a', 'b'], new Set(['b']))).toBe(false)
  })
})

class FakeFrameClock implements FrameClock {
  private next = 1
  private handles = new Map<number, () => void>()
  requested = 0
  cancelled: number[] = []

  request(callback: () => void): number {
    const handle = this.next++
    this.requested += 1
    this.handles.set(handle, callback)
    return handle
  }

  cancel(handle: number): void {
    this.cancelled.push(handle)
    this.handles.delete(handle)
  }

  get pendingCount(): number {
    return this.handles.size
  }

  runNext(): boolean {
    const entry = this.handles.entries().next().value
    if (entry === undefined) return false
    this.handles.delete(entry[0])
    entry[1]()
    return true
  }
}

describe('coalesced viewport frames', () => {
  it('schedules one frame for many invalidations and stops at rest', () => {
    const clock = new FakeFrameClock()
    const frames: string[][] = []
    const scheduler = new CoalescedFrameScheduler<string>(
      clock,
      (flags) => {
        frames.push([...flags].sort())
      },
    )
    scheduler.invalidate('render')
    scheduler.invalidate('overlay')
    scheduler.invalidate('render')
    expect(clock.requested).toBe(1)
    expect(clock.pendingCount).toBe(1)
    expect(scheduler.hasScheduledFrame).toBe(true)
    expect(scheduler.pendingFlags.size).toBe(2)

    expect(clock.runNext()).toBe(true)
    expect(frames).toEqual([['overlay', 'render']])
    expect(clock.pendingCount).toBe(0)
    expect(scheduler.hasScheduledFrame).toBe(false)
    // One settled frame with no new invalidations schedules nothing further.
    expect(clock.runNext()).toBe(false)
    expect(clock.requested).toBe(1)
  })

  it('requeues invalidations arriving during a frame and flushes them next', () => {
    const clock = new FakeFrameClock()
    const frames: string[][] = []
    let scheduler: CoalescedFrameScheduler<string>
    scheduler = new CoalescedFrameScheduler<string>(clock, (flags) => {
      frames.push([...flags].sort())
      if (frames.length === 1) {
        scheduler.invalidate('pivot')
      }
    })
    scheduler.invalidate('render')
    clock.runNext()
    expect(frames).toEqual([['render']])
    expect(scheduler.pendingFlags.has('pivot')).toBe(true)
    expect(clock.pendingCount).toBe(1)
    clock.runNext()
    expect(frames).toEqual([['render'], ['pivot']])
    expect(clock.pendingCount).toBe(0)
  })

  it('cancels scheduled frames and suppresses callbacks after dispose', () => {
    const clock = new FakeFrameClock()
    let flushed = 0
    const scheduler = new CoalescedFrameScheduler<string>(
      clock,
      () => {
        flushed += 1
      },
    )
    scheduler.invalidate('render')
    const handle = scheduler.hasScheduledFrame
    expect(handle).toBe(true)
    scheduler.dispose()
    expect(scheduler.isDisposed).toBe(true)
    expect(clock.cancelled).toHaveLength(1)
    expect(clock.pendingCount).toBe(0)
    expect(scheduler.invalidate('render')).toBe(false)
    expect(clock.pendingCount).toBe(0)
    expect(clock.runNext()).toBe(false)
    expect(flushed).toBe(0)
  })
})

describe('hover pointer coalescing', () => {
  it('keeps only the latest pointer and drops stale work on clear', () => {
    const queue = new HoverPointerQueue()
    expect(queue.queue({ clientX: 1, clientY: 2 })).toBe(false)
    expect(queue.queue({ clientX: 3, clientY: 4 })).toBe(true)
    expect(queue.hasPending).toBe(true)
    expect(queue.take()).toEqual({ clientX: 3, clientY: 4 })
    expect(queue.hasPending).toBe(false)

    const generation = queue.currentGeneration
    queue.queue({ clientX: 5, clientY: 6 })
    queue.clear()
    expect(queue.hasPending).toBe(false)
    expect(queue.take()).toBeNull()
    expect(queue.isCurrent(generation)).toBe(false)
  })

  it('leaves synchronous pointer samples lossless in order while hover drops stale', () => {
    const clock = new FakeFrameClock()
    const hoverQueue = new HoverPointerQueue()
    const processedHovers: Array<{ clientX: number; clientY: number }> = []
    const paintSamples: number[] = []
    const scheduler = new CoalescedFrameScheduler<'hover'>(
      clock,
      () => {
        const pending = hoverQueue.take()
        if (pending !== null) processedHovers.push(pending)
      },
    )
    hoverQueue.queue({ clientX: 10, clientY: 10 })
    hoverQueue.queue({ clientX: 20, clientY: 20 })
    scheduler.invalidate('hover')
    for (const sample of [0, 1, 2, 3, 4]) {
      // Press/move/release paint samples remain synchronous, never queued.
      paintSamples.push(sample)
    }
    expect(paintSamples).toEqual([0, 1, 2, 3, 4])
    expect(processedHovers).toEqual([])
    clock.runNext()
    expect(processedHovers).toEqual([{ clientX: 20, clientY: 20 }])
  })
})

describe('pivot display cache key', () => {
  const base = {
    nodeId: 'part-a',
    viewportWidth: 800,
    viewportHeight: 600,
    proxyWorldPosition: { x: 1, y: 2, z: 3 },
    cameraViewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    cameraProjectionMatrix: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1],
  }

  it('reuses identical inputs and invalidates on attachment, camera, projection, position or size', () => {
    const key = pivotDisplayCacheKey(base)
    expect(pivotDisplayCacheKey({ ...base })).toBe(key)
    expect(pivotDisplayCacheKey({ ...base, nodeId: 'part-b' })).not.toBe(key)
    expect(pivotDisplayCacheKey({ ...base, viewportWidth: 640 })).not.toBe(
      key,
    )
    expect(pivotDisplayCacheKey({ ...base, viewportHeight: 480 })).not.toBe(
      key,
    )
    expect(
      pivotDisplayCacheKey({
        ...base,
        proxyWorldPosition: { x: 4, y: 2, z: 3 },
      }),
    ).not.toBe(key)
    expect(
      pivotDisplayCacheKey({
        ...base,
        cameraViewMatrix: base.cameraViewMatrix.map((value, index) =>
          index === 12 ? value + 4 : value,
        ),
      }),
    ).not.toBe(key)
    expect(
      pivotDisplayCacheKey({
        ...base,
        cameraProjectionMatrix: [...base.cameraProjectionMatrix].fill(3, 0, 1),
      }),
    ).not.toBe(key)
  })
})
