import type { BufferGeometry } from 'three'
import type { Vec3 } from './scene'

// Join two indexed, vertex-coloured scans. Split triangles at the actual
// seam, reusing the same intersection vertex for shared edges. No triangles
// span across missing data, and no floor is inferred along the opening.
export interface Half {
  geometry:BufferGeometry
  recovered?:Uint8Array
  gains?:number[]
  keep:(x:number,z:number)=>number
  map:(x:number,y:number,z:number)=>Vec3
}
export interface JoinedMesh { xyz:Float32Array; rgba:Uint8Array; index:Uint32Array }

export function joinMesh(halves:Half[]):JoinedMesh {
  let n=0,m=0
  const vertices=halves.reduce((a,b)=>a+b.geometry.attributes.position.count,0)
  const indices=halves.reduce((a,b)=>a+b.geometry.index!.count,0)
  let xyz=new Float32Array(3*vertices),rgba=new Uint8Array(4*vertices),index=new Uint32Array(indices)
  for(const {geometry,keep,map,recovered,gains} of halves) {
    const pos=geometry.attributes.position,color=geometry.attributes.color,ids=geometry.index!.array
    const signed=new Float64Array(pos.count),converted=new Int32Array(pos.count).fill(-1)
    const edges=new Map<number,number>()
    const start=m
    function add(a:number,b=a,t=0) {
      if(3*n===xyz.length) {
        const v=new Float32Array(xyz.length+3*32768),c=new Uint8Array(rgba.length+4*32768)
        v.set(xyz);c.set(rgba);xyz=v;rgba=c
      }
      const mix=(a:number,b:number)=>a+(b-a)*t
      const v=map(mix(pos.getX(a),pos.getX(b)),mix(pos.getY(a),pos.getY(b)),mix(pos.getZ(a),pos.getZ(b)))
      xyz.set(v,3*n)
      rgba[4*n]=Math.round(255*mix(color.getX(a),color.getX(b)))
      rgba[4*n+1]=Math.round(255*mix(color.getY(a),color.getY(b)))
      rgba[4*n+2]=Math.round(255*mix(color.getZ(a),color.getZ(b)))
      if(a===b && signed[a]<0 && gains) for(let k=0;k<3;k++)
        rgba[4*n+k]=Math.min(255,Math.round(gains[k]*rgba[4*n+k]))
      rgba[4*n+3]=255
      return n++
    }
    const point=(i:number)=>converted[i]<0?(converted[i]=add(i)):converted[i]
    function edge(a:number,b:number) {
      if(signed[a]===0) return point(a)
      if(signed[b]===0) return point(b)
      const key=Math.min(a,b)*pos.count+Math.max(a,b)
      let v=edges.get(key)
      if(v===undefined) {
        v=add(a,b,signed[a]/(signed[a]-signed[b]))
        edges.set(key,v)
      }
      return v
    }
    const face=(a:number,b:number,c:number)=>{
      if(a===b || a===c || b===c) return
      if(m===index.length) {
        const bigger=new Uint32Array(m+3*32768)
        bigger.set(index);index=bigger
      }
      index[m++]=a;index[m++]=b;index[m++]=c
    }
    for(let i=0;i<pos.count;i++) signed[i]=keep(pos.getX(i),pos.getZ(i))
    for(let i=0;i<ids.length;i+=3) {
      const a=ids[i],b=ids[i+1],c=ids[i+2]
      const count=Number(signed[a]>=0)+Number(signed[b]>=0)+Number(signed[c]>=0)
      if(!count) {
        if(recovered?.[i/3]) face(point(a),point(b),point(c))
        continue
      }
      if(count===3) {face(point(a),point(b),point(c));continue}
      const polygon:number[]=[]
      let prev=c
      for(const v of [a,b,c]) {
        if((signed[v]>=0)!==(signed[prev]>=0)) polygon.push(edge(prev,v))
        if(signed[v]>=0) polygon.push(point(v))
        prev=v
      }
      for(let k=2;k<polygon.length;k++) face(polygon[0],polygon[k-1],polygon[k])
    }
    if(m===start) throw Error('No surface on either side, please adjust the door frame or flip the reserved area.')
  }
  return {xyz:xyz.subarray(0,3*n),rgba:rgba.subarray(0,4*n),index:index.subarray(0,m)}
}

// Deliberately simple GLB 2.0. Preserve metric floats, triangle order, and
// the same baked vertex colours used in the normal room viewer.
export function sceneGLB({xyz,rgba,index}:JoinedMesh) {
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity]
  for(let i=0;i<xyz.length;i++) {
    min[i%3]=Math.min(min[i%3],xyz[i]);max[i%3]=Math.max(max[i%3],xyz[i])
  }
  let length=0
  const bufferViews=[xyz,rgba,index].map((attribute,i)=>{
    const byteOffset=length
    length+=attribute.byteLength
    return {buffer:0,byteOffset,byteLength:attribute.byteLength,target:i===2?34963:34962}
  })
  const json=new TextEncoder().encode(JSON.stringify({
    asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{mesh:0}],
    meshes:[{primitives:[{attributes:{POSITION:0,COLOR_0:1},indices:2}]}],
    buffers:[{byteLength:length}],bufferViews,accessors:[
      {bufferView:0,componentType:5126,type:'VEC3',count:xyz.length/3,min,max},
      {bufferView:1,componentType:5121,type:'VEC4',count:rgba.length/4,normalized:true},
      {bufferView:2,componentType:5125,type:'SCALAR',count:index.length}
    ]
  }))
  const textLength=4*Math.ceil(json.length/4)
  const data=new Uint8Array(28+textLength+length)
  new Uint32Array(data.buffer,0,5).set([0x46546c67,2,data.length,textLength,0x4e4f534a])
  data.fill(32,20,20+textLength);data.set(json,20)
  new Uint32Array(data.buffer,20+textLength,2).set([length,0x004e4942])
  for(const [i,array] of [xyz,rgba,index].entries()) {
    data.set(new Uint8Array(array.buffer,array.byteOffset,array.byteLength),28+textLength+bufferViews[i].byteOffset)
  }
  return data
}
