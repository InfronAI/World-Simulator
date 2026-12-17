import { createMatcher } from './matching.ts'
import type * as CV from '@techstark/opencv-js'
import type { FeatureIndex, Vec3, CameraPose } from './scene'
import type { Zone } from './layout'

type OpenCV = typeof CV
type Match = { distance: number; index: number; query: number }
const MIN_INLIERS = 12

export type Estimate = CameraPose & {
  zone?:string
  inliers: number
  matches: number
  error: number
  confidence: 'Higher' | 'Fair'
}

export type Probe = { image: ImageData; focal:number }
export type LocalizationRequest = { probes:Probe[]; zones?:Zone[]; indexSource: string | Blob; features: FeatureIndex; size: Vec3 }
export type LocalizationResult = { result: Estimate; elapsed: number } | { message: string }

// For a 90° turn the sensor's long side and focal length in pixels stay
// constant. Match the descriptor scale as well as the pinhole calibration.
export function photoCalibration(features: FeatureIndex, aspect: number) {
  if (!(aspect >= 1/3 && aspect <= 3)) throw new Error('Please choose the normal ratio of room photographs.')
  const reference = Math.min(1, features.aspect ?? 4/3)
  const relative = Math.min(1,aspect) / reference
  return { width: Math.min(768,Math.round(features.width*relative)), focal: features.focal / relative }
}

export function readIndex(buffer: ArrayBuffer, counts: number[], kernel?: ArrayBuffer) {
  const n = counts.reduce((sum, value) => sum + value, 0)
  if (n * 44 !== buffer.byteLength || n === 0) throw new Error('The scene does not have a valid location.')
  const desc = new Uint8Array(32 * n)
  const xyz = new Float32Array(3 * n)
  let offset = 0
  for (const count of counts) {
    desc.set(new Uint8Array(buffer, 44 * offset, 32 * count), offset * 32)
    xyz.set(new Float32Array(buffer, 44 * offset + 32 * count, 3 * count), offset * 3)
    offset += count
  }
  return { nearest: createMatcher(desc, kernel), xyz, counts }
}

type Index = ReturnType<typeof readIndex>

// Cameras from different scans can have different focal lengths and sensor
// orientations. Solve in the common metric frame with each scan's own lens.
export function readIndexes(buffer:ArrayBuffer,features:FeatureIndex,zones?:Zone[],kernel?:ArrayBuffer) {
  if(!zones) return [readIndex(buffer,features.counts,kernel)]
  let frame=0,offset=0
  return zones.map(zone=>{
    const counts=features.counts.slice(frame,frame+zone.frames)
    frame+=zone.frames
    const bytes=44*counts.reduce((a,b)=>a+b,0)
    const data=buffer.slice(offset,offset+bytes)
    offset+=bytes
    return bytes?readIndex(data,counts,kernel):undefined
  })
}

export function choosePose(candidates:Estimate[]) {
  const score=(p:Estimate)=>p.inliers/(1+p.error*.25)
  const [best,...rest]=[...candidates].sort((a,b)=>score(b)-score(a))
  if(!best) throw Error(insufficient)
  if(rest.some(p=>score(p)>=score(best)*.72 && Math.hypot(...p.position.map((x,i)=>x-best.position[i]))>.65)) {
    throw Error('Multiple regions suggest conflicting poses. Try a view with the doorway and fixed landmarks.')
  }
  return best
}

export function estimateAcross(cv:OpenCV,probes:Probe[],indexes:(Index|undefined)[],size:Vec3) {
  const poses:Estimate[]=[]
  indexes.forEach((index,i)=>{
    if(!index) return
    try {
      poses.push(estimatePose(cv,probes[i].image,index,probes[i].focal,size))
    } catch(error) {
      if(!(error instanceof Error) || error.message!==insufficient) throw error
    }
  })
  return choosePose(poses)
}

// Register each OpenCV allocation exactly once, even on a failed pose estimate.
function nativeScope() {
  const handles: { delete(): void }[] = []
  return {
    keep<T extends { delete(): void }>(item: T) { handles.push(item); return item },
    free() { for (const item of handles.reverse()) item.delete() },
  }
}

function match(index: Index, query: CV.Mat) {
  const pairs = index.nearest(query.data)
  const candidates: Match[] = []
  let i = 0
  const ranked = index.counts.map(n => {
    const votes: Match[] = []
    for (const end = i + 3*n; i < end; i += 3) {
      const first = pairs[i+1], second = pairs[i+2]
      if (first < 62 && first < .84 * second) {
        const m = { query: pairs[i], index: i / 3, distance: first }
        candidates.push(m)
        if (first < 58 && first < .77 * second) votes.push(m)
      }
    }
    return votes
  }).sort((a, b) => b.length - a.length)
  // Vote by keyframe, then enforce one correspondence per query feature.
  const best = new Map<number, Match>()
  for (const m of ranked.slice(0, 6).flat()) {
    if ((best.get(m.query)?.distance ?? Infinity) > m.distance) best.set(m.query, m)
  }
  return { matches: [...best.values()], candidates }
}

const insufficient = 'Insufficient matches. Please change the picture of the same room where you can see the details of the furniture or the wall.'

// Repeated edges and a single movable object can produce many matches with
// very low pixel error. Require support across the image and the physical room.
export function wellDistributed(pixels: number[][], world: number[][], width: number, height: number) {
  const n = pixels.length
  const range = (points: number[][], axis: number, trim = 0) => {
    const sorted = points.map(p => p[axis]).sort((a, b) => a - b)
    return sorted[n - 1 - trim] - sorted[trim]
  }
  if (range(pixels, 0) < width * .16 || range(pixels, 1) < height * .16) return false
  const trim = Math.floor(n / 10)
  const span = Math.hypot(...[0, 1, 2].map(k => range(world, k, trim)))
  if (span < .3) return false
  let u = 0, v = 0, xx = 0, yy = 0, xy = 0
  for (const [x, y] of pixels) {
    u += x; v += y; xx += x*x; yy += y*y; xy += x*y
  }
  // Standard deviation along the minor principal axis of the inlier pixels.
  const a = xx/n - (u/n)**2, b = yy/n - (v/n)**2, c = xy/n - u*v/(n*n)
  return (a + b - Math.hypot(a-b, 2*c)) / 2 >= (width * .03)**2
}

export function estimatePose(
  cv: OpenCV, image: ImageData, index: Index, focal: number, size: Vec3,
): Estimate {
  const { keep, free } = nativeScope()
  try {
    const rgba = keep(cv.matFromImageData(image))
    const gray = keep(new cv.Mat())
    cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY)
    const orb = keep(new cv.ORB(550, 1.2, 6, 16, 0, 2, 0, 31, 10))
    const keypoints = keep(new cv.KeyPointVector())
    const desc = keep(new cv.Mat())
    orb.detectAndCompute(gray, keep(new cv.Mat()), keypoints, desc)
    if (keypoints.size() < 20) throw new Error(insufficient)
    const { matches, candidates } = match(index, desc)
    if (matches.length < MIN_INLIERS) throw new Error(insufficient)
    const coords = ({ index: i }: Match) => [...index.xyz.subarray(3 * i, 3 * i + 3)]
    const xyz = matches.map(coords)
    const points = Array.from({ length: keypoints.size() }, (_, i) => {
      const { x, y } = keypoints.get(i).pt
      return [x, y]
    })
    const uv = matches.map(({ query }) => points[query])
    const mat = (data: number[][]) => keep(cv.matFromArray(data.length, 1,
      data[0].length === 3 ? cv.CV_32FC3 : cv.CV_32FC2, data.flat()))
    const { width, height } = image
    const f = width * focal
    const K = keep(cv.matFromArray(3, 3, cv.CV_64F, [f, 0, width / 2, 0, f, height / 2, 0, 0, 1]))
    const distortion = keep(new cv.Mat())
    const r = keep(new cv.Mat()), t = keep(new cv.Mat()), inliers = keep(new cv.Mat())
    if (!cv.solvePnPRansac(mat(xyz), mat(uv), K, distortion, r, t, false, 1000, 4, .999,
      inliers, cv.SOLVEPNP_EPNP)) throw new Error(insufficient)
    const ids = Array.from(inliers.data32S)
    const ratio = ids.length / matches.length
    if (ids.length < MIN_INLIERS || ratio < .25) throw new Error(insufficient)
    const pixels = ids.map(i => uv[i])
    const world = ids.map(i => xyz[i])
    if (!wellDistributed(pixels, world, width, height)) throw new Error(insufficient)

    const rot = keep(new cv.Mat())
    const refine = (xyz: number[][], uv: number[][]) => {
      cv.solvePnPRefineLM(mat(xyz), mat(uv), K, distortion, r, t)
      cv.Rodrigues(r, rot)
    }
    refine(world, pixels)
    // Re-select correspondences across all views with a narrowing projection
    // window, then refine. Keep the original RANSAC set for reporting errors.
    for (const radius of [7, 4]) {
      const R = rot.data64F, T = t.data64F
      const close = new Map<number, { cost: number; match: Match }>()
      for (const m of candidates) {
        const i = m.index * 3, x = index.xyz[i], y = index.xyz[i+1], z = index.xyz[i+2]
        const depth = R[6]*x + R[7]*y + R[8]*z + T[2]
        if (depth < .1) continue
        const [u, v] = points[m.query]
        const dx = f * (R[0]*x + R[1]*y + R[2]*z + T[0]) / depth + width/2 - u
        const dy = f * (R[3]*x + R[4]*y + R[5]*z + T[1]) / depth + height/2 - v
        const squared = dx*dx + dy*dy
        if (squared > radius**2) continue
        const cost = m.distance + .23 * squared
        if (cost < (close.get(m.query)?.cost ?? Infinity)) close.set(m.query, { cost, match: m })
      }
      if (close.size < MIN_INLIERS) break
      const chosen = [...close.values()].map(c => c.match)
      refine(chosen.map(coords), chosen.map(m => points[m.query]))
    }
    const R = rot.data64F, T = t.data64F
    // PnP returns world-to-camera. Camera center is -Rᵀt, image Y points down.
    const position = [0, 1, 2].map(i => -(R[i] * T[0] + R[i+3] * T[1] + R[i+6] * T[2])) as Vec3
    if (!position.every(Number.isFinite) || Math.abs(position[0]) > size[0] / 2 + .2 ||
        Math.abs(position[2]) > size[2] / 2 + .2 || position[1] < .05 || position[1] > size[1] + .3) {
      throw new Error(insufficient)
    }
    const errors = ids.map(i => {
      const [x, y, z] = xyz[i]
      const axis = (a: number) => R[a*3]*x + R[a*3+1]*y + R[a*3+2]*z + T[a]
      return axis(2) > 0 ? Math.hypot(f * axis(0) / axis(2) + width / 2 - uv[i][0],
        f * axis(1) / axis(2) + height / 2 - uv[i][1]) : Infinity
    }).sort((a, b) => a - b)
    const error = errors[Math.floor(errors.length / 2)]
    if (!(error < 3)) throw new Error(insufficient)
    return {
      position, forward: [R[6], R[7], R[8]], up: [-R[3], -R[4], -R[5]],
      aspect: width / height,
      verticalFov: 2 * Math.atan(height / (2 * f)) * 180 / Math.PI,
      error, inliers: ids.length, matches: matches.length,
      confidence: ids.length >= 40 && ratio > .55 && error < 2.3 ? 'Higher' : 'Fair',
    }
  } finally {
    free()
  }
}
