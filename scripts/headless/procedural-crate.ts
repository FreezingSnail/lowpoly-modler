import { compileProceduralModel } from '../../src/scripting/proceduralModel'
import { crateModel } from './procedural-crate-model'
process.stdout.write(`${JSON.stringify(compileProceduralModel(crateModel), null, 2)}\n`)
