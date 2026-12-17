import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { buildGrid, type Grid } from '../src/navigation'
import { packPiece, photoCorners, pieceOwners, restorePiece, separateMesh, validPiece } from '../src/pieces'
import { placementCheck, suggestPosition } from '../src/placement'
import { changeScale, originalProject, readProject, returnObject, saveObject } from '../src/project'
import type { Landmark, SceneData, Vec3 } from '../src/scene'
import { cropSurface, cutCounts, draftPose, fittedBox, followSurface, overlapBoxes, paintSurface,
  selectSurface, trialPosition, type Surface } from '../src/separation'
import type { Plan } from '../src/structure'

const chair:Landmark={id:'chair',name:'Chair',frame:'',terms:'',pinned:false,inferred:true,
  center:[0,.5,0],size:[.4,1,.6],yaw:0}
const room:SceneData={name:'room',source:'test',version:1,size:[5,3,4],frameCount:1,
  features:{counts:[2],width:384,focal:370},objects:[chair],queries:[]}
const plan:Plan={walls:[],openings:[],world:([u,v],h)=>[u,h,v],project:([x,,z])=>[x,z],
  width:5,depth:4,angle:0,directions:[],step:.05,floor:0,areas:['','','']}
const surface=(points:Vec3[],index:number[]=[],objects:Landmark[]=[],layout=plan):Surface=>({
  xyz:Float32Array.from(points.flat()),normals:Float32Array.from(points.flatMap(()=>[0,1,0])),index,objects,plan:layout
})

it('protects ground, vertical walls, already claimed vertices and a laptop support surface',()=>{
  const claimed:Landmark={...chair,id:'other',piece:packPiece(chair,Uint8Array.of(0,0,0,0,1,1,1))}
  const s=surface([[0,.05,0],[0,.10,.1],[0,.3,0],[0,.3,.23],[0,.4,.1],[0,.4,.2],[.1,.4,.1]],[],[claimed],
    {...plan,walls:[{kind:'wall',start:[-.5,0],end:[.5,0],length:1,axis:0,profile:[],crossings:[],frames:[]}]})
  s.normals.set([0,0,1],6)
  expect([...cropSurface(s,chair,0).mask]).toEqual([0,0,0,1,0,0,0])
  expect([...cropSurface(s,chair,0,false).mask]).toEqual([0,0,1,1,0,0,0])
  const desk=surface([[0,.7,0],[0,.77,0],...Array.from({length:12},(_,i):Vec3=>[i%2?.25:-.25,.7,i*.02])])
  const laptop:Landmark={...chair,center:[0,.8,0],size:[.4,.2,.6]}
  expect([...cropSurface(desk,laptop,.02).mask.slice(0,2)]).toEqual([0,1])
  expect([...cropSurface(desk,laptop,.02,false).mask.slice(0,2)]).toEqual([1,1])
})

it('grows a connected seat only if higher cuts disappear and leaves neighbouring islands alone',()=>{
  const vertices:Vec3[]=[],index:number[]=[]
  for(let i=0;i<14;i++) {
    vertices.push([.1,.25+i*.04,0],[.29,.25+i*.04,0])
    const a=2*i
    if(i) index.push(a-2,a-1,a,a,a-1,a+1)
  }
  vertices.push([.3,.5,.21],[.29,.5,.22],[.28,.5,.22])
  index.push(28,29,30)
  const s=surface(vertices,index)
  const original=followSurface(s,chair,.025,true,false)
  expect(cutCounts(index,s.xyz,original.mask).aboveFloor).toBe(26)
  const grown=followSurface(s,chair,.025)
  expect(grown.expanded).toBe(true)
  expect(cutCounts(index,s.xyz,grown.mask).aboveFloor).toBe(0)
  expect(selectSurface(index,grown.mask)).toMatchObject({count:28,triangles:26,islands:1})
  expect(fittedBox(s.xyz,grown.mask,chair).center[0]).toBeCloseTo(.195)
  const half=surface(vertices,index.slice(0,30))
  expect(followSurface(half,chair,.025).expanded).toBe(false)
})

it('prunes isolated vertices, keeps optional islands and permits paint only inside the protected mask',()=>{
  const s=surface([[0,.2,0],[.1,.2,0],[0,.3,.1],[.1,.3,.1],[.2,.2,0],[.2,.2,.1],[.2,.3,.1],[0,.19,0]],
    [0,1,2,1,2,3,4,5,6])
  const mask=Uint8Array.of(1,1,1,1,1,1,1,0)
  expect(selectSurface(s.index,mask)).toMatchObject({count:7,triangles:3,islands:2})
  expect(selectSurface(s.index,mask,true)).toMatchObject({count:4,triangles:2,islands:1})
  const erased=paintSurface(s.xyz,mask,mask,[.1,.2,0],.044,false)
  expect(selectSurface(s.index,erased)).toMatchObject({count:3,triangles:1,islands:1})
  expect(paintSurface(s.xyz,erased,mask,[0,.2,0],.15,true)).toEqual(mask)
  expect(mask[1]).toBe(1)
})

it('saves a sparse large-index mask and refuses overlapping, truncated or mismatched selections',()=>{
  const mask=new Uint8Array(150000)
  mask.fill(1,1200,1600);mask.fill(1,149994)
  const piece=packPiece(chair,mask)
  expect(piece.count).toBe(406)
  expect(validPiece(piece)).toBe(true)
  const item={...chair,piece,inferred:false}
  expect(new Uint8Array(pieceOwners([item],mask.length))).toEqual(mask)
  expect(validPiece({...piece,count:405})).toBe(false)
  expect(validPiece({...piece,runs:piece.runs.slice(0,-4)})).toBe(false)
  expect(validPiece({...piece,vertices:149999})).toBe(false)
  expect(validPiece({...piece,origin:[0,NaN,0]})).toBe(false)
  expect(()=>pieceOwners([item],23)).toThrow(/mismatch/)
  expect(()=>pieceOwners([item,{...item,id:'2'}],mask.length)).toThrow(/two objects/)
  expect(()=>packPiece(chair,Uint8Array.of(1,1))).toThrow(/Select/)
})

it('moves only selected vertices and retains per-corner UVs across cuts and two independent poses',()=>{
  const xyz=Float32Array.from([0,.2,0,.5,.2,0,0,.8,.5, 0,0,0,1,0,0,1,0,1, 0,.2,1,.5,.2,1,0,.8,1])
  const index=[0,1,2,1,2,3,3,4,5,6,7,8,2,1,6]
  const mask=Uint8Array.of(1,1,1,0,0,0,0,0,0)
  const second=mask.slice().reverse()
  const a={...draftPose(chair,1,1,90),piece:packPiece(chair,mask)}
  const b={...draftPose(chair,-1,0,0),id:'2',piece:packPiece(chair,second)}
  const trial=trialPosition(xyz,mask,chair,a,room.size)
  const edit=xyz.slice()
  const split=separateMesh(edit,index,[a,b])
  expect(edit.slice(0,9)).toEqual(trial.points.slice(0,9))
  expect([...edit.slice(3,6)]).toEqual([1,Math.fround(.2),.5])
  expect(edit.slice(9,18)).toEqual(xyz.slice(9,18))
  expect(edit[18]).toBe(-1)
  expect([...split.index]).toEqual([0,1,2,3,4,5,6,7,8])
  expect([...split.corners]).toEqual([0,6,9])
  const uv=Uint16Array.from({length:30},(_,i)=>i)
  expect([...photoCorners(uv,split.corners)]).toEqual([...uv.slice(0,6),...uv.slice(12,24)])
  expect(()=>photoCorners(uv.slice(0,23),split.corners)).toThrow(/Texture/)
  expect(cutCounts(index,xyz,mask)).toEqual({total:2,aboveFloor:2})
})

it('preserves the original AI box across repeated moves, metadata edits, calibration and undo',()=>{
  const fit:Landmark={...chair,center:[.122,.51,-.1],size:[.65,.89,.52]}
  const piece=packPiece(fit,Uint8Array.of(1,0,1,1),chair)
  const first={...draftPose(fit,1,0,45),piece}
  const moved=saveObject(originalProject(room),first)
  const second=draftPose(first,-1,.5,-30)
  const renamed=saveObject(saveObject(moved,second),{...second,name:'armchair'})
  expect(renamed.revisions[3].label).toMatch(/^Update/)
  const copy=readProject(room,JSON.parse(JSON.stringify(changeScale(renamed,room,2))))!
  const current=copy.revisions[copy.cursor].objects[0]
  expect(current.piece?.origin).toEqual([.244,1.02,-.2])
  expect(current.center).toEqual([-2,1.02,1])
  expect(current.yaw).toBeCloseTo(Math.PI/12)
  expect(current.piece?.runs).toBe(piece.runs)
  const reset=returnObject(copy,current)
  expect(reset.revisions.at(-1)?.objects[0]).toEqual({...chair,name:'armchair',center:[0,1,0],size:[.8,2,1.2]})
  expect(restorePiece(copy.revisions[1].objects[0])).toEqual(chair)
  expect(copy.revisions[1].objects[0].center).toEqual(first.center)
  expect(()=>saveObject(copy,{...current,id:'double'})).toThrow(/two objects/)
  const damaged=structuredClone(copy)
  damaged.revisions[1].objects[0].piece!.count=42
  expect(readProject(room,damaged)).toBeNull()
  const duplicated=structuredClone(copy)
  duplicated.revisions[4].objects.push({...current,id:'duplicate'})
  expect(readProject(room,duplicated)).toBeNull()
})

it('checks static vertices, rotated boxes and room bounds, and never proposes unobserved floor',()=>{
  const points=Float32Array.of(1,.4,.01,0,.4,0)
  const mask=Uint8Array.of(0,1)
  const target=draftPose(chair,1,0,45)
  expect(trialPosition(points,mask,chair,target,room.size)).toMatchObject({outside:false,conflict:1})
  expect(trialPosition(points,mask,chair,draftPose(chair,2.3,0,45),room.size).outside).toBe(true)
  expect(overlapBoxes(target,{...target,id:'a'})).toBe(true)
  expect(overlapBoxes(target,{...target,id:'a',inferred:true})).toBe(false)
  expect(overlapBoxes(target,{...target,id:'a',center:[1,1.7,0]})).toBe(false)
  expect(overlapBoxes(target,{...target,id:'a',center:[1.5,.5,-.5]})).toBe(false)
  const grid:Grid=buildGrid(room.size,points,room.objects)
  expect(suggestPosition({grid,room},points,plan,mask,chair,chair)).toBeUndefined()
  const compare=placementCheck(room,points,grid,plan)
  expect(compare(target,false,points,true).grid).toBe(grid)
  expect(compare(target,false,points).grid.cells).not.toEqual(grid.cells)
})

it('reopens a moved public coffee table from a ZIP, compares the simulation to the preview and restores it',()=>{
  const result=JSON.parse(execFileSync(process.execPath,['tools/evaluate_move.mjs'],{encoding:'utf8'}))
  expect(result).toMatchObject({vertices:10866,faces:20809,seamFaces:785,aboveFloor:7,
    beforeM2:8.23,afterM2:7.57,oldCenter:'unknown',restored:true})
},45000)

it('keeps the UVs of every surviving triangle on the public textured practice scan',()=>{
  const result=JSON.parse(execFileSync(process.execPath,['tools/evaluate_move.mjs',
    '--scene','release/Scan-Practice/refined.zip','--object','3'],{encoding:'utf8'}))
  expect(result).toMatchObject({uvCorners:1067478,restored:true})
  expect(result.aboveFloor).toBeGreaterThan(0)
},45000)
