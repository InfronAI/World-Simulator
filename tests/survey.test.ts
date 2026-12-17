import { it, expect } from 'vitest'
import { checkQuality, type Quality, type Sector } from '../src/capture'
import { bucket, heatPath, summarize } from '../src/survey'
import { gapPaths } from '../src/viewpoints'
import { LiveHub, checkPacket } from '../server/live'

const score={viewCoverage:.75,weakViews:2}
const cells:Sector[]=Array.from({length:36},()=>[0,0,0])
cells[0]=[9216,9216,1]
cells[12]=[4608,9216,1]
const example:Quality={input:'arkit',method:'motion',floor:'arkit',extracted:2,registered:2,used:2,voxel:.025,
  medianValidFraction:.62,objects:0,features:20,sensorFrames:0,start:[0,1,0],origin:[0,0,0],
  surface:{...score,planes:0,previewTriangles:0,sectors:cells,comparison:{before:score,after:score,extra:score,count:1,targets:[]}}}
it('checks calibrated rays, previous denominator and estimate categories',()=>{
  const q=example.surface!
  expect(checkQuality(example)).toBe(false)
  const first={viewCoverage:1,weakViews:0}, second={viewCoverage:.5,weakViews:1}
  const good={...q,weakViews:1,comparison:{before:second,after:first,extra:second,count:1,targets:[{frame:1,before:.5,after:1}]}}
  expect(checkQuality({...example,surface:good})).toBe(true)
  const target={frame:1,before:.5,after:1,gapRays:100,recoveredRays:100}
  const valid=(targets:(typeof target)[])=>checkQuality({...example,surface:{...good,comparison:{...good.comparison,targets}}})
  expect(valid([target])).toBe(true)
  expect(valid([target,target])).toBe(false)
  for(const edit of [{gapRays:0},{gapRays:4609},{recoveredRays:99},{recoveredRays:101},{recoveredRays:1.5}])
    expect(valid([{...target,...edit}])).toBe(false)
  const refinement={addedTriangles:12,wallVertices:50,wallEdges:80,bendBefore:5.2,bendAfter:3.1,
    missingBefore:5000,missingAfter:4608}
  expect(checkQuality({...example,surface:{...good,refinement}})).toBe(true)
  const repair={addedTriangles:15,missingBefore:4700,missingAfter:4608,improvedViews:1,
    best:[{frame:2,beforeHits:4516,afterHits:4608}],targets:[{frame:2,gapRays:150,recoveredRays:40}]}
  const repaired={...good,repair,refinement:{...refinement,missingAfter:4700}}
  expect(checkQuality({...example,surface:repaired})).toBe(true)
  expect(checkQuality({...example,surface:{...repaired,refinement}})).toBe(false)
  const prior={...repair,missingBefore:4792,missingAfter:4700,best:[{frame:2,beforeHits:4424,afterHits:4516}]}
  const stitched={...good,repair:prior,edge:repair,refinement:{...refinement,missingAfter:4792}}
  expect(checkQuality({...example,surface:stitched})).toBe(true)
  expect(checkQuality({...example,surface:{...good,edge:repair}})).toBe(true)
  expect(checkQuality({...example,surface:{...stitched,repair}})).toBe(false)
  expect(checkQuality({...example,surface:{...stitched,edge:prior}})).toBe(false)
  expect(checkQuality({...example,surface:{...stitched,edge:{...repair,targets:[{...target,recoveredRays:93}]}}})).toBe(false)
  for (const change of [{missingBefore:4711},{missingAfter:4599},{addedTriangles:0},{improvedViews:0},
    {best:[]},{best:[{frame:3,beforeHits:6,afterHits:98}]},{targets:[{frame:1,gapRays:50,recoveredRays:60}]}])
    expect(checkQuality({...example,surface:{...repaired,repair:{...repair,...change}}})).toBe(false)
  for (const change of [{wallEdges:-1},{bendAfter:NaN},{addedTriangles:3.4},{missingAfter:4607},{missingBefore:20}]) {
    expect(checkQuality({...example,surface:{...good,refinement:{...refinement,...change}}})).toBe(false)
  }
  expect(checkQuality({...example,surface:{...good,overview:[0,.8,-.6]}})).toBe(true)
  for (const overview of [[0,1,0],[0,0,0],[0,.8,-.7],[Infinity,.8,-.6],null])
    expect(checkQuality({...example,surface:{...good,overview}})).toBe(false)
  const meta={edge:816,photos:2,charts:6,photographed:162,triangles:220}
  expect(checkQuality({...example,surface:{...good,texture:meta}})).toBe(true)
  expect(checkQuality({...example,surface:{...good,texture:{...meta,edge:1536,atlas:6144}}})).toBe(true)
  const mixed={...meta,edge:1536,atlas:6144,minEdge:1024,fullEdgePhotos:1}
  expect(checkQuality({...example,surface:{...good,texture:mixed}})).toBe(true)
  for (const edit of [{minEdge:undefined},{minEdge:1536},{minEdge:-1},{fullEdgePhotos:0},{fullEdgePhotos:2},{fullEdgePhotos:undefined}])
    expect(checkQuality({...example,surface:{...good,texture:{...mixed,...edit}}})).toBe(false)
  const extension={base:'Old',extra:'New',matches:128,inliers:90,addedObjects:0,addedTriangles:20,extraFrames:1,scale:1,residual:.04}
  const revisit={angle:.1,shift:.003,floorOffset:.63}
  const calibrated={...example,surface:good,extension:{...extension,revisit}}
  expect(checkQuality(calibrated)).toBe(true)
  for (const edit of [{angle:Infinity},{shift:-1},{angle:3},{floorOffset:1.6},{floorOffset:null}])
    expect(checkQuality({...calibrated,extension:{...extension,revisit:{...revisit,...edit}}})).toBe(false)
  for (const edit of [{photos:3},{edge:1537},{atlas:8192},{charts:0},{photographed:221},{triangles:880001},{edge:560.1}]) {
    expect(checkQuality({...example,surface:{...good,texture:{...meta,...edit}}})).toBe(false)
  }
  for (const edit of [{viewCoverage:.8},{sectors:cells.slice(1)},{weakViews:2},{comparison:{...good.comparison,count:2}}]){
    expect(checkQuality({...example,surface:{...good,...edit}})).toBe(false)
  }
  expect(summarize(cells).map(r=>r.ratio)).toEqual([1,.5,null])
  expect(bucket([0,0,0])).toBe('unknown')
  expect(bucket([96,100,1])).toBe('partial')
  expect(bucket([96,100,2])).toBe('good')
  expect(bucket([60,100,2])).toBe('gap')
  expect(heatPath('A'.repeat(25)+'Q'.repeat(551),0,6)).toBe('M0 0h24v1H0ZM0 1h1v1H0Z')
})
const key='119b2278-81f3-452c-8526-52a455314482'
const shot={id:key,index:1,points:[[0,0,-2],[.001,0,-2],[1,1,-2],[0,0,-10]],upper:1,lower:2,
  k:[100,100,45,50],pose:[[1,0,0,0],[0,-1,0,0],[0,0,-1,0],[0,0,0,1]],jpeg:'/9j/AAABAAAB'}
it('bounds incremental clouds, separates runs and ignores duplicated frames',async()=>{
  expect(checkPacket(shot)).toBe(true)
  for(const edit of [{k:[1,1,1,1]}, {points:[[null,0,0]]},{index:0},{points:Array(241).fill([0,0,0])},{upper:5}])
    expect(checkPacket({...shot,...edit})).toBe(false)
  const hub=new LiveHub()
  try {
    await hub.accept(shot)
    await hub.accept(shot)
    expect(hub.cloud).toMatchObject({received:1,index:1,samples:2,turns:0})
    await hub.accept({...shot,index:2,points:[[1,1.2,-2]]})
    expect(hub.info).toMatchObject({received:2,samples:3})
    expect(hub.info).not.toHaveProperty('jpeg')
    await hub.accept({...shot,id:crypto.randomUUID(),points:[]})
    expect(hub.info).toMatchObject({received:1,samples:0})
    await expect(hub.accept({...shot,plan:key})).rejects.toThrow()
    hub.clear()
    expect(hub.cloud).toBeUndefined()
  } finally {hub.reset()}
})

it('maps rescan rays to their original pixel rows and rejects inconsistent hits',()=>{
  const mask='e'+'0'.repeat(2302)+'1'
  expect(gapPaths(mask,'c'+'0'.repeat(2303))).toEqual({
    size:4,hits:2,recovered:'M0 0H2v1H0Z',remaining:'M2 0H3v1H2ZM95 95H96v1H95Z'})
  expect(gapPaths(mask,'f'.repeat(2304))).toBeUndefined()
  expect(gapPaths(mask.slice(1),mask)).toBeUndefined()
  expect(gapPaths(mask,undefined)).toBeUndefined()
})
