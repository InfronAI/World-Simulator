import { readFileSync } from 'node:fs'
import { unzipSync, unzlibSync } from 'fflate'
import { PNG } from 'pngjs'
import { describe, expect, it } from 'vitest'
import { buildCommand, unproject, type Calibration } from '../src/guide/math'
import { decodeGeometry } from '../src/geometry'
import { buildGrid, nearestOpen, Robot } from '../src/navigation'
import { loadArchive } from '../src/scene'
import lesson from '../src/guide/data/lesson.json'

const kit = readFileSync('src/guide/data/room-starter.zip')
const files = unzipSync(kit)
const input = (file: string) => Buffer.from(files['room-starter/capture/' + file])
const capture = JSON.parse(input('capture.json').toString()) as {
  frames: (Calibration & { rgb: string; depth: string })[]
  objects: typeof lesson.exampleObject[]
  queries: typeof lesson.query[]
}

describe('the downloadable reconstruction exercise', () => {
  it('contains all calibrated RGB-D pairs, evidence and separate queries', () => {
    expect(kit.byteLength).toBe(lesson.archiveBytes)
    expect(capture.frames).toHaveLength(64)
    expect(capture.objects).toHaveLength(19)
    expect(capture.queries).toHaveLength(3)
    expect(capture.objects).toContainEqual(lesson.exampleObject)
    expect(capture.queries).toContainEqual(lesson.query)
    for (const { rgb, depth, intrinsics, cameraToWorld } of capture.frames) {
      const color = input(rgb), distance = input(depth)
      expect(color.subarray(16, 24)).toEqual(distance.subarray(16, 24))
      expect([distance[24], distance[25]]).toEqual([16, 0])
      expect(intrinsics).toHaveLength(4)
      expect(cameraToWorld).toHaveLength(4)
      expect(cameraToWorld[3]).toEqual([0, 0, 0, 1])
    }
    for (const o of capture.objects) expect(capture.frames[o.frame]).toBeDefined()
    for (const q of capture.queries) {
      expect(input(q.rgb).length).toBeGreaterThan(0)
      expect(capture.frames.some(f => f.rgb === q.rgb)).toBe(false)
    }
    for (const name of ['build_scene.py', 'color.py', 'pack-mesh.mjs', 'requirements.txt']) {
      expect(Buffer.from(files['room-starter/tools/' + name]).equals(readFileSync('tools/' + name))).toBe(true)
    }
    expect(input('LICENSE.txt').equals(readFileSync('public/scenes/sunroom/LICENSE.txt'))).toBe(true)
  })

  it('uses the same raw depth maps and poses in the pixel experiment and the ZIP', () => {
    const raw = unzlibSync(readFileSync('src/guide/data/depth.zlib'))
    const pixels = new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2)
    for (const [i, sample] of lesson.samples.entries()) {
      const frame = capture.frames[sample.frame]
      expect(sample).toMatchObject(frame)
      const depth = PNG.sync.read(input(frame.depth), { skipRescale: true })
      expect(depth.width).toBe(sample.width)
      expect(depth.height).toBe(sample.height)
      const length = depth.width * depth.height
      const match = pixels.subarray(i * length, (i + 1) * length)
      expect(match).toHaveLength(length)
      expect(match.every((mm, k) => mm === depth.data[4 * k])).toBe(true)
    }
    const point = unproject(lesson.samples[0], 128, 96, pixels[96 * 256 + 128])!
    expect(point.camera[2]).toBe(1.455)
    expect(point.world[0]).toBeCloseTo(-.148, 3)
    expect(point.world[1]).toBeCloseTo(.474, 3)
    expect(point.world[2]).toBeCloseTo(-1.007, 3)
  })

  it('uses axial depth and the full camera-to-world transform while skipping invalid pixels', () => {
    const calibration = {
      intrinsics: [100, 200, 10, 20],
      cameraToWorld: [[1, 0, 0, 2], [0, -1, 0, 1.5], [0, 0, -1, 1], [0, 0, 0, 1]],
    }
    expect(unproject(calibration, 60, 70, 2000)).toEqual({ camera: [1, .5, 2], world: [3, 1, -1] })
    for (const wrong of [0, -10, 5500, 6000, NaN]) expect(unproject(calibration, 60, 70, wrong)).toBeNull()
  })

  it('writes voxel sizes in meters and distinguishes mesh size from ZIP size', () => {
    expect(lesson.variants.map(v => buildCommand(v.voxel).split(' ').at(-1))).toEqual(['0.016', '0.025', '0.040'])
    expect(lesson.variants[1]).toMatchObject({ bytes: 1405080, triangles: 331663 })
    expect(buildCommand(.025)).toContain('tools/build_scene.py capture output/room.zip')
  })

  it('opens the 25 mm reference model and drives the whole route at variable frame rates', async () => {
    const archive = readFileSync('src/guide/data/room-reference.zip')
    const room = await loadArchive(new Blob([new Uint8Array(archive)]))
    expect(room.frameCount).toBe(64)
    expect(room.licenseUrl).toBeTruthy()
    expect(room.features.counts.reduce((n, v) => n + v, 0)).toBe(17747)
    const mesh = await (await fetch(room.meshUrl)).arrayBuffer()
    expect(mesh.byteLength).toBe(lesson.variants[1].bytes)
    const geometry = await decodeGeometry(mesh, false)
    expect(geometry.attributes.position.count).toBe(lesson.variants[1].vertices)
    expect(geometry.index!.count / 3).toBe(lesson.variants[1].triangles)
    const grid = buildGrid(room.size, geometry.attributes.position.array as Float32Array, room.objects)
    for (const fps of [20, 30, 48, 60, 120]) {
      const robot = new Robot(grid, nearestOpen(grid, [0, .25])!)
      robot.navigate()
      for (let i = 0; i < 10 * fps; i++) robot.tick((i % 2 ? .8 : 1.2) / fps)
      expect(robot.stats.state).toBe('arrived')
      expect(robot.stats.collisions).toBe(0)
      expect(robot.stats.traveled).toBeCloseTo(2.97, 2)
    }
    geometry.dispose()
    room.dispose()
  })
})
