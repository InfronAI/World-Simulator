import * as T from 'three'

export const foregroundGap=.18

// A hole inside a horizontal top can reveal a much more distant floor.
// Only admit a preview triangle enclosed by observed, upward-facing
// surface in every compass sector. Open edges and walls are excluded.
export function enclosedTops(mesh:T.BufferGeometry,preview:T.BufferGeometry,support:Uint8Array|undefined,scale:number) {
  const p=mesh.getAttribute('position'), normal=mesh.getAttribute('normal')
  const q=preview.getAttribute('position'), index=preview.index
  if (!p || !normal || !q || !index || !support || support.length!==p.count ||
      !Number.isFinite(scale) || !(scale>0)) return
  const radius=.30*scale, tolerance=.12*scale
  const bins=new Map<number,number>()
  const next=new Int32Array(p.count)
  const key=(x:number,z:number)=>x*65536+z
  for(let j=0;j<p.count;j++){
    const y=p.getY(j)/scale
    if (!support[j] || normal.getY(j)<.4 || y<.12 || y>1.87) continue
    const k=key(Math.floor(p.getX(j)/radius),Math.floor(p.getZ(j)/radius))
    next[j]=bins.get(k)??-1
    bins.set(k,j)
  }
  if (!bins.size) return
  const mask=new Uint8Array(index.count/3)
  const a=new T.Vector3(), b=new T.Vector3(), c=new T.Vector3()
  const center=new T.Vector3()
  let budget=18_000_000
  for(let i=0;i<index.count;i+=3){
    a.fromBufferAttribute(q,index.getX(i))
    b.fromBufferAttribute(q,index.getX(i+1))
    c.fromBufferAttribute(q,index.getX(i+2))
    center.copy(a).add(b).add(c).multiplyScalar(1/3)
    if(center.y<.24*scale || center.y>1.75*scale) continue
    const n=b.sub(a).cross(c.sub(a))
    if(!(n.y>0 && n.y*n.y>=.49*n.lengthSq())) continue
    const x=Math.floor(center.x/radius), z=Math.floor(center.z/radius)
    let sectors=0
    for(let col=x-1;col<=x+1 && sectors!==255;col++) {
      for(let row=z-1;row<=z+1 && sectors!==255;row++){
        for(let k=bins.get(key(col,row))??-1;k!==-1;k=next[k]){
          if(--budget<0) return
          const h=p.getY(k)-center.y
          if(Math.abs(h)>tolerance) continue
          const dx=p.getX(k)-center.x, dz=p.getZ(k)-center.z
          const r2=dx*dx+dz*dz
          if(r2+h*h>radius*radius || r2<(.045*scale)**2) continue
          sectors|=1<<(Math.round(Math.atan2(dz,dx)*4/Math.PI)&7)
          if(sectors===255) break
        }
      }
    }
    if(sectors===255) mask[i/3]=1
  }
  return mask.includes(1)?mask:undefined
}

// Depth-only test at the original pixel. Clear the protection bit only
// when the estimated top is well in front of the reconstructed surface.
// Neither its colour nor the offset depth is written by this pass.
export function foregroundTest(preview:T.BufferGeometry,mask:Uint8Array,cutPlanes:T.Plane[],scale:number) {
  const index=preview.index!
  const ids=new Uint32Array(3*mask.reduce((sum,x)=>sum+x,0))
  let count=0
  for(let i=0;i<mask.length;i++) if(mask[i]){
    for(let j=0;j<3;j++) ids[count++]=index.getX(3*i+j)
  }
  const geometry=new T.BufferGeometry()
  for(const name of ['position','color','normal']) {
    if(preview.hasAttribute(name)) geometry.setAttribute(name,preview.getAttribute(name))
  }
  geometry.setIndex(new T.BufferAttribute(ids,1))
  const material=new T.MeshBasicMaterial({colorWrite:false,depthWrite:false,
    stencilWrite:true,stencilFunc:T.EqualStencilFunc,stencilRef:1,stencilZPass:T.ZeroStencilOp,
    clippingPlanes:cutPlanes})
  material.onBeforeCompile=shader=>{
    shader.uniforms.minimumGap={value:foregroundGap*scale}
    shader.vertexShader='uniform float minimumGap;\n'+shader.vertexShader.replace('#include <project_vertex>',`
      #include <project_vertex>
      vec4 probe = projectionMatrix * vec4(mvPosition.xyz - vec3(0.0,0.0,minimumGap),1.0);
      gl_Position.z = gl_Position.w * (probe.z / max(probe.w, 0.00001));
    `)
  }
  const test=new T.Mesh(geometry,material)
  test.visible=false
  test.raycast=()=>{}
  test.renderOrder=2
  return test
}
