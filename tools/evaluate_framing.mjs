// Replay survey poses through the production iPhone guide, without sending
// a plan to a phone or writing any of the room data to a test fixture.
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { DoubleSide, Ray, Vector3 } from 'three'
import { decodeGeometry } from '../src/geometry.ts'
import { targetPixels } from '../src/viewpoints.ts'
import { planFor, phonePlan } from '../server/live.ts'

// Independently check what survives both the crop and the first surface in
// the preview. The real orientations of the old photos can be quite different.
function sightlines(task,cameras,tree) {
  const ref=task.framing
  const pixels=targetPixels(task.missingMask,task.tiles,task.target).pixels
  const origin=new Vector3(...task.position)
  const [fx,fy,cx,cy]=ref.lens
  const axes=({forward,up})=>{
    const f=new Vector3(...forward), u=new Vector3(...up)
    return {f,u,r:f.clone().cross(u)}
  }
  const {f,u,r}=axes(ref)
  const views=ref.stations.map(s=>({...axes(s.preview),p:new Vector3(...cameras[s.frame-1].slice(0,3))}))
  function visible(point,view) {
    const d=point.clone().sub(view.p)
    const z=d.dot(view.f)
    if(z<=.1) return false
    const x=cx+fx*d.dot(view.r)/z, y=cy-fy*d.dot(view.u)/z
    if(Math.min(x,y,1-x,1-y)<.04) return false
    const distance=d.length()
    const hit=tree.raycastFirst(new Ray(view.p,d.normalize()),DoubleSide,.01)
    return !hit || hit.distance>=distance*.99-.035
  }
  let sharedRays=0
  pixels.forEach((value,i)=>{
    if(!value) return
    const x=((i%96+.5)/96-cx)/fx, y=((Math.floor(i/96)+.5)/96-cy)/fy
    const ray=f.clone().addScaledVector(r,x).addScaledVector(u,-y).normalize()
    if([ref.near,ref.far].every(z=>views.every(v=>visible(origin.clone().addScaledVector(ray,z),v)))) sharedRays++
  })
  const sharedRim=ref.rim.filter(p=>views.every(v=>visible(new Vector3(...p).add(origin),v))).length
  return {sharedRays,sharedRim,rimCount:ref.rim.length}
}

const file=process.argv[2]
if(!file) throw Error('Please provide a scenario with a point-by-point outline ZIP.')
const plan=await planFor(file,randomUUID(),[])
if(!plan.tasks.some(t=>t.framing)) throw Error('This scene lacks point-by-point gaps or edges that can be used for mirroring.')
const zip=unzipSync(await readFile(file),{filter:e=>(e.name==='survey.json' && e.originalSize<4*1024**2) ||
  (e.name==='room.glb' && e.originalSize<=128*1024**2)})
const {cameras}=JSON.parse(strFromU8(zip['survey.json']))
const walkAt=process.argv.indexOf('--walk')
let walk
if (walkAt!==-1) {
  const merged=process.argv[walkAt+1]
  if (!merged) throw Error('Use --walk Then specify the appropriate integration scene ZIP.')
  const data=unzipSync(await readFile(merged),{filter:e=>e.name==='survey.json' && e.originalSize<4*1024**2})
  const poses=JSON.parse(strFromU8(data['survey.json'])).cameras
  if (poses.length<=cameras.length || JSON.stringify(poses.slice(0,cameras.length))!==JSON.stringify(cameras)) {
    throw Error('Please choose the same base chart for the integration results.')
  }
  walk=poses.slice(cameras.length)
}
const dir=await mkdtemp(join(tmpdir(),'world-framing-eval-'))
try {
  const bin=join(dir,'evaluate')
  execFileSync('xcrun',['swiftc','ios/WorldCapture/CaptureGuide.swift','ios/WorldCapture/PatchGuide.swift',
    'tools/evaluate_framing.swift','-o',bin],{stdio:'inherit'})
  const payload=process.argv.includes('--pose-guide') ? phonePlan(plan,true,true) : plan
  const result=JSON.parse(execFileSync(bin,{input:JSON.stringify({plan:payload,cameras,walk}),encoding:'utf8'}))
  const pairs=result.framed.filter(s=>s.stations?.frames.length===2)
  if(pairs.length) {
    const mesh=await decodeGeometry(zip['room.glb'].slice().buffer)
    for(const item of pairs) {
      const task=plan.tasks.find(t=>t.frame===item.frame)
      item.stations.visibility=sightlines(task,cameras,mesh.boundsTree)
    }
    mesh.dispose()
  }
  console.log(JSON.stringify(result))
} finally {
  await rm(dir,{force:true,recursive:true})
}
