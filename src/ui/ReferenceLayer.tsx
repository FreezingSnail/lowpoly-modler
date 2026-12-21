import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { Camera } from 'three'
import {
  alignReference, fitReference, loadReference, planePoint, referencePlane,
  type Plane, type Point, type ReferenceView, type Placement,
} from '../viewport/referenceLayer'

type Art = Awaited<ReturnType<typeof loadReference>> & Placement & {
  locked: boolean; visible: boolean; opacity: number
}
export type ReferenceHandle = { sync(camera: Camera, width: number, height: number): void }

interface ReferenceProps {
  changeView(view: ReferenceView): void
  helpersVisible: boolean
  controlsVisible: boolean
}

export const ReferenceLayer = forwardRef<ReferenceHandle, ReferenceProps>(
function ReferenceLayer({ changeView, helpersVisible, controlsVisible }, ref) {
  const [plane, setPlane] = useState<Plane | null>(null)
  const [images, setImages] = useState<Partial<Record<ReferenceView, Art>>>({})
  const [marks, setMarks] = useState<Point[] | null>(null)
  const [error, setError] = useState('')
  const current = useRef<Plane | null>(null)
  const urls = useRef(new Map<ReferenceView, string>())
  const request = useRef(0)
  useLayoutEffect(() => () => {
    request.current++
    urls.current.forEach(url => URL.revokeObjectURL(url))
    urls.current.clear()
  }, [])
  useLayoutEffect(() => {
    if (!helpersVisible || !controlsVisible) {
      request.current++
      setMarks(null)
    }
  }, [helpersVisible, controlsVisible])
  useImperativeHandle(ref, () => ({
    sync(camera, width, height) {
      const p = referencePlane(camera, width, height)
      const old = current.current
      if (old?.view !== p?.view) {
        setMarks(null)
        setError('')
        request.current++
      } else if (old?.pixels === p?.pixels && old?.x === p?.x && old?.y === p?.y &&
                 old?.width === p?.width && old?.height === p?.height) return
      current.current = p
      setPlane(p)
    },
  }), [])
  const art = plane && images[plane.view]
  function update(patch: Partial<Art>) {
    if (plane && art) setImages({ ...images, [plane.view]: { ...art, ...patch } })
  }
  function clear(view: ReferenceView) {
    request.current++
    const previous = urls.current.get(view)
    if (previous) URL.revokeObjectURL(previous)
    urls.current.delete(view)
    setImages(old => ({ ...old, [view]: undefined }))
    setMarks(null)
    setError('')
  }
  async function choose(file: File) {
    const token = ++request.current
    try {
      const next = await loadReference(file)
      const p = current.current
      if (!p || token !== request.current) {
        URL.revokeObjectURL(next.url)
        return
      }
      clear(p.view)
      urls.current.set(p.view, next.url)
      setImages(old => ({ ...old, [p.view]: { ...next, ...fitReference(p, next.width, next.height),
        visible: true, locked: false, opacity: .45 } }))
    } catch (e) {
      if (token === request.current) setError(e instanceof Error ? e.message : 'Cannot read that image.')
    }
  }
  if (!helpersVisible) return null
  return <>
    {plane && art?.visible && <div data-reference-overlay={plane.view} style={{ position: 'absolute', inset: 0, zIndex: 2, overflow: 'hidden',
      pointerEvents: marks ? 'auto' : 'none', cursor: marks ? 'crosshair' : undefined }}
      onClick={event => {
        if (!marks) return
        const rect = event.currentTarget.getBoundingClientRect()
        const point = planePoint(plane, { x: event.clientX - rect.left, y: event.clientY - rect.top })
        if (marks.length < 3) setMarks([...marks, point])
        else {
          try { update(alignReference(art, marks[0], marks[1], marks[2], point)) }
          catch (e) { setError(String(e)) }
          setMarks(null)
        }
      }}>
      <img src={art.url} alt="" draggable={false} width={art.width} height={art.height}
        style={{ position: 'absolute', pointerEvents: 'none', opacity: art.opacity, maxWidth: 'none',
          transformOrigin: '0 0', left: plane.x + plane.pixels * art.x, top: plane.y + plane.pixels * art.y,
          transform: `rotate(${art.angle}rad) scale(${art.scale * plane.pixels})` }} />
      {marks?.map((m,i) => <span key={i} style={{ position: 'absolute', borderRadius: '50%', width: 8, height: 8,
        background: i < 2 ? '#ffd480' : '#6bffcc', border: '1px solid black', pointerEvents: 'none',
        left: plane.x + m.x * plane.pixels - 4, top: plane.y + m.y * plane.pixels - 4 }} />)}
    </div>}
    {controlsVisible && <details data-reference-panel="" style={{ position: 'absolute', left: 9, bottom: 9, zIndex: 6, background: '#192132ee',
      color: '#ffebca', padding: 6, maxWidth: 'min(285px, calc(100% - 60px))', maxHeight: '80%', overflow: 'auto', fontSize: 12 }}
      onToggle={e => { if (!e.currentTarget.open) setMarks(null) }}>
      <summary style={{ cursor: 'pointer' }}>Reference {plane?.view}</summary>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 5 }}>
        {(['front','side','rear'] as const).map(view => <button key={view} type="button"
          aria-pressed={view === plane?.view} onClick={() => changeView(view)}>{view}</button>)}
        {plane && !marks && <>
          <input type="file" aria-label="Local reference image" accept="image/png,image/jpeg,image/webp"
            style={{ width: '100%' }} disabled={art?.locked} onChange={e => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void choose(file)
            }}/>
          {art && <>
            <label>Opacity <input type="range" min={0} max={1} step={.01} value={art.opacity}
              onChange={e => update({ opacity: +e.target.value })}/></label>
            <button type="button" onClick={() => update({ visible: !art.visible })}>{art.visible ? 'Hide' : 'Show'}</button>
            <button type="button" onClick={() => { request.current++; update({ locked: !art.locked }) }}>{art.locked ? 'Unlock' : 'Lock'}</button>
            {!art.locked && <>
              <button type="button" disabled={!art.visible} onClick={() => {setMarks([]); setError('')}}>Align</button>
              <button type="button" onClick={() => update(fitReference(plane,art.width,art.height))}>Reset</button>
              <button type="button" onClick={() => clear(plane.view)}>Clear</button>
              {(['x','y','scale'] as const).map(key => <label key={key}>{key}
                <input type="number" style={{ width: 70 }} step={key === 'scale' ? art.scale * .05 : 1 / plane.pixels}
                  value={art[key]} onChange={e => {
                    const value = e.target.valueAsNumber
                    if (Number.isFinite(value) && (key !== 'scale' || value > 0)) update({ [key]: value })
                  }}/>
              </label>)}
            </>}
          </>}
        </>}
        {marks && <>Click {['image point 1','image point 2','model point 1','model point 2'][marks.length]}
          <button type="button" onClick={() => setMarks(null)}>Cancel</button></>}
        {error && <span role="alert">{error}</span>}
        <small>Session only · excluded from export</small>
      </div>
    </details>}
  </>
})
