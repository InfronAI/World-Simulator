import type { Vec3 } from '../src/scene.ts'
import { inFrame, type Viewpoint } from '../src/viewpoints.ts'

// Pick an actual reference photo with a spread of stored features, avoiding
// steep tilts and close-ups. This chooses a visual prompt, never a pose match.
export function anchorView(shots:Viewpoint[], bytes?:Uint8Array, counts?:number[]) {
  if(!bytes || !Array.isArray(counts) || !counts.length || counts.length>4320 ||
    !counts.every(n=>Number.isInteger(n) && n>0 && n<=4096)) return
  const total=counts.reduce((n,c)=>n+c,0)
  if(total*44!==bytes.byteLength) return
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const points:Vec3[]=[]
  const step=Math.max(1,Math.ceil(total/3600))
  let offset=0
  for(const count of counts) {
    offset+=count*32
    for(let i=0;i<count;i+=step) {
      const p=offset+12*i
      const xyz:Vec3=[data.getFloat32(p,true),data.getFloat32(p+4,true),data.getFloat32(p+8,true)]
      if(xyz.every(n=>Number.isFinite(n) && Math.abs(n)<120)) points.push(xyz)
    }
    offset+=12*count
  }
  let best=0, selected:number|undefined
  for(let i=0;i<shots.length;i+=Math.max(1,Math.ceil(shots.length/220))) {
    const shot=shots[i]
    if(shot.coverage<.75 || Math.abs(shot.forward[1])>.4) continue
    const [x,y,z]=shot.position
    const bins=new Uint8Array(24)
    for(const point of points) {
      const d2=(point[0]-x)**2+(point[1]-y)**2+(point[2]-z)**2
      if(d2<.64 || d2>16) continue
      const uv=inFrame(shot,point)
      if(!uv || uv.margin<.065) continue
      const bin=Math.floor(uv.y*6)*4+Math.floor(uv.x*4)
      if(bins[bin]<32) bins[bin]++
    }
    const filled=bins.filter(n=>n>=3).length
    if(filled<10) continue
    const score=bins.reduce((n,c)=>n+Math.sqrt(c),0)*(1-.55*Math.abs(shot.forward[1]))*shot.coverage
    if(score>best) {best=score;selected=shot.frame}
  }
  return selected
}
