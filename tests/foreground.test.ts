import * as T from 'three'
import { expect, it, vi } from 'vitest'
import { enclosedTops, foregroundGap } from '../src/foreground'
import { detailLayer, previewLayer, reviewBacking } from '../src/surfaceLayer'

function ring(scale=1) {
  const points:number[]=[], normals:number[]=[]
  for(let i=0;i<8;i++){
    const a=i*Math.PI/4
    points.push(.21*Math.cos(a),.68,.21*Math.sin(a))
    normals.push(0,1,0)
  }
  const mesh=new T.BufferGeometry()
  mesh.setAttribute('position',new T.Float32BufferAttribute(points,3))
  mesh.setAttribute('normal',new T.Float32BufferAttribute(normals,3))
  const top=new T.BufferGeometry()
  top.setAttribute('position',new T.Float32BufferAttribute([
    -.03,.65,-.015,0,.65,.03,.03,.65,-.015,
    -.03,0,-.015,0,0,.03,.03,0,-.015,
    0,.65,-.015,0,.65,.03,0,.72,-.015,
  ],3))
  top.setIndex([0,1,2, 0,2,1, 3,4,5, 6,7,8])
  mesh.scale(scale,scale,scale)
  top.scale(scale,scale,scale)
  return {mesh,top,support:new Uint8Array(8).fill(1),scale}
}

it.each([.5,1,3])('requires horizontal support in all directions at scale %f',scale=>{
  const {mesh,top,support}=ring(scale)
  expect([...enclosedTops(mesh,top,support,scale)!]).toEqual([1,0,0,0])
  for(let j=0;j<8;j++){
    support[j]=0
    expect(enclosedTops(mesh,top,support,scale)).toBeUndefined()
    support[j]=2
  }
  mesh.attributes.normal.setY(0,-1)
  expect(enclosedTops(mesh,top,support,scale)).toBeUndefined()
  mesh.attributes.normal.setY(0,1)
  mesh.attributes.position.setY(0,.5*scale)
  expect(enclosedTops(mesh,top,support,scale)).toBeUndefined()
})

it('rejects unsupported surfaces and never turns a wall, floor or edge into a foreground patch',()=>{
  const {mesh,top,support}=ring()
  expect(enclosedTops(mesh,top,undefined,1)).toBeUndefined()
  expect(enclosedTops(mesh,top,support.slice(1),1)).toBeUndefined()
  expect(enclosedTops(mesh,top,support,NaN)).toBeUndefined()
  top.translate(.2,0,0)
  expect(enclosedTops(mesh,top,support,1)).toBeUndefined()
  top.translate(-.2,-.49,0)
  mesh.translate(0,-.49,0)
  expect(enclosedTops(mesh,top,support,1)).toBeUndefined()
})

it('preserves the real stencil bit, tests enclosed tops without moving them and keeps later seams behind',()=>{
  const base=ring(3), cuts=[new T.Plane(new T.Vector3(0,1,0))]
  const original=new T.Mesh(base.mesh,new T.MeshBasicMaterial())
  const render=reviewBacking(original,undefined,new T.MeshStandardMaterial())
  const seams=detailLayer(new T.PlaneGeometry(),cuts,T.FrontSide)
  const preview=previewLayer(base.top,cuts,true,base)
  const {layer,overlap,foreground}=preview
  const probe=foreground!
  const dispose=vi.spyOn(base.top,'dispose')
  const oldIndex=base.top.index!.array.slice()
  expect(probe.geometry.attributes.position).toBe(base.top.attributes.position)
  expect([...probe.geometry.index!.array]).toEqual([0,1,2])
  expect(probe.material).toMatchObject({colorWrite:false,depthWrite:false,depthTest:true,
    stencilWrite:true,stencilFunc:T.EqualStencilFunc,stencilRef:1,stencilZPass:T.ZeroStencilOp})
  const shader={vertexShader:'#include <project_vertex>',uniforms:{}} as T.WebGLProgramParametersWithUniforms
  probe.material.onBeforeCompile(shader,{} as T.WebGLRenderer)
  expect(shader.uniforms.minimumGap.value).toBeCloseTo(foregroundGap*3)
  expect(shader.vertexShader).toContain('gl_Position.z')
  render.update(false,true)
  expect(original.material.stencilRef).toBe(1)
  expect(original.renderOrder).toBeLessThan(layer.renderOrder)
  expect(layer.renderOrder).toBeLessThan(probe.renderOrder)
  expect(probe.renderOrder).toBeLessThan(preview.top!.renderOrder)
  expect(preview.top!.renderOrder).toBeLessThan(overlap.renderOrder)
  expect(preview.top!.geometry).toBe(probe.geometry)
  expect(preview.top!.parent).toBe(probe)
  expect(overlap.renderOrder).toBeLessThan(seams.layer.renderOrder)
  const ray=new T.Raycaster(new T.Vector3(0,5,0),new T.Vector3(0,-1,0))
  for(const style of ['color','clay','marker'] as const) {
    preview.update(true,style,'before')
    expect(layer.material.stencilFunc).toBe(T.AlwaysStencilFunc)
    expect(probe.visible || overlap.visible).toBe(false)
    preview.update(true,style,'edges')
    expect(probe.visible && overlap.visible && layer.visible).toBe(true)
    expect(overlap.material).toMatchObject({stencilFunc:T.EqualStencilFunc,stencilRef:1,depthFunc:T.LessDepth})
    expect(layer.material).toMatchObject({stencilFunc:T.EqualStencilFunc,stencilRef:2,stencilFuncMask:1,
      stencilWrite:true,stencilZPass:T.ReplaceStencilOp,depthWrite:true})
    for(const part of [probe,layer,overlap,preview.top!]){
      expect(part.material.clippingPlanes).toBe(cuts)
      expect(ray.intersectObject(part)).toHaveLength(0)
    }
    preview.update(true,style,'after')
    expect(probe.visible && layer.visible && !overlap.visible).toBe(true)
    preview.update(false,style,'edges')
    expect(probe.visible || layer.visible || overlap.visible).toBe(false)
  }
  expect(base.top.index!.array).toEqual(oldIndex)
  preview.dispose()
  expect(dispose).toHaveBeenCalledTimes(1)
  seams.dispose()
  render.dispose()
})

it('keeps the depth-tested preview on devices without stencil support',()=>{
  const base=ring()
  const preview=previewLayer(base.top,[],false,base)
  preview.update(true,'color','edges')
  expect(preview.layer.visible).toBe(true)
  expect(preview.layer.material.stencilWrite).toBe(false)
  expect(preview.overlap.visible).toBe(false)
  expect(preview.foreground).toBeUndefined()
  preview.dispose()
})
