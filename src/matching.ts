// Exact Hamming search for ORB. Each output triple is the closest query
// descriptor's row number followed by the two smallest distances in bits.
export function createMatcher(descriptors: Uint8Array, kernel?: ArrayBuffer) {
  if (!kernel || !WebAssembly.validate(kernel)) return scalarMatcher(descriptors)
  const { memory, search } = new WebAssembly.Instance(new WebAssembly.Module(kernel)).exports as {
    memory: WebAssembly.Memory
    search: (mapEnd: number, queryEnd: number) => void
  }
  const mapEnd = descriptors.length
  const outputs = descriptors.length / 32 * 3
  const ensure = (bytes: number) => {
    const pages = Math.ceil((bytes - memory.buffer.byteLength) / 65536)
    if (pages > 0) memory.grow(pages)
  }
  ensure(mapEnd + 4 * outputs)
  new Uint8Array(memory.buffer).set(descriptors)
  return (query: Uint8Array) => {
    const end = mapEnd + query.byteLength
    ensure(end + 4 * outputs)
    new Uint8Array(memory.buffer, mapEnd, query.byteLength).set(query)
    search(mapEnd, end)
    return new Uint32Array(memory.buffer, end, outputs)
  }
}

// Portable fallback for browsers without SIMD support.
function scalarMatcher(descriptors: Uint8Array) {
  const popcount = new Uint8Array(1 << 16)
  for (let i = 1; i < popcount.length; i++) popcount[i] = popcount[i >>> 1] + (i & 1)
  const bits = (x: number) => popcount[x & 65535] + popcount[x >>> 16]
  const map = new Uint32Array(descriptors.buffer, descriptors.byteOffset, descriptors.length / 4)
  const out = new Uint32Array(map.length / 8 * 3)
  return (query: Uint8Array) => {
    const photo = new Uint32Array(new Uint8Array(query).buffer)
    for (let i = 0, k = 0; i < map.length; i += 8, k += 3) {
      const a = map[i], b = map[i+1], c = map[i+2], d = map[i+3]
      const e = map[i+4], f = map[i+5], g = map[i+6], h = map[i+7]
      let first = 257, second = 257, best = -1
      for (let j = 0; j < photo.length; j += 8) {
        const distance = bits(a ^ photo[j]) + bits(b ^ photo[j+1]) + bits(c ^ photo[j+2]) + bits(d ^ photo[j+3])
          + bits(e ^ photo[j+4]) + bits(f ^ photo[j+5]) + bits(g ^ photo[j+6]) + bits(h ^ photo[j+7])
        if (distance < first) { second = first; first = distance; best = j }
        else if (distance < second) second = distance
      }
      out[k] = best / 8
      out[k+1] = first
      out[k+2] = second
    }
    return out
  }
}
