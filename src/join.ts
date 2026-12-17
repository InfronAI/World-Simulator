import type { BufferGeometry } from 'three'
import { doorway, transformLayout, validLayout, zoneIndex, zoneName, type Door, type Layout, type Zone } from './layout.ts'
import { buildGrid, canTravel, CELL, center, clear, plan, reachableCells, routeLength, spawnPoint, type Grid, type Ground } from './navigation.ts'
import type { Plan } from './structure'
import type { Room, SceneData, Vec3, Landmark } from './scene'
import { joinMesh, sceneGLB, type Half } from './joinMesh.ts'
import { recoverFloor } from './joinFloor.ts'

export interface JoinInput {
  room:Room
  geometry:BufferGeometry
  scale:number
  door:Door
  name:string
}

export function doorCandidates(plan:Plan,second:boolean) {
  return plan.openings.filter(o=>o.kind==='opening' && !o.joined).map(o=>{
    const points:Ground[]=[o.start,o.end].map(p=>{
      const [x,,z]=plan.world(p,0)
      return [x,z]
    })
    const frame=doorway({a:points[0],b:points[1]})
    if((frame.side(0,0)>0)!==second) points.reverse()
    return points
  })
}
export const practiceDoor:Door={a:[-.99,.2],b:[.37,.2]}

export function alignment(first:Door,second:Door) {
  const base=doorway(first),other=doorway(second)
  const width=Math.min(base.length,other.length)
  const mismatch=Math.abs(base.length-other.length)
  const angle=Math.atan2(other.s*base.c-other.c*base.s,other.c*base.c+other.s*base.s)
  const map=(x:number,z:number)=>base.at(other.along(x,z),other.side(x,z))
  return {width,mismatch,base,other,angle,map}
}

export function crossing(grid:Grid,door:Door) {
  const frame=doorway(door)
  for(let t=0;t<frame.length/2;t+=CELL) for(const u of t?[t,-t]:[0]) {
    const a=frame.at(u,-.35),b=frame.at(u,.35)
    if(canTravel(grid,a,b)) return [a,b] as [Ground,Ground]
  }
}

// Find a route well inside the new room from an observed starting point
// on the retained side. A short clear threshold alone is insufficient.
export function testJoin(grid:Grid,layout:Layout) {
  const door=layout.joins.at(-1)!
  const start:Ground=[layout.start[0],layout.start[2]]
  const frame=doorway(door)
  const visible=reachableCells(grid,frame.side(...start)<=0?start:null)
  let target:Ground|undefined,best=Infinity
  let before=0,after=0
  for(let i=0;i<visible.length;i++) if(visible[i]) {
    const p=center(grid,i)
    const d=frame.side(...p)
    if(d<=0) {before++;continue}
    after++
    if(d<.45) continue
    const dist=Math.hypot(d-1,frame.along(...p))
    if(dist<best) {target=p;best=dist}
  }
  const route=target && plan(grid,start,target)
  const passage=crossing(grid,door)
  return {passage,route,length:route?routeLength(route):0,before:before*CELL**2,after:after*CELL**2}
}

function firstStart(grid:Grid,layout:Layout) {
  // A larger, disconnected patch in the second room must not silently
  // relocate the robot to the far side of the door.
  const cells=grid.cells.slice(),frame=doorway(layout.joins.at(-1)!)
  for(let i=0;i<cells.length;i++) if(frame.side(...center(grid,i))>-.35) cells[i]=0
  const start:Ground=[layout.start[0],layout.start[2]]
  if(layout.joins.length>1 && frame.side(...start)<=-.35 && clear(grid,start)) return start
  return spawnPoint({...grid,cells,layout:undefined},start)
}

async function bytes(src:Blob|string) {
  if(src instanceof Blob) return new Uint8Array(await src.arrayBuffer())
  const response=await fetch(src)
  if(!response.ok) throw Error('Reading the scene material failed. Please open the scene again.')
  return new Uint8Array(await response.arrayBuffer())
}

// Keep descriptors grouped by original keyframe, then their XYZ triples.
// Only retained points may vote. Each zone keeps its own lens calibration.
async function joinIndex(input:JoinInput,half:Half) {
  const {room,scale}=input
  const raw=await bytes(room.indexSource)
  const data=new Uint8Array(raw.length)
  const features=room.features
  const zones:Zone[]=[],counts:number[]=[]
  let read=0,written=0,frame=0
  for(const source of room.layout?.zones??[{name:input.name,frames:features.counts.length,
    focal:features.focal,aspect:features.aspect}]) {
    const begin=counts.length
    for(let f=0;f<source.frames;f++) {
      const count=features.counts[frame++]
      const xyz=new Float32Array(raw.buffer,raw.byteOffset+read+32*count,count*3)
      const kept:number[]=[]
      for(let j=0;j<count;j++) {
        const x=xyz[3*j]*scale,z=xyz[3*j+2]*scale
        if(half.keep(x,z)<0) continue
        data.set(raw.subarray(read+j*32,read+(j+1)*32),written)
        written+=32;kept.push(j)
      }
      if(kept.length) {
        const out=new Float32Array(data.buffer,written,3*kept.length)
        for(const [i,j] of kept.entries()) out.set(half.map(xyz[3*j]*scale,xyz[3*j+1]*scale,xyz[3*j+2]*scale),3*i)
        counts.push(kept.length)
        written+=12*kept.length
      }
      read+=44*count
    }
    zones.push({...source,frames:counts.length-begin})
  }
  if(raw.length!==read) throw Error('Positioning features don’t match the scene.')
  return {zones,counts,data:data.subarray(0,written)}
}

export function checkPair(first:Door,second:Door) {
  const {width,mismatch}=alignment(first,second)
  if(width<.25) throw Error('The selected range is less than 25 cm, Please check the position of the two ends.')
  if(mismatch>Math.max(.12,width*.18)) throw Error('Inconsistent door width. Select the same doorway or calibrate scale.')
}

export async function joinRooms(left:JoinInput,right:JoinInput,recover=true) {
  const {strToU8,zipSync}=await import('fflate')
  if(right.room.layout) throw Error('Please open more rooms and add a separate room.')
  const names=left.room.layout?.zones.map(z=>z.name)??[left.name]
  if([...names,right.name].some(n=>!n.trim() || n.length>32) || names.includes(right.name)) throw Error('Please use different room names.')
  checkPair(left.door,right.door)
  const {base,other,width,mismatch,angle,map}=alignment(left.door,right.door)
  const old=left.room.layout
  if(old?.joins.some(j=>base.side(...j.a)>-.02 || base.side(...j.b)>-.02)) {
    throw Error('This cut removes an existing doorway. Reverse the cut or choose another location.')
  }
  const from=old?zoneIndex(old,base.at(0,-.15)):0
  if(old && [-1,1].some(d=>zoneIndex(old,base.at(d*width/2,-.15))!==from)) throw Error('The new opening crossed the existing line. Please re-select the point.')
  const halves:Half[]=[
    {geometry:left.geometry,keep:(x,z)=>-base.side(x,z),map:(x,y,z)=>[x,y,z]},
    {geometry:right.geometry,keep:other.side,map:(x,y,z)=>{
      const [u,v]=map(x,z)
      return [u,y,v]
    }}
  ]
  let restored=0
  if(recover) {
    const a=recoverFloor(left.geometry,right.geometry,left.door,right.door,1)
    const b=recoverFloor(right.geometry,left.geometry,right.door,left.door,-1)
    halves[0].recovered=a.restore
    halves[1].recovered=b.restore
    halves[0].gains=a.gains
    halves[1].gains=b.gains
    restored=a.count+b.count
  }
  const mesh=joinMesh(halves)
  let minX=Infinity,maxX=-Infinity,minZ=Infinity,maxZ=-Infinity
  const {xyz}=mesh
  for(let i=0;i<xyz.length;i+=3) {
    minX=Math.min(minX,xyz[i]); maxX=Math.max(maxX,xyz[i])
    minZ=Math.min(minZ,xyz[i+2]); maxZ=Math.max(maxZ,xyz[i+2])
  }
  // Whole-cell shifts and even dimensions preserve the first map's grid.
  const dx=Math.round((minX+maxX)/2/CELL)*CELL,dz=Math.round((minZ+maxZ)/2/CELL)*CELL
  const shift=([x,z]:Ground):Ground=>[x-dx,z-dz]
  const size:Vec3=[Math.ceil((maxX-minX)*10)/10+.2,Math.max(left.room.size[1],right.room.size[1]),Math.ceil((maxZ-minZ)*10)/10+.2]
  if(!size.every(n=>n>0&&n<100)) throw Error('Overlaying after combo 100 m, Please check the scale first.')
  for(let i=0;i<xyz.length;i+=3) {xyz[i]-=dx;xyz[i+2]-=dz}
  for(const half of halves) {
    const transform=half.map
    half.map=(x,y,z)=>{
      const p=transform(x,y,z)
      return [p[0]-dx,p[1],p[2]-dz]
    }
  }
  const [l,r]=await Promise.all([joinIndex(left,halves[0]),joinIndex(right,halves[1])])
  const counts=[...l.counts,...r.counts]
  const initial=old?.start??left.room.capture?.start??[0,0,.25]
  const layout:Layout={start:halves[0].map(...initial),zones:[...l.zones,...r.zones],
    joins:[...old?transformLayout(old,shift).joins:[],{from,mismatch,a:shift(base.at(-width/2,0)),b:shift(base.at(width/2,0))}]}
  if(!validLayout(layout,counts.length)) throw Error('Room partitions or feature records are invalid, with maximum support 32 Divisions.')
  const objects:Landmark[]=[],queries:SceneData['queries']=[]
  const images=new Map<string,string>()
  const files:Record<string,Uint8Array>={}
  const licenses=new Set<string>()
  async function image(url:string) {
    if(!url) return ''
    const found=images.get(url)
    if(found) return found
    const data=await bytes(url)
    const name='frames/'+images.size+(data[0]===137?'.png':'.jpg')
    images.set(url,name);files[name]=data
    return name
  }
  for(const [i,input] of [left,right].entries()) {
    const {room}=input,half=halves[i]
    for(const item of room.objects) {
      if(half.keep(item.center[0],item.center[2])<(i?1e-7:0)) continue
      const pos=half.map(...item.center)
      // Bake the chosen revision into the new mesh. Piece vertex indices
      // and frame numbers belong only to the source scene.
      const {piece:_,cameraFrame:__,...obj}=item
      objects.push({...obj,center:pos,yaw:item.yaw+(i?angle:0),id:String(objects.length),
        frame:await image(item.frame),zone:zoneName(layout,pos)})
    }
    for(const query of room.queries) {
      if(queries.some(q=>q.label===query.label && files[q.image]?.length)) {
        const data=await bytes(query.image)
        if(queries.some(q=>data.length===files[q.image].length && data.every((v,j)=>v===files[q.image][j]))) continue
      }
      queries.push({...query,image:await image(query.image)})
    }
    if(room.licenseUrl) licenses.add(new TextDecoder().decode(await bytes(room.licenseUrl)))
  }
  if(objects.length>500) throw Error('Overtake after merge 500 A label, please remove the redundant labels first.')
  const grid=buildGrid(size,xyz,objects,layout)
  const start=firstStart(grid,layout)
  const origin=start??doorway(layout.joins.at(-1)!).at(0,-.5)
  layout.start=[origin[0],0,origin[1]]
  const report=testJoin(grid,layout)
  const name=layout.zones.map(z=>z.name).join(' · ')
  const scene:SceneData={version:1,name,source:'Align door frames · '+layout.zones.length+' Region',size,layout,
    features:{...left.room.features,counts},frameCount:left.room.frameCount+right.room.frameCount,
    objects,queries,projectId:crypto.randomUUID()}
  files['scene.json']=strToU8(JSON.stringify(scene))
  files['room.glb']=sceneGLB(mesh)
  files['features.bin']=new Uint8Array(l.data.length+r.data.length)
  files['features.bin'].set(l.data);files['features.bin'].set(r.data,l.data.length)
  if(licenses.size) files['LICENSE.txt']=strToU8([...licenses].join('\n\n'))
  if(Object.values(files).reduce((s,f)=>s+f.length,0)>128*1024**2) throw Error('It’s more than that 128 MB, Please choose a smaller scan.')
  const archive=new Blob([new Uint8Array(zipSync(files,{level:1}))],{type:'application/zip'})
  return {archive,scene,grid,report,angle,width,mismatch,restored}
}
