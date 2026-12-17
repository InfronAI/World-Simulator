import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { strFromU8, unzipSync } from 'fflate'
import { scanId, checkQuality, matchOriginals, reviewTargets, type PatchPlan, type ScanRecord, type LiveCloud, type LiveInfo } from '../src/capture.ts'
import type { Vec3 } from '../src/scene.ts'
import { inFrame, readViewpoints, targetRegion } from '../src/viewpoints.ts'
import type { ReviewView, PatchTask, PatchFraming, PatchStop } from '../src/capture.ts'
import { UserError } from './files.ts'

interface Packet {
  id:string
  index:number
  plan?:string
  pose:number[][]
  k:number[]
  points:Vec3[]
  jpeg:string
  upper:number
  lower:number
}
const small=(n:number,max:number)=>Number.isSafeInteger(n) && n>=0 && n<=max
const vector=(v:unknown, n=3, limit=100)=>Array.isArray(v) && v.length===n &&
  v.every(x=>Number.isFinite(x) && Math.abs(x)<=limit)

export function checkPacket(v:unknown):v is Packet {
  const p=v as Packet
  return !!p && typeof p.id==='string' && scanId.test(p.id) && small(p.index,360) && p.index>0 &&
    small(p.upper,4) && small(p.lower,4) && (!p.plan || scanId.test(p.plan)) &&
    Array.isArray(p.pose) && p.pose.length===4 && p.pose.every(row=>vector(row,4)) &&
    vector(p.k,4,5000) && p.k[0]>10 && p.k[1]>10 &&
    Array.isArray(p.points) && p.points.length<=240 && p.points.every(x=>vector(x)) &&
    typeof p.jpeg==='string' && p.jpeg.length>=12 && p.jpeg.length<=220000 &&
    p.jpeg.startsWith('/9j/') && /^[a-zA-Z0-9+/]+=*$/.test(p.jpeg)
}

async function addFraming(file:string,tasks:PatchTask[]):Promise<number|undefined> {
  const selected=tasks.filter(t=>t.missingMask)
  if(!selected.length) return
  // Run the geometry decoder separately so preview and pairing can continue.
  // Missing geometry or a timed-out worker leaves the original 2D guide usable.
  try {
    const {stdout}=await promisify(execFile)(process.execPath,
      [resolve('tools/patch_framing.mjs'),file,...selected.map(t=>String(t.frame))],
      {timeout:12000,maxBuffer:32768})
    const refs:Record<number,{nearCue:boolean;framing?:PatchFraming}> & {anchor?:number}=JSON.parse(stdout)
    for(const task of selected){
      const ref=refs[task.frame]
      if(ref?.nearCue && !task.cue) task.cue='near'
      if(ref?.framing) task.framing=ref.framing
    }
    return refs.anchor
  } catch {
    console.warn('Unable to read the edge of the clip, using the original position and the gap profile.')
  }
}

export function prioritize(tasks:PatchTask[]) {
  // Keep the report order within each group and preserve manual checks.
  const weight=(t:PatchTask)=>t.framing?.stations?.length===2?0:1
  return tasks.slice().sort((a,b)=>weight(a)-weight(b))
}

export function stops(plan:PatchPlan):PatchStop[] {
  return plan.tasks.map(({frame,framing,direction})=>{
    const stations=framing?.stations
    if(!stations) return {frame}
    if(stations.length!==2) return {frame,pair:[]}
    const [a,b]=stations.map(s=>s.offset)
    const [x,,z]=direction
    const lateralCm=Math.round(100*Math.abs((b[2]-a[2])*x-(b[0]-a[0])*z)/Math.hypot(x,z))
    const previews=stations.flatMap(s=>s.preview?[s.preview]:[])
    return {frame,pair:stations.map(s=>s.frame),lateralCm,...(previews.length===2?{previews}:{})}
  })
}

export async function planFor(file:string, scene:string, scans:ScanRecord[], frames?:number[],point?:Vec3, requireOriginals=false):Promise<PatchPlan> {
  const files = unzipSync(await readFile(file), {filter: item=>
    (item.name==='scene.json'||item.name==='survey.json') && item.originalSize<4*1024**2})
  if (!files['scene.json']) throw new UserError('Scene data are incomplete.')
  const {capture, name} = JSON.parse(strFromU8(files['scene.json']))
  if (!checkQuality(capture) || (!point && !reviewTargets(capture.surface).length)) throw new UserError('There’s no gap to catch.')
  const survey:{sources:{key:string;count:number}[];cameras:number[][];targetMasks?:Record<string,string>}=files['survey.json']?
    JSON.parse(strFromU8(files['survey.json'])):{sources:[],cameras:[]}
  if (requireOriginals) {
    const ids=await matchOriginals(survey,capture.registered,scans)
    if (!ids?.every(Boolean)) throw new UserError('The recent scene does not match the original scan on the phone.')
  }
  const sources=survey.sources
  let targets=reviewTargets(capture.surface).filter(r=>!frames || frames.includes(r.frame))
  if (point) {
    if(!frames?.length || frames.length>2 || !vector(point) || !capture.surface?.sectors)
      throw new UserError('Please select one to be checked and one to two.')
    const shots=readViewpoints(survey,capture.registered,1)
    targets=frames.map((frame):ReviewView=>{
      const shot=shots[frame-1]
      const mark=shot && inFrame(shot,point)
      if(!mark || mark.margin<.05) throw new UserError('To be nucleated over the selected position.')
      const [x,y,z]=shot.position
      const pitch=Math.atan2(point[1]-y,Math.hypot(point[0]-x,point[2]-z))
      return {...shot,aim:pitch>.35?'up':pitch<-.35?'down':'level',cue:'layers',target:[mark.x,mark.y]}
    })
  }
  if (!targets.length || (frames && (targets.length!==frames.length || new Set(frames).size!==frames.length))) {
    throw new UserError('Please select the camera position listed in the report.')
  }
  function reference(frame:number) {
    let shot = frame
    const origin = sources.find(s=>{
      if (shot<=s.count) return true
      shot-=s.count
      return false
    })
    const source = scans.find(s=>createHash('sha256').update(s.id.toLowerCase()).digest('hex')===origin?.key)?.id
    return {source,shot:origin ? shot : frame}
  }
  const tasks:PatchTask[] = targets.map(r=>{
    const [a,b,c] = r.forward, [d,e,f] = r.up
    const right = [b*f-c*e,c*d-a*f,a*e-b*d]
    const t = Math.tan(r.verticalFov*Math.PI/360)
    // Match the actual principal point and half-pixel convention in survey.py.
    const k=survey.cameras[r.frame-1]?.slice(9)
    const calibrated=vector(k,6,30000) && k[0]>0 && k[1]>0
    const dx=calibrated ? (r.target[0]*k[5]-.5-k[2])/k[0] : t*(r.target[0]*2-1)*r.aspect
    const dy=calibrated ? (r.target[1]*k[4]-.5-k[3])/k[1] : t*(r.target[1]*2-1)
    const ray = r.forward.map((x,i)=>x+dx*right[i]-dy*r.up[i])
    const direction = ray.map(x=>+(x/Math.hypot(...ray)).toFixed(6)) as Vec3
    const mask=point ? undefined : survey.targetMasks?.[r.frame]
    const missingMask=targetRegion(mask,r.tiles,r.target) ? mask : undefined
    return {frame:r.frame,...reference(r.frame),aim:r.aim,cue:r.cue,tiles:r.tiles,coverage:r.coverage,
      missingMask,target:r.target,position:r.position,direction}
  })
  const frame=await addFraming(file,tasks)
  let anchor:PatchPlan['anchor']
  if(frame) {
    const {source,shot}=reference(frame)
    const forwardY=survey.cameras[frame-1]?.[4]
    if(source && Math.abs(forwardY)<=.4) anchor={frame,source,shot,pitch:Math.round(Math.asin(forwardY)*180/Math.PI)}
  }
  return {id:randomUUID(),scene,anchor,...(point?{reviewPoint:true}:{}),title:String(name).slice(0,48),expires:Date.now()+30*60000,tasks:prioritize(tasks)}
}

// Phone previews and active tasks share a schema. The simulated Mac
// viewport is never needed in the mobile payload.
export function phonePlan(plan:PatchPlan,stations=true,poseGuide=false):PatchPlan {
  return {...plan,anchor:poseGuide?plan.anchor:undefined,tasks:plan.tasks.map(task=>{
    if(!task.framing?.stations) return task
    const {stations:pair,...framing}=task.framing
    return {...task,framing:stations ? {...framing,stations:pair.map(({frame,offset,preview})=>({frame,offset,...(poseGuide && preview ? {aim:preview.forward}:{})}))} : framing}
  })}
}

class Relocalizer {
  private process?:ChildProcessWithoutNullStreams
  private resolve?: (value:number[]|null)=>void
  private readonly file:string
  constructor(file:string) { this.file=file }
  private start(){
    const p=spawn(resolve('.venv/bin/python'), ['-u','tools/live_pose.py',this.file], {
      env:{...process.env, OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'2'}
    })
    this.process=p
    const closed=()=>{
      if (this.process!==p) return
      this.process=undefined
      this.resolve?.(null)
    }
    p.on('error',closed)
    p.once('close',closed)
    p.stdin.on('error',()=>{p.kill();closed()})
    p.stderr.resume()
    createInterface({input:p.stdout}).on('line',line=>{
      if (this.process!==p) return
      try {
        const value=JSON.parse(line)
        this.resolve?.(vector(value,4) ? value : null)
      } catch { this.resolve?.(null) }
    })
    return p
  }
  match(frame:Packet){
    if (this.resolve) return Promise.resolve(null)
    const p=this.process??this.start()
    return new Promise<number[]|null>(done=>{
      const timeout = setTimeout(()=>{ this.stop() },2300)
      this.resolve = v=>{clearTimeout(timeout);this.resolve=undefined;done(v)}
      p.stdin.write(JSON.stringify({id:frame.id,index:frame.index,pose:frame.pose,k:frame.k,jpeg:frame.jpeg})+'\n')
    })
  }
  stop(){
    this.process?.kill()
    this.process=undefined
    this.resolve?.(null)
  }
}

const angle=(v:Vec3)=>Math.floor(Math.atan2(v[0],-v[2])*6/Math.PI+12.5)%12

/** Only a paired, explicitly participating phone can supply a preview. All live
 * state, including the latest small JPEG, is volatile and has a short expiry. */
export class LiveHub {
  private plan?:PatchPlan
  private keepInputs=false
  private worker?:Relocalizer
  private acknowledged=false
  private preciseGaps=false
  private framing=false
  private stations=false
  private data?:LiveInfo
  private latest=''
  private turns=0
  private seen=new Map<string,Vec3>()
  private track:Vec3[]=[]
  private heading:Vec3=[0,0,-1]
  private alignment?: { stamp:number; value:number[] }
  private expiry?:NodeJS.Timeout
  private planExpiry?:NodeJS.Timeout
  private participation?:{run:string;ticket:string}
  private readonly submitted=new Set<string>()
  onComplete?:(plan:PatchPlan|undefined,scan:string,keepInputs:boolean,name?:string)=>boolean
  result?:(scan:string)=>{stage:string;percent:number;recovered?:number;missing?:number;used?:number}|undefined
  walkStatus(scan:unknown) {
    if(typeof scan==='string' && this.submitted.has(scan)) return this.result?.(scan)
  }
  get summary(){
    const p=this.plan
    return p && {id:p.id,scene:p.scene,count:p.tasks.length,expires:p.expires,accepted:this.acknowledged,
      precise:this.acknowledged && this.preciseGaps ? p.tasks.filter(t=>t.missingMask).length : undefined,
      framed:this.acknowledged && this.framing ? p.tasks.filter(t=>t.framing).length : undefined,
      order:this.acknowledged && this.stations && p.tasks.some(t=>t.framing?.stations) ? stops(p) : undefined}
  }
  get info(){
    if (this.data?.aligned && (!this.alignment || Date.now()-this.alignment.stamp>=15000)) this.data.aligned=false
    return this.data
  }
  get cloud():LiveCloud|undefined {
    const n=this.info
    if (!n) return
    return {...n,positions:[...this.seen.values()],heading:this.heading,track:this.track,turns:this.turns,jpeg:this.latest,tips:tips(n)}
  }
  offer(plan:PatchPlan,file:string,keepInputs=false) {
    this.cancel()
    this.plan=plan
    this.keepInputs=keepInputs
    this.worker=new Relocalizer(file)
    this.planExpiry=setTimeout(()=>this.cancel(),Math.max(1,plan.expires-Date.now()))
    this.planExpiry.unref()
  }
  cancel(){
    clearTimeout(this.planExpiry)
    this.plan=undefined
    this.keepInputs=false
    this.worker?.stop()
    this.worker=undefined
    this.participation=undefined
    this.acknowledged=false
    this.preciseGaps=false
    this.framing=false
    this.stations=false
    this.alignment=undefined
    if (this.data) this.data.aligned=false
  }
  sync(body:Record<string,unknown>,scans:ScanRecord[],busy:boolean):PatchPlan|undefined {
    if (body.guidance!==true) return
    // Free scans may omit previews. Only the explicit completion for the
    // newest saved recording may start a build. A stale patch stays a patch.
    const order=body.walk as {scan?:unknown;plan?:unknown}|undefined
    const scan=scans[0]
    if (!busy && order && scan && order.scan===scan.id && scan.count>=10 &&
        !this.submitted.has(scan.id) && scanId.test(scan.id)) {
      const patch=order.plan===undefined ? undefined : this.plan
      if ((order.plan===undefined || (patch && patch.id===order.plan && patch.id===body.accepted &&
           patch.expires>Date.now())) && this.onComplete?.(patch,scan.id,!!patch && this.keepInputs,scan.name)) {
        this.submitted.add(scan.id)
        if (patch) this.cancel()
      }
    }
    if (!this.plan) return
    this.acknowledged=body.accepted===this.plan.id
    this.preciseGaps=body.preciseGaps===true
    this.framing=this.preciseGaps && body.patchFraming===true
    this.stations=this.framing && body.patchStations===true
    const state=this.participation
    if (!busy && state && body.finished===state.run && body.accepted===state.ticket &&
      scans.some(s=>s.id===state.run && s.count>=10) && this.onComplete?.(this.plan,state.run,this.keepInputs)) {
      this.cancel()
    }
    // Older clients cap sync messages at 8 or 16 KB. Do not mutate the stored plan.
    if (this.plan && !this.preciseGaps)
      return {...this.plan,anchor:undefined,tasks:this.plan.tasks.map(({missingMask,framing,...task})=>task)}
    if (this.plan && !this.framing)
      return {...this.plan,anchor:undefined,tasks:this.plan.tasks.map(({framing,...task})=>task)}
    if (this.plan) return phonePlan(this.plan,this.stations,body.poseGuide===true)
  }
  clear(){
    clearTimeout(this.expiry)
    this.worker?.stop()
    this.data=undefined
    this.latest=''
    this.track=[]
    this.seen.clear()
    this.alignment=undefined
  }
  reset(){this.clear();this.cancel();this.submitted.clear()}
  async accept(packet:unknown) {
    if (!checkPacket(packet)) throw new UserError('Real-time frame incomplete.')
    const {id,index,pose,points,upper,lower}=packet
    if (packet.plan && this.plan?.id!==packet.plan) throw new UserError('Retrieval task expired.',409)
    if (this.data?.id!==id) {
      this.clear()
      this.data={id,index:0,received:0,samples:0,upper,lower,updated:Date.now(),aligned:false,sectors:Array(12).fill(0)}
    }
    const data=this.data
    if (index<=data.index) return {ok:true}
    if (packet.plan) this.participation={run:id,ticket:packet.plan}
    const position=pose.slice(0,3).map(r=>r[3]) as Vec3
    this.heading=pose.slice(0,3).map(r=>r[2]) as Vec3
    this.track.push(position)
    for (const p of points) {
      const distance=Math.hypot(...p.map((v,i)=>v-position[i]))
      if (distance<.15 || distance>5.5) continue
      const key=p.map(x=>Math.round(x/.045)).join()
      if (this.seen.size<18000) this.seen.set(key,p.map(x=>+x.toFixed(3)) as Vec3)
    }
    data.sectors[angle(this.heading)]++
    const [x,y]=pose[1], down=[-y,-x,y,x]
    this.turns=down.indexOf(Math.max(...down))
    this.latest=packet.jpeg
    Object.assign(data,{index,upper,lower,updated:Date.now(),samples:this.seen.size,received:data.received+1})
    clearTimeout(this.expiry)
    this.expiry=setTimeout(()=>this.clear(),30000)
    this.expiry.unref()
    const worker=this.worker
    const estimate=packet.plan && worker ? await worker.match(packet):null
    if (data!==this.data || worker!==this.worker || data.index!==index) return {ok:true}
    if (estimate) this.alignment={stamp:Date.now(),value:estimate}
    data.aligned=!!this.alignment && Date.now()-this.alignment.stamp<15000 && !!packet.plan
    return {ok:true, alignment:estimate??undefined, samples:data.samples, hint:tips(data)[0]}
  }
}

function tips(n:LiveInfo){
  const result=[]
  if (n.samples<50) result.push('Aim for texture-rich corneres or furniture')
  if (n.lower<3) result.push('Take the furniture and foot, change the position and shoot the floor')
  if (n.upper<3) result.push('Take the door box or the top of the cabinet and take the top')
  if (n.sectors.filter(Boolean).length<10) result.push('Fill the blank area on the direction ring')
  return result
}
