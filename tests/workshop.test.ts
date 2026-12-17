import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { Document, NodeIO } from '@gltf-transform/core'
import { Workshop } from '../server/workshop'
import { fail, receive } from '../server/files'
import type { Quality } from '../src/capture'

const id = '11334455-1133-4455-6677-889911223344'
const quality: Quality = { input:'video', method:'motion', used:8, registered:9, extracted:12,
  sensorFrames:0, medianValidFraction:.58, objects:1, features:200, voxel:.035, floor:'surface',
  start:[.1,1.4,0], origin:[1,-1.4,2] }
const headers = { 'X-World-Workshop': '1', 'X-World-Name': encodeURIComponent('Study / First time') }
let dir: string, server: Server, app: Workshop, url: string, received: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ws-test-'))
  app = new Workshop(dir)
  server = createServer((req,res) => {
    if (req.url === '/api/workshop/test-file') {
      receive(req, 'mov', () => {}).then(async upload => {
        received = upload.path
        const data = await readFile(received)
        await upload.remove()
        res.end(data)
      }).catch(e => fail(res, e))
    } else app.handle(req, res).catch(e => fail(res, e))
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  const address = server.address()
  if (typeof address !== 'object' || !address) throw Error('No test socket')
  url = 'http://127.0.0.1:' + address.port + '/api/workshop'
})

afterEach(async () => {
  app.close()
  server.closeAllConnections()
  await new Promise<void>(ok => server.close(() => ok()))
  await rm(dir, { force:true, recursive:true })
})

it('lists only complete records and keeps a rename consistent with the downloaded ZIP', async () => {
  const rec = { id, name:'New scene', bytes:5, created:43, quality }
  await writeFile(join(dir,id+'.json'), JSON.stringify(rec))
  await writeFile(join(dir,id.slice(0,-1)+'a.json'), '{')
  const status = async () => (await (await fetch(url+'/status')).json()).scenes
  expect(await status()).toEqual([])
  const bytes = zipSync({ 'scene.json':strToU8(JSON.stringify({ name:rec.name })), 'room.glb':new Uint8Array([7,8]) })
  await writeFile(join(dir,id+'.zip'), bytes)
  expect(await status()).toEqual([rec])
  const resource = url+'/scenes/'+id
  const renamed = await fetch(resource, { method:'PATCH', headers })
  expect(renamed.status).toBe(200)
  const changed = await renamed.json()
  expect(changed.name).toBe('Study / First time')
  const download = await fetch(resource+'.zip')
  expect(download.headers.get('content-disposition')).toContain(encodeURIComponent('Study _ First time.zip'))
  const data = new Uint8Array(await download.arrayBuffer())
  expect(data.length).toBe(changed.bytes)
  const files = unzipSync(data)
  expect(JSON.parse(strFromU8(files['scene.json'])).name).toBe(changed.name)
  expect(Array.from(files['room.glb'])).toEqual([7,8])
  expect(await status()).toEqual([changed])
  expect((await fetch(resource,{ method:'DELETE',headers })).status).toBe(200)
  expect((await fetch(resource+'.zip')).status).toBe(404)
  expect(await status()).toEqual([])
  expect(await readdir(dir)).toHaveLength(1)
})

it('requires the local workbench for changes and keeps temporary files out of the library',async () => {
  const initial = await fetch(url+'/status')
  expect(initial.headers.get('cache-control')).toBe('no-store')
  expect(await initial.json()).toMatchObject({ job:null, phone:null, scenes:[] })
  expect((await fetch(url+'/job', { method:'DELETE' })).status).toBe(403)
  expect((await fetch(url+'/status',{ headers:{ Origin:'https://example.org' } })).status).toBe(403)
  expect((await fetch(url+'/transfer/photo', { method:'POST', headers })).status).toBe(400)
  expect((await fetch(url+'/scenes/'+id+'.json')).status).toBe(404)
  expect((await fetch(url+'/scenes/invalid.zip')).status).toBe(404)
  expect((await fetch(url+'/test-file', { method:'POST', body:'' })).status).toBe(400)
  const file = await fetch(url+'/test-file', { method:'POST', body:'test-data' })
  expect(await file.text()).toBe('test-data')
  await expect(readFile(received)).rejects.toMatchObject({code:'ENOENT'})
  expect(await readdir(dir)).toEqual([])
})

it('rejects incomplete build requests without leaving a pending job',async () => {
  for (const query of ['source=sample&voxel=1', 'source=file&ext=png', 'source=phone',
    'source=merge&base='+id+'&extra='+id, 'source=transfer','source=repair&base='+id+'&extra='+id,
    'source=repair&base='+id+'&extra=missing','source=repair&joint=1']) {
    const result = await fetch(url+'/build?'+query+'&height=1.4&voxel=0.035',{ method:'POST',headers })
    expect(result.status).toBe(400)
    expect(typeof (await result.json()).error).toBe('string')
  }
  expect(await (await fetch(url+'/status')).json()).toMatchObject({ job:null, phone:null, scenes:[] })
})
it('saves a selected revision without modifying the original or accepting a broken timeline', async () => {
  const name = 'Living room'
  const original = { name, size:[4,2,4],version:1,capture:quality,objects:[] }
  const bytes = zipSync({ 'scene.json':strToU8(JSON.stringify(original)), 'room.glb':new Uint8Array([7,8]),
    'cover.jpg':new Uint8Array([255,216,255,217]) })
  await writeFile(join(dir,id+'.json'), JSON.stringify({id,name,bytes:bytes.length,created:50,quality}))
  await writeFile(join(dir,id+'.zip'),bytes)
  const resource = url+'/scenes/'+id+'/copies'
  const create = (data:unknown) => fetch(resource,{method:'POST',headers, body:JSON.stringify(data)})
  const entry={ time:54, scale:1, label:'Original scene', records:[],objects:[] }
  const edited = { ...entry, label:'Table Calibration', scale:1.23, records:[{ start:[0,0,0],end:[.91,0,0] }] }
  const timeline={ version:1, cursor:1, revisions:[entry,edited] }
  expect((await create({...timeline, cursor:2})).status).toBe(400)
  const response=await create(timeline)
  expect(response.status).toBe(201)
  const copy=await response.json()
  expect(copy.id).not.toBe(id)
  expect(copy.copy).toEqual({ source:id, revision:edited.label, scale:edited.scale })
  const files=unzipSync(await readFile(join(dir,copy.id+'.zip')))
  expect(JSON.parse(strFromU8(files['scene.json']))).toMatchObject({projectId:copy.id,workspace:{ cursor:1 }, name:copy.name})
  expect(Array.from(files['room.glb'])).toEqual([7,8])
  expect(await readFile(join(dir,id+'.zip'))).toEqual(Buffer.from(bytes))
  expect((await readdir(dir)).length).toBe(5)
})

it('ranks alternate reconstructions by camera gains and skips edits, changed scans and incomplete tracks',async()=>{
  const add=async(key:string,hits:number[],track=75,scan='a',copy=false)=>{
    const cameras=[-.2,.2].map(x=>[x,0,0, 0,0,-1, 0,1,0, track,75,49.5,49.5,100,100])
    const survey={cameras,hits,sources:[{key:scan.repeat(64),count:2}]}
    const total=hits[0]+hits[1]
    const sectors=Array.from({length:36},(_,i)=>i===0?[total,18432,2]:[0,0,0])
    const surface={planes:0,previewTriangles:0,viewCoverage:total/18432,weakViews:2,sectors}
    const rec={id:key,created:1,name:key.slice(-1),quality:{...quality,input:'arkit',registered:2,used:2,surface},
      copy:copy?{source:id,revision:'Unlock',scale:1}:undefined}
    await writeFile(join(dir,key+'.json'),JSON.stringify(rec))
    await writeFile(join(dir,key+'.zip'),zipSync({'survey.json':strToU8(JSON.stringify(survey))}))
  }
  const key=(end:string)=>id.slice(0,-1)+end
  await add(id,[5400,5000])
  await add(key('a'),[5400,5200])
  await add(key('b'),[5800,5200])
  await add(key('c'),[6000,6000],76)
  await add(key('d'),[7000,7000],75,'b')
  await add(key('e'),[5400,5000])
  await add(key('f'),[6000,6000],75,'a',true)
  await add(key('1'),[7200])
  const get=async(scene:string)=>(await fetch(url+'/scenes/'+scene+'/alternates')).json()
  expect(await get(id)).toEqual([{id:key('b'),name:'b',betterViews:2},{id:key('a'),name:'a',betterViews:1}])
  expect(await get(key('f'))).toEqual([])
  expect(await get(key('d'))).toEqual([])
})

it('serves the same visibility mask without editing the archive or reusing it after replacement', async()=>{
  const file=join(dir,id+'.zip')
  // A front-facing square and a separate hidden triangle, without any release assets.
  const doc=new Document(), buffer=doc.createBuffer()
  const positions=Float32Array.of(-1,-1,-1, 1,-1,-1, 1,1,-1, -1,1,-1, -.1,0,-2, .1,0,-2, 0,.1,-2)
  const vector=(arr:Float32Array<ArrayBuffer>)=>doc.createAccessor().setType('VEC3').setBuffer(buffer).setArray(arr)
  const primitive=doc.createPrimitive().setAttribute('POSITION',vector(positions))
    .setAttribute('COLOR_0',vector(new Float32Array(positions.length)))
    .setIndices(doc.createAccessor().setType('SCALAR').setBuffer(buffer).setArray(Uint32Array.of(0,1,2,0,2,3,4,5,6)))
  doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)))
  const cameras=[-.2,.2].map(x=>[x,0,0, 0,0,-1, 0,1,0, 75,75,49.5,49.5,100,100])
  const original=zipSync({
    'room.glb':await new NodeIO().writeBinary(doc),
    'survey.json':strToU8(JSON.stringify({cameras,hits:[100,100],sources:[{count:2}]})),
    'support.bin':Uint8Array.of(2,2,1,1,0,0,0),
  })
  await writeFile(join(dir,id+'.json'),JSON.stringify({id,quality}))
  await writeFile(file,original)
  const endpoint=url+'/scenes/'+id+'/visibility'
  const check=()=>fetch(endpoint,{method:'POST',headers})
  expect((await fetch(endpoint,{method:'POST'})).status).toBe(403)
  const replies=await Promise.all([check(),check()])
  const data=await Promise.all(replies.map(async r=>{
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('application/octet-stream')
    expect(r.headers.get('cache-control')).toBe('no-store')
    return Buffer.from(await r.arrayBuffer())
  }))
  expect([...data[0]]).toEqual([0,0,1])
  expect(data[1].equals(data[0])).toBe(true)
  expect((await readFile(file)).equals(original)).toBe(true)
  expect((await readdir(dir)).sort()).toEqual([id+'.json',id+'.zip'])
  await writeFile(file,zipSync({'scene.json':strToU8('{}')}))
  expect((await check()).status).toBe(204)
  await rm(file)
  expect((await check()).status).toBe(404)
},15000)

it('keeps separate room projects across restarts and preserves archives when moving a scene',async()=>{
  const other='22334455-1133-4455-6677-889911223344'
  const zip=zipSync({'scene.json':strToU8('{}')})
  for(const [i,key] of [id,other].entries()) {
    await writeFile(join(dir,key+'.zip'),zip)
    await writeFile(join(dir,key+'.json'),JSON.stringify({id:key,name:'Room',bytes:zip.length,created:i,quality}))
  }
  const post=(path:string,method='POST')=>fetch(url+path,{method,headers})
  const created=await (await post('/projects')).json()
  const selected=created.activeProject
  expect(selected).not.toBe('default')
  expect(created.scenes).toEqual([])
  expect(created.projects.map((p:{count:number})=>p.count)).toEqual([0,2])
  expect((await post('/projects')).status).toBe(409)
  expect((await post('/projects/default/select?from=default')).status).toBe(409)
  expect((await post('/projects/default/select')).ok).toBe(true)
  expect((await post('/projects/'+selected+'/move?scene='+id)).ok).toBe(true)
  expect(await readFile(join(dir,id+'.zip'))).toEqual(Buffer.from(zip))
  expect((await post('/build?source=merge&voxel=.035&height=1.4&base='+other+'&extra='+id)).status).toBe(409)
  expect((await post('/build?source=file&project='+selected)).status).toBe(409)
  expect((await post('/projects/'+selected+'/select')).ok).toBe(true)
  expect((await post('/projects/'+selected+'/move?scene='+other)).status).toBe(409)
  app.close()
  app=new Workshop(dir)
  const current=await (await fetch(url+'/status')).json()
  expect(current.activeProject).toBe(selected)
  expect(current.projects[0]).toMatchObject({count:1,head:id})
  expect(current.scenes.map((s:{id:string})=>s.id)).toEqual([id])
  const renamed=await fetch(url+'/projects/'+selected,{method:'PATCH',headers:{...headers,'X-World-Name':encodeURIComponent('Office')}})
  expect((await renamed.json()).projects[0].name).toBe('Office')
  expect((await post('/projects/default/select')).ok).toBe(true)
  expect((await post('/projects/'+selected+'/move?scene='+other)).ok).toBe(true)
  const base=JSON.parse(await readFile(join(dir,other+'.json'),'utf8'))
  await writeFile(join(dir,other+'.json'),JSON.stringify({...base,patchBase:id}))
  expect((await (await post('/projects/'+selected+'/select')).json()).projects[0].head).toBe(id)
})
