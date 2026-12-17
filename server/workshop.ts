import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { Plugin, PreviewServer, ViteDevServer } from 'vite'
import { activeJob, checkQuality, matchOriginals, scanId, reviewTargets, type ScanRecord, type Alternate, type ScanJob, type SceneRecord, type Quality, type PatchPlan } from '../src/capture.ts'
import { readProject } from '../src/project.ts'
import type { SceneData } from '../src/scene.ts'
import { UserError, fail, receive, reply, type Upload } from './files.ts'
import { RoomProjects } from './roomProjects.ts'
import { Transfer } from './transfer.ts'
import { WiFiLink } from './wifi.ts'
import { planFor, stops } from './live.ts'

const exec = promisify(execFile)
const base = '/api/workshop'
const python = resolve('.venv/bin/python')
const imageCapture = process.platform === 'darwin' && existsSync('/System/Applications/Image Capture.app')
const ready = () => [python, '.cache/models/depth.onnx', '.cache/models/yolox.onnx'].every(file => existsSync(file))
const storage = () => process.env.WORLD_SIMULATOR_DATA || join(homedir(),
  process.platform === 'darwin' ? 'Library/Application Support/World Simulator' : '.world-simulator', 'Scenes')

function readName(req: IncomingMessage) {
  try {
    const name = decodeURIComponent(String(req.headers['x-world-name'] || '')).trim()
    if (name.length && name.length <= 48 && !/[\x00-\x1f]/.test(name)) return name
  } catch { /* invalid URI encoding */ }
  throw new UserError('Enter 1 to 48 Scene name for a character.')
}

function checkLocal(req: IncomingMessage) {
  const host = req.headers.host
  const origin = req.headers.origin
  const client = req.socket.remoteAddress
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
    !client || !['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(client) ||
    (origin && origin !== 'http://' + host && origin !== 'https://' + host) ||
    (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))) ||
    (req.method !== 'GET' && req.headers['x-world-workshop'] !== '1')) {
    throw new UserError('The mapping and scene management is allowed to operate only on the local workstation of this computer.', 403)
  }
}

async function atomic(file: string, data: Uint8Array | string) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, file)
  } finally { await rm(tmp, { force: true }) }
}

export class Workshop {
  private job: ScanJob | null = null
  private process?: ChildProcess
  private incoming?: IncomingMessage
  private device?: Promise<unknown>
  private link = new Transfer()
  private modifying = new Set<string>()
  private pullingWiFi = false
  private mask?: {id:string; stamp:string; data:Promise<Buffer>; abort:AbortController}
  private projects:RoomProjects
  constructor(private dir = storage(), private wifi?: WiFiLink) {
    this.projects=new RoomProjects(dir)
    if (wifi) {
      wifi.project=()=>this.projects.current
      wifi.live.onComplete=(plan,scan,keep,name)=>this.completeCapture(plan,scan,keep,name)
      wifi.live.result=scan=>{
        if (scan!==this.lastCapture?.scan) return
        const {job}=this.lastCapture
        const targets=job.quality?.surface?.comparison?.targets ?? []
        const stage=job.state==='done' ? 'done' : job.state==='failed' || job.state==='cancelled' ? 'failed' :
          job.patch==='merge' ? 'merging' : job.state==='loading' ? 'receiving' : 'building'
        return {stage,percent:job.percent,used:job.quality?.used,
          recovered:targets.reduce((sum,t)=>sum+(t.recoveredRays??0),0),
          missing:targets.reduce((sum,t)=>sum+(t.gapRays??0),0)}
      }
      wifi.suggestion=scans=>this.suggest(scans)
    }
  }

  // Directory changes invalidate the draft, including a new reconstruction,
  // an import or a deletion. Compute the station pair off the heartbeat path.
  private preview?: {key:string; expires:number; draft?:PatchPlan}
  private async suggest(scans:ScanRecord[]) {
    if (!scans.length || activeJob(this.job) || this.pullingWiFi) return
    const stamp=await stat(this.dir).catch(()=>undefined)
    if (!stamp || activeJob(this.job) || this.pullingWiFi) return
    const key=this.projects.active+'-'+stamp.mtimeMs+'-'+scans.map(s=>s.id+':'+s.count).join(',')
    if (!this.preview || this.preview.key!==key || this.preview.expires<=Date.now()) {
      const entry:NonNullable<Workshop['preview']>={key,expires:Date.now()+25*60000}
      this.preview=entry
      void this.scenes().then(async scenes=>{
        // A standalone patch can cover only the missing area. Until a merge
        // succeeds, keep guiding from its parent, even across a restart.
        let latest=scenes.find(s=>!s.copy && s.quality.input==='arkit')
        if(latest) {
          const run=latest
          const parent=scenes.find(s=>!s.copy && s.quality.input==='arkit' && s.created<run.created &&
            (run.patchBase ? s.id===run.patchBase : run.name===s.name.slice(0,38)+' · Recoup record'))
          if(parent) latest=parent
        }
        if (this.preview!==entry || !latest?.quality.surface?.sectors || !reviewTargets(latest.quality.surface).length) return
        const file=this.path(latest.id,'zip')
        const plan=await planFor(file,latest.id,scans,undefined,undefined,true)
        if (plan.tasks.every(t=>t.source)) entry.draft=plan
      }).catch(()=>{entry.expires=Date.now()+60000})
    }
    const draft=this.preview.draft
    if (!draft || !this.projects.belongs(draft.scene) || this.modifying.has(draft.scene)) return
    const file=this.path(draft.scene,'zip')
    if (existsSync(file)) return {draft,file,consume:()=>{
      // A cancelled or completed task must never be reactivated by a delayed tap.
      if (this.preview?.draft===draft) this.preview=undefined
    }}
  }

  // A plan is created locally. Only the matching phone session, after an explicit
  // 'capture and merge' action, may finish it. Always keep the standalone shot.
  private lastCapture?:{scan:string;job:ScanJob}
  private completeCapture(plan:PatchPlan|undefined, scan:string, keepInputs:boolean, name?:string) {
    const wifi=this.wifi
    const base=plan?.scene
    if (!wifi || !ready() || activeJob(this.job) || this.pullingWiFi || wifi.status.transfer ||
      (base && (!this.projects.belongs(base) || this.modifying.has(base) || !existsSync(this.path(base,'zip'))))) return false
    const job:ScanJob={id:randomUUID(),name:plan ? plan.title.slice(0,38)+' · Recoup record' : name || 'Free scan',
      started:Date.now(),state:'loading',...(base ? {patch:'scan' as const,patchBase:base} : {}),percent:0,text:'Waiting for cell phone transmission'}
    this.job=job
    this.lastCapture={scan,job}
    if (base) this.modifying.add(base)
    this.pullingWiFi=true
    const solo=job.id
    let saved=false
    const run=async()=>{
      const upload=await wifi.take(scan, text=>{job.text=text})
      const joint=!!base && existsSync(this.path(base,'fusion'))
      try {
        this.pullingWiFi=false
        if (this.isCancelling()) throw new UserError('Retrieval canceled')
        await this.compute(job, ['--archive',upload.path,'--voxel','0.025',...(joint?['--keep-inputs']:[])], 'tools/reconstruct.py', true)
        if (!base || !plan) return
        saved=true
        Object.assign(job,{id:randomUUID(),name:plan.title.slice(0,38)+' · Merge scans',patch:'merge',quality:undefined,percent:0})
        await this.compute(job, ['--base',this.path(base,'zip'),'--extra',this.path(solo,'zip'),
          plan.reviewPoint?'--review-frames':'--targets',plan.tasks.map(t=>t.frame).join(','),
          ...(joint?['--joint']:[]),...(joint && keepInputs?['--keep-inputs']:[])], 'tools/extend_scene.py')
      } finally { await upload.remove().catch(()=>{}) }
    }
    this.modifying.add(solo)
    void run().catch(async e=>{
      this.process=undefined
      await this.remove(job.id).catch(()=>{})
      job.state=job.state==='cancelling'?'cancelled':'failed'
      job.text=(job.state==='cancelled'?'Reconstruction canceled.':e instanceof UserError?e.message:'Failed to construct maps.')+
        (saved?'The independent re-enactment has been preserved in the scenery and can be reintegrated.':'The scene and cell phone records are kept.')
    }).finally(()=>{
      this.pullingWiFi=false
      if (base) this.modifying.delete(base)
      this.modifying.delete(solo)
      void rm(this.path(solo,'fusion'),{force:true}).catch(()=>{})
    })
    return true
  }

  private path(id: string, ext: string) {
    if (!scanId.test(id)) throw new UserError('Invalid scene number.')
    return join(this.dir, id + '.' + ext)
  }

  private async upgradeScene(base:string, action:string) {
    this.projects.require(base)
    const edge=action==='edge', refine=action==='refine', rim=action==='rim', balance=action==='balance' || rim
    const title=edge?'Edge refinement':rim?'Fill colours':balance?'Multi-view color correction':refine?'Local refinement':'HD textures'
    const wifi=this.wifi
    if (!wifi || !existsSync(python)) throw new UserError('Please enable on this server Wi-Fi Connect.')
    const available=()=>{
      const status=wifi.status
      if (activeJob(this.job) || this.pullingWiFi || this.modifying.has(base) ||
          status.transfer || status.plan || status.device?.busy)
        throw new UserError('Please wait for the shooting, transmission and mapping mission to be completed.',409)
      if (!status.device) throw new UserError('Please Wi-Fi open“World Capture”.',409)
      return status.device.scans
    }
    const scans=available()
    const item:SceneRecord=JSON.parse(await readFile(this.path(base,'json'),'utf8'))
    if (item.copy || item.quality.input!=='arkit' || !item.quality.surface?.sectors ||
        (!balance && !edge && (item.quality.surface.refinement || item.quality.surface.repair || item.quality.surface.edge)))
      throw new UserError(balance || edge?'Please open the space record iPhone Original scene.':'Please open the unrepaired, space-bearing records iPhone Original scene.')
    if (edge && item.quality.surface.edge) throw new UserError('This scene has been refined on the edges.')
    if (rim && (!item.quality.surface.balance || item.quality.surface.balance.rim))
      throw new UserError('Choose a corrected copy without edge colors.')
    if (balance && !rim && item.quality.surface.balance) throw new UserError('The scene has been calibrated.')
    if (balance && item.quality.registered>1080) throw new UserError('Color correction supports up to 1,080 frames.')
    if ((edge || refine) && item.quality.registered>1080) throw new UserError('I’m going to do a lot of work 1080 frames.')
    const entries=new Set<string>()
    const files=unzipSync(await readFile(this.path(base,'zip')), {filter:f=>{
      entries.add(f.name)
      return f.name==='survey.json' && f.originalSize<=4*1024**2
    }})
    if ((edge || refine || balance) && (!entries.has('support.bin') || !files['survey.json']))
      throw new UserError('Could not close temporary folder s'+title+'.')
    if (!edge && !refine && !balance && (item.quality.surface.texture || !entries.has('atlas.jpg') || !entries.has('uv.bin') || !files['survey.json']))
      throw new UserError('There’s no enhanced photo texture on the scene. Please use a fine pattern to make a picture.')
    const ids=await matchOriginals(JSON.parse(strFromU8(files['survey.json'])),item.quality.registered,scans)
    const current=available()
    this.projects.require(base)
    if (!ids || !ids.every((id):id is string=>!!id && current.some(s=>s.id===id)) ||
        !existsSync(this.path(base,'json'))) throw new UserError('The cell phone lacked the original records to match. No transmission started.',409)
    const job:ScanJob={id:randomUUID(),name:item.name.slice(0,38)+' · '+title,started:Date.now(),
      state:'loading',percent:0,text:'Reading original photos'}
    this.job=job
    this.modifying.add(base)
    this.modifying.add(job.id)
    this.pullingWiFi=true
    const run=async()=>{
      const uploads:Upload[]=[]
      try {
        for (const [i,id] of ids.entries()) {
          if (this.isCancelling()) throw new UserError('Canceled')
          job.percent=Math.floor(i*42/ids.length)
          uploads.push(await wifi.take(id, message=>{
            if (!this.isCancelling()) job.text='Original Scan '+(i+1)+' / '+ids.length+' · '+message
          }))
        }
        this.pullingWiFi=false
        if (this.isCancelling()) throw new UserError('Canceled')
        await this.compute(job,['--base',this.path(base,'zip'),...(action==='photos'?[]:['--'+action]),
          ...uploads.flatMap(u=>['--scan',u.path])],'tools/retexture.py')
      } finally {
        this.pullingWiFi=false
        await Promise.allSettled(uploads.map(u=>u.remove()))
      }
    }
    void run().catch(async error=>{
      await this.remove(job.id).catch(()=>{})
      job.state=job.state==='cancelling'?'cancelled':'failed'
      job.text=(job.state==='cancelled'?'Canceled'+title+'.':error instanceof UserError?error.message:title+'Not completed.')+
        'The scene and cell phone records are kept.'
    }).finally(()=>{
      this.modifying.delete(base)
      this.modifying.delete(job.id)
    })
    return {id:job.id}
  }

  private async scenes(all=false) {
    if (!existsSync(this.dir)) return []
    const items = []
    for (const file of await readdir(this.dir)) {
      const id = file.slice(0, -5)
      if (!file.endsWith('.json') || !scanId.test(id) || (!all && !this.projects.belongs(id))) continue
      try {
        const rec = JSON.parse(await readFile(this.path(id, 'json'), 'utf8')) as SceneRecord
        if (rec.id === id && typeof rec.name === 'string' && checkQuality(rec.quality) && existsSync(this.path(id, 'zip'))) items.push(rec)
      } catch { /* One damaged sidecar must not hide other scenes. */ }
    }
    return items.sort((a, b) => b.created - a.created)
  }

  private async status() {
    const catalog = this.projects.describe(await this.scenes(true))
    return { ready: ready(), imageCapture, job: this.job, ...catalog, phone: this.link.state, wifi:this.wifi?.status }
  }

  // Offer different reconstructions of one capture only. The worker checks
  // calibration again on disk and verifies each triangle against both meshes.
  private async alternates(base:string):Promise<Alternate[]> {
    const items=(await this.scenes()).filter(s=>!s.copy && s.quality.input==='arkit' &&
      s.quality.registered<=1080 && s.quality.surface?.sectors && !s.quality.surface.repair && !s.quality.surface.edge)
    const current=items.find(s=>s.id===base)
    if (!current) return []
    const q=current.quality
    const survey=async(id:string)=>{
      const files=unzipSync(await readFile(this.path(id,'zip')), {
        filter:f=>f.name==='survey.json' && f.originalSize<=4*1024**2,
      })
      const data=JSON.parse(strFromU8(files['survey.json']))
      const hits:number[]=data.hits
      if (!Array.isArray(hits) || hits.length!==q.registered ||
        !hits.every(n=>Number.isInteger(n) && n>=0 && n<=9216) ||
        !Array.isArray(data.sources) || !data.sources.length ||
        !data.sources.every((s:{key:string})=>/^[a-f0-9]{64}$/.test(s?.key)) ||
        !Array.isArray(data.cameras) || data.cameras.length!==q.registered) return
      return {hits,track:JSON.stringify([data.sources,data.cameras])}
    }
    const original=await survey(base).catch(()=>undefined)
    if (!original) return []
    const results:(Alternate & {gain:number})[]=[]
    for (const item of items) {
      if (item.id===base || q.registered!==item.quality.registered || q.floor!==item.quality.floor ||
          q.origin.some((n,i)=>n!==item.quality.origin[i])) continue
      const other=await survey(item.id).catch(()=>undefined)
      if (other?.track!==original.track) continue
      const gains=other.hits.map((n,i)=>n-original.hits[i]).filter(n=>n>0)
      if (gains.length) results.push({id:item.id,name:item.name,betterViews:gains.length,
        gain:gains.reduce((sum,n)=>sum+n,0)})
    }
    return results.sort((a,b)=>b.gain-a.gain).map(({id,name,betterViews})=>({id,name,betterViews}))
  }

  private async getDevice() {
    if (!existsSync(python)) throw new UserError('Please run first npm run setup:capture.')
    if (!this.device) {
      this.device = exec(python, ['tools/phone.py'], { timeout: 62_000, maxBuffer: 1024*1024 })
        .then(({ stdout }) => JSON.parse(stdout)).catch(() => {
          throw new UserError('iPhone Unresponsive, check connection and lock state.', 503)
        }).finally(() => { this.device = undefined })
    }
    return this.device
  }

  private async save(job: Pick<ScanJob,'id'|'name'|'patch'|'patchBase'>, quality: Quality, copy?: SceneRecord['copy'], tempInputs = false) {
    const zip = this.path(job.id, 'zip')
    const data = await readFile(zip)
    const thumb = unzipSync(data, { filter: entry => entry.name === 'cover.jpg' })['cover.jpg']
    const rec: SceneRecord = { id: job.id, name: job.name, created: Date.now(), bytes: data.length, quality, copy }
    if(job.patch==='scan' && job.patchBase) rec.patchBase=job.patchBase
    const sidecar = this.path(job.id, 'fusion')
    if (!tempInputs && existsSync(sidecar)) rec.fusionBytes = (await stat(sidecar)).size
    if (thumb) await atomic(this.path(job.id, 'jpg'), thumb)
    this.projects.assign(job.id)
    await atomic(this.path(job.id, 'json'), JSON.stringify(rec))
    return rec
  }

  // Save immutable copies. Only the timeline is sent from the browser, so the
  // original geometry and potentially private photographs stay on this Mac.
  private async snapshot(req: IncomingMessage, source: string) {
    if (this.modifying.has(source)) throw new UserError('The scene is being updated.',409)
    const name = readName(req)
    const bytes = Number(req.headers['content-length'])
    if (!(bytes > 0 && bytes <= 12 * 1024 ** 2)) throw new UserError('The version is too big. Please export it directly ZIP.')
    const parts: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > bytes) throw new UserError('Version Record sizes do not match.')
      parts.push(chunk)
    }
    let edits: unknown
    try { edits = JSON.parse(Buffer.concat(parts).toString('utf8')) }
    catch { throw new UserError('Version Record Unable to Parsing.') }
    if (this.modifying.has(source)) throw new UserError('The scene is being updated.',409)
    this.projects.require(source)
    const id = randomUUID()
    this.modifying.add(source)
    try {
      const files = unzipSync(await readFile(this.path(source,'zip')))
      const scene: SceneData = JSON.parse(strFromU8(files['scene.json']))
      const timeline = readProject(scene,edits)
      if (!timeline || !checkQuality(scene.capture)) throw new UserError('Version record is incomplete and copy cannot be saved.')
      const current = timeline.revisions[timeline.cursor]
      scene.workspace = timeline
      scene.projectId = id
      scene.name = name
      files['scene.json'] = strToU8(JSON.stringify(scene))
      if (Object.values(files).reduce((n,b) => n+b.byteLength,0) > 128 * 1024 ** 2) {
        throw new UserError('Copy exceeded 128 MB, Please narrow down the original scene.')
      }
      await atomic(this.path(id,'zip'),zipSync(files,{level:2}))
      return await this.save({id,name},scene.capture,{source,revision:current.label,scale:current.scale})
    } catch (e) {
      await this.remove(id)
      throw e
    } finally { this.modifying.delete(source) }
  }

  private async compute(job: ScanJob, args: string[], program: string, tempInputs = false) {
    const child = spawn(python, ['-u', program, ...args, '--name=' + job.name, '--output', this.path(job.id, 'zip')],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OMP_NUM_THREADS: '4', OPENBLAS_NUM_THREADS: '2' } })
    this.process = child
    job.state = 'running'
    job.text = 'Start the machine’s mapping engine'
    let report: Quality | null = null
    let reason = ''
    createInterface({ input: child.stdout }).on('line', line => {
      if (job.state !== 'running') return
      try {
        if (line.startsWith('WS ')) {
          const data = JSON.parse(line.slice(3))
          job.percent = Math.min(99, data.percent)
          job.text = data.percent === 100 ? 'Saving scene' : data.text
        } else if (line.startsWith('REPORT ')) {
          const data = JSON.parse(line.slice(7))
          if (checkQuality(data)) report = data
        }
      } catch { /* Ignore third-party build output. */ }
    })
    createInterface({ input: child.stderr }).on('line', line => {
      if (line.startsWith('FAILED ')) reason = line.slice(7, 267)
    })
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    this.process = undefined
    if (code !== 0 || !report || this.job?.state === 'cancelling') throw new UserError(reason || 'Map not completed. Please check the quality of the collection and local dependence, or replace a continuous video.')
    await this.save(job, report, undefined, tempInputs)
    if (this.job !== job || this.isCancelling()) throw new UserError('Reconstruction canceled')
    Object.assign(job, { state: 'done', quality: report, percent: 100, text: 'The scene has been saved to the server' })
  }

  private isCancelling() { return this.job?.state === 'cancelling' }

  private async remove(id: string) {
    this.projects.assign(id,'default')
    await Promise.all(['json', 'zip', 'jpg', 'zip.part','fusion','fusion.part'].map(ext => rm(this.path(id, ext), { force: true })))
  }

  private async build(req: IncomingMessage, query: URLSearchParams) {
    if (activeJob(this.job)) throw new UserError('Another reconstruction is in progress.', 409)
    if (this.pullingWiFi) throw new UserError('Please wait for the scan transmission to be completed.',409)
    const name = readName(req)
    const source = query.get('source') || ''
    const voxel = Number(query.get('voxel')), height = Number(query.get('height'))
    const repair = source === 'repair'
    const twoScenes = source === 'merge' || repair
    if (repair ? query.has('keep') || query.has('joint') :
      !['file', 'phone', 'wifi', 'sample', 'transfer', 'merge'].includes(source) ||
      ![.025, .035, .05].includes(voxel) || !(height >= .5 && height <= 2.5)) throw new UserError('Please check input and graphic settings.')
    if (['phone','wifi'].includes(source) && !scanId.test(query.get('scan') || '')) throw new UserError('Please select a scanning record.')
    if (source === 'wifi' && !this.wifi) throw new UserError('Enable Wi-Fi pairing first.')
    const args = twoScenes ? [] : ['--voxel', String(voxel), '--height', String(height)]
    const inputs: string[] = []
    if (twoScenes) {
      const a = query.get('base') || '', b = query.get('extra') || ''
      if (a === b || ![a,b].every(id => scanId.test(id) && !this.modifying.has(id) && existsSync(this.path(id,'json')) && existsSync(this.path(id,'zip')))) {
        throw new UserError('Please select two different scans in the scene library.')
      }
      this.projects.require(a)
      this.projects.require(b)
      if (query.get('joint') === '1') {
        if (![a,b].every(id=>existsSync(this.path(id,'fusion')))) throw new UserError('Both scenes require joint reconstruction material.')
        args.push('--joint')
      }
      inputs.push(a,b)
      args.push('--base',this.path(a,'zip'),'--extra',this.path(b,'zip'))
    }
    if (!ready()) throw new UserError('Run npm run setup:capture first.')
    for (const id of inputs) this.modifying.add(id)
    if (query.get('keep') === '1') args.push('--keep-inputs')
    const job: ScanJob = { id: randomUUID(), name, started: Date.now(), state: 'loading', percent: 0, text: 'Read Collection File' }
    this.job = job
    let upload: Upload | undefined
    let wireless: Promise<Upload> | undefined
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      if (source === 'sample') args.push('--sample')
      else if (source === 'phone') args.push('--phone', query.get('scan')!)
      else if (source === 'wifi') {
        if (this.isCancelling()) throw new UserError('Canceled')
        this.pullingWiFi = true
        wireless = this.wifi!.take(query.get('scan')!, text => { job.text = text })
      }
      else if (!twoScenes) {
        this.incoming = req
        upload = source === 'transfer' ? this.link.take() : await receive(req, query.get('ext') || '', (n, total) => {
          job.text = 'Import File · ' + Math.round(100*n/total) + '%'
        })
        this.incoming = undefined
        args.push(upload.ext === 'zip' ? '--archive' : '--movie', upload.path)
      }
      if (job.state === 'cancelling') throw new UserError('Canceled')
    } catch (error) {
      for (const id of inputs) this.modifying.delete(id)
      this.incoming = undefined
      if (this.job === job) this.job = null
      await upload?.remove()
      throw error
    }
    const run = async () => {
      if (wireless) {
        try {
          upload = await wireless
          if (this.isCancelling()) throw new UserError('Canceled')
          args.push('--archive', upload.path)
        } finally { this.pullingWiFi = false }
      }
      await this.compute(job, args, repair ? 'tools/repair_scene.py' :
        source === 'merge' ? 'tools/extend_scene.py' : 'tools/reconstruct.py')
    }
    void run().catch(async error => {
      this.process = undefined
      await this.remove(job.id).catch(() => {})
      const cancelled = job.state === 'cancelling'
      job.state = cancelled ? 'cancelled' : 'failed'
      job.text = cancelled ? 'Reconstruction canceled' : error instanceof UserError ? error.message : 'This machine has failed. Please check the storage space and the mapping environment.'
    }).finally(() => {
      for (const id of inputs) this.modifying.delete(id)
      void upload?.remove().catch(() => {})
    })
    return job
  }

  private cancel() {
    if (!this.job || !activeJob(this.job)) return
    this.job.state = 'cancelling'
    this.job.text = 'Stopping construction of the map'
    this.incoming?.destroy()
    if (this.pullingWiFi) void this.wifi?.discard()
    this.process?.kill('SIGTERM')
  }

  private async change(req: IncomingMessage, id: string) {
    if (this.modifying.has(id)) throw new UserError('The scene is being updated.', 409)
    this.modifying.add(id)
    try {
      if (this.mask?.id===id) this.clearMask()
      if (req.method === 'DELETE') {
        if (this.wifi?.live.summary?.scene===id) this.wifi.live.cancel()
        await this.remove(id)
        if (this.job?.id === id) this.job = null
        return { ok: true }
      }
      const name = readName(req)
      const rec: SceneRecord = JSON.parse(await readFile(this.path(id, 'json'), 'utf8'))
      const archive = unzipSync(await readFile(this.path(id, 'zip')))
      const manifest = JSON.parse(strFromU8(archive['scene.json']))
      manifest.name = name
      archive['scene.json'] = strToU8(JSON.stringify(manifest, null, 2))
      const out = zipSync(archive, { level: 2 })
      await atomic(this.path(id, 'zip'), out)
      Object.assign(rec, { name, bytes: out.length })
      await atomic(this.path(id, 'json'), JSON.stringify(rec))
      if (this.job?.id === id) this.job.name = name
      return rec
    } finally { this.modifying.delete(id) }
  }

  private clearMask() {
    this.mask?.abort.abort()
    this.mask=undefined
  }

  // One calculation per workbench. Reuse only the last result, in RAM.
  // A uniform calibration scales both separation thresholds and coordinates,
  // so the same mask can be used for every scale of the original mesh.
  private async visibility(id:string,res:ServerResponse) {
    const file=this.path(id,'zip')
    if (!existsSync(this.path(id,'json')) || !existsSync(file)) throw new UserError('I can’t find this scene.',404)
    res.setHeader('Cache-Control','no-store')
    const info=await stat(file)
    if (this.modifying.has(id) || activeJob(this.job) || info.size>128*1024**2) {
      res.writeHead(204).end()
      return
    }
    const stamp=[info.ino,info.mtimeMs,info.size].join('-')
    if (!this.mask || this.mask.id!==id || this.mask.stamp!==stamp) {
      this.clearMask()
      const abort=new AbortController()
      const data=exec(process.execPath,['tools/scene_visibility.mjs','--library',file],
        {encoding:'buffer',maxBuffer:8*1024**2,timeout:25000,signal:abort.signal}).then(r=>r.stdout)
      this.mask={id,stamp,data,abort}
    }
    const job=this.mask
    try {
      const value=await job.data
      res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':value.length}).end(value)
    } catch {
      // The browser can still compute locally for unsupported or old packages.
      if (this.mask===job) this.mask=undefined
      res.writeHead(204).end()
    }
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    checkLocal(req)
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.pathname.slice(base.length)
    const route = req.method + ' ' + path
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    const project=/^\/projects(?:\/(default|[\da-f-]+)(?:\/(select|move))?)?$/.exec(path)
    if(project && (req.method==='POST'||req.method==='PATCH')) {
      // Hold the destination steady from the first preview to the final
      // scene write. Never apply a phone's accepted patch to a different room.
      const wifi=this.wifi?.status
      if(activeJob(this.job) || this.modifying.size || this.pullingWiFi || wifi?.device?.busy ||
         wifi?.plan || wifi?.transfer || this.link.state) throw new UserError('Please wait until the current filming, transmission or rescaning of the project is completed.',409)
      const [,id,action]=project
      const from=url.searchParams.get('from')
      if(from && from!==this.projects.active) throw new UserError('The current item has been updated. Please re-select.',409)
      if(req.method==='PATCH' && id===this.projects.active && !action) this.projects.name(readName(req),id)
      else if(req.method==='POST' && !id) this.projects.name(readName(req))
      else if(req.method==='POST' && id && action==='select') this.projects.select(id)
      else if(req.method==='POST' && id && action==='move') {
        const scene=url.searchParams.get('scene') || ''
        if(!scanId.test(scene) || !existsSync(this.path(scene,'json')) || !existsSync(this.path(scene,'zip'))) {
          throw new UserError('I can’t find this scene.',404)
        }
        this.projects.require(scene)
        this.projects.assign(scene,id)
      } else throw new UserError('Please check the items to edit.')
      this.preview=undefined
      if(this.job && (!this.projects.belongs(this.job.id) || this.job.state!=='done' || action==='select' || !id)) this.job=null
      return reply(res,await this.status())
    }
    if (route === 'GET /status') return reply(res, await this.status())
    if (route === 'GET /live') return reply(res,this.wifi?.live.cloud??null)
    if (route === 'GET /device') return reply(res, await this.getDevice())
    if (this.wifi && path.startsWith('/wifi/') && req.method === 'POST') {
      const wifi = this.wifi
      switch (path.slice(6)) {
        case 'photo': {
          const id=url.searchParams.get('scene') || ''
          const frame=url.searchParams.get('frame') || ''
          if(!scanId.test(id) || !/^[1-9]\d{0,3}$/.test(frame) ||
            !existsSync(this.path(id,'zip')) || !existsSync(this.path(id,'json'))) throw new UserError('Select an original viewpoint in a local scene.')
          const rec:SceneRecord=JSON.parse(await readFile(this.path(id,'json'),'utf8'))
          if(rec.copy || rec.quality.input!=='arkit') throw new UserError('From the original iPhone It’s a live scene.')
          if(this.pullingWiFi || this.modifying.has(id) || activeJob(this.job)) throw new UserError('Please wait for the drawing or transmission to be completed.',409)
          const abort=new AbortController()
          res.once('close',()=>abort.abort())
          if(res.destroyed) return
          const photo=await wifi.original(this.path(id,'zip'),rec.quality.registered,Number(frame),abort.signal)
          res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
            'Content-Length':photo.bytes.length,'X-World-Turns':photo.turns}).end(photo.bytes)
          return
        }
        case 'check-plan':
        case 'plan': {
          const id=url.searchParams.get('scene') || ''
          if (!scanId.test(id) || !existsSync(this.path(id,'zip'))) throw new UserError('Select a local scene.')
          const rec:SceneRecord=JSON.parse(await readFile(this.path(id,'json'),'utf8'))
          this.projects.require(id)
          if (rec.copy || !rec.quality.surface?.sectors) throw new UserError('Please initiate the back-up from the original scan scene.')
          if (activeJob(this.job) || this.pullingWiFi || this.modifying.has(id)) throw new UserError('Please wait for the current drawing or transfer to be completed.',409)
          if (path==='/wifi/check-plan') {
            const preview=await planFor(this.path(id,'zip'),id,[])
            return reply(res,{order:stops(preview)})
          }
          const keep=url.searchParams.get('keep')==='1'
          if (keep && !existsSync(this.path(id,'fusion'))) throw new UserError('The base chart is not kept deep enough to continue the joint reconstruction.')
          const frames=url.searchParams.get('frames')
          if (frames!==null && !/^\d{1,4}(,\d{1,4}){0,3}$/.test(frames)) throw new UserError('The rescan number is invalid.')
          const raw=url.searchParams.get('point')
          const coords=raw?.split(',')
          if(coords && (coords.length!==3 || !coords.every(v=>v.trim() && Number.isFinite(Number(v)) && Math.abs(Number(v))<=100)))
            throw new UserError('To-do coordinates are invalid.')
          const point=coords?.map(Number) as [number,number,number]|undefined
          this.modifying.add(id)
          try { await wifi.guide(id,this.path(id,'zip'),keep,frames?.split(',').map(Number),point) }
          finally { this.modifying.delete(id) }
          break
        }
        case 'cancel-plan': {
          if (wifi.live.summary?.id!==url.searchParams.get('id')) throw new UserError('Another reconstruction is in progress.',409)
          wifi.live.cancel()
          break
        }
        case 'export': {
          const scan = url.searchParams.get('scan') || ''
          if (!scanId.test(scan)) throw new UserError('Please select a scanning record.')
          if (this.pullingWiFi || activeJob(this.job)) throw new UserError('Please wait for the map to be finished.',409)
          this.pullingWiFi = true
          let raw: Upload | undefined
          try {
            raw = await wifi.take(scan, () => {})
            const { size } = await stat(raw.path)
            res.writeHead(200, { 'Content-Type':'application/zip', 'Content-Length':size,
              'Content-Disposition':`attachment; filename="scan-${scan.slice(0,8)}.zip"`,
              'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' })
            await pipeline(createReadStream(raw.path),res)
          } finally {
            this.pullingWiFi = false
            await raw?.remove()
          }
          return
        }
        case 'enable': await wifi.enable(true); break
        case 'disable': await wifi.enable(false); break
        case 'forget': await wifi.forget(); break
        case 'allow':
        case 'reject': await wifi.confirm(url.searchParams.get('id') ?? '',path.endsWith('/allow')); break
        case 'discard': await wifi.discard(); break
        case 'usb':
          await wifi.trustUSB(async ({address,port,pin}) => {
            try {
              const { stdout } = await exec(python, ['tools/pair_wifi.py', address, String(port), pin], { timeout:45000 })
              return stdout.trim()
            } catch { throw new UserError('Please unlock and pass USB Connect a pair iPhone, Confirmed installation of the latest edition“World Capture”.') }
          })
          break
        default: throw new UserError('This operation is not available.',404)
      }
      return reply(res,{ ok:true })
    }
    if (route === 'POST /image-capture') {
      if (!imageCapture) throw new UserError('This computer isn’t found“Image Capture”.')
      await exec('/usr/bin/open', ['-b', 'com.apple.Image_Capture'], { timeout: 9000 })
      return reply(res, { ok: true })
    }
    if (route === 'POST /build') {
      const destination=url.searchParams.get('project')
      if(destination && this.projects.active!==destination) throw new UserError('The project has been switched. Please confirm the map location.',409)
      return reply(res, await this.build(req, url.searchParams), 202)
    }
    if (route === 'POST /transfer') {
      if (!ready()) throw new UserError('Please install the map environment first.')
      return reply(res, await this.link.start(python, url.searchParams.get('purpose') === 'photo' ? 'photo' : 'scan'))
    }
    if (route === 'POST /transfer/photo') {
      const photo = this.link.take('photo')
      try {
        const data = await readFile(photo.path)
        if (data[0] !== 255 || data[1] !== 216) throw new UserError('The photo format is wrong. Please try again.')
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
        res.end(data)
      } finally { await photo.remove() }
      return
    }
    if (route === 'DELETE /transfer') { await this.link.stop(); return reply(res, { ok: true }) }
    if (route === 'DELETE /job') {
      if (this.job?.id === url.searchParams.get('id')) {
        if (activeJob(this.job)) this.cancel()
        else this.job = null
      }
      return reply(res, { ok: true })
    }
    const alternates = /^\/scenes\/([\da-f-]+)\/alternates$/.exec(path)
    if (req.method==='GET' && alternates && scanId.test(alternates[1]))
      return reply(res,await this.alternates(alternates[1]))
    const visibility = /^\/scenes\/([\da-f-]+)\/visibility$/.exec(path)
    if (req.method==='POST' && visibility && scanId.test(visibility[1])) return this.visibility(visibility[1],res)
    const photos = /^\/scenes\/([\da-f-]+)\/(photos|refine|balance|rim|edge)$/.exec(path)
    if (req.method==='POST' && photos && scanId.test(photos[1])) {
      if (!existsSync(this.path(photos[1],'json'))) throw new UserError('No original scene found.',404)
      return reply(res,await this.upgradeScene(photos[1],photos[2]),202)
    }
    const clear = /^\/scenes\/([\da-f-]+)\/inputs$/.exec(path)
    if (req.method === 'DELETE' && clear && scanId.test(clear[1])) {
      const id = clear[1]
      if (this.modifying.has(id)) throw new UserError('The scene is participating in the mapping.',409)
      this.modifying.add(id)
      try {
        const rec:SceneRecord = JSON.parse(await readFile(this.path(id,'json'),'utf8'))
        await rm(this.path(id,'fusion'),{force:true})
        delete rec.fusionBytes
        await atomic(this.path(id,'json'),JSON.stringify(rec))
        return reply(res,{ok:true})
      } finally { this.modifying.delete(id) }
    }
    const copy = /^\/scenes\/([\da-f-]+)\/copies$/.exec(path)
    if (req.method === 'POST' && copy && scanId.test(copy[1])) {
      if (!existsSync(this.path(copy[1],'json'))) throw new UserError('No original scene found.',404)
      return reply(res,await this.snapshot(req,copy[1]),201)
    }
    const match = /^\/scenes\/([\da-f-]+)(?:\.(zip|jpg))?$/.exec(path)
    if (match && scanId.test(match[1])) {
      const [, id, ext] = match
      if (!existsSync(this.path(id, 'json'))) throw new UserError('I can’t find this scene.', 404)
      if (!ext && (req.method === 'DELETE' || req.method === 'PATCH')) return reply(res, await this.change(req, id))
      if (req.method === 'GET' && ext) {
        const file = this.path(id, ext)
        if (!existsSync(file)) throw new UserError('Missing file.', 404)
        const size = (await stat(file)).size
        if (ext === 'zip') {
          const rec: SceneRecord = JSON.parse(await readFile(this.path(id,'json'), 'utf8'))
          const label = encodeURIComponent(rec.name.replace(/[\\/:*?"<>|]/g, '_')).replace(/['()*]/g,
            char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
          res.setHeader('Content-Disposition', `attachment; filename="world-${id.slice(0, 8)}.zip"; filename*=UTF-8''${label}.zip`)
        }
        res.writeHead(200, { 'Content-Type': ext === 'jpg' ? 'image/jpeg' : 'application/zip', 'Content-Length': size, 'Cache-Control': 'no-store' })
        createReadStream(file).on('error', () => res.destroy()).pipe(res)
        return
      }
    }
    throw new UserError('This operation is not available.', 404)
  }

  close() {
    this.clearMask()
    this.cancel()
    this.wifi?.close()
    void this.link.stop()
  }
}

export function workshop(): Plugin {
  function install(server: ViteDevServer | PreviewServer) {
    const dir = storage()
    const wifi = server.httpServer && !process.env.VITEST && process.platform === 'darwin' && process.env.WORLD_WIFI !== '0'
      ? new WiFiLink(process.env.WORLD_SIMULATOR_DATA ? join(dir,'WiFi') : resolve(dir,'..','WiFi')) : undefined
    const app = new Workshop(dir,wifi)
    void wifi?.start()
    server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith(base + '/')) return next()
      void app.handle(req, res).catch(e => fail(res, e))
    })
    server.httpServer?.once('close', () => app.close())
  }
  return { name: 'local-room-workshop', configureServer: install, configurePreviewServer: install }
}
