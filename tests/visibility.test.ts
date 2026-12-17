import { expect, it } from 'vitest'
import * as T from 'three'
import { hiddenFaces } from '../src/visibility'
import { overviewDirection, sectionBounds, sectionPlanes } from '../src/cutaway'
import { reviewBacking, surfaceLayers } from '../src/surfaceLayer'
import { readViewpoints } from '../src/viewpoints'
import type { Vec3 } from '../src/scene'

function scene(eyes=[-.15,.15],depth=2,scale=1) {
  const cameras=eyes.map(x=>[x,0,0, 0,0,-1, 0,1,0, 75,75,49.5,49.5,100,100])
  const views=readViewpoints({cameras,sources:[{count:eyes.length}],hits:eyes.map(()=>0)},eyes.length,scale)
  const xyz=new Float32Array([
    -.3,-.3,-1, .3,-.3,-1, .3,.3,-1, -.3,.3,-1,
    -.04,-.04,-depth, .04,-.04,-depth, 0,.04,-depth,
  ]).map(x=>x*scale)
  const support=Uint8Array.of(2,1,1,2,0,0,0)
  const triangles=Uint32Array.of(0,1,2,0,2,3,4,5,6)
  return {views,xyz,support,triangles,scale}
}

it('requires two separated viewpoints behind an observed front surface',()=>{
  for (const scale of [.4,1,3]) {
    expect([...hiddenFaces(scene(undefined,2,scale))]).toEqual([0,0,1])
    for (const eyes of [[0],[-.03,.03],[-.15,.15,.8],[.8,-.15,.15]]) {
      expect([...hiddenFaces(scene(eyes,2,scale))]).toEqual([0,0,0])
    }
    expect(hiddenFaces(scene(undefined,1.03,scale))[2]).toBe(0)
    expect(hiddenFaces(scene(undefined,.95,scale))[2]).toBe(0)
  }
  const s=scene()
  s.triangles.set([2,1,0,3,2,0])
  expect(hiddenFaces(s)[2]).toBe(0)
})
it('protects a single observation, open edges and the neighbouring surface',()=>{
  const s=scene()
  s.support[6]=1
  expect(hiddenFaces(s)[2]).toBe(0)
  s.support[6]=0
  s.support[2]=0
  expect(hiddenFaces(s)[2]).toBe(0)
  s.support[2]=1
  s.triangles=new Uint32Array([...s.triangles,2,3,4])
  expect([...hiddenFaces(s)]).toEqual([0,0,0,0])
  s.triangles[0]=10
  expect(()=>hiddenFaces(s)).toThrow(/out of bounds/)
  expect(()=>hiddenFaces({...s,scale:NaN})).toThrow()
})
it('fills uncovered camera samples only, preserving the front pass and leaving point clouds alone',()=>{
  const paint=new T.MeshBasicMaterial(),clay=new T.MeshStandardMaterial()
  const mesh=new T.Mesh<T.BufferGeometry,T.Material>(new T.BufferGeometry(),paint)
  const photo=new T.Mesh(new T.BufferGeometry(), new T.MeshBasicMaterial())
  const backing=reviewBacking(mesh,photo,clay)
  const {layer}=backing
  expect(layer.visible).toBe(false)
  mesh.visible=false
  backing.update(true)
  expect(layer.visible).toBe(true)
  expect(layer.renderOrder).toBeGreaterThan(photo.renderOrder)
  expect(layer.material).toMatchObject({side:T.BackSide,stencilWrite:true,stencilRef:0,stencilFunc:T.EqualStencilFunc})
  for (const m of [paint,photo.material,clay]) {
    expect(m).toMatchObject({side:T.FrontSide,stencilWrite:true,stencilRef:1,stencilZPass:T.ReplaceStencilOp})
  }
  mesh.visible=true
  photo.visible=false
  mesh.material=clay
  mesh.geometry.setDrawRange(0,12)
  backing.update(true)
  expect(layer.geometry.drawRange.count).toBe(12)
  expect(layer.material).toBeInstanceOf(T.MeshStandardMaterial)
  mesh.visible=false
  backing.update(true)
  expect(layer.visible).toBe(false)
  mesh.visible=true
  backing.update(false)
  expect(layer.visible).toBe(false)
  for (const m of [paint,photo.material,clay]) expect(m.stencilWrite).toBe(false)
  backing.dispose()
})

it('preserves original indices, shared colours and the photo corner order',()=>{
  const {xyz,triangles}=scene()
  const mesh=new T.Mesh(new T.BufferGeometry())
  mesh.geometry.setAttribute('position',new T.BufferAttribute(xyz,3))
  mesh.geometry.setAttribute('color',new T.BufferAttribute(new Uint8Array(xyz.length),3,true))
  mesh.geometry.setIndex(new T.BufferAttribute(triangles,1))
  const photo=new T.Mesh(mesh.geometry.toNonIndexed())
  const layers=surfaceLayers(mesh,photo,Uint8Array.of(0,1,0))!
  expect(layers.count).toBe(1)
  expect(layers.solid.geometry.attributes.color).toBe(mesh.geometry.attributes.color)
  expect([...layers.solid.geometry.index!.array]).toEqual([0,1,2,4,5,6])
  expect([...layers.textured!.geometry.index!.array]).toEqual([0,1,2,6,7,8])
  expect([...layers.marked.geometry.index!.array]).toEqual([0,2,3])
  expect([...mesh.geometry.index!.array]).toEqual([0,1,2,0,2,3,4,5,6])
  expect(photo.geometry.index).toBeNull()
  expect(surfaceLayers(mesh,photo,Uint8Array.of(0,0,0))).toBeUndefined()
  expect(()=>surfaceLayers(mesh,photo,Uint8Array.of(0,0,2))).toThrow()
})

it('only opens near sides from above and preserves the edge of the entire floor',()=>{
  const xyz=Float32Array.of(-2,0,-2, 2,0,-2, 2,2.5,2, -2,2.5,2)
  const normals=new Float32Array(xyz.length), support=Uint8Array.of(1,1,2,2)
  expect(sectionBounds(xyz,normals,support,1,1)).toBeUndefined()
  expect(sectionBounds(xyz,normals,new Uint8Array(),2.5,1)).toBeUndefined()
  for (const interior of [false,true]) for (const scale of [.4,1,3]) {
    const room=sectionBounds(xyz.map(n=>n*scale),normals,support,2.5*scale,scale,
      Float32Array.of(2.15*scale,0,0),interior)!
    const retained=(eye:Vec3,point:Vec3)=>sectionPlanes(room,eye.map(n=>n*scale) as Vec3)
      .every(([x,y,z,c])=>(x*point[0]+y*point[1]+z*point[2])*scale+c>=-1e-6)
    expect(retained([0,1.5,0],[0,2.5,0])).toBe(true)
    expect(retained([0,6,0],[0,2.5,0])).toBe(false)
    expect(retained([6,6,0],[2,1.9,0])).toBe(false)
    expect(retained([-6,6,0],[2,1.9,0])).toBe(true)
    expect(retained([6,1.5,0],[2,1.9,0])).toBe(true)
    expect(retained([6,6,6],[2.15,.2,2])).toBe(true)
  }
})

function strip(right:number) {
  const s=scene()
  const xyz=[...s.xyz.slice(0,12),right,-.3,-1,right,.3,-1]
  const indices=[0,1,2,0,2,3,1,4,2,4,5,2]
  // A narrow detached strip. Only the end lies behind the sparsely observed extension.
  for (let i=0;i<=24;i++) {
    const x=-.2+i/30
    xyz.push(x,-.04,-2,x,.04,-2)
    const a=6+i*2
    if (i<24) indices.push(a,a+2,a+1,a+1,a+2,a+3)
  }
  const support=new Uint8Array(xyz.length/3)
  support.fill(2,0,4)
  return {...s,support,xyz:Float32Array.from(xyz),triangles:Uint32Array.from(indices)}
}

it('checks an isolated mesh against the connected wall and protects exposed tips',()=>{
  const complete=strip(.6)
  expect(hiddenFaces(complete).slice(4).every(n=>n===1)).toBe(true)
  const reversed=strip(.6)
  reversed.triangles.set([1,2,4,4,2,5],6)
  expect(hiddenFaces(reversed).at(-1)).toBe(0)
  const partial=hiddenFaces(strip(.36)).slice(4)
  expect(partial[0]).toBe(1)
  expect(partial.at(-1)).toBe(0)
  complete.support[6]=1
  expect(hiddenFaces(complete).at(-1)).toBe(0)
})

it('keeps a face visible through a thin gap even when all its corners are occluded',()=>{
  const s=scene()
  const wall=(lo:number,hi:number)=>[-.4,lo,-1, .4,lo,-1, .4,hi,-1, -.4,hi,-1]
  const through=(gap:number)=>hiddenFaces({...s,
    xyz:new Float32Array([...wall(-.4,-gap),...wall(gap,.4),...s.xyz.slice(12)]),
    support:Uint8Array.of(1,2,2,1,1,2,2,1,0,0,0),
    triangles:Uint32Array.of(0,1,2,0,2,3,4,5,6,4,6,7,8,9,10)})
  expect(through(-.005).at(-1)).toBe(1)
  expect(through(.003).at(-1)).toBe(0)
  // Only the upper quarter of the slanted edge is visible in the slit.
  const slit=hiddenFaces({...s,
    xyz:new Float32Array([...wall(-.4,.009),...wall(.011,.4),...s.xyz.slice(12)]),
    support:Uint8Array.of(1,2,2,1,1,2,2,1,0,0,0),
    triangles:Uint32Array.of(0,1,2,0,2,3,4,5,6,4,6,7,8,9,10)})
  expect(slit.at(-1)).toBe(0)
})

it('rechecks a split wall island but keeps it when one end is visible or the original is a small object',()=>{
  function wall(right:number,high:number,scale=1) {
    const s=strip(right)
    const v=s.support.length
    const support=new Uint8Array(v+1)
    support.set(s.support)
    support[6]=support[v]=2
    const xyz=Float32Array.from([...s.xyz,-.22,high,-2],x=>x*scale)
    const triangles=Uint32Array.from([...s.triangles,6,7,v])
    const views=scene(undefined,2,scale).views
    return {support,xyz,triangles,scale,views}
  }
  for (const scale of [.4,1,3]) {
    const s=wall(.6,2,scale)
    let removed=0
    const result=hiddenFaces(s,undefined,(count,faces)=>{ expect(count).toBe(1); removed=faces })
    expect(removed).toBeGreaterThan(0)
    expect(result[4]).toBe(0)
    expect(result.at(-2)).toBe(1)
    expect(result.at(-1)).toBe(0)
    expect(hiddenFaces(wall(.36,2,scale)).at(-2)).toBe(0)
    expect(hiddenFaces(wall(.6,.77,scale)).at(-2)).toBe(0)
    s.support[s.support.length-2]=1
    expect(hiddenFaces(s).at(-2)).toBe(0)
  }
})

it('compares scans at the same requested azimuth without altering elevation or saved poses',()=>{
  const original:Vec3=[.36,.8,.48]
  const next:Vec3=[0,.8,-.6]
  for (const value of [null,undefined,'',' ', 'NaN','1e3','361','0xff','-390.1'])
    expect(overviewDirection(original,value)).toBe(original)
  const fromOld=overviewDirection(original,'150')
  const fromNew=overviewDirection(next,'150')
  expect(fromOld).toEqual(fromNew)
  expect(fromNew[0]).toBeCloseTo(-.3*Math.sqrt(3))
  expect(fromNew[1]).toBe(.8)
  expect(fromNew[2]).toBeCloseTo(.3)
  expect(overviewDirection(next,'0')).toEqual([.6,.8,0])
  expect(overviewDirection(next,'-90')[2]).toBeCloseTo(-.6)
  expect(original).toEqual([.36,.8,.48])
})
