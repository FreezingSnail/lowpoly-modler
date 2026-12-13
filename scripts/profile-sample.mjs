// D02 sampler demo (read-only): design acceptance fixture sampled on a
// normalized schedule. Five control sections along z, 12 subdivisions per
// gap -> 49 stations. Widths are catmull-rom interpolated over actual
// knot positions; axial positions come from stationSchedule.
import {
  evaluateScalarProfile,
  stationSchedule,
} from '../src/editor/procedural/profileMath.ts'

const ats = [-90, -45, 0, 45, 90]
const widths = [24, 36, 32, 20, 4]
const subdivisions = 12

const knots = ats.map((at, index) => ({
  t: (at - ats[0]) / (ats[ats.length - 1] - ats[0]),
  value: widths[index],
}))

const axial = stationSchedule(ats, subdivisions)
const sampledWidths = axial.map((at) => {
  const t = (at - ats[0]) / (ats[ats.length - 1] - ats[0])
  return evaluateScalarProfile(knots, 'catmull-rom', t)
})

const distinct = new Set(axial)
console.log(`stations: ${axial.length} samples, ${distinct.size} distinct axial positions`)
console.log('index axialZ width')
axial.forEach((at, index) => {
  const control = index % subdivisions === 0 ? '  <- control section' : ''
  console.log(`${index} ${at.toFixed(4)} ${sampledWidths[index].toFixed(4)}${control}`)
})
console.log('control sections:')
ats.forEach((at, index) => {
  const sampleIndex = index * subdivisions
  console.log(`  at=${at} width=${sampledWidths[sampleIndex]} (expected ${widths[index]})`)
})

if (axial.length !== 49 || distinct.size !== 49) {
  console.error('FAIL: expected 49 distinct axial positions')
  process.exit(1)
}
for (let index = 0; index < ats.length; index += 1) {
  if (sampledWidths[index * subdivisions] !== widths[index]) {
    console.error(`FAIL: control width ${index} is not exact`)
    process.exit(1)
  }
}
console.log('OK: 49 distinct axial positions, exact widths at all five control sections')
