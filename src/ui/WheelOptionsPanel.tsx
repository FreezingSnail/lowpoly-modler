import { useState } from 'react'
import { defaultWheelOptions, wheelLimits, type WheelOptions } from '../editor/configurableWheel'

export interface WheelOptionsPanelProps {
  readonly onPlaceWheel?: (options: WheelOptions) => void
}

export default function WheelOptionsPanel({ onPlaceWheel }: WheelOptionsPanelProps) {
  const [draft, setDraft] = useState<Record<keyof WheelOptions, string>>({ diameter: String(defaultWheelOptions.diameter), width: String(defaultWheelOptions.width), spokes: String(defaultWheelOptions.spokes) })
  const parsed = { diameter: Number(draft.diameter), width: Number(draft.width), spokes: Number(draft.spokes) }
  const valid = (['diameter', 'width', 'spokes'] as const).every((key) => {
    const number = parsed[key], { min, max } = wheelLimits[key]
    return draft[key].trim() !== '' && Number.isFinite(number) && number >= min && number <= max && (key !== 'spokes' || Number.isInteger(number))
  })
  const update = (key: keyof WheelOptions, value: string) => setDraft((current) => ({ ...current, [key]: value }))
  const guidance = (key: keyof WheelOptions) => `${wheelLimits[key].min}–${wheelLimits[key].max}${key === 'spokes' ? ' (whole number)' : ' m'}`
  return <details className="wheel-options"><summary>Configure</summary>
    <p>Each wheel is a new copy. Your earlier wheels keep their edits.</p>
    {(['diameter', 'width', 'spokes'] as const).map((key) => <label key={key}>{key === 'diameter' ? 'Diameter (m)' : key === 'width' ? 'Width (m)' : 'Spokes'}<input type="number" min={wheelLimits[key].min} max={wheelLimits[key].max} step={key === 'spokes' ? 1 : 0.01} value={draft[key]} onChange={(event) => update(key, event.target.value)} /><small>{guidance(key)}</small></label>)}
    <button type="button" disabled={!onPlaceWheel || !valid} onClick={() => onPlaceWheel?.(parsed)}>Preview new wheel</button>
  </details>
}
