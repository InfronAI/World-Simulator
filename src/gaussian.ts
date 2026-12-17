import * as T from 'three'

// A geometric baseline for Gaussian splatting. One oriented 3D Gaussian
// per measured vertex, fitted from local surface area and vertex normal.
// No trained radiance field or inferred geometry enters this layer.
export const maxGaussians = 650000
const width = 1024
const buckets = 4096

export function fitGaussians(mesh:T.BufferGeometry) {
  const {position,normal,color}=mesh.attributes
  const indices=mesh.index
  if (!indices || !normal || !color || !position.count || position.count>maxGaussians) {
    throw Error('The cloud doesn’t fit the Goose preview')
  }
  const n=position.count
  const height=Math.ceil(n/width)
  const center=new Float32Array(width*height*4)
  const axes=new Uint8Array(center.length)
  const rgb=new Uint8Array(center.length)
  const a=new T.Vector3(), b=new T.Vector3(), c=new T.Vector3()
  for (let i=0;i<indices.count;i+=3) {
    const j=indices.getX(i), k=indices.getX(i+1), l=indices.getX(i+2)
    a.fromBufferAttribute(position,j)
    b.fromBufferAttribute(position,k).sub(a)
    c.fromBufferAttribute(position,l).sub(a)
    const area=b.cross(c).length()/6
    center[j*4+3]+=area
    center[k*4+3]+=area
    center[l*4+3]+=area
  }
  const sample:number[]=[]
  for (let i=0;i<n;i+=Math.max(1,Math.floor(n/8192))) {
    if (center[4*i+3]>0) sample.push(center[4*i+3])
  }
  sample.sort((x,y)=>x-y)
  const typical=Math.sqrt(sample[sample.length>>1]||0)
  for (let i=0;i<n;i++) {
    const offset=4*i
    const radius=Math.sqrt(center[offset+3])
    center[offset]=position.getX(i)
    center[offset+1]=position.getY(i)
    center[offset+2]=position.getZ(i)
    // Clamp isolated long triangles. A large footprint must not cover a doorway.
    center[offset+3]=radius>0 ? Math.min(1.7*typical,Math.max(.55*typical,radius))*.84 : 0
    for (let j=0;j<3;j++) {
      axes[offset+j]=Math.round((1+normal.getComponent(i,j))*127.5)
      rgb[offset+j]=Math.round(color.getComponent(i,j)*255)
    }
  }
  return {center,axes,rgb,height,n}
}

export class ViewOrder {
  private readonly depth:Float32Array
  private readonly starts=new Uint32Array(buckets)
  readonly indices:Float32Array
  private forward=new T.Vector3()
  constructor(private centers:Float32Array, n:number) {
    this.depth=new Float32Array(n)
    this.indices=new Float32Array(n)
  }
  update(direction:T.Vector3) {
    // Translation does not change the order of the projections.
    if (this.forward.distanceToSquared(direction)<1e-7) return false
    this.forward.copy(direction)
    const {centers,depth,indices,starts}=this
    const {x,y,z}=direction
    let near=Infinity,far=-Infinity
    for (let i=0;i<depth.length;i++) {
      depth[i]=x*centers[4*i]+y*centers[4*i+1]+z*centers[4*i+2]
      near=Math.min(near,depth[i]);far=Math.max(far,depth[i])
    }
    const ratio=(buckets-1)/Math.max(1e-8,far-near)
    starts.fill(0)
    for (let i=0;i<depth.length;i++) {
      const bin=Math.floor((far-depth[i])*ratio)
      depth[i]=bin
      starts[bin]++
    }
    let offset=0
    for (let i=0;i<buckets;i++) {
      const count=starts[i]
      starts[i]=offset
      offset+=count
    }
    for (let i=0;i<depth.length;i++) indices[starts[depth[i]]++]=i
    return true
  }
}

const vertexShader=`
  uniform sampler2D centers;
  uniform sampler2D axes;
  uniform sampler2D colors;
  uniform vec2 pixel;
  attribute float pointID;
  varying vec2 local;
  varying vec3 tint;
  varying float opacity;
  void main() {
    ivec2 index = ivec2(int(pointID) % 1024,int(pointID) / 1024);
    vec4 data = texelFetch(centers,index,0);
    vec3 eye = (modelViewMatrix * vec4(data.xyz,1.)).xyz;
    vec3 n = normalMatrix * (texelFetch(axes,index,0).rgb * 2. - 1.);
    float z = -eye.z;
    float facing = dot(n,-eye) / max(length(eye),0.001);
    if (data.w <= 0. || z <= 0.025 || facing <= -0.05 || dot(n,n)<0.25) {
      gl_Position = vec4(2.,2.,2.,1.);
      return;
    }
    n = normalize(n);
    // C = sigma^2 (I - 0.97 nn^T). Project C by the perspective Jacobian
    // and factor the resulting two-dimensional covariance by Cholesky.
    vec3 dx = vec3(1.,0.,eye.x/z) * (projectionMatrix[0][0]*data.w/z);
    vec3 dy = vec3(0.,1.,eye.y/z) * (projectionMatrix[1][1]*data.w/z);
    float u = dot(dx,n), v = dot(dy,n);
    float xx = dot(dx,dx) - .97*u*u;
    float yy = dot(dy,dy) - .97*v*v;
    float xy = dot(dx,dy) - .97*u*v;
    float ax = sqrt(max(xx,0.) + pixel.x*pixel.x*.12);
    float bx = xy / max(ax,1e-8);
    float by = sqrt(max(yy - bx*bx,0.) + pixel.y*pixel.y*.12);
    local = position.xy * 2.75;
    vec2 offset = mat2(ax,bx,0.,by) * local;
    vec4 projected = projectionMatrix * vec4(eye,1.);
    gl_Position = projected + vec4(offset * projected.w,0.,0.);
    tint = texelFetch(colors,index,0).rgb;
    opacity = .96 * smoothstep(-.05,.13,facing);
  }
`
const fragmentShader=`
  varying vec2 local;
  varying vec3 tint;
  varying float opacity;
  void main() {
    float r2 = dot(local,local);
    if (r2>7.56) discard;
    gl_FragColor=vec4(tint,opacity * exp(-.5*r2));
    #include <colorspace_fragment>
  }
`

export function gaussianLayer(source:T.BufferGeometry) {
  const data=fitGaussians(source)
  const order=new ViewOrder(data.center,data.n)
  const identity=new T.InstancedBufferAttribute(order.indices,1).setUsage(T.DynamicDrawUsage)
  const geometry=new T.InstancedBufferGeometry()
  geometry.setAttribute('position',new T.Float32BufferAttribute([-1,-1,0, 1,-1,0, 1,1,0, -1,1,0],3))
  geometry.setIndex([0,1,2,0,2,3])
  geometry.setAttribute('pointID',identity)
  geometry.instanceCount=data.n
  const pixel=new T.Vector2()
  const textures=[data.center,data.axes,data.rgb].map(value=>{
    const t=new T.DataTexture(value,width,data.height,T.RGBAFormat,
      value===data.center?T.FloatType:T.UnsignedByteType)
    t.needsUpdate=true
    return t
  })
  const material=new T.ShaderMaterial({
    vertexShader,fragmentShader,transparent:true,depthWrite:false,
    uniforms:{centers:{value:textures[0]},axes:{value:textures[1]},colors:{value:textures[2]},pixel:{value:pixel}},
  })
  material.addEventListener('dispose',()=>textures.forEach(t=>t.dispose()))
  const layer=new T.Mesh(geometry,material)
  layer.frustumCulled=false
  layer.renderOrder=-2
  layer.raycast=()=>{}
  const forward=new T.Vector3()
  function update(camera:T.Camera,renderer:T.WebGLRenderer) {
    if (order.update(camera.getWorldDirection(forward))) identity.needsUpdate=true
    renderer.getDrawingBufferSize(pixel)
    pixel.set(2/Math.max(1,pixel.x),2/Math.max(1,pixel.y))
  }
  return {layer,update}
}
