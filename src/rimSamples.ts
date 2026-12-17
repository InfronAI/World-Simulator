import type * as T from 'three'
import type { BalanceInfo } from './capture'
import type { CameraPose } from './scene'

type Info=NonNullable<BalanceInfo['rim']>

// Coordinates are a correspondence check. Never use coordinates from
// this file to generate geometry, to pick a point or to plan a route.
export function validSamples(bytes:Uint8Array,info:Info,frames:number) {
  if(bytes.length!==info.vertices*12+info.samples*8) return false
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.length)
  for(let j=0;j<info.vertices*12;j+=4) if(!Number.isFinite(data.getFloat32(j,true))) return false
  const counts=new Uint16Array(info.vertices)
  let previous=-1
  for(let j=info.vertices*12;j<bytes.length;j+=8){
    const id=data.getUint16(j,true), camera=data.getUint16(j+2,true)
    const key=camera*info.vertices+id
    if(id>=info.vertices || camera>=frames || key<=previous || bytes[j+7]<64) return false
    counts[id]++
    previous=key
  }
  return !counts.some(n=>n===1 || n===2) && counts.filter(n=>n>0).length===info.covered
}

export const photoRadius=.14

export function rimColors(patch:T.BufferGeometry,bytes:Uint8Array,info:Info,scale:number) {
  const p=patch.attributes.position, color=patch.getAttribute('surveyColor')
  if(!color || !(color.array instanceof Float32Array) || !Number.isFinite(scale) || scale<=0) return
  const table=new DataView(bytes.buffer,bytes.byteOffset,bytes.length)
  const count=patch.userData.samples??p.count
  const stored=(i:number,j:number)=>table.getFloat32(12*i+4*j,true)
  const current=(i:number,j:number)=>p.getComponent(i,j)/scale
  const key=(get:typeof stored,i:number)=>[0,1,2].map(j=>Math.round(get(i,j)*10000)).join(',')
  // A tighter boundary test can drop vertices from a previously saved
  // patch. Reattach only exact, unique locations, never a nearest neighbour.
  let ordered=count===info.vertices
  for(let i=0;i<count && ordered;i++) for(let j=0;j<3;j++){
    if(Math.abs(stored(i,j)-current(i,j))>.00001) ordered=false
  }
  const mapped=new Int32Array(info.vertices).fill(-1)
  if(ordered) for(let i=0;i<count;i++) mapped[i]=i
  else {
    const lookup=new Map<string,number>()
    for(let i=0;i<count;i++){
      const k=key(current,i)
      lookup.set(k,lookup.has(k)?-1:i)
    }
    let matches=0
    for(let i=0;i<info.vertices;i++){
      const id=lookup.get(key(stored,i))
      if(id===undefined || id<0) continue
      mapped[i]=id
      matches++
    }
    if(matches<info.vertices*.9) return
  }
  const prior=color.array.slice()
  const sums=new Float32Array(prior.length)
  const groups:{camera:number;start:number;end:number}[]=[]
  for(let j=12*info.vertices;j<bytes.length;j+=8){
    const camera=table.getUint16(j+2,true)
    const last=groups.at(-1)
    if(last?.camera===camera) last.end=j+8
    else groups.push({camera,start:j,end:j+8})
  }
  let active=false
  // Blend only nearby views. Away from the recorded trajectory, fall
  // back smoothly to colours interpolated from the surrounding surface.
  return (eye:T.Vector3,shots:Pick<CameraPose,'position'>[],exclude=-1)=>{
    let changed=false
    sums.fill(0)
    for(const {camera,start,end} of groups){
      if(camera===exclude || !shots[camera]) continue
      const [x,y,z]=shots[camera].position
      const d2=((x-eye.x)**2+(y-eye.y)**2+(z-eye.z)**2)/(photoRadius*scale)**2
      if(d2>10) continue
      changed=true
      const distance=Math.exp(-d2)
      for(let j=start;j<end;j+=8){
        const k=mapped[table.getUint16(j,true)]*4
        if(k<0) continue
        const w=distance*(bytes[j+7]/255)**2
        for(let c=0;c<3;c++) sums[k+c]+=bytes[j+4+c]/255*w
        sums[k+3]+=w
      }
    }
    if(!changed && !active) return
    active=changed
    color.array.set(prior)
    if(changed) for(let i=0;i<p.count;i++){
      const j=4*i, weight=sums[j+3]
      if(!weight) continue
      const alpha=Math.min(1,weight*3)*(patch.userData.fade?.[i]??1), old=prior[j+3]*(1-alpha)
      if(!alpha) continue
      for(let c=0;c<3;c++) color.array[j+c]=(sums[j+c]*alpha/weight+prior[j+c]*old)/(alpha+old)
      color.array[j+3]=alpha+old
    }
    color.needsUpdate=true
  }
}
