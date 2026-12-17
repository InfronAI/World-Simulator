import { it, expect } from 'vitest'
import { BufferAttribute, BufferGeometry } from 'three'
import { readAtlas } from '../src/scene'
import { photoGeometry } from '../src/texture'
import { balanceAttributes } from '../src/balance'

it('projects colour confidence onto duplicated UV corners while preserving original colours',()=>{
  const mesh=new BufferGeometry()
  mesh.setAttribute('position',new BufferAttribute(new Float32Array(12),3))
  const rgb=new Uint8Array(12).fill(88)
  mesh.setAttribute('color',new BufferAttribute(rgb,3,true))
  mesh.setIndex([0,1,2,2,3,0])
  const photo=photoGeometry(mesh,new Uint16Array(12))
  const colors=Uint8Array.from({length:16},(_,i)=>i)
  expect(()=>balanceAttributes(mesh,colors.slice(0,12),photo)).toThrow()
  balanceAttributes(mesh,colors,photo)
  expect(mesh.attributes.color.array).toBe(rgb)
  expect([...photo.attributes.surveyColor.array]).toEqual([...colors.slice(0,12),...colors.slice(8),...colors.slice(0,4)])
  expect(mesh.attributes.surveyColor.normalized).toBe(true)
  expect(photo.attributes.surveyColor.getW(3)).toBeCloseTo(11/255)
})

it('keeps the input surface and fades inconsistent seams to the same base color',()=>{
  const g=new BufferGeometry()
  g.setAttribute('position',new BufferAttribute(new Float32Array([0,0,0,1,0,0,1,1,0,0,1,0]),3))
  g.setAttribute('color',new BufferAttribute(new Uint8Array(12).fill(127),3,true))
  g.setIndex([0,1,2,2,3,0])
  const uv=new Uint16Array([9,8,1000,2,555,5,333,2,222,2,9,8])
  const photo=photoGeometry(g,uv)
  expect([...photo.attributes.weight.array]).toEqual([255,255,0,0,255,255])
  expect([...photo.attributes.position.array].slice(9)).toEqual([1,1,0,0,1,0,0,0,0])
  expect(g.attributes.uv).toBeUndefined()
  expect([...g.index!.array]).toEqual([0,1,2,2,3,0])
  expect(()=>photoGeometry(g,uv.slice(2))).toThrow()
  const fallback=photoGeometry(g,new Uint16Array(12))
  expect(fallback.attributes.weight.array.every(x=>!x)).toBe(true)
  g.dispose()
  photo.dispose()
  fallback.dispose()
})

it('skips invalid dimensions or partial UV data before decoding a texture',async()=>{
  const head=Uint8Array.of(255,216,255,192,0,17,8,16,0,16,0,3)
  const uv=new Blob([new Uint8Array(12)])
  expect(await readAtlas(new Blob([head]),uv)).toBeDefined()
  expect(await readAtlas(new Blob([head]),uv.slice(0,11))).toBeUndefined()
  head[7]=24
  expect(await readAtlas(new Blob([head]),uv)).toBeUndefined()
  head[9]=24
  expect(await readAtlas(new Blob([head]),uv)).toBeDefined()
  head[7]=32
  expect(await readAtlas(new Blob([head]),uv)).toBeUndefined()
  expect(await readAtlas(new Blob([head.slice(0,3)]),uv)).toBeUndefined()
})
