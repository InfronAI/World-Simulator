// Reuse the viewer algorithm outside the browser's background worker queue.
// Only the mask goes to stdout. Never extract photographs or write the archive.
import { readFile } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { decodeGeometry } from '../src/geometry.ts'
import { hiddenFaces } from '../src/visibility.ts'
import { readViewpoints } from '../src/viewpoints.ts'

export function meshMask(mesh, survey, support, report) {
  const views = readViewpoints(survey, survey.cameras.length, 1)
  if (!views.length || support.some(n => n > 2)) throw Error('Invalid space or observation log.')
  return hiddenFaces({ xyz: mesh.attributes.position.array, triangles: new Uint32Array(mesh.index.array),
    views, support, scale: 1 }, undefined, report)
}

if (process.argv[2] === '--library') {
  const sizes = new Map([['room.glb', 96], ['survey.json', 4], ['support.bin', 10]])
  const files = unzipSync(await readFile(process.argv[3]), {filter: item => {
    const limit = sizes.get(item.name)
    if (limit === undefined || item.originalSize > limit * 1024**2) return false
    sizes.delete(item.name)
    return true
  }})
  if (sizes.size) throw Error('The scene lacks space or observations.')
  const mesh = await decodeGeometry(new Uint8Array(files['room.glb']).buffer, false)
  const mask = meshMask(mesh, JSON.parse(strFromU8(files['survey.json'])), files['support.bin'])
  mesh.dispose()
  process.stdout.write(mask)
}
