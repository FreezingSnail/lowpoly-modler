import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Vector3 } from 'three'
import type { Vec3 } from '../editor/document'
import type { ViewportHandle } from '../viewport/Viewport'

export function BonePins({viewport,points,pin}:{
  viewport: ViewportHandle | null
  points: Vec3[]
  pin: (index:number,point:Vec3)=>void
}) {
  const layer = useRef<HTMLDivElement>(null)
  const line = useRef<SVGPathElement>(null)
  const drag = useRef<{id:number; z:number; index:number} | null>(null)
  const view = viewport?.boneView?.()
  useEffect(()=>{
    if (!view) return
    let frame = 0
    function update(){
      if (!view || !layer.current) return
      const {host,camera} = view
      const width = host.clientWidth
      const height = host.clientHeight
      let path = ''
      let start = true
      points.forEach((p,i)=>{
        const el = layer.current?.children[i] as HTMLElement | undefined
        if (!el) return
        const v = new Vector3(p.x,p.y,p.z).project(camera)
        el.hidden = Math.max(Math.abs(v.x),Math.abs(v.y),Math.abs(v.z)) > 1
        if (el.hidden) { start = true; return }
        const x = (v.x+1)*width/2
        const y = (1-v.y)*height/2
        path += (start ? 'M' : 'L') + x + ' ' + y
        start = false
        el.style.transform = 'translate(-50%, -50%) translate('+x+'px,'+y+'px)'
      })
      if (line.current && line.current.getAttribute('d') !== path) line.current.setAttribute('d',path)
      frame = requestAnimationFrame(update)
    }
    update()
    return ()=>cancelAnimationFrame(frame)
  },[view,points])
  useEffect(()=>{
    const stop = ()=>{drag.current=null}
    window.addEventListener('blur',stop)
    return ()=>window.removeEventListener('blur',stop)
  },[])
  if (!view) return null
  const {host,camera} = view
  return createPortal(<div ref={layer} style={{position:'absolute',inset:0,pointerEvents:'none',overflow:'hidden'}}>
    {points.map((p,i)=><button key={i} type="button" aria-label={'Adjust joint '+(i+1)}
      style={{position:'absolute',left:0,top:0,pointerEvents:'auto',width:16,height:16,padding:0,borderRadius:'50%',border:'2px solid #111',background:i===0?'#83e797':i===points.length-1?'#fff9e8':'#ffb440',zIndex:1,touchAction:'none',cursor:'move'}}
      onPointerDown={e=>{
        if (e.shiftKey || e.button!==0 || drag.current) return
        e.stopPropagation()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current={id:e.pointerId,index:i,z:new Vector3(p.x,p.y,p.z).project(camera).z}
      }}
      onPointerMove={e=>{
        const d=drag.current
        if (!d || d.id!==e.pointerId || i!==d.index) return
        e.stopPropagation()
        const r=host.getBoundingClientRect()
        const {x,y,z}=new Vector3(2*(e.clientX-r.left)/r.width-1,1-2*(e.clientY-r.top)/r.height,d.z).unproject(camera)
        pin(i,{x,y,z})
      }}
      onLostPointerCapture={()=>{drag.current=null}}
      onPointerCancel={()=>{drag.current=null}}
      onPointerUp={()=>{drag.current=null}}
    />)}
    <svg aria-hidden="true" width="100%" height="100%" style={{pointerEvents:'none'}}>
      <path ref={line} fill="none" stroke="#ffb440" strokeWidth="3" />
    </svg>
  </div>,host)
}
