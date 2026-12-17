import { BufferGeometry, DoubleSide, Ray, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { canTravel, CELL, RADIUS, type Grid, type Ground } from './navigation.ts'
import type { Room, Vec3 } from './scene'
import { structure, type Plan, type Segment } from './structure.ts'
import { inFrame, type Viewpoint } from './viewpoints.ts'
import { doorway } from './layout.ts'

const measured=new WeakMap<BufferGeometry,{count:number;plan:Plan}>()

export function surveyRoom(room:Room,shots:Viewpoint[],geometry:BufferGeometry) {
  const xyz=geometry.attributes.position.array as Float32Array
  const normals=geometry.attributes.normal.array as Float32Array
  const paths=[room.trajectory??[],...room.supplementalPaths??[]]
  const support=room.support?.length===xyz.length/3?room.support:undefined
  const scan=geometry.userData.scanSurface
  const plan=structure(xyz,normals,{support,paths,
    witnesses:shots.length && !scan?throughOpening(shots,geometry,support):undefined})
  if(scan) {
    let cached=measured.get(geometry)
    if(!cached || cached.count!==shots.length) {
      const source=new BufferGeometry().setAttribute('position',scan.position).setIndex(scan.index)
      source.computeVertexNormals()
      if(shots.length) source.boundsTree=new MeshBVH(source,{indirect:true})
      const original=structure(scan.position.array,source.attributes.normal.array as Float32Array,
        {support,paths,witnesses:shots.length?throughOpening(shots,source,support):undefined})
      source.dispose()
      cached={count:shots.length,plan:original}
      measured.set(geometry,cached)
    }
    // Keep architectural spans in scan coordinates, but rasterize the
    // current arrangement and test passability against its own grid.
    const original=cached.plan
    const map=(s:Segment):Segment=>({...s,start:plan.project(original.world(s.start,0)),end:plan.project(original.world(s.end,0))})
    plan.openings=original.openings.map(map)
    plan.walls=original.walls.map(map)
    plan.directions=original.directions
  }
  for(const j of room.layout?.joins??[]) {
    const f=doorway(j)
    plan.openings.push({kind:'opening',start:plan.project([j.a[0],0,j.a[1]]),
      end:plan.project([j.b[0],0,j.b[1]]),axis:0,length:f.length,
      frames:[],profile:[],crossings:[],joined:true})
  }
  return {paths,plan}
}

export { inFrame }

// Reproject into each recorded camera. An empty ray is missing data. Require
// a first hit on the far side of the aperture, inside the original image.
export function throughOpening(shots:Viewpoint[], geometry:BufferGeometry, support?:Uint8Array) {
  const ray=new Ray(), target=new Vector3(), forward=new Vector3()
  return (a:Vec3,b:Vec3)=>{
    const tree=geometry.boundsTree
    if (!(tree instanceof MeshBVH)) return []
    const span=new Vector3().fromArray(b).sub(new Vector3().fromArray(a))
    const along=span.clone().normalize()
    const normal=new Vector3(-along.z,0,along.x)
    const views:{frame:number;score:number;position:number}[]=[]
    for(const shot of shots) {
      ray.origin.fromArray(shot.position)
      const offset=ray.direction.fromArray(a).sub(ray.origin)
      const gap=Math.abs(normal.dot(offset))
      if (gap<.25 || gap>5.5) continue
      // Show the full estimated span when replaying a witness.
      const left=inFrame(shot,a),right=inFrame(shot,b)
      if (!left || !right) continue
      forward.fromArray(shot.forward)
      let hits=0
      for (const fraction of [.28,.5,.72]) {
        target.fromArray(a).addScaledVector(span,fraction)
        const d=ray.direction.copy(target).sub(ray.origin)
        const depth=d.dot(forward), length=d.length()
        if (depth<.1 || depth>=5.5 || gap<.3*length) continue
        d.normalize()
        const hit=tree.raycastFirst(ray,DoubleSide)
        if (!hit || hit.distance*depth/length>5.5 || (hit.distance/length-1)*gap<.2) continue
        if (support && (!hit.face || ![hit.face.a,hit.face.b,hit.face.c].every(i=>support[i]))) continue
        hits++
      }
      if (hits>=2) views.push({frame:shot.frame,score:hits+Math.min(left.margin,right.margin),position:ray.origin.dot(along)})
    }
    // A slow pan in place must not count as multiple independent baselines.
    const distinct:number[]=[]
    const positions:number[]=[]
    for(const v of views.sort((a,b)=>b.score-a.score)) {
      if (positions.some(x=>Math.abs(v.position-x)<.14)) continue
      positions.push(v.position)
      distinct.push(v.frame)
    }
    return distinct
  }
}

// Probe the same inflated occupancy grid used by the simulator. A candidate
// opening never creates a free cell or overrides a virtual obstacle.
export function passage(plan:Plan,segment:Segment,grid:Grid):[Ground,Ground]|undefined {
  if (segment.kind!=='opening') return
  const [x,,z]=plan.world(segment.start,0), [u,,v]=plan.world(segment.end,0)
  const dx=(u-x)/segment.length, dz=(v-z)/segment.length
  for (let i=0;i*CELL<=segment.length/2-RADIUS;i++) {
    for(const sign of i===0?[1]:[-1,1]) {
      const t=segment.length/2+sign*i*CELL
      const at=(offset:number):Ground=>[x+dx*t-dz*offset,z+dz*t+dx*offset]
      const a=at(-.32), b=at(.32)
      if (canTravel(grid,a,b)) return [a,b]
    }
  }
}
