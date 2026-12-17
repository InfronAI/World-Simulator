import type { Landmark, Vec3 } from './scene'
import { revise, type Timeline } from './project'

type Point = [number,number]

function project([x,z]:Point, yaw:number):Point {
  const c=Math.cos(yaw),s=Math.sin(yaw)
  return [x*c-z*s,x*s+z*c]
}
function extent(points:Point[],yaw:number) {
  const local=points.map(p=>project(p,yaw))
  const xs=local.map(p=>p[0]),zs=local.map(p=>p[1])
  const x=Math.min(...xs),z=Math.min(...zs)
  const width=Math.max(...xs)-x,depth=Math.max(...zs)-z
  return {width,depth,yaw,area:width*depth,center:project([x+width/2,z+depth/2],-yaw)}
}
function footprint(box:Landmark):Point[] {
  const [x,,z]=box.center,w=box.size[0]/2,d=box.size[2]/2
  return ([[-w,-d],[w,-d],[w,d],[-w,d]] as Point[]).map(p=>{
    const [a,b]=project(p,-box.yaw)
    return [a+x,b+z]
  })
}
export const category=(o:Landmark)=>o.name.replace(/\s+\d+$/,'').trim()
const bottom=(o:Landmark)=>o.center[1]-o.size[1]/2
const top=(o:Landmark)=>o.center[1]+o.size[1]/2

// Separating axes of the two horizontal rectangles, plus the vertical
// interval. A suggestion never changes the user's labels without review.
function neighbours(a:Landmark,b:Landmark) {
  if (Math.max(bottom(a),bottom(b))-Math.min(top(a),top(b))>.08) return false
  const gap=Math.min(.20,.25*Math.max(...a.size,...b.size))
  for(const yaw of [a.yaw,b.yaw]) {
    const left=extent(footprint(a),yaw),right=extent(footprint(b),yaw)
    const [x,z]=project([a.center[0]-b.center[0],a.center[2]-b.center[2]],yaw)
    if (Math.abs(x)>(left.width+right.width)/2+gap ||
        Math.abs(z)>(left.depth+right.depth)/2+gap) return false
  }
  return true
}

export function suggestions(objects:Landmark[]) {
  const remaining=new Set(objects.filter(o=>o.inferred && !o.kind))
  const result:Landmark[][]=[]
  for (const item of remaining) {
    remaining.delete(item)
    const group=[item]
    for (const a of group) for(const b of remaining) {
      if(a.zone!==b.zone) continue
      if(category(b)!==category(item) || !neighbours(a,b)) continue
      remaining.delete(b)
      group.push(b)
    }
    if(group.length>1) result.push(group)
  }
  return result
}

export function envelope(items:Landmark[]) {
  if(items.length<2) throw Error('Please select at least two labels.')
  const points=items.flatMap(footprint)
  const angles=new Set(items.map(o=>o.yaw))
  const box=[...angles].map(yaw=>extent(points,yaw)).sort((a,b)=>a.area-b.area)[0]
  const low=Math.min(...items.map(bottom)),high=Math.max(...items.map(top))
  const center:Vec3=[box.center[0],(low+high)/2,box.center[1]]
  const size:Vec3=[box.width,high-low,box.depth]
  return {center,size,yaw:box.yaw}
}

export function mergeCandidates(timeline:Timeline,ids:string[],photo:string,name:string):Timeline {
  const {objects}=timeline.revisions[timeline.cursor]
  const picked=objects.filter(o=>ids.includes(o.id))
  const reference=picked.find(o=>o.id===photo)
  if(!reference || picked.length!==ids.length || picked.some(o=>!o.inferred || o.kind || category(o)!==category(reference))) {
    throw Error('Please re-select the identification candidate for the same category.')
  }
  const title=name.trim()
  if(!title || title.length>48) throw Error('Please fill in no more 48 Name of word.')
  const box=envelope(picked)
  if(box.size.some(n=>!Number.isFinite(n)||n<=0||n>=100)) throw Error('The labels are too wide. Please re-select.')
  const terms=[...new Set(picked.flatMap(item=>[item.name,...item.terms.split(/\s+/)]))].join(' ').slice(0,512)
  // The union box is still an estimate. Do not inflate view counts or
  // automatically introduce a new collision volume in the planner.
  const merged={...reference,...box,terms,name:title,pinned:picked.some(o=>o.pinned),frame:'',views:undefined,confidence:undefined}
  return revise(timeline,'Merge '+picked.length+' labels · '+title,{objects:objects.flatMap(o=>
    o.id===photo?[merged]:ids.includes(o.id)?[]:[o])})
}
