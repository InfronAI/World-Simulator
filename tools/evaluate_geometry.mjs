// Compare the shipped GLB with high-resolution laser depth, never used for
// fusion. Depth timestamps fall between ARKit poses, so this includes drift,
// time interpolation and registration errors in addition to surface errors.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { FrontSide, Ray, Vector3 } from 'three'
import { PNG } from 'pngjs'
import { decodeGeometry } from '../src/geometry.ts'
import { readTrajectory, summary } from './arkit.mjs'

if (!process.argv[2]) throw new Error('Specify the folder containing the extracted ARKitScenes scans.')
const folder = join(process.argv[2], '47331262')
const poseAt = readTrajectory(join(folder, '47331262_frames/lowres_wide.traj'))
const scenePath = 'public/scenes/sunroom/'
const [w, h, d] = JSON.parse(readFileSync(scenePath + 'scene.json', 'utf8')).size
const mesh = await decodeGeometry(new Uint8Array(readFileSync(scenePath + 'room.glb')).buffer)
const files = readdirSync(join(folder, 'highres_depth')).filter(f => f.endsWith('.png')).sort()
if (files.length !== 121) throw new Error('Expected all 121 reference depth maps for scan 47331262.')
const pointErrors = [], lengthErrors = []
let pointCount = 0, pairCount = 0
for (const file of files) {
  const pose = poseAt(Number(file.slice(9, -4)), true)
  const origin = new Vector3().setFromMatrixPosition(pose)
  const intrinsics = join(folder, 'wide_intrinsics', file.slice(0,-4) + '.pincam')
  const [width, height, fx, fy, cx, cy] = readFileSync(intrinsics, 'utf8').trim().split(/\s+/).map(Number)
  const png = PNG.sync.read(readFileSync(join(folder, 'highres_depth', file)), { skipRescale: true })
  if (width !== png.width || height !== png.height || png.depth !== 16) throw new Error('Invalid depth map')

  // 10 x 8 fixed sample points. Also compare two-point measurements between
  // the quarter and three-quarter positions on each sampled row.
  for (let row = 0; row < 8; row++) {
    const endpoints = []
    for (let col = 0; col < 10; col++) {
      const u = Math.floor((col + .5) * width / 10), v = Math.floor((row + .5) * height / 8)
      const z = png.data[4 * (u + v * width)] / 1000
      if (z < .15 || z > 5.5) continue
      const ref = new Vector3(z*(u-cx)/fx, z*(v-cy)/fy, z).applyMatrix4(pose)
      if (Math.abs(ref.x) > w/2 || Math.abs(ref.z) > d/2 || ref.y < -.15 || ref.y > h) continue
      pointCount++
      const ray = new Ray(origin, ref.clone().sub(origin).normalize())
      const hit = mesh.boundsTree.raycastFirst(ray, FrontSide)?.point
      if (hit) pointErrors.push(ref.distanceTo(hit))
      if (col === 2 || col === 7) endpoints.push({ ref, hit })
    }
    if (endpoints.length !== 2) continue
    pairCount++
    const [a, b] = endpoints
    if (a.hit && b.hit) lengthErrors.push(Math.abs(a.ref.distanceTo(b.ref) - a.hit.distanceTo(b.hit)))
  }
}
mesh.dispose()
console.log(JSON.stringify({
  frames: files.length,
  validReferencePoints: pointCount,
  pointsWithMeshHit: pointErrors.length,
  pointErrorMeters: summary(pointErrors),
  validReferencePairs: pairCount,
  pairsWithBothHits: lengthErrors.length,
  absoluteLengthErrorMeters: summary(lengthErrors),
}, null, 2))
