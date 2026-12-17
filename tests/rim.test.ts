import { expect, it } from 'vitest'
import * as T from 'three'
import { rimGeometry, rimNear } from '../src/rim'
import { rimColors, validSamples } from '../src/rimSamples'
import { detailLayer } from '../src/surfaceLayer'
import { balanceAttributes } from '../src/balance'
import type { Vec3 } from '../src/scene'

function sheet(vertices:number[],indices:number[]) {
  const m=new T.BufferGeometry()
  m.setAttribute('position',new T.Float32BufferAttribute(vertices,3))
  m.setAttribute('color',new T.Float32BufferAttribute(vertices.map(()=>.2),3))
  m.setIndex(indices)
  m.computeVertexNormals()
  balanceAttributes(m,new Uint8Array(vertices.length/3*4).fill(100))
  return m
}

function ring(radius=.085,open=false) {
  const vertices:number[]=[],indices:number[]=[]
  for(const r of [radius,radius+.04]) for(let i=0;i<12;i++){
    const t=i*Math.PI/6
    vertices.push(Math.cos(t)*r,1+Math.sin(t)*r,0)
  }
  for(let i=0;i<(open?11:12);i++){
    const j=(i+1)%12
    indices.push(i,i+12,j,j,i+12,j+12)
  }
  return sheet(vertices,indices)
}

const ray=(g:T.BufferGeometry,x=0,y=1,z=1,direction=[0,0,-1])=>
  new T.Raycaster(new T.Vector3(x,y,z),new T.Vector3(...direction))
    .intersectObject(new T.Mesh(g,new T.MeshBasicMaterial())).length>0

it.each([.5,1,2.5])('interpolates a bounded hole at scale %d while leaving the measured mesh alone',s=>{
  const m=ring().scale(s,s,s)
  const source=m.index!.array.slice(), colors=m.attributes.surveyColor.array.slice()
  const patch=rimGeometry(m,new Uint8Array(24).fill(2),[3*s,3*s,3*s],s)!
  expect(patch.userData.panelCount).toBeGreaterThan(10)
  expect(ray(patch,.001*s,s)).toBe(true)
  expect(ray(patch,.12*s,s)).toBe(false)
  expect(ray(patch,.001*s,s,-1,[0,0,1])).toBe(false)
  expect(ray(m,.001*s,s)).toBe(false)
  expect(patch.userData.fade.some((x:number)=>x===0)).toBe(true)
  expect(patch.userData.fade.some((x:number)=>x===1)).toBe(true)
  expect(m.index!.array).toEqual(source)
  expect(m.attributes.surveyColor.array).toEqual(colors)
})

it('rejects open contours, exterior outlines, missing support, large openings and moved objects',()=>{
  const support=new Uint8Array(24).fill(2), size:Vec3=[4,3,4]
  expect(rimGeometry(ring(.085,true),support,size,1)).toBeUndefined()
  expect(rimGeometry(ring(.34),support,size,1)).toBeUndefined()
  expect(rimGeometry(ring(),support.slice(1),size,1)).toBeUndefined()
  expect(rimGeometry(ring(),support,size,0)).toBeUndefined()
  expect(rimGeometry(ring(),new Uint8Array(24).fill(1),size,1)).toBeUndefined()
  const m=ring()
  m.userData.scanSurface={}
  expect(rimGeometry(m,support,size,1)).toBeUndefined()
  const panel=ring()
  panel.setIndex([...panel.index!.array,...Array.from({length:10},(_,i)=>[0,i+1,i+2]).flat()])
  expect(rimGeometry(panel,support,size,1)).toBeUndefined()
})

function slab(open=false,drop=0) {
  const p:number[]=[],f:number[]=[]
  for(let i=-11;i<=11;i++) for(let j=-11;j<=11;j++){
    if(Math.abs(i)<4 && (Math.abs(j)<4 || open && j>=4)) continue
    const x=i*.045,z=j*.045,y=2.5-(i>0?drop:0),k=p.length/3
    p.push(x,y,z,x+.01,y,z,x,y,z+.01)
    f.push(k,k+1,k+2)
  }
  const mesh=sheet(p,f)
  return rimGeometry(mesh,new Uint8Array(p.length/3).fill(2),[2,2.7,2],1)!
}
it('requires support around the ceiling and never spans a step or seals the room from above',()=>{
  const surface=slab()
  expect(ray(surface,.004,0,.01,[0,1,0])).toBe(true)
  expect(ray(surface,.004,3,.01,[0,-1,0])).toBe(false)
  expect(ray(slab(true),.004,0,.15,[0,1,0])).toBe(false)
  expect(ray(slab(false,.24),.004,0,.01,[0,1,0])).toBe(false)
  expect(ray(surface,.6,0,.01,[0,1,0])).toBe(false)
})

it('reserves original, preview and seam samples, discards lens artefacts in all styles and ignores picks',()=>{
  const patch=rimGeometry(ring(),new Uint8Array(24).fill(2),[3,3,3],1)!
  const layer=detailLayer(patch,[],T.FrontSide,{near:rimNear,gain:{value:1}})
  expect(layer.layer.renderOrder).toBeGreaterThan(5)
  for(const style of ['marker','edges','clay','color'] as const){
    layer.update(true,style)
    const shader={vertexShader:'#include <begin_vertex>',fragmentShader:'#include <clipping_planes_fragment>',
      uniforms:{}} as T.WebGLProgramParametersWithUniforms
    layer.layer.material.onBeforeCompile(shader,{} as T.WebGLRenderer)
    expect(shader.fragmentShader).toContain('gl_FragCoord.w * rimNear')
    expect(shader.uniforms.rimNear.value).toBe(.2)
    if(style==='color') expect(shader.uniforms.surveyGain.value).toBe(1)
    expect(layer.layer.material).toMatchObject({stencilRef:0,stencilFuncMask:7,stencilFunc:T.EqualStencilFunc})
    const panel=layer.panel!.mesh
    expect(panel.visible).toBe(true)
    expect(panel.geometry.drawRange.count).toBe(3*patch.userData.panelCount)
    expect(panel.renderOrder).toBeGreaterThan(1)
    expect(panel.renderOrder).toBeLessThan(2)
    expect(panel.material).toMatchObject({stencilRef:2,stencilFuncMask:7,stencilFunc:T.EqualStencilFunc,
      depthFunc:T.LessDepth,stencilZPass:T.KeepStencilOp})
    expect(panel.material.onBeforeCompile).toBe(layer.layer.material.onBeforeCompile)
    layer.update(true,style,false)
    expect(panel.visible).toBe(false)
    expect(new T.Raycaster(new T.Vector3(.001,1,1),new T.Vector3(0,0,-1)).intersectObject(layer.layer)).toHaveLength(0)
  }
  layer.dispose()
})

it('pins sparse colours to the original coordinates, rejects duplicate samples and returns to the prior away from cameras',()=>{
  const g=sheet([0,0,0,1,0,0,0,1,0],[0,1,2])
  g.setAttribute('surveyColor',new T.Float32BufferAttribute(new Float32Array(12).fill(.4),4))
  const bytes=new Uint8Array(3*12+8*3)
  new Float32Array(bytes.buffer,0,9).set(g.attributes.position.array)
  for(let j=0;j<3;j++) bytes.set([1,0,j,0,250,100,50,255],36+8*j)
  const info={vertices:3,covered:1,samples:3}
  expect(validSamples(bytes,info,3)).toBe(true)
  const repeated=bytes.slice()
  repeated[46]=0
  expect(validSamples(repeated,info,3)).toBe(false)
  expect(validSamples(bytes,info,2)).toBe(false)
  expect(validSamples(bytes.slice(1),info,3)).toBe(false)
  expect(rimColors(g,bytes,info,2)).toBeUndefined()
  const sample=rimColors(g,bytes,info,1)!
  const shots=[0,1,2].map(x=>({position:[x,0,0] as Vec3}))
  const prior=g.attributes.surveyColor.array.slice()
  sample(new T.Vector3(),shots)
  expect(g.attributes.surveyColor.getX(1)).toBeGreaterThan(.95)
  sample(new T.Vector3(),shots,0)
  expect(g.attributes.surveyColor.array).toEqual(prior)
  sample(new T.Vector3(6,6,6),shots)
  expect(g.attributes.surveyColor.array).toEqual(prior)
  g.attributes.position.setXYZ(1,0,1,0)
  g.attributes.position.setXYZ(2,1,0,0)
  rimColors(g,bytes,info,1)!(new T.Vector3(),shots)
  expect(g.attributes.surveyColor.getX(2)).toBeGreaterThan(.95)
  expect(g.attributes.surveyColor.getX(1)).toBeCloseTo(.4)
})
