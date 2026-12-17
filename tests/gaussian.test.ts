import { expect, it, vi } from 'vitest'
import { BufferAttribute, PlaneGeometry, Vector3 } from 'three'
import { fitGaussians, gaussianLayer, ViewOrder } from '../src/gaussian'

it('orders transparent Gaussians far to near, including equal depth and reversed directions',()=>{
  const order = new ViewOrder(new Float32Array([0,0,-3,1, 1,0,-5,1, -1,0,-2,1]),3)
  expect(order.update(new Vector3(0,0,-1))).toBe(true)
  expect([...order.indices]).toEqual([1,0,2])
  expect(order.update(new Vector3(0,0,-1))).toBe(false)
  order.update(new Vector3(0,0,1))
  expect([...order.indices]).toEqual([2,0,1])
  order.update(new Vector3(0,1,0))
  expect([...order.indices]).toEqual([0,1,2])
})

it('fits local tangent planes at metric scale and disposes the display textures',()=>{
  const geometry=new PlaneGeometry(2,2,2,2)
  geometry.setAttribute('color',new BufferAttribute(new Uint8Array(27).fill(128),3,true))
  const {center,axes,rgb,n}=fitGaussians(geometry)
  expect(n).toBe(9)
  expect([...axes.slice(0,3)]).toEqual([128,128,255])
  expect(rgb[0]).toBe(128)
  const bigger=geometry.clone().scale(2,2,2)
  const fitted=fitGaussians(bigger)
  for (let i=0;i<4*n;i++) expect(fitted.center[i]).toBeCloseTo(2*center[i])
  const {layer}=gaussianLayer(geometry)
  const dispose=vi.fn()
  for (const key of ['centers','axes','colors']) layer.material.uniforms[key].value.addEventListener('dispose',dispose)
  expect(layer.geometry.instanceCount).toBe(9)
  layer.material.dispose()
  expect(dispose).toHaveBeenCalledTimes(3)
  layer.geometry.dispose()
  geometry.dispose()
  bigger.dispose()
})
