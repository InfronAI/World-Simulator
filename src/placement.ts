import { overlapBoxes, spaces, trialPosition } from './separation.ts'
import { buildGrid, CELL, clear, reachableCells, spawnPoint, type Grid } from './navigation.ts'
import type { Distance, Landmark, Room } from './scene'
import type { Plan } from './structure'
import { passage } from './structureViews.ts'

// Horizontal dimensions match the editable form precision. Leave 10 cm
// at each wall end, so neither edge admits the simulated robot.
export function trialBarrier({start:a,end:b}:Distance):Landmark {
  const dx=b[0]-a[0],dz=b[2]-a[2]
  return {id:'local-'+crypto.randomUUID(),kind:'obstacle',name:'Virtual obstacle',pinned:true,frame:'',terms:'',
    center:[+((a[0]+b[0])/2).toFixed(4),.35,+((a[2]+b[2])/2).toFixed(4)],
    size:[+(Math.hypot(dx,dz)-.2).toFixed(4),.7,.3],
    yaw:+(-Math.atan2(dz,dx)*180/Math.PI).toFixed(3)*Math.PI/180}
}

// Re-run collisions from the original scan. Removing an existing box from
// a raster alone could erase an overlapping object or a measured surface.
export function placementCheck(room:Pick<Room,'size'|'objects'|'capture'|'layout'>,xyz:Float32Array,grid:Grid,plan:Plan) {
  const prefer=room.layout?.start??room.capture?.start
  const origin=spawnPoint(grid,prefer?[prefer[0],prefer[2]]:[0,.25])
  const before=reachableCells(grid,origin)
  const doors=plan.openings.filter(o=>o.kind==='opening')
  const open=doors.map(o=>!!passage(plan,o,grid))
  return (item:Landmark,remove=false,positions:Float32Array=xyz,unchanged=false)=>{
    const objects=room.objects.filter(o=>o.id!==item.id)
    if (!remove) objects.push({...item,inferred:false})
    const next=unchanged?grid:buildGrid(room.size,positions,objects,room.layout)
    const after=reachableCells(next,origin)
    let same=0,lost=0,gained=0
    for(let i=0;i<before.length;i++) {
      if(before[i] && after[i]) same++
      else if (before[i]) lost++
      else if (after[i]) gained++
    }
    const area=CELL**2
    return {grid:next,before,after,origin,blocked:!!origin && !clear(next,origin),
      oldArea:(same+lost)*area,newArea:(same+gained)*area,lost:lost*area,gained:gained*area,
      doors:doors.map((o,i)=>({before:open[i],after:!!passage(plan,o,next)}))}
  }
}

// Rank a small, spatially separated set with the same collision rules as
// saving. First preserve locally passable openings, then reachable floor.
export function suggestPosition(survey:{room:Pick<Room,'size'|'objects'|'capture'|'layout'>;grid:Grid},xyz:Float32Array,
  plan:Plan,selected:Uint8Array,item:Landmark,draft:Landmark) {
  const {grid,room}=survey
  const compare=placementCheck(room,xyz,grid,plan)
  let best:{target:Landmark;area:number;closed:number;turn:number}|undefined
  for (const turn of [0,45,-45,90]) {
    const pose={...draft,yaw:draft.yaw+turn*Math.PI/180}
    const options=spaces(grid,xyz,selected,item,pose,room.layout?.start??room.capture?.start)
    for (const [x,z] of options) {
      const target:Landmark={...pose,center:[x,item.center[1],z]}
      if(room.objects.some(o=>overlapBoxes(target,o))) continue
      const trial=trialPosition(xyz,selected,item,target,room.size)
      if(trial.conflict || trial.outside) continue
      const change=compare(target,false,trial.points)
      if(change.blocked) continue
      const closed=change.doors.filter(d=>d.before && !d.after).length
      if(!best || closed<best.closed || closed===best.closed && change.newArea>best.area) {
        best={target,area:change.newArea,closed,turn}
      }
    }
  }
  return best
}
