import type { CameraPose, Vec3 } from './scene'

export interface ReviewView extends CameraPose {
  frame: number
  tiles?: string
  coverage: number
  gapFraction?: number
  target: [number, number]
  aim: 'up' | 'level' | 'down'
  cue?: 'near' | 'glare' | 'layers' | 'overlap'
  beforeHits?: number
}

export type Sector = [hits: number, rays: number, views: number]
export interface CoverageScore {
  viewCoverage: number
  weakViews: number
}
export interface RepeatScore {
  count: number
  before: CoverageScore
  after: CoverageScore
  extra: CoverageScore
  targets: { frame: number; before: number; after: number; gapRays?: number; recoveredRays?: number }[]
}
export interface ExtensionInfo {
  revisit?: { angle: number; shift: number; floorOffset?: number }
  joint?: boolean
  checked?: boolean
  removedTriangles?: number
  triangles?: number
  base: string
  extra: string
  matches: number
  inliers: number
  residual: number
  scale: number
  addedTriangles: number
  addedObjects: number
  extraFrames: number
}
export interface TextureInfo {
  atlas?: 6144
  minEdge?: number
  fullEdgePhotos?: number
  edge: number
  photos: number
  charts: number
  photographed: number
  triangles: number
}
export interface BalanceInfo {
  vertices: number
  corrected: number
  observations: number
  offsets: number[]
  rim?: {vertices:number; covered:number; samples:number}
}
export interface RefinementInfo {
  addedTriangles: number
  wallVertices: number
  wallEdges: number
  bendBefore: number
  bendAfter: number
  missingBefore: number
  missingAfter: number
}
export interface RepairInfo {
  addedTriangles: number
  improvedViews: number
  missingBefore: number
  missingAfter: number
  best: { frame:number; beforeHits:number; afterHits:number }[]
  targets: { frame:number; gapRays:number; recoveredRays:number }[]
}
export interface Alternate {
  id: string
  name: string
  betterViews: number
}
export interface Quality {
  input: 'arkit' | 'video' | 'sample'
  referenceScan?: string
  method: 'lidar' | 'motion'
  extracted: number
  registered: number
  sensorFrames: number
  fitted?: number
  used: number
  medianValidFraction: number
  medianAnchors?: number
  cameraHeight?: number
  alignment?: 'plane' | 'estimate'
  floor: 'surface' | 'estimate' | 'arkit'
  objects: number
  features: number
  voxel: number
  start: Vec3
  origin: Vec3
  walk?: {selected:number; rejected:number; duplicates:number}
  extension?: ExtensionInfo
  surface?: {
    viewCoverage: number
    weakViews: number
    planes: number
    previewTriangles: number
    overview?: Vec3
    review?: ReviewView[]
    localReview?: ReviewView[]
    sectors?: Sector[]
    comparison?: RepeatScore
    texture?: TextureInfo
    balance?: BalanceInfo
    refinement?: RefinementInfo
    repair?: RepairInfo
    edge?: RepairInfo
  }
}
export const reviewTargets = (surface?:Quality['surface']) => surface?.localReview ?? surface?.review ?? []
export type TaskState = 'loading' | 'running' | 'cancelling' | 'cancelled' | 'done' | 'failed'
export interface SceneRecord {
  id: string
  name: string
  created: number
  bytes: number
  fusionBytes?: number
  patchBase?: string
  quality: Quality
  copy?: { source: string; revision: string; scale: number }
}
export interface ScanJob {
  id: string
  patch?: 'scan' | 'merge'
  patchBase?: string
  name: string
  state: TaskState
  percent: number
  text: string
  started: number
  quality?: Quality
}
export interface DeviceInfo {
  connected: boolean
  installed: boolean
  model?: string
  version?: string
  guide?: boolean
  wifi?: { state:string; found:boolean; recording:boolean; updated:number } | null
  lidar?: boolean
  tracking?: boolean
  message: string
  scans: Array<{
    id: string
    name: string
    created: string
    method: string
    count: number
    distance: number
    hasFloor: boolean
    directions?: number
    multiViewDirections?: number
    lowerSides?: number
    upperSides?: number
  }>
}
export interface PhoneLink {
  purpose: 'photo' | 'scan'
  state: 'waiting' | 'receiving' | 'ready'
  qr?: string
  url?: string
  expires: number
  bytes: number
  total?: number
  fileType?: string
  cameraHeight?: number
}
export type ScanRecord = DeviceInfo['scans'][number]

// Check metadata only. No image data or phone ID is added to the scene.
export async function matchOriginals(survey:unknown, registered:number, scans:ScanRecord[]) {
  const sources = (survey as {sources?:{key:string;count:number}[]}|null)?.sources
  if (!Array.isArray(sources) || !sources.length || sources.length>12 ||
      !sources.every(s=>s && typeof s.key==='string' && /^[a-f0-9]{64}$/.test(s.key) &&
        Number.isInteger(s.count) && s.count>=10 && s.count<=360) ||
      new Set(sources.map(s=>s.key)).size!==sources.length ||
      sources.reduce((n,s)=>n+s.count,0)!==registered) return null
  const records=await Promise.all(scans.filter(s=>scanId.test(s.id)).map(async s=>{
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s.id.toLowerCase()))
    const key=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')
    return {key, id:s.id, count:s.count}
  }))
  return sources.map(s=>records.find(r=>r.key===s.key && r.count===s.count)?.id)
}
export interface WiFiStatus {
  state: 'off' | 'offline' | 'starting' | 'waiting' | 'connected' | 'error'
  address?: string
  port?: number
  service?: string
  advertised?: boolean
  trusted: boolean
  pairing?: { id: string; code: string; expires: number }
  plan?: { id:string; scene:string; count:number; expires:number; accepted?:boolean; precise?:number; framed?:number; order?:PatchStop[] }
  live?:LiveInfo
  device?: { projectSeen?:string; guidance?:boolean; suggested?:number; suggestedScene?:string; anchorFrame?:number; framePhotos?:boolean; address: string; version: string; lidar: boolean; busy: boolean; scans: ScanRecord[] }
  transfer?: {
    id: string; scan: string; name: string; state: 'requested' | 'receiving' | 'ready' | 'failed'
    bytes: number; total?: number; expires: number; error?: string
  }
}
export interface RoomProject { id: string; name: string; count: number; head?: string; updated?: number }
export interface WorkshopStatus {
  activeProject?: string
  projects?: RoomProject[]
  ready: boolean
  imageCapture: boolean
  job: ScanJob | null
  scenes: SceneRecord[]
  phone: PhoneLink | null
  wifi?: WiFiStatus
}
export const activeJob = (job?: ScanJob | null) => !!job && ['loading', 'running', 'cancelling'].includes(job.state)
export const scanId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
export const movieExt = /^(mov|mp4|m4v|zip)$/
export const maxUpload = 1024 ** 3

export function methodLabel(quality: Quality) {
  if (quality.extension?.joint) return 'Joint reconstruction'
  if (quality.extension) return 'Merge scans'
  if (quality.input === 'sample') return 'Color image Practice'
  if (quality.input === 'video') return 'Video · Estimated scale'
  return quality.method === 'lidar' ? 'iPhone · LiDAR' : 'iPhone · Multi-view'
}

function validGap(t:RepeatScore['targets'][number]) {
  const {gapRays:gap,recoveredRays:recovered}=t
  if (gap===undefined || recovered===undefined) return gap===undefined && recovered===undefined
  const hits=Math.round(t.after*9216)
  return Number.isInteger(gap) && gap>0 && gap<=9216-Math.round(t.before*9216) &&
    Number.isInteger(recovered) && recovered>=0 && recovered<=Math.min(gap,hits) &&
    gap-recovered<=9216-hits
}

export function checkQuality(v: unknown): v is Quality {
  if (!v || typeof v !== 'object') return false
  const q = v as Quality
  const walk=q.walk
  if (walk!==undefined && (!walk || q.input!=='arkit' ||
    ![walk.selected,walk.rejected,walk.duplicates].every(n=>Number.isSafeInteger(n) && n>=0) ||
    walk.selected+walk.rejected+walk.duplicates!==q.registered || walk.selected<q.used)) return false
  const valid = (p: Vec3) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)
  const unit = (p: Vec3) => valid(p) && Math.abs(Math.hypot(...p) - 1) < .01
  const ratio = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1
  const s = q.surface
  if (s !== undefined && (!s || !ratio(s.viewCoverage) ||
    ![s.weakViews, s.planes, s.previewTriangles].every(n => Number.isSafeInteger(n) && n >= 0) ||
    (s.overview!==undefined && (!unit(s.overview) || s.overview[1]<.35 || s.overview[1]>.95)) ||
    s.weakViews > q.registered)) return false
  const cells = s?.sectors
  const balance = s?.balance
  if (balance !== undefined && (!balance || !cells || q.input!=='arkit' || q.registered>1080 ||
    ![balance.vertices,balance.corrected,balance.observations].every(n=>Number.isSafeInteger(n) && n>0) ||
    balance.vertices>1_000_000 || balance.corrected>balance.vertices ||
    balance.observations<balance.corrected*5 || balance.observations>balance.vertices*q.registered ||
    !Array.isArray(balance.offsets) || balance.offsets.length!==q.registered ||
    !balance.offsets.every(n=>Number.isFinite(n) && Math.abs(n)<=.98))) return false
  const rim=balance?.rim
  if (rim!==undefined && (!rim || ![rim.vertices,rim.covered,rim.samples].every(n=>Number.isSafeInteger(n) && n>0) ||
    rim.vertices>65535 || rim.covered>rim.vertices || rim.samples>400_000 ||
    rim.samples<rim.covered*3 || rim.samples>rim.covered*q.registered)) return false
  const t = s?.texture
  if (t !== undefined && (!t || q.input!=='arkit' || !cells ||
    ![t.edge,t.photos,t.charts,t.photographed,t.triangles].every(n=>Number.isSafeInteger(n) && n>0) ||
    (t.atlas!==undefined && t.atlas!==6144) || t.edge<560 || t.edge>1536 || t.photos>Math.min(64,q.registered) || t.charts<t.photos ||
    ((t.minEdge!==undefined || t.fullEdgePhotos!==undefined) &&
      (!Number.isSafeInteger(t.minEdge) || t.minEdge!<560 || t.minEdge!>=t.edge ||
       !Number.isSafeInteger(t.fullEdgePhotos) || t.fullEdgePhotos!<1 || t.fullEdgePhotos!>=t.photos)) ||
    t.charts>20000 || t.photographed>t.triangles || t.triangles>850000)) return false
  if (cells !== undefined && (!Array.isArray(cells) || cells.length !== 36 ||
    !cells.every(c => Array.isArray(c) && c.length === 3 && c.every(n => Number.isSafeInteger(n) && n >= 0)
      && c[0] <= c[1] && c[2] <= q.registered && c[2]*32 <= c[1]) ||
    cells.reduce((a, c) => a+c[1],0) !== q.registered*9216 ||
    Math.abs(cells.reduce((a,c)=>a+c[0],0)/(q.registered*9216)-s!.viewCoverage) > .000051)) return false
  const c = s?.comparison
  let missing = cells?.reduce((sum,[hits,rays])=>sum+rays-hits,0)
  // Validate backwards from the current survey through every saved repair.
  for (const repair of [s?.edge,s?.repair]) {
    if (repair === undefined) continue
    if (!repair || !cells || q.input!=='arkit' || q.registered>1080 ||
      ![repair.addedTriangles,repair.improvedViews,repair.missingBefore,repair.missingAfter]
        .every(n=>Number.isSafeInteger(n) && n>=0) || !repair.addedTriangles ||
      (t && repair.addedTriangles>=t.triangles) || repair.missingBefore>q.registered*9216 ||
      repair.missingAfter!==missing || repair.improvedViews<1 || repair.improvedViews>q.registered ||
      !Array.isArray(repair.best) || repair.best.length!==Math.min(3,repair.improvedViews) ||
      !repair.best.every(b=>b && Number.isInteger(b.frame) && b.frame>=1 && b.frame<=q.registered &&
        Number.isInteger(b.beforeHits) && Number.isInteger(b.afterHits) &&
        b.beforeHits>=0 && b.afterHits<=9216 && b.beforeHits<b.afterHits) ||
      new Set(repair.best.map(b=>b.frame)).size!==repair.best.length ||
      !Array.isArray(repair.targets) || repair.targets.length>4 ||
      !repair.targets.every(b=>b && Number.isInteger(b.frame) && b.frame>=1 && b.frame<=q.registered &&
        Number.isInteger(b.gapRays) && b.gapRays>0 && b.gapRays<=9216 && Number.isInteger(b.recoveredRays) &&
        b.recoveredRays>=0 && b.recoveredRays<=b.gapRays) ||
      new Set(repair.targets.map(b=>b.frame)).size!==repair.targets.length ||
      repair.targets.reduce((n,b)=>n+b.recoveredRays,0)>repair.missingBefore-repair.missingAfter) return false
    const gains=repair.best.map(b=>b.afterHits-b.beforeHits)
    const left=repair.improvedViews-gains.length
    const rest=repair.missingBefore-repair.missingAfter-gains.reduce((sum,n)=>sum+n,0)
    if (gains.some((n,i)=>i>0 && n>gains[i-1]) || rest<left || rest>left*gains[gains.length-1]) return false
    missing = repair.missingBefore
  }
  const refinement = s?.refinement
  if (refinement !== undefined && (!refinement || !cells || q.input!=='arkit' ||
    ![refinement.addedTriangles,refinement.wallVertices,refinement.wallEdges,refinement.missingBefore,
      refinement.missingAfter].every(n=>Number.isSafeInteger(n) && n>=0) ||
    ![refinement.bendBefore,refinement.bendAfter].every(n=>Number.isFinite(n) && n>=0 && n<=180) ||
    refinement.missingBefore > q.registered*9216 || refinement.missingAfter > refinement.missingBefore ||
    refinement.missingAfter !== missing)) return false
  const score = (d:CoverageScore,n:number) => d && ratio(d.viewCoverage) && Number.isSafeInteger(d.weakViews) &&
    d.weakViews >= 0 && d.weakViews <= n
  if (c !== undefined && (!c || !Number.isSafeInteger(c.count) || c.count < 1 || c.count >= q.registered ||
    !score(c.before,c.count) || !score(c.after,c.count) || !score(c.extra,q.registered-c.count) ||
    c.after.weakViews+c.extra.weakViews !== s!.weakViews || !Array.isArray(c.targets) || c.targets.length > 4 ||
    !c.targets.every(t => t && Number.isSafeInteger(t.frame) && t.frame > 0 && t.frame <= c.count &&
      ratio(t.before) && ratio(t.after) && validGap(t)) ||
    new Set(c.targets.map(t=>t.frame)).size!==c.targets.length)) return false
  const local = s?.localReview
  if (local !== undefined && (s!.weakViews !== 0 || !Array.isArray(s!.review) || s!.review.length ||
    !Array.isArray(local) || !local.length || local.length > 3 ||
    !local.every(r=>r && r.tiles && r.coverage>=.8 && r.coverage<=.94 &&
        typeof r.gapFraction==='number' && r.gapFraction>=.06 && r.gapFraction+r.coverage<=1.00011))) return false
  const review = local ?? s?.review
  if (review !== undefined && (!Array.isArray(review) || (!local && review.length > Math.min(4, s!.weakViews)) ||
    !review.every(r => r && Number.isSafeInteger(r.frame) && r.frame > 0 && r.frame <= q.registered &&
      (r.cue===undefined || ['near','glare','layers','overlap'].includes(r.cue)) &&
      (r.beforeHits===undefined || (Number.isSafeInteger(r.beforeHits) && r.beforeHits>=0 && r.beforeHits<=9216)) &&
      ratio(r.coverage) && (r.tiles === undefined || (typeof r.tiles === 'string' && /^[A-Q]{576}$/.test(r.tiles)
        && Math.abs(Array.from(r.tiles).reduce((n,t) => n+t.charCodeAt(0)-65,0)/9216-r.coverage)<.000051)) && ['up', 'level', 'down'].includes(r.aim) &&
      Array.isArray(r.target) && r.target.length === 2 && r.target.every(ratio) &&
      valid(r.position) && r.position.every(x => Math.abs(x) <= 100) && unit(r.forward) && unit(r.up) &&
      Math.abs(r.up.reduce((sum, a, i) => sum + a * r.forward[i], 0)) < .01 &&
      Number.isFinite(r.aspect) && r.aspect >= .3 && r.aspect <= 3.1 &&
      Number.isFinite(r.verticalFov) && r.verticalFov > 0 && r.verticalFov < 180))) return false
  const ext = q.extension
  const revisit = ext?.revisit
  if (revisit !== undefined && (!revisit || !Number.isFinite(revisit.angle) || revisit.angle<0 || revisit.angle>2.5 ||
    !Number.isFinite(revisit.shift) || revisit.shift<0 || revisit.shift>.09 ||
    (revisit.floorOffset !== undefined && (q.floor!=='arkit' || q.input!=='arkit' ||
      !Number.isFinite(revisit.floorOffset) || Math.abs(revisit.floorOffset)>1)))) return false
  if (ext !== undefined && (!ext || typeof ext.base !== 'string' || typeof ext.extra !== 'string' ||
    ![ext.matches, ext.inliers, ext.addedObjects, ext.addedTriangles, ext.extraFrames].every(n => Number.isSafeInteger(n) && n >= 0) ||
    (ext.checked !== undefined && (ext.checked !== true || ext.joint || !c || !ext.addedTriangles ||
      !Number.isSafeInteger(ext.removedTriangles) || ext.removedTriangles!<0)) ||
    (ext.joint !== undefined && (ext.joint !== true || !Number.isSafeInteger(ext.triangles) || ext.triangles! <= 0)) ||
    !Number.isFinite(ext.scale) || !Number.isFinite(ext.residual))) return false
  return ['arkit', 'sample', 'video'].includes(q.input) && ['motion', 'lidar'].includes(q.method) &&
    ['estimate', 'surface', 'arkit'].includes(q.floor) &&
    [q.extracted, q.registered, q.sensorFrames, q.used, q.objects, q.features].every(n => Number.isSafeInteger(n) && n >= 0) &&
    q.extracted >= q.registered && q.registered >= q.used && q.used > 0 && q.sensorFrames <= q.registered &&
    Number.isFinite(q.voxel) && q.voxel > 0 && Number.isFinite(q.medianValidFraction) &&
    q.medianValidFraction >= 0 && q.medianValidFraction <= 1 && valid(q.start) && valid(q.origin) &&
    (q.cameraHeight === undefined || Number.isFinite(q.cameraHeight))
}

/** Rim offsets in scene axes, in metres relative to the old optical centre.
 * The original lens defines directions into the hole, not measured depths. */
export interface PatchFraming {
  rim: Vec3[]
  forward: Vec3
  up: Vec3
  lens: [number,number,number,number]
  near: number
  far: number
  // Omitted on older plans. An empty list means no suitable pair was found.
  stations?: {frame:number; offset:Vec3; aim?:Vec3; preview?:StationPreview}[]
}
export interface StationPreview {
  forward:Vec3
  up:Vec3
  mark:[number,number][]
  edges:[number,number][]
}
export interface PatchStop { frame:number; pair?:number[]; lateralCm?:number; previews?:StationPreview[] }
export interface PatchTask {
  frame:number
  source?:string
  shot:number
  aim:ReviewView['aim']
  cue?:ReviewView['cue']
  tiles?:string
  missingMask?:string
  framing?:PatchFraming
  coverage:number
  target:[number,number]
  position:Vec3
  direction:Vec3
}
export interface PatchPlan {
  anchor?: {frame:number;source:string;shot:number;pitch:number}
  reviewPoint?:boolean
  id:string
  scene:string
  title:string
  expires:number
  tasks:PatchTask[]
}
export interface LiveInfo {
  id:string
  index:number
  received:number
  samples:number
  updated:number
  aligned:boolean
  upper:number
  lower:number
  sectors:number[]
}
export interface LiveCloud extends LiveInfo {
  jpeg:string
  turns:number
  positions:Vec3[]
  track:Vec3[]
  heading:Vec3
  tips:string[]
}
