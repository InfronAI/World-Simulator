import { validSamples } from './rimSamples.ts'
import { checkQuality, type Quality } from './capture.ts'
import { resolveIntent } from './intent.ts'
import { legacyFrame, readViewpoints } from './viewpoints.ts'
import type { Piece } from './pieces'
import { validLayout, zoneName, type Layout } from './layout.ts'

export type Vec3 = [number, number, number]
export type Mode = 'browse' | 'measure' | 'locate' | 'simulate'
export type Display = 'color' | 'points' | 'geometry' | 'texture'

export interface Landmark {
  id: string
  zone?:string
  name: string
  terms: string
  pinned: boolean
  center: Vec3
  size: Vec3
  yaw: number
  frame: string
  cameraFrame?: number
  inferred?: boolean
  confidence?: number
  views?: number
  imageBox?: [number,number,number,number]
  kind?: 'manual' | 'obstacle'
  piece?: Piece
}
export interface FeatureIndex {
  counts: number[]
  width: number
  focal: number
  aspect?: number
}
export interface SceneData {
  version: 1
  name: string
  source: string
  size: Vec3
  frameCount: number
  objects: Landmark[]
  features: FeatureIndex
  queries: { label: string; image: string }[]
  capture?: Quality
  trajectory?: Vec3[]
  supplementalPaths?: Vec3[][]
  workspace?: unknown
  projectId?: string
  layout?:Layout
}
export interface Room extends SceneData {
  meshUrl: string
  previewUrl?: string
  survey?: Blob
  atlas?: PhotoAtlas
  support?: Uint8Array
  balance?: Uint8Array
  rim?: Uint8Array
  visibilityMask?: Promise<Uint8Array | undefined>
  indexSource: string | Blob
  licenseUrl?: string
  libraryId?: string
  dispose: () => void
}

export interface CameraPose {
  position: Vec3
  forward: Vec3
  up: Vec3
  verticalFov: number
  aspect: number
}
export const planLengths = {wall:'Length of Wall Line',upright:'Port length',opening:'Open length',raised:'Width of the gap'}
export type Distance = {
  start: Vec3
  end: Vec3
  estimate?: keyof typeof planLengths
  reference?: { role:'scale'|'check'; meters:number }
}

export function distance(a: Vec3, b: Vec3) {
  return Math.hypot(...a.map((v, i) => v - b[i]))
}

export function search(objects: Landmark[], query: string) {
  return resolveIntent(objects, query).items
}

const vector = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)

function parseScene(data: SceneData, url: (name: string) => string, dispose = () => {}, indexFile?: Blob, hasPreview = false): Room {
  if (data?.version !== 1 || typeof data.name !== 'string' || !data.name.trim() || typeof data.source !== 'string' ||
    !Number.isSafeInteger(data.frameCount) || data.frameCount <= 0 ||
    !vector(data.size) || !data.size.every(v => v > 0 && v < 100) ||
    !Array.isArray(data.features?.counts) || data.features.counts.some(n => !Number.isSafeInteger(n) || n <= 0) ||
    !Number.isFinite(data.features.focal) || data.features.focal <= 0 || data.features.width !== 384 ||
    (data.features.aspect !== undefined && !(Number.isFinite(data.features.aspect) && data.features.aspect >= 1/3 && data.features.aspect <= 3)) ||
    !Array.isArray(data.objects) || !Array.isArray(data.queries) ||
    (data.layout!==undefined && !validLayout(data.layout,data.features.counts.length)) ||
    (data.capture !== undefined && !checkQuality(data.capture)) ||
    (data.trajectory !== undefined && (!Array.isArray(data.trajectory) || data.trajectory.length > 4096 || !data.trajectory.every(vector))) ||
    (data.supplementalPaths !== undefined && (!Array.isArray(data.supplementalPaths) || data.supplementalPaths.length > 12 ||
      !data.supplementalPaths.every(path => Array.isArray(path) && path.length <= 4096 && path.every(vector))))) {
    throw new Error('Invalid scene metadata. Use the generated scene.json.')
  }
  const ids = new Set<string>()
  const objects = data.objects.map(obj => {
    if (!vector(obj?.center) || !vector(obj.size) || obj.size.some(n => n <= 0) || !Number.isFinite(obj.yaw) || obj.piece!==undefined ||
      typeof obj.name !== 'string' || typeof obj.terms !== 'string' || typeof obj.frame !== 'string' ||
      (obj.cameraFrame !== undefined && (!Number.isSafeInteger(obj.cameraFrame) ||
        obj.cameraFrame<1 || obj.cameraFrame>(data.capture?.registered??0))) ||
      typeof obj.pinned !== 'boolean' || typeof obj.id !== 'string' || ids.has(obj.id) ||
      (obj.inferred !== undefined && typeof obj.inferred !== 'boolean') ||
      (obj.confidence !== undefined && (!Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1)) ||
      (obj.views !== undefined && (!Number.isSafeInteger(obj.views) || obj.views < 1)) ||
      (obj.imageBox !== undefined && (!Array.isArray(obj.imageBox) || obj.imageBox.length !== 4 ||
        !obj.imageBox.every(v => Number.isFinite(v) && v >= 0 && v <= 1) ||
        obj.imageBox[0] >= obj.imageBox[2] || obj.imageBox[1] >= obj.imageBox[3]))) {
      throw new Error('Invalid annotation. Check names, IDs and dimensions.')
    }
    ids.add(obj.id)
    return { ...obj, zone:zoneName(data.layout,obj.center),frame: obj.frame ? url(obj.frame) : '' }
  })
  const queries = data.queries.map(q => {
    if (typeof q?.label !== 'string' || typeof q.image !== 'string') throw new Error('Error locating sample information.')
    return { label: q.label, image: url(q.image) }
  })
  const previewUrl = hasPreview && data.capture?.surface?.previewTriangles ? url('preview.glb') : undefined
  return { ...data, objects, queries, meshUrl: url('room.glb'), previewUrl, indexSource: indexFile ?? url('features.bin'), dispose }
}

export async function loadDemo() {
  // The portable HTML contains the same scene archive used by the file picker.
  const embedded = document.getElementById('embedded-scene')?.textContent
  if (embedded) return loadArchive(await (await fetch('data:application/zip;base64,' + embedded)).blob())
  const folder = './scenes/sunroom/'
  const response = await fetch(folder + 'scene.json')
  if (!response.ok) throw new Error('Could not close temporary folder s.')
  const room = parseScene(await response.json(), file => new URL(folder + file, document.baseURI).href)
  room.licenseUrl = folder + 'LICENSE.txt'
  return room
}

export async function loadFolder(files: File[]) {
  return loadEntries(new Map(files.map(f => [f.webkitRelativePath, f])))
}

export interface PhotoAtlas { jpeg:Blob; uv:Blob }

// The atlas is generated by OpenCV. Check dimensions before image decoding.
function atlasSize(header:Uint8Array) {
  if (header[0]!==255 || header[1]!==216) return false
  for (let i=2; i+9<header.length && header[i]===255; ) {
    const marker=header[i+1]
    if (marker===192) return header[i+4]===8 && [16,24].includes(header[i+5]) && header[i+6]===0 &&
      header[i+7]===header[i+5] && header[i+8]===0 && header[i+9]===3
    if (marker===218 || marker===217) break
    const n=header[i+2]*256+header[i+3]
    if (n<2) break
    i+=n+2
  }
  return false
}

export async function readAtlas(jpeg?:Blob,uv?:Blob):Promise<PhotoAtlas|undefined> {
  if (!jpeg || !uv || jpeg.size>16*1024**2 || uv.size<12 || uv.size%12 || uv.size>850000*12) return
  if (atlasSize(new Uint8Array(await jpeg.slice(0,4096).arrayBuffer()))) return {jpeg,uv}
}

export async function loadArchive(archive: Blob) {
  const limit = 128 * 1024 * 1024
  const tooLarge = 'Please choose not to exceed the release 128 MB The scene bag.Can not open message.'
  if (archive.size > limit) throw new Error(tooLarge)
  const { unzipSync } = await import('fflate')
  const entries = new Map<string, Blob>()
  let total = 0
  try {
    const data = unzipSync(new Uint8Array(await archive.arrayBuffer()), {
      filter: file => {
        if (!/\.(glb|json|bin|jpg|png|txt)$/.test(file.name)) return false
        total += file.originalSize
        if (total > limit) throw new Error(tooLarge)
        return true
      },
    })
    for (const [name, bytes] of Object.entries(data)) {
      const type = name.endsWith('.jpg') ? 'image/jpeg' : name.endsWith('.png') ? 'image/png'
        : name.endsWith('.txt') ? 'text/plain;charset=utf-8' : 'application/octet-stream'
      entries.set(name, new Blob([new Uint8Array(bytes)], { type }))
    }
  } catch {
    throw new Error(total > limit ? tooLarge : 'Cannot decompress archive. Select a generated ZIP File.')
  }
  return loadEntries(entries)
}

async function loadEntries(paths: Map<string, Blob>) {
  const manifests = [...paths.keys()].filter(name => name.split('/').pop() === 'scene.json')
  if (manifests.length !== 1) throw new Error('Please choose to include one scene.json Cannot initialise Evolution’s mail component.')
  const root = manifests[0].slice(0, -'scene.json'.length)
  const manifest = paths.get(manifests[0])!
  const urls = new Map<string, string>()
  function url(name: string) {
    const file = paths.get(root + name)
    if (!file) throw new Error('Missing file ' + name)
    if (!urls.has(name)) urls.set(name, URL.createObjectURL(file))
    return urls.get(name)!
  }
  function dispose() { urls.forEach(value => URL.revokeObjectURL(value)) }
  try {
    const indexFile = paths.get(root + 'features.bin')
    if (!indexFile) throw new Error('Missing file features.bin')
    const data:SceneData=JSON.parse(await manifest.text())
    const room = parseScene(data, url, dispose, indexFile, paths.has(root + 'preview.glb'))
    // Display values come only from the bounded byte layer, never from JSON.
    delete room.balance
    delete room.rim
    if (room.capture?.surface?.sectors) {
      room.atlas=await readAtlas(paths.get(root+'atlas.jpg'),paths.get(root+'uv.bin'))
      const record = paths.get(root + 'survey.json')
      if (record && record.size <= 4 * 1024 ** 2) {
        room.survey = record
        if (data.capture?.input==='arkit' && !data.workspace && !data.projectId && data.trajectory) {
          try {
            const shots=readViewpoints(JSON.parse(await record.text()),data.capture.registered,1)
            for (const [i,obj] of room.objects.entries()) {
              obj.cameraFrame ??= legacyFrame(data.objects[i].frame,data.trajectory,shots)
            }
          } catch { /* Missing optional photo correspondence must not block a scene. */ }
        }
      }
      const support = paths.get(root + 'support.bin')
      if (support && support.size <= 10 * 1024 ** 2) {
        const values = new Uint8Array(await support.arrayBuffer())
        if (values.every(n=>n<=2)) room.support = values
      }
      const info = data.capture?.surface?.balance
      if (info) {
        const layer = paths.get(root + 'balance.bin')
        if (layer?.size !== 4*info.vertices || room.support?.length !== info.vertices)
          throw new Error('Color correction data does not match the coverage map.')
        const values = new Uint8Array(await layer.arrayBuffer())
        let corrected=0
        for (let i=3;i<values.length;i+=4) if (values[i]) corrected++
        if (corrected!==info.corrected) throw new Error('Color correction records are incomplete.')
        room.balance=values
        if (info.rim) {
          const table=paths.get(root+'rim.bin')
          if (table?.size!==info.rim.vertices*12+info.rim.samples*8) throw Error('Surface color file size mismatch.')
          const samples=new Uint8Array(await table.arrayBuffer())
          if (!validSamples(samples,info.rim,data.capture!.registered)) throw Error('Surface color data does not match the camera poses.')
          room.rim=samples
        }
      }
    }
    if (paths.has(root + 'LICENSE.txt')) room.licenseUrl = url('LICENSE.txt')
    const length = 44 * room.features.counts.reduce((sum, count) => sum + count, 0)
    if (indexFile.size !== length) throw new Error('Incomplete feature file.')
    return room
  } catch (error) {
    dispose()
    throw error
  }
}
