import type { Viewpoint } from './viewpoints'

export interface VisibilityInput {
  xyz: Float32Array
  triangles: Uint32Array
  support: Uint8Array
  views: Viewpoint[]
  scale: number
}

const side=128
// A bin only indexes queries. Test the exact subpixel point against the full
// projected triangle with perspective-correct depth, never the pixel centre.
export function hiddenFaces(input:VisibilityInput, progress?:(frame:number)=>void,
                            report?:(islands:number,triangles:number)=>void) {
  const {xyz,triangles:faces,support,views,scale}=input
  const n=support.length
  if (xyz.length!==n*3 || faces.length%3 || !Number.isFinite(scale) || scale<=0) throw Error('Invalid grid')
  const hidden=new Uint8Array(faces.length/3)
  if (!n || views.length<2 || !support.includes(0)) return hidden

  // Only observed triangles may occlude a candidate. Protect all directly
  // observed vertices, including single-frame evidence, and one extra ring.
  const protectedVertex=support.slice()
  const occluders=new Uint32Array(faces.length)
  let count=0
  for (let k=0;k<faces.length;k+=3) {
    const a=faces[k], b=faces[k+1], c=faces[k+2]
    if (a>=n || b>=n || c>=n) throw Error('Mesh index out of bounds')
    if (support[a] || support[b] || support[c]) {
      protectedVertex[a]=protectedVertex[b]=protectedVertex[c]=1
      if (support[a] && support[b] && support[c]) {
        occluders[count++]=a
        occluders[count++]=b
        occluders[count++]=c
      }
    }
  }
  if (!count) return hidden
  const spread=occluded(xyz,views,scale,support,protectedVertex,occluders.subarray(0,count),
    frame=>progress?.(.6*frame))
  for (let k=0;k<faces.length;k+=3) hidden[k/3]=spread[faces[k]] & spread[faces[k+1]] & spread[faces[k+2]]
  // A triangle can peek through a narrow opening even with three hidden
  // corners. Preserve two additional rings along each ambiguous boundary.
  for (let pass=0;pass<2;pass++) {
    for (let k=0;k<faces.length;k+=3) if (!hidden[k/3]) {
      spread[faces[k]]=spread[faces[k+1]]=spread[faces[k+2]]=0
    }
    for (let k=0;k<faces.length;k+=3) hidden[k/3]=spread[faces[k]] & spread[faces[k+1]] & spread[faces[k+2]]
  }
  if (hidden.includes(1)) {
    const eligible=checkInteriors(input,hidden,frame=>progress?.(.6*views.length+.25*frame))
    // A long, unobserved sheet can be split into several islands. A clear
    // sightline to one should protect that island, not every hidden piece.
    // Protect observed objects separately from the room-scale shell.
    if (eligible?.includes(1)) {
      const before=report ? hidden.reduce((sum,x)=>sum+x,0) : 0
      const pieces=checkInteriors(input,hidden,frame=>progress?.(.85*views.length+.15*frame),eligible)
      if (report && pieces) report(pieces.reduce((sum,x)=>sum+x,0),hidden.reduce((sum,x)=>sum+x,0)-before)
    }
  }
  return hidden
}

function occluded(xyz:Float32Array, views:Viewpoint[], scale:number, project:Uint8Array,
  protectedVertex:Uint8Array, occluders:Uint32Array, progress?:(frame:number)=>void) {
  const n=protectedVertex.length
  const first=new Int32Array(n).fill(-1), spread=new Uint8Array(n)
  const next=new Int32Array(n), queries=new Uint32Array(n), head=new Int32Array(side*side)
  const blocked=new Uint8Array(n)
  const u=new Float32Array(n), v=new Float32Array(n), z=new Float32Array(n)
  const separation=.05*scale, baselineSq=(.14*scale)**2
  for (let frame=0;frame<views.length;frame++) {
    if (frame>0) progress?.(frame)
    const {forward:[fx,fy,fz],up:[ax,ay,az],intrinsics:[kx,ky,cx,cy],position:[ox,oy,oz]}=views[frame]
    const rx=fy*az-fz*ay, ry=fz*ax-fx*az, rz=fx*ay-fy*ax
    head.fill(-1)
    let size=0
    for (let j=0;j<n;j++) {
      if (!project[j] && protectedVertex[j]) continue
      const x=xyz[3*j]-ox,y=xyz[3*j+1]-oy,w=xyz[3*j+2]-oz
      const d=z[j]=x*fx+y*fy+w*fz
      if (z[j]<.1*scale) continue
      const sx=u[j]=side*((x*rx+y*ry+w*rz)*kx/d+cx)
      const sy=v[j]=side*(cy-(x*ax+y*ay+w*az)*ky/d)
      if (protectedVertex[j] || d>5.5*scale || sx<0 || sx>=side || sy<0 || sy>=side) continue
      const bin=(sx|0)+(sy|0)*side
      next[j]=head[bin]
      head[bin]=j
      blocked[j]=0
      queries[size++]=j
    }
    if (size===0) continue
    for (let k=0;k<occluders.length;k+=3) {
      const a=occluders[k], b=occluders[k+1], c=occluders[k+2]
      const da=z[a], db=z[b], dc=z[c]
      if (Math.min(da,db,dc)<.1*scale) continue
      const ua=u[a],ub=u[b],uc=u[c]
      const left=Math.max(0,Math.floor(Math.min(ua,ub,uc)))
      const right=Math.min(side-1,Math.floor(Math.max(ua,ub,uc)))
      if (left>right) continue
      const va=v[a],vb=v[b],vc=v[c]
      const top=Math.max(0,Math.floor(Math.min(va,vb,vc)))
      const bottom=Math.min(side-1,Math.floor(Math.max(va,vb,vc)))
      if (top>bottom) continue
      const bx=ub-ua,by=vb-va,dx=uc-ua,dy=vc-va
      // Front faces only, consistent with the viewer material.
      const det=by*dx-bx*dy
      if (det<=1e-8) continue
      for (let y=top;y<=bottom;y++) for (let x=left;x<=right;x++) {
        for (let j=head[y*side+x];j!==-1;j=next[j]) {
          if (blocked[j]) continue
          const px=u[j]-ua,py=v[j]-va
          const wb=py*dx-px*dy, wc=px*by-py*bx
          if (wb<0 || wc<0 || wb+wc>det) continue
          if ((z[j]-separation)*((det-wb-wc)/da+wb/db+wc/dc)>det) blocked[j]=1
        }
      }
    }
    for (let i=0;i<size;i++) {
      const j=queries[i]
      if (!blocked[j]) {protectedVertex[j]=1;continue}
      if (first[j]===-1) {first[j]=frame;continue}
      if (spread[j]) continue
      const p=views[first[j]].position
      const dx=ox-p[0],dy=oy-p[1],dz=oz-p[2]
      const x=xyz[j*3]-ox,y=xyz[j*3+1]-oy,w=xyz[j*3+2]-oz
      const dot=x*dx+y*dy+w*dz
      const transverse=dx*dx+dy*dy+dz*dz-dot*dot/(x*x+y*y+w*w)
      if (transverse>=baselineSq) spread[j]=1
    }
  }
  for (let i=0;i<n;i++) if (protectedVertex[i]) spread[i]=0
  return spread
}

// A small hole in a foreground surface can reveal the interior of a face
// with fully hidden corners. Sample along all three edges and just
// inside each vertex as well as the centre. A thin slit may only expose
// a quarter of an edge, missing the vertices and midpoints entirely.
const probes=[
  [1/3,1/3,1/3], [.5,.5,0],[0,.5,.5],[.5,0,.5],
  [.75,.25,0],[.25,.75,0],[0,.75,.25],[0,.25,.75],[.25,0,.75],[.75,0,.25],
  [.75,.125,.125],[.125,.75,.125],[.125,.125,.75],
]
// A detached mesh can still be real even when the 96×96 survey misses it.
// Initially reconsider components mostly hidden by the front-face pass.
// After splitting, only inspect unobserved pieces touching a removed face.
// Check each sampled point against the remaining scene.
// No island can act as evidence against itself or another unobserved island.
function checkInteriors(input:VisibilityInput, hidden:Uint8Array, progress:(frame:number)=>void,
                        fragments?:Uint8Array) {
  const {xyz,triangles:faces,support,views,scale}=input
  const n=support.length
  const parent=new Uint32Array(n)
  for (let i=0;i<n;i++) parent[i]=i
  function root(i:number) {
    while (parent[i]!==i) {
      parent[i]=parent[parent[i]]
      i=parent[i]
    }
    return i
  }
  for (let k=0;k<faces.length;k+=3) {
    if (fragments && hidden[k/3]) continue
    const a=root(faces[k])
    parent[root(faces[k+1])]=a
    parent[root(faces[k+2])]=a
  }
  const observed=new Uint8Array(n), total=new Uint32Array(n), covered=new Uint32Array(n)
  for (let i=0;i<n;i++) {
    parent[i]=root(i)
    if (support[i]) observed[parent[i]]=1
  }
  for (let k=0;k<faces.length;k+=3) {
    const id=parent[faces[k]]
    if (fragments && hidden[k/3]) {
      covered[id]=covered[parent[faces[k+1]]]=covered[parent[faces[k+2]]]=1
      continue
    }
    total[id]++
    covered[id]+=hidden[k/3]
  }
  const test=new Uint8Array(n)
  for (let i=0;i<n;i++) {
    if (observed[i] || !total[i]) continue
    if (fragments ? !fragments[i] || !covered[i] : total[i]<8 || covered[i]===total[i] || 2*covered[i]<total[i]) continue
    test[i]=1
  }
  if (fragments && !test.includes(1)) return
  const blockers=new Uint32Array(faces.length), candidates=new Uint32Array(hidden.length)
  let count=0, size=0
  for (let k=0;k<faces.length;k+=3) {
    if (fragments && hidden[k/3]) continue
    const a=faces[k], id=parent[a]
    // For a newly split piece require a directly observed corner on the
    // occluding triangle itself. Don't let another residual shard hide it.
    if (observed[id] && !hidden[k/3] && (!fragments || support[a] || support[faces[k+1]] || support[faces[k+2]])) {
      blockers[count++]=a
      blockers[count++]=faces[k+1]
      blockers[count++]=faces[k+2]
    }
    if (test[id] || hidden[k/3]) candidates[size++]=k/3
  }
  // Limit temporary point storage on large imports. Check all corners of
  // the detached components once, then the interiors in bounded batches.
  const stride=probes.length, limit=Math.floor(320_000/stride), batches=Math.ceil(size/limit)
  for (let pass=0;pass<batches;pass++) {
    const ids=candidates.subarray(pass*limit,Math.min(size,(pass+1)*limit))
    const length=n+stride*ids.length
    const points=new Float32Array(3*length)
    points.set(xyz)
    const fixed=new Uint8Array(length), project=new Uint8Array(length)
    fixed.fill(1,0,n)
    if (!pass) for (let j=0;j<n;j++) if (test[parent[j]]) fixed[j]=0
    for (let j=0;j<count;j++) project[blockers[j]]=1
    for (let i=0;i<ids.length;i++) {
      const k=ids[i]*3
      const a=faces[k], b=faces[k+1], c=faces[k+2]
      for (let axis=0;axis<3;axis++) {
        const x=xyz[3*a+axis], y=xyz[3*b+axis], z=xyz[3*c+axis]
        const start=3*(n+i*stride)+axis
        for(let j=0;j<stride;j++) {
          const w=probes[j]
          points[start+j*3]=x*w[0]+y*w[1]+z*w[2]
        }
      }
    }
    const result=occluded(points,views,scale,project,fixed,blockers.subarray(0,count),
      frame=>progress?.((pass*views.length+frame)/batches))
    if (!pass) for (let j=0;j<n;j++) if (!result[j]) test[parent[j]]=0
    for (let i=0;i<ids.length;i++) {
      const j=n+stride*i
      let visible=false
      for(let m=0;m<stride;m++) if(!result[j+m]) { visible=true; break }
      if(!visible) continue
      hidden[ids[i]]=0
      test[parent[faces[ids[i]*3]]]=0
    }
  }
  for (let k=0;k<faces.length;k+=3) if (test[parent[faces[k]]]) hidden[k/3]=1
  if (fragments) return test
  const eligible=new Uint8Array(n)
  // Protect the full length of a separately observed object, even if
  // only one of its tips was seen. Treat a component as room-scale only
  // if it has multi-view support both near the floor and high on a wall.
  const levels=new Uint8Array(n)
  for (let i=0;i<n;i++) if (support[i]===2) {
    const h=xyz[i*3+1]/scale
    if (Math.abs(h)<.12) levels[parent[i]]|=1
    if (h>1.8) levels[parent[i]]|=2
  }
  for (let j=0;j<n;j++) {
    const id=parent[j]
    if ((!observed[id] || levels[id]===3) && !test[id] && covered[id] && covered[id]<total[id]) eligible[j]=1
  }
  return eligible
}
