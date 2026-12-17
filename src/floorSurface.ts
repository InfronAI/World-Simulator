import * as T from 'three'

// A temporary XZ projection used only by the viewer. Keep measured and
// inferred samples separate even when both surfaces cover the same cell.
const measured=1, preview=2, seam=3
interface Raster {
  cols:number
  rows:number
  step:number
  kind:Uint8Array
  height:Float32Array
  rgb:Float32Array
}

function project(grid:Raster, mesh:T.BufferGeometry, source:number, scale:number) {
  const {cols,rows,step,kind,height,rgb}=grid
  const p=mesh.getAttribute('position'), color=mesh.getAttribute('color'), ids=mesh.index
  if (!ids || !p || !color || p.count!==color.count) return false
  // Bound the work for models with many overlapping or very long triangles.
  let budget=12_000_000
  const low=-.10*scale, high=(source===measured ? .075 : .035)*scale
  for (let i=0;i<ids.count;i+=3) {
    const a=ids.getX(i), b=ids.getX(i+1), c=ids.getX(i+2)
    const y=p.getY(a), by=p.getY(b), cy=p.getY(c)
    if (Math.min(y,by,cy)<low || Math.max(y,by,cy)>high) continue
    const x=p.getX(a), z=p.getZ(a)
    const bx=p.getX(b)-x, bz=p.getZ(b)-z, cx=p.getX(c)-x, cz=p.getZ(c)-z
    const normalY=bz*cx-bx*cz
    const nx=(by-y)*cz-bz*(cy-y), nz=bx*(cy-y)-(by-y)*cx
    // No undersides, skirting boards or steep slivers at the foot of a wall.
    if (!(normalY>0 && normalY*normalY>=nx*nx+nz*nz)) continue
    const u=(cols-1)/2+x/step, v=(rows-1)/2+z/step
    const left=Math.max(0,Math.ceil(u+Math.min(0,bx,cx)/step))
    const right=Math.min(cols-1,Math.floor(u+Math.max(0,bx,cx)/step))
    const near=Math.max(0,Math.ceil(v+Math.min(0,bz,cz)/step))
    const far=Math.min(rows-1,Math.floor(v+Math.max(0,bz,cz)/step))
    if (right<left || far<near) continue
    budget-=(right-left+1)*(far-near+1)
    if (budget<0) return false
    for (let j=near;j<=far;j++) for (let k=left;k<=right;k++) {
      const id=j*cols+k
      if (source===preview && kind[id]===measured) continue
      const dx=(k-u)*step, dz=(j-v)*step
      const w1=(dz*cx-dx*cz)/normalY, w2=(dx*bz-dz*bx)/normalY, w0=1-w1-w2
      if (Math.min(w0,w1,w2)<-1e-6) continue
      const level=y*w0+by*w1+cy*w2
      if (kind[id] && height[id]>=level) continue
      height[id]=level
      kind[id]=source
      rgb[3*id]=color.getX(a)*w0+color.getX(b)*w1+color.getX(c)*w2
      rgb[3*id+1]=color.getY(a)*w0+color.getY(b)*w1+color.getY(c)*w2
      rgb[3*id+2]=color.getZ(a)*w0+color.getZ(b)*w1+color.getZ(c)*w2
    }
  }
  return true
}

// Trace the whole void first, including diagonal exits. A notch open to the
// outside, or the narrow end of a large hole, must stay open. Newly inferred
// colours never become evidence for extending the next patch.
function bridge(grid:Raster,scale:number) {
  const {cols,step,kind,height,rgb}=grid
  const visited=new Uint8Array(kind.length), queue=new Int32Array(kind.length)
  const axes=[1,cols,cols-1,cols+1]
  const neighbors=axes.flatMap(axis=>[axis,-axis])
  const limit=Math.floor(.16*scale/step)
  function reach(k:number,delta:number) {
    for (let n=1;n<limit;n++) {
      const source=kind[k+n*delta]
      if (source===measured || source===preview) return n
    }
    return Infinity
  }
  let filled=0
  for (let start=0;start<kind.length;start++) {
    if (kind[start] || visited[start]) continue
    visited[start]=1
    queue[0]=start
    let count=1, open=false
    for (let i=0;i<count;i++) {
      const k=queue[i], x=k%cols
      if (!x || x===cols-1 || k<cols || k>=kind.length-cols) {
        open=true
        continue
      }
      for (const d of neighbors) {
        const next=k+d
        if (visited[next] || kind[next]) continue
        visited[next]=1
        queue[count++]=next
      }
    }
    if (open || count*step*step>.06*scale*scale) continue
    for (let i=0;i<count;i++) {
      const k=queue[i]
      let pairs=0, low=Infinity, high=-Infinity, y=0, r=0, g=0, b=0, weight=0
      let anchored=false
      for (const axis of axes) {
        const stride=axis===1 || axis===cols?step:step*Math.SQRT2
        const a=reach(k,-axis), beyond=reach(k,axis)
        if ((a+beyond)*stride>.16*scale) continue
        pairs++
        const left=k-a*axis, right=k+beyond*axis
        low=Math.min(low,height[left],height[right])
        high=Math.max(high,height[left],height[right])
        for (const endpoint of [left,right]) {
          if (kind[endpoint]===measured) anchored=true
          const w=1/((endpoint===left?a:beyond)*stride)
          y+=height[endpoint]*w
          r+=rgb[endpoint*3]*w
          g+=rgb[endpoint*3+1]*w
          b+=rgb[endpoint*3+2]*w
          weight+=w
        }
      }
      if (!anchored || pairs<2 || high-low>.055*scale) continue
      kind[k]=seam
      height[k]=y/weight
      rgb[k*3]=r/weight
      rgb[k*3+1]=g/weight
      rgb[k*3+2]=b/weight
      filled++
    }
  }
  return filled
}

// Join only cell centres either side of the measured/preview boundary or
// inside an accepted gap. This covers cracks visible from an oblique view
// even when the two layers meet in plan but differ by a few cm in height.
function strips(grid:Raster,scale:number) {
  const {cols,rows,step,kind,height,rgb}=grid
  const ids=new Int32Array(kind.length).fill(-1)
  const xyz:number[]=[], colors:number[]=[], triangles:number[]=[]
  function corner(i:number) {
    if (ids[i]<0) {
      ids[i]=xyz.length/3
      xyz.push((i%cols-(cols-1)/2)*step,height[i],(Math.floor(i/cols)-(rows-1)/2)*step)
      colors.push(rgb[3*i],rgb[3*i+1],rgb[3*i+2])
    }
    return ids[i]
  }
  function triangle(a:number,b:number,c:number) {
    if (!kind[a] || !kind[b] || !kind[c]) return
    if (kind[a]!==seam && kind[a]===kind[b] && kind[a]===kind[c]) return
    if (Math.max(height[a],height[b],height[c])-Math.min(height[a],height[b],height[c])>.055*scale) return
    triangles.push(corner(a),corner(b),corner(c))
  }
  for (let z=0;z<rows-1;z++) for (let x=0;x<cols-1;x++) {
    const k=z*cols+x
    triangle(k,k+cols,k+1)
    triangle(k+1,k+cols,k+cols+1)
  }
  if (!triangles.length) return
  const geometry=new T.BufferGeometry()
  geometry.setAttribute('position',new T.Float32BufferAttribute(xyz,3))
  geometry.setAttribute('color',new T.Float32BufferAttribute(colors,3))
  geometry.setIndex(triangles)
  geometry.computeVertexNormals()
  return geometry
}

// Successive box filters approximate a soft contact shadow. The channels
// let "hide estimates" remove the preview's shadow at the same time.
function shadows(grid:Raster,scale:number) {
  const {cols,rows,step,kind}=grid
  const image=new Uint8Array(2*kind.length)
  const pixels=new Float32Array(kind.length), scratch=new Float32Array(kind.length)
  const radius=Math.max(1,Math.round(.095*scale/step))
  function pass(input:Float32Array,output:Float32Array,length:number,lines:number,advance:number,stride:number) {
    for (let line=0;line<lines;line++) {
      const first=line*advance
      let sum=0
      for (let i=-radius;i<length;i++) {
        if (i+radius<length) sum+=input[first+(i+radius)*stride]
        if (i>radius) sum-=input[first+(i-radius-1)*stride]
        if (i>=0) output[first+i*stride]=sum/(2*radius+1)
      }
    }
  }
  for (let c=0;c<2;c++) {
    for (let i=0;i<kind.length;i++) pixels[i]=kind[i]===measured || (c && kind[i])?255:0
    for (let i=0;i<3;i++) {
      pass(pixels,scratch,cols,rows,cols,1)
      pass(scratch,pixels,rows,cols,1,cols)
    }
    for (let i=0;i<kind.length;i++) image[2*i+c]=Math.round(pixels[i])
  }
  return {image,cols,rows,step}
}

export function floorSurface(width:number,depth:number,scale:number,mesh:T.BufferGeometry,estimate?:T.BufferGeometry) {
  if (![width,depth,scale].every(n=>Number.isFinite(n) && n>0)) return
  const step=Math.max(.018*scale, Math.max(width,depth)/384)
  const pad=2+Math.ceil(.36*scale/step)
  const cols=Math.ceil(width/step)+2*pad, rows=Math.ceil(depth/step)+2*pad
  const n=cols*rows
  const grid:Raster={cols,rows,step,kind:new Uint8Array(n),height:new Float32Array(n),rgb:new Float32Array(3*n)}
  if (!project(grid,mesh,measured,scale)) return
  const observed=grid.kind.reduce((count,v)=>count+Number(!!v),0)
  if (observed*step*step<.15*scale*scale) return
  if (estimate && !project(grid,estimate,preview,scale)) return
  // At lower resolution keep the shadow, but don't bridge unresolved edges.
  const refine=!!estimate && step<=.03*scale && grid.kind.includes(preview)
  const filled=refine?bridge(grid,scale):0
  const geometry=refine?strips(grid,scale):undefined
  return {shadow:shadows(grid,scale),geometry,observed,filled}
}
