import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile, open } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { scanId, type ScanRecord, type PatchPlan, type WiFiStatus } from '../src/capture.ts'
import { receive, reply, UserError, type Upload } from './files.ts'
import { LiveHub, phonePlan, planFor } from './live.ts'
import { FramePhoto, originalFrame } from './framePhoto.ts'
import { WiFiTransport, type Endpoint, type TransportOptions } from './wifiTransport.ts'

const validKey = /^[0-9a-f]{64}$/
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
type Pairing = NonNullable<WiFiStatus['pairing']> & { digest: string }
type Transfer = NonNullable<WiFiStatus['transfer']>
interface Config { enabled: boolean; digest?: string }

async function readObject(req: IncomingMessage, limit = 2048): Promise<Record<string,unknown>> {
  const size = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(size) || size < 2 || size > limit) throw new UserError('Message size is abnormal.', 413)
  const parts: Buffer[] = []
  let count = 0
  for await (const part of req) {
    count += part.length
    if (count > limit) throw new UserError('It’s too much.', 413)
    parts.push(part)
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (value && !Array.isArray(value) && typeof value === 'object') return value
  } catch { /* reject invalid messages */ }
  throw new UserError('Please use the new version“World Capture”.')
}

// Only keep the small, published scan summaries. Raw frames never accompany
// discovery or heartbeats. Each archive needs a distinct, bounded request.
function metadata(value: unknown): ScanRecord {
  const s = value as ScanRecord
  if (!s || typeof s.id !== 'string' || !scanId.test(s.id) || typeof s.name !== 'string' ||
      !s.name.trim() || Array.from(s.name).length > 48 || /[\x00-\x1f]/.test(s.name) ||
      typeof s.created !== 'string' || s.created.length > 40 || !['lidar','motion'].includes(s.method) ||
      !Number.isInteger(s.count) || s.count < 1 || s.count > 360 || typeof s.hasFloor !== 'boolean' ||
      !Number.isFinite(s.distance) || s.distance < 0 || s.distance > 10_000) throw new UserError('Scanning recorded information is invalid.')
  const item: ScanRecord = { id:s.id, name:s.name.trim(), created:s.created, method:s.method,
    count:s.count, distance:s.distance, hasFloor:s.hasFloor }
  if (typeof s.directions === 'number' && Number.isInteger(s.directions) && s.directions >= 0 && s.directions <= 12 &&
    typeof s.multiViewDirections === 'number' && Number.isInteger(s.multiViewDirections) &&
    s.multiViewDirections >= 0 && s.multiViewDirections <= s.directions) {
    item.directions = s.directions
    item.multiViewDirections = s.multiViewDirections
    const sideCount = (n: unknown): n is number =>
      typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 4
    if (sideCount(s.lowerSides) && sideCount(s.upperSides)) {
      item.lowerSides = s.lowerSides
      item.upperSides = s.upperSides
    }
  }
  return item
}

export function pairingCode(pin:string, digest:string) {
  return String(parseInt(hash('worldscan-v1:' + pin + ':' + digest).slice(0,8),16) % 1_000_000).padStart(6,'0')
}

export class WiFiLink {
  readonly live = new LiveHub()
  project?:()=>{id:string;name:string}
  private readonly photo = new FramePhoto()
  suggestion?: (scans:ScanRecord[])=>Promise<{draft:PatchPlan;file:string;consume:()=>void}|undefined>

  async original(file:string,registered:number,frame:number,signal:AbortSignal) {
    const device=this.online, digest=this.config.digest
    if(!device?.framePhotos) throw new UserError('Please Wi-Fi Open“World Capture”0.2.13 or update version.',409)
    const source=await originalFrame(file,registered,frame,device.scans)
    if(this.closed || this.config.digest!==digest || this.transfer) throw new UserError('Please wait for cellular connection or transmission to be completed.',409)
    return this.photo.request(source,this.online,signal)
  }

  async guide(scene:string, file:string, keepInputs=false, frames?:number[],point?:[number,number,number]) {
    const device=this.online
    if (!device?.guidance || device.busy || this.transfer) throw new UserError('Please open the new edition“World Capture”, Finish the current scan or transfer first.',409)
    const digest=this.config.digest
    const previous=this.live.summary?.id
    const plan=await planFor(file,scene,device.scans,frames,point)
    if (!this.online || this.online.busy || this.transfer || this.live.summary?.id!==previous || this.config.digest!==digest) throw new UserError('Connection changed. Please try again.',409)
    this.live.offer(plan,file,keepInputs)
  }

  private config: Config = {enabled:true}
  private transport: WiFiTransport
  private device?: WiFiStatus['device']
  private pairing?: Pairing
  private declined = new Map<string,number>()
  private lastSeen = 0
  private lastEndpoint?: Endpoint
  private transfer?: Transfer
  private incoming?: IncomingMessage
  private upload?: Upload
  private timeout?: NodeJS.Timeout
  private closed = false
  private saving = false
  private initFailed = false
  private lastReceived?: string
  private notify?: () => void
  private readonly file: string

  constructor(private dir: string, options: TransportOptions = {}) {
    this.file = join(dir, 'link.json')
    this.transport = new WiFiTransport(dir, (req,res) => this.native(req,res), options)
  }

  async start() {
    try {
      await mkdir(this.dir, { recursive:true, mode:0o700 })
      try {
        const settings = JSON.parse(await readFile(this.file,'utf8')) as Config
        if (typeof settings.enabled !== 'boolean' || (settings.digest && !validKey.test(settings.digest))) throw new Error()
        this.config = { enabled:settings.enabled, digest:settings.digest }
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
      if (this.config.enabled && !this.closed) await this.transport.start()
    } catch { this.initFailed = true }
  }

  get endpoint() { return this.transport.endpoint }
  private get online() {
    return this.endpoint && this.lastEndpoint === this.endpoint && Date.now()-this.lastSeen < 13_000 ? this.device : undefined
  }
  get status(): WiFiStatus {
    const device = this.online
    if (this.pairing && this.pairing.expires < Date.now()) this.pairing = undefined
    const pending = this.pairing
    return {
      live:this.live.info,plan:this.live.summary,
      state: this.initFailed ? 'error' : device ? 'connected' : this.transport.state,
      trusted: !!this.config.digest, address:this.endpoint?.address, port:this.endpoint?.port,
      service:this.transport.service, advertised:this.transport.advertised, device,
      pairing: pending && { id:pending.id, code:pending.code, expires:pending.expires },
      transfer:this.transfer && { ...this.transfer }
    }
  }

  private async update(next:Config) {
    if (this.saving || this.closed) throw new UserError('Connection settings are being updated.',409)
    this.saving = true
    const temp = this.file + '.' + randomUUID()
    try {
      await writeFile(temp, JSON.stringify(next), { mode:0o600, flag:'wx' })
      await rename(temp,this.file)
      this.live.reset()
      this.photo.cancel()
      this.config = next
      this.initFailed = false
      this.pairing = undefined
      this.device = undefined
      this.lastReceived = undefined
      this.lastSeen = 0
    } finally { this.saving = false; await rm(temp, { force:true }) }
  }

  async enable(value:boolean) {
    if (!value && this.transfer && this.transfer.state !== 'failed') {
      throw new UserError('Please complete the transfer or discard the temporary file first.',409)
    }
    await this.update({ ...this.config, enabled:value })
    if (value && !this.closed) await this.transport.start()
    else this.transport.stop()
  }

  async forget() {
    if (this.transfer && this.transfer.state !== 'failed') throw new UserError('Please process the current scan package first.',409)
    await this.update({enabled:this.config.enabled})
  }

  // USB enrollment and matching-code enrollment reach the same trust store.
  // Only a digest is kept on the Mac. The private capability stays in the app.
  async trustUSB(pair:(endpoint:Endpoint) => Promise<string>) {
    const endpoint = this.endpoint
    if (!endpoint || !this.config.enabled || this.transfer) throw new UserError('Please open it at the desk Wi-Fi Connect. Try again after the current reception is complete.',409)
    const digest = await pair(endpoint)
    if (!validKey.test(digest) || this.endpoint !== endpoint || this.transfer || this.closed) {
      throw new UserError('Connection changed. Re pairing please.',409)
    }
    await this.update({ enabled:true, digest })
  }

  async confirm(id:string, allow:boolean) {
    const p = this.pairing
    if (!p || p.id !== id || Date.now() >= p.expires || !this.endpoint) throw new UserError('Pair request expired.',409)
    if (allow) {
      if (this.transfer) throw new UserError('Please process the current transmission first.',409)
      await this.update({enabled:true,digest:p.digest})
    } else {
      // Polling the same six-digit code must not reopen a dismissed prompt.
      // Choosing "Pair" again on the phone generates a new independent digest.
      this.pairing = undefined
      if (this.declined.size >= 32) this.declined.delete(this.declined.keys().next().value!)
      this.declined.set(p.digest,p.expires)
    }
  }

  private async native(req:IncomingMessage, res:ServerResponse) {
    const path = req.url
    const endpoint = this.endpoint
    if (!endpoint || req.method !== 'POST' || req.headers['x-world-link'] !== '1') throw new UserError('Cannot access.',404)
    if (path === '/v1/pair') {
      const { digest } = await readObject(req)
      if (this.endpoint !== endpoint || typeof digest !== 'string' || !validKey.test(digest)) throw new UserError('The pairing information is invalid.')
      if (this.config.digest === digest) return reply(res,{ accepted:true })
      for (const [key,expiry] of this.declined) if (expiry <= Date.now()) this.declined.delete(key)
      if (this.declined.has(digest)) return reply(res,{ accepted:false })
      if (this.pairing && this.pairing.expires > Date.now() && this.pairing.digest !== digest) {
        throw new UserError('Matching requests to be confirmed.',409)
      }
      if (this.pairing?.digest !== digest || this.pairing.expires <= Date.now()) {
        this.pairing = { digest, id:randomUUID(), code:pairingCode(endpoint.pin,digest), expires:Date.now()+90_000 }
      }
      return reply(res,{ accepted:false })
    }
    const token = req.headers['x-world-phone']
    const digest = this.config.digest
    if (!digest || typeof token !== 'string' || !validKey.test(token) ||
        !timingSafeEqual(Buffer.from(hash(token)),Buffer.from(digest))) throw new UserError('Re pairing, please.',401)
    if (path === '/v1/live') {
      const packet=await readObject(req,256*1024)
      if (this.endpoint!==endpoint || this.config.digest!==digest) throw new UserError('Pair information has changed.',401)
      return reply(res,await this.live.accept(packet))
    }
    if (path === '/v1/archive') return this.archive(req,res)
    if (path === '/v1/photo') {
      const packet=await readObject(req,2*1024**2+4096)
      if (this.endpoint!==endpoint || this.config.digest!==digest) throw new UserError('Pair information has changed.',401)
      return reply(res,{ok:this.photo.accept(packet)})
    }
    if (!['/v1/sync','/v1/send','/v1/failed'].includes(path ?? '')) throw new UserError('Cannot access.',404)
    const body = await readObject(req, 96*1024)
    if (this.endpoint !== endpoint || this.config.digest !== digest) throw new UserError('Re pairing, please.',401)
    if (path === '/v1/sync') {
      if (typeof body.version !== 'string' || !/^[\d.]{1,20}$/.test(body.version) ||
          !Array.isArray(body.scans) || body.scans.length > 160) throw new UserError('Fetchingend information is invalid.')
      const scans = body.scans.map(metadata)
      this.device = { guidance:body.guidance===true || undefined, version:body.version, address:req.socket.remoteAddress!, busy:body.busy === true,
        framePhotos:body.framePhotos===true || undefined,lidar:body.lidar === true, scans }
      this.lastSeen = Date.now()
      this.lastEndpoint = endpoint
      // The passive preview never reserves a capture or opens a worker.
      // An explicit tap must refer to this preview and a unique subset of its frames.
      let suggestion:PatchPlan|undefined
      if (body.patchSuggestions===true && body.guidance===true && body.patchStations===true &&
          body.preciseGaps===true && body.patchFraming===true && this.suggestion &&
          !this.device.busy && !this.transfer && !this.live.summary) {
        const device=this.device
        const preview=await this.suggestion(scans)
        if (this.endpoint!==endpoint || this.config.digest!==digest || this.device!==device)
          throw new UserError('Connection updated. Please re-sync.',409)
        if (preview && !this.transfer && !this.live.summary && preview.draft.expires>Date.now()) {
          const {draft,file}=preview
          const order=body.startPatch as {id?:unknown;frames?:unknown}|undefined
          const selected=order?.frames
          if (body.previewID===draft.id && order?.id===draft.id && Array.isArray(selected) && selected.length>0 &&
              selected.length<=draft.tasks.length && new Set(selected).size===selected.length &&
              selected.every(n=>draft.tasks.some(t=>t.frame===n))) {
            const tasks=draft.tasks.filter(t=>selected.includes(t.frame))
            this.live.offer({...draft,expires:Date.now()+30*60000,tasks},file)
            preview.consume()
          } else {
            suggestion=draft
            if (body.previewID===draft.id) {
              device.suggested=draft.tasks.length
              device.suggestedScene=draft.scene
              if (draft.anchor && body.poseGuide===true && body.anchorFrame===draft.anchor.frame)
                device.anchorFrame=draft.anchor.frame
            }
          }
        }
      }
      const project=this.project?.()
      if (project && body.projectSeen===project.id) this.device.projectSeen=project.id
      // The user may switch rooms while a phone is offline. Reject a
      // delayed free-scan request before asking for a single photo.
      const walk=body.walk as { project?:unknown;scan?:unknown }|undefined
      const moved=walk?.project!==undefined && walk.project!==project?.id
      const plan=this.live.sync(moved ? {...body,walk:undefined,finished:undefined} : body,scans,this.device.busy)
      const capture = !this.device.busy && this.transfer?.state === 'requested' ? this.transfer : undefined
      return reply(res,{ ok:true, plan, previewID:suggestion?.id,
        project, canWalk:!!this.live.onComplete,
        walkState:this.live.walkStatus(body.watchScan) ?? (moved && walk?.scan===body.watchScan ? {stage:'projectChanged',percent:0} : undefined),
        suggestion:suggestion && body.previewID!==suggestion.id ? phonePlan(suggestion,true,body.poseGuide===true) : undefined,
        photo:this.photo.sync(this.device),
        request:capture && { id:capture.id, scan:capture.scan }, received:this.lastReceived })
    }
    if (path === '/v1/send') {
      if (typeof body.scan !== 'string') throw new UserError('Scanning log invalid.')
      const order = this.request(body.scan)
      return reply(res,{ ok:true, request:{ id:order.id, scan:order.scan } })
    }
    if (this.transfer?.id === body.id && this.transfer?.state === 'requested') {
      this.failTransfer('The cell phone can’t pack this scan. Check the space and the records.')
    }
    return reply(res,{ ok:true })
  }

  private expire(ms:number) {
    clearTimeout(this.timeout)
    if (this.transfer) this.transfer.expires = Date.now() + ms
    this.timeout = setTimeout(() => {
      if (this.transfer && ['requested','receiving'].includes(this.transfer.state)) {
        this.failTransfer('Transfer timed out, please“World Capture”Stay behind the foreground and try again.')
      } else void this.discard()
    },ms)
    this.timeout.unref()
  }

  request(scan:string) {
    const phone = this.online
    if (!phone || phone.busy) throw new UserError('Keep“World Capture”At the foreground, we’ll have the current scan done and then we’re going to have to send it.',409)
    const chosen = phone.scans.find(s => s.id === scan)
    if (!chosen || chosen.count < 10) throw new UserError('Please choose from your cell phone at least 10 Frame Records.',404)
    if (this.transfer && this.transfer.state !== 'failed') throw new UserError('Please process the selected records first.',409)
    const request: Transfer = { id:randomUUID(), scan, name:chosen.name, bytes:0, state:'requested', expires:0 }
    this.photo.cancel()
    this.transfer = request
    this.expire(90_000)
    return request
  }

  private failTransfer(reason:string) {
    if (!this.transfer) return
    this.transfer.state = 'failed'
    this.transfer.error = reason
    this.incoming?.destroy()
    this.incoming = undefined
    this.expire(90_000)
    this.notify?.()
  }

  private async archive(req:IncomingMessage,res:ServerResponse) {
    const order = this.transfer
    if (!order || order.state !== 'requested' || req.headers['x-world-order'] !== order.id ||
        req.headers['x-world-scan'] !== order.scan) throw new UserError('No corresponding transmission request.',409)
    order.state = 'receiving'
    this.incoming = req
    this.expire(15*60_000)
    let file:Upload | undefined
    try {
      file = await receive(req,'zip',(bytes,total) => { order.bytes = bytes; order.total = total })
      const reader = await open(file.path,'r')
      const magic = Buffer.alloc(4)
      try { await reader.read(magic,0,4,0) } finally { await reader.close() }
      if (magic.readUInt32BE(0) !== 0x504b0304) throw new UserError('Not received in full ZIP File.')
      if (this.transfer !== order || order.state !== 'receiving') throw new UserError('Stopped this receipt.',409)
      this.upload = file
      file = undefined
      this.incoming = undefined
      this.lastReceived = order.id
      order.state = 'ready'
      this.expire(20*60_000)
      reply(res,{ ok:true, received:order.id })
      this.notify?.()
    } catch (error) {
      await file?.remove().catch(() => {})
      if (this.transfer === order && order.state === 'receiving') {
        this.incoming = undefined
        this.failTransfer('The reception’s down. Check it out Wi-Fi Retry.')
      }
      throw error
    }
  }

  async take(scan:string, progress:(message:string)=>void):Promise<Upload> {
    if (this.notify) throw new UserError('Receiving records.',409)
    if (this.transfer?.state === 'ready' && this.transfer.scan !== scan) throw new UserError('Please process the received scan first.',409)
    const order = this.transfer?.state === 'ready' ? this.transfer : this.request(scan)
    if (order.state === 'requested') {
      const report = () => progress(order.total ? 'Wi-Fi Import · ' + Math.floor(order.bytes*100/order.total) + '%' :
        'Waiting iPhone Pack up. Please hold“World Capture”in the foreground')
      report()
      const timer = setInterval(report,500)
      try { await new Promise<void>(resolve => { this.notify = resolve }) }
      finally { clearInterval(timer); this.notify = undefined }
    }
    if (order !== this.transfer || order.state !== 'ready' || !this.upload) {
      const reason = order.error || 'Canceled transfer.'
      if (order === this.transfer) await this.discard()
      throw new UserError(reason,409)
    }
    const file = this.upload
    this.upload = undefined
    await this.discard()
    return file
  }

  async discard() {
    clearTimeout(this.timeout)
    this.transfer = undefined
    this.incoming?.destroy()
    this.incoming = undefined
    const file = this.upload
    this.upload = undefined
    this.notify?.()
    await file?.remove()
  }

  close() {
    this.closed = true
    this.photo.cancel()
    this.live.reset()
    this.transport.stop()
    void this.discard().catch(() => {})
  }
}
