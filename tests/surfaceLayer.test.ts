import { expect, it } from 'vitest'
import * as T from 'three'
import { detailLayer, sideGeometry } from '../src/surfaceLayer'

function panels() {
  const geometry=new T.BufferGeometry()
  // Two thin vertical panels separated by an opening, a table and a skirting edge.
  const vertices=[
    -1,0,0, -.3,0,0, -.3,1,0, -1,1,0,
    .3,0,0, 1,0,0, 1,1,0, .3,1,0,
    0,.6,0, 1,.6,1, 1,.6,0,
    0,0,0, 1,0,0, .5,.04,0,
  ]
  geometry.setAttribute('position',new T.Float32BufferAttribute(vertices,3))
  geometry.setAttribute('color',new T.Float32BufferAttribute(vertices.map(()=>.5),3))
  geometry.setAttribute('uv',new T.Float32BufferAttribute(new Float32Array(vertices.length/3*2),2))
  geometry.setIndex([0,1,2,2,3,0,4,5,6,6,7,4,8,9,10,11,12,13])
  geometry.computeVertexNormals()
  return geometry
}

it('draws supported vertical faces only, without using the front photo, adding vertices or filling a doorway',()=>{
  const source=panels()
  const ids=source.index!.array.slice()
  const support=new Uint8Array(14)
  support[0]=support[8]=support[11]=1
  const sides=sideGeometry(source,support,1)!
  expect(sides.getAttribute('position')).toBe(source.getAttribute('position'))
  expect(sides.getAttribute('color')).toBe(source.getAttribute('color'))
  expect(sides.hasAttribute('uv')).toBe(false)
  expect(Array.from(sides.index!.array)).toEqual([0,1,2,2,3,0])
  expect(source.index!.array).toEqual(ids)
  expect(source.drawRange.count).toBe(Infinity)
  const legacy=sideGeometry(source,undefined,1)!
  expect(legacy.index!.count).toBe(12)
  const mesh=new T.Mesh(legacy,new T.MeshBasicMaterial({side:T.BackSide}))
  const visible=(x:number)=>new T.Raycaster(new T.Vector3(x,.5,-1),new T.Vector3(0,0,1)).intersectObject(mesh).length
  expect(visible(-.5)).toBeGreaterThan(0)
  expect(visible(0)).toBe(0)
  expect(visible(.5)).toBeGreaterThan(0)
  expect(sideGeometry(source,new Uint8Array(14),1)).toBeUndefined()
  expect(sideGeometry(source,new Uint8Array(16),1)).toBeUndefined()
  expect(sideGeometry(source,undefined,NaN)).toBeUndefined()
  expect(sideGeometry(source.scale(3,3,3),support,3)!.index!.array).toEqual(sides.index!.array)
})

it('clips all reverse display modes and never exposes them to picking',()=>{
  const source=panels()
  const cuts=[new T.Plane(new T.Vector3(0,1,0),-.2)]
  const view=detailLayer(sideGeometry(source,undefined,1)!,cuts,T.BackSide)
  const ray=new T.Raycaster(new T.Vector3(-.5,.5,-1),new T.Vector3(0,0,1))
  expect(view.layer.visible).toBe(false)
  for (const style of ['color','clay','marker','edges'] as const) {
    view.update(true,style)
    expect(view.layer.material).toMatchObject({side:T.BackSide,stencilFunc:T.EqualStencilFunc,
      stencilRef:4,stencilFuncMask:3,stencilZPass:T.ReplaceStencilOp,stencilWrite:true,depthTest:true})
    expect(view.layer.material.clippingPlanes).toBe(cuts)
    expect(ray.intersectObject(view.layer)).toHaveLength(0)
  }
  view.update(false,'color')
  expect(view.layer.visible).toBe(false)
  view.dispose()
  expect(source.index!.count).toBe(18)
})
