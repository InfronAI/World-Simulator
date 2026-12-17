import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { strFromU8, unzipSync } from 'fflate'
import { matchOriginals, type ScanRecord, type WiFiStatus } from '../src/capture.ts'
import { readViewpoints, type Viewpoint } from '../src/viewpoints.ts'
import { UserError } from './files.ts'

type Phone=NonNullable<WiFiStatus['device']>
type Original={scan:string; shot:number; count:number; view:Viewpoint}
type Photo={bytes:Buffer; turns:number}
type Order=Omit<Original,'view'> & {id:string}

export async function originalFrame(file:string,registered:number,frame:number,scans:ScanRecord[]):Promise<Original> {
  if (!Number.isSafeInteger(frame) || frame<1 || frame>registered)
    throw new UserError('Location number invalid.')
  const files=unzipSync(await readFile(file),{filter:f=>f.name==='survey.json' && f.originalSize<=4*1024**2})
  if(!files['survey.json']) throw new UserError('No original space records available.')
  const survey=JSON.parse(strFromU8(files['survey.json']))
  const view=readViewpoints(survey,registered,1)[frame-1]
  const ids=await matchOriginals(survey,registered,scans)
  if(!view || !ids) throw new UserError('The scans did not match the plane records.')
  const scan=ids[view.run-1]
  if(!scan) throw new UserError('I can’t find a number on my phone '+view.run+' Original record of sub-scan.',404)
  let shot=frame
  for(let i=0;i<view.run-1;i++) shot-=survey.sources[i].count
  return {scan,shot,count:survey.sources[view.run-1].count,view}
}

function validated(body:Record<string,unknown>,view:Viewpoint):Photo|undefined {
  const {width:w,height:h,turns,k,jpeg}=body
  if(typeof w!=='number' || typeof h!=='number' || typeof turns!=='number' ||
    ![0,1,2,3].includes(turns) || ![w,h].every(n=>Number.isInteger(n) && n>=120 && n<=3000) ||
    !Array.isArray(k) || k.length!==4 || !k.every(Number.isFinite) ||
    typeof jpeg!=='string' || jpeg.length>2*1024**2 || jpeg.length<24 || !jpeg.startsWith('/9j/')) return
  // Match upright_camera and scaled_camera, including pixel centre offsets.
  let lens=[k[0]/w,k[1]/h,(k[2]+.5)/w,(k[3]+.5)/h]
  for(let i=0;i<turns;i++) lens=[lens[1],lens[0],1-lens[3],lens[2]]
  if(Math.abs(view.aspect-(turns%2?h/w:w/h))>.004 ||
     lens.some((n,i)=>Math.abs(n-view.intrinsics[i])>.00001)) return
  const bytes=Buffer.from(jpeg,'base64')
  if(bytes.length<16 || bytes.readUInt16BE(0)!==0xffd8 || bytes.readUInt16BE(bytes.length-2)!==0xffd9) return
  return {bytes,turns}
}

// One pending interactive read, independent of full ZIPs and live previews.
// Resolve directly to the waiting localhost response. No image cache on disk.
export class FramePhoto {
  private active?:{order:Order; view:Viewpoint; settle:(image?:Photo,error?:string)=>void}

  request(source:Original,phone:Phone|undefined,signal:AbortSignal) {
    if(!phone?.framePhotos || phone.busy || signal.aborted) throw new UserError('Use iPhone Front desk open“World Capture”0.2.13, Try after the current shoot is finished.',409)
    if(!phone.scans.some(s=>s.id===source.scan && s.count===source.count)) throw new UserError('The original records on the phone have changed.',409)
    if(this.active) throw new UserError('Loading another photo. Try again later.',409)
    const {view,...info}=source
    const order={...info,id:randomUUID()}
    return new Promise<Photo>((resolve,reject)=>{
      const abort=()=>settle(undefined,'Canceled photo request.')
      const timeout=setTimeout(()=>settle(undefined,'Request timed out. Keep the app open on the same Wi-Fi.'),15000)
      timeout.unref()
      const settle=(image?:Photo,error?:string)=>{
        if(this.active?.order!==order) return
        this.active=undefined
        signal.removeEventListener('abort',abort)
        clearTimeout(timeout)
        if(image) resolve(image)
        else reject(new UserError(error || 'Photo unavailable or lens parameters do not match the pose.',409))
      }
      this.active={order,view,settle}
      signal.addEventListener('abort',abort,{once:true})
    })
  }
  cancel() { this.active?.settle(undefined,'Connection or transfer status changed. Try again later.') }
  sync(phone:Phone) {
    const order=this.active?.order
    if(order && (!phone.framePhotos || phone.busy ||
        !phone.scans.some(s=>s.id===order.scan && s.count===order.count))) this.cancel()
    return this.active?.order
  }
  accept(body:Record<string,unknown>) {
    const job=this.active
    if(!job || job.order.id!==body.id || job.order.scan!==body.scan ||
       job.order.shot!==body.shot || job.order.count!==body.count) return false
    const image=validated(body,job.view)
    job.settle(image)
    return !!image
  }
}
