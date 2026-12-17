import { wallAngle } from './structure.ts'
import type { Vec3 } from './scene'

// Keep the same orbit across revisions even when a scan chooses a new overview.
// Angles are measured from +X toward +Z. Preserve the fitted elevation.
export function overviewDirection(direction:Vec3, azimuth?:string|null):Vec3 {
  if (!azimuth || !/^[+-]?\d{1,3}(?:\.\d+)?$/.test(azimuth) || Math.abs(Number(azimuth))>360) return direction
  const radians=Number(azimuth)*Math.PI/180
  const radius=Math.hypot(direction[0],direction[2])
  return [radius*Math.cos(radians),direction[1],radius*Math.sin(radians)]
}

export interface Section {
  height:number
  top:number
  sides:{direction:Vec3;extent:number;slope:number}[]
  foot:number
}

// Fit the cut to the scanned footprint rather than to an axis-aligned box.
// Include the preview in floor extents but never use it to infer a wall.
export function sectionBounds(xyz:Float32Array,normals:Float32Array,support:Uint8Array,
  height:number,scale:number,preview?:Float32Array,interior=false):Section|undefined {
  if (height<1.8*scale || xyz.length!==support.length*3 || xyz.length!==normals.length) return
  const angle=wallAngle(scale===1?xyz:xyz.map(x=>x/scale),normals)
  const x=Math.cos(angle), z=Math.sin(angle)
  const axes:Vec3[]=[[x,0,z],[-z,0,x],[-x,0,-z],[z,0,-x]]
  const sides=axes.map(direction=>{
    const [a,,b]=direction
    let extent=-Infinity
    const upper:number[]=[]
    for (let j=0;j<xyz.length;j+=3) {
      const d=xyz[j]*a+xyz[j+2]*b
      extent=Math.max(extent,d)
      if (support[j/3] && xyz[j+1]>.37*height && xyz[j+1]<.89*height) upper.push(d)
    }
    if (preview) for (let j=0;j<preview.length;j+=3) {
      extent=Math.max(extent,preview[j]*a+preview[j+2]*b)
    }
    upper.sort((a,b)=>a-b)
    // A refined scan may include a doorway beyond the near wall. Use the
    // dense inner band to open that wall while leaving the floor intact.
    const wall=upper.length>=100?upper[Math.floor(upper.length*(interior ? .87 : .975))]:extent
    // The tilted cut touches the outer bounds above the skirting board.
    const slope=interior ? Math.min(.74, (Math.max(0,extent-wall)+.34*scale)/(.37*height))
      : Math.min(.56, (Math.max(0,extent-wall)+.28*scale)/(.46*height))
    return {direction,extent,slope}
  })
  if (sides.some(s=>s.extent<.7*scale)) return
  const levels:number[]=[]
  for (let j=0;j<xyz.length;j+=3) {
    if (support[j/3] && normals[j+1]<-.65 && xyz[j+1]>.74*height) levels.push(xyz[j+1])
  }
  levels.sort((a,b)=>a-b)
  const ceiling=levels.length>100?levels[Math.floor(levels.length*.35)]-.08*scale:.85*height
  return {sides,height,top:Math.max(.76*height,Math.min(ceiling,(interior ? .78 : .91)*height)),foot:.20*scale}
}

function smooth(value:number) {
  const k=Math.min(1,Math.max(0,value))
  return k*k*(3-2*k)
}

// Plane equations use the renderer convention n·p + constant >= 0.
// A camera inside the room never cuts its surroundings.
export function sectionPlanes(room:Section,eye:Vec3,top=room.top) {
  const {height,foot,sides}=room
  const above=smooth((eye[1]-height)/(.48*height))
  const planes=sides.map(({direction:[x,,z],extent,slope})=>{
    const outside=smooth((eye[0]*x+eye[2]*z-extent)/(.68*height))
    const lean=slope*outside*above
    const norm=Math.hypot(1,lean)
    return [-x/norm,-lean/norm,-z/norm,lean>0?(extent+lean*foot)/norm:1000]
  })
  planes.push([0,-1,0,above>0?height+(top-height)*above:1000])
  return planes
}
