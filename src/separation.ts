import { BUFFER, CELL, OPEN, RADIUS, center, cellAt, spawnPoint, type Grid, type Ground } from './navigation.ts'
import type { Landmark, Vec3 } from './scene'
import type { Plan } from './structure'
import { pieceOwners, transformPoints } from './pieces.ts'

export interface Surface {
  xyz:Float32Array
  normals:Float32Array
  index:ArrayLike<number>
  objects:Landmark[]
  plan:Plan
}

// An oriented local crop is only the starting point. Keep a floor slab,
// walls supported outside the box, resting surfaces and previous edits
// attached to the room. The user can refine the rest in the 3D preview.
export function cropSurface(surface:Surface,item:Landmark,margin:number,protect=true) {
  const {xyz,normals,objects,plan}=surface
  const owners=pieceOwners(objects,xyz.length/3)
  const mask=new Uint8Array(owners.length)
  const c=Math.cos(item.yaw),s=Math.sin(item.yaw)
  const [w,h,d]=item.size.map(n=>Math.max(.01,n/2+margin))
  const [x,y,z]=item.center
  const bottom=y-item.size[1]/2
  const walls=plan.walls.filter(w=>w.kind==='wall').map(w=>{
    const [ax,,az]=plan.world(w.start,0), [bx,,bz]=plan.world(w.end,0)
    return {ax,az,dx:(bx-ax)/w.length,dz:(bz-az)/w.length,length:w.length}
  })
  // Look outside the crop for an upward-facing support near its base.
  // A laptop on a table must not carry a rectangle of the tabletop with it.
  const histogram=new Uint32Array(17)
  const surrounding=new Uint8Array(histogram.length)
  let locked=0
  for(let j=0;j<xyz.length;j+=3) {
    const dx=xyz[j]-x,dz=xyz[j+2]-z
    const a=c*dx-s*dz, b=c*dz+s*dx
    const du=Math.abs(a)-w,dv=Math.abs(b)-d
    const level=xyz[j+1]
    if(du>0 || dv>0) {
      if (bottom>.2 && Math.max(du,dv)<.13 && normals[j+1]>.83) {
        const bin=Math.round((level-bottom)*100)+8
        if (bin>=0 && bin<histogram.length) {
          histogram[bin]++
          surrounding[bin]|=(du>0?(a>0?1:2):0)|(dv>0?(b>0?4:8):0)
        }
      }
      continue
    }
    if (Math.abs(level-y)>h) continue
    if (owners[j/3] || level<.075 || (level<.118 && Math.abs(normals[j+1])>.66)) {locked++;continue}
    if (protect && walls.some(({ax,az,dx,dz,length})=>{
      const x0=xyz[j]-ax,z0=xyz[j+2]-az,u=x0*dx+z0*dz
      return u>=-.04 && u<=length+.04 && Math.abs(x0*dz-z0*dx)<.072 &&
        Math.abs(normals[j]*dz-normals[j+2]*dx)>.72
    })) {locked++;continue}
    mask[j/3]=1
  }
  let support=-Infinity,best=0
  for(let i=1;i<histogram.length-1;i++) {
    const count=histogram[i-1]+histogram[i]*2+histogram[i+1]
    const sides=surrounding[i-1]|surrounding[i]|surrounding[i+1]
    if (count>best && count>=14 && (sides & (sides-1))!==0 && bottom+(i-8)*.01<y-.012) {
      best=count
      support=bottom+(i-8)*.01
    }
  }
  if (protect && Number.isFinite(support)) for(let j=0;j<mask.length;j++) {
    if (mask[j] && xyz[j*3+1]<=support+.012) { mask[j]=0;locked++ }
  }
  return {mask,locked}
}

// Label connected islands using complete triangles only. Do not leave
// individual floating vertices in the point cloud or the collision grid.
export function islands(index:ArrayLike<number>,mask:Uint8Array) {
  const roots=new Int32Array(mask.length).fill(-1)
  function find(i:number) {
    if(roots[i]===-1) roots[i]=i
    while (roots[i]!==i) { roots[i]=roots[roots[i]];i=roots[i] }
    return i
  }
  for(let j=0;j<index.length;j+=3) {
    const a=index[j],b=index[j+1],c=index[j+2]
    if(!mask[a] || !mask[b] || !mask[c]) continue
    const root=find(a)
    roots[find(b)]=root
    roots[find(c)]=root
  }
  const counts=new Map<number,number>()
  for(let j=0;j<roots.length;j++) if(roots[j]>=0) {
    const r=roots[j]=find(j)
    counts.set(r,(counts.get(r)??0)+1)
  }
  const ranked=[...counts].sort((a,b)=>b[1]-a[1])
  return {roots,ranked}
}

export function selectSurface(index:ArrayLike<number>,mask:Uint8Array,largest=false) {
  const {roots,ranked}=islands(index,mask)
  const min=ranked.length>0?Math.max(3,Math.min(16,Math.ceil(ranked[0][1]*.005))):3
  const kept=new Set(ranked.filter(([,count],i)=>largest?i===0:count>=min).map(([key])=>key))
  const selected=new Uint8Array(mask.length)
  let count=0,triangles=0
  for(let i=0;i<mask.length;i++) if(roots[i]>=0 && kept.has(roots[i])) {
    selected[i]=1
    count++
  }
  for(let j=0;j<index.length;j+=3) {
    if(selected[index[j]] && selected[index[j+1]] && selected[index[j+2]]) triangles++
  }
  return {selected,count,triangles,islands:kept.size}
}

// Faces that span both groups disappear on separation. Cuts at floor level
// are common where feet meet the floor. Higher cuts warrant a closer look.
export function cutCounts(index:ArrayLike<number>,xyz:Float32Array,mask:Uint8Array) {
  let total=0,aboveFloor=0
  for(let j=0;j<index.length;j+=3) {
    const a=index[j],b=index[j+1],c=index[j+2]
    if (mask[a]===mask[b] && mask[a]===mask[c]) continue
    total++
    if(Math.max(xyz[a*3+1],xyz[b*3+1],xyz[c*3+1])>=.14) aboveFloor++
  }
  return {total,aboveFloor}
}

export function paintSurface(xyz:Float32Array,current:Uint8Array,allowed:Uint8Array,point:Vec3,radius:number,add:boolean) {
  const next=current.slice()
  for(let i=0;i<allowed.length;i++) {
    if (!allowed[i] || next[i]===Number(add)) continue
    const x=xyz[i*3]-point[0],y=xyz[i*3+1]-point[1],z=xyz[i*3+2]-point[2]
    if(x*x+y*y+z*z<=radius*radius) next[i]=Number(add)
  }
  return next
}

export function trialPosition(xyz:Float32Array,selection:Uint8Array,from:Landmark,to:Landmark,bounds:Vec3) {
  const points=xyz.slice()
  transformPoints(points,from,to,selection)
  const c=Math.cos(to.yaw),s=Math.sin(to.yaw)
  const [x,y,z]=to.center,[w,h,d]=to.size.map(n=>n/2)
  const halfX=Math.abs(c)*w+Math.abs(s)*d,halfZ=Math.abs(s)*w+Math.abs(c)*d
  let conflict=0,outside=Math.abs(x)+halfX>bounds[0]/2+.01 || Math.abs(z)+halfZ>bounds[2]/2+.01
  for(let j=0;j<points.length;j+=3) {
    if(selection[j/3]) {
      if(Math.abs(points[j])>bounds[0]/2+.01 || Math.abs(points[j+2])>bounds[2]/2+.01) outside=true
      continue
    }
    const a=points[j]-x,b=points[j+2]-z
    if (Math.abs(a)>halfX || Math.abs(b)>halfZ || points[j+1]<.115) continue
    if (Math.abs(points[j+1]-y)<h*.9 && Math.abs(c*a-s*b)<w*.88 && Math.abs(c*b+s*a)<d*.88) conflict++
  }
  return {points,conflict,outside}
}

// In the proposed position, report overlap with the rest of the observed
// model. Unknown floor stays unknown even when the object is moved away.
export function draftPose(from:Landmark,x:number,z:number,turn:number):Landmark {
  return {...from,center:[x,from.center[1],z],yaw:from.yaw+turn*Math.PI/180,inferred:false}
}

// Find an observed, empty footprint as an optional starting point. The
// actual fit is checked again on the full-resolution geometry in the editor.
export function spaces(grid:Grid,xyz:Float32Array,mask:Uint8Array,from:Landmark,to:Landmark,start?:Vec3) {
  const origin=spawnPoint(grid,start?[start[0],start[2]]:[0,.25])
  const blocked=new Uint8Array(grid.cells.length)
  const [w,h,d]=to.size.map(n=>n/2)
  const [x,y,z]=from.center,c=Math.cos(to.yaw),s=Math.sin(to.yaw)
  if (y-h>.15) return []
  for(let j=0;j<xyz.length;j+=3) {
    if(mask[j/3] || xyz[j+1]<.115 || Math.abs(xyz[j+1]-y)>h+.03) continue
    const cell=cellAt(grid,[xyz[j],xyz[j+2]])
    if (cell>=0) blocked[cell]=1
  }
  const offsets:Ground[]=[]
  const radius=Math.ceil(Math.hypot(w,d)/CELL)+1
  if (radius>Math.max(grid.columns,grid.rows)) return []
  for(let u=-radius;u<=radius;u++) for(let v=-radius;v<=radius;v++) {
    if(Math.abs(u*c-v*s)*CELL<=w+.035 && Math.abs(u*s+v*c)*CELL<=d+.035) offsets.push([u,v])
  }
  const candidates:{p:Ground;distance:number}[]=[]
  const stride=Math.max(1,Math.ceil(Math.sqrt(grid.cells.length/40000)))
  for(let id=0;id<grid.cells.length;id++) {
    if (grid.cells[id]!==OPEN || (id%grid.columns)%stride || Math.floor(id/grid.columns)%stride) continue
    const p=center(grid,id)
    const distance=Math.hypot(p[0]-x,p[1]-z)
    if (distance<Math.max(.35,Math.min(w,d)*2)) continue
    if(origin) {
      const dx=origin[0]-p[0],dz=origin[1]-p[1]
      if (Math.abs(dx*c-dz*s)<w+RADIUS+.09 && Math.abs(dz*c+dx*s)<d+RADIUS+.09) continue
    }
    const a=id%grid.columns,b=Math.floor(id/grid.columns)
    if (offsets.some(([u,v])=>{
      const j=id+u+v*grid.columns
      return a+u<0 || a+u>=grid.columns || b+v<0 || b+v>=grid.rows ||
        blocked[j] || grid.cells[j]<BUFFER
    })) continue
    candidates.push({p,distance})
  }
  const spots:Ground[]=[]
  for(const {p} of candidates.sort((a,b)=>a.distance-b.distance)) {
    if(spots.every(q=>Math.hypot(q[0]-p[0],q[1]-p[1])>.28)) spots.push(p)
    if(spots.length===12) break
  }
  return spots
}

export function overlapBoxes(a:Landmark,b:Landmark) {
  if (a.id===b.id || b.inferred || Math.abs(a.center[1]-b.center[1])>=(a.size[1]+b.size[1])/2-.015) return false
  const x=a.center[0]-b.center[0],z=a.center[2]-b.center[2]
  for (const angle of [a.yaw,b.yaw]) {
    const extent=(o:Landmark)=>{
      const c=Math.abs(Math.cos(o.yaw-angle)),s=Math.abs(Math.sin(o.yaw-angle))
      return [(c*o.size[0]+s*o.size[2])/2,(c*o.size[2]+s*o.size[0])/2]
    }
    const [w,h]=extent(a),[u,v]=extent(b),c=Math.cos(angle),s=Math.sin(angle)
    if(Math.abs(c*x-s*z)>=w+u-.015 || Math.abs(c*z+s*x)>=h+v-.015) return false
  }
  return true
}

// The image detector often sees just the front of a seat. Grow horizontally
// along the same connected surface, without raising the crop into a table.
// Accept the expansion only if cuts above floor contact drop substantially.
export function followSurface(surface:Surface,item:Landmark,margin:number,protect=true,follow=true) {
  const crop=cropSurface(surface,item,margin,protect)
  const base={...crop,expanded:false}
  if(!follow || item.center[1]-item.size[1]/2>.15) return base
  const {xyz,index}=surface
  const pad=Math.min(.30,.85*Math.min(item.size[0],item.size[2]))
  const broader:Landmark={...item,size:[item.size[0]+pad*2,item.size[1],item.size[2]+pad*2]}
  const wide=cropSurface(surface,broader,margin,protect).mask
  const {roots,ranked}=islands(index,wide)
  const seeds=new Map<number,number>()
  for(let i=0;i<roots.length;i++) if(roots[i]>=0 && crop.mask[i]) seeds.set(roots[i],(seeds.get(roots[i])??0)+1)
  const keep=new Set(ranked.filter(([root,size])=>{
    const n=seeds.get(root)??0
    return n>=12 && n*3>=size
  }).map(([root])=>root))
  if(!keep.size) return base
  const grown=crop.mask.slice()
  for(let i=0;i<roots.length;i++) if(keep.has(roots[i])) grown[i]=1
  const before=cutCounts(index,xyz,crop.mask).aboveFloor
  const after=cutCounts(index,xyz,grown).aboveFloor
  return before>=12 && after<before*.45?{...crop,mask:grown,expanded:true}:base
}

// Fit in the existing local axes. Remember the original annotation separately
// so restoring a piece also restores the original, possibly partial AI box.
export function fittedBox(xyz:Float32Array,selected:Uint8Array,item:Landmark):Landmark {
  if(item.piece) return item
  const c=Math.cos(item.yaw),s=Math.sin(item.yaw)
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity]
  for(let i=0;i<selected.length;i++) if(selected[i]) {
    const x=xyz[i*3],z=xyz[i*3+2]
    const p=[x*c-z*s,xyz[i*3+1],x*s+z*c]
    for(let k=0;k<3;k++) {min[k]=Math.min(min[k],p[k]);max[k]=Math.max(max[k],p[k])}
  }
  if (!Number.isFinite(min[0])) return item
  const [u,y,v]=min.map((n,i)=>(n+max[i])*.5)
  return {...item,center:[u*c+v*s,y,v*c-u*s],size:min.map((n,i)=>Math.max(.01,max[i]-n)) as Vec3}
}
