import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { decodeGeometry } from '../src/geometry'
import { buildGrid, canTravel, nearestOpen, plan, Robot } from '../src/navigation'
import { type SceneData } from '../src/scene'

it('loads the metric room and navigates its reconstructed floor', async () => {
  const path = 'public/scenes/sunroom/'
  const data: SceneData = JSON.parse(readFileSync(path + 'scene.json', 'utf-8'))
  const mesh = await decodeGeometry(new Uint8Array(readFileSync(path + 'room.glb')).buffer)
  mesh.computeBoundingBox()
  expect(mesh.boundingBox!.min.x).toBeCloseTo(-data.size[0] / 2, 1)
  expect(mesh.boundingBox!.max.z).toBeCloseTo(data.size[2] / 2, 1)
  const grid = buildGrid(data.size, mesh.attributes.position.array as Float32Array, data.objects)
  const start = nearestOpen(grid, [0, .25])!
  const pathPoints = plan(grid, start)!
  expect(pathPoints.length).toBeGreaterThan(2)
  expect(pathPoints.slice(1).every((p, i) => canTravel(grid, pathPoints[i], p))).toBe(true)
  const robot = new Robot(grid, start)
  robot.navigate()
  robot.tick(.1)
  robot.togglePause()
  const paused = robot.stats.position
  robot.tick(1)
  expect(robot.stats.state).toBe('paused')
  expect(robot.stats.position).toEqual(paused)
  robot.togglePause()
  for (let i = 0; i < 2000; i++) robot.tick(1/60)
  expect(robot.stats.state).toBe('arrived')
  expect(robot.stats.traveled).toBeCloseTo(4.15, 2)
  expect(robot.stats.collisions).toBe(0)
  const sofa = data.objects[0].center
  expect(plan(grid, start, [sofa[0], sofa[2]])).toBeNull()
  robot.navigate([sofa[0], sofa[2]])
  expect(robot.stats.state).toBe('unreachable')
  const driving = new Robot(grid, start)
  driving.navigate()
  driving.manual('forward', true)
  expect(driving.route).toEqual([])
  expect(driving.stats.state).toBe('driving')
  for (let i = 0; i < 200; i++) driving.tick(.03)
  expect(driving.stats.state).toBe('blocked')
  const contact = driving.stats.position
  for (const dt of [.001, .033, .007, .016, .05]) {
    driving.manual('forward', true)
    driving.tick(dt)
    expect(driving.stats.position).toEqual(contact)
  }
  expect(driving.stats.collisions).toBe(1)
  expect(driving.stats.traveled).toBeGreaterThan(.1)
  driving.manual('forward', false)
  driving.manual('back', true)
  driving.tick(.03)
  driving.manual('back', false)
  expect(driving.stats.state).toBe('idle')
  mesh.dispose()
}, 20000)
