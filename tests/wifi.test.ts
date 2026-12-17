import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { request } from 'node:https'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'
import { existsSync } from 'node:fs'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate'
import { pairingCode, WiFiLink } from '../server/wifi'
import { WiFiTransport, type NetworkAddress } from '../server/wifiTransport'
import { Workshop } from '../server/workshop'
import { fail } from '../server/files'
import { reviewTargets, type ScanJob, type WorkshopStatus } from '../src/capture'

const id = randomUUID()
const token = randomBytes(32).toString('hex')
const digest = createHash('sha256').update(token).digest('hex')
const scan = {id,name:'Test room',created:'2026-01-01',count:48,method:'motion',distance:4.2,hasFloor:true,
  directions:10,multiViewDirections:7,lowerSides:3,upperSides:2}
const info = {version:'0.2.2',lidar:false,busy:false,scans:[scan]}
const archive = Buffer.from(zipSync({'scan.json':strToU8(JSON.stringify({id}))}))
let dir:string, wifi:WiFiLink, cert:string
const options = {network:()=>({address:'127.0.0.1',prefix:8}),port:0,advertise:false}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(),'world-link-'))
  wifi = new WiFiLink(dir,options)
  await wifi.start()
  cert = JSON.parse(await readFile(join(dir,'receiver.json'),'utf8')).cert
})
afterEach(async () => { wifi.close(); await rm(dir,{recursive:true,force:true}) })

function post(path:string, value:object, headers:Record<string,string>={}, method='POST') {
  const endpoint = wifi.endpoint!
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  return new Promise<{status:number; data:any}>((resolve,reject) => {
    const req = request({host:endpoint.address, port:endpoint.port, path, method, agent:false, ca:cert,
      servername:'worldscan.local', headers:{'Content-Length':body.length,'X-World-Link':'1',
        'X-World-Phone':token,...headers}}, res => {
      const pieces:Buffer[] = []
      res.on('data',part=>pieces.push(part))
      res.on('end',()=>resolve({status:res.statusCode!,data:JSON.parse(Buffer.concat(pieces).toString('utf8'))}))
    })
    req.on('error',reject)
    req.end(body)
  })
}
async function connect() {
  await wifi.trustUSB(async () => digest)
  const response = await post('/v1/sync',info)
  expect(response.status).toBe(200)
}
const headers = (order:string, scanID=id) => ({'X-World-Order':order,'X-World-Scan':scanID})

it('exposes no library, QR or administration endpoints on the native listener',async()=>{
  expect(wifi.status.state).toBe('waiting')
  expect(wifi.endpoint?.pin).toBe(new X509Certificate(cert).fingerprint256.replaceAll(':','').toLowerCase())
  expect((await post('/api/workshop/status',{}, {},'GET')).status).toBe(404)
  expect((await post('/v1/sync',info)).status).toBe(401)
  await connect()
  for (const path of ['/api/workshop/wifi/usb','/api/workshop/scenes','/v1/../files','/v1/transfer']) {
    expect((await post(path,{})).status).toBe(404)
  }
  expect((await post('/v1/sync', info, {origin:'http://local.test'})).status).toBe(403)
  expect((await post('/v1/sync', info, {'X-World-Phone':'0'.repeat(64)})).status).toBe(401)
  expect((await post('/v1/sync', info, {'host':'localhost:9000'})).status).toBe(403)
  expect((await post('/v1/pair',{digest:'abc'})).status).toBe(400)
})

it('retains the receiver identity after the LAN disappears and returns', async()=>{
  let network:NetworkAddress|undefined = options.network()
  const transport = new WiFiTransport(dir,async()=>{}, {...options,network:()=>network})
  try {
    await transport.start()
    const pin = transport.endpoint!.pin
    network = undefined
    await transport.refresh()
    expect(transport.state).toBe('offline')
    expect(transport.endpoint).toBeUndefined()
    network = options.network()
    await transport.refresh()
    expect(transport.state).toBe('waiting')
    expect(transport.endpoint!.pin).toBe(pin)
  } finally { transport.stop() }
})

it('keeps an existing phone connected after declining another phone, even if it keeps polling',async()=>{
  await connect()
  const next = randomBytes(32).toString('hex')
  await post('/v1/pair',{digest:next})
  const denied = wifi.status.pairing!.id
  await wifi.confirm(denied,false)
  expect((await post('/v1/pair',{digest:next})).data.accepted).toBe(false)
  expect(wifi.status.pairing).toBeUndefined()
  expect((await post('/v1/sync',info)).status).toBe(200)
  await post('/v1/pair',{digest:randomBytes(32).toString('hex')})
  expect(wifi.status.pairing?.id).toBeDefined()
  await expect(wifi.confirm(denied,true)).rejects.toThrow()
})

it('expires foreground status without dropping trust, then reconnects on the next sync',async()=>{
  await connect()
  const later = Date.now()+14_000
  const clock = vi.spyOn(Date,'now').mockReturnValue(later)
  try {
    expect(wifi.status).toMatchObject({state:'waiting',trusted:true})
    expect(wifi.status.device).toBeUndefined()
    expect(()=>wifi.request(id)).toThrow()
  } finally { clock.mockRestore() }
  expect((await post('/v1/sync',info)).status).toBe(200)
  expect(wifi.status.state).toBe('connected')
})

it('pairs once by code and retains the pin and trust when the service restarts', async()=>{
  // Shared with WiFiTests.swift. A random code can legitimately collide.
  expect(pairingCode('e'.repeat(64), createHash('sha256').update('0'.repeat(64)).digest('hex'))).toBe('189824')
  const pin = wifi.endpoint!.pin
  expect((await post('/v1/pair',{digest})).data.accepted).toBe(false)
  const pending = wifi.status.pairing!
  expect(pending.code).toBe(pairingCode(pin,digest))
  expect(pending.code).toMatch(/^\d{6}$/)
  expect(JSON.stringify(wifi.status)).not.toContain(digest)
  await expect(wifi.confirm('expired',true)).rejects.toThrow()
  await wifi.confirm(pending.id,true)
  expect((await post('/v1/pair',{digest})).data.accepted).toBe(true)
  expect((await post('/v1/sync', info)).status).toBe(200)
  expect(wifi.status.device?.scans[0]).toEqual(scan)
  const path = join(dir,'link.json')
  expect(await readFile(path,'utf8')).not.toContain(token)
  expect((await stat(path)).mode & 0o077).toBe(0)
  wifi.close()
  wifi = new WiFiLink(dir,{...options,network:()=>({address:'127.0.0.1',prefix:8})})
  await wifi.start()
  expect(wifi.endpoint!.pin).toBe(pin)
  expect((await post('/v1/sync',info)).status).toBe(200)
  await wifi.enable(false)
  expect(wifi.endpoint).toBeUndefined()
  expect(wifi.status.device).toBeUndefined()
  await wifi.enable(true)
  expect((await post('/v1/sync',info)).status).toBe(200)
  await wifi.forget()
  expect(wifi.status.device).toBeUndefined()
  expect((await post('/v1/sync',info)).status).toBe(401)
})

it('sends one named request, validates order id, and takes a temporary ZIP only once',async()=>{
  await connect()
  const updates:string[]=[]
  const delivery = wifi.take(id,text=>updates.push(text))
  const order = (await post('/v1/sync', info)).data.request
  expect(order.scan).toBe(id)
  expect((await post('/v1/archive',archive,headers(order.id,randomUUID()))).status).toBe(409)
  expect((await post('/v1/archive',archive,headers(randomUUID()))).status).toBe(409)
  expect((await post('/v1/archive',archive,headers(order.id))).status).toBe(200)
  const upload = await delivery
  try {
    expect(await readFile(upload.path)).toEqual(archive)
    expect(updates[0]).toContain('iPhone')
    expect(wifi.status.transfer).toBeUndefined()
    expect((await post('/v1/archive',archive,headers(order.id))).status).toBe(409)
  } finally { await upload.remove() }
  await expect(access(upload.path)).rejects.toThrow()
})

it('allows a phone push, blocks parallel orders, and keeps the received file until consumed',async()=>{
  await connect()
  const sent = await post('/v1/send',{scan:id})
  const order = sent.data.request
  expect(sent.status).toBe(200)
  expect((await post('/v1/send',{scan:id})).status).toBe(409)
  const delivered = await post('/v1/archive',archive,headers(order.id))
  expect(delivered.data.received).toBe(order.id)
  expect(wifi.status.transfer).toMatchObject({state:'ready',name:scan.name,bytes:archive.length})
  await expect(wifi.enable(false)).rejects.toThrow()
  await expect(wifi.take(randomUUID(),()=>{})).rejects.toThrow()
  const upload = await wifi.take(id,()=>{})
  await upload.remove()
  expect(wifi.status.transfer).toBeUndefined()
})

it('stops a cancelled pull and recovers from bad files and missing scans',async()=>{
  await connect()
  await expect(wifi.take(randomUUID(),()=>{})).rejects.toThrow()
  const delivery = wifi.take(id,()=>{})
  const before = wifi.status.transfer!.id
  await wifi.discard()
  await expect(delivery).rejects.toThrow('Cancel')
  expect((await post('/v1/archive',archive,headers(before))).status).toBe(409)
  const after = wifi.request(id).id
  expect(after).not.toBe(before)
  expect((await post('/v1/archive',Buffer.from('not a zip'),headers(after))).status).toBe(400)
  expect(wifi.status.transfer?.state).toBe('failed')
  await wifi.discard()
  expect((await post('/v1/sync',{...info,busy:true})).status).toBe(200)
  expect(()=>wifi.request(id)).toThrow()
  expect((await post('/v1/sync',{...info,scans:[{...scan,id:'invalid'}]})).status).toBe(400)
  expect((await post('/v1/sync',{...info,scans:[{...scan,count:8}]})).status).toBe(200)
  expect(()=>wifi.request(id)).toThrow()
})

async function inWorkshop(test:(url:string)=>Promise<void>) {
  const app = new Workshop(join(dir,'scenes'),wifi)
  const server = createServer((req,res)=>{ void app.handle(req,res).catch(err=>fail(res,err)) })
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok))
  try {
    const socket = server.address()
    if (!socket || typeof socket==='string') throw new Error('Missing local test address')
    await test('http://127.0.0.1:'+socket.port+'/api/workshop')
  } finally {
    app.close()
    server.closeAllConnections()
    await new Promise<void>(ok=>server.close(()=>ok()))
  }
}
const localHeaders = {'X-World-Workshop':'1','X-World-Name':encodeURIComponent('Public Samples')}

it('previews matching scans passively, then activates only the targets tapped on the paired phone',async()=>{
  const library=join(dir,'scenes'), scene=randomUUID()
  const room=await readFile('release/Scan-Practice/room.zip')
  const {name,capture}=JSON.parse(strFromU8(unzipSync(room,{filter:e=>e.name==='scene.json'})['scene.json']))
  const [manifest]=Object.values(unzipSync(await readFile('release/Scan-Practice/scan.zip'),{filter:e=>e.name.endsWith('scan.json')}))
  const example=JSON.parse(strFromU8(manifest))
  const original={...scan,id:example.id,count:example.frames.length}
  const phone={...info,version:'0.2.15',scans:[original],guidance:true,preciseGaps:true,poseGuide:true,
    patchFraming:true,patchStations:true,patchSuggestions:true}
  await mkdir(library,{recursive:true})
  await writeFile(join(library,scene+'.json'),JSON.stringify({id:scene,name,quality:capture,created:Date.now()}))
  await writeFile(join(library,scene+'.zip'),room)
  await connect()
  await inWorkshop(async ()=>{
    const sync=async (values:object={})=>{
      const reply=await post('/v1/sync',{...phone,...values})
      expect(reply.status).toBe(200)
      return reply.data
    }
    async function ready() {
      let result=await sync()
      for (let i=0;!result.suggestion && i<50;i++) { await pause(100); result=await sync() }
      expect(result.suggestion?.scene).toBe(scene)
      expect(result.plan).toBeUndefined()
      return result.suggestion
    }
    for (const record of [scan,{...original,count:original.count-1}]) {
      const wrong={scans:[record]}
      await sync(wrong)
      await pause(120)
      expect((await sync(wrong)).suggestion).toBeUndefined()
    }
    // A newer standalone recording left by an unsuccessful merge must
    // not replace the room the user is trying to patch.
    const solo=randomUUID()
    await writeFile(join(library,solo+'.json'),JSON.stringify({id:solo,name:'Rescan',quality:capture,
      created:Date.now()+1000,patchBase:scene}))
    await writeFile(join(library,solo+'.zip'),room)
    const draft=await ready()
    expect(draft.tasks.length).toBeGreaterThan(1)
    expect(draft.tasks[0].source).toBe(original.id)
    expect(wifi.live.summary).toBeUndefined()
    for (const value of [{patchSuggestions:false},{busy:true},{patchStations:false}]) {
      expect((await sync(value)).previewID).toBeUndefined()
    }
    const previewID=draft.id
    const ack=await sync({previewID})
    expect(ack.previewID).toBe(previewID)
    expect(ack.suggestion).toBeUndefined()
    expect(wifi.status.device?.suggested).toBe(draft.tasks.length)
    expect(wifi.status.device?.suggestedScene).toBe(scene)
    const first=draft.tasks[0].frame, last=draft.tasks.at(-1).frame
    const select=(frames:number[],id=previewID)=>({previewID,startPatch:{id,frames}})
    for (const invalid of [select([]),select([first,first]),select([9876]),select([first],randomUUID()),
                           {...select([first]),previewID:undefined}]) {
      expect((await sync(invalid)).plan).toBeUndefined()
    }
    const tapped=select([last])
    const result=await sync(tapped)
    expect(result.plan.id).toBe(previewID)
    expect(result.plan.tasks.map((t:{frame:number})=>t.frame)).toEqual([last])
    expect(result.suggestion).toBeUndefined()
    expect((await sync(select([first]))).plan.tasks[0].frame).toBe(last)
    expect(wifi.live.summary?.accepted).toBe(false)
    await sync({accepted:previewID})
    expect(wifi.live.summary?.accepted).toBe(true)
    wifi.live.cancel()
    const next=await ready()
    expect(next.id).not.toBe(previewID)
    expect((await sync(tapped)).plan).toBeUndefined()
    await rm(join(library,solo+'.zip'))
    await rm(join(library,scene+'.zip'))
    const gone=await sync({previewID:next.id,startPatch:{id:next.id,frames:[first]}})
    expect(gone.plan).toBeUndefined()
    expect(gone.previewID).toBeUndefined()
  })
},15000)

it('reads just the selected photo of a merged scene through a paired phone, without a ZIP transfer',async()=>{
  const library=join(dir,'scenes'), scene=randomUUID(), second=randomUUID()
  const sources=[id,second].map(s=>({key:createHash('sha256').update(s).digest('hex'),count:48}))
  const survey={sources,hits:Array(96).fill(8100),
    cameras:Array(96).fill([0,1,0,0,0,-1,0,1,0,210,220,95.5,127.5,256,192])}
  await mkdir(library,{recursive:true})
  await writeFile(join(library,scene+'.json'),JSON.stringify({id:scene,quality:{input:'arkit',registered:96}}))
  await writeFile(join(library,scene+'.zip'),zipSync({'survey.json':strToU8(JSON.stringify(survey))}))
  const bytes=await readFile('public/scenes/sunroom/frames/75.jpg')
  const active={...info,version:'0.2.13',framePhotos:true}
  const next={...scan,id:second}
  const phone={...active,scans:[next,scan]}
  await connect()
  await inWorkshop(async url=>{
    const load=(frame=54)=>fetch(url+'/wifi/photo?scene='+scene+'&frame='+frame,{method:'POST',headers:localHeaders})
    expect((await load()).status).toBe(409)
    await post('/v1/sync',active)
    expect((await load()).status).toBe(404)
    await post('/v1/sync',{...active,scans:[{...next,count:46}]})
    expect((await load()).status).toBe(404)
    await post('/v1/sync',phone)
    expect((await load(97)).status).toBe(400)
    const result=load()
    const order=await vi.waitFor(async()=>{
      const {data}=await post('/v1/sync',phone)
      expect(data.request).toBeUndefined()
      expect(data.photo).toEqual({id:expect.any(String),scan:second,shot:6,count:48})
      return data.photo
    })
    const packet={...order,jpeg:bytes.toString('base64'),k:[220,210,127.5,95.5],width:256,height:192,turns:1}
    expect((await post('/v1/photo',{...packet,shot:7})).data.ok).toBe(false)
    expect((await post('/v1/photo',packet)).data.ok).toBe(true)
    const photo=await result
    expect(photo.status).toBe(200)
    expect(photo.headers.get('Content-Type')).toBe('image/jpeg')
    expect(photo.headers.get('X-World-Turns')).toBe('1')
    expect(photo.headers.get('Cache-Control')).toBe('no-store')
    expect(Buffer.from(await photo.arrayBuffer()).equals(bytes)).toBe(true)
    expect(wifi.status.transfer).toBeUndefined()
    expect((await post('/v1/sync',phone)).data.photo).toBeUndefined()
    const cancelled=load(1)
    await vi.waitFor(async()=>expect((await post('/v1/sync',phone)).data.photo?.shot).toBe(1))
    wifi.request(second)
    expect((await cancelled).status).toBe(409)
    expect((await post('/v1/sync',phone)).data.photo).toBeUndefined()
  })
})

async function build(url:string,scanID:string):Promise<ScanJob> {
  const res = await fetch(url+'/build?source=wifi&height=1.4&voxel=.035&scan='+scanID,{method:'POST',headers:localHeaders})
  expect(res.status).toBe(202)
  return res.json()
}
async function waitForJob(url:string):Promise<WorkshopStatus> {
  for (let i=0;i<900;i++) {
    const result:WorkshopStatus = await (await fetch(url+'/status')).json()
    if (result.job && ['cancelled','failed','done'].includes(result.job.state)) return result
    await pause(200)
  }
  throw new Error('Waiting for workshop timed out')
}

const installed = ['.venv/bin/python','.cache/models/depth.onnx','.cache/models/yolox.onnx'].every(path=>existsSync(path))
it.runIf(installed)('revokes a pending phone request when the local build is cancelled', async()=>{
  await connect()
  await inWorkshop(async url=>{
    const job = await build(url,id)
    expect(job.state).toBe('loading')
    expect(wifi.status.transfer).toMatchObject({state:'requested',scan:id})
    const order = (await post('/v1/sync',info)).data.request
    expect((await fetch(url+'/job?id='+job.id,{method:'DELETE',headers:localHeaders})).status).toBe(200)
    const result = await waitForJob(url)
    expect(result.job?.state).toBe('cancelled')
    expect(result.wifi?.transfer).toBeUndefined()
    expect(result.scenes).toEqual([])
    expect((await post('/v1/archive',archive,headers(order.id))).status).toBe(409)
  })
})

it.runIf(installed).each(['photos','refine','balance'])('matches all originals and cleans up a cancelled %s job',async mode=>{
  const next=randomUUID(), base=randomUUID(), library=join(dir,'scenes')
  const sources=[id,next].map(s=>({key:createHash('sha256').update(s).digest('hex'),count:scan.count}))
  const meta={id:base,name:'Old diagram',quality:{input:'arkit',registered:96,surface:{sectors:[]}}}
  const bytes=zipSync({'survey.json':strToU8(JSON.stringify({sources})), 'support.bin':new Uint8Array(1),
    'atlas.jpg':new Uint8Array(), 'uv.bin':new Uint8Array()})
  await mkdir(library,{recursive:true})
  await writeFile(join(library,base+'.zip'),bytes)
  await writeFile(join(library,base+'.json'),JSON.stringify(meta))
  await connect()
  await inWorkshop(async url=>{
    const start=()=>fetch(url+'/scenes/'+base+'/'+mode,{method:'POST',headers:localHeaders})
    expect((await start()).status).toBe(409)
    expect(wifi.status.transfer).toBeUndefined()
    const phone={...info,scans:[{...scan,id:next},scan]}
    await post('/v1/sync',{...phone,scans:[{...scan,id:next,count:49},scan]})
    expect((await start()).status).toBe(409)
    expect(wifi.status.transfer).toBeUndefined()
    await post('/v1/sync',phone)
    const take=vi.spyOn(wifi,'take')
    const reply=await start()
    expect(reply.status).toBe(202)
    const job=await reply.json()
    expect((await start()).status).toBe(409)
    expect((await fetch(url+'/scenes/'+base,{method:'DELETE',headers:localHeaders})).status).toBe(409)
    const first=(await post('/v1/sync',phone)).data.request
    expect(first.scan).toBe(id)
    expect((await post('/v1/archive',archive,headers(first.id))).status).toBe(200)
    const upload=await take.mock.results[0].value
    expect(existsSync(upload.path)).toBe(true)
    const second=(await post('/v1/sync',phone)).data.request
    expect(second.scan).toBe(next)
    expect((await fetch(url+'/job?id='+job.id,{method:'DELETE',headers:localHeaders})).status).toBe(200)
    const result=await waitForJob(url)
    expect(result.job?.state).toBe('cancelled')
    expect(result.wifi?.transfer).toBeUndefined()
    expect(existsSync(upload.path)).toBe(false)
    expect(await readFile(join(library,base+'.zip'))).toEqual(Buffer.from(bytes))
    expect(existsSync(join(library,job.id+'.zip'))).toBe(false)
  })
})

// Opt-in because this runs the Python reconstruction engine on 64 public frames.
it.runIf(process.env.WORLD_WIFI_E2E==='1')('builds a complete scene from a wireless public scan', async()=>{
  const bytes = await readFile('release/Scan-Practice/scan.zip')
  const [json] = Object.values(unzipSync(bytes,{filter:e=>e.name.endsWith('scan.json')}))
  const example = JSON.parse(strFromU8(json))
  const phone = {...info,scans:[{...scan,id:example.id,count:example.frames.length}]}
  await wifi.trustUSB(async()=>digest)
  await inWorkshop(async url=>{
    expect((await post('/v1/sync',phone)).status).toBe(200)
    const job = await build(url,example.id)
    const order = (await post('/v1/sync',phone)).data.request
    expect(order.scan).toBe(example.id)
    expect((await post('/v1/archive',bytes,headers(order.id,example.id))).data.received).toBe(order.id)
    const status = await waitForJob(url)
    expect(status.job?.state,status.job?.text).toBe('done')
    expect(status.wifi?.transfer).toBeUndefined()
    expect(status.scenes).toHaveLength(1)
    expect(status.scenes[0].id).toBe(job.id)
    const q = status.scenes[0].quality
    expect(q.used).toBeGreaterThanOrEqual(32)
    expect(q.features).toBeGreaterThanOrEqual(1000)
    expect(q.surface?.viewCoverage).toBeGreaterThan(0)
    expect(q.surface?.weakViews).toBeLessThanOrEqual(q.registered)
    const response = await fetch(url+'/scenes/'+job.id+'.zip')
    expect(response.status).toBe(200)
    const doc = unzipSync(new Uint8Array(await response.arrayBuffer()),{
      filter:e=>['scene.json','preview.glb','room.glb'].includes(e.name),
    })
    const manifest = JSON.parse(strFromU8(doc['scene.json']))
    expect(manifest.name).toBe('Public Samples')
    expect(manifest.capture.surface).toEqual(q.surface)
    expect(doc['room.glb'].length).toBeGreaterThan(0)
    expect(!!doc['preview.glb']).toBe(q.surface!.previewTriangles > 0)
    // An upgrade must use the matched originals and publish a distinct immutable package.
    await post('/v1/sync',phone)
    const upgrade=await fetch(url+'/scenes/'+job.id+'/refine',{method:'POST',headers:localHeaders})
    expect(upgrade.status).toBe(202)
    const refining=(await post('/v1/sync',phone)).data.request
    expect(refining.scan).toBe(example.id)
    expect((await post('/v1/archive',bytes,headers(refining.id,example.id))).status).toBe(200)
    const result=await waitForJob(url)
    expect(result.job?.state,result.job?.text).toBe('done')
    expect(result.scenes).toHaveLength(2)
    const stats=result.job!.quality!.surface!.refinement!
    expect(stats.missingAfter).toBeLessThanOrEqual(stats.missingBefore)
    expect(result.wifi?.transfer).toBeUndefined()
    const original=join(dir,'scenes',job.id+'.zip')
    const refined=join(dir,'scenes',result.job!.id+'.zip')
    const evidence=JSON.parse(execFileSync('.venv/bin/python',['tools/evaluate_refinement.py',original,refined],{encoding:'utf8'}))
    expect(evidence.grids[0].recovered).toBe(stats.missingBefore-stats.missingAfter)
    expect(result.scenes.find(s=>s.id===job.id)?.quality.surface?.refinement).toBeUndefined()
    await post('/v1/sync',phone)
    expect((await fetch(url+'/scenes/'+result.job!.id+'/refine',{method:'POST',headers:localHeaders})).status).toBe(400)
    expect(wifi.status.transfer).toBeUndefined()
    const copy=await fetch(url+'/scenes/'+result.job!.id+'/balance',{method:'POST',headers:localHeaders})
    expect(copy.status).toBe(202)
    const request=(await post('/v1/sync',phone)).data.request
    expect(request.scan).toBe(example.id)
    expect((await post('/v1/archive',bytes,headers(request.id,example.id))).status).toBe(200)
    const done=await waitForJob(url)
    expect(done.job?.state,done.job?.text).toBe('done')
    const surface=done.job!.quality!.surface!
    expect(surface.refinement).toEqual(stats)
    expect(surface.balance!.corrected).toBeGreaterThan(0)
    expect(surface.balance!.offsets.length).toBe(q.registered)
    const before=unzipSync(await readFile(refined))
    const after=unzipSync(await readFile(join(dir,'scenes',done.job!.id+'.zip')))
    expect(after['balance.bin'].length).toBe(before['support.bin'].length*4)
    for (const [name,content] of Object.entries(before)) {
      if(name!=='scene.json') expect(Buffer.compare(after[name],content),name).toBe(0)
    }
    expect(done.scenes).toHaveLength(3)
    await post('/v1/sync',phone)
    expect((await fetch(url+'/scenes/'+done.job!.id+'/balance',{method:'POST',headers:localHeaders})).status).toBe(400)
    expect(wifi.status.transfer).toBeUndefined()
    // A colour-corrected refinement can be stitched once. Use the real
    // phone-transfer path and compare the two saved archives independently.
    const endpoint=(id:string)=>url+'/scenes/'+id+'/edge'
    expect((await fetch(endpoint(done.job!.id),{method:'POST',headers:localHeaders})).status).toBe(202)
    const edgeRequest=(await post('/v1/sync',phone)).data.request
    expect(edgeRequest.scan).toBe(example.id)
    expect((await post('/v1/archive',bytes,headers(edgeRequest.id,example.id))).status).toBe(200)
    const stitched=await waitForJob(url)
    expect(stitched.job?.state,stitched.job?.text).toBe('done')
    const updated=stitched.job!.quality!.surface!
    expect(updated.refinement).toEqual(stats)
    expect(updated.edge!.missingBefore).toBe(stats.missingAfter)
    expect(updated.edge!.missingAfter).toBeLessThan(stats.missingAfter)
    expect(updated.balance!.corrected).toBe(surface.balance!.corrected)
    expect(stitched.scenes).toHaveLength(4)
    const compared=JSON.parse(execFileSync('.venv/bin/python',['tools/evaluate_refinement.py',
      join(dir,'scenes',done.job!.id+'.zip'),join(dir,'scenes',stitched.job!.id+'.zip'),'--native'],{encoding:'utf8'}))
    expect(compared.sharedEdges).toBeGreaterThan(0)
    expect(compared.maxMovementMM).toBe(0)
    expect(compared.grids[0].recovered).toBe(updated.edge!.missingBefore-updated.edge!.missingAfter)
    await post('/v1/sync',phone)
    expect((await fetch(endpoint(stitched.job!.id),{method:'POST',headers:localHeaders})).status).toBe(400)
    expect(wifi.status.transfer).toBeUndefined()
    console.log('Replay the edges',JSON.stringify(compared))
    console.log('Wi-Fi Maps pass · Integration',q.used,'frames ·',q.features,'Positioning Characters')
  })
},240_000)

it('exports only a selected raw scan via the local workbench and clears the upload',async()=>{
  await connect()
  await inWorkshop(async url=>{
    const delivery=fetch(url+'/wifi/export?scan='+id,{method:'POST',headers:localHeaders})
    for (let i=0;i<40 && !wifi.status.transfer;i++) await pause(20)
    const order=(await post('/v1/sync',info)).data.request
    expect(order.scan).toBe(id)
    expect((await post('/v1/archive',archive,headers(order.id))).status).toBe(200)
    const raw=await delivery
    expect(raw.status).toBe(200)
    expect(Buffer.from(await raw.arrayBuffer()).equals(archive)).toBe(true)
    expect(wifi.status.transfer).toBeUndefined()
  })
})

it('keeps temporary preview pixels local and discards them on unpair',async()=>{
  await connect()
  const packet={id,index:1,points:[[0,0,-1]],upper:1,lower:2,
    k:[100,100,45,50],pose:[[1,0,0,0],[0,-1,0,0],[0,0,-1,0],[0,0,0,1]],jpeg:'/9j/AAABAAAB'}
  expect((await post('/v1/live',packet)).data.samples).toBe(1)
  await inWorkshop(async url=>{
    const status=await (await fetch(url+'/status')).json()
    expect(status.wifi.live.samples).toBe(1)
    expect(JSON.stringify(status)).not.toContain('jpeg')
    const preview=await (await fetch(url+'/live')).json()
    expect(preview.jpeg).toBe(packet.jpeg)
    expect(preview.positions).toEqual([[0,0,-1]])
    await wifi.forget()
    expect(await (await fetch(url+'/live')).json()).toBeNull()
  })
})

// Split the 64-frame public recording into overlapping passes. Exercise the
// production TLS and loopback paths in a disposable library, including the
// private, opt-in fusion working set. No real phone or home scans involved.
it.runIf(process.env.WORLD_PATCH_E2E==='1')('guides a new capture, saves it, merges both depths and remeasures the original rays', async()=>{
  const data=unzipSync(await readFile('release/Scan-Practice/scan.zip'))
  const manifest=Object.keys(data).find(k=>k.endsWith('scan.json'))!
  const prefix=manifest.slice(0,-9)
  const source=JSON.parse(strFromU8(data[manifest]))
  const extraId=randomUUID()
  function part(key:string,first:number,last:number) {
    const frames=source.frames.slice(first,last)
    const files:Record<string,Uint8Array>={}
    frames.forEach((f:{rgb:string})=>{files[f.rgb]=data[prefix+f.rgb]})
    files['scan.json']=strToU8(JSON.stringify({...source,id:key,frames}))
    return Buffer.from(zipSync(files,{level:1}))
  }
  const a=part(id,0,52), b=part(extraId,13,64)
  const phone={...info,guidance:true,scans:[{...scan,id,count:52}]}
  await wifi.trustUSB(async()=>digest)
  await inWorkshop(async url=>{
    const send=(path:string,body?:Buffer)=>fetch(url+path,{method:'POST',headers:localHeaders,body:body && new Uint8Array(body)})
    await post('/v1/sync',phone)
    const r=await send('/build?source=file&ext=zip&height=1.5&voxel=.035&keep=1',a)
    expect(r.status).toBe(202)
    const initial=await waitForJob(url)
    expect(initial.job?.state,initial.job?.text).toBe('done')
    const base=initial.scenes[0]
    expect(base.fusionBytes).toBeGreaterThan(1000)
    // A phone in the foreground keeps polling even during the first build,
    // which usually takes longer than the 13 s presence timeout.
    expect((await post('/v1/sync',phone)).status).toBe(200)
    const target=reviewTargets(base.quality.surface).at(-1)!.frame
    const preview=await send('/wifi/check-plan?scene='+base.id)
    expect(preview.status).toBe(200)
    const {order}=await preview.json()
    expect(order.map((s:{frame:number})=>s.frame).sort()).toEqual(reviewTargets(base.quality.surface).map(t=>t.frame).sort())
    expect(wifi.status.plan).toBeUndefined()
    const endpoint='/wifi/plan?scene='+base.id+'&keep=1&frames='
    for (const invalid of ['', '8192', target+','+target]) {
      expect((await send(endpoint+invalid)).status).toBe(400)
    }
    const before=unzipSync(await readFile(join(dir,'scenes',base.id+'.zip')))
    const cameras=JSON.parse(strFromU8(before['survey.json'])).cameras as number[][]
    const witness=cameras.findIndex((_,i)=>!reviewTargets(base.quality.surface).some(t=>t.frame===i+1))+1
    const lens=cameras[witness-1]
    const point=lens.slice(0,3).map((x,i)=>x+1.5*lens[i+3])
    const inspect=endpoint+witness+'&point='
    for (const invalid of ['','1,2','NaN,0,2',lens.slice(0,3).join(',')]) {
      expect((await send(inspect+invalid)).status).toBe(400)
    }
    expect((await send(inspect+encodeURIComponent(point.join(',')))).status).toBe(200)
    const check=(await post('/v1/sync',phone)).data.plan
    expect(check).toMatchObject({reviewPoint:true,tasks:[{frame:witness,source:id,shot:witness,cue:'layers'}]})
    expect(check.tasks[0].tiles).toBeUndefined()
    for (let i=0;i<3;i++) expect(check.tasks[0].direction[i]).toBeCloseTo(lens[i+3],4)
    expect((await send('/wifi/cancel-plan?id='+check.id)).status).toBe(200)
    const offer=await send(endpoint+target)
    expect(offer.status,await offer.text()).toBe(200)
    const plan=(await post('/v1/sync',phone)).data.plan
    expect(plan.keepInputs).toBeUndefined()
    expect(plan.tasks).toHaveLength(1)
    expect(plan.tasks[0].frame).toBe(target)
    expect(plan.tasks[0].tiles).toMatch(/^[A-Q]{576}$/)
    expect(plan.tasks[0].missingMask).toBeUndefined()
    const precise=(await post('/v1/sync',{...phone,preciseGaps:true})).data.plan
    expect(precise.id).toBe(plan.id)
    expect(precise.tasks[0].missingMask).toMatch(/^[a-f0-9]{2304}$/)
    expect(precise.tasks[0].missingMask).toBe(JSON.parse(strFromU8(before['survey.json'])).targetMasks[target])
    expect((await post('/v1/sync',phone)).data.plan.tasks[0].missingMask).toBeUndefined()
    expect(plan.tasks[0].source).toBe(id)
    expect((await post('/v1/sync',{...phone,busy:true,accepted:plan.id})).status).toBe(200)
    expect(wifi.status.plan?.accepted).toBe(true)
    const packet={id:extraId,index:1,plan:plan.id,points:[[0,0,-1]],upper:1,lower:2,
      k:[100,100,45,50],pose:[[1,0,0,0],[0,-1,0,0],[0,0,-1,0],[0,0,0,1]],jpeg:'/9j/AAABAAAB'}
    expect((await post('/v1/live',packet)).status).toBe(200)
    const saved={...phone,accepted:plan.id,scans:[...phone.scans,{...scan,id:extraId,count:51}]}
    expect((await post('/v1/sync',{...saved,finished:id})).data.request).toBeUndefined()
    const ack=(await post('/v1/sync',{...saved,finished:extraId})).data
    expect(ack.plan).toBeUndefined()
    expect(ack.request.scan).toBe(extraId)
    expect((await post('/v1/archive',b,headers(ack.request.id,extraId))).status).toBe(200)
    const completed=await waitForJob(url)
    expect(completed.job?.state,completed.job?.text).toBe('done')
    expect(completed.scenes.length).toBe(3)
    const merged=completed.job!.quality!
    expect(merged.extension?.joint).toBe(true)
    expect(completed.job?.patch).toBe('merge')
    expect(completed.scenes.find(s=>s.id===completed.job!.id)?.fusionBytes).toBeGreaterThan(1000)
    expect(completed.scenes.find(s=>s.id!==completed.job!.id && s.id!==base.id)?.fusionBytes).toBeUndefined()
    expect(merged.registered).toBe(103)
    expect(merged.surface?.sectors).toHaveLength(36)
    expect(merged.surface?.comparison?.count).toBe(52)
    const checked=merged.surface!.comparison!.targets
    expect(checked.map(t=>t.frame)).toEqual([target])
    expect(checked[0].gapRays).toBeGreaterThan(0)
    expect(checked[0].recoveredRays).toBeLessThanOrEqual(checked[0].gapRays!)
    expect(merged.surface?.comparison?.before.viewCoverage).toBe(base.quality.surface!.viewCoverage)
    const file=await (await fetch(url+'/scenes/'+completed.job!.id+'.zip')).arrayBuffer()
    const assets=unzipSync(new Uint8Array(file))
    expect(assets['uv.bin'].byteLength).toBe(merged.extension!.triangles!*12)
    expect(assets['atlas.jpg'].byteLength).toBeGreaterThan(10000)
    expect(Object.keys(assets).some(p=>/\.fusion|inputs\.json|^d\d+\.png/.test(p))).toBe(false)
    const {loadArchive}=await import('../src/scene')
    const room=await loadArchive(new Blob([file]))
    expect(room.atlas?.uv.size).toBe(assets['uv.bin'].byteLength)
    room.dispose()
    const bench=JSON.parse(execFileSync(process.execPath,['tools/evaluate_navigation.mjs','--compare',
      join(dir,'scenes',base.id+'.zip'),join(dir,'scenes',completed.job!.id+'.zip')],{encoding:'utf8'}))
    expect(bench.before.connectedArea).toBeGreaterThan(0)
    for(const side of [bench.before,bench.after]){
      expect(side.connectedArea).toBeLessThanOrEqual(side.openArea)
      expect(side.accessible.length+side.blocked.length).toBe(base.quality.objects)
    }
    expect((await post('/v1/sync',{...saved,finished:extraId})).data.request).toBeUndefined()
    expect((await fetch(url+'/scenes/'+base.id+'/inputs',{method:'DELETE',headers:localHeaders})).status).toBe(200)
    expect(existsSync(join(dir,'scenes',base.id+'.fusion'))).toBe(false)
    expect(existsSync(join(dir,'scenes',base.id+'.zip'))).toBe(true)
    const solo=completed.scenes.find(s=>s.id!==completed.job!.id && s.id!==base.id)!
    const inspected=join(dir,'checked.zip')
    execFileSync('.venv/bin/python',['tools/extend_scene.py','--base',join(dir,'scenes',base.id+'.zip'),
      '--extra',join(dir,'scenes',solo.id+'.zip'),'--review-frames',String(witness),'--output',inspected])
    const revisit=unzipSync(await readFile(inspected))
    const result=JSON.parse(strFromU8(revisit['scene.json'])).capture.surface.comparison
    expect(result.targets).toEqual([{frame:witness,before:expect.any(Number),after:expect.any(Number)}])
    expect(JSON.parse(strFromU8(revisit['survey.json'])).rescanGaps).toBeUndefined()
    expect((await send('/build?source=merge&height=1.5&voxel=.025&base='+base.id+'&extra='+solo.id)).status).toBe(202)
    const ordinary=await waitForJob(url)
    expect(ordinary.job?.state,ordinary.job?.text).toBe('done')
    const replay=ordinary.job!.quality!
    expect(replay.extension?.checked).toBe(true)
    expect(replay.surface!.comparison!.targets.map(t=>t.frame)).toEqual(reviewTargets(base.quality.surface).map(t=>t.frame))
    const output=unzipSync(await readFile(join(dir,'scenes',ordinary.job!.id+'.zip')))
    const previous=unzipSync(await readFile(join(dir,'scenes',base.id+'.zip')))
    const shots=JSON.parse(strFromU8(output['survey.json']))
    expect(shots.rescanGaps[target]).toHaveLength(2304)
    expect(shots.rescanHits[target]).toHaveLength(2304)
    if(previous['atlas.jpg']){
      expect(Buffer.from(output['atlas.jpg']).equals(previous['atlas.jpg'])).toBe(true)
      const n=replay.extension!.addedTriangles
      expect(output['uv.bin'].slice(-12*n).every(u=>u===0)).toBe(true)
      expect(output['uv.bin'].length).toBe(previous['uv.bin'].length+12*(n-replay.extension!.removedTriangles!))
    }
    expect(ordinary.scenes).toHaveLength(4)
    console.log('The closed ring is passed · All original, independent, joint reconstruction retained',merged.registered,'views')
  })
},360_000)

it.runIf(process.env.WORLD_WALK_E2E==='1')('builds a new room and later measures a free patch with no live previews',async()=>{
  const data=unzipSync(await readFile('release/Scan-Practice/scan.zip'))
  const path=Object.keys(data).find(k=>k.endsWith('scan.json'))!
  const source=JSON.parse(strFromU8(data[path]))
  const second=randomUUID()
  const part=(key:string,start:number,stop:number)=>{
    const frames=source.frames.slice(start,stop)
    const files:Record<string,Uint8Array>={}
    frames.forEach((f:{rgb:string})=>{files[f.rgb]=data[path.slice(0,-9)+f.rgb]})
    files['scan.json']=strToU8(JSON.stringify({...source,captureMode:'walk',id:key,frames}))
    return Buffer.from(zipSync(files,{level:1}))
  }
  const phone={...info,version:'0.2.18',guidance:true,scans:[{...scan,id,count:52}],walk:{scan:id,project:'default'},watchScan:id}
  const sync=async (extra:object={})=>(await post('/v1/sync',{...phone,...extra})).data
  await wifi.trustUSB(async()=>digest)
  await inWorkshop(async url=>{
    const stale=await sync({walk:{scan:id,project:randomUUID()}})
    expect(stale.request).toBeUndefined()
    expect(stale.walkState.stage).toBe('projectChanged')
    for(const invalid of [{busy:true},{walk:{scan:second}},{scans:[{...scan,count:9}]},{walk:{scan:id,plan:second}}]) {
      expect((await sync(invalid)).request).toBeUndefined()
    }
    const reply=await sync()
    expect(reply.canWalk).toBe(true)
    expect(reply.project).toEqual({id:'default',name:'Default project'})
    expect(reply.request.scan).toBe(id)
    expect(reply.walkState.stage).toBe('receiving')
    expect((await sync()).request.id).toBe(reply.request.id)
    expect((await post('/v1/archive',part(id,0,52),headers(reply.request.id))).status).toBe(200)
    const first=await waitForJob(url)
    expect(first.job?.state,first.job?.text).toBe('done')
    expect(first.scenes).toHaveLength(1)
    const base=first.scenes[0]
    expect(base.quality.registered).toBe(52)
    expect(base.quality.extension).toBeUndefined()
    expect(base.quality.walk?.selected).toBeGreaterThan(24)
    expect((await sync()).walkState.stage).toBe('done')
    expect((await sync()).request).toBeUndefined()
    const task=reviewTargets(base.quality.surface)[0].frame
    expect((await fetch(url+'/wifi/plan?scene='+base.id+'&frames='+task,{method:'POST',headers:localHeaders})).status).toBe(200)
    const plan=(await sync({walk:undefined})).plan
    const patch={scans:[{...scan,id:second,count:51},...phone.scans],accepted:plan.id,walk:{scan:second,plan:plan.id},watchScan:second}
    expect((await sync({...patch,accepted:undefined})).request).toBeUndefined()
    expect((await sync({...patch,walk:{scan:second,plan:randomUUID()}})).request).toBeUndefined()
    const saved=await sync(patch)
    expect(saved.request.scan).toBe(second)
    expect(saved.plan).toBeUndefined()
    expect(wifi.live.info).toBeUndefined()
    expect((await post('/v1/archive',part(second,13,64),headers(saved.request.id,second))).status).toBe(200)
    const last=await waitForJob(url)
    expect(last.job?.state,last.job?.text).toBe('done')
    expect(last.scenes.length).toBe(3)
    expect(last.job!.quality!.registered).toBe(103)
    const scores=last.job!.quality!.surface!.comparison!.targets
    expect(scores.map(t=>t.frame)).toEqual([task])
    expect((await sync(patch)).walkState).toMatchObject({stage:'done',missing:scores[0].gapRays,recovered:scores[0].recoveredRays})
    expect((await sync(patch)).request).toBeUndefined()
  })
},240_000)
