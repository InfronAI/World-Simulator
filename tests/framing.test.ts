import { expect, it } from 'vitest'
import { PlaneGeometry } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { LiveHub, prioritize, stops } from '../server/live'
import { anchorView } from '../server/patchAnchor'
import { patchFraming } from '../server/patchFraming'
import { suggestViews } from '../src/patchEdges'
import type { PatchPlan, ReviewView } from '../src/capture'
import type { Viewpoint } from '../src/viewpoints'

function fixture(depth=1) {
  const mesh=new PlaneGeometry(depth,depth,24,24).translate(0,0,-depth)
  const mask=new Uint8Array(1152), tiles=new Uint8Array(576).fill(81)
  const index:number[]=[]
  for(let i=0;i<576;i++) {
    if(i%24>=8 && i%24<16 && Math.floor(i/24)>=9 && Math.floor(i/24)<15) {
      tiles[i]=65
      for(let y=0;y<4;y++){
        const bit=(4*Math.floor(i/24)+y)*96+(i%24)*4
        mask[bit>>3]|=bit%8 ? 15 : 240
      }
    } else index.push(...mesh.index!.array.slice(i*6,i*6+6))
  }
  mesh.setIndex(index)
  mesh.boundsTree=new MeshBVH(mesh)
  const support=new Uint8Array(mesh.attributes.position.count).fill(2)
  const shot:Viewpoint={position:[0,0,0],forward:[0,0,-1],up:[0,1,0],frame:1,run:1,
    verticalFov:53.13,aspect:1,intrinsics:[1,1,.5,.5],coverage:1-48/576,missingMask:Buffer.from(mask).toString('hex')}
  const target:ReviewView={...shot,aim:'level',target:[.5,.5],tiles:String.fromCharCode(...tiles)}
  return {mesh,support,shot,target}
}

it('chooses a level, textured reference photo and rejects isolated or malformed feature groups',()=>{
  const {mesh,shot}=fixture()
  const n=96, bytes=new Uint8Array(n*44)
  const view=new DataView(bytes.buffer)
  for(let i=0;i<n;i++) {
    const offset=n*32+i*12
    view.setFloat32(offset,((i%4+.5)/4-.5)*2,true)
    view.setFloat32(offset+4,((Math.floor(i/4)%6+.5)/6-.5)*2,true)
    view.setFloat32(offset+8,-2,true)
  }
  const opposite:Viewpoint={...shot,forward:[0,0,1],frame:2}
  const down:Viewpoint={...shot,forward:[0,-.6,-.8],frame:3}
  expect(anchorView([opposite,down,shot],bytes,[n])).toBe(1)
  expect(anchorView([down,opposite],bytes,[n])).toBeUndefined()
  expect(anchorView([shot],bytes,[n+1])).toBeUndefined()
  expect(anchorView([shot],bytes.fill(0),[n])).toBeUndefined()
  mesh.dispose()
})

it('brackets the selected opening with measured, spatially distributed first hits',()=>{
  const {mesh,support,shot,target}=fixture()
  const result=patchFraming(mesh,support,shot,target)!
  expect(result.nearCue).toBe(false)
  const framing=result.framing!
  expect(framing.rim).toHaveLength(24)
  expect(framing.lens).toEqual(shot.intrinsics)
  expect(framing.near).toBeGreaterThan(1)
  expect(framing.far).toBeGreaterThanOrEqual(framing.near)
  expect(framing.far).toBeLessThan(1.1)
  for(const [x,y,z] of framing.rim){
    expect(z).toBeCloseTo(-1,4)
    expect(Math.abs(x)>=16/96 || Math.abs(y)>=12/96).toBe(true)
  }
  for(const axis of [0,1]) {
    expect(framing.rim.some(v=>v[axis]<-.12)).toBe(true)
    expect(framing.rim.some(v=>v[axis]>.12)).toBe(true)
  }
  expect(patchFraming(mesh,support,{...shot,missingMask:undefined},target)).toBeUndefined()
  expect(patchFraming(mesh,support,shot,{...target,position:[0,1,0]})).toBeUndefined()
  expect(patchFraming(mesh,support,shot,{...target,forward:[1,0,0]})).toBeUndefined()
  expect(patchFraming(mesh,support,shot,{...target,up:[0,-1,0]})).toBeUndefined()
  expect(patchFraming(mesh,support,shot,{...target,target:[0,0]})).toBeUndefined()
  expect(patchFraming(mesh,support.fill(1),shot,target)?.framing).toBeDefined()
  expect(patchFraming(mesh,support.fill(0),shot,target)?.framing).toBeUndefined()
  mesh.dispose()
})

it('requires lateral support for close edges, without losing the close-range caution',()=>{
  const {mesh,support,shot,target}=fixture(.2)
  expect(patchFraming(mesh,support,shot,target)?.framing?.near).toBeCloseTo(.2,2)
  expect(patchFraming(mesh,support.fill(1),shot,target)).toEqual({nearCue:true})
  expect(patchFraming(mesh,support.slice(1),shot,target)).toBeUndefined()
  mesh.dispose()
})

it('uses the same near-edge cue in a calibrated browser view and a phone plan, without changing the report',()=>{
  const {mesh,support,shot,target}=fixture(.2)
  expect(suggestViews(mesh,support,[shot],[target],1)[0].cue).toBe('near')
  expect(target.cue).toBeUndefined()
  expect(suggestViews(mesh,support,[shot],[{...target,cue:'glare'}],1)[0].cue).toBe('glare')
  expect(suggestViews(mesh,support,[],[target],1)[0].cue).toBeUndefined()
  mesh.scale(3,3,3)
  mesh.boundsTree=new MeshBVH(mesh)
  expect(suggestViews(mesh,support,[shot],[target],1)[0].cue).toBeUndefined()
  expect(suggestViews(mesh,support,[shot],[target],3)[0].cue).toBe('near')
  mesh.dispose()
})

it('recommends only previously visited positions with shared sightlines and a lateral baseline',()=>{
  const {mesh,support,shot,target}=fixture()
  const second:Viewpoint={...shot,frame:2,position:[.22,0,0]}
  const check=(other:Viewpoint)=>patchFraming(mesh,support,shot,target,[shot,other])?.framing?.stations
  const stations=check(second)!
  expect(stations).toMatchObject([{frame:1,offset:[0,0,0]},{frame:2,offset:[.22,0,0]}])
  expect(stations[0].preview?.mark).toEqual([[.5,.5],[.5,.5]])
  expect(stations[1].preview!.forward[0]).toBeLessThan(0)
  for(const {preview} of stations) {
    expect(preview!.edges.length).toBeGreaterThanOrEqual(12)
    expect([...preview!.edges,...preview!.mark].flat().every(n=>n>=.03999 && n<=.96001)).toBe(true)
  }
  for(const position of [[0,0,0],[0,0,.2],[.12,0,0],[.25,.21,0],[.5,0,0]]) {
    expect(check({...second,position:position as [number,number,number]})).toEqual([])
  }
  // Block the lateral ray between the two eyes, then the second view only.
  for(const block of [
    new PlaneGeometry(.05,.1).rotateY(Math.PI/2).translate(.11,0,0),
    new PlaneGeometry(.1,.25).translate(.18,0,-.18)
  ]) {
    const combined=mergeGeometries([mesh,block])
    combined.boundsTree=new MeshBVH(combined)
    const refs=new Uint8Array(combined.attributes.position.count).fill(2)
    const result=patchFraming(combined,refs,shot,target,[shot,second])?.framing
    expect(result?.stations).toEqual([])
    combined.dispose()
    block.dispose()
  }
  mesh.dispose()
})

it('negotiates framing and mask capabilities independently, keeping four targets inside each client budget',()=>{
  const {mesh,support,shot,target}=fixture()
  const framing=patchFraming(mesh,support,shot,target)!.framing!
  const hub=new LiveHub()
  const id='0661a887-7f51-4773-bc4a-d17083b2653d'
  const plan:PatchPlan={id,scene:id,title:'Scene'.repeat(24),expires:Date.now()+60000,
    tasks:[1,2,3,4].map(frame=>({frame,source:id,shot:frame,aim:'level',cue:'overlap',position:[1.23,1.28,1.5],
      direction:[0,0,-1],coverage:shot.coverage,target:target.target,tiles:target.tiles,missingMask:shot.missingMask,framing}))}
  try {
    hub.offer(plan,'not-used')
    const request={guidance:true,accepted:id}
    const read=(flags:object,limit:number)=>{
      const next=hub.sync({...request,...flags},[],false)!
      expect(Buffer.byteLength(JSON.stringify({ok:true,plan:next}))).toBeLessThan(limit)
      return next.tasks[0]
    }
    for(const old of [read({},8192),read({patchFraming:true},8192)]) {
      expect(old.framing).toBeUndefined()
      expect(old.missingMask).toBeUndefined()
    }
    const previous=read({preciseGaps:true},16384)
    expect(previous.framing).toBeUndefined()
    expect(previous.missingMask).toBe(shot.missingMask)
    expect(read({preciseGaps:true,patchFraming:true},32768).framing).toEqual(framing)
    expect(hub.summary).toMatchObject({accepted:true,framed:4,precise:4})
    const pair=[{frame:1,offset:[0,0,0] as [number,number,number]},{frame:2,offset:[.21,.01,-.04] as [number,number,number]}]
    for(const task of plan.tasks) task.framing={...framing,stations:task.frame===1?[]:pair}
    const ranked=prioritize(plan.tasks)
    expect(ranked.map(t=>t.frame)).toEqual([2,3,4,1])
    expect(plan.tasks[0].frame).toBe(1)
    expect(stops({...plan,tasks:ranked})[0]).toEqual({frame:2,pair:[1,2],lateralCm:21})
    expect(read({preciseGaps:true,patchFraming:true},32768).framing?.stations).toBeUndefined()
    expect(hub.summary?.order).toBeUndefined()
    expect(read({preciseGaps:true,patchFraming:true,patchStations:true},32768).framing?.stations).toEqual([])
    expect(hub.summary?.order?.[1]).toEqual({frame:2,pair:[1,2],lateralCm:21})
    const example=patchFraming(mesh,support,shot,target,[shot,{...shot,frame:2,position:[.22,0,0]}])!.framing!
    for(const task of plan.tasks) task.framing=example
    const sent=read({preciseGaps:true,patchFraming:true,patchStations:true},32768).framing!
    expect(sent.stations).toEqual([{frame:1,offset:[0,0,0]},{frame:2,offset:[.22,0,0]}])
    plan.anchor={source:id,frame:1,shot:1,pitch:-13}
    const current={...request,preciseGaps:true,patchStations:true,patchFraming:true}
    expect(hub.sync(current,[],false)?.anchor).toBeUndefined()
    const updated=hub.sync({...current,poseGuide:true},[],false)!
    expect(updated.anchor).toEqual(plan.anchor)
    const station=updated.tasks[0].framing?.stations?.[1]
    expect(station?.aim).toEqual(example.stations![1].preview!.forward)
    expect(station?.preview).toBeUndefined()
    expect(Buffer.byteLength(JSON.stringify({ok:true,plan:updated}))).toBeLessThan(32768)
    expect(hub.summary?.order?.[0].previews?.[1].edges.length).toBeGreaterThan(12)
    expect(example.stations![0].preview?.mark).toHaveLength(2)
    expect(read({preciseGaps:true,patchStations:true},16384).framing).toBeUndefined()
    expect(hub.summary?.order).toBeUndefined()
    expect(read({preciseGaps:true},16384).framing).toBeUndefined()
    expect(hub.summary?.framed).toBeUndefined()
    expect(plan.tasks[0].framing).toBeDefined()
  } finally { hub.reset(); mesh.dispose() }
})
