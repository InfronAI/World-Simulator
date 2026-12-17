import { it,expect } from 'vitest'
import { spanEstimate, structure, type SurveyOptions } from '../src/structure'
import { inFrame, passage, throughOpening } from '../src/structureViews'
import { buildGrid, OBSTACLE, OPEN, UNKNOWN } from '../src/navigation'
import { distance, type Vec3 } from '../src/scene'
import type { Viewpoint } from '../src/viewpoints'
import { PlaneGeometry } from 'three'
import { MeshBVH } from 'three-mesh-bvh'

// 4 m wall with a central 1 m gap. Floors on both sides and a lintel may
// be removed independently. Coordinates are deliberately off cell boundaries.
function room(angle=0, floor=true, lintel=true, blocked=false) {
  const xyz:number[]=[], normals:number[]=[]
  const c=Math.cos(angle),s=Math.sin(angle)
  function point(x:number,y:number,z:number,vertical:boolean) {
    xyz.push(c*x-s*z,y,s*x+c*z)
    if (vertical) normals.push(-s,0,c)
    else normals.push(0,1,0)
  }
  for(let i=0;i<200;i++){
    const x=i*.02
    const gap=x>=1.5 && x<2.5
    for(let j=0;j<25;j++) if (!gap || (lintel && j>=21) || (blocked && j===8))
      point(x,j*.1+.05,0,true)
    if (!gap || floor) for(let k=-20;k<=20;k++) point(x,0,k*.025,false)
  }
  return structure(Float32Array.from(xyz),Float32Array.from(normals))
}

it('extracts supported openings independent of gravity-axis rotation',()=>{
  for(const yaw of [0,.36,-.6]) {
    const p=room(yaw)
    expect(p.angle).toBeCloseTo(yaw,4)
    expect(p.walls.length).toBe(2)
    expect(p.openings).toHaveLength(1)
    expect(p.openings[0].length).toBeCloseTo(1,0)
    expect(p.width).toBeCloseTo(4,1)
    expect(p.floor).toBeGreaterThan(3)
  }
})
it('does not treat missing evidence or an obstruction as an opening',()=>{
  expect(room(0,false).openings).toHaveLength(0)
  expect(room(0,true,false).openings).toHaveLength(0)
  expect(room(0,true,true,true).openings).toHaveLength(0)
})
it('keeps unknown cells blank and handles a sparse model without vertical surfaces',()=>{
  const p=structure(new Float32Array([0,.01,0, 1,0,0, 3,1,3]),new Float32Array(9))
  expect(p.walls).toEqual([])
  expect(p.openings).toEqual([])
  expect(p.floor).toBeCloseTo(.005,4)
  expect(p.project([1.5,0,1.5])).toEqual([1.5,1.5])
  expect(p.areas[0].split('M').length-1).toBe(2)
})

function survey() {
  const points:number[]=[],normals:number[]=[],support:number[]=[]
  function point(p:Vec3,n:Vec3,seen=true) {
    points.push(...p)
    normals.push(...n)
    support.push(seen?1:0)
  }
  function wall(x:number,z:number,width:number,yaw=0,include=(u:number,y:number)=>u+y>=0,seen=true) {
    const c=Math.cos(yaw),s=Math.sin(yaw)
    for(let i=0;i<width*40;i++) for (let j=0;j<25;j++) {
      const u=i/40+.01,y=j/10+.05
      if (include(u,y)) point([x+c*u,y,z+s*u],[-s,0,c],seen)
    }
  }
  function floor(y=0) {
    for(let i=0;i<160;i++) for(let j=-40;j<40;j++) point([i/40+.01,y,j/40],[0,1,0])
  }
  const read=(options:SurveyOptions={})=>structure(new Float32Array(points),new Float32Array(normals),
    {support:new Uint8Array(support),...options})
  return {point,wall,floor,read}
}

it('resolves two non-orthogonal wall families in one frame and measures their true spans',()=>{
  const s=survey()
  s.wall(0,0,3,.05)
  s.wall(0,2,2.5,.55)
  s.wall(0,-2,4,-.39,undefined,false)
  const plan=s.read()
  expect(plan.directions).toHaveLength(2)
  expect(plan.directions[0]).toBeCloseTo(.05)
  expect(plan.directions[1]).toBeCloseTo(.55)
  for(const p of [[0,1,0],[-3,1.25,-2],[5,.68,-1]] as Vec3[]) {
    expect(distance(p,plan.world(plan.project(p),p[1]))).toBeLessThan(1e-6)
  }
  for(const length of [3,2.5]) {
    const line=plan.walls.find(w=>w.kind==='wall' && Math.abs(w.length-length)<.08)!
    const record=spanEstimate(plan,line)
    expect(distance(record.start,record.end)).toBeCloseTo(line.length,6)
    expect(record.estimate).toBe('wall')
  }
  expect(()=>s.read({support:new Uint8Array(1)})).toThrow()
})

it('downgrades a cabinet with a broad visible top and excludes it as a door jamb',()=>{
  const s=survey()
  s.floor()
  s.wall(0,0,4,0,(x,y)=>x<1.5?y<2.1:x>=2.5 || y>2.1)
  for(let i=0;i<60;i++) for(let j=0;j<20;j++) s.point([i/40,2.1,j/40],[0,1,0])
  const p=s.read({witnesses:()=>[1,2]})
  expect(p.walls.some(w=>w.kind==='upright')).toBe(true)
  expect(p.walls.some(w=>w.kind==='wall')).toBe(true)
  expect(p.openings).toEqual([])
})

it('keeps a window-like gap separate from a floor opening and rejects a missing patch with no views',()=>{
  const s=survey()
  s.wall(0,0,4,0,(x,y)=>x<1.5 || x>2.5 || y<.9 || y>2.0)
  s.floor()
  expect(s.read().openings).toEqual([])
  expect(s.read({witnesses:()=>[7]}).openings).toEqual([])
  const p=s.read({witnesses:()=>[7,13]})
  expect(p.openings).toHaveLength(1)
  const line=p.openings[0]
  expect(line.kind).toBe('raised')
  expect(line.length).toBeCloseTo(1,1)
  expect(line.crossings).toEqual([])
  expect(spanEstimate(p,line).start[1]).toBe(1.4)
  expect(passage(p,line,{columns:100,rows:100,cells:new Uint8Array(10000).fill(OPEN)})).toBeUndefined()
})

it('requires a continuous crossing or separated views for a corner and never stitches together two runs',()=>{
  const s=survey()
  s.floor()
  s.wall(0,0,3,0,(x,y)=>x<1.5 || y>2.1)
  s.wall(3,-.8,1.6,Math.PI/2)
  const near:Vec3=[2,1.3,-.27],far:Vec3=[2,1.3,.27]
  expect(s.read({paths:[[near],[far]]}).openings).toEqual([])
  expect(s.read({paths:[[[2,1.3,-.58],[2,1.3,.62]]]}).openings).toEqual([])
  expect(s.read({paths:[[[2,1.3,-.11],[2,1.3,.11]]]}).openings).toEqual([])
  expect(s.read({witnesses:()=>[8]}).openings).toEqual([])
  const walked=s.read({paths:[[],[near,[2,1.3,0],far]]}).openings[0]
  expect(walked.crossings).toEqual([1])
  const viewed=s.read({witnesses:()=>[8,13]}).openings[0]
  expect(viewed.frames).toEqual([8,13])
  expect(viewed.length).toBeGreaterThan(1.35)
  expect(viewed.crossings).toEqual([])
})

it('checks the entire local crossing against the current robot grid without making holes walkable',()=>{
  const p=room()
  const line=p.openings[0]
  const xyz=[]
  for(let x=-3;x<3;x+=.025) for(let z=-1;z<1;z+=.025) xyz.push(x,0,z)
  const points=new Float32Array(xyz)
  const grid=buildGrid([6,3,2],points,[])
  expect(passage(p,line,grid)).toBeDefined()
  for(const state of [OBSTACLE,UNKNOWN]) {
    const cells=grid.cells.slice()
    cells.fill(state,grid.columns*19,grid.columns*20)
    const before=cells.slice()
    expect(passage(p,line,{...grid,cells})).toBeUndefined()
    expect(cells).toEqual(before)
  }
  const blocked=buildGrid([6,3,2],points,[{id:'box',name:'Obstacle',center:[2,.15,0],size:[1.4,.3,.2],
    pinned:false,frame:'',terms:'',yaw:0}])
  expect(passage(p,line,blocked)).toBeUndefined()
})

it('uses in-frame first hits beyond the gap and ignores unsupported faces and a pan in place',()=>{
  const a:Vec3=[-.45,1,0], b:Vec3=[.45,1,0]
  const shot:Viewpoint={frame:1,run:1,position:[0,1,1],up:[0,1,0],forward:[0,0,-1],intrinsics:[.6,.6,.5,.5],
    verticalFov:80,aspect:1,coverage:1}
  const shots:Viewpoint[]=[shot,{...shot,frame:2,position:[.04,1,1]},
    {...shot,frame:3,position:[.24,1,1]},{...shot,frame:4,position:[-.5,1,1]}]
  expect(inFrame(shot,[0,1,0])).toEqual({x:.5,y:.5,margin:.5})
  expect(inFrame(shot,[0,1,2])).toBeUndefined()
  expect(inFrame(shots[3],b)).toBeUndefined()
  const view=(z:number,x=0,support?:Uint8Array)=>{
    const g=new PlaneGeometry(6,4).translate(x,1,z)
    g.boundsTree=new MeshBVH(g)
    const frames=throughOpening(shots,g,support)(a,b)
    g.dispose()
    return frames
  }
  expect(view(-1)).toEqual([1,3])
  expect(view(-1,0,new Uint8Array(4))).toEqual([])
  expect(view(-1,9)).toEqual([])
  expect(view(.2)).toEqual([])
  expect(view(-.1)).toEqual([])
  expect(view(-6)).toEqual([])
})
