import * as T from 'three'
import type { Vec3 } from './scene'

// View-only interpolation. None of the vertices below become evidence for
// the next gap, enter the picking BVH or participate in coverage counts.
export const rimNear=.20

// Reverse the unpaired half-edges. A genuine hole now winds with the
// surrounding surface. An exterior outline winds the other way.
function boundaries(index:T.BufferAttribute,count:number) {
  const head=new Int32Array(count).fill(-1)
  const next=new Int32Array(index.count)
  const end=new Int32Array(index.count)
  const degree=new Uint8Array(index.count)
  let used=0, budget=index.count*12
  for(let i=0;i<index.count;i++){
    const a=index.getX(i), b=index.getX(i%3===2?i-2:i+1)
    if(a===b) continue
    if(a>=count || b>=count) return
    const low=Math.min(a,b), high=Math.max(a,b)
    let j=head[low]
    while(j!==-1 && Math.abs(end[j])!==high){
      if(--budget<0) return
      j=next[j]
    }
    if(j!==-1) degree[j]=2
    else {
      end[used]=a===low ? -high : high
      degree[used]=1
      next[used]=head[low]
      head[low]=used++
    }
  }
  const outgoing=new Int32Array(count).fill(-1), incoming=new Int32Array(count)
  for(let i=0;i<count;i++) for(let j=head[i];j!==-1;j=next[j]){
    if(degree[j]!==1) continue
    const a=end[j]<0 ? -end[j] : i, b=end[j]<0 ? i : end[j]
    outgoing[a]=outgoing[a]===-1 ? b : -2
    incoming[b]++
  }
  return {outgoing,incoming}
}

function panels(mesh:T.BufferGeometry,support:Uint8Array,scale:number,faces:number[]) {
  const p=mesh.attributes.position, n=mesh.attributes.normal
  const edges=boundaries(mesh.index!,p.count)
  if(!edges) return
  const {outgoing,incoming}=edges
  const normal=new T.Vector3(), cross=new T.Vector3(), center=new T.Vector3()
  for(let i=0;i<p.count;i++){
    if(outgoing[i]<0) continue
    const ring:number[]=[]
    let j=i
    while(j>=0 && incoming[j]===1 && outgoing[j]>=0){
      if(ring.length<=96) ring.push(j)
      const following=outgoing[j]
      outgoing[j]=-1
      j=following
    }
    if(j!==i || ring.length<6 || ring.length>96) continue
    if(ring.filter(k=>support[k]===2).length<.55*ring.length) continue
    const points=ring.map(k=>new T.Vector3().fromBufferAttribute(p,k).divideScalar(scale))
    const size=new T.Box3().setFromPoints(points).getSize(new T.Vector3())
    if(size.length()>.41 || size.y<.025 || points.some(q=>q.y<.08)) continue
    center.set(0,0,0)
    for(const q of points) center.add(q)
    center.divideScalar(points.length)
    for(const q of points) q.sub(center)
    normal.set(0,0,0)
    points.forEach((q,k)=>normal.add(cross.crossVectors(q,points[(k+1)%points.length])))
    const area=normal.length()*.5
    if(!(area>.0003 && area<.075) || Math.abs(normal.normalize().y)>.45) continue
    if(points.some(q=>Math.abs(normal.dot(q))>.035)) continue
    const agree=ring.filter(k=>support[k] && cross.fromBufferAttribute(n,k).dot(normal)>.62)
    if(agree.length<ring.length*.7) continue
    // Keep the measured rim (including concavities), reject folds and
    // contours whose projection cannot be triangulated without overlap.
    const u=new T.Vector3(normal.z,0,-normal.x).normalize()
    const v=new T.Vector3().crossVectors(normal,u)
    const contour=points.map(q=>new T.Vector2(q.dot(u),q.dot(v)))
    const tri=T.ShapeUtils.triangulateShape(contour,[])
    if(tri.length!==ring.length-2) continue
    const total=tri.reduce((sum,ids)=>sum+Math.abs(T.ShapeUtils.area(ids.map(k=>contour[k]))),0)
    if(Math.abs(total-area)>area*.0001) continue
    for(const [a,b,c] of tri) faces.push(ring[a],ring[b],ring[c])
    if(faces.length>90_000) return
  }
}

// Sparse downward-facing samples on the upper slab. Work in metres so
// calibrating a scene does not change which gaps qualify.
function ceiling(mesh:T.BufferGeometry,support:Uint8Array,size:Vec3,scale:number,
  add:(x:number,y:number,z:number,ids:number[],weights:number[])=>number,faces:number[],seams:number[]) {
  const [width,height,depth]=size.map(d=>d/scale)
  const low=Math.max(1.96,height*.78)
  if(height<low || height>10 || Math.max(width,depth)>14) return
  const step=.045, radius=.62
  const cols=Math.ceil(width/step)+3, rows=Math.ceil(depth/step)+3
  const ox=Math.floor(cols/2), oz=Math.floor(rows/2)
  const p=mesh.attributes.position, n=mesh.attributes.normal
  const sample=new Int32Array(cols*rows).fill(-1)
  const quality=new Float32Array(sample.length)
  const left=new Int32Array(rows).fill(cols),right=new Int32Array(rows)
  const front=new Int32Array(cols).fill(rows),back=new Int32Array(cols)
  let count=0
  for(let j=0;j<p.count;j++){
    if(!support[j] || n.getY(j)>-.68 || p.getY(j)/scale<low || p.getY(j)/scale>height+.04) continue
    const x=Math.round(p.getX(j)/scale/step)+ox, z=Math.round(p.getZ(j)/scale/step)+oz
    if(x<1 || x>=cols-1 || z<1 || z>=rows-1) continue
    const k=z*cols+x
    const score=-n.getY(j)*support[j]
    if(score>quality[k]){
      if(sample[k]===-1) count++
      quality[k]=score
      sample[k]=j
      for(let t=-1;t<=1;t++){
        left[z+t]=Math.min(left[z+t],x)
        right[z+t]=Math.max(right[z+t],x)
        front[x+t]=Math.min(front[x+t],z)
        back[x+t]=Math.max(back[x+t],z)
      }
    }
  }
  if(count*step*step<.35) return
  // Nearest original point in each compass sector. Bound the radius and
  // reject gaps open to one side or crossing steps between ceiling levels.
  const offsets:{x:number;z:number;sector:number;d:number}[]=[]
  const reach=Math.floor(radius/step)
  for(let z=-reach;z<=reach;z++) for(let x=-reach;x<=reach;x++){
    const d=Math.hypot(x,z)*step
    if(d>0 && d<=radius) offsets.push({x,z,d,sector:Math.round(Math.atan2(z,x)*4/Math.PI)&7})
  }
  offsets.sort((a,b)=>a.d-b.d)
  const index=new Int32Array(sample.length).fill(-1)
  const levels=new Float32Array(sample.length)
  const local:number[]=[], weights:number[]=[]
  const emit=(a:number,b:number,c:number)=>{
    if(index[a]<0 || index[b]<0 || index[c]<0) return
    const span=Math.max(levels[a],levels[b],levels[c])-Math.min(levels[a],levels[b],levels[c])
    // Three observed neighbours can still leave a sub-cell slit when
    // viewed obliquely. Reuse their colours without sampling more photos.
    const measured=sample[a]>=0 && sample[b]>=0 && sample[c]>=0
    if(span<.07) (measured?seams:faces).push(index[a],index[b],index[c])
  }
  let budget=16_000_000
  for(let z=0;z<rows;z++) for(let x=0;x<cols;x++){
    const i=z*cols+x
    local.length=weights.length=0
    if(sample[i]!==-1) {
      local.push(sample[i])
      weights.push(1)
      levels[i]=p.getY(sample[i])/scale
    } else {
      // Diagonal votes can surround the closed end of a narrow notch.
      // Require measured support on both sides of each grid axis as well.
      if(x<=left[z] || x>=right[z] || z<=front[x] || z>=back[x]) continue
      let bits=0, top=-Infinity, bottom=Infinity, sum=0, y=0, multi=0
      for(const delta of offsets){
        if(--budget<0) return
        const flag=1<<delta.sector
        if(bits&flag) continue
        const a=x+delta.x, b=z+delta.z
        if(a<0 || a>=cols || b<0 || b>=rows) continue
        const j=sample[b*cols+a]
        if(j<0) continue
        bits|=flag
        const h=p.getY(j)/scale
        top=Math.max(top,h)
        bottom=Math.min(bottom,h)
        if(top-bottom>.15) break
        const w=1/(delta.d*delta.d+.001)
        y+=w*h
        sum+=w
        local.push(j)
        weights.push(w)
        if(support[j]===2) multi++
        if(bits===255) break
      }
      // Two adjacent empty sectors can point into a doorway or off the
      // edge of the room. Do not extend a line of samples into open space.
      if(top-bottom>.15 || multi<3 || local.length<6 || ((bits|(bits<<1)|(bits>>7))&255)!==255) continue
      levels[i]=y/sum
      for(let k=0;k<weights.length;k++) weights[k]/=sum
    }
    index[i]=add((x-ox)*step*scale,levels[i]*scale,(z-oz)*step*scale,local,weights)
  }
  for(let z=1;z<rows;z++) for(let x=1;x<cols;x++){
    const i=z*cols+x
    emit(i-cols-1,i-cols,i-1)
    emit(i,i-1,i-cols)
  }
}

// Resolve colour detail inside a panel. Bisect the same long edge on
// both sides, sharing its midpoint, without ever moving a rim vertex.
function subdivide(xyz:number[],rgb:number[],corrected:number[],ids:number[],scale:number) {
  const cache=new Map<number,number>(), faces:number[]=[]
  function split(a:number,b:number,c:number) {
    const distance=(i:number,j:number)=>(xyz[i*3]-xyz[j*3])**2+
      (xyz[i*3+1]-xyz[j*3+1])**2+(xyz[i*3+2]-xyz[j*3+2])**2
    const ab=distance(a,b),bc=distance(b,c),ca=distance(c,a)
    if(Math.max(ab,bc,ca)<=(.016*scale)**2 || cache.size>=65000){
      faces.push(a,b,c)
      return
    }
    if(bc>ab && bc>=ca) [a,b,c]=[b,c,a]
    else if(ca>ab) [a,b,c]=[c,a,b]
    const key=Math.min(a,b)*1_000_000+Math.max(a,b)
    let m=cache.get(key)
    if(m===undefined){
      m=xyz.length/3
      cache.set(key,m)
      for(const array of [xyz,rgb]) for(let k=0;k<3;k++) array.push((array[3*a+k]+array[3*b+k])*.5)
      if(corrected.length) {
        const u=corrected[4*a+3],v=corrected[4*b+3]
        for(let k=0;k<3;k++) corrected.push((corrected[4*a+k]*u+corrected[4*b+k]*v)/(u+v || 1))
        corrected.push((u+v)*.5)
      }
    }
    split(a,m,c)
    split(m,b,c)
  }
  for(let i=0;i<ids.length;i+=3) split(ids[i],ids[i+1],ids[i+2])
  return faces
}

export function rimGeometry(mesh:T.BufferGeometry,support:Uint8Array|undefined,size:Vec3,scale:number) {
  const {position:p,normal:n,color:c,surveyColor:survey}=mesh.attributes
  if(!mesh.index || !p || !c || !n || c.count!==p.count || n.count!==p.count ||
      !support || support.length!==p.count || mesh.userData.scanSurface || mesh.index.count>3_600_000 ||
      p.count>1_200_000 || !Number.isFinite(scale) || scale<=0 || size.some(d=>!(d>0 && Number.isFinite(d)))) return
  const xyz:number[]=[], rgb:number[]=[], corrected:number[]=[], faces:number[]=[]
  const add=(x:number,y:number,z:number,ids:number[],weights:number[])=>{
    xyz.push(x,y,z)
    let r=0,g=0,b=0,red=0,green=0,blue=0,confidence=0
    for(let i=0;i<ids.length;i++){
      const id=ids[i], w=weights[i]
      r+=w*c.getX(id)
      g+=w*c.getY(id)
      b+=w*c.getZ(id)
      if(survey){
        const a=w*survey.getW(id)
        confidence+=a
        red+=a*survey.getX(id)
        green+=a*survey.getY(id)
        blue+=a*survey.getZ(id)
      }
    }
    rgb.push(r,g,b)
    if(survey){
      const d=confidence || 1
      corrected.push(red/d,green/d,blue/d,confidence)
    }
    return xyz.length/3-1
  }
  const ids:number[]=[]
  panels(mesh,support,scale,ids)
  const mapped=new Map<number,number>()
  for(const id of ids){
    if(!mapped.has(id)) mapped.set(id,add(p.getX(id),p.getY(id),p.getZ(id),[id],[1]))
    faces.push(mapped.get(id)!)
  }
  const triangles=subdivide(xyz,rgb,corrected,faces,scale)
  const panelCount=triangles.length/3
  const seams:number[]=[]
  ceiling(mesh,support,size,scale,add,triangles,seams)
  if(!triangles.length && !seams.length) return
  // Keep fill vertices first. Purely measured seams do not need a new
  // projection, even if they share one endpoint with a larger patch.
  const compact=new Int32Array(xyz.length/3).fill(-1)
  for(const j of triangles) compact[j]=0
  let samples=0
  for(let j=0;j<compact.length;j++) if(compact[j]===0) compact[j]=samples++
  let count=samples
  for(const j of seams) if(compact[j]<0) compact[j]=count++
  const result=new T.BufferGeometry()
  const copy=(name:string,data:number[],width:number)=>{
    const values=new Float32Array(count*width)
    for(let i=0;i<compact.length;i++) if(compact[i]>=0){
      for(let j=0;j<width;j++) values[compact[i]*width+j]=data[i*width+j]
    }
    result.setAttribute(name,new T.BufferAttribute(values,width))
  }
  copy('position',xyz,3)
  copy('color',rgb,3)
  if(survey) copy('surveyColor',corrected,4)
  result.setIndex(triangles.concat(seams).map(j=>compact[j]))
  result.computeVertexNormals()
  result.userData.samples=samples
  result.userData.panelCount=panelCount
  if(survey && panelCount) result.userData.fade=panelFade(result,scale)
  return result
}

// Keep the panel's exact edge colours. Bring in nearby photos gradually
// over the first two centimetres, leaving details farther inside intact.
function panelFade(geometry:T.BufferGeometry,scale:number) {
  const p=geometry.attributes.position
  const ids=geometry.index!.array.subarray(0,geometry.userData.panelCount*3)
  const edges=boundaries(new T.BufferAttribute(ids,1),p.count)
  if(!edges) return
  const fade=new Float32Array(p.count).fill(1)
  for(let j=0;j<p.count;j++) if(edges.outgoing[j]>=0) fade[j]=0
  const a=new T.Vector3(), b=new T.Vector3()
  for(let pass=0;pass<4;pass++) for(let j=0;j<ids.length;j++){
    const u=ids[j], v=ids[j%3===2?j-2:j+1]
    if(fade[u]===fade[v]) continue
    const d=a.fromBufferAttribute(p,u).distanceTo(b.fromBufferAttribute(p,v))/(.021*scale)
    fade[u]=Math.min(fade[u],fade[v]+d)
    fade[v]=Math.min(fade[v],fade[u]+d)
  }
  return fade
}
