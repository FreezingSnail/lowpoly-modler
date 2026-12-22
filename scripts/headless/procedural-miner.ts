import { box, compile, helicalDrill } from './procedural-fixtures'

const nodes = [
  { kind: 'group' as const, key: 'root', name: 'Miner' },
  { kind: 'group' as const, key: 'hull', name: 'Hull', parent: 'root' },
  box('body', 'Armored chassis', 'hull', [0, 1, 0], [2.8, 1.35, 2.2], [86, 100, 112, 255]),
  box('cab', 'Cab', 'hull', [0, 2, -0.35], [1.55, 0.8, 1.2], [146, 171, 183, 255]),
  box('drill-mount', 'Drill mount', 'hull', [0, 1.55, 1.35], [0.85, 0.7, 0.75]),
  helicalDrill('drill-bit', 'hull', [0, 1.55, 1.95], 1.7),
  ...([-1, 1] as const).flatMap(side => Array.from({ length: 12 }, (_, i) => {
    const end = i >= 8, endIndex = i - 8
    const position: [number, number, number] = end
      ? [side * 1.52, 0.42 + (endIndex % 2) * 0.32, endIndex < 2 ? 1.42 : -1.42]
      : [side * 1.52, 0.42, -1.42 + i * 0.38]
    return box(`${side < 0 ? 'left' : 'right'}-tread-${i}`, `${side < 0 ? 'Left' : 'Right'} tread ${i + 1}`, 'root', position, end ? [0.28, 0.32, 0.34] : [0.28, 0.34, 0.34], [58, 62, 68, 255])
  })),
]
process.stdout.write(`${JSON.stringify(compile('miner', nodes), null, 2)}\n`)
