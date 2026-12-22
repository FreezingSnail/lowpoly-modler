import { box, compile } from './procedural-fixtures'

const nodes = [
  { kind: 'group' as const, key: 'root', name: 'Articulated hauler' },
  { kind: 'group' as const, key: 'front-module', name: 'Front module', parent: 'root' },
  { kind: 'group' as const, key: 'rear-module', name: 'Rear module', parent: 'root', transform: { position: [0, 0, -2.4] as [number, number, number] } },
  box('front-frame', 'Front frame', 'front-module', [0, 0.8, 0.45], [1.5, 0.6, 2.3], [173, 118, 57, 255]),
  box('front-cab', 'Cab', 'front-module', [0, 1.65, 0.3], [1.35, 1.2, 1.25], [109, 151, 167, 255]),
  box('rear-bed', 'Dump bed', 'rear-module', [0, 1.45, -0.1], [1.8, 0.85, 2.4], [186, 129, 57, 255]),
  ...['fl', 'fr', 'rl', 'rr'].map((key, i) => {
    const rear = i > 1, side = i % 2 === 0 ? -1 : 1
    return box(`${key}-wheel`, `${key.toUpperCase()} wheel`, rear ? 'rear-module' : 'front-module', [side * 0.82, 0.55, rear ? -0.85 : 0.9], [0.42, 0.72, 0.72], [47, 50, 54, 255])
  }),
  box('hinge-link', 'Articulation link', 'root', [0, 0.75, -0.85], [0.45, 0.4, 1.1], [95, 101, 106, 255]),
]
process.stdout.write(`${JSON.stringify(compile('articulated-vehicle', nodes), null, 2)}\n`)
