import type { Vec3 } from './scene'

type XY = [number, number]
export interface Segment {
  start:XY
  end:XY
  length:number
  axis:0|1
  kind:'wall'|'upright'|'opening'|'raised'
  // Vertical occupancy in 10 cm bins along the selected segment.
  profile:number[]
  crossings:number[]
  frames:number[]
  joined?:boolean
}
export interface Plan {
  project:(p:Vec3)=>XY
  world:(point:XY,height:number)=>Vec3
  angle:number
  directions:number[]
  width:number
  depth:number
  step:number
  areas:[string,string,string]
  walls:Segment[]
  openings:Segment[]
  floor:number
}

export interface SurveyOptions {
  support?:Uint8Array
  paths?:Vec3[][]
  witnesses?:(a:Vec3,b:Vec3)=>number[]
}

export function spanEstimate(plan:Pick<Plan,'world'>,line:Segment) {
  const h=line.kind==='raised'?1.4:1.1
  return {start:plan.world(line.start,h),end:plan.world(line.end,h),estimate:line.kind}
}
// Four times the bearing makes opposite and perpendicular normals vote for
// the same pair of axes. A weak vote leaves the original XZ axes untouched.
export function wallAngle(xyz:Float32Array, normals:Float32Array) {
  let a=0,b=0,count=0
  for(let i=0;i<xyz.length;i+=3) {
    if (xyz[i+1]<.55 || xyz[i+1]>2.35 || Math.abs(normals[i+1])>.25) continue
    const x=normals[i], z=normals[i+2]
    if(x*x+z*z<.8) continue
    const u=x*x-z*z,v=2*x*z
    a+=u*u-v*v;b+=2*u*v;count++
  }
  return count>=30 && Math.hypot(a,b)>.23*count ? Math.atan2(b,a)/4 : 0
}

function levels(bits:number) {
  let n=0
  for(let k=bits;k;k &= k-1) n++
  return n
}

function wallLike(bits:number) {
  return (bits&0x3fc)!==0 && (bits&0xff8000)!==0 && levels(bits&0xfffffc)>=8
}

// A single orthogonal frame can split a diagonal wall into many short steps.
// Look for separate modes of observed vertical normals, modulo a quarter turn.
function directions(xyz:Float32Array,normals:Float32Array,support?:Uint8Array) {
  const votes=new Uint32Array(90), dx=new Float64Array(90), dz=new Float64Array(90)
  let total=0
  for (let i=0;i<xyz.length;i+=3) {
    if (support && !support[i/3] || xyz[i+1]<.28 || xyz[i+1]>2.7 || Math.abs(normals[i+1])>.32) continue
    const x=normals[i],z=normals[i+2]
    if (x*x+z*z<.8) continue
    const bin=(Math.round(Math.atan2(z,x)*180/Math.PI)+180)%90
    const u=x*x-z*z, v=2*x*z
    dx[bin]+=u*u-v*v
    dz[bin]+=2*u*v
    votes[bin]++
    total++
  }
  const fallback=()=>[wallAngle(xyz,normals)]
  if (total<30) return fallback()
  const peaks=Array.from(votes,(_,i)=>{
    let score=0,x=0,z=0
    for (let j=-6;j<=6;j++) {
      const k=(i+j+90)%90, weight=7-Math.abs(j)
      score+=weight*votes[k]
      x+=weight*dx[k]
      z+=weight*dz[k]
    }
    return {i,score,angle:Math.atan2(z,x)/4}
  })
  const axes:number[]=[]
  const best=Math.max(...peaks.map(p=>p.score))
  for (const p of [...peaks].sort((a,b)=>b.score-a.score)) {
    if (p.score<Math.max(.42*best,1.28*49*total/90,30*7)) break
    if (peaks.some(q=>q.score>p.score && Math.min(Math.abs(q.i-p.i),90-Math.abs(q.i-p.i))<=8)) continue
    if (axes.every(a=>Math.abs(Math.cos(2*(a-p.angle)))<.84)) axes.push(p.angle)
    if (axes.length>=3) break
  }
  return axes.length ? axes : fallback()
}

function raster(xyz:Float32Array,normals:Float32Array,angle:number,support?:Uint8Array) {
  const c=Math.cos(angle),s=Math.sin(angle)
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity
  for(let i=0;i<xyz.length;i+=3) {
    const x=xyz[i]*c+xyz[i+2]*s,z=xyz[i+2]*c-xyz[i]*s
    left=Math.min(left,x);right=Math.max(right,x)
    top=Math.min(top,z);bottom=Math.max(bottom,z)
  }
  if(!Number.isFinite(left+top+right+bottom)) throw Error('The grid lacks valid coordinates')
  const step=Math.max(.05,Math.max(right-left,bottom-top)/480)
  const w=Math.floor((right-left)/step)+1,h=Math.floor((bottom-top)/step)+1
  const project=([x,,z]:Vec3):XY=>[x*c+z*s-left,z*c-x*s-top]
  const world=([u,v]:XY,y:number):Vec3=>[(u+left)*c-(v+top)*s,y,(u+left)*s+(v+top)*c]
  const heights=new Uint32Array(w*h), ground=new Uint8Array(w*h)
  const aligned=[new Uint32Array(w*h),new Uint32Array(w*h)]
  const caps=new Uint32Array(w*h)
  for(let i=0;i<xyz.length;i+=3) {
    if (support && !support[i/3]) continue
    const x=xyz[i],z=xyz[i+2],y=xyz[i+1]
    const j=Math.floor((x*c+z*s-left)/step)+w*Math.floor((z*c-x*s-top)/step)
    if (y>=-.15 && y<.115) ground[j]=1
    if (y<.115 || y>=3.2) continue
    const bit=1<<Math.floor(y*10)
    heights[j]|=bit
    const a=normals[i],b=normals[i+2]
    if (Math.abs(normals[i+1])<.38) {
      if (Math.abs(b*c-a*s)>.91) aligned[0][j]|=bit
      if (Math.abs(a*c+b*s)>.91) aligned[1][j]|=bit
    } else if (normals[i+1]>.86 && y>=1.3 && y<2.4) caps[j]|=bit
  }
  return {project,world,w,h,step,ground,heights,aligned,caps}
}
type Raster=ReturnType<typeof raster>

// Require a continuous acquisition on both sides of the actual span. Never
// join different runs or count a camera merely bobbing on the threshold.
function crossed(paths:XY[][],start:number,end:number,line:number) {
  const runs:number[]=[]
  paths.forEach((path,run)=>{
    let side=0
    let previous:XY|undefined
    for(const point of path) {
      const [u,v]=point
      if (previous && Math.hypot(u-previous[0],v-previous[1])>.65) side=0
      previous=point
      if (u<start+.08 || u>end-.08 || Math.abs(v-line)>.8) {side=0;continue}
      if (Math.abs(v-line)<.18) continue
      const next=Math.sign(v-line)
      if (side && side!==next) {runs.push(run);break}
      side=next
    }
  })
  return runs
}

function detect(grid:Raster,base:Raster,{paths=[],witnesses}:SurveyOptions) {
  const {w,h,step,heights,ground,aligned,caps}=grid
  const walls:Segment[]=[],openings:Segment[]=[]
  const tracks=paths.map(path=>path.map(grid.project))
  for(const axis of [0,1] as const) {
    const u=axis===0?w:h, v=axis===0?h:w
    const index=(x:number,y:number)=>axis===0?x+w*y:y+w*x
    const point=(x:number,y:number):XY=>{
      const xy:XY=axis===0?[x*step,y*step]:[y*step,x*step]
      return grid===base?xy:base.project(grid.world(xy,0))
    }
    const routes=axis===0?tracks:tracks.map(track=>track.map(([x,y]):XY=>[y,x]))
    const candidates:{start:number;end:number;line:number;score:number}[]=[]
    const radius=Math.max(0,Math.floor(.07/step))
    function strip(x:number,y:number,field:Uint8Array|Uint32Array=heights) {
      let bits=0
      for(let j=Math.max(0,y-radius);j<=Math.min(v-1,y+radius);j++) bits|=field[index(x,j)]
      return bits
    }
    for(let y=0;y<v;y++) {
      let start=-1,end=0,hits=0,core=0,facing=0
      function close() {
        if(start>=0 && (end-start)*step>=.65 && hits>=(end-start)*.7 && core>hits && facing>=hits*.48) {
          candidates.push({start,end,line:y,score:hits+core*.04+facing*.4})
        }
        start=-1;hits=core=facing=0
      }
      for(let x=0;x<u;x++) {
        if (wallLike(strip(x,y))) {
          if(start<0) start=x
          end=x+1;hits++
          core+=levels(heights[index(x,y)])
          if (levels(strip(x,y,aligned[axis]))>=3) facing++
        } else if(start>=0 && (x-end+1)*step>.13) close()
      }
      close()
    }
    const retained:typeof candidates=[]
    for(const a of candidates.sort((x,y)=>y.score-x.score)) {
      if (retained.some(b=>Math.abs(b.line-a.line)*step<.20 &&
        Math.min(a.end,b.end)-Math.max(a.start,b.start)>.3*Math.min(a.end-a.start,b.end-b.start))) continue
      retained.push(a)
      if (retained.length>=80) break
    }
    function segment(start:number,end:number,line:number,kind:Segment['kind']):Segment {
      return {start:point(start,line+.5),end:point(end,line+.5),length:(end-start)*step,kind,axis,crossings:[],frames:[],
        profile:Array.from({length:end-start},(_,i)=>strip(start+i,line))}
    }
    function observe(line:Segment) {
      const {start,end}=spanEstimate(base,line)
      return witnesses?.(start,end)??[]
    }
    const structural:typeof retained=[]
    for(const a of retained) {
      let high=0,capped=0
      for(let x=a.start;x<a.end;x++) {
        const facing=strip(x,a.line,aligned[axis])
        if (facing & 0xfff80000) high++
        // A broad horizontal top below the ceiling suggests a cabinet.
        for (const direction of [-1,1]) {
          const offset=Math.max(1,Math.round(.12/step))*direction
          const bit=strip(x,a.line+offset,caps)
          if (bit && (bit & strip(x,a.line+2*offset,caps)) && Math.clz32(facing)>=Math.clz32(bit)) {
            capped++
            break
          }
        }
      }
      const solid=high>=.5*(a.end-a.start) && capped<.4*(a.end-a.start)
      walls.push(segment(a.start,a.end,a.line,solid?'wall':'upright'))
      if (!solid) continue
      structural.push(a)
      // A sill separates a raised gap from a floor-level opening. Require
      // observed sides and a lintel as well as two independent sightlines.
      if (!witnesses) continue
      let start=a.start
      for (let x=a.start;x<=a.end;x++) {
        const face=x<a.end?strip(x,a.line,aligned[axis]):0
        const gap=levels(face&0x1fc)>=4 && levels(face&0xfffc0000)>=2 && !(strip(x,a.line)&0x3f800)
        if (gap) continue
        if ((x-start)*step>=.5 && start>a.start && x<a.end &&
          levels(strip(start-1,a.line,aligned[axis])&0x3f800)>=3 && levels(face&0x3f800)>=3) {
          const opening=segment(start,x,a.line,'raised')
          opening.frames=observe(opening)
          if (opening.frames.length>=2) openings.push(opening)
        }
        start=x+1
      }
    }

    // Scan both ends. The opposite jamb can terminate at a perpendicular
    // wall if a route passes through or multiple cameras see beyond it.
    for(const a of structural) for(const direction of [-1,1]) {
      const boundary=direction>0?a.end:a.start
      let x=direction>0?boundary:boundary-1
      while(x>=0 && x<u && Math.abs(x-boundary)*step<2 && !wallLike(strip(x,a.line))) x+=direction
      if(x<0 || x>=u || !wallLike(strip(x,a.line))) continue
      const start=direction>0?boundary:x+1, end=direction>0?x:boundary
      const n=end-start
      if(n*step<.65 || n*step>1.85) continue
      const opposite=structural.find(b=>b!==a && Math.abs(a.line-b.line)*step<=.12 &&
        Math.abs(x-(direction>0?b.start:b.end-1))*step<=.12)
      const line=opposite?Math.round((a.line+opposite.line)/2):a.line
      if(openings.some(o=>Math.hypot(o.start[0]-point(start,line+.5)[0],o.start[1]-point(start,line+.5)[1])<.18)) continue
      if (!opposite && levels(strip(x,line,aligned[1-axis]))<5) continue
      let feet=0,head=0,blocked=0,central=0,both=0
      const offset=Math.max(1,Math.round(.18/step))
      for(let j=start;j<end;j++) {
        const bits=strip(j,line)
        if(bits&0xfff00000) head++
        if(bits&0x3fff8) {
          blocked++
          if (Math.min(j-start,end-1-j)*step>=.15) central++
        }
        if(strip(j,line,ground)) feet++
        if(strip(j,line-offset,ground) && strip(j,line+offset,ground)) both++
      }
      // A jagged door frame may touch the outermost bins. The span is
      // measured between wall ends, not a guarantee of clear width.
      if(feet<.75*n || both<.6*n || head<.65*n || blocked>.15*n || central>.05*n) continue
      const door=segment(start,end,line,'opening')
      door.crossings=crossed(routes,start*step,end*step,(line+.5)*step)
      door.frames=observe(door)
      if (opposite || door.crossings.length || door.frames.length>=2) openings.push(door)
    }
  }
  return {walls,openings}
}

export function structure(xyz:Float32Array,normals:Float32Array,options:SurveyOptions={}):Plan {
  if(xyz.length!==normals.length || xyz.length%3 || options.support && options.support.length*3!==xyz.length)
    throw Error('The plan does not match the grid data')
  const axes=directions(xyz,normals,options.support)
  const base=raster(xyz,normals,axes[0],options.support)
  const {w,h,step,project,world,heights:levelsByCell,ground}=base
  const walls:Segment[]=[], openings:Segment[]=[]
  for(const angle of axes) {
    const grid=angle===axes[0]?base:raster(xyz,normals,angle,options.support)
    const result=detect(grid,base,options)
    walls.push(...result.walls)
    openings.push(...result.openings)
  }
  // Compact row paths keep the exported SVG editable, without a screenshot
  // or any embedded source photography.
  const paths:string[][]=[[],[],[]]
  let observed=0
  for(let j=0;j<h;j++) {
    let first=0,previous=-1
    for(let i=0;i<=w;i++) {
      const k=i+j*w
      const bits=levelsByCell[k]
      const value=i===w ? -1 : wallLike(bits) ? 2 : bits&0x3fffc ? 1 : ground[k] ? 0 : -1
      if(value===0) observed++
      if(value!==previous) {
        if(previous>=0) paths[previous].push('M'+first+' '+j+'h'+(i-first)+'v1H'+first+'Z')
        previous=value;first=i
      }
    }
  }
  return {project,world,angle:axes[0],directions:axes,width:w*step,depth:h*step,step,walls,openings,floor:observed*step*step,
    areas:[paths[0].join(''),paths[1].join(''),paths[2].join('')]}
}
