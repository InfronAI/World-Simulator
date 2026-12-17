import { useEffect, useEffectEvent, useRef } from 'react'
import * as T from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { Landmark, Vec3 } from './scene'
import type { RoomSurvey } from './roomPlan'

export type StageView='cut'|'top'|'room'
type Props={
  survey:RoomSurvey;item:Landmark;source:Landmark;target:Landmark;selected:Uint8Array;allowed:Uint8Array
  view:StageView;brush:'erase'|'add'|'orbit';radius:number;conflict:boolean
  move:(x:number,z:number)=>void;paint:(point:Vec3)=>void
}

function makeStage(host:HTMLDivElement,{room,geometry,shots}:RoomSurvey,item:Landmark,
  onMove:(x:number,z:number)=>void,onPaint:(p:Vec3)=>void) {
  const renderer=new T.WebGLRenderer({antialias:true,alpha:true})
  const canvas=renderer.domElement
  canvas.setAttribute('aria-label','Separate object and test preview')
  canvas.tabIndex=0
  host.append(canvas)
  renderer.setPixelRatio(Math.min(devicePixelRatio,2))
  renderer.localClippingEnabled=true
  const scene=new T.Scene()
  const camera=new T.PerspectiveCamera(36,1,.01,300)
  const top=new T.OrthographicCamera(-1,1,1,-1,.01,300)
  top.position.set(0,room.size[1]+4,0)
  top.up.set(0,0,-1)
  top.lookAt(0,0,0)
  const controls=new OrbitControls(camera,canvas)
  controls.enablePan=false
  controls.maxPolarAngle=Math.PI*.89
  const render=()=>renderer.render(scene,view==='top'?top:camera)
  const origin=new T.Vector3(...item.center)
  const span=Math.hypot(...item.size)
  const shot=item.cameraFrame?shots[item.cameraFrame-1]:undefined
  const direction=shot?new T.Vector3(...shot.position).sub(origin):new T.Vector3(-origin.x,.65,-origin.z)
  direction.y=Math.max(direction.y,.35*direction.length())
  if (Math.hypot(direction.x,direction.z)<.01) direction.set(1,.7,1)
  direction.normalize()
  const clip=new T.Plane(new T.Vector3(0,-1,0),Math.min(room.size[1]-.1,Math.max(.8,origin.y+item.size[1]*.48)))
  function surface(material:T.MeshBasicMaterial) {
    const g=new T.BufferGeometry()
    for (const key of ['position','color']) g.setAttribute(key,geometry.getAttribute(key))
    g.boundingSphere=geometry.boundingSphere
    const mesh=new T.Mesh(g,material)
    scene.add(mesh)
    return mesh
  }
  const furniture=surface(new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide}))
  const context=surface(new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide,clippingPlanes:[clip],color:0xb9c8d2}))
  const ghost=surface(new T.MeshBasicMaterial({side:T.DoubleSide,color:0x95b6c3,transparent:true,opacity:.32,depthWrite:false}))
  const box=new T.BoxGeometry(...item.size)
  const lines=new T.EdgesGeometry(box)
  box.dispose()
  const border=new T.LineSegments(lines,new T.LineBasicMaterial({color:0x65f2d0,transparent:true,opacity:.8,depthTest:false}))
  border.renderOrder=3
  const before=new T.LineSegments(lines,new T.LineDashedMaterial({color:0xffb773,dashSize:.05,gapSize:.028,transparent:true,opacity:.85,depthTest:false}))
  before.computeLineDistances()
  before.position.copy(origin)
  before.rotation.y=item.yaw
  before.renderOrder=2
  const floor=new T.GridHelper(Math.max(room.size[0],room.size[2]),Math.ceil(Math.max(room.size[0],room.size[2])/.25),0x445e68,0x2d404a)
  floor.position.y=-.08
  const brushMark=new T.Mesh(new T.SphereGeometry(1,18,14),new T.MeshBasicMaterial({transparent:true,opacity:.36,depthWrite:false,depthTest:false}))
  brushMark.visible=false
  brushMark.renderOrder=4
  scene.add(before,border,floor,brushMark)
  const blocks=room.objects.filter(o=>o.kind==='obstacle').map(o=>{
    const mesh=new T.Mesh(new T.BoxGeometry(...o.size),new T.MeshBasicMaterial({color:0xe79748}))
    mesh.position.fromArray(o.center)
    mesh.rotation.y=o.yaw
    scene.add(mesh)
    return mesh
  })
  let view:StageView|undefined,brush:Props['brush']='orbit',selected:Uint8Array|undefined,allowed:Uint8Array|undefined
  let width=0,height=0
  function resize() {
    width=host.clientWidth;height=host.clientHeight
    if(!width || !height) return
    const aspect=width/height
    renderer.setSize(width,height)
    camera.aspect=aspect
    camera.updateProjectionMatrix()
    const d=Math.max(room.size[0]/aspect,room.size[2])*.54
    top.left=-d*aspect;top.right=d*aspect;top.top=d;top.bottom=-d
    top.updateProjectionMatrix()
    render()
  }
  const observe=new ResizeObserver(resize)
  observe.observe(host)
  controls.addEventListener('change',render)
  const ray=new T.Raycaster(),pointer=new T.Vector2()
  let down=-1
  function hit(e:PointerEvent) {
    const r=canvas.getBoundingClientRect()
    pointer.set(2*(e.clientX-r.left)/r.width-1,1-2*(e.clientY-r.top)/r.height)
    if(view==='top') {
      if (down===e.pointerId) onMove(pointer.x*top.right,-pointer.y*top.top)
    } else if (view==='cut' && brush!=='orbit') {
      ray.setFromCamera(pointer,camera)
      const p=ray.intersectObject(brush==='add'?ghost:furniture,false)[0]?.point
      brushMark.visible=!!p
      if(p) {
        brushMark.position.copy(p)
        if(down===e.pointerId) onPaint(p.toArray())
      }
      render()
    }
  }
  canvas.onpointerdown=e=>{
    if(!e.isPrimary || e.button!==0 || controls.enabled) return
    canvas.setPointerCapture(e.pointerId)
    down=e.pointerId
    hit(e)
  }
  canvas.onpointermove=hit
  canvas.onlostpointercapture=canvas.onpointerup=canvas.onpointercancel=()=>{down=-1}
  canvas.onpointerleave=()=>{brushMark.visible=false;render()}
  resize()
  function update(p:Props) {
    const switched=view!==p.view
    view=p.view;brush=p.brush
    const cut=view==='cut'
    if (selected!==p.selected || allowed!==p.allowed || switched) {
      selected=p.selected;allowed=p.allowed
      const index=geometry.index!.array
      const part:number[]=[],rest:number[]=[],removed:number[]=[]
      for(let i=0;i<index.length;i+=3) {
        const a=index[i],b=index[i+1],c=index[i+2],n=selected[a]+selected[b]+selected[c]
        if(n===3) part.push(a,b,c)
        else if (!n && !cut) rest.push(a,b,c)
        else if (cut && allowed[a] && allowed[b] && allowed[c]) removed.push(a,b,c)
      }
      for (const [mesh,ids] of [[furniture,part],[context,rest],[ghost,removed]] as const) {
        // Close previous GPU index buffers before replacing the selection.
        mesh.geometry.dispose()
        mesh.geometry.setIndex(ids)
      }
    }
    controls.enabled=view==='room' || cut && brush==='orbit'
    canvas.style.cursor=controls.enabled?'grab':view==='top'?'move':'crosshair'
    const anchor=new T.Vector3(...p.source.center)
    const position=cut?anchor:new T.Vector3(...p.target.center)
    const yaw=cut?item.yaw:p.target.yaw
    furniture.rotation.y=yaw-item.yaw
    furniture.position.copy(position).sub(anchor.clone().applyAxisAngle(new T.Vector3(0,1,0),yaw-item.yaw))
    furniture.updateMatrixWorld()
    border.position.copy(position)
    before.position.copy(anchor)
    border.scale.set(...p.source.size).divide(new T.Vector3(...item.size))
    before.scale.copy(border.scale)
    border.rotation.y=yaw
    border.material.color.setHex(!cut && p.conflict?0xff8267:0x65f2d0)
    before.visible=floor.visible=context.visible=!cut
    for(const block of blocks) block.visible=!cut
    ghost.visible=cut && brush==='add'
    brushMark.visible=false
    brushMark.material.color.setHex(brush==='erase'?0xff9d57:0x6bffdb)
    brushMark.scale.setScalar(p.radius)
    if(switched && view!=='top') {
      controls.target.copy(position)
      const distance=Math.max(.3,Math.hypot(...p.source.size)*1.65)*(cut?1:1.8)/Math.min(1,camera.aspect)
      const inside=new T.Vector3(-position.x,0,-position.z).normalize()
      inside.y=1.15
      camera.position.copy(position).addScaledVector(cut?direction:inside.normalize(),distance)
      controls.minDistance=Math.max(.04,span*.24)
      controls.maxDistance=Math.max(distance*3,...room.size)
      controls.update()
    }
    render()
  }
  return {update,dispose(){
    observe.disconnect()
    controls.dispose()
    for(const m of [border,before,furniture,context,ghost,brushMark,floor,...blocks]) {
      m.geometry.dispose()
      m.material.dispose()
    }
    renderer.dispose()
    renderer.forceContextLoss()
    canvas.remove()
  }}
}

export function PieceStage(props:Props) {
  const ref=useRef<HTMLDivElement>(null)
  const stage=useRef<ReturnType<typeof makeStage>|null>(null)
  const move=useEffectEvent(props.move),paint=useEffectEvent(props.paint)
  useEffect(()=>{
    const current=makeStage(ref.current!,props.survey,props.item,move,paint)
    stage.current=current
    return ()=>{ current.dispose();stage.current=null }
  },[props.survey.geometry,props.item])
  useEffect(()=>{stage.current?.update(props)},[props])
  return <div className="piece-stage" ref={ref}/>
}
