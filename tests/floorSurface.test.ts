import { expect, it } from 'vitest'
import * as T from 'three'
import { floorSurface } from '../src/floorSurface'
import { groundGrid, removeContents } from '../src/geometry'
import { detailLayer, reviewBacking } from '../src/surfaceLayer'

type Rect=[number,number,number,number,number?]
function tiles(...parts:Rect[]) {
  const g=new T.BufferGeometry()
  const points:number[]=[], colors:number[]=[], ids:number[]=[]
  for (const [x0,x1,z0,z1,y=0] of parts) {
    const n=points.length/3
    points.push(x0,y,z0,x0,y,z1,x1,y,z1,x1,y,z0)
    for (let i=0;i<4;i++) colors.push(204,153,51)
    ids.push(n,n+1,n+2,n,n+2,n+3)
  }
  g.setAttribute('position',new T.Float32BufferAttribute(points,3))
  g.setAttribute('color',new T.Uint8BufferAttribute(colors,3,true))
  g.setIndex(ids)
  return g
}

const far:Rect=[.7,1,-1,1,-.03]
function opening(span:number,end:number,level=0) {
  const base:Rect[]=[[-1,-span,-1,1],[span,.7,-1,1,level],[-span,span,-1,-span]]
  if (end<1) base.push([-span,span,end,1])
  return base
}
function reaches(g:T.BufferGeometry | undefined,x:number,z:number) {
  if (!g) return false
  const ray=new T.Raycaster(new T.Vector3(x,.5,z),new T.Vector3(0,-1,0))
  return ray.intersectObject(new T.Mesh(g)).length>0
}

it('bridges a small enclosed hole while preserving source vertices, indices and linear colours',()=>{
  const mesh=tiles(...opening(.036,.036)), estimate=tiles(far)
  const positions=mesh.attributes.position.array.slice(), ids=estimate.index!.array.slice()
  const result=floorSurface(2,2,1,mesh,estimate)!
  expect(result.filled).toBeGreaterThan(0)
  expect(reaches(result.geometry,0,0)).toBe(true)
  expect(result.geometry!.attributes.color.getX(0)).toBeCloseTo(.8)
  expect(mesh.attributes.position.array).toEqual(positions)
  expect(estimate.index!.array).toEqual(ids)
  expect(mesh.getAttribute('normal')).toBeUndefined()
})

it('leaves open notches, large voids, steps and gaps bounded only by estimates empty',()=>{
  for (const parts of [opening(.036,1),opening(.22,.22),opening(.036,.036,.071)]) {
    const result=floorSurface(2,2,1,tiles(...parts),tiles(far))!
    expect(result.filled).toBe(0)
    expect(reaches(result.geometry,0,0)).toBe(false)
  }
  const result=floorSurface(2,2,1,tiles(far),tiles(...opening(.036,.036)))!
  expect(result.filled).toBe(0)
  expect(reaches(result.geometry,0,0)).toBe(false)
})

it('covers a small vertical seam, without stretching a surface across a level change',()=>{
  const mesh=tiles([-1,0,-1,1])
  const estimate=tiles([0,1,-1,1,-.032])
  const floor=floorSurface(2,2,1,mesh,estimate)!
  expect(floor.filled).toBe(0)
  expect(reaches(floor.geometry,0,0)).toBe(true)
  expect(reaches(floor.geometry,.15,0)).toBe(false)
  const other=floorSurface(2,2,1,mesh,tiles([0,1,-1,1,-.085]))!
  expect(other.geometry).toBeUndefined()
  expect(floorSurface(2,2,1,mesh)?.geometry).toBeUndefined()
  const calibrated=floorSurface(4,4,2,mesh.scale(2,2,2),estimate.scale(2,2,2))!
  expect(calibrated.geometry!.index!.count).toBe(floor.geometry!.index!.count)
  expect(calibrated.shadow.image).toEqual(floor.shadow.image)
})

it('keeps the L-shaped shadow separate from preview-only support and releases its texture',()=>{
  const floor=floorSurface(4,4,1,tiles([-1.8,0,-1.8,1.8],[0,1.8,0,1.8]),tiles([0,.9,-1.8,0]))!
  const {image,cols,rows,step}=floor.shadow
  const sample=(x:number,z:number)=>{
    const id=Math.round(x/step+(cols-1)/2)+cols*Math.round(z/step+(rows-1)/2)
    return Array.from(image.subarray(2*id,2*id+2))
  }
  expect(sample(1.4,-1)).toEqual([0,0])
  expect(sample(.45,-1)).toEqual([0,255])
  expect(sample(1,1)).toEqual([255,255])
  expect(sample(-1,0)).toEqual([255,255])
  expect(sample(0,-1)[0]).toBeGreaterThan(50)
  expect(sample(0,-1)[0]).toBeLessThan(200)
  const group=new T.Group()
  const grid=groundGrid(4,4,floor.shadow)
  const texture=grid.material.uniforms.floorMask.value
  let disposed=false
  texture.addEventListener('dispose',()=>{disposed=true})
  group.add(grid)
  removeContents(group)
  expect(disposed).toBe(true)
})

it('rejects undersides, high tabletops and a floor with no usable support',()=>{
  const base=tiles([-1,1,-1,1])
  expect(floorSurface(2,2,1,tiles([-1,1,-1,1,.7]))).toBeUndefined()
  expect(floorSurface(2,2,1,tiles([-.1,.1,-.1,.1]))).toBeUndefined()
  expect(floorSurface(2,2,NaN,base)).toBeUndefined()
  base.index!.array.reverse()
  expect(floorSurface(2,2,1,base)).toBeUndefined()
})

it('draws seams in the unoccupied stencil only, leaving picking and camera review independent',()=>{
  const base=new T.Mesh(tiles([-1,0,-1,1]))
  const estimate=tiles([0,1,-1,1,-.032])
  const photo=new T.Mesh(base.geometry)
  const marker=new T.MeshStandardMaterial(), clay=new T.MeshStandardMaterial()
  const surface=floorSurface(2,2,1,base.geometry,estimate)!
  const joined=detailLayer(surface.geometry!,[],T.FrontSide)
  const backing=reviewBacking(base,photo,clay,marker)
  base.visible=photo.visible=false
  backing.update(false,true)
  expect(backing.layer.visible).toBe(false)
  for (const m of [base.material,photo.material,marker,clay]) {
    expect(m).toMatchObject({stencilWrite:true,stencilRef:1,stencilZPass:T.ReplaceStencilOp})
  }
  for (const style of ['edges','color','marker','clay'] as const) {
    joined.update(true,style)
    expect(joined.layer.material).toMatchObject({stencilWrite:true,stencilFunc:T.EqualStencilFunc,stencilRef:4,stencilFuncMask:3,stencilZPass:T.ReplaceStencilOp})
    expect(joined.layer.renderOrder).toBeGreaterThan(base.renderOrder)
    expect(new T.Raycaster(new T.Vector3(0,.5,0),new T.Vector3(0,-1,0)).intersectObject(joined.layer)).toHaveLength(0)
  }
  joined.update(false,'color')
  base.visible=true
  backing.update(true)
  expect(joined.layer.visible).toBe(false)
  expect(backing.layer.visible).toBe(true)
  backing.update(false)
  expect(marker.stencilWrite).toBe(false)
  joined.dispose()
  backing.dispose()
})
