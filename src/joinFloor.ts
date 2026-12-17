import type { BufferGeometry } from 'three'
import { doorway, type Door } from './layout.ts'

// Work in a small common frame centred on the threshold. A missing patch
// qualifies only where the destination scan observes matching floor height
// on opposite sides. The source must supply whole measured triangles.
const step=.02, reach=1.6
function floorPatch(geometry:BufferGeometry,door:Door,side:number,radius:number) {
  const frame=doorway(door)
  const width=2*Math.ceil(radius/step)+1,height=1+Math.ceil(reach/step)
  const y=new Float32Array(width*height).fill(NaN)
  const blocked=new Uint8Array(y.length)
  const rgb=new Float32Array(3*y.length)
  const xyz=geometry.attributes.position.array,ids=geometry.index!.array,color=geometry.attributes.color
  const grid=(u:number,v:number)=>Math.round(u/step)+((width-1)>>1)+Math.round(v/step)*width
  const local=new Float32Array(xyz.length)
  for(let j=0;j<xyz.length;j+=3) {
    const u=local[j]=frame.along(xyz[j],xyz[j+2])
    const v=local[j+2]=side*frame.side(xyz[j],xyz[j+2])
    const h=local[j+1]=xyz[j+1]
    if(v<0 || v>reach || Math.abs(u)>radius) continue
    const at=grid(u,v)
    if(h>-.115 && h<.095) {
      y[at]=h
      for(let k=0;k<3;k++) rgb[at*3+k]=color.getComponent(j/3,k)
    }
    if(h>=.095 && h<.4) blocked[at]=1
  }
  // Rasterize measured faces rather than treating low vertex density as a hole.
  for(let j=0;j<ids.length;j+=3) {
    const a=3*ids[j],b=3*ids[j+1],c=3*ids[j+2]
    if(local[a+2]<-.18 || local[a+2]>reach+.18 || Math.abs(local[a])>radius+.18 ||
      Math.max(Math.abs(local[a+1]),Math.abs(local[b+1]),Math.abs(local[c+1]))>.115) continue
    const u=local[a],v=local[a+2]
    const ux=local[b]-u,vx=local[b+2]-v,uy=local[c]-u,vy=local[c+2]-v
    const n=Math.min(16,Math.ceil(Math.max(Math.abs(ux),Math.abs(vx),Math.abs(uy),Math.abs(vy))/step*1.6))
    for(let s=0;s<=n && n>0;s++) for(let t=0;t<=n-s;t++) {
      const x=u+(ux*s+uy*t)/n,z=v+(vx*s+vy*t)/n
      if(Math.abs(x)<=radius && z>=0 && z<=reach)
        y[grid(x,z)]=local[a+1]+((local[b+1]-local[a+1])*s+(local[c+1]-local[a+1])*t)/n
    }
  }
  function missing(u:number,v:number,h:number) {
    const at=grid(u,v)
    if(!Number.isNaN(y[at]) || blocked[at]) return false
    function support(stride:number) {
      for(let k=1;k<=17;k++) {
        const i=at+k*stride
        if(i<0 || i>=y.length || blocked[i]) return false
        if(!Number.isNaN(y[i])) return Math.abs(y[i]-h)<.035
      }
      return false
    }
    return (support(1)&&support(-1)) || (support(width)&&support(-width))
  }
  return {missing,blocked,grid,rgb,y}
}

export function recoverFloor(source:BufferGeometry,target:BufferGeometry,sourceDoor:Door,targetDoor:Door,side:1|-1) {
  const frame=doorway(sourceDoor),other=doorway(targetDoor)
  const span=Math.min(frame.length,other.length)/2+.16
  const {missing,blocked,grid,rgb,y:floor}=floorPatch(target,targetDoor,side,span+.4)
  const xyz=source.attributes.position.array,ids=source.index!.array
  const marks=new Uint8Array(xyz.length/3)
  const ratios:number[][]=[[],[],[]]
  for(let i=0;i<marks.length;i++) {
    const x=xyz[3*i],y=xyz[3*i+1],z=xyz[3*i+2]
    if(Math.abs(y)>.085) continue
    const u=frame.along(x,z),v=side*frame.side(x,z)
    if(v<.03 || v>reach || Math.abs(u)>span || blocked[grid(u,v)]) continue
    const at=grid(u,v)
    marks[i]=missing(u,v,y)?2:1
    // Robust colour correction from co-observed floor only. Preserve
    // local detail, do not use the missing part to estimate its own colour.
    if(Math.abs(floor[at]-y)<.035 && rgb[at*3]+rgb[at*3+1]+rgb[at*3+2]>.025) {
      for(let k=0;k<3;k++) {
        const c=source.attributes.color.getComponent(i,k)
        ratios[k].push((rgb[at*3+k]+.005)/(c+.005))
      }
    }
  }
  const gains=ratios.map(r=>r.length<48?1:Math.min(1.7,Math.max(.45,r.sort((a,b)=>a-b)[Math.floor(r.length/2)])))
  const restore=new Uint8Array(ids.length/3)
  const rim=new Uint8Array(marks.length)
  let count=0
  for(let i=0;i<ids.length;i+=3) {
    const a=ids[i],b=ids[i+1],c=ids[i+2]
    if(!marks[a] || !marks[b] || !marks[c]) continue
    const ux=xyz[3*b]-xyz[3*a],uy=xyz[3*b+1]-xyz[3*a+1],uz=xyz[3*b+2]-xyz[3*a+2]
    const vx=xyz[3*c]-xyz[3*a],vy=xyz[3*c+1]-xyz[3*a+1],vz=xyz[3*c+2]-xyz[3*a+2]
    if(Math.max(Math.hypot(ux,uz),Math.hypot(vx,vz),Math.hypot(ux-vx,uz-vz))>.14) continue
    const ny=Math.abs(ux*vz-uz*vx)
    if(ny<1e-8 || Math.hypot(uy*vz-uz*vy,ux*vy-uy*vx)>.42*ny) continue
    if(marks[a]+marks[b]+marks[c]===3) {restore[i/3]=2;continue}
    restore[i/3]=1;count++
    rim[a]=rim[b]=rim[c]=1
  }
  // One measured edge ring avoids cracks caused by the finite mask pitch.
  for(let i=0;i<restore.length;i++) if(restore[i]===2) {
    restore[i]=rim[ids[3*i]]|rim[ids[3*i+1]]|rim[ids[3*i+2]]
    count+=restore[i]
  }
  return {restore,count,gains}
}
