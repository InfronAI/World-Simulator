import { execFileSync } from 'node:child_process'
import { BufferGeometry, BufferAttribute } from 'three'
import { expect, it } from 'vitest'
import { LocalAgent } from '../src/agent'
import { orientation } from '../src/doorMatch'
import { decodeGeometry } from '../src/geometry'
import { resolveIntent } from '../src/intent'
import { alignment, checkPair, crossing, joinRooms, testJoin, type JoinInput } from '../src/join'
import { recoverFloor } from '../src/joinFloor'
import { joinMesh } from '../src/joinMesh'
import { doorway, validLayout, zoneIndex, zoneName, type Door } from '../src/layout'
import { choosePose, readIndexes, type Estimate } from '../src/localization'
import { buildGrid, canTravel, cellAt, OBSTACLE, plan, spawnPoint, type Ground } from '../src/navigation'
import { changeScale, effectiveRoom, exportProject, originalProject, readProject } from '../src/project'
import { loadArchive, type Landmark, type Room, type Vec3 } from '../src/scene'
import { surveyRoom } from '../src/structureViews'

const door:Door={a:[-.62,0],b:[.62,0]}
const rotated:Door={a:[0,-.6],b:[0,.6]}
function fixture(name:string,center:Vec3,gate=door):JoinInput {
  const xyz:number[]=[],index:number[]=[]
  for(let j=0;j<=100;j++) for(let i=0;i<=100;i++) {
    xyz.push((i-50)*.04,0,(j-50)*.04)
    const v=j*101+i
    if(j && i) index.push(v-102,v-1,v,v,v-101,v-102)
  }
  const geometry=new BufferGeometry()
  geometry.setAttribute('position',new BufferAttribute(new Float32Array(xyz),3))
  geometry.setAttribute('color',new BufferAttribute(new Uint8Array(xyz.length).fill(128),3,true))
  geometry.setIndex(index)
  geometry.computeVertexNormals()
  const features=new Uint8Array(88)
  features.fill(8,0,32);features.fill(21,32,64)
  new Float32Array(features.buffer,64).set([...center,-center[0],center[1],-center[2]])
  const room:Room={name,version:1,size:[4,2,4],source:'synthetic',frameCount:1,
    features:{counts:[2],width:384,focal:gate===rotated?.94:.81},queries:[],
    objects:[{id:'chair',name:'Chair',frame:'',pinned:true,terms:'seat',kind:'manual',center,size:[.4,.8,.5],yaw:0}],
    meshUrl:'',indexSource:new Blob([features]),dispose(){}}
  return {name,room,geometry,scale:1,door:gate}
}
const pair=()=>joinRooms(fixture('Study',[1,.4,-1]),fixture('Living room',[-1,.4,1],rotated))
const openMesh=async(room:Room)=>decodeGeometry(await (await fetch(room.meshUrl)).arrayBuffer(),false)

it('rigidly joins thresholds by midpoint, rejects unlikely spans and never stretches a room',()=>{
  const first={a:[1,1],b:[2.25,1]} as Door
  const {angle,width,mismatch,map}=alignment(first,rotated)
  expect(angle).toBeCloseTo(Math.PI/2)
  expect(width).toBeCloseTo(1.2)
  expect(mismatch).toBeCloseTo(.05)
  expect(map(0,0)).toEqual([1.625,1])
  expect(map(-1,.5)).toEqual([2.125,2])
  expect(()=>checkPair(door,{a:[0,0],b:[0,3]})).toThrow(/door width/)
  expect(()=>checkPair(door,{a:[0,0],b:[0,0]})).toThrow(/distinct/)
})

it('uses spatially diverse agreement and rejects weak or symmetric descriptor votes',()=>{
  const pairs=Array.from({length:15},(_,i):[Vec3,Vec3]=>[[.3+i*.1,1,.4],[-.3-i*.1,1,-.4]])
  expect(orientation(pairs)).toEqual({reverse:true,count:15})
  expect(orientation(pairs.slice(0,7))).toBeUndefined()
  expect(orientation(Array(20).fill(pairs[0]))).toBeUndefined()
  expect(orientation([...pairs,...pairs.map(([a]):[Vec3,Vec3]=>[a,a])])).toBeUndefined()
})

it('keeps each original mesh intact and clips intersecting triangles to the chosen half plane',()=>{
  const {geometry}=fixture('Single room',[0,.4,-1])
  const before=geometry.attributes.position.array.slice()
  const half=joinMesh([{geometry,keep:(x,z)=>x-.12*z-.035,map:(x,y,z)=>[x,y,z]}])
  let boundary=0
  for(let i=0;i<half.xyz.length;i+=3) {
    const gap=half.xyz[i]-.12*half.xyz[i+2]-.035
    if(gap<-.000001) throw Error('Residue surface outside the cut wire')
    if(Math.abs(gap)<.000001) boundary++
  }
  expect(boundary).toBeGreaterThan(80)
  expect(half.rgba.length).toBe(4*half.xyz.length/3)
  expect(geometry.attributes.position.array).toEqual(before)
})

it('uses real floor only for an enclosed height-compatible gap and leaves a missing side empty',()=>{
  const a=fixture('a',[0,.4,0]).geometry,b=a.clone()
  const pos=b.attributes.position
  const xyz=pos.array as Float32Array
  for(let j=0;j<xyz.length;j+=3) if(Math.abs(xyz[j])<.12 && Math.abs(xyz[j+2]-.55)<.14) xyz[j+1]=-1
  const recovered=recoverFloor(a,b,door,door,1)
  expect(recovered.count).toBeGreaterThan(0)
  for(let j=0;j<xyz.length;j+=3) if(xyz[j+1]===0) xyz[j+1]=.065
  expect(recoverFloor(a,b,door,door,1).count).toBe(0)
  b.translate(0,0,5)
  expect(recoverFloor(a,b,door,door,1).count).toBe(0)
})

it('carries per-zone feature blocks, rotated landmarks and joins through GLB, ZIP, editing and scale',async()=>{
  const data=await pair()
  const room=await loadArchive(data.archive)
  const g=await openMesh(room)
  expect(g.index!.count).toBeGreaterThan(50000)
  expect(room.objects[1].center).toEqual([1,.4,1])
  expect(room.objects[1].yaw).toBeCloseTo(Math.PI/2)
  expect(room.objects.map(o=>o.zone)).toEqual(['Study','Living room'])
  expect(new Set(room.objects.map(o=>o.id)).size).toBe(2)
  expect(room.layout!.zones.map(z=>z.focal)).toEqual([.81,.94])
  const parts=readIndexes(await (room.indexSource as Blob).arrayBuffer(),room.features,room.layout!.zones)
  expect(parts.map(p=>p?.counts)).toEqual([[1],[1]])
  expect([...parts[1]!.xyz]).toEqual([1,Math.fround(.4),1])
  expect(parts[1]!.nearest(new Uint8Array(64).fill(8))[1]).toBe(0)
  const timeline=changeScale(originalProject(room),room,1.5)
  const copy=await loadArchive(await exportProject(room,timeline))
  const selected=readProject(copy,copy.workspace)!.revisions[1]
  const scaled=effectiveRoom(copy,selected.objects,selected.scale)
  expect(doorway(scaled.layout!.joins[0]).length).toBeCloseTo(1.8)
  expect(zoneName(scaled.layout,scaled.objects[0].center)).toBe('Study')
  expect(surveyRoom(room,[],g).plan.openings.some(o=>o.joined)).toBe(true)
  expect(validLayout(room.layout!,3)).toBe(false)
  expect(validLayout({...room.layout!,joins:[{...room.layout!.joins[0],from:2}]},2)).toBe(false)
  g.dispose();copy.dispose();room.dispose()
})

it('goes through the specified opening, disambiguates room names and does not spawn across a blocked door',async()=>{
  const {scene,grid,report,archive}=await pair()
  const layout=scene.layout!,start:Ground=[layout.start[0],layout.start[2]]
  expect(report.route).toBeTruthy()
  expect(canTravel(grid,[1.45,-.75],[1.45,.75])).toBe(false)
  expect(canTravel(grid,[0,-.75],[0,.75])).toBe(true)
  expect(resolveIntent(scene.objects,'go to Chair').items).toHaveLength(2)
  expect(resolveIntent(scene.objects,'go to Living room Chair').items).toEqual([scene.objects[1]])
  const agent=new LocalAgent(grid,start,scene.objects)
  expect(agent.execute({action:'go',query:'go to Living room Chair, return to start'})).toMatchObject(
    {ok:true,observation:{zone:'Study',state:'arrived',collisions:0}})
  const wall:Landmark={...scene.objects[0],center:[0,.4,0],id:'block',size:[1.5,.8,.2],kind:'obstacle'}
  const room=await loadArchive(archive),g=await openMesh(room)
  const blocked=buildGrid(scene.size,g.attributes.position.array as Float32Array,[wall,...scene.objects],layout)
  const spawn=spawnPoint(blocked,start)!
  expect(zoneIndex(layout,spawn)).toBe(0)
  expect(blocked.cells[cellAt(blocked,[0,0])]).toBe(OBSTACLE)
  expect(crossing(blocked,layout.joins[0])).toBeUndefined()
  expect(plan(blocked,spawn,[0,1])).toBeNull()
  expect(testJoin(blocked,layout).route).toBeFalsy()
  expect(new LocalAgent(blocked,spawn,scene.objects).execute({action:'go',query:'Living room Chair'})).toMatchObject({ok:false})
  g.dispose();room.dispose()
})

it('adds a third room and returns through both joins without erasing the first doorway',async()=>{
  const room=await loadArchive((await pair()).archive),geometry=await openMesh(room)
  const first={room,geometry,name:'Group',door:{a:[-.6,1.72],b:[.6,1.72]} as Door,scale:1}
  const next=fixture('Balcony',[0,.4,1])
  const {grid,scene}=await joinRooms(first,next)
  expect(scene.layout!.joins.map(j=>j.from)).toEqual([0,1])
  expect(scene.objects.map(o=>o.zone)).toEqual(['Study','Living room','Balcony'])
  const [x,,z]=scene.layout!.start
  const agent=new LocalAgent(grid,[x,z],scene.objects)
  expect(agent.execute({action:'go',query:'go to Balcony Chair, go to Living room Chair, return to start'})).toMatchObject(
    {ok:true,observation:{zone:'Study',state:'arrived',collisions:0}})
  await expect(joinRooms({...first,door:{a:first.door.b,b:first.door.a}},next)).rejects.toThrow(/existing doorway/)
  geometry.dispose();room.dispose()
})

it('declines similar-strength conflicting camera poses instead of picking an arbitrary room',()=>{
  const pose:Estimate={position:[0,1,0],forward:[1,0,0],up:[0,1,0],aspect:1,verticalFov:50,error:1,
    matches:45,inliers:30,confidence:'Fair'}
  expect(()=>choosePose([pose,{...pose,position:[3,1,0]}])).toThrow(/Multiple regions/)
  expect(choosePose([pose,{...pose,inliers:14,position:[3,1,0]}])).toBe(pose)
})

it('benchmarks the public split against its three held-out photographs and crosses the seam twice',()=>{
  const report=JSON.parse(execFileSync(process.execPath,['tools/evaluate_join.mjs'],{encoding:'utf-8'}))
  expect(report).toMatchObject({zones:2,passage:true,roundtrip:true,mission:{collisions:0,transitions:2}})
  expect(report.restored).toBeGreaterThan(0)
  expect(report.paired).toBeGreaterThan(20)
  expect(report.photos.map((p:{zone:string})=>p.zone)).toEqual(['Dining area','Living room','Dining area'])
},40000)
