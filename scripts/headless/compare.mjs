import { compareCandidates } from '../../src/editor/compareCandidates.ts'
import { load } from './load.mjs'

const [source, candidate, step = '1', minimumIoU = '0.98'] = process.argv.slice(2)
if (!source || !candidate) throw Error('Expected source.lowpoly candidate.lowpoly [step] [minimumIoU]')
const result = compareCandidates(load(source), load(candidate), Number(step), Number(minimumIoU))
process.stdout.write(JSON.stringify(result) + '\n')
if (!result.passed) process.exitCode = 1
