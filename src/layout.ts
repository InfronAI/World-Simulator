import type { Ground } from './navigation'
import type { Vec3 } from './scene'

// XZ coordinates. Each join appends a room on the positive side of its
// directed threshold. Earlier cuts only apply within the retained side.
export interface Door { a:Ground; b:Ground }
export interface Join extends Door { from:number; mismatch:number }
export interface Zone { name:string; frames:number; focal:number; aspect?:number }
export interface Layout {
  zones:Zone[]
  joins:Join[]
  start:Vec3
}

export function doorway({a,b}:Door) {
  const x=(a[0]+b[0])/2,z=(a[1]+b[1])/2
  const length=Math.hypot(b[0]-a[0],b[1]-a[1])
  if(!Number.isFinite(length) || length<.001) throw Error('Select distinct points on opposite sides of the doorway.')
  const c=(b[0]-a[0])/length,s=(b[1]-a[1])/length
  return {x,z,length,c,s,along:(u:number,v:number)=>c*(u-x)+s*(v-z),
    side:(u:number,v:number)=>c*(v-z)-s*(u-x),
    at:(along:number,side:number):Ground=>[x+c*along-s*side,z+s*along+c*side]}
}

export function validLayout(layout:Layout,frames:number) {
  const point=(p:number[],n:number)=>Array.isArray(p) && p.length===n && p.every(x=>Number.isFinite(x)&&Math.abs(x)<200)
  if(!layout || !point(layout.start,3) || !Array.isArray(layout.joins) || !Array.isArray(layout.zones) ||
      layout.zones.length<2 || layout.zones.length>32 || layout.zones.length!==layout.joins.length+1) return false
  const names=new Set<string>()
  let count=0
  for(const zone of layout.zones) {
    if(!zone || typeof zone.name!=='string' || !zone.name.trim() || zone.name.length>32 ||
      names.has(zone.name) || !Number.isSafeInteger(zone.frames) || zone.frames<0 ||
      !Number.isFinite(zone.focal) || zone.focal<=0 ||
      zone.aspect!==undefined && !(Number.isFinite(zone.aspect)&&zone.aspect>=1/3 && zone.aspect<=3)) return false
    count+=zone.frames; names.add(zone.name)
  }
  return count===frames && layout.joins.every((j,i)=>j && point(j.a,2) && point(j.b,2) &&
    Math.hypot(j.a[0]-j.b[0],j.a[1]-j.b[1])>.01 && Number.isSafeInteger(j.from) && j.from>=0 && j.from<=i &&
    Number.isFinite(j.mismatch) && j.mismatch>=0 && j.mismatch<100)
}

export function zoneIndex(layout:Layout,[x,z]:Ground) {
  for(let i=layout.joins.length-1;i>=0;i--) {
    const {a,b}=layout.joins[i]
    if((b[0]-a[0])*(z-a[1])>(b[1]-a[1])*(x-a[0])) return i+1
  }
  return 0
}

export function zoneName(layout:Layout|undefined,p:Vec3) {
  return layout?.zones[zoneIndex(layout,[p[0],p[2]])].name
}

export function transformLayout(layout:Layout,map:(p:Ground)=>Ground,factor=1):Layout {
  const [x,z]=map([layout.start[0],layout.start[2]])
  return {start:[x,layout.start[1]*factor,z],zones:layout.zones,
    joins:layout.joins.map(j=>({...j,a:map(j.a),b:map(j.b),mismatch:j.mismatch*factor}))}
}

// The two rooms may touch at many points along the cut. Prevent shortcuts
// around the doorway. A door never overrides an obstacle or unknown floor.
export function wallTest(layout:Layout,cell:number) {
  const cuts=layout.joins.map(doorway).reverse()
  return (x:number,z:number)=>{
    for(const cut of cuts) {
      const depth=cut.side(x,z)
      if(Math.abs(depth)<=cell*.72 && Math.abs(cut.along(x,z))>=cut.length/2-cell*.5) return true
      if(depth>0) break
    }
    return false
  }
}
