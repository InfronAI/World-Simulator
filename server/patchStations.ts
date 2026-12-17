import { DoubleSide, Ray, Vector3 } from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import type { PatchFraming } from '../src/capture.ts'
import type { Vec3 } from '../src/scene.ts'
import type { Viewpoint } from '../src/viewpoints.ts'

const vertical=new Vector3(0,1,0)

function shared(a:Uint8Array,b:Uint8Array) {
  let n=0
  for(let i=0;i<a.length;i++) n+=a[i]&b[i]
  return n/a.length
}

// Re-aim a phone with the reference photo's upright format at previously
// recorded optical centres. No claim about the floor or a walkable path.
export function findStations(tree:MeshBVH, shots:Viewpoint[], origin:Vector3, ray:Vector3,
  ref:PatchFraming, sample:Vector3[], dense:Vector3[]):PatchFraming['stations'] {
  const side=ray.clone().cross(vertical)
  if (side.lengthSq()<.01) return
  side.normalize()
  const level=vertical.clone().cross(side)
  const [fx,fy,cx,cy]=ref.lens
  const rim=ref.rim.map(p=>new Vector3(...p))
  const mark=[ref.near,ref.far].map(z=>ray.clone().multiplyScalar(z))
  const sight=new Ray()
  function clear(eye:Vector3,delta:Vector3,slack:number) {
    sight.origin.copy(eye)
    sight.direction.copy(delta).normalize()
    return !tree.raycastFirst(sight,DoubleSide,.01,delta.length()-slack)
  }

  function inspect(frame:number,offset:Vector3,probes:Vector3[]) {
    const eye=origin.clone().add(offset)
    const near=mark[0].clone().sub(offset), far=mark[1].clone().sub(offset)
    if (near.length()<.34 || near.dot(ray)<.12) return
    // Mirror PatchGuide.inspect's aim including the pitch clamp. Both ends
    // of the depth interval must fit, even when their projections diverge.
    const middle=new Vector3(), boundary=new Vector3(), tmp=new Vector3()
    for(const v of probes){
      middle.add(tmp.copy(v).multiplyScalar(ref.near).sub(offset).normalize())
      middle.add(tmp.copy(v).multiplyScalar(ref.far).sub(offset).normalize())
    }
    for(const v of rim) boundary.add(tmp.copy(v).sub(offset).normalize())
    const axis=near.clone().normalize().add(far.clone().normalize())
      .add(middle.normalize()).add(boundary.normalize()).normalize()
    if (axis.dot(ray)<.52) return
    const right=axis.clone().cross(vertical).normalize()
    if(right.dot(side)<.75) return
    const pitch=Math.min(20,Math.max(-47,Math.asin(axis.y)*180/Math.PI))*Math.PI/180
    const forward=vertical.clone().cross(right).multiplyScalar(Math.cos(pitch)).addScaledVector(vertical,Math.sin(pitch))
    const up=right.clone().cross(forward)
    function visible(delta:Vector3,margin=.04) {
      const z=delta.dot(forward)
      if(z<=.1) return false
      const x=cx+fx*delta.dot(right)/z, y=cy-fy*delta.dot(up)/z
      // Leave a small allowance for the surface containing a rim sample.
      return Math.min(x,1-x,y,1-y)>=margin && clear(eye,delta,.035+.01*delta.length())
    }
    if (!visible(near,.08) || !visible(far,.08)) return
    const edges=Uint8Array.from(rim,v=>+visible(tmp.copy(v).sub(offset)))
    if(edges.reduce((a,b)=>a+b,0)<rim.length*.55) return
    const gap=Uint8Array.from(probes,v=>+(
      visible(tmp.copy(v).multiplyScalar(ref.near).sub(offset)) &&
      visible(tmp.copy(v).multiplyScalar(ref.far).sub(offset))))
    if(gap.reduce((a,b)=>a+b,0)<probes.length*.75) return
    return {frame,offset,eye,right,edges,gap,forward,up}
  }
  type Candidate=NonNullable<ReturnType<typeof inspect>>
  function score(a:Candidate,b:Candidate) {
    const gap=shared(a.gap,b.gap), edges=shared(a.edges,b.edges)
    if(gap<.65 || edges<.45) return
    // Prefer recognisable positions close to the original view when the
    // alternative would buy only a small increase in predicted overlap.
    return gap+.4*edges-.17*(a.offset.length()+b.offset.length())-.2*a.eye.distanceTo(b.eye)
  }
  const seen=new Set<string>()
  const nearby=shots.map(shot=>({frame:shot.frame,offset:new Vector3(...shot.position).sub(origin)}))
    .filter(s=>s.offset.length()<=1.32).sort((a,b)=>a.offset.lengthSq()-b.offset.lengthSq())
  const options:Candidate[]=[]
  for(const s of nearby) {
    const bin=s.offset.toArray().map(n=>Math.round(n*20)).join()
    if(seen.has(bin)) continue
    seen.add(bin)
    const candidate=inspect(s.frame,s.offset,sample)
    if (candidate) options.push(candidate)
    if (seen.size>=224) break
  }
  const pairs:{a:Candidate;b:Candidate;score:number}[]=[]
  for (let i=0;i<options.length;i++) for (let j=0;j<i;j++){
    const a=options[j], b=options[i], delta=b.eye.clone().sub(a.eye)
    const span=Math.abs(delta.dot(side))
    if (span<.18 || span>.36 || Math.abs(delta.y)>.12 || Math.abs(delta.dot(level))>.12 ||
        Math.min(Math.abs(delta.dot(a.right)),Math.abs(delta.dot(b.right)))<.7*delta.length()) continue
    const rank=score(a,b)
    if (rank!==undefined && clear(a.eye,delta,.01)) pairs.push({a,b,score:rank})
  }
  // Use the whole connected mask for the final check, not a favourable
  // subset of its rays. Bound the retry count on ambiguous scenes.
  const checked=new Map<number,Candidate|undefined>()
  function verify(c:Candidate) {
    if (!checked.has(c.frame)) checked.set(c.frame,inspect(c.frame,c.offset,dense))
    return checked.get(c.frame)
  }
  function project(c:Candidate) {
    const vec=(v:Vector3)=>v.toArray().map(n=>+n.toFixed(6)) as Vec3
    function pixel(p:Vector3):[number,number] {
      const d=p.clone().sub(c.offset)
      const z=d.dot(c.forward)
      return [+(cx+fx*d.dot(c.right)/z).toFixed(5),+(cy-fy*d.dot(c.up)/z).toFixed(5)]
    }
    const preview={forward:vec(c.forward),up:vec(c.up),mark:mark.map(pixel),
      edges:rim.filter((_,i)=>c.edges[i]).map(pixel)}
    return {frame:c.frame,offset:vec(c.offset),preview}
  }
  for (const pair of pairs.sort((a,b)=>b.score-a.score).slice(0,5)){
    const a=verify(pair.a), b=verify(pair.b)
    if (a && b && score(a,b)!==undefined)
      return [a,b].map(project)
  }
  return []
}
