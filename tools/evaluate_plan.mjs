// Use the same observed mesh, camera intrinsics and inflated collision grid
// as the workbench. Do not print scene names, photographs or coordinates.
import { runtimeScene } from './scene-runtime.mjs'
import { decodeGeometry } from '../src/geometry.ts'
import { surveyRoom, passage } from '../src/structureViews.ts'
import { spanEstimate } from '../src/structure.ts'
import { placementCheck, trialBarrier } from '../src/placement.ts'
import { readViewpoints } from '../src/viewpoints.ts'
import { buildGrid } from '../src/navigation.ts'

async function evaluate(path,trial) {
  const {room,mesh,scale}=await runtimeScene(path)
  const geometry=await decodeGeometry(mesh,true,scale,true,room.objects)
  try {
    const xyz=geometry.attributes.position.array
    const shots=room.survey?readViewpoints(JSON.parse(await room.survey.text()),room.capture.registered,scale):[]
    const {plan}=surveyRoom(room,shots,geometry)
    const grid=buildGrid(room.size,xyz,room.objects,room.layout)
    const walls=plan.walls.filter(s=>s.kind==='wall').length
    const check=trial?placementCheck(room,xyz,grid,plan):undefined
    function obstacle(o) {
      if (!check || o.kind!=='opening') return
      const block=trialBarrier(spanEstimate(plan,o))
      const result=check(block)
      return {widthM:block.size[0],localPassage:!!passage(plan,o,result.grid),
        startBlocked:result.blocked,beforeM2:result.origin?+result.oldArea.toFixed(4):null,
        afterM2:result.origin?+result.newArea.toFixed(4):null}
    }
    return {scale,frames:shots.length,cellM:+plan.step.toFixed(4),floorM2:+plan.floor.toFixed(2),
      axesDeg:plan.directions.map(n=>+(n*180/Math.PI).toFixed(2)),walls,uprights:plan.walls.length-walls,
      openings:plan.openings.map(o=>({kind:o.kind,spanM:+o.length.toFixed(3),
        crossings:o.crossings.map(run=>run+1),views:o.frames,localPassage:o.kind==='opening'?!!passage(plan,o,grid):null,
        trial:obstacle(o)}))}
  } finally { geometry.dispose() }
}

const paths=process.argv.slice(2)
const trial=paths[0]==='--trial'
if (trial) paths.shift()
try {
  for (const path of paths.length?paths:['release/World-Simulator-Sample.zip','release/Scan-Practice/refined.zip']) {
    console.log(JSON.stringify(await evaluate(path,trial)))
  }
} catch(error) {
  console.error(error.message)
  process.exitCode=1
}
