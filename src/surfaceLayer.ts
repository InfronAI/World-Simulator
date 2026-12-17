import * as T from 'three'
import { applyBalance } from './balance.ts'
import { enclosedTops, foregroundTest } from './foreground.ts'

// In a recorded view, some open edges have only a back face. Write a
// stencil on the normal front pass, then draw the nearest reverse surface
// only in uncovered samples. Never let a reverse layer hide a front one.
export function reviewBacking(mesh:T.Mesh, photo:T.Mesh|undefined, clay:T.Material, marker?:T.Material) {
  const front=[mesh.material,photo?.material,clay,marker].flat().filter((m):m is T.Material=>!!m)
  const options={side:T.BackSide,stencilWrite:true,stencilFunc:T.EqualStencilFunc,stencilRef:0} as const
  const color=new T.MeshBasicMaterial({...options,vertexColors:true})
  const solid=new T.MeshStandardMaterial({...options,color:0xaababc,roughness:.9})
  const layer=new T.Mesh<T.BufferGeometry,T.Material>(mesh.geometry,color)
  layer.renderOrder=1
  layer.raycast=()=>{}
  layer.visible=false
  const update=(active:boolean,filling=false)=>{
    const visible=active && (mesh.visible || !!photo?.visible)
    // Browse-only layers use the same stencil as camera review, even
    // when the filtered meshes are drawing with the shared front materials.
    const protect=visible || filling
    if (protect!==front[0].stencilWrite) for (const m of front) {
      m.stencilWrite=protect
      m.stencilRef=protect?1:0
      m.stencilZPass=protect?T.ReplaceStencilOp:T.KeepStencilOp
    }
    // Reuse the indexed colours. A photograph from the opposite side of
    // a thin surface cannot be trusted for this view.
    layer.material=mesh.material===clay?solid:color
    layer.visible=visible
  }
  return {layer,update,dispose:()=>{color.dispose();solid.dispose()}}
}

// Reuse the original triangle boundaries, including gaps and doorways.
// Exclude near-horizontal faces and require a directly observed corner
// whenever the scan contains per-vertex support. Never reuse the photo
// atlas for a surface viewed from the opposite direction.
export function sideGeometry(source:T.BufferGeometry, support:Uint8Array|undefined, scale:number) {
  const p=source.getAttribute('position'), ids=source.index
  if (!ids || !p || !source.hasAttribute('color') || !source.hasAttribute('normal') ||
      (support && support.length!==p.count) || !Number.isFinite(scale) || scale<=0) return
  const indices=new Uint32Array(ids.count)
  let count=0
  for (let i=0;i<ids.count;i+=3) {
    const a=ids.getX(i), b=ids.getX(i+1), c=ids.getX(i+2)
    if (support && !support[a] && !support[b] && !support[c]) continue
    const x=p.getX(a), y=p.getY(a), z=p.getZ(a)
    if (Math.max(y,p.getY(b),p.getY(c))<.085*scale) continue
    const bx=p.getX(b)-x, by=p.getY(b)-y, bz=p.getZ(b)-z
    const cx=p.getX(c)-x, cy=p.getY(c)-y, cz=p.getZ(c)-z
    const nx=by*cz-bz*cy, ny=bz*cx-bx*cz, nz=bx*cy-by*cx
    if (!(nx*nx+nz*nz>.25*ny*ny)) continue
    indices[count++]=a
    indices[count++]=b
    indices[count++]=c
  }
  if (!count) return
  const geometry=new T.BufferGeometry()
  for (const key of ['position','normal','color']) geometry.setAttribute(key,source.getAttribute(key))
  geometry.setIndex(new T.BufferAttribute(indices.slice(0,count),1))
  geometry.boundingSphere=source.boundingSphere?.clone()??null
  return geometry
}

// Draw the estimated mesh after the reconstructed surface. Bit 0 protects
// the original. Write bit 1, but ignore it in the comparison: two overlapping
// estimates must still compete by depth, regardless of triangle order.
export function previewLayer(geometry:T.BufferGeometry, cutPlanes:T.Plane[], stencil:boolean,
  base:{mesh:T.BufferGeometry; support?:Uint8Array; scale:number}) {
  const mask=stencil && enclosedTops(base.mesh,geometry,base.support,base.scale)
  const foreground=mask?foregroundTest(geometry,mask,cutPlanes,base.scale):undefined
  const options={
    clippingPlanes:cutPlanes,stencilWrite:stencil,stencilFunc:T.EqualStencilFunc,
    stencilFuncMask:1,stencilRef:2,stencilZPass:T.ReplaceStencilOp,
  } as const
  const styles={
    color:new T.MeshBasicMaterial({...options,vertexColors:true}),
    clay:new T.MeshStandardMaterial({...options,color:0xaababc,roughness:.9}),
    marker:new T.MeshStandardMaterial({...options,color:0xffac55,roughness:.9,emissive:0x452007}),
  }
  const layer=new T.Mesh<T.BufferGeometry,T.Material>(geometry,styles.color)
  const overlap=new T.Mesh(geometry,new T.MeshBasicMaterial({
    color:0x00ffde,clippingPlanes:cutPlanes,depthFunc:T.LessDepth,
    stencilWrite:true,stencilRef:1,stencilFunc:T.EqualStencilFunc,
  }))
  for (const part of [layer,overlap]) {
    part.visible=false
    part.raycast=()=>{}
  }
  layer.renderOrder=1
  // Probe after drawing the complete backing. Only the enclosed subset
  // gets a second pass. A nearer speculative panel must not inherit the
  // permission of a supported table top behind it.
  const top=foreground && new T.Mesh<T.BufferGeometry,T.Material>(foreground.geometry,styles.color)
  if (top && foreground) {
    top.raycast=()=>{}
    top.renderOrder=3
    foreground.add(top)
  }
  overlap.renderOrder=4
  return {
    layer,overlap,foreground,top,
    update(visible:boolean,style:keyof typeof styles,comparison?:'before'|'edges'|'after') {
      layer.visible=visible
      layer.material=styles[style]
      layer.material.stencilFunc=comparison==='before'?T.AlwaysStencilFunc:T.EqualStencilFunc
      if(foreground && top) {
        top.material=layer.material
        foreground.visible=visible && comparison!=='before'
      }
      overlap.visible=visible && stencil && comparison==='edges'
    },
    dispose() {
      geometry.dispose()
      for(const m of Object.values(styles)) m.dispose()
      overlap.material.dispose()
      foreground?.geometry.dispose()
      foreground?.material.dispose()
    },
  }
}

// The main pass fills uncovered samples. A bounded vertical patch can
// also compete with a farther estimate via a separate stencil test.
export function detailLayer(geometry:T.BufferGeometry, cutPlanes:T.Plane[], side:T.Side,
  rim?:{near:number;gain:T.IUniform<number>}) {
  // Bit 2 records the depth-tested floor and reverse passes. Both compete
  // by depth. Only the last pass (rim) tests all three bits for zero.
  const options={side,stencilWrite:true,stencilFunc:T.EqualStencilFunc,clippingPlanes:cutPlanes,
    stencilRef:rim?0:4,stencilFuncMask:rim?7:3,stencilZPass:rim?T.KeepStencilOp:T.ReplaceStencilOp}
  const color=new T.MeshBasicMaterial({...options,vertexColors:true})
  const clay=new T.MeshStandardMaterial({...options,color:0xaababc,roughness:.9})
  const marker=new T.MeshStandardMaterial({...options,color:0xffac55,roughness:.9,emissive:0x452007})
  const edges=new T.MeshBasicMaterial({...options,color:0x00ffde})
  const styles={marker,edges,clay,color}
  const layer=new T.Mesh<T.BufferGeometry,T.Material>(geometry,color)
  layer.renderOrder=rim?6:5
  if(rim) {
    for(const material of Object.values(styles)){
      material.onBeforeCompile=shader=>{
        shader.uniforms.rimNear={value:rim.near}
        // The viewer uses a perspective projection. Use fragment depth so
        // triangles straddling the near exclusion are clipped per sample.
        shader.fragmentShader='uniform float rimNear;\n'+shader.fragmentShader.replace('#include <clipping_planes_fragment>',`
          #include <clipping_planes_fragment>
          if (gl_FragCoord.w * rimNear > 1.0) discard;
        `)
      }
    }
    if(geometry.hasAttribute('surveyColor')) applyBalance(color,rim.gain)
  }
  layer.raycast=()=>{}
  layer.visible=false
  // At this point in the render order, value 2 means a preview on empty
  // background. Run before the foreground test can clear a protected bit.
  // Never draw a ceiling over an existing table, floor or wall.
  function panelPass() {
    if(!rim || !geometry.userData.panelCount || !geometry.index) return
    const patch=new T.BufferGeometry()
    for(const [key,value] of Object.entries(geometry.attributes)) patch.setAttribute(key,value)
    patch.setIndex(geometry.index)
    patch.setDrawRange(0,geometry.userData.panelCount*3)
    const materials=new Map<T.Material,T.Material>()
    for(const style of Object.values(styles)){
      const copy=style.clone()
      copy.onBeforeCompile=style.onBeforeCompile
      copy.customProgramCacheKey=style.customProgramCacheKey
      copy.stencilRef=2
      copy.depthFunc=T.LessDepth
      materials.set(style,copy)
    }
    const mesh=new T.Mesh<T.BufferGeometry,T.Material>(patch,materials.get(color)!)
    mesh.raycast=()=>{}
    mesh.renderOrder=1.5
    layer.add(mesh)
    return {mesh,materials}
  }
  const panel=panelPass()
  return {
    layer,panel,
    update(visible:boolean,mode:keyof typeof styles,compare=true) {
      layer.visible=visible
      layer.material=styles[mode]
      if(panel){
        panel.mesh.visible=visible && compare
        panel.mesh.material=panel.materials.get(layer.material)!
      }
    },
    dispose() {
      panel?.mesh.geometry.dispose()
      panel?.materials.forEach(material=>material.dispose())
      geometry.dispose()
      for(const material of Object.values(styles)) material.dispose()
    },
  }
}

// Share positions, colours and the atlas with the original renderer. Only the
// draw indices change. Neither the picking BVH nor the navigation mesh is edited.
function layer(source:T.BufferGeometry,ids:Uint32Array,material:T.Material) {
  const geometry=new T.BufferGeometry()
  for (const [name,value] of Object.entries(source.attributes)) geometry.setAttribute(name,value)
  geometry.setIndex(new T.BufferAttribute(ids,1))
  geometry.boundingSphere=source.boundingSphere?.clone()??null
  const result=new T.Mesh(geometry,material)
  result.raycast=()=>{}
  result.visible=false
  return result
}

export function surfaceLayers(mesh:T.Mesh,photo:T.Mesh|undefined,mask:Uint8Array) {
  const index=mesh.geometry.index
  if (!index || mask.length*3!==index.count || mask.some(n=>n>1)) throw Error('Blocking information does not match grid')
  const count=mask.reduce((a,b)=>a+b,0)
  if (!count || count===mask.length) return
  const kept=new Uint32Array(index.count-count*3), removed=new Uint32Array(count*3)
  const corners=photo?new Uint32Array(kept.length):undefined
  let i=0,j=0
  for (let k=0;k<index.count;k++) {
    if (mask[Math.floor(k/3)]) removed[j++]=index.getX(k)
    else {
      kept[i]=index.getX(k)
      if (corners) corners[i]=k
      i++
    }
  }
  const solid=layer(mesh.geometry,kept,mesh.material as T.Material)
  const textured=photo && corners ? layer(photo.geometry,corners,photo.material as T.Material) : undefined
  const marked=layer(mesh.geometry,removed,new T.MeshBasicMaterial({color:0xff5b96}))
  return {solid,textured,marked,mask,count}
}
