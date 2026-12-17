// Exercise the same crop, placement, ZIP writer/reader, texture and occupancy
// grid as the workbench. No photographs, object names or positions are logged.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { zipSync } from 'fflate'
import { demoFiles } from './demo-scene.mjs'
import { loadArchive, distance } from '../src/scene.ts'
import { decodeGeometry } from '../src/geometry.ts'
import { photoGeometry } from '../src/texture.ts'
import { packPiece } from '../src/pieces.ts'
import { fittedBox, followSurface, selectSurface, trialPosition } from '../src/separation.ts'
import { surveyRoom } from '../src/structureViews.ts'
import { readViewpoints } from '../src/viewpoints.ts'
import { buildGrid, cellAt, OBSTACLE, reachableCells, CELL, OPEN, BUFFER } from '../src/navigation.ts'
import { placementCheck,suggestPosition } from '../src/placement.ts'
import { originalProject, effectiveRoom, exportProject, readProject, saveObject, returnObject } from '../src/project.ts'

const open=async(room,objects)=>decodeGeometry(await (await fetch(room.meshUrl)).arrayBuffer(),true,1,true,objects)
const area=n=>+n.toFixed(4)
const same=(a,b)=>Buffer.from(a.buffer,a.byteOffset,a.byteLength).equals(Buffer.from(b.buffer,b.byteOffset,b.byteLength))
async function evaluate(scene,id) {
  const base=await loadArchive(new Blob([scene?await readFile(scene):zipSync(demoFiles(),{level:0})]))
  const item=base.objects.find(o=>o.id===id)
  if (!item) throw Error('The original scene doesn’t have this object number')
  const shots=base.survey?readViewpoints(JSON.parse(await base.survey.text()),base.capture.registered,1):[]
  const g=await open(base,[])
  let copy,edited,photo,restored
  try {
    const {plan}=surveyRoom(base,shots,g)
    const xyz=g.attributes.position.array,normals=g.attributes.normal.array,index=g.index.array
    const surface={xyz,normals,index,objects:base.objects,plan}
    const {mask,expanded}=followSurface(surface,item,.025)
    const {selected,count,triangles}=selectSurface(index,mask)
    if(!triangles) throw Error('There is no continuous grid in this box, please correct the selection on the workstation.')
    const source=fittedBox(xyz,selected,item)
    const grid=buildGrid(base.size,xyz,base.objects)
    const found=suggestPosition({grid,room:base},xyz,plan,selected,source,source)
    if(!found) throw Error('Do not have a valid landing location, choose the landing furniture or manual test the workstation.')
    const target={...found.target,inferred:false,piece:packPiece(source,selected,item)}
    const trial=trialPosition(xyz,selected,source,target,base.size)
    const preview=placementCheck(base,xyz,grid,plan)(target,false,trial.points)
    assert.equal(preview.blocked,false)
    const timeline=saveObject(originalProject(base),target)
    copy=await loadArchive(await exportProject(base,timeline))
    const reopened=readProject(copy,copy.workspace)
    assert(reopened)
    const revision=reopened.revisions[reopened.cursor]
    const room=effectiveRoom(copy,revision.objects,revision.scale)
    edited=await open(room,room.objects)
    const points=edited.attributes.position.array
    assert(same(points,trial.points),'Try different coordinates from the export')
    let unchanged=0,moved=0,mixed=0,aboveFloor=0
    for(let i=0;i<selected.length;i++) {
      const changed=[0,1,2].some(k=>xyz[3*i+k]!==points[3*i+k])
      if (selected[i]) {assert(xyz[3*i+1]>=.075);if(changed) moved++}
      else if(!changed) unchanged++
    }
    assert.equal(unchanged+count,selected.length)
    assert.equal(count,moved)
    for (let i=0;i<index.length;i+=3) {
      const a=index[i],b=index[i+1],c=index[i+2]
      if(selected[a]===selected[b] && selected[b]===selected[c]) continue
      mixed++
      if(Math.max(xyz[3*a+1],xyz[3*b+1],xyz[3*c+1])>=.14) aboveFloor++
    }
    assert.equal(edited.index.count,index.length-3*mixed)
    for (let i=0;i<edited.index.count;i+=3) {
      const ids=edited.index.array
      assert(selected[ids[i]]===selected[ids[i+1]] && selected[ids[i+1]]===selected[ids[i+2]])
    }
    if(copy.atlas) {
      const uv=new Uint16Array(await copy.atlas.uv.arrayBuffer())
      photo=photoGeometry(edited,uv)
      assert.equal(photo.attributes.uv.count,edited.index.count)
      const result=photo.attributes.uv.array, offsets=edited.userData.photoCorners
      for(let i=0;i<result.length;i++) assert.equal(result[i],uv[2*offsets[Math.floor(i/6)]+i%6])
    }
    const now=buildGrid(room.size,points,room.objects)
    assert(same(now.cells,preview.grid.cells),'Export Simulation Grid Different')
    const origin=preview.origin
    const after=reachableCells(now,origin).reduce((s,n)=>s+n,0)*CELL**2
    assert.equal(area(after),area(found.area))
    const at=p=>cellAt(now,[p[0],p[2]])
    assert.equal(now.cells[at(target.center)],OBSTACLE)
    const doors=surveyRoom(room,shots,edited).plan.openings
    assert.deepEqual(doors.map(o=>o.frames),plan.openings.map(o=>o.frames))
    const reset=returnObject(reopened,target)
    const original=reset.revisions[reset.cursor].objects
    restored=await open(copy,original)
    assert(same(restored.attributes.position.array,xyz),'Not fully restored to vertex')
    assert(same(restored.index.array,index),'The triangle is not fully restored')
    assert(same(buildGrid(room.size,restored.attributes.position.array,original).cells,grid.cells),'The grid is not fully restored')
    const cell=now.cells[at(source.center)]
    return {expanded,vertices:count,faces:triangles,unmoved:unchanged,seamFaces:mixed,aboveFloor,
      shiftM:+distance(source.center,target.center).toFixed(3),yawDelta:found.turn,
      beforeM2:area(preview.oldArea),afterM2:area(after),closed:found.closed,
      oldCenter:cell===OBSTACLE?'obstacle':cell===OPEN?'open':cell===BUFFER?'buffer':'unknown',
      witnesses:doors.map(o=>o.frames?.length??0),
      openings:doors.length,uvCorners:photo?.attributes.uv.count??0,restored:true}
  } finally {
    for(const r of [g,photo,edited,restored,copy,base]) r?.dispose()
  }
}

try {
  const {values}=parseArgs({options:{scene:{type:'string'},
    object:{type:'string',default:'1'}}})
  console.log(JSON.stringify(await evaluate(values.scene,values.object)))
} catch(error) {
  console.error(error.message.slice(0,200))
  process.exitCode=1
}
