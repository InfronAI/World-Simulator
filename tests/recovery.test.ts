import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { LocalAgent } from '../src/agent'
import { inspectFloor, inspectTarget } from '../src/coverage'
import { planMission } from '../src/mission'
import { approachObject, center, cellAt, OPEN, UNKNOWN, type Grid } from '../src/navigation'
import type { Landmark } from '../src/scene'

function fixture() {
  const grid: Grid = {rows:64, columns:148, cells:new Uint8Array(64*148).fill(OPEN)}
  const origin = center(grid,32*148+27)
  const targets = [-1.15, -.5, 2.5].map((x,i):Landmark => ({
    id:'o'+i, name:i===0?'Desk':'Chair', zone:i===2?'Bedroom':'Living room', terms:'', center:[x,.25,0],
    size:[.2,.5,.2], yaw:0, pinned:false, frame:'',
  }))
  const wall = (value:number) => {
    for (let i=0;i<grid.rows;i++) grid.cells[i*grid.columns+80]=value
  }
  const agent = new LocalAgent(grid,origin,targets)
  return {agent,grid,origin,targets,wall}
}
const query = 'go to Desk, go to Chair, return to start'
const selected = {2:'o2'}
const start = {action:'navigate',query,decisions:selected}
const finish = {action:'step',ticks:1600}

it('shows planned segment lengths from the previous stop and binds identical names by ID',()=>{
  const {agent,grid,origin,targets} = fixture()
  const problem = planMission(grid,origin,targets,query)
  const mission = planMission(grid,origin,targets,query,selected)
  if (problem.ok || !mission.ok) throw Error('One object is expected to be selected first')
  expect(problem.distances![1]).toBeCloseTo(mission.legs[1].length,6)
  expect(agent.execute({action:'go',query})).toMatchObject({ok:false,stop:2,code:'ambiguous',
    choices:[{zone:'Living room'},{zone:'Bedroom'}],observation:{state:'idle',traveled:0}})
  expect(agent.execute({...start,action:'go'})).toMatchObject({ok:true,route:{skipped:[],
    stops:[{id:'o0'},{id:'o2',zone:'Bedroom'},{id:'$home'}]},observation:{state:'arrived',takeovers:0,collisions:0}})
})

it('never auto-selects the only reachable candidate or crosses unknown cells to finish a task',()=>{
  const {agent,wall}=fixture()
  wall(UNKNOWN)
  expect(agent.execute({action:'plan',query})).toMatchObject({ok:false,choices:[
    {legLength:expect.any(Number)},{legLength:null}]})
  expect(agent.execute(start)).toMatchObject({ok:false,code:'unreachable',canSkip:true,observation:{traveled:0}})
  expect(agent.execute({...start,action:'go',decisions:{2:null}})).toMatchObject({ok:true,
    route:{skipped:[2]},observation:{state:'arrived',mission:{stops:['Living room · Desk','Start'],skipped:[2]},collisions:0}})
})

it('highlights only sightlines in reachable observation regions and leaves the original floor intact',()=>{
  const {grid,targets,agent,wall}=fixture()
  wall(UNKNOWN)
  const original = grid.cells.slice()
  const report = inspectFloor(grid)
  const visible = new Uint8Array(grid.cells.length)
  const result = inspectTarget(grid,report,targets[2],visible)
  expect(result.regions).toEqual([2])
  expect(agent.execute(start)).toMatchObject({ok:false,blocked:{id:'o2',regions:[2]}})
  expect(visible.some(Boolean)).toBe(true)
  expect(visible.every((v,i)=>!v || report.groups[i]===report.regions[1].id && grid.cells[i]===OPEN)).toBe(true)
  expect(approachObject(grid,report.regions[1].start,targets[2])).toBeTruthy()
  expect(grid.cells).toEqual(original)
})

it('rejects invalid decisions, stale IDs, empty plans and attempts to skip the return leg',()=>{
  const {agent}=fixture()
  for(const decisions of [[],null,'',{'0':null},{'1':'o2'},{'2':true},{'2':'unknown'},{'3':null},{1:null,2:null}]) {
    expect(agent.execute({...start,decisions})).toMatchObject({ok:false,observation:{state:'idle',traveled:0}})
  }
  expect(agent.execute({...start,query:'go to Fridge, return to start',decisions:{}})).toMatchObject({ok:false,canSkip:false,code:'missing'})
  expect(agent.execute({...start,query:'Desk, Fridge, Chair, return to start',decisions:{2:null,3:'o2'}})).toMatchObject({
    ok:true,route:{skipped:[2],stops:[{id:'o0'},{id:'o2'},{id:'$home'}]}})
})

it('continues from a changed pose after taking over during a dwell and keeps the first home pose',()=>{
  const {agent,origin}=fixture()
  agent.robot.stats.yaw=.42
  agent.execute(start)
  for(let i=0;i<500 && !agent.observe().mission?.observing;i++) agent.execute({action:'step'})
  expect(agent.observe().mission?.observing).toBe(true)
  agent.execute({action:'pause'})
  agent.execute({action:'drive',direction:'left',ticks:12})
  agent.execute({action:'drive',direction:'forward',ticks:14})
  const after=agent.observe()
  expect(after).toMatchObject({state:'idle',takeovers:1,recovery:{index:1}})
  expect(agent.execute({action:'plan',query:'Objects not found'})).toMatchObject({ok:false})
  expect(agent.execute({action:'recover'})).toMatchObject({ok:true,observation:{
    goal:'Chair',mission:{index:1},position:after.position,traveled:after.traveled}})
  expect(agent.robot.stats.goal?.id).toBe('o2')
  expect(agent.robot.route[0]).toEqual(agent.robot.stats.position)
  agent.execute(finish)
  expect(agent.robot.stats).toMatchObject({state:'arrived',position:origin,yaw:.42,takeovers:1,collisions:0})
  expect(agent.execute({action:'recover'})).toMatchObject({ok:false})
})

it('validates every pending destination before moving, and retries only on explicit request',()=>{
  const {agent,wall}=fixture()
  agent.execute(start)
  agent.execute({action:'step',ticks:20})
  agent.execute({action:'drive',direction:'left',ticks:2})
  const position=agent.observe().position
  wall(UNKNOWN)
  expect(agent.execute({action:'recover'})).toMatchObject({ok:false,observation:{recovery:{index:0}}})
  wall(OPEN)
  expect(agent.execute(finish)).toMatchObject({observation:{position,state:'idle'}})
  agent.execute({action:'recover'})
  agent.execute({action:'drive',direction:'right'})
  expect(agent.observe().takeovers).toBe(2)
  agent.execute({action:'stop'})
  expect(agent.execute({action:'recover'})).toMatchObject({ok:false})
  expect(agent.execute({action:'reset'})).toMatchObject({observation:{takeovers:0}})
})

it('stops at a newly blocked path and replans around the obstacle without inventing a takeover',()=>{
  const {agent,grid,origin}=fixture()
  agent.execute(start)
  const target = agent.robot.route.at(-1)!
  grid.cells[cellAt(grid,[(origin[0]+target[0])/2,(origin[1]+target[1])/2])] = UNKNOWN
  agent.execute(finish)
  expect(agent.observe()).toMatchObject({state:'blocked',collisions:1,takeovers:0,recovery:{index:0}})
  expect(agent.execute({action:'recover'})).toMatchObject({ok:true})
  agent.execute(finish)
  expect(agent.robot.stats).toMatchObject({state:'arrived',position:origin,collisions:1,takeovers:0})
})

it('counts partial runs separately from fully completed multi-room missions',()=>{
  const report = JSON.parse(execFileSync(process.execPath,['tools/evaluate_missions.mjs'],{encoding:'utf8'}))
  expect(report.direct).toMatchObject({tasks:6,success:1,collisions:0})
  expect(report.guided).toMatchObject({tasks:6,success:4,partial:2,takeovers:2,collisions:0})
  expect(report.results[3]).toMatchObject({gap:true,direct:{status:'unreachable',metres:0},guided:{status:'partial',skipped:[2]}})
  for (const row of report.results) expect(row.guided.returned).toBe(true)
},40000)
