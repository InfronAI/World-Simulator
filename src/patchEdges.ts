import { DoubleSide, Ray, Vector3, type BufferGeometry } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import type { PatchFraming, ReviewView } from './capture.ts'
import type { Vec3 } from './scene.ts'
import { targetPixels, type Viewpoint } from './viewpoints.ts'

// Take one deterministic sample per equal-population spatial bin. Keeping
// neighbours together avoids periodic stripes on long straight boundaries.
export function sample(ids:number[], limit:number) {
  function key(i:number) {
    const x=i%96, y=Math.floor(i/96)
    let code=0
    for(let bit=0;bit<7;bit++){
      code|=((x>>bit)&1)<<(2*bit)
      code|=((y>>bit)&1)<<(2*bit+1)
    }
    return code
  }
  if(ids.length<=limit) return ids
  const sorted=ids.map(i=>({i,key:key(i)})).sort((a,b)=>a.key-b.key)
  return Array.from({length:limit},(_,j)=>sorted[Math.floor((j+.5)*ids.length/limit)].i)
}

function rounded(v:Vector3):Vec3 {
  return v.toArray().map(n=>+n.toFixed(5)) as Vec3
}

export function patchEdges(mesh:BufferGeometry,support:Uint8Array,shot:Viewpoint,target:ReviewView,scale=1) {
  const region=targetPixels(shot.missingMask,target.tiles,target.target)
  const tree=mesh.boundsTree
  if (!(scale>0) || !Number.isFinite(scale) || !(tree instanceof MeshBVH) || !region || region.size<32 || support.length!==mesh.attributes.position.count ||
      shot.frame!==target.frame || shot.position.some((n,i)=>Math.abs(n-target.position[i])>.001) ||
      shot.forward.some((n,i)=>Math.abs(n-target.forward[i])>.0001) ||
      shot.up.some((n,i)=>Math.abs(n-target.up[i])>.0001)) return
  const [fx,fy,cx,cy]=shot.intrinsics
  const forward=new Vector3(...shot.forward), up=new Vector3(...shot.up)
  const right=new Vector3().crossVectors(forward,up)
  const eye=new Vector3(...shot.position)
  function direction(i:number) {
    const dx=((i%96+.5)/96-cx)/fx, dy=((Math.floor(i/96)+.5)/96-cy)/fy
    return forward.clone().addScaledVector(right,dx).addScaledVector(up,-dy).normalize()
  }

  // Only query a narrow band of known pixels bordering the selected
  // four-connected component. Ignore neighbouring holes and display infill.
  const border=new Set<number>()
  for(let i=0;i<region.pixels.length;i++) if(region.pixels[i]){
    for(let y=-3;y<=3;y++) for(let x=-3;x<=3;x++){
      const j=i+y*96+x
      if (i%96+x>=0 && i%96+x<96 && region.missing[j]===0) border.add(j)
    }
  }
  const candidates=new Map<number,{offset:Vector3; multi:boolean}>()
  let close=0, hits=0
  for(const i of sample([...border],1024)){
    const hit=tree.raycastFirst(new Ray(eye,direction(i)),DoubleSide)
    if (!hit?.face) continue
    const offset=hit.point.clone().sub(eye).divideScalar(scale)
    const z=offset.dot(forward)
    if(z<=.1 || z>=5.5) continue
    hits++
    if(z<.35) close++
    const {a,b,c}=hit.face
    if(z<.12 || hit.distance>6.5*scale || [a,b,c].some(v=>!support[v])) continue
    candidates.set(i,{offset,multi:[a,b,c].filter(v=>support[v]===2).length>=2})
  }
  const nearCue=hits>=16 && close/hits>.25
  const offsets=new Map<number,Vector3>()
  const distances:number[]=[]
  for (const [i,{offset,multi}] of candidates) {
    // A single-pass edge may guide framing if surrounded by a coherent
    // surface. Never extrapolate from an isolated fragment or a lone speck
    // close to the lens. Very close edges require multiple viewpoints.
    const distance=offset.length()
    if(!multi && distance<.35) continue
    let neighbours=0
    for(let y=-2;y<=2;y++) for(let x=-2;x<=2;x++){
      if(i%96+x<0 || i%96+x>=96 || !(x || y)) continue
      const next=candidates.get(i+96*y+x)
      if(next && Math.abs(next.offset.length()-distance)<.025+.04*distance) neighbours++
    }
    if(neighbours<(multi?3:7)) continue
    offsets.set(i,offset)
    distances.push(distance)
  }
  if(offsets.size<12) return {nearCue}
  const rim=sample([...offsets.keys()],24).map(i=>rounded(offsets.get(i)!))
  distances.sort((a,b)=>a-b)
  const quantile=(q:number)=>+distances[Math.floor(q*(distances.length-1))].toFixed(4)
  // Bracket angular samples using the rim's range, never write those
  // hypotheses to the mesh or use them as measured surface positions.
  const framing:PatchFraming={rim,forward:shot.forward,up:shot.up,lens:shot.intrinsics,
    near:quantile(.15),far:quantile(.85)}
  const [x,y]=target.target
  const ray=forward.clone().addScaledVector(right,(x-cx)/fx).addScaledVector(up,(cy-y)/fy).normalize()
  return {nearCue,framing,probes:{tree,eye,ray,region,direction}}
}

// Aim is the camera pitch. A low mark can be on a near vertical object.
export function suggestViews(mesh:BufferGeometry|undefined,support:Uint8Array|undefined,
  shots:Viewpoint[],targets:ReviewView[],scale:number) {
  return targets.map(target=>{
    const shot=shots[target.frame-1]
    if (!mesh || !support || !shot || (target.cue && target.cue!=='near')) return target
    const result=patchEdges(mesh,support,shot,target,scale)
    return result?.nearCue ? {...target,cue:'near' as const} : target
  })
}
