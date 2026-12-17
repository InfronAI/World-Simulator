// Keep decoding and BVH construction off the Wi-Fi event loop.
import {readFile} from 'node:fs/promises'
import {unzipSync,strFromU8} from 'fflate'
import {decodeGeometry} from '../src/geometry.ts'
import {readViewpoints} from '../src/viewpoints.ts'
import {anchorView} from '../server/patchAnchor.ts'
import {patchFraming} from '../server/patchFraming.ts'

const [file, ...selected]=process.argv.slice(2)
const limits={'features.bin':20,'room.glb':128,'support.bin':8,'scene.json':4,'survey.json':4}
const files=unzipSync(await readFile(file),{filter:e=>Object.hasOwn(limits,e.name) && e.originalSize<=limits[e.name]*1024**2})
const {capture,features}=JSON.parse(strFromU8(files['scene.json']))
const surface=capture.surface
const shots=readViewpoints(JSON.parse(strFromU8(files['survey.json'])),capture.registered,1)
const output={anchor:anchorView(shots,files['features.bin'],features?.counts)}
if(shots.length && files['room.glb'] && files['support.bin']){
  const mesh=await decodeGeometry(files['room.glb'].slice().buffer)
  for(const item of (surface.localReview??surface.review).slice(0,4)){
    if(selected.length && !selected.includes(String(item.frame))) continue
    const shot=shots[item.frame-1]
    if(shot) output[item.frame]=patchFraming(mesh,files['support.bin'],shot,item,shots)
  }
  mesh.dispose()
}
process.stdout.write(JSON.stringify(output))
