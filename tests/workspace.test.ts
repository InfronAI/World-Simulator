import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { resolveIntent, nearby } from '../src/intent'
import { approachObject, buildGrid, canTravel, cellAt, center, clear, OBSTACLE,
  OPEN, Robot, spawnPoint, type Grid } from '../src/navigation'
import { calibrate, changeScale, deviation, effectiveRoom, exportProject, originalProject, projectKey,
  readProject, removeObject, revise, saveObject } from '../src/project'
import { decodeGeometry } from '../src/geometry'
import { distance, loadArchive, type Landmark, type SceneData } from '../src/scene'

const demo: SceneData = JSON.parse(readFileSync('public/scenes/sunroom/scene.json', 'utf8'))
const { objects } = demo
const block: Landmark = { id: 'test-block', name: 'Move Box', terms: 'Squares crate', pinned: true,
  center: [0,.3,0], size: [.75,.6,.5], yaw: Math.PI / 8, frame: '', kind: 'obstacle' }

it('understands room phrases, keeps ambiguous names and does not invent an unobserved target', () => {
  const query = (s: string) => resolveIntent(objects, s, [0,0])
  expect(query('please take me to the window sofa.')).toMatchObject({ action: 'go', items: [objects[8]] })
  expect(query('window sofa').items).toEqual([objects[8]])
  expect(query('go to sofa').items).toHaveLength(3)
  expect(query('go to Armchair02').items).toEqual([objects[8]])
  expect(query('take me to the TV stand near TV').items).toEqual([objects[6]])
  expect(query('sofa nearest to Coffee table').items).toEqual([nearby(objects, objects[1]).find(r => r.item.terms.includes('sofa'))!.item])
  expect(query('nearest chair').items).toHaveLength(1)
  expect(query('go to the guitar')).toMatchObject({ action: 'go', items: [objects[15]] })
  expect(query('find a missing cabinet').items).toHaveLength(0)
  expect(query('go to').items).toHaveLength(0)
  const named = { ...objects[2], id:'screen', name:'Screen near TV stand' }
  expect(resolveIntent([...objects,named],'go to Screen near TV stand').items).toEqual([named])
})

it('prefers connected floor and will not drive through a wall to reach a target', () => {
  const grid: Grid = { columns: 72, rows: 40, cells: new Uint8Array(72*40).fill(OPEN) }
  for (let i=0; i<40; i++) grid.cells[i*72+28] = OBSTACLE
  const from = center(grid, 20*72+19)
  const dest = spawnPoint(grid, from)!
  expect(dest[0]).toBeGreaterThan(from[0])
  const item = { ...block, center: [.12,.3,0] as [number,number,number], size: [.22,.6,.22] as [number,number,number] }
  expect(approachObject(grid, from, item)).toBeNull()
  expect(approachObject(grid, dest, item)).not.toBeNull()
})

it('adds a rotated obstacle, detours, and opens the passage when removed', () => {
  const points: number[] = []
  for (let i=-39; i<40; i++) for (let j=-39; j<40; j++) points.push(i*.04,0,j*.04)
  const grid = (items: Landmark[]) => buildGrid([3,2,3], new Float32Array(points), items)
  const start: [number,number] = [-1,0], end: [number,number] = [1,0]
  expect(canTravel(grid([]), start, end)).toBe(true)
  expect(canTravel(grid([{...block, inferred:true}]), start, end)).toBe(true)
  const obstacle = grid([block])
  expect(canTravel(obstacle, start, end)).toBe(false)
  expect(obstacle.cells[cellAt(obstacle, [0,0])]).toBe(OBSTACLE)
  const car = new Robot(obstacle, start)
  car.navigate(end)
  expect(car.route.length).toBeGreaterThan(2)
  for (let i=0; i<1000; i++) car.tick(1/60)
  expect(car.stats.state).toBe('arrived')
  expect(car.stats.collisions).toBe(0)
  expect(car.stats.traveled).toBeGreaterThan(2)
})

it('approaches every annotated target from the largest connected area in Sunroom', async () => {
  const mesh = await decodeGeometry(new Uint8Array(readFileSync('public/scenes/sunroom/room.glb')).buffer, false)
  const grid = buildGrid(demo.size, mesh.attributes.position.array as Float32Array, objects)
  const start = spawnPoint(grid, [0,.25])!
  for (const obj of objects) {
    const car = new Robot(grid, start)
    expect(car.goTo(obj),obj.name).toBe(true)
    expect(car.route.slice(1).every((p,i) => canTravel(grid,car.route[i],p))).toBe(true)
    for (let i=0; i<3600 && car.stats.state === 'moving'; i++) car.tick(1/60)
    expect(car.stats.state).toBe('arrived')
    expect(car.stats.collisions).toBe(0)
    expect(car.stats.goal?.clearance).toBeGreaterThan(.19)
    expect(car.stats.remaining).toBeCloseTo(0)
    expect(clear(grid,car.stats.position)).toBe(true)
    expect(car.stats.yaw).toBeCloseTo(Math.atan2(obj.center[0] - car.stats.position[0], obj.center[2] - car.stats.position[1]))
    car.manual('forward', true)
    expect(car.stats.goal).toBeUndefined()
  }
  mesh.dispose()
}, 15_000)

it('preserves the original scan, edits and scale through export and re-import', async () => {
  const source = await loadArchive(new Blob([new Uint8Array(readFileSync('src/guide/data/room-reference.zip'))]))
  const original = originalProject(source)
  let history = saveObject(original, block)
  history = saveObject(history, { ...source.objects[0], name: 'Updated name', inferred: true })
  history = revise(history, 'Reference distance', { records: [{ start: [0,0,0], end: [2,0,0] }] })
  history = calibrate(history, source, 0, 1.6)
  const loaded = await loadArchive(await exportProject(source, history))
  expect(loaded.objects).toHaveLength(source.objects.length)
  expect(loaded.objects[0].name).not.toBe('Updated name')
  expect(loaded.licenseUrl).toBeTruthy()
  expect(projectKey(loaded)).not.toBe(projectKey(source))
  const copy = readProject(loaded, loaded.workspace)!
  const v = copy.revisions[copy.cursor]
  const room = effectiveRoom(loaded, v.objects, v.scale)
  expect(room.size[0]).toBeCloseTo(source.size[0]*.8)
  expect(room.objects.at(-1)?.size[2]).toBeCloseTo(block.size[2]*.8)
  expect(room.objects[0]).toMatchObject({name:'Updated name',inferred:false})
  expect(room.objects[0].frame).toBe(loaded.objects[0].frame)
  expect(room.objects[0].frame).not.toBe(source.objects[0].frame)
  expect(distance(v.records[0].start, v.records[0].end)).toBeCloseTo(1.6)
  expect(copy.revisions[0]).toEqual(original.revisions[0])
  expect(removeObject(copy, block).revisions.at(-1)?.objects).toHaveLength(source.objects.length)
  expect(() => calibrate(copy,room,0,-1)).toThrow()
  expect(() => calibrate(copy,room,0,90)).toThrow()
  const geom = await decodeGeometry(await (await fetch(room.meshUrl)).arrayBuffer(), true, v.scale)
  expect(geom.boundingBox!.max.x).toBeLessThanOrEqual(room.size[0]/2 + .01)
  geom.dispose()
  source.dispose()
  loaded.dispose()
})

it('uses the second length for an independent check and preserves that check in the ZIP', async () => {
  const base = await loadArchive(new Blob([new Uint8Array(readFileSync('src/guide/data/room-video.zip'))]))
  const previous = revise(originalProject(base),'Measure',{ records:[
    {start:[0,0,0],end:[2,0,0]}, {start:[0,0,0],end:[0,0,3],estimate:'opening'},
  ] })
  const saved = calibrate(previous,base,0,1.8,{index:1,meters:2.8})
  const current = saved.revisions[saved.cursor]
  expect(current.scale).toBeCloseTo(.9)
  expect(current.records[1].estimate).toBe('opening')
  expect(previous.revisions[1].records[0].reference).toBeUndefined()
  expect(current.records.map(r=>r.reference)).toEqual([{role:'scale',meters:1.8},{role:'check',meters:2.8}])
  const error = deviation(current.records[1],2.8)
  expect(error.delta).toBeCloseTo(-.1)
  expect(error.percent).toBeCloseTo(-3.5714)
  expect(calibrate(previous,base,0,1.8,{index:1,meters:1}).revisions[2].scale).toBe(current.scale)
  expect(() => calibrate(previous,base,0,1.8,{index:0,meters:1})).toThrow()
  expect(() => calibrate(previous,base,0,1.8,{index:1,meters:0})).toThrow()
  const copy = await loadArchive(await exportProject(base,saved))
  expect(readProject(copy,copy.workspace)?.revisions.at(-1)?.records).toEqual(current.records)
  const reset = changeScale(saved,base,1/current.scale)
  expect(reset.revisions.at(-1)?.records.every(r=>r.reference === undefined)).toBe(true)
  expect(reset.revisions.at(-1)?.records[1].estimate).toBe('opening')
  const invalidSource=structuredClone(saved)
  Object.assign(invalidSource.revisions[2].records[1],{estimate:'invalid'})
  expect(readProject(base,invalidSource)).toBeNull()
  const invalid = structuredClone(saved)
  invalid.revisions[2].records[1].reference!.meters = NaN
  expect(readProject(base,invalid)).toBeNull()
  base.dispose()
  copy.dispose()
}, 15_000)

it('bounds revision history, protects the original and validates saved coordinates', () => {
  let project = originalProject(demo)
  for (let i = 0; i < 36; i++) project = saveObject(project, { ...block, name: 'Box' + i })
  expect(project.revisions.length).toBe(24)
  expect(project.revisions[0].label).toBe('Original scene')
  const branch = saveObject({ ...project, cursor: 2 }, { ...block, name: 'Branch' })
  expect(branch.revisions.length).toBe(4)
  expect(readProject(demo, { ...project, cursor: -1 })).toBeNull()
  expect(readProject(demo, { ...project, revisions: [{ ...project.revisions[0], scale: Infinity }] })).toBeNull()
  expect(readProject(demo, { ...project, revisions: [{...project.revisions[0],objects:[{...block,center:[1,2,Infinity]}]}] })).toBeNull()
})
