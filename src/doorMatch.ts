import { doorway, type Door } from './layout.ts'
import { createMatcher } from './matching.ts'
import type { Room, Vec3 } from './scene'

type Input={room:Room;scale:number;door:Door}

// Match only features close to the proposed opening. One per 6 cm voxel
// keeps repeated frames of the same corner from deciding the direction.
async function localFeatures({room,scale,door}:Input,limit:number) {
  const src=room.indexSource
  const data=typeof src==='string'?await (await fetch(src)).arrayBuffer():await src.arrayBuffer()
  const frame=doorway(door)
  const points:Vec3[]=[],rows:number[]=[]
  const taken=new Set<number>()
  let offset=0
  for(const n of room.features.counts) {
    const xyz=new Float32Array(data,offset+32*n,3*n)
    for(let i=0;i<n;i++) {
      const x=xyz[i*3]*scale,y=xyz[i*3+1]*scale,z=xyz[i*3+2]*scale
      const u=frame.along(x,z),v=frame.side(x,z)
      if(Math.abs(u)>Math.min(frame.length/2+1.2,3) || Math.abs(v)>1.6 || y<.08 || y>2.8) continue
      const key=Math.round(u/.06)*65536+Math.round(v/.06)*256+Math.round(y/.06)
      if(taken.has(key)) continue
      taken.add(key)
      points.push([u,y,v])
      rows.push(offset+32*i)
    }
    offset+=44*n
  }
  const count=Math.min(rows.length,limit)
  const desc=new Uint8Array(count*32),coords:Vec3[]=[]
  for(let i=0;i<count;i++) {
    const k=Math.floor(i*rows.length/count)
    desc.set(new Uint8Array(data,rows[k],32),i*32)
    coords.push(points[k])
  }
  return {desc,coords}
}

export function orientation(pairs:[Vec3,Vec3][]) {
  const votes:(Vec3[])[]=[[],[]]
  for(const [p,q] of pairs) {
    if(Math.hypot(p[0],p[2])<.25) continue
    for(const i of [0,1]) {
      const sign=i?-1:1
      if(Math.hypot(p[0]-sign*q[0],p[1]-q[1],p[2]-sign*q[2])<.16) votes[i].push(p)
    }
  }
  const reverse=votes[1].length>votes[0].length
  const best=votes[Number(reverse)],other=votes[Number(!reverse)]
  if(best.length<8 || best.length<other.length*3 || best.length<pairs.length*.35) return
  const range=(axis:number)=>{
    const a=best.map(p=>p[axis])
    return Math.max(...a)-Math.min(...a)
  }
  if(Math.hypot(range(0),range(2))<.55) return
  return {reverse,count:best.length}
}

export async function matchDoors(left:Input,right:Input,kernel?:ArrayBuffer) {
  const limit=kernel && WebAssembly.validate(kernel)?3500:1350
  const [a,b]=await Promise.all([localFeatures(left,limit),localFeatures(right,limit)])
  if(a.coords.length<8 || b.coords.length<8) return
  const forward=createMatcher(a.desc,kernel)(b.desc)
  const backward=createMatcher(b.desc,kernel)(a.desc)
  const pairs:[Vec3,Vec3][]=[]
  for(let i=0;i<a.coords.length;i++) {
    const j=forward[i*3],d=forward[i*3+1]
    if(d<=56 && d<.78*forward[i*3+2] && backward[j*3]===i && d<.78*backward[j*3+2]) {
      pairs.push([a.coords[i],b.coords[j]])
    }
  }
  return orientation(pairs)
}
