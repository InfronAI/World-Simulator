import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { unzipSync } from 'fflate'
import { describe, expect, it, beforeAll } from 'vitest'
import { PNG } from 'pngjs'
import { createRequire } from 'node:module'
import { readIndex, estimatePose, wellDistributed, photoCalibration } from '../src/localization'
import { distance, type SceneData, type Vec3 } from '../src/scene'

const cv: typeof import('@techstark/opencv-js') = createRequire(import.meta.url)('@techstark/opencv-js')
const dir = 'public/scenes/sunroom/'
const scene: SceneData = JSON.parse(readFileSync(dir + 'scene.json', 'utf8'))
const file = readFileSync(dir + 'features.bin')
const index = readIndex(new Uint8Array(file).buffer, scene.features.counts)

beforeAll(() => new Promise<void>(resolve => {
  if (cv.Mat) resolve()
  else cv.onRuntimeInitialized = () => resolve()
}), 20000)

function query(path: string) {
  const png = PNG.sync.read(readFileSync(dir + path))
  const image = cv.matFromArray(png.height, png.width, cv.CV_8UC4, png.data)
  const result = new cv.Mat()
  cv.resize(image, result, new cv.Size(384, 288))
  const rgba = new Uint8ClampedArray(result.data)
  image.delete()
  result.delete()
  return { width: 384, height: 288, data: rgba } as ImageData
}

describe('image-based localization with the second capture', () => {
  // Broad regression regions, not an independent accuracy benchmark.
  const areas: Vec3[] = [[-.15, 1.55, .8], [.68, 1.55, -.47], [-1.1, 1.65, 2.4]]
  scene.queries.forEach((q, i) => it(q.label, () => {
    const pose = estimatePose(cv, query(q.image), index, scene.features.focal, scene.size)
    expect(distance(pose.position, areas[i])).toBeLessThan(.55)
    expect(pose.inliers).toBeGreaterThan(20)
    expect(pose.error).toBeLessThan(3)
  }, 20000))
  it('rejects images with no usable features', () => {
    const image = query(scene.queries[0].image)
    image.data.fill(0)
    expect(() => estimatePose(cv, image, index, scene.features.focal, scene.size)).toThrow(/Insufficient matches/)
  })
  it('recovers the same location when a phone uses portrait instead of landscape', () => {
    const image = query(scene.queries[0].image)
    const data = new Uint8ClampedArray(image.data.length)
    for (let y=0; y<image.height; y++) for (let x=0; x<image.width; x++) {
      const pixel = 4*(y*image.width+x)
      data.set(image.data.subarray(pixel,pixel+4),4*(x*image.height+image.height-1-y))
    }
    const { width, focal } = photoCalibration(scene.features, image.height/image.width)
    expect(width).toBe(image.height)
    expect(focal*width).toBeCloseTo(scene.features.focal*image.width)
    const portrait = { width, height:image.width, data } as ImageData
    const pose = estimatePose(cv,portrait,index,focal,scene.size)
    expect(distance(pose.position,areas[0])).toBeLessThan(.4)
    const back = photoCalibration({ width:384, focal, aspect:.75, counts:[] },4/3)
    expect(back.width).toBe(512)
    expect(back.focal).toBeCloseTo(scene.features.focal)
    expect(() => photoCalibration(scene.features,4)).toThrow()
  }, 20000)
  it('rejects matches concentrated on a movable object or a single line', () => {
    const pixels = Array.from({ length: 20 }, (_, i) => [(i%5)*40, Math.floor(i/5)*40])
    const world = pixels.map(([x,y]) => [x*.01, 1, y*.01])
    expect(wellDistributed(pixels, world, 384, 288)).toBe(true)
    expect(wellDistributed(pixels, world.map(p => p.map(v => v*.1)), 384, 288)).toBe(false)
    expect(wellDistributed(pixels.map(([x]) => [x, x]), world, 384, 288)).toBe(false)
  })
  it('rejects truncated index files', () => {
    expect(() => readIndex(new ArrayBuffer(3), scene.features.counts)).toThrow()
  })
  it('registers independent photos in the video-only map and preserves its scoring transform', () => {
    const zip = unzipSync(readFileSync('src/guide/data/room-video.zip'))
    const room: SceneData = JSON.parse(new TextDecoder().decode(zip['scene.json']))
    const registration = JSON.parse(readFileSync('src/guide/data/video-registration.json','utf8'))
    const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
    expect(hash(zip['features.bin'])).toBe(registration.videoIndex)
    expect(hash(file)).toBe(registration.referenceIndex)
    expect(room.capture).toMatchObject({ input:'video', sensorFrames:0, referenceScan:'47331262' })
    expect(room.queries).toEqual(scene.queries)
    expect(zip['LICENSE.txt']).toEqual(new Uint8Array(readFileSync(dir+'LICENSE.txt')))
    const local = readIndex(new Uint8Array(zip['features.bin']).buffer,room.features.counts)
    const {scale, yaw, shift} = registration.similarity
    for (const [i,q] of room.queries.entries()) {
      expect(hash(zip[q.image])).toBe(hash(readFileSync(dir+q.image)))
      const pose = estimatePose(cv,query(q.image),local,room.features.focal,room.size)
      const [x,y,z] = pose.position.map(n => n*scale)
      const c = Math.cos(yaw), s = Math.sin(yaw)
      const point: Vec3 = [c*x+s*z+shift[0], y+shift[1], -s*x+c*z+shift[2]]
      expect(distance(point,areas[i])).toBeLessThan(.55)
      expect(pose.inliers).toBeGreaterThan(20)
    }
  }, 20_000)
})
