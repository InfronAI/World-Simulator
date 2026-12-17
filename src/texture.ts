import * as T from 'three'

import type { PhotoAtlas } from './scene'
import { photoCorners } from './pieces.ts'

// Exactly the original vertices. Only render corners are duplicated at UV
// seams. Picking, measurement, coverage and routing keep the indexed geometry.
export function photoGeometry(source:T.BufferGeometry, coordinates:Uint16Array) {
  if (source.userData.photoCorners) coordinates=photoCorners(coordinates,source.userData.photoCorners)
  const ids=source.index, xyz=source.getAttribute('position'), rgb=source.getAttribute('color')
  if (!ids || coordinates.length!==ids.count*2 || !rgb || !xyz) throw Error('Photo texture does not match the grid')
  const position=new Float32Array(ids.count*3)
  const color=new Uint8Array(position.length)
  // Corners shared by different views must converge to the same color,
  // even if exposure or parallax differs. Interpolate inward over one ring.
  const first=new Int32Array(xyz.count).fill(-1)
  const weight=new Uint8Array(ids.count)
  for (let i=0;i<ids.count;i++) {
    const j=ids.getX(i)
    const uv=coordinates[2*i]+65536*coordinates[2*i+1]
    const previous=first[j]>>>0
    first[j]=(previous===0xffffffff || previous===uv) ? uv : 0
  }
  for (let i=0;i<ids.count;i++) {
    const j=ids.getX(i)
    weight[i]=first[j]===0?0:255
    position[i*3]=xyz.getX(j)
    position[i*3+1]=xyz.getY(j)
    position[i*3+2]=xyz.getZ(j)
    color[i*3]=Math.round(rgb.getX(j)*255)
    color[i*3+1]=Math.round(rgb.getY(j)*255)
    color[i*3+2]=Math.round(rgb.getZ(j)*255)
  }
  const g=new T.BufferGeometry()
  g.setAttribute('position',new T.BufferAttribute(position,3))
  g.setAttribute('color',new T.BufferAttribute(color,3,true))
  g.setAttribute('uv',new T.BufferAttribute(coordinates,2,true))
  g.setAttribute('weight',new T.BufferAttribute(weight,1,true))
  g.boundingSphere=source.boundingSphere?.clone()??null
  return g
}

export async function photoLayer(source:T.BufferGeometry, atlas:PhotoAtlas, edge=500) {
  const geometry=photoGeometry(source,new Uint16Array(await atlas.uv.arrayBuffer()))
  const bitmap=await createImageBitmap(atlas.jpeg,{imageOrientation:'none'})
  if (![4096,6144].includes(bitmap.width) || bitmap.height!==bitmap.width) {
    bitmap.close()
    throw Error('The photo is wrong in its texture size')
  }
  const map=new T.Texture(bitmap)
  map.flipY=false
  map.colorSpace=T.SRGBColorSpace
  map.anisotropy=4
  map.needsUpdate=true
  map.addEventListener('dispose',()=>bitmap.close())
  const material=new T.MeshBasicMaterial({vertexColors:true,map})
  // At long range the vertex solution is steadier than highly minified
  // patches. A zero UV is the explicit fallback for unobserved triangles.
  material.onBeforeCompile=shader=>{
    shader.uniforms.photoDensity={value:edge/500}
    shader.vertexShader='attribute float weight; varying float vWeight;\n'+
      shader.vertexShader.replace('#include <uv_vertex>','#include <uv_vertex>\nvWeight = weight;')
    shader.fragmentShader='uniform float photoDensity; varying float vWeight;\n'+shader.fragmentShader.replace('#include <map_fragment>','')
      .replace('#include <color_fragment>',`
        #include <color_fragment>
        vec3 sampleRGB = texture2D(map, vMapUv).rgb;
        vec2 footprint = fwidth(vMapUv) * (float(textureSize(map, 0).x) / photoDensity);
        float detail = 1.0 - smoothstep(1.6, 6.0, max(footprint.x, footprint.y));
        float photographed = smoothstep(0.0, 0.95, vWeight);
        // Suppress displaced high-contrast details when the calibrated
        // photo disagrees with the independently fused vertex color.
        if (photoDensity > 1.0) {
          vec3 diff = abs(sRGBTransferOETF(vec4(sampleRGB, 1.0)).rgb - sRGBTransferOETF(diffuseColor).rgb);
          float mismatch = max(diff.r, max(diff.g, diff.b));
          photographed *= 1.0 - 0.75 * smoothstep(0.14, 0.50, mismatch);
        }
        diffuseColor.rgb = mix(diffuseColor.rgb, sampleRGB, 0.90 * detail * photographed);
      `)
  }
  const layer=new T.Mesh(geometry,material)
  layer.raycast=()=>{}
  layer.visible=false
  return layer
}
