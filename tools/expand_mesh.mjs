// Decode the same constrained GLB as the viewer, including Meshopt and quantization.
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeGeometry } from '../src/geometry.ts'

const folder = process.argv[2]
const content = await readFile(join(folder, 'room.glb'))
const mesh = await decodeGeometry(new Uint8Array(content).buffer, false)
const colors = mesh.getAttribute('color')
const values = new Uint8Array(colors.count * 3)
for (let i = 0; i < colors.count; i++) {
  values[i*3] = Math.round(colors.getX(i) * 255)
  values[i*3+1] = Math.round(colors.getY(i) * 255)
  values[i*3+2] = Math.round(colors.getZ(i) * 255)
}
await writeFile(join(folder, 'colors'), values)
await writeFile(join(folder, 'vertices'), mesh.attributes.position.array)
await writeFile(join(folder, 'faces'), new Uint32Array(mesh.index.array))

// Optional read-only regression check, using the browser's exact filtering code.
if (process.argv[3] === '--visibility') {
  const { meshMask } = await import('./scene_visibility.mjs')
  const survey = JSON.parse(await readFile(join(folder, 'survey.json'), 'utf8'))
  const support = new Uint8Array(await readFile(join(folder, 'support.bin')))
  const fragments={islands:0,triangles:0}
  const mask=meshMask(mesh, survey, support, (count,faces)=>{
    fragments.islands=count
    fragments.triangles=faces
  })
  await writeFile(join(folder, 'mask'), mask)
  await writeFile(join(folder, 'fragments.json'), JSON.stringify(fragments))
}
if (process.argv[3] === '--preview') {
  const {enclosedTops,foregroundGap}=await import('../src/foreground.ts')
  const data=await readFile(join(folder,'preview.glb'))
  const preview=await decodeGeometry(new Uint8Array(data).buffer,false)
  const support=new Uint8Array(await readFile(join(folder,'support.bin')))
  if (support.length!==mesh.attributes.position.count || support.some(n=>n>2)) throw Error('Overwrite map does not match grid')
  const selected=enclosedTops(mesh,preview,support,1)
  await writeFile(join(folder,'tops'),selected??new Uint8Array(preview.index.count/3))
  await writeFile(join(folder,'gap'),String(foregroundGap))
  preview.dispose()
}
if (process.argv[3] === '--rim') {
  const {rimGeometry,rimNear}=await import('../src/rim.ts')
  const {balanceAttributes}=await import('../src/balance.ts')
  const size=JSON.parse(process.argv[4])
  const support=new Uint8Array(await readFile(join(folder,'support.bin')))
  balanceAttributes(mesh,new Uint8Array(await readFile(join(folder,'balance.bin'))))
  const geometry=rimGeometry(mesh,support,size,1)
  if (geometry) {
    const write=async(name,values)=>writeFile(join(folder,'rim.'+name),values)
    const n=geometry.userData.samples
    await write('xyz',geometry.attributes.position.array.subarray(0,3*n))
    await write('normals',geometry.attributes.normal.array.subarray(0,3*n))
    if (process.argv[5]==='--audit') {
      await write('full',geometry.attributes.position.array)
      await write('faces',new Uint32Array(geometry.index.array))
      await write('color',geometry.attributes.color.array)
      await write('balanced',geometry.attributes.surveyColor.array)
      await write('near',String(rimNear))
      await write('panels',String(geometry.userData.panelCount))
      const {floorSurface}=await import('../src/floorSurface.ts')
      const {rimColors,validSamples}=await import('../src/rimSamples.ts')
      const aux=JSON.parse(await readFile(join(folder,'audit.json'),'utf8'))
      if(aux.preview) {
        const data=await readFile(join(folder,'preview.glb'))
        const preview=await decodeGeometry(new Uint8Array(data).buffer,false)
        const seams=floorSurface(size[0],size[2],1,mesh,preview)?.geometry
        if(seams){
          await write('floor',seams.attributes.position.array)
          await write('floorIds',new Uint32Array(seams.index.array))
          seams.dispose()
        }
        preview.dispose()
      }
      if(aux.shots){
        const {Vector3}=await import('three')
        const bytes=new Uint8Array(await readFile(join(folder,'rim.bin')))
        if(!validSamples(bytes,aux.info,aux.shots.length)) throw Error('The side sampling is not valid')
        const update=rimColors(geometry,bytes,aux.info,1)
        if(!update || geometry.attributes.position.count*aux.indices.length>8_000_000)
          throw Error('Puppet order does not match or there are too many rooms. Please repeat in batch')
        for(const i of aux.indices){
          const eye=new Vector3(...aux.shots[i].position)
          for(const name of ['other','all']){
            update(eye,aux.shots,name==='other'?i:-1)
            await write(name+i,geometry.attributes.surveyColor.array)
          }
        }
      }
    }
    geometry.dispose()
  }
}
mesh.dispose()
