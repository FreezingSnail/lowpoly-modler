import { useEffect, useState } from 'react'
import { STARTER_IDS, type StarterId } from '../editor/starterAssets'
import './StarterExperience.css'

export const STARTER_SKIP_KEY = 'lowpoly-modler.skip-starter-surface.v1'
export const GUIDE_SKIP_KEY = 'lowpoly-modler.skip-starter-guide.v1'

export function readSavedSkip(key: string): boolean {
  try { return window.localStorage.getItem(key) === 'true' } catch { return false }
}

export function saveSkip(key: string, skip: boolean): void {
  try {
    if (skip) window.localStorage.setItem(key, 'true')
    else window.localStorage.removeItem(key)
  } catch { /* session-only dismissal still works if storage is unavailable */ }
}

const starterCards: ReadonlyArray<{id: StarterId; title: string; description: string}> = [
  {id:'cart',title:'Utility cart',description:'A ready-to-edit cart with four wheels and a handle.'},
  {id:'robot',title:'Scout robot',description:'A small character build with visor, power pack and grippers.'},
  {id:'storefront',title:'Corner store',description:'A facade with a door, window, awning and sign.'},
]

export interface StarterSurfaceProps {
  onEmpty: () => void
  onOpen: () => void
  onStarter: (id: StarterId) => void
  onClose: () => void
  skipNextTime: boolean
  onSkipChange: (skip: boolean) => void
}

export function StarterSurface({onEmpty,onOpen,onStarter,onClose,skipNextTime,onSkipChange}:StarterSurfaceProps) {
  useEffect(()=>{
    const close=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();onClose()}}
    window.addEventListener('keydown',close)
    return ()=>window.removeEventListener('keydown',close)
  },[onClose])
  return <div className="starter-surface-backdrop" data-starter-surface="">
    <section className="starter-surface" role="dialog" aria-modal="true" aria-labelledby="starter-surface-title">
      <header><div><p className="starter-kicker">Optional start</p><h2 id="starter-surface-title">Choose a place to begin</h2></div>
        <button type="button" aria-label="Close start choices" onClick={onClose}>Close</button></header>
      <p>Start empty, open a project, or try an editable scene. You can skip this chooser and continue in Build.</p>
      <div className="starter-surface-actions">
        <button type="button" data-starter-empty="" onClick={onEmpty}>Empty scene</button>
        <button type="button" data-starter-open="" onClick={onOpen}>Open project</button>
      </div>
      <div className="starter-card-grid" aria-label="Editable starter scenes">
        {starterCards.filter((card) => STARTER_IDS.includes(card.id)).map((card) => <button key={card.id} type="button" data-starter-template={card.id} onClick={() => onStarter(card.id)}>
          <strong>{card.title}</strong><span>{card.description}</span>
        </button>)}
      </div>
      <label className="starter-skip"><input type="checkbox" checked={skipNextTime} onChange={(event) => onSkipChange(event.target.checked)} /> Don’t show this chooser on startup</label>
    </section>
  </div>
}

const guideSteps = [
  {title:'Make one change',body:'Select a part in Parts. Use Add to insert another prop, then move it into place.'},
  {title:'Change the look',body:'Select a solid part and choose a color or palette. The rest of the scene stays editable.'},
  {title:'Save your build',body:'Use Save to keep a project you can reopen. You can close this guide at any time.'},
] as const

export function StarterGuide({onClose,onSkipChange,skipNextTime}:{onClose:()=>void;onSkipChange:(skip:boolean)=>void;skipNextTime:boolean}) {
  const [step,setStep]=useState(0)
  const [elapsed,setElapsed]=useState(0)
  const [startedAt]=useState(()=>Date.now())
  useEffect(()=>{
    const close=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();onClose()}}
    window.addEventListener('keydown',close)
    return ()=>window.removeEventListener('keydown',close)
  },[onClose])
  useEffect(()=>{
    const timer=window.setInterval(()=>setElapsed(Math.floor((Date.now()-startedAt)/1000)),1000)
    return ()=>window.clearInterval(timer)
  },[startedAt])
  const current=guideSteps[step]!
  const elapsedLabel=`${Math.floor(elapsed/60)}:${String(elapsed%60).padStart(2,'0')}`
  return <aside className="starter-guide" role="region" aria-label="First build guide" data-starter-guide="" data-guide-step={step+1}>
    <p className="starter-kicker">First build · Step {step+1} of {guideSteps.length} · {elapsedLabel}</p>
    <h2>{current.title}</h2><p>{current.body}</p>
    <div className="starter-guide-actions">
      <button type="button" onClick={onClose}>Close guide</button>
      {step>0&&<button type="button" onClick={()=>setStep((value)=>Math.max(0,value-1))}>Back</button>}
      <button type="button" onClick={()=>step+1===guideSteps.length?onClose():setStep((value)=>value+1)}>{step+1===guideSteps.length?'Finish':'Next'}</button>
    </div>
    <label><input type="checkbox" checked={skipNextTime} onChange={(event)=>onSkipChange(event.target.checked)} /> Skip this guide for future starters</label>
  </aside>
}
