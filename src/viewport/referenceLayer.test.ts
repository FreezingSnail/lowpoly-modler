import { afterEach, describe, expect, it, vi } from 'vitest'
import { Vector3 } from 'three'
import { ViewportCamera } from './cameraControls'
import { alignReference, fitReference, loadReference, planePoint, referencePlane } from './referenceLayer'

describe('orthographic reference calibration', () => {
  it('keeps two landmarks registered through pan, zoom and resize', () => {
    const rig = new ViewportCamera()
    rig.setViewportSize(640,480)
    rig.setNamedView('front')
    const plane = referencePlane(rig.camera,640,480)!
    const old = fitReference(plane, 500, 800)
    const a = { x: old.x + 250 * old.scale, y: old.y + 100 * old.scale }
    const b = { x: a.x, y: a.y + 600 * old.scale }
    const placed = alignReference(old, a, b, {x: .2,y:-1}, {x:.35,y:1})
    const check = (width: number,height: number) => {
      const p = referencePlane(rig.camera,width,height)!
      for (const [y,xWorld,yWorld] of [[100,.2,1],[700,.35,-1]]) {
        const ndc = new Vector3(xWorld,yWorld,0).project(rig.camera)
        const x = p.x + p.pixels * (placed.x + placed.scale * (250*Math.cos(placed.angle)-y*Math.sin(placed.angle)))
        const yCss = p.y + p.pixels * (placed.y + placed.scale * (250*Math.sin(placed.angle)+y*Math.cos(placed.angle)))
        expect(Math.abs(x-(ndc.x+1)*width/2)).toBeLessThan(1)
        expect(Math.abs(yCss-(1-ndc.y)*height/2)).toBeLessThan(1)
        expect(planePoint(p,{x,y:yCss}).x).toBeCloseTo(xWorld)
      }
    }
    check(640,480)
    rig.pan(40,-55)
    check(640,480)
    rig.zoom(-120)
    check(640,480)
    rig.setViewportSize(720,340)
    check(720,340)
    expect(() => alignReference(old,a,a,b,a)).toThrow(/distinct/)
    expect(() => alignReference(old,a,b,b,b)).toThrow(/distinct/)
  })
  it('chooses distinct axial views and hides in other views', () => {
    const rig = new ViewportCamera()
    const view = () => referencePlane(rig.camera,640,480)?.view
    expect(view()).toBeUndefined()
    rig.setNamedView('side')
    expect(view()).toBe('side')
    rig.setNamedView('top')
    expect(view()).toBeUndefined()
    rig.setNamedView('front')
    expect(view()).toBe('front')
    const state = rig.getCameraState()
    rig.setCameraState({ ...state, position: {...state.target,z:state.target.z-4} })
    expect(view()).toBe('rear')
  })
})

describe('local image validation', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('rejects unexpected types before creating a URL and releases failed decodes',async () => {
    const createObjectURL = vi.fn(()=>'blob:test')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL',{createObjectURL,revokeObjectURL})
    vi.stubGlobal('Image',class {
      naturalWidth = 9000
      naturalHeight = 300
      async decode() {}
    })
    await expect(loadReference({size:12,type:'image/svg+xml'} as File)).rejects.toThrow(/PNG/)
    expect(createObjectURL).not.toHaveBeenCalled()
    await expect(loadReference({size:12,type:'image/jpeg'} as File)).rejects.toThrow(/8192/)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test')
  })
})
