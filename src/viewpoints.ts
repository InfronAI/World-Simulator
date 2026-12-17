import type { CameraPose, Vec3 } from './scene'

// Old iPhone scenes name their base photos by index in the filtered
// trajectory. Exported workspaces renumber photos and must not use this.
export function legacyFrame(path:string, trajectory:Vec3[], shots:Viewpoint[]) {
  const match=/^frames\/(\d+)\.jpg$/.exec(path)
  const p=match && trajectory[Number(match[1])]
  if (!p) return
  const candidates=shots.filter(s=>s.run===1 && s.position.every((n,j)=>Math.abs(n-p[j])<.00006))
  return candidates.length===1?candidates[0].frame:undefined
}

export interface Viewpoint extends CameraPose {
  frame: number
  run: number
  coverage: number
  gap?: ReturnType<typeof gapPaths>
  repairGap?: ReturnType<typeof gapPaths>
  missingMask?: string
  intrinsics: [number, number, number, number]
}

// The room viewer and the stand-alone Wi-Fi receiver share this calibrated
// projection. Keep the receiver independent of the renderer and ray tracer.
export function inFrame(shot:Viewpoint,point:Vec3) {
  const [a,b,c]=shot.forward, [d,e,f]=shot.up
  const [u,v,w]=point.map((n,i)=>n-shot.position[i])
  const depth=u*a+v*b+w*c
  if (depth<.1 || depth>=5.5) return
  const [fx,fy,cx,cy]=shot.intrinsics
  const x=cx+fx*(u*(b*f-c*e)+v*(c*d-a*f)+w*(a*e-b*d))/depth
  const y=cy-fy*(u*d+v*e+w*f)/depth
  const margin=Math.min(x,1-x,y,1-y)
  if (margin>=.025) return {x,y,margin}
}

// The masks use NumPy packbits, high bit first. Group adjacent samples on
// each row so rendering one contiguous gap costs only a few SVG paths.
const mask=(s:unknown):s is string=>typeof s==='string' && /^[a-f0-9]{2304}$/.test(s)
export function gapPaths(original:unknown, restored:unknown) {
  if (!mask(original) || !mask(restored)) return
  const pixels=new Uint8Array(9216)
  let hits=0, size=0
  for (let i=0;i<original.length;i++) {
    const from=parseInt(original[i],16), to=parseInt(restored[i],16)
    if ((from & to)!==to) return
    for (let j=0;j<4;j++) {
      const bit=8>>j
      if (!(from & bit)) continue
      size++
      if (to & bit) hits++
      pixels[4*i+j]=(to & bit)?2:1
    }
  }
  if (!size) return
  const paths=rowPaths(pixels)
  return {remaining:paths[1],recovered:paths[2],hits,size}
}

function rowPaths(pixels:Uint8Array) {
  const paths=['','','']
  for (let y=0;y<96;y++) {
    for (let x=0;x<96;) {
      const start=x, value=pixels[96*y+x++]
      while (x<96 && pixels[96*y+x]===value) x++
      if (value) paths[value]+='M'+start+' '+y+'H'+x+'v1H'+start+'Z'
    }
  }
  return paths
}

// Match the phone's four-connected region. Two holes in one coarse tile
// remain separate. Never use a stale mask from a different reconstruction.
export function targetPixels(value:unknown, tiles:string|undefined, target:[number,number]) {
  if (!mask(value) || !tiles || !/^[A-Q]{576}$/.test(tiles)) return
  const missing=new Uint8Array(9216)
  const hits=new Uint8Array(576).fill(81)
  for (let i=0;i<value.length;i++) {
    const bits=parseInt(value[i],16)
    for (let j=0;j<4;j++) if (bits & (8>>j)) {
      missing[4*i+j]=1
      hits[Math.floor(i/96)*24+i%24]--
    }
  }
  if (hits.some((n,i)=>tiles.charCodeAt(i)!==n)) return
  const [x,y]=target.map(n=>Math.min(95,Math.floor(n*96)))
  const queue=[y*96+x]
  if (!missing[queue[0]]) return
  const pixels=new Uint8Array(9216)
  pixels[queue[0]]=1
  for (let n=0;n<queue.length;n++) {
    const i=queue[n]
    for (const j of [i-96,i+96,i-1,i+1]) {
      if (missing[j] && !pixels[j] && Math.abs(i%96-j%96)<=1) {
        queue.push(j)
        pixels[j]=1
      }
    }
  }
  return {pixels,missing,size:queue.length}
}

export function targetRegion(value:unknown, tiles:string|undefined, target:[number,number]) {
  const region=targetPixels(value,tiles,target)
  if (region) return {path:rowPaths(region.pixels)[1],size:region.size}
}

export function readViewpoints(value: unknown, count: number, scale: number): Viewpoint[] {
  const data = value as {cameras?:number[][]; sources?:{count:number}[]; hits?:number[];
    rescanGaps?:Record<string,unknown>;rescanHits?:Record<string,unknown>
    repairGaps?:Record<string,unknown>;repairHits?:Record<string,unknown>;targetMasks?:Record<string,unknown>} | null
  const rows=data?.cameras, sources=data?.sources, hits=data?.hits
  if (!Number.isInteger(count) || count<1 || count>4320 || !Number.isFinite(scale) || scale<=0 ||
      !Array.isArray(rows) || rows.length!==count || !Array.isArray(hits) || hits.length!==count ||
      !hits.every(n=>Number.isInteger(n) && n>=0 && n<=9216) ||
      !Array.isArray(sources) || sources.length>12 ||
      !sources.every(s=>s && Number.isInteger(s.count) && s.count>=1 && s.count<=360) ||
      sources.reduce((n,s)=>n+s.count,0)!==count) return []
  const runs=sources.flatMap((s,i)=>Array<number>(s.count).fill(i+1))
  const shots:Viewpoint[]=[]
  for (const [i,row] of rows.entries()) {
    if (!Array.isArray(row) || row.length!==15 || !row.every(Number.isFinite)) return []
    const [x,y,z,a,b,c,d,e,f,fx,fy,cx,cy,h,w]=row
    if (Math.max(Math.abs(x),Math.abs(y),Math.abs(z))>100 ||
        Math.abs(Math.hypot(a,b,c)-1)>.003 || Math.abs(Math.hypot(d,e,f)-1)>.003 ||
        Math.abs(a*d+b*e+c*f)>.003 || !Number.isInteger(w) || !Number.isInteger(h) ||
        Math.min(w,h)<1 || Math.max(w,h)>30000 || w/h<.3 || w/h>3.1 ||
        fx/w<.05 || fx/w>10 || fy/h<.05 || fy/h>10 ||
        cx<-.5 || cx>w-.5 || cy<-.5 || cy>h-.5) return []
    const position: Vec3=[x*scale,y*scale,z*scale]
    const gap=gapPaths(data?.rescanGaps?.[i+1],data?.rescanHits?.[i+1])
    const repairGap=gapPaths(data?.repairGaps?.[i+1],data?.repairHits?.[i+1])
    const missingMask=data?.targetMasks?.[i+1]
    shots.push({frame:i+1,...(gap?{gap}:{}),...(repairGap?{repairGap}:{}),...(mask(missingMask)?{missingMask}:{}),
      run:runs[i],coverage:hits[i]/9216,position,forward:[a,b,c],up:[d,e,f],
      aspect:w/h,verticalFov:360/Math.PI*Math.atan(.5*h/fy),
      intrinsics:[fx/w,fy/h,(cx+.5)/w,(cy+.5)/h]})
  }
  return shots
}

// The canvas may be wider or taller than the recorded image. The image
// fits inside the outlined rectangle with its optical centre unchanged.
export function lensProjection(view:Viewpoint, aspect:number) {
  const [fx,fy,cx,cy]=view.intrinsics
  const w=Math.min(1,view.aspect/aspect), h=Math.min(1,aspect/view.aspect)
  return {xx:2*fx*w,yy:2*fy*h,xz:(1-2*cx)*w,yz:(2*cy-1)*h}
}
