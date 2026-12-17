import { DoubleSide, Ray, Vector3, type BufferGeometry } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { buildGrid, CELL, clear, reachableCells, spawnPoint, UNKNOWN, type Grid, type Ground } from './navigation.ts'
import { decodeGeometry } from './geometry.ts'
import { effectiveRoom, originalProject, returnObject, saveObject, type Revision } from './project.ts'
import { readViewpoints, type Viewpoint } from './viewpoints.ts'
import type { Room, Vec3 } from './scene'
import { selectSurface, followSurface, fittedBox } from './separation.ts'
import { surveyRoom } from './structureViews.ts'
import { suggestPosition } from './placement.ts'
import { packPiece } from './pieces.ts'

export interface Source { base:Room; revision:Revision }
type Snapshot = { grid:Grid; room:Room; geometry:BufferGeometry; xyz:Float32Array }
export const SAME=1, EARLIER=2, LATER=3, CONFLICT=4
const round = (x:number) => +x.toFixed(4)

// Only compare a rescan to its own base. Matching object names or dimensions
// alone are not evidence that two scans share a coordinate frame.
export function sharedViews(before:Viewpoint[],after:Viewpoint[]) {
  if (before.length<8 || after.length<before.length) return false
  const [x,y,z]=before[0].position
  return before.some(v=>Math.hypot(v.position[0]-x,v.position[1]-y,v.position[2]-z)>.15) &&
    before.every((v,i)=>{
      const w=after[i]
      return v.run===w.run && v.aspect===w.aspect && v.intrinsics.every((a,j)=>a===w.intrinsics[j]) &&
        v.position.every((a,j)=>a===w.position[j] && v.up[j]===w.up[j] && v.forward[j]===w.forward[j])
    })
}

async function views(room:Room,scale:number) {
  return room.survey && room.capture ?
    readViewpoints(JSON.parse(await room.survey.text()),room.capture.registered,scale) : []
}

async function snapshot({base,revision:r}:Source):Promise<Snapshot> {
  const room=effectiveRoom(base,r.objects,r.scale)
  const response=await fetch(base.meshUrl)
  if(!response.ok) throw Error('Cannot read version grid.')
  const geometry=await decodeGeometry(await response.arrayBuffer(),false,r.scale,true,room.objects)
  const xyz=geometry.attributes.position.array as Float32Array
  return {room,geometry,xyz,grid:buildGrid(room.size,xyz,room.objects,room.layout)}
}

// A missing vertex by itself is never a conflict. Require two later camera
// positions looking through the former surface at geometry well behind it.
// This is evidence from the reconstruction, not a raw depth measurement.
export function conflictCheck(geometry:BufferGeometry, shots:Viewpoint[], previous?:BufferGeometry,
  oldSupport?:Uint8Array,support?:Uint8Array,photos=new Set<number>()) {
  const stride=Math.max(1,Math.ceil(shots.length/64))
  const cameras=shots.filter((v,i)=>i%stride===0 || photos.has(v.frame))
    .sort((a,b)=>Number(photos.has(b.frame))-Number(photos.has(a.frame))).slice(0,64).map(v=>{
    const origin=new Vector3(...v.position),forward=new Vector3(...v.forward),up=new Vector3(...v.up)
    const right=new Vector3().crossVectors(forward,up)
    return {origin,forward,up,right,k:v.intrinsics,frame:v.frame}
  })
  const ray=new Ray()
  let bvh:MeshBVH|undefined, old:MeshBVH|undefined
  return (x:number,y:number,z:number,vertex?:number) => {
    if(oldSupport && (vertex===undefined || oldSupport[vertex]!==2)) return
    let first:typeof cameras[number]|undefined
    for (const camera of cameras) {
      const {origin,forward,right,up,k:[fx,fy,cx,cy]}=camera
      if (first && origin.distanceToSquared(first.origin)<.20**2) continue
      const d=ray.direction.set(x-origin.x,y-origin.y,z-origin.z)
      const depth=d.dot(forward)
      if (depth<.25 || depth>5) continue
      const u=cx+fx*d.dot(right)/depth, v=cy-fy*d.dot(up)/depth
      if (u<.06 || u>.94 || v<.06 || v>.94) continue
      const length=d.length()
      ray.origin.copy(origin)
      d.normalize()
      bvh??=new MeshBVH(geometry,{indirect:true})
      const hit=bvh.raycastFirst(ray,DoubleSide)
      if (!hit || hit.distance<length+.15 || hit.distance>6) continue
      if (support && (!hit.face || ![hit.face.a,hit.face.b,hit.face.c].every(i=>support[i]))) continue
      if (previous) {
        old??=new MeshBVH(previous,{indirect:true})
        const former=old.raycastFirst(ray,DoubleSide)
        if(!former || Math.abs(former.distance-length)>.05) continue
      }
      if (first) return [first.frame,camera.frame]
      first=camera
    }
  }
}

const K=16384, L=K*K
function buckets(xyz:Float32Array) {
  const cells=new Map<number,number>()
  for(let i=0;i<xyz.length;i+=3) {
    const x=Math.floor(xyz[i]/CELL),y=Math.floor(xyz[i+1]/CELL),z=Math.floor(xyz[i+2]/CELL)
    if (!(Math.max(Math.abs(x),Math.abs(y),Math.abs(z))<K/2-2)) throw Error('The grid is beyond the frame map.')
    const key=x+y*K+z*L
    if(!cells.has(key)) cells.set(key,i)
  }
  return cells
}
const neighbours:number[]=[]
for(let i=-1;i<=1;i++) for(let j=-1;j<=1;j++) for(let k=-1;k<=1;k++) neighbours.push(i+j*K+k*L)
const present=(other:Map<number,number>,key:number) => other.has(key) || neighbours.some(d=>other.has(key+d))

export function surfaceChanges(before:Float32Array,after:Float32Array,check?:ReturnType<typeof conflictCheck>) {
  const a=buckets(before),b=buckets(after)
  const points=new Float32Array((a.size+b.size)*3), tags=new Uint8Array(a.size+b.size)
  type Sample={position:Vec3;frames:number[]}
  const examples:Sample[]=[]
  const clusters=new Map<string,{size:number;sample:Sample;distance:number}>()
  let count=0,added=0,missing=0,conflicts=0
  const put=(xyz:Float32Array,i:number,tag:number)=>{
    points[3*count]=xyz[i];points[3*count+1]=xyz[i+1];points[3*count+2]=xyz[i+2]
    tags[count++]=tag
  }
  for(const [key,i] of b) {
    const same=present(a,key)
    if(!same) added++
    put(after,i,same?SAME:LATER)
  }
  for(const [key,i] of a) {
    if(present(b,key)) continue
    missing++
    const x=before[i],y=before[i+1],z=before[i+2]
    const frames=check?.(x,y,z,i/3)
    if(frames) {
      conflicts++
      const u=Math.floor(x/.3),v=Math.floor(y/.3),w=Math.floor(z/.3)
      const key=u+','+v+','+w
      const distance=Math.hypot(x-(u+.5)*.3,y-(v+.5)*.3,z-(w+.5)*.3)
      const group=clusters.get(key)
      if (!group || distance<group.distance) {
        clusters.set(key,{size:(group?.size??0)+1,distance,sample:{position:[round(x),round(y),round(z)],frames}})
      } else group.size++
    }
    put(before,i,frames?CONFLICT:EARLIER)
  }
  // Favor supported clusters over isolated corners. Keep representatives
  // spread across the room instead of following the GLB's vertex order.
  for (const {sample} of [...clusters.values()].sort((a,b)=>b.size-a.size)) {
    const [x,,z]=sample.position
    if(examples.every(({position:p})=>Math.hypot(x-p[0],z-p[2])>.35)) examples.push(sample)
    if(examples.length===8) break
  }
  return {before,after,points:points.subarray(0,count*3),tags:tags.subarray(0,count),examples,
    counts:{earlier:a.size,later:b.size,added,missing,conflicts}}
}

export function floorChanges(first:Grid,second:Grid,origin:Ground|null) {
  const a=reachableCells(first,origin),b=reachableCells(second,origin)
  let gain=0,lost=0,unseen=0,total=0
  if (first.columns!==second.columns || first.rows!==second.rows) throw Error('Incompatible floor bounds for a shared starting point.')
  const cells=new Uint8Array(a.length)
  for(let i=0;i<a.length;i++) {
    if (a[i]) total++
    if (a[i] && b[i]) cells[i]=SAME
    else if (a[i]) {
      cells[i]=EARLIER;lost++
      if (second.cells[i]===UNKNOWN) unseen++
    } else if(b[i]) { cells[i]=LATER;gain++ }
  }
  const area=(n:number)=>round(n*CELL**2)
  return {cells,origin,columns:first.columns,rows:first.rows,
    counts:{earlier:area(total),later:area(total+gain-lost),lost:area(lost),gained:area(gain),
      unknown:area(unseen),blocked:!!origin && !clear(second,origin)}}
}

export async function compareChanges(before:Source,after:Source) {
  const local=before.base===after.base
  if(Math.abs(before.revision.scale-after.revision.scale)>1e-8)
    throw Error('The scales of the two versions are different. Please select the same scale version.')
  const scale=after.revision.scale
  const [first,second]=local?[[],[]]:await Promise.all([views(before.base,scale),views(after.base,scale)])
  if(!local) {
    if(!sharedViews(first,second)) throw Error('Position does not match. Please select the base of the current by-scene or earlier version of the same aircraft slot.')
    if ([before,after].some(s=>s.revision.objects.some(o=>o.piece)))
      throw Error('You need a raw grid to take a live picture. Please cut back the pre-release version.')
  }
  const a=await snapshot(before)
  let b:Snapshot|undefined
  try {
    b=await snapshot(after)
    const p=a.room.layout?.start??a.room.capture?.start
    const origin=spawnPoint(a.grid,p?[p[0],p[2]]:[0,.25])
    const floor=floorChanges(a.grid,b.grid,origin)
    const extra=second.slice(first.length)
    const photos=new Set(b.room.objects.flatMap(o=>o.frame && o.cameraFrame ? [o.cameraFrame] : []))
    const surface=surfaceChanges(a.xyz,b.xyz,extra.length>=2 ?
      conflictCheck(b.geometry,extra,a.geometry,a.room.support,b.room.support,photos) : undefined)
    const moved=local ? b.room.objects.flatMap(o=>{
      const prev=a.room.objects.find(v=>v.id===o.id)
      if(!prev || !(prev.piece || o.piece || o.kind==='obstacle')) return []
      const from=prev.piece?prev.center:o.piece?.origin??prev.center
      const to=o.piece?o.center:prev.piece?.origin??o.center
      const shift=round(Math.hypot(from[0]-to[0],from[1]-to[1],from[2]-to[2]))
      const delta=(o.piece?o.yaw:prev.piece?.yaw??o.yaw)-(prev.piece?prev.yaw:o.piece?.yaw??prev.yaw)
      const turn=Math.round(Math.atan2(Math.sin(delta),Math.cos(delta))*180/Math.PI)
      return shift || turn ? [{name:o.name,shift,turn,from,to}] : []
    }):[]
    return {floor,surface,moved,common:first.length,extra:extra.length,local}
  } finally { a.geometry.dispose();b?.geometry.dispose() }
}

export type ChangeReport = Awaited<ReturnType<typeof compareChanges>>

// Produce a transient three-state history using the actual editing pipeline.
export async function practiceHistory(base:Room,id='1') {
  const timeline=originalProject(base)
  const item=base.objects.find(o=>o.id===id)
  if(!item) throw Error('No practice objects were found in the original scene.')
  const {room,grid,geometry,xyz}=await snapshot({base,revision:timeline.revisions[0]})
  try {
    const {plan}=surveyRoom(room,await views(room,1),geometry)
    const index=geometry.index!.array,normals=geometry.attributes.normal.array as Float32Array
    const {mask}=followSurface({xyz,normals,index,objects:room.objects,plan},item,.025)
    const {selected,triangles}=selectSurface(index,mask)
    if (!triangles) throw Error('There’s not enough continuous surfaces to practice.')
    const source=fittedBox(xyz,selected,item)
    const trial=suggestPosition({grid,room},xyz,plan,selected,source,source)
    if(!trial) throw Error('No available trial location found.')
    const moved={...trial.target,inferred:false,piece:packPiece(source,selected,item)}
    return {...returnObject(saveObject(timeline,moved),moved),cursor:1}
  } finally {geometry.dispose()}
}
