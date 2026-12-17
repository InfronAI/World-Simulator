import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { createMatcher } from '../src/matching'

const kernel = new Uint8Array(readFileSync('src/hamming.wasm')).buffer

it('returns exact Hamming distances, including ties and the maximum distance', () => {
  const map = new Uint8Array(64)
  map.fill(255, 32)
  const query = new Uint8Array(32 * 3)
  query.fill(255, 64)
  for (const binary of [kernel, undefined]) {
    const search = createMatcher(map, binary)
    expect([...search(query)]).toEqual([0, 0, 0, 2, 0, 256])
    expect([...search(query.subarray(32))]).toEqual([0, 0, 256, 1, 0, 256])
  }
})

it('matches the scalar fallback for real ORB descriptors across memory page boundaries', () => {
  const data = new Uint8Array(readFileSync('public/scenes/sunroom/features.bin'))
  const map = data.slice(0, 32 * 1800)
  const query = data.slice(32 * 1800, 32 * 2350)
  expect(WebAssembly.validate(kernel)).toBe(true)
  const native = createMatcher(map, kernel)
  const fallback = createMatcher(map)
  expect(native(query)).toEqual(fallback(query))
})
