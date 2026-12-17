import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { LocalAgent } from '../src/agent'
import { decodeGeometry } from '../src/geometry'
import { planMission, stops } from '../src/mission'
import { buildGrid, canTravel, center, OPEN, OBSTACLE, spawnPoint, type Grid } from '../src/navigation'
import { changeScale, exportProject, originalProject, saveObject } from '../src/project'
import { loadArchive, type Landmark, type SceneData } from '../src/scene'

const room: SceneData = JSON.parse(readFileSync('public/scenes/sunroom/scene.json','utf8'))
const geometry = await decodeGeometry(new Uint8Array(readFileSync('public/scenes/sunroom/room.glb')).buffer, false)
const grid = buildGrid(room.size, geometry.attributes.position.array as Float32Array, room.objects)
geometry.dispose()
const start = spawnPoint(grid,[0,.25])!
const example = 'first go to Coffee table, then go to window sofa, return to start.'
const create = () => new LocalAgent(grid,start,room.objects)

it('preflights all legs, returns to the original pose, and stops for observation at each goal', () => {
  expect(stops(example)).toEqual(['go to Coffee table','go to window sofa','return to start'])
  expect(stops('first go to the guitar then go to the TV then return')).toHaveLength(3)
  const result = planMission(grid,start,room.objects,example)
  if (!result.ok) throw Error(result.message)
  expect(result.legs.map(l => l.goal.name)).toEqual(['Coffee table','Armchair 02','Start'])
  for (const {route} of result.legs) expect(route.slice(1).every((p,i) => canTravel(grid,route[i],p))).toBe(true)
  const runner = create()
  const yaw = runner.robot.stats.yaw
  runner.robot.follow(result.legs)
  const stopsSeen = new Set<string>()
  for (let i=0;i<1200 && runner.robot.stats.state === 'moving';i++) {
    runner.robot.tick(1/60)
    if (runner.robot.stats.mission?.observing) stopsSeen.add(runner.robot.stats.goal!.name)
  }
  expect([...stopsSeen]).toEqual(['Coffee table','Armchair 02'])
  expect(runner.robot.stats).toMatchObject({ position:start, yaw, state:'arrived', collisions:0, remaining:0 })
  expect(runner.robot.stats.traveled).toBeCloseTo(result.length,5)
})

it('keeps the car stationary if a later target is ambiguous, absent or unreachable', () => {
  const runner = create()
  expect(runner.execute({ action:'go', query:'go to Coffee table, go to sofa' })).toMatchObject({ ok:false, stop:2 })
  expect(runner.execute({ action:'navigate', query:'TV → Fridge' })).toMatchObject({ ok:false, stop:2 })
  expect(runner.observe().state).toBe('idle')
  expect(runner.robot.stats.position).toEqual(start)
  const g: Grid = { rows:40, columns:120, cells:new Uint8Array(4800).fill(OPEN) }
  for(let i=0;i<40;i++) g.cells[i*120+64] = OBSTACLE
  const objects = [-2,2].map((x,i):Landmark => ({ id:'test'+i, name:'Target'+i, terms:'Tag', center:[x,.25,0],
    size:[.2,.5,.2], yaw:0, pinned:false, frame:'' }))
  expect(planMission(g,center(g,19*120+44),objects,'Target0, Target1')).toMatchObject({ok:false,index:1})
})

it('pauses including dwell time, resumes and lets manual motion cancel the remaining legs', () => {
  const runner=create()
  runner.execute({action:'navigate',query:example})
  for (let i=0; i<400 && !runner.robot.stats.mission?.observing; i++) runner.execute({action:'step'})
  expect(runner.robot.stats.mission?.observing).toBe(true)
  runner.execute({action:'pause'})
  const pose = runner.observe().position
  runner.execute({action:'step',ticks:100})
  expect(runner.observe()).toMatchObject({position:pose, state:'paused', mission:{index:0}})
  runner.execute({action:'resume'})
  runner.execute({action:'step',ticks:64})
  expect(runner.robot.stats.mission?.index).toBe(1)
  runner.execute({action:'drive', direction:'left',ticks:25})
  expect(runner.robot.stats.mission).toBeUndefined()
  expect(runner.observe().state).toBe('idle')
  runner.execute({action:'reset'})
  expect(runner.observe()).toEqual(create().observe())
  expect(() => runner.execute({action:'step',ticks:-1})).toThrow()
  expect(() => runner.execute({action:'drive',direction:'jump'})).toThrow()
})

it('reads local JSON lines, preserves request IDs, and recovers from a malformed line', () => {
  const json = (item:object) => JSON.stringify(item)
  const stdin = [json({id:1,action:'find',query:'window sofa'}),'malformed',
    json({id:'final',action:'go',query:example})].join('\n')
  const results = execFileSync(process.execPath,['tools/agent.mjs','--stdio'],{input:stdin,encoding:'utf8'})
    .trim().split('\n').map(row => JSON.parse(row))
  expect(results).toHaveLength(3)
  expect(results[0]).toMatchObject({id:1,ok:true,items:[{name:'Armchair 02'}]})
  expect(results[1].ok).toBe(false)
  expect(results[2]).toMatchObject({id:'final',ok:true,observation:{state:'arrived',collisions:0}})
})

it('drives a round trip on the two-pass scene and excludes that scene from localization evaluation', () => {
  const run = execFileSync(process.execPath, ['tools/agent.mjs','--scene','rescan','--go',
    'go to TV, go to Table, return to start'], {encoding:'utf8'})
  const result = JSON.parse(run)
  expect(result).toMatchObject({ ok:true, observation:{ state:'arrived', collisions:0 } })
  expect(result.route.stops.map((s: {name:string}) => s.name)).toEqual(['TV','Table','Start'])
  expect(result.route.length).toBeCloseTo(5.3454,3)
  expect(result.observation.traveled).toBe(result.route.length)
  expect(() => execFileSync(process.execPath,['tools/evaluate.mjs','unused','--sample',
    'src/guide/data/room-rescan.zip'], {stdio:'pipe'})).toThrow(/64-frame --sample/)
}, 15_000)

it('uses the saved scale and obstacles for both agent and navigation evaluation', async () => {
  const folder = mkdtempSync(join(tmpdir(),'world-copy-'))
  const path = join(folder,'copy.zip')
  const source = await loadArchive(new Blob([new Uint8Array(readFileSync('src/guide/data/room-reference.zip'))]))
  try {
    const scaled = changeScale(originalProject(source),source,1.1)
    const blocked = saveObject(scaled, { id:'cover', name:'Closed area', terms:'', pinned:false, kind:'obstacle',
      center:[0,.1,0], size:[20,.2,20], yaw:0, frame:'' })
    writeFileSync(path,new Uint8Array(await (await exportProject(source,blocked)).arrayBuffer()))
    const check = (...args:string[]) => JSON.parse(execFileSync(process.execPath,args,{encoding:'utf8'}))
    expect(check('tools/agent.mjs','--scene',path,'--floor')).toMatchObject({
      scene:{ scale:1.1, objects:source.objects.length+1 }, floor:{ area:0, regions:[] } })
    const report = check('tools/evaluate_navigation.mjs',path)
    expect(report).toMatchObject({ scale:1.1, openArea:0, connectedArea:0, regions:0, accessible:[] })
    expect(()=>check('tools/evaluate_navigation.mjs','--compare',path,path)).toThrow(/with camera poses/)
    expect(report.blocked).toContain('Closed area')
  } finally {
    source.dispose()
    rmSync(folder,{recursive:true,force:true})
  }
}, 15_000)
