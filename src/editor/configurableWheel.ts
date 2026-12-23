import type { ProjectDocument } from './document'
import { makeProp, palette as c, qX90, type Piece } from './propCatalogAssets'
import { rigBuiltInProp } from './propCatalogRigs'

export interface WheelOptions {
  /** Overall diameter in scene units. */
  diameter: number
  /** Axial thickness in scene units. */
  width: number
  /** Number of radial spokes. */
  spokes: number
}

export const wheelLimits = {
  diameter: { min: 0.4, max: 2 },
  width: { min: 0.08, max: 0.5 },
  spokes: { min: 3, max: 12 },
} as const

export const defaultWheelOptions: WheelOptions = {
  diameter: 1,
  width: 0.2,
  spokes: 6,
}

function validate(options: WheelOptions): void {
  for (const key of ['diameter', 'width'] as const) {
    const value = options[key]
    const { min, max } = wheelLimits[key]
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new RangeError(`Wheel ${key} must be between ${min} and ${max}`)
    }
  }
  if (!Number.isInteger(options.spokes) || options.spokes < wheelLimits.spokes.min || options.spokes > wheelLimits.spokes.max) {
    throw new RangeError(`Wheel spokes must be an integer between ${wheelLimits.spokes.min} and ${wheelLimits.spokes.max}`)
  }
}

/** Build a deterministic, editable wheel with stable part ids and an axle socket. */
export function createConfiguredWheelSource(options: WheelOptions): ProjectDocument {
  validate(options)
  const radius = options.diameter / 2
  const hubRadius = radius * 0.24
  const pieces: Piece[] = [
    { id: 'tire', name: 'Tire', shape: 'tube', position: [0, 0, 0], scale: [options.diameter, options.width, options.diameter], rotation: qX90, color: c.rubber },
    { id: 'rim', name: 'Rim', shape: 'tube', position: [0, 0, 0], scale: [options.diameter * 0.76, options.width * 0.78, options.diameter * 0.76], rotation: qX90, color: c.metal },
    { id: 'hub', name: 'Hub', shape: 'cylinder', position: [0, 0, 0], scale: [2 * hubRadius, options.width, 2 * hubRadius], rotation: qX90, color: c.gold },
  ]
  const inner = hubRadius * 0.85
  const spokeLength = radius * 0.65 - inner
  for (let index = 0; index < options.spokes; index += 1) {
    const angle = (index * Math.PI * 2) / options.spokes
    pieces.push({
      id: `spoke-${index + 1}`,
      name: `Spoke ${index + 1}`,
      shape: 'box',
      position: [Math.cos(angle) * (inner + spokeLength / 2), Math.sin(angle) * (inner + spokeLength / 2), 0],
      scale: [spokeLength, radius * 0.07, options.width * 0.48],
      rotation: [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)],
      color: c.metal,
    })
  }
  return makeProp('wheel', 'Wheel', pieces, {
    name: 'Axle socket', role: 'mount', fit: 'axle', spanM: 0.1,
    position: [0, 0, 0], rotation: qX90,
  })
}

export function createConfiguredWheel(options: WheelOptions): ProjectDocument {
  return rigBuiltInProp('wheel', createConfiguredWheelSource(options))
}
