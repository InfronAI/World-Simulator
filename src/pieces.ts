import type { Landmark, Vec3 } from './scene'

// Indices always refer to the unmodified GLB vertex buffer, including after
// calibration, undo and repeated moves. Persist runs of adjacent indices so a
// working copy can replay exactly the selection the user saw.
export interface Piece {
  origin:Vec3
  yaw:number
  annotation?:{center:Vec3;size:Vec3}
  inferred?:boolean
  vertices:number
  count:number
  runs:string
}

export function packPiece(object:Landmark,selection:Uint8Array,annotation?:Landmark):Piece {
  let runs='',previous=0,count=0
  const put=(value:number)=>{
    while(value>127) { runs+=String.fromCharCode((value&127)|128); value>>>=7 }
    runs+=String.fromCharCode(value)
  }
  for(let i=0;i<selection.length;) {
    if(!selection[i]) {i++;continue}
    const first=i++
    while(selection[i]) i++
    put(first-previous);put(i-first)
    count+=i-first
    previous=i
  }
  if(count<3) throw Error('Select an object surface first.')
  return {origin:[...object.center],yaw:object.yaw,inferred:object.inferred,vertices:selection.length,count,runs:btoa(runs),
    ...(annotation?{annotation:{center:annotation.center,size:annotation.size}}:{})}
}

function readRuns(piece:Piece,visit:(first:number,end:number)=>void) {
  const {runs,vertices,count}=piece
  if(!Number.isSafeInteger(vertices) || vertices<3 || vertices>16_777_216 ||
    !Number.isSafeInteger(count) || count<3 || count>vertices || typeof runs!=='string' ||
    runs.length>4*Math.ceil(count*8/3) || runs.length%4) throw Error('The separation range is invalid')
  const data=atob(runs)
  let cursor=0,total=0,previous=0
  const get=()=>{
    let n=0
    for(let shift=0;shift<=21 && cursor<data.length;shift+=7) {
      const c=data.charCodeAt(cursor++)
      n|=(c&127)<<shift
      if(c<128) return n
    }
    throw Error('Separate incomplete records')
  }
  while(cursor<data.length) {
    const start=previous+get(),end=start+get()
    if(start===end || end>vertices) throw Error('Separation beyond the grid')
    visit(start,end)
    previous=end
    total+=end-start
  }
  if(total!==count) throw Error('The number of separation points does not match the scene')
}

export function validPiece(piece:Piece) {
  if(!piece || !Array.isArray(piece.origin) || piece.origin.length!==3 ||
    !piece.origin.every(n=>Number.isFinite(n)&&Math.abs(n)<200) || !Number.isFinite(piece.yaw) ||
    piece.inferred!==undefined && typeof piece.inferred!=='boolean') return false
  if (piece.annotation!==undefined) {
    const a=piece.annotation
    if(!a || !Array.isArray(a.center) || a.center.length!==3 || !a.center.every(n=>Number.isFinite(n)&&Math.abs(n)<200) ||
      !Array.isArray(a.size) || a.size.length!==3 || !a.size.every(n=>Number.isFinite(n)&&n>0&&n<100)) return false
  }
  try { readRuns(piece,()=>{});return true } catch { return false }
}

export function pieceOwners(objects:Landmark[],vertices:number) {
  const owners=new Uint16Array(vertices)
  objects.forEach(({piece},index)=>{
    if(!piece) return
    if(piece.vertices!==vertices) throw Error('Object and scene mismatch')
    readRuns(piece,(start,end)=>{
      for(let i=start;i<end;i++) {
        if(owners[i]) throw Error('A surface cannot belong to two objects')
        owners[i]=index+1
      }
    })
  })
  return owners
}

export function restorePiece(item:Landmark):Landmark {
  const {piece,...rest}=item
  return piece?{...rest,center:[...(piece.annotation?.center??piece.origin)],size:[...(piece.annotation?.size??item.size)],
    yaw:piece.yaw,inferred:piece.inferred}:item
}

type Pose={center:Vec3;yaw:number}
export function transformPoints(xyz:Float32Array,from:Pose,to:Pose,selection:Uint8Array|Uint16Array,id=1) {
  const c=Math.cos(to.yaw-from.yaw),s=Math.sin(to.yaw-from.yaw)
  for(let i=0;i<selection.length;i++) if(selection[i]===id) {
    const j=i*3,x=xyz[j]-from.center[0],z=xyz[j+2]-from.center[2]
    xyz[j]=to.center[0]+c*x+s*z
    xyz[j+1]+=to.center[1]-from.center[1]
    xyz[j+2]=to.center[2]+c*z-s*x
  }
}

// Discard only triangles straddling a cut. Track original corner offsets
// alongside the new index so photo UVs never slide onto a neighbouring face.
export function separateMesh(xyz:Float32Array,index:ArrayLike<number>,objects:Landmark[]) {
  const owners=pieceOwners(objects,xyz.length/3)
  const triangles=new Uint32Array(index.length),corners=new Uint32Array(index.length/3)
  let n=0
  for(let i=0;i<index.length;i+=3) {
    const a=index[i],b=index[i+1],c=index[i+2]
    if(owners[a]!==owners[b] || owners[a]!==owners[c]) continue
    corners[n/3]=i
    triangles[n++]=a;triangles[n++]=b;triangles[n++]=c
  }
  objects.forEach((item,i)=>{
    if(item.piece) transformPoints(xyz,{center:item.piece.origin,yaw:item.piece.yaw},item,owners,i+1)
  })
  return {index:triangles.subarray(0,n),corners:corners.subarray(0,n/3)}
}

export function photoCorners(source:Uint16Array,corners:Uint32Array) {
  const result=new Uint16Array(corners.length*6)
  for(let i=0;i<corners.length;i++) {
    const start=2*corners[i]
    if(start+6>source.length) throw Error('Texture coordinates are missing')
    for(let j=0;j<6;j++) result[i*6+j]=source[start+j]
  }
  return result
}
