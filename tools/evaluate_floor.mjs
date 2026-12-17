// Test the *visible* change on the original archive, before any cutaway or
// visibility filtering. The same ray must miss both original layers first.
import { openAsBlob } from 'node:fs'
import { FrontSide, Ray, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { decodeGeometry } from '../src/geometry.ts'
import { floorSurface } from '../src/floorSurface.ts'
import { enclosedTops, foregroundGap } from '../src/foreground.ts'
import { loadArchive } from '../src/scene.ts'

function views(width,depth,mesh,preview,patch,support) {
  const step=Math.max(.012,width/512,depth/512)
  const cols=Math.ceil(width/step), rows=Math.ceil(depth/step)
  const ray=new Ray(), target=new Vector3()
  const angles=[]
  const layers=[mesh,preview,patch].map(g=>g && new MeshBVH(g,{indirect:true}))
  const tops=enclosedTops(mesh,preview,support,1)
  const elevation=35*Math.PI/180
  for (let angle=0;angle<360;angle+=45) {
    const theta=angle*Math.PI/180
    ray.direction.set(Math.sin(theta)*Math.cos(elevation),-Math.sin(elevation),Math.cos(theta)*Math.cos(elevation))
    const hit=new Uint8Array(cols*rows), added=new Uint8Array(cols*rows)
    for (let z=0;z<rows;z++) for (let x=0;x<cols;x++) {
      const i=z*cols+x
      target.set((x-(cols-1)/2)*step,0,(z-(rows-1)/2)*step)
      ray.origin.copy(target).addScaledVector(ray.direction,-100)
      const a=layers[0].raycastFirst(ray,FrontSide), b=layers[1].raycastFirst(ray,FrontSide)
      let front=a??b
      if(tops && a && b && b.distance+foregroundGap<=a.distance) {
        const candidates=layers[1].raycast(ray,FrontSide,0,a.distance-foregroundGap)
        for (const hit of candidates) if(tops[hit.faceIndex] && hit.distance<front.distance) front=hit
      }
      if (front) hit[i]=Math.abs(front.point.y)<=.10 ? 1 : 2
      else if (layers[2]?.raycastFirst(ray,FrontSide)) added[i]=1
    }
    // Count narrow breaks between near-floor hits, independent of the
    // production interpolation. A ray with furniture in front is excluded.
    function floorAt(i,delta) {
      const x=i%cols
      for (let n=1;n*step<=.12;n++) {
        const j=i+n*delta
        if (j<0 || j>=hit.length || (Math.abs(delta)===1 && Math.abs(j%cols-x)!==n)) break
        if (hit[j]) return hit[j]===1?n:Infinity
      }
      return Infinity
    }
    let gaps=0, closed=0
    for (let i=0;i<hit.length;i++) {
      if (hit[i]) continue
      const span=Math.min(floorAt(i,1)+floorAt(i,-1),floorAt(i,cols)+floorAt(i,-cols))*step
      if (span>.12) continue
      gaps++
      closed+=added[i]
    }
    angles.push({angle,gaps,closed,remaining:gaps-closed})
  }
  const gaps=angles.reduce((sum,v)=>sum+v.gaps,0), closed=angles.reduce((sum,v)=>sum+v.closed,0)
  return {step,cols,rows,angles,gaps,closed,remaining:gaps-closed}
}

const file=process.argv[2]
if (!file) throw Error('Please select the original scene with the estimate ZIP.')
const room=await loadArchive(await openAsBlob(file))
try {
  if (!room.previewUrl || !room.capture?.surface || room.workspace) throw Error('Please use the original scene with the estimate ZIP.')
  const [width,,depth]=room.size
  const read=async url=>decodeGeometry(await (await fetch(url)).arrayBuffer(),false)
  const mesh=await read(room.meshUrl), estimate=await read(room.previewUrl)
  const floor=floorSurface(width,depth,1,mesh,estimate)
  if (!floor) throw Error('Not enough near surface.')
  const results=views(width,depth,mesh,estimate,floor.geometry,room.support)
  console.log(JSON.stringify({registered:room.capture.registered,sampling:floor.shadow.step,
    enclosedSamples:floor.filled,triangles:(floor.geometry?.index.count??0)/3,...results},null,2))
} finally { room.dispose() }
