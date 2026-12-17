import kernelUrl from './hamming.wasm?url'
import cv from '@techstark/opencv-js'
import { readIndexes, estimateAcross, type LocalizationRequest, type LocalizationResult } from './localization'

// Emscripten 4.x is thenable and resolves to itself. Avoid promise assimilation.
const ready = new Promise<void>(resolve => {
  if (cv.Mat) resolve()
  else cv.onRuntimeInitialized = () => resolve()
})
const kernel = fetch(kernelUrl).then(r => r.arrayBuffer()).catch(() => undefined)
let index: ReturnType<typeof readIndexes> | undefined
self.onmessage = async (event: MessageEvent<LocalizationRequest>) => {
  const { probes, zones, indexSource, features, size } = event.data
  const send = (message: LocalizationResult) => self.postMessage(message)
  try {
    await ready
    // One worker per room. Pass local data as a Blob, since a file:// page
    // and its worker can have distinct opaque origins.
    if (!index) {
      const response = typeof indexSource === 'string' ? await fetch(indexSource) : new Response(indexSource)
      if (!response.ok) throw new Error('Could not load location data.')
      index = readIndexes(await response.arrayBuffer(), features, zones, await kernel)
    }
    const start = performance.now()
    const result = estimateAcross(cv, probes, index, size)
    send({ result, elapsed: Math.round(performance.now() - start) })
  } catch (error) {
    send({ message: error instanceof Error ? error.message : 'The location is not complete. Please check the photos and scene data.' })
  }
}
