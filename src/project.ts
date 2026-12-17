import { distance, planLengths, type Distance, type Landmark, type Room, type SceneData, type Vec3 } from './scene.ts'
import type { ReviewView } from './capture.ts'
import { validPiece, restorePiece, pieceOwners } from './pieces.ts'
import { transformLayout, zoneName } from './layout.ts'

export type Revision = {
  label: string
  time: number
  objects: Landmark[]
  records: Distance[]
  scale: number
}
export interface Timeline {
  version: 1
  cursor: number
  revisions: Revision[]
}
const LIMIT = 24
const point = (p: unknown): p is Vec3 => Array.isArray(p) && p.length === 3 && p.every(v => Number.isFinite(v) && Math.abs(v) < 200)
const validMeters = (m: number) => Number.isFinite(m) && m >= .001 && m <= 100
function validDistance(record: Distance) {
  if (!record || !point(record.start) || !point(record.end)) return false
  if (record.estimate!==undefined && (typeof record.estimate!=='string' || !Object.hasOwn(planLengths,record.estimate))) return false
  const r = record.reference
  return r === undefined || (r != null && (r.role === 'scale' || r.role === 'check') && validMeters(r.meters))
}
export const multiply = (p: Vec3, factor: number): Vec3 => [p[0]*factor,p[1]*factor,p[2]*factor]

export function validScale(room: SceneData, value: number) {
  return Number.isFinite(value) && value >= .25 && value <= 4 && Math.max(...room.size) * value < 100
}

const keyPrefix = 'world-simulator:edits:1:'

export function removeLibraryDraft(id: string) {
  try { localStorage.removeItem(keyPrefix + id) } catch { /* Browser storage disabled. */ }
}

export function projectKey(room: Room) {
  // Stable across blob URL changes, isolated from other imports and renamed library scenes.
  const signature = room.libraryId || JSON.stringify([room.projectId, room.name, room.source, room.size,
    room.frameCount, room.features.counts, room.objects.map(obj => [obj.id, obj.center])])
  let code = 2166136261
  for (let i = 0; i < signature.length; i++) code = Math.imul(code ^ signature.charCodeAt(i), 16777619)
  return keyPrefix + (room.libraryId || (code >>> 0).toString(36))
}

export function originalProject(room: SceneData): Timeline {
  return { version: 1, cursor: 0, revisions: [{ label: 'Original scene', time: 0, scale: 1, records: [],
    objects: room.objects.map(o => ({ ...o, frame: '' })) }] }
}

function validEdit(item: Landmark) {
  return typeof item?.id === 'string' && item.id.length > 0 && typeof item.name === 'string' &&
    item.name.length <= 120 && typeof item.terms === 'string' && item.terms.length <= 512 &&
    typeof item.pinned === 'boolean' && (item.inferred === undefined || typeof item.inferred === 'boolean') &&
    point(item.center) && point(item.size) && item.size.every(x => x > 0 && x < 100) && Number.isFinite(item.yaw) &&
    (item.views === undefined || Number.isSafeInteger(item.views)) &&
    (item.piece===undefined || item.kind!=='obstacle' && !item.inferred && validPiece(item.piece)) &&
    (item.kind === undefined || item.kind === 'manual' || item.kind === 'obstacle')
}

export function readProject(room: SceneData, value: unknown): Timeline | null {
  const data = value as Timeline
  if (!data || data.version !== 1 || !Array.isArray(data.revisions) ||
    data.revisions.length < 1 || data.revisions.length > LIMIT || !Number.isSafeInteger(data.cursor) ||
    data.cursor < 0 || data.cursor >= data.revisions.length) return null
  for (const entry of data.revisions) {
    if (!entry || !Number.isFinite(entry.time) || typeof entry.label !== 'string' || entry.label.length > 180 ||
      !validScale(room, entry.scale) || !Array.isArray(entry.objects) || !Array.isArray(entry.records) ||
      entry.objects.length > 500 || entry.records.length > 500 ||
      !entry.objects.every(validEdit) || new Set(entry.objects.map(o => o.id)).size !== entry.objects.length ||
      !entry.records.every(validDistance)) return null
    const moved=entry.objects.filter(o=>o.piece)
    if (moved.length>1) {
      try { pieceOwners(moved,moved[0].piece!.vertices) } catch { return null }
    }
  }
  return { version: 1, cursor: data.cursor,
    revisions: [originalProject(room).revisions[0], ...data.revisions.slice(1).map(entry => ({
      ...entry, objects: entry.objects.map(o => ({ ...o, frame: '' })),
    }))] }
}

export function revise(previous: Timeline, label: string, changes: Partial<Pick<Revision, 'objects'|'records'|'scale'>>): Timeline {
  const revisions = previous.revisions.slice(0, previous.cursor + 1)
  revisions.push({ ...revisions.at(-1)!, ...changes, label, time: Date.now() })
  if (revisions.length > LIMIT) revisions.splice(1, revisions.length - LIMIT)
  return { version: 1, cursor: revisions.length - 1, revisions }
}

export function changeScale(project: Timeline, room: SceneData, factor: number, label = 'Calibration Scale'): Timeline {
  const current = project.revisions[project.cursor]
  const scale = factor * current.scale
  if (!validScale(room, scale)) throw new Error('Percentage beyond range after calibration. Please confirm the location and unit of the selected point, with a cumulative multiplier to 0.25 to 4 Between.')
  const records = current.records.map(({ start, end, estimate }) => ({
    start: multiply(start,factor), end: multiply(end,factor), ...(estimate ? {estimate} : {})
  }))
  const objects = current.objects.map(o => ({ ...o, center: multiply(o.center,factor), size: multiply(o.size,factor),
    ...(o.piece?{piece:{...o.piece,origin:multiply(o.piece.origin,factor),
      annotation:o.piece.annotation?{center:multiply(o.piece.annotation.center,factor),size:multiply(o.piece.annotation.size,factor)}:undefined}}:{}) }))
  return revise(project, label, { scale, records, objects })
}

export type CheckLength = { index:number; meters:number }

// A holdout measurement never participates in the scale estimate.
export function deviation(record: Distance, meters: number, factor = 1) {
  const estimated = distance(record.start,record.end) * factor
  const delta = estimated - meters
  return { estimated, delta, percent: 100 * delta / meters }
}

export function calibrate(project: Timeline, room: SceneData, index: number, meters: number, check?: CheckLength) {
  const previous = project.revisions[project.cursor].records
  const selected = previous[index]
  if (!selected || !validMeters(meters)) throw new Error('Please fill in the measurements in rice.')
  const before = distance(selected.start, selected.end)
  if (before < .1) throw new Error('The reference line is too short. Please select at least on the model 10 cm A bit of distance.')
  if (check && (!previous[check.index] || check.index === index || !validMeters(check.meters))) {
    throw new Error('Please select another measurement record and fill in the review length.')
  }
  const next = changeScale(project, room, meters / before, 'Scale Calibration · ' + before.toFixed(2) + ' → ' + meters.toFixed(2) + ' m')
  const scaled = next.revisions[next.cursor].records
  scaled[index].reference = {role:'scale', meters}
  if (check) scaled[check.index].reference = {role:'check', meters:check.meters}
  return next
}

export function saveObject(project: Timeline, item: Landmark): Timeline {
  if (!validEdit(item) || !item.name.trim()) throw new Error('Please check the name, central coordinates and dimensions.')
  const current = project.revisions[project.cursor]
  const index = current.objects.findIndex(o => o.id === item.id)
  if (index === -1 && current.objects.length >= 500) throw new Error('The current scenario has reached its maximum number of markings.')
  const objects = current.objects.slice()
  const record = { ...item, name: item.name.trim(), frame: '', inferred: false }
  if (index === -1) objects.push(record)
  else objects[index] = record
  const previous=current.objects[index]
  const moved=record.piece && (!previous?.piece || previous.yaw!==item.yaw || distance(previous.center,item.center)>0)
  if (record.piece && previous?.piece!==record.piece) pieceOwners(objects,record.piece.vertices)
  return revise(project, (moved?'Move Grid · ':index < 0 ? 'Add ' : 'Update ') + record.name, { objects })
}

export function returnObject(project:Timeline,item:Landmark) {
  const objects=project.revisions[project.cursor].objects.map(o=>o.id===item.id?restorePiece(o):o)
  return revise(project,'Revert Grid · '+item.name,{objects})
}

export function removeObject(project: Timeline, item: Landmark) {
  return revise(project, 'Remove ' + item.name, { objects: project.revisions[project.cursor].objects.filter(o => o.id !== item.id) })
}

export function effectiveRoom(base: Room, items: Landmark[], scale: number): Room {
  const sources = new Map(base.objects.map(o => [o.id, o]))
  const surface = base.capture?.surface
  const scaledView = (r:ReviewView) => ({ ...r, position: multiply(r.position, scale) })
  const layout=base.layout && transformLayout(base.layout,([x,z])=>[x*scale,z*scale],scale)
  return { ...base, size: multiply(base.size, scale), layout,
    objects: items.map(o => ({ ...o, frame: sources.get(o.id)?.frame ?? '',
      zone:zoneName(layout,o.center),
      cameraFrame: sources.get(o.id)?.cameraFrame,
      imageBox: sources.get(o.id)?.imageBox })),
    trajectory: base.trajectory?.map(p => multiply(p, scale)),
    supplementalPaths: base.supplementalPaths?.map(path => path.map(p => multiply(p, scale))),
    capture: base.capture ? { ...base.capture, start: multiply(base.capture.start, scale),
      surface: surface && { ...surface, review: surface.review?.map(scaledView),
        localReview: surface.localReview?.map(scaledView) },
    } : undefined }
}

async function bytes(source: string | Blob) {
  if (source instanceof Blob) return new Uint8Array(await source.arrayBuffer())
  const res = await fetch(source)
  if (!res.ok) throw new Error('No original scene file found, no export possible.')
  return new Uint8Array(await res.arrayBuffer())
}

// Leave mesh/features in the same coordinate system for existing readers.
// The workspace field carries all revisions, in meters at the chosen scale.
export async function exportProject(base: Room, timeline: Timeline) {
  const { zipSync, strToU8 } = await import('fflate')
  const entries: Record<string, Uint8Array> = {
    'room.glb': await bytes(base.meshUrl),
    'features.bin': await bytes(base.indexSource),
  }
  if (base.licenseUrl) entries['LICENSE.txt'] = await bytes(base.licenseUrl)
  if (base.survey) entries['survey.json'] = await bytes(base.survey)
  if (base.support) entries['support.bin'] = base.support
  if (base.balance) entries['balance.bin'] = base.balance
  if (base.rim) entries['rim.bin'] = base.rim
  if (base.atlas) {
    entries['atlas.jpg']=await bytes(base.atlas.jpeg)
    entries['uv.bin']=await bytes(base.atlas.uv)
  }
  if (base.previewUrl) entries['preview.glb'] = await bytes(base.previewUrl)
  const images = new Map<string, string>()
  const image = async (src: string) => {
    const found = images.get(src)
    if (found) return found
    const data = await bytes(src)
    const key = 'frames/' + images.size + (data[0] === 137 ? '.png' : '.jpg')
    entries[key] = data
    images.set(src, key)
    return key
  }
  const objects = []
  for (const o of base.objects) objects.push({ ...o, frame: o.frame?await image(o.frame):'' })
  const queries = []
  for (const q of base.queries) queries.push({ label: q.label, image: await image(q.image) })
  const manifest: SceneData = { version: 1, name: base.name, size: base.size, source: base.source,
    frameCount: base.frameCount, features: base.features, capture: base.capture, trajectory: base.trajectory, layout:base.layout,
    objects, queries, supplementalPaths: base.supplementalPaths, workspace: timeline, projectId: crypto.randomUUID() }
  entries['scene.json'] = strToU8(JSON.stringify(manifest))
  if (Object.values(entries).reduce((n, b) => n + b.byteLength, 0) > 128 * 1024**2) throw new Error('Export beyond content 128 MB, Please narrow down the scene.')
  return new Blob([new Uint8Array(zipSync(entries, { level: 2 }))], { type: 'application/zip' })
}
