import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'

const bytes = await readFile(workerData.wasmPath)
const { instance } = await WebAssembly.instantiate(bytes)
const { memory, alloc_f64, free_f64, run_job } = instance.exports

parentPort.on('message', ({ id, buffer }) => {
  try {
    const input = new Float64Array(buffer)
    const inputPtr = alloc_f64(input.length)
    const outPtr = alloc_f64(input.length)
    new Float64Array(memory.buffer, inputPtr, input.length).set(input)
    const outputCount = run_job(inputPtr, input.length, outPtr)
    const output = new Float64Array(memory.buffer, outPtr, outputCount).slice()
    free_f64(inputPtr, input.length)
    free_f64(outPtr, input.length)
    parentPort.postMessage({ id, output: output.buffer }, [output.buffer])
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
parentPort.postMessage({ ready: true })
