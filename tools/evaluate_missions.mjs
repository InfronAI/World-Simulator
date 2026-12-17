// Same start, grid, intended targets and manual input on each run. The second
// pass supplies scripted user decisions when requested. No scene is written.
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LocalAgent } from '../src/agent.ts'
import { CELL, center, OPEN, UNKNOWN } from '../src/navigation.ts'
import { doorway } from '../src/layout.ts'
import { navigationScene } from './scene-runtime.mjs'

const examples = [
  {query:'go to Living room Two-seat sofa, go to Dining area Dining table, return to start'},
  {query:'Living room Coffee table, Dining area Dining chair, return to start', decisions:{2:'Dining chair 02'}},
  {query:'Living room Two-seat sofa, Dining area Glass bookcase, return to start', decisions:{2:null}},
  {query:'Living room Two-seat sofa, Dining area Dining table, return to start', gap:true, decisions:{2:null}},
  {query:'Living room Coffee table, Dining area Dining table, return to start', takeover:true},
  {query:'Living room Coffee table, Dining area Dining chair, return to start', takeover:true, decisions:{2:'Dining chair 06'}},
]

async function practice() {
  try { return await navigationScene('release/World-Simulator-Rooms.zip') }
  catch (error) { if (error.code!=='ENOENT') throw error }
  const folder = await mkdtemp(join(tmpdir(),'simulation-rooms-'))
  try {
    const file = join(folder,'rooms.zip')
    execFileSync(process.execPath,['tools/evaluate_join.mjs','--write',file])
    return await navigationScene(file)
  } finally { await rm(folder,{recursive:true,force:true}) }
}

function simulateGap(grid) {
  if (!grid.layout) throw Error('Simulation of the threshold deficit map requires a multi-room scenario.')
  const cut = doorway(grid.layout.joins[0])
  const cells = grid.cells.slice()
  for (let i=0;i<cells.length;i++) {
    if (cells[i]!==OPEN) continue
    const p = center(grid,i)
    if (Math.abs(cut.side(...p))<=CELL*1.5 && Math.abs(cut.along(...p))<=cut.length/2+CELL) cells[i]=UNKNOWN
  }
  return {...grid,cells}
}

function run(grid,origin,objects,{query,takeover,decisions},assisted) {
  const agent = new LocalAgent(grid,origin,objects)
  const picks = {}
  let answer = agent.execute({action:'navigate',query})
  while (!answer.ok && assisted && Object.hasOwn(decisions??{},answer.stop)) {
    const n = answer.stop
    if (Object.hasOwn(picks,n)) throw Error('Unable to execute '+n+' Station selection, please check the target and ground.')
    const value = decisions[n]
    if (value===null && answer.canSkip) picks[n]=null
    else {
      const matches = answer.choices.filter(o=>o.id===value || o.name===value)
      if (matches.length!==1 || matches[0].legLength===null) throw Error('Please specify the only available candidate name or number.')
      picks[n] = matches[0].id
    }
    answer = agent.execute({action:'navigate',query,decisions:picks})
  }
  const report = (status) => {
    const s=agent.observe()
    return {status,metres:s.traveled,collisions:s.collisions,takeovers:s.takeovers,decisions:Object.keys(picks).length,
      skipped:s.mission?.skipped??[],returned:s.state==='arrived' && s.position.every((v,i)=>Math.abs(v-origin[i])<.0001)
        && Math.abs(s.yaw-Math.PI)<.0001}
  }
  if (!answer.ok) return report(answer.code)
  if (takeover) {
    // Identical steering and translation on the two runs when a route starts.
    agent.execute({action:'step',ticks:8})
    if (agent.observe().state!=='moving') throw Error('The route is too short to simulate the takeover.')
    agent.execute({action:'drive',direction:'left',ticks:8})
    agent.execute({action:'drive',direction:'forward',ticks:3})
    if (!assisted) return report('interrupted')
    if (!agent.execute({action:'recover'}).ok) return report('blocked')
  }
  for (let n=0;n<10 && agent.observe().state==='moving';n++) agent.execute({action:'step',ticks:3600})
  const state=agent.observe()
  if (state.state!=='arrived') return report(state.state==='moving'?'timeout':'blocked')
  return report(state.mission.skipped.length?'partial':'success')
}

function summary(results) {
  const sum = key => results.reduce((total,r)=>total+r[key],0)
  const success = results.filter(r=>r.status==='success').length
  return {tasks:results.length,success,rate:+(success/results.length).toFixed(4),
    partial:results.filter(r=>r.status==='partial').length,metres:+sum('metres').toFixed(4),
    takeovers:sum('takeovers'),decisions:sum('decisions'),collisions:sum('collisions')}
}

try {
  const args=process.argv.slice(2)
  if (args.length!==0 && args.length!==2) throw Error('Usage  npm run eval:missions -- Scene.zip Tasks.json')
  const cases = args.length ? JSON.parse(await readFile(args[1],'utf8')) : examples
  if (!Array.isArray(cases) || !cases.length || cases.length>100) throw Error('Please 1 to 100 Simulation task.')
  const {grid,origin,room}=await (args.length ? navigationScene(args[0]) : practice())
  if (!origin) throw Error('No simulation starting point available.')
  const results = cases.map(c=>{
    const map = c.gap ? simulateGap(grid) : grid
    const pass = (assisted) => run(map,origin,room.objects,c,assisted)
    return {...c,direct:pass(false),guided:pass(true)}
  })
  console.log(JSON.stringify({direct:summary(results.map(r=>r.direct)),guided:summary(results.map(r=>r.guided)),results}))
} catch(error) {
  console.error(error.message)
  process.exitCode=1
}
