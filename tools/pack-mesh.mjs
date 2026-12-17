// Produce a portable, meter-scale GLB with vertex colors and no external textures.
import { readFile } from 'node:fs/promises'
import { Document, NodeIO } from '@gltf-transform/core'
import { EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions'
import { meshopt } from '@gltf-transform/functions'
import { MeshoptEncoder } from 'meshoptimizer'

const [, , input, output] = process.argv
const doc = new Document()
const buffer = doc.createBuffer()
async function attribute(name, type, ArrayType) {
  const data = await readFile(input + '/' + name)
  return doc.createAccessor(name).setType(type).setBuffer(buffer)
    .setArray(new ArrayType(data.buffer, data.byteOffset, data.byteLength / ArrayType.BYTES_PER_ELEMENT))
}

const primitive = doc.createPrimitive()
  .setAttribute('POSITION', await attribute('vertices', 'VEC3', Float32Array))
  .setAttribute('COLOR_0', (await attribute('colors', 'VEC3', Uint8Array)).setNormalized(true))
  .setIndices(await attribute('faces', 'SCALAR', Uint32Array))
const mesh = doc.createMesh('Room').addPrimitive(primitive)
doc.createScene().addChild(doc.createNode().setMesh(mesh))
// Refinements retain every original index and per-corner UV. Requantization
// would move protected silhouette vertices and invalidate the visibility test.
if (!process.argv.includes('--preserve-order')) {
  await MeshoptEncoder.ready
  await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'medium', quantizePosition: 14 }))
}
const io = new NodeIO()
  .registerExtensions([EXTMeshoptCompression, KHRMeshQuantization])
  .registerDependencies({ 'meshopt.encoder': MeshoptEncoder })
await io.write(output, doc)
