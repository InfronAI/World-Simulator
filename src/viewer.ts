import * as T from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { acceleratedRaycast } from 'three-mesh-bvh'
import { groundGrid, removeContents } from './geometry'
import { gaussianLayer, maxGaussians } from './gaussian'
import { applyBalance, balanceAttributes } from './balance'
import { lensProjection, type Viewpoint } from './viewpoints'
import { detailLayer, previewLayer, reviewBacking, sideGeometry, surfaceLayers } from './surfaceLayer'
import { rimGeometry, rimNear } from './rim'
import { rimColors } from './rimSamples'
import { floorSurface } from './floorSurface'
import { overviewDirection, sectionBounds, sectionPlanes, type Section } from './cutaway'
import VisibilityWorker from './visibility.worker?worker&inline'
import { buildGrid, clear, nearestOpen, spawnPoint, Robot, type RobotStats, type Movement, type Ground, type Grid } from './navigation'
import { planMission, type Decisions, type MissionProblem } from './mission'
import * as layers from './overlays'
import type { CameraPose, Display, Distance, Landmark, Mode, Room, Vec3 } from './scene'

type Hooks = {
  select: (object: Landmark | null, point?: Vec3) => void
  measure: (point: Vec3) => void
  missed: () => void
  stats: (stats: RobotStats | null) => void
  moved: () => void
  follow: (enabled: boolean) => void
}
const vec = (v: Vec3) => new T.Vector3(...v)
const Y = new T.Vector3(0, 1, 0)
const DEFAULT_FOV = 33
export type SurfaceMode = 'show' | 'mark' | 'hide'
export type SurfaceCheck = { layer:'floor'|'sides'|'overlap'|'rim', mode:'before'|'edges'|'after' }
export type OcclusionMode = 'clean' | 'mark' | 'raw'

export class RoomView {
  private scene = new T.Scene()
  private camera = new T.PerspectiveCamera(DEFAULT_FOV, 1, .015, 120)
  private renderer:T.WebGLRenderer
  private controls: OrbitControls
  private orbiting = false
  private mesh: T.Mesh
  private preview?: ReturnType<typeof previewLayer>
  private repairs?: T.Mesh
  private backing?: ReturnType<typeof reviewBacking>
  private seams?: ReturnType<typeof detailLayer>
  private sides?: ReturnType<typeof detailLayer>
  private rim?: ReturnType<typeof detailLayer>
  private sampleColors?: ReturnType<typeof rimColors>
  private colorViews:Viewpoint[]=[]
  private backdrop: ReturnType<typeof groundGrid>
  private textured?: T.Mesh
  private filtered?: ReturnType<typeof surfaceLayers>
  private heatColors?: T.BufferAttribute
  private originalColors: T.BufferAttribute | T.InterleavedBufferAttribute
  private heat = false
  private supportMat = new T.MeshStandardMaterial({vertexColors:true,roughness:1})
  private surfaceMode: SurfaceMode = 'show'
  private check?: SurfaceCheck
  private dots: T.Points
  private splat?: ReturnType<typeof gaussianLayer>
  private color = new T.MeshBasicMaterial({ vertexColors: true })
  private balanceGain = {value:1}
  private clay = new T.MeshStandardMaterial({ color: 0xaababc, roughness: .9 })
  private cloud = new T.PointsMaterial({ size: .031, vertexColors: true, sizeAttenuation: true })
  readonly section?: Section
  private sectionEnabled = false
  private cutPlanes = [new T.Plane(new T.Vector3(1, 0, 0), 100), new T.Plane(new T.Vector3(0, 0, 1), 100)]
  private overlay = new T.Group()
  private paths = new T.Group()
  private bot = layers.robotBody()
  private nav!: T.Mesh
  ground!: Grid
  private solids = new T.Group()
  private cameraPath = new T.Group()
  private robot: Robot | null = null
  private initial: Ground | null = null
  private follow = false
  private followYaw = 0
  private followPitch = -.19
  private gridVisible = true
  private goalId?: string
  private ray = new T.Raycaster()
  private observer: ResizeObserver
  private pointer: T.Vector2 | null = null
  private mode: Mode = 'browse'
  private measurements: Distance[] = []
  private anchor: Vec3 | null = null
  private raf = 0
  private previous = 0
  private dirty = true
  private atHome = true
  private paused = false
  private lost = false
  private disposed = false
  private transition?: { pos: T.Vector3; start: T.Vector3; target: T.Vector3; old: T.Vector3; time: number
    turn?: {angle:number,remaining:number} }
  private route: Ground[] = []
  private statsTime = 0
  private pose: CameraPose | null = null
  private calibrated?: Viewpoint
  private looking = false
  private host: HTMLDivElement
  private room: Room
  private hooks: Hooks

  constructor(host: HTMLDivElement, room: Room, geometry: T.BufferGeometry, hooks: Hooks, preview?: T.BufferGeometry, photo?: T.Mesh<T.BufferGeometry,T.MeshBasicMaterial>, scale=1, private readonly azimuth?:string|null) {
    this.host = host
    this.room = room
    this.hooks = hooks
    const scan=room.capture?.input==='arkit' || !!room.capture?.surface
    const browseSides=scan && !geometry.userData.scanSurface
    const useStencil=!!(room.survey || preview || browseSides)
    this.renderer = new T.WebGLRenderer({antialias:true,alpha:true,stencil:useStencil,powerPreference:'high-performance'})
    const canvas = this.renderer.domElement
    canvas.setAttribute('aria-label', '3D room, drag rotation, roll wheels zoom')
    canvas.tabIndex = 0
    host.prepend(canvas)
    this.renderer.localClippingEnabled = true
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = .14
    this.controls.maxPolarAngle = Math.PI * .498
    this.controls.minDistance = .35
    this.controls.maxDistance = Math.max(...room.size) * 6
    this.controls.zoomSpeed = 1.2
    this.controls.addEventListener('change', () => {
      this.orbiting=true
      this.invalidate()
    })
    this.controls.addEventListener('start', this.interact)
    if (room.capture?.surface && room.support) {
      this.section=sectionBounds(geometry.attributes.position.array as Float32Array,
        geometry.attributes.normal.array as Float32Array,room.support,room.size[1],scale,
        preview?.attributes.position.array as Float32Array|undefined,!!room.capture.surface.overview)
      if (this.section) this.cutPlanes=Array.from({length:5},()=>new T.Plane(new T.Vector3(0,1,0),1000))
    }
    this.color.clippingPlanes = this.cutPlanes
    this.clay.clippingPlanes = this.cutPlanes
    this.cloud.clippingPlanes = this.cutPlanes
    this.mesh = new T.Mesh(geometry, this.color)
    if (room.balance) {
      balanceAttributes(geometry,room.balance,photo?.geometry)
      applyBalance(this.color,this.balanceGain)
      if (photo) applyBalance(photo.material,this.balanceGain)
    }
    this.originalColors = geometry.attributes.color
    this.supportMat.clippingPlanes = this.cutPlanes
    this.mesh.raycast = acceleratedRaycast
    if (photo) {
      photo.material.clippingPlanes=this.cutPlanes
      this.textured=photo
      this.scene.add(photo)
    }
    if (useStencil && this.renderer.getContext().getContextAttributes()?.stencil) {
      this.backing=reviewBacking(this.mesh,this.textured,this.clay)
      this.scene.add(this.backing.layer)
      const sides=browseSides && sideGeometry(geometry,room.support,scale)
      if (sides) {
        this.sides=detailLayer(sides,this.cutPlanes,T.BackSide)
        this.scene.add(this.sides.layer)
      }
      const patch=browseSides && rimGeometry(geometry,room.support,room.size,scale)
      if(patch){
        this.rim=detailLayer(patch,this.cutPlanes,T.FrontSide,{near:rimNear*scale,gain:this.balanceGain})
        this.scene.add(this.rim.layer)
        const info=room.capture?.surface?.balance?.rim
        if(info && room.rim) this.sampleColors=rimColors(patch,room.rim,info,scale)
      }
    }
    if (preview) {
      // Separate render layer. Keep it out of picking, floor, visibility and navigation queries.
      this.preview = previewLayer(preview,this.cutPlanes,!!this.backing,{mesh:geometry,support:room.support,scale})
      this.scene.add(this.preview.layer,this.preview.overlap)
      if (this.preview.foreground) this.scene.add(this.preview.foreground)
    }
    const points = new T.BufferGeometry()
    points.setAttribute('position', geometry.attributes.position)
    points.setAttribute('color', geometry.attributes.color)
    this.dots = new T.Points(points, this.cloud)
    this.dots.visible = false
    const [width, , depth] = room.size
    const floor=scan ? floorSurface(width,depth,scale,geometry,preview) : undefined
    if (floor?.geometry) {
      if (this.backing) {
        this.seams=detailLayer(floor.geometry,this.cutPlanes,T.FrontSide)
        this.scene.add(this.seams.layer)
      } else floor.geometry.dispose()
    }
    this.backdrop=groundGrid(width,depth,scan ? floor?.shadow ?? null : undefined,scale)
    const light = new T.DirectionalLight(0xfffbef, 2.2)
    light.position.set(5, 9, 4)
    this.scene.add(this.mesh, this.dots, this.overlay, this.backdrop, light,
      new T.HemisphereLight(0xe7f3ff, 0x777b80, 1.7))
    this.bot.visible = false
    this.cameraPath = layers.capturePath(room.trajectory ?? [])
    for (const points of room.supplementalPaths ?? []) this.cameraPath.add(layers.capturePath(points, 0x7cc9fd))
    this.cameraPath.visible = false
    this.scene.add(this.bot, this.paths, this.solids, this.cameraPath)
    this.updateRoom(room)
    canvas.addEventListener('pointerdown', this.onDown)
    canvas.addEventListener('pointerup', this.onUp)
    canvas.addEventListener('pointermove', this.onMove)
    canvas.addEventListener('pointercancel', this.cancel)
    canvas.addEventListener('webglcontextlost', this.onLost)
    canvas.addEventListener('webglcontextrestored', this.onRestored)
    this.observer = new ResizeObserver(this.resize)
    this.observer.observe(host)
    this.resize()
  }

  updateRoom(room: Room) {
    if (this.disposed || (this.nav && this.room === room)) return
    this.room = room
    if (this.nav) {
      this.scene.remove(this.nav)
      removeContents(this.nav)
    }
    removeContents(this.solids)
    removeContents(this.paths)
    this.goalId = undefined
    this.route = []
    this.exitFollow()
    for (const item of room.objects) {
      if (item.kind === 'obstacle') this.solids.add(layers.obstacle(item))
    }
    const grid = this.ground = buildGrid(room.size, this.mesh.geometry.attributes.position.array as Float32Array, room.objects, room.layout)
    this.nav = layers.navSurface(grid)
    this.scene.add(this.nav)
    const first = room.layout?.start ?? room.capture?.start
    this.initial = spawnPoint(grid, first ? [first[0],first[2]] : [0,.25])
    this.robot = this.initial ? new Robot(grid, this.initial) : null
    this.bot.visible = this.mode === 'simulate' && !!this.robot
    this.setGrid(this.gridVisible)
    if (this.mode === 'simulate') this.updateOverlay()
    this.invalidate()
  }

  showTrajectory(show: boolean) {
    this.cameraPath.visible = this.mode === 'browse' && show
    this.invalidate()
  }

  private resize = () => {
    const { clientWidth: width, clientHeight: height } = this.host
    if (!width || !height) return
    this.renderer.setSize(width, height)
    this.camera.aspect = width / height
    if (this.looking && this.pose) this.fitPhoto(this.pose)
    else this.camera.updateProjectionMatrix()
    if (this.atHome) this.home(false)
    this.invalidate()
  }

  private onLost = (event: Event) => { event.preventDefault(); this.lost = true }
  private onRestored = () => { this.lost = false; this.invalidate() }

  private interact = () => {
    if (this.looking) this.exitLens()
    this.atHome = false
    this.transition = undefined
    this.hooks.moved()
  }

  private fly(pos: T.Vector3, target: T.Vector3, animate = true) {
    this.exitFollow()
    this.exitLens()
    this.atHome = false
    if (!animate || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.transition = undefined
      this.controls.target.copy(target)
      this.camera.position.copy(pos)
      this.controls.update()
    } else {
      this.transition = { pos, target, start: this.camera.position.clone(), old: this.controls.target.clone(), time: performance.now() }
    }
    this.invalidate()
  }

  setSection(enabled:boolean) {
    this.sectionEnabled=enabled
    this.invalidate()
  }

  private cutsFor(camera: T.Vector3) {
    if (this.room.capture?.surface) {
      if (this.section && this.sectionEnabled && this.mode==='browse' && !this.looking &&
          !this.heat && !this.dots.visible && !this.splat?.layer.visible) {
        sectionPlanes(this.section,camera.toArray()).forEach(([x,y,z,c],i)=>{
          this.cutPlanes[i].setComponents(x,y,z,c)
        })
      } else for (const plane of this.cutPlanes) plane.constant=1000
      return
    }
    const [x, , z] = this.room.size
    for (const [i, side, half] of [[0, camera.x, x/2], [1, camera.z, z/2]]) {
      const plane = this.cutPlanes[i]
      const sign = -Math.sign(side) || 1
      if (i === 0) plane.normal.set(sign, 0, 0)
      else plane.normal.set(0, 0, sign)
      plane.constant = Math.abs(side) > half ? half - Math.min(.31, half * .13) : 100
    }
  }

  home(animate = true) {
    const [width, height, depth] = this.room.size
    const target = new T.Vector3(0, height * .36, 0)
    const overview = this.room.capture?.surface?.overview
    const direction = (overview ? vec(overviewDirection(overview,this.azimuth)) : this.room.capture?.surface
      ? new T.Vector3(.78, .90, 1.04) : new T.Vector3(-.78, .86, 1.04)).normalize()
    const vertical = Math.tan(T.MathUtils.degToRad(DEFAULT_FOV / 2))
    const span = Math.hypot(width, depth)
    let d = Math.max((span * .601 + height * .595) / (1.6 * vertical),
      span / (1.68 * vertical * this.camera.aspect))
    if (this.room.capture?.surface) {
      // Fit the occupied footprint, so additional margin around the room
      // doesn't shrink a concave scan into the center of the viewport.
      const right = new T.Vector3().crossVectors(Y, direction).normalize()
      const up = new T.Vector3().crossVectors(direction, right)
      const point = new T.Vector3()
      let fit = 0
      for (const part of [this.mesh, this.preview?.layer]) {
        if (!part) continue
        const vertices = part.geometry.getAttribute('position')
        for (let i = 0; i < vertices.count; i++) {
          point.fromBufferAttribute(vertices, i).sub(target)
          fit = Math.max(fit, point.dot(direction) + Math.max(
            Math.abs(point.dot(up)) / (.81 * vertical),
            Math.abs(point.dot(right)) / (.84 * vertical * this.camera.aspect)))
        }
      }
      if (fit > 0) d = fit
    }
    this.fly(target.clone().addScaledVector(direction, d), target, animate)
    this.atHome = true
  }

  overhead() {
    const [width, , depth] = this.room.size
    const height = Math.max(width / this.camera.aspect, depth) / (.79 * 2 * Math.tan(T.MathUtils.degToRad(DEFAULT_FOV / 2)))
    this.fly(new T.Vector3(0, height, .001), new T.Vector3())
  }

  zoom(factor: number) {
    const target = this.controls.target.clone()
    const direction = this.camera.position.clone().sub(target)
    const d = T.MathUtils.clamp(direction.length() * factor, this.controls.minDistance, this.controls.maxDistance)
    this.fly(target.clone().add(direction.setLength(d)), target)
  }

  turnQuarter() {
    const target=this.controls.target.clone()
    const angle=Math.PI/2+(this.transition?.turn?.remaining ?? 0)
    const end=this.camera.position.clone().sub(target).applyAxisAngle(Y,angle).add(target)
    this.fly(end,target)
    if (this.transition) this.transition.turn={angle,remaining:angle}
  }

  get hasSupport() {
    return this.room.support?.length === this.mesh.geometry.attributes.position.count
  }

  get hasTexture() { return !!this.textured }

  checkOcclusion(views:Viewpoint[],scale:number,done:(count:number)=>void,progress:(percent:number)=>void) {
    if (!this.hasSupport || !views.length || this.disposed) return
    if (this.filtered) {done(this.filtered.count);return}
    const geometry=this.mesh.geometry
    let worker: Worker|undefined
    let timer:number|undefined
    let active=true
    const stop=()=>{
      active=false
      clearTimeout(timer)
      worker?.terminate()
    }
    const finish=(data?:Uint8Array)=>{
      if (!active || this.disposed) return
      stop()
      if (!data) {done(-1);return}
      try {
        const layers=surfaceLayers(this.mesh,this.textured,data)
        if (layers) {
          layers.solid.geometry.setAttribute('color',this.originalColors)
          layers.marked.material.clippingPlanes=this.cutPlanes
          this.filtered=layers
          this.scene.add(layers.solid,layers.marked)
          if (layers.textured) this.scene.add(layers.textured)
        }
        done(layers?.count??0)
      } catch {done(-1)}
    }
    const compute=async()=>{
      const mask=await this.room.visibilityMask
      if (!active || this.disposed) return
      if (mask && mask.length*3===geometry.index!.count && !mask.some(n=>n>1)) {
        finish(mask)
        return
      }
      // Offline files and older workbenches use the same algorithm locally.
      worker=new VisibilityWorker()
      worker.onerror=worker.onmessageerror=()=>finish()
      // Measure inactivity rather than total time on slower offline devices.
      const watch=()=>{
        clearTimeout(timer)
        timer=window.setTimeout(()=>finish(),30000)
      }
      watch()
      worker.onmessage=({data}:MessageEvent<Uint8Array|number>)=>{
        if (!active || this.disposed) return
        if (typeof data==='number') {
          watch()
          progress(data)
        } else finish(data)
      }
      const triangles=new Uint32Array(geometry.index!.array)
      worker.postMessage({xyz:geometry.attributes.position.array, triangles, views,
        support:this.room.support,scale},[triangles.buffer])
    }
    void compute().catch(()=>finish())
    return stop
  }

  get surveyGeometry() {
    return this.mesh.geometry
  }

  get canSplat() {
    return !!this.room.capture?.surface && this.mesh.geometry.attributes.position.count<=maxGaussians
  }

  balance(enabled:boolean, views:Viewpoint[],frame?:number) {
    this.colorViews=views
    const offsets=this.room.capture?.surface?.balance?.offsets
    if (!offsets) return
    this.balanceGain.value=enabled ? Math.exp(frame ? offsets[frame-1]??0 : 0) : 0
    this.invalidate()
  }

  display(display: Display, heat = false, gaussian = false, occlusion:OcclusionMode='raw') {
    this.heat = heat && this.hasSupport
    if (this.heat && !this.heatColors) {
      const map = this.room.support!
      const colors = new Float32Array(map.length * 3)
      const palette = [0x637186, 0xffb345, 0x37d6ab].map(rgb=>new T.Color(rgb))
      for (let i=0;i<map.length;i++) palette[map[i]].toArray(colors,i*3)
      this.heatColors = new T.BufferAttribute(colors,3)
    }
    this.mesh.geometry.setAttribute('color', this.heat ? this.heatColors! : this.originalColors)
    this.mesh.visible = this.heat || display !== 'points'
    const splatting = !this.mesh.visible && gaussian && this.canSplat && this.mode==='browse'
    this.dots.visible = !this.mesh.visible && !splatting
    if (splatting && !this.splat) {
      this.splat=gaussianLayer(this.mesh.geometry)
      this.scene.add(this.splat.layer)
    }
    if (this.splat) this.splat.layer.visible=splatting
    if (this.textured) {
      this.textured.visible=display==='texture' && !this.heat
      if (this.textured.visible) this.mesh.visible=false
    }
    this.mesh.material = this.heat ? this.supportMat : display === 'geometry' ? this.clay : this.color
    const layers=this.filtered
    if (layers) {
      const use=occlusion!=='raw' && this.mode==='browse' && !this.heat && display!=='points'
      layers.solid.material=this.mesh.material
      layers.solid.visible=use && this.mesh.visible
      if (layers.textured) layers.textured.visible=use && !!this.textured?.visible
      layers.marked.visible=use && occlusion==='mark'
      if (use) {
        this.mesh.visible=false
        if (this.textured) this.textured.visible=false
      }
    }
    this.setSurfaceMode(this.surfaceMode,this.check)
  }

  get hasEstimates() { return !!this.preview || this.hasSides || this.hasRim }
  get hasRim() { return !!this.rim }
  get canSampleRim() {
    const count=this.rim?.layer.geometry.userData.samples
    return count>0 && count<=65535
  }
  get hasSeams() { return !!this.seams }
  get hasSides() { return !!this.sides }
  get hasOverlapCheck() { return !!this.preview && !!this.backing }
  supportsCheck(layer:SurfaceCheck['layer']) {
    return layer==='floor' ? this.hasSeams : layer==='sides' ? this.hasSides : layer==='rim' ? this.hasRim : this.hasOverlapCheck
  }

  setSurfaceMode(mode: SurfaceMode,check?:SurfaceCheck) {
    this.surfaceMode = mode
    this.check = mode==='mark' && check && this.supportsCheck(check.layer) ? check : undefined
    this.invalidate()
  }

  private get addedFaces() {
    const q = this.room.capture
    return q?.surface?.edge?.addedTriangles ?? q?.surface?.repair?.addedTriangles ?? q?.surface?.refinement?.addedTriangles ??
      (q?.extension?.checked ? q.extension.addedTriangles : 0)
  }

  get hasRepairs() {
    const count = this.addedFaces
    return count>0 && this.hasSupport && count*3<(this.mesh.geometry.index?.count??0)
  }

  showRepairs(visible:boolean, before=false) {
    // Both render geometries follow the original face order. A repair only
    // appends faces, so the previous view needs no extra model download.
    const original=this.mesh.geometry
    const surface=this.room.capture?.surface
    const end=before && this.hasRepairs && (surface?.edge || surface?.repair) ?
      original.index!.count-3*this.addedFaces : Infinity
    if (original.drawRange.count!==end) {
      original.setDrawRange(0,end)
      this.textured?.geometry.setDrawRange(0,end)
      this.invalidate()
    }
    if (visible && this.hasRepairs && !this.repairs) {
      // Both refinement and checked fusion append their new faces in a contiguous range.
      // Only highlight them in camera review, with the ordinary depth test intact.
      const count = this.addedFaces
      const geometry = new T.BufferGeometry()
      geometry.setAttribute('position', original.attributes.position)
      geometry.setIndex(new T.BufferAttribute(original.index!.array.slice(-3*count),1))
      const material = new T.MeshBasicMaterial({color:0x32f0be,
        polygonOffset:true,polygonOffsetFactor:0,polygonOffsetUnits:-2,depthWrite:false})
      this.repairs = new T.Mesh(geometry,material)
      this.repairs.renderOrder = 2
      this.repairs.raycast = () => {}
      if (this.backing) {
        const reverse=material.clone()
        reverse.side=T.BackSide
        reverse.stencilWrite=true
        reverse.stencilFunc=T.EqualStencilFunc
        const extra=new T.Mesh(geometry,reverse)
        extra.renderOrder=2
        extra.raycast=()=>{}
        this.repairs.add(extra)
      }
      this.scene.add(this.repairs)
    }
    if (this.repairs) {
      this.repairs.visible = visible
      this.invalidate()
    }
  }

  setMode(mode: Mode) {
    if (this.mode === mode) return
    const keepCamera = this.mode === 'browse' && mode === 'measure' && !this.looking
    this.exitFollow()
    this.mode = mode
    this.setSurfaceMode(this.surfaceMode,this.check)
    this.exitLens()
    this.anchor = null
    this.robot?.stop()
    this.goalId = undefined
    this.pose = null
    this.bot.visible = this.nav.visible = mode === 'simulate' && !!this.robot
    this.paths.visible = this.bot.visible
    this.renderer.domElement.style.cursor = mode === 'measure' || mode === 'simulate' ? 'crosshair' : 'grab'
    this.updateOverlay()
    if (mode === 'simulate') this.overhead()
    else if (!this.atHome && !keepCamera) this.home()
    this.invalidate()
  }

  select(obj: Landmark | null, focus = false) {
    this.updateOverlay(obj ? layers.bounds(obj) : undefined)
    if (!focus) return
    if (!obj) { this.home(); return }
    const target = vec(obj.center)
    const dir = new T.Vector3(-target.x, 0, -target.z)
    if (dir.length() < .5) dir.set(-.65, 0, .8)
    dir.normalize()
    dir.y = .55
    const d = Math.max(1.3, Math.max(...obj.size) * 2.3 / Math.min(1, this.camera.aspect))
    this.fly(target.clone().addScaledVector(dir.normalize(), d), target)
  }

  setMeasurements(values: Distance[], start: Vec3 | null) {
    this.measurements = values
    this.anchor = start
    this.updateOverlay(layers.measures(values, start, null))
  }

  showPose(pose: CameraPose | null) {
    this.exitLens()
    this.pose = pose
    this.updateOverlay(pose ? layers.frustum(pose) : undefined)
    if (pose) this.home()
  }

  private exitLens() {
    if (!this.looking) return
    this.looking = false
    this.calibrated = undefined
    this.controls.enabled = true
    this.camera.up.copy(Y)
    this.camera.fov = DEFAULT_FOV
    this.camera.updateProjectionMatrix()
    this.overlay.visible = true
    this.hooks.moved()
  }

  private fitPhoto(pose: CameraPose) {
    const halfAngle = T.MathUtils.degToRad(pose.verticalFov * .5)
    const fit = Math.max(1, pose.aspect / this.camera.aspect)
    this.camera.fov = 2 * T.MathUtils.radToDeg(Math.atan(Math.tan(halfAngle) * fit))
    this.camera.updateProjectionMatrix()
    if (this.calibrated) {
      const {xx,yy,xz,yz}=lensProjection(this.calibrated,this.camera.aspect)
      const m=this.camera.projectionMatrix.elements
      m[0]=xx
      m[5]=yy
      m[8]=xz
      m[9]=yz
      this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    }
  }

  throughLens(viewpoint?: CameraPose, calibrated?: Viewpoint) {
    if (viewpoint) this.pose = viewpoint
    this.calibrated=calibrated
    if (!this.pose) return
    const p = this.pose
    this.transition = undefined
    this.atHome = false
    this.looking = true
    this.controls.enabled = false
    this.camera.position.fromArray(p.position)
    this.camera.up.fromArray(p.up)
    this.fitPhoto(p)
    this.controls.target.copy(this.camera.position).addScaledVector(vec(p.forward), 1.5)
    this.camera.lookAt(this.controls.target)
    this.overlay.visible = false
    this.invalidate()
  }

  private updateOverlay(object?: T.Object3D) {
    removeContents(this.overlay)
    if (object) this.overlay.add(object)
    this.invalidate()
  }

  private cast(event: PointerEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const x = 2 * (event.clientX - rect.left) / rect.width - 1
    const y = 1 - 2 * (event.clientY - rect.top) / rect.height
    this.ray.setFromCamera(new T.Vector2(x, y), this.camera)
    const hits = this.ray.intersectObjects([this.mesh, ...this.solids.children], false)
    const layers=this.filtered
    const clean=layers && !layers.marked.visible && (layers.solid.visible || layers.textured?.visible)
    return hits.find(hit => !(clean && hit.object===this.mesh && hit.faceIndex!=null && layers.mask[hit.faceIndex])
      && this.cutPlanes.every(p => p.distanceToPoint(hit.point) >= 0))?.point
  }

  private onDown = (event: PointerEvent) => {
    this.pointer = event.isPrimary && event.button === 0 ? new T.Vector2(event.clientX, event.clientY) : null
  }
  private cancel = () => { this.pointer = null }
  private onMove = (event: PointerEvent) => {
    if (this.pointer && this.pointer.distanceTo(new T.Vector2(event.clientX, event.clientY)) > 5) this.cancel()
    if (this.mode === 'measure' && this.anchor && !event.buttons && !this.transition) {
      this.updateOverlay(layers.measures(this.measurements, this.anchor, this.cast(event)?.toArray() ?? null))
    }
  }
  private onUp = (event: PointerEvent) => {
    if (!this.pointer || !event.isPrimary || this.looking) return
    this.cancel()
    const point = this.cast(event)
    if (this.mode === 'simulate') {
      if (!point) { this.hooks.missed(); return }
      this.navigate([point.x, point.z])
    } else if (this.mode === 'measure') {
      if (!point) { this.hooks.missed(); return }
      this.hooks.measure(point.toArray())
    } else if (this.mode === 'browse') {
      const objects = point ? this.room.objects.filter(o => {
        const local = point.clone().sub(vec(o.center)).applyAxisAngle(Y, -o.yaw)
        return local.toArray().every((value, i) => Math.abs(value) <= o.size[i]/2 + .07)
      }) : []
      const volume = (o: Landmark) => o.size[0] * o.size[1] * o.size[2]
      this.hooks.select(objects.sort((a, b) => volume(a) - volume(b))[0] ?? null, point?.toArray())
    }
  }

  setGrid(visible: boolean) {
    this.gridVisible = visible
    this.nav.visible = !this.follow && this.mode === 'simulate' && visible && !!this.robot
    this.invalidate()
  }
  private exitFollow() {
    if (!this.follow) return
    this.follow = false
    this.controls.enabled = true
    this.bot.visible = this.paths.visible = !!this.robot && this.mode === 'simulate'
    this.overlay.visible = true
    this.camera.fov = DEFAULT_FOV
    this.camera.updateProjectionMatrix()
    this.setGrid(this.gridVisible)
    this.hooks.follow(false)
  }
  setFollow(enable: boolean) {
    if (!enable) { this.overhead(); return }
    if (!this.robot || this.mode !== 'simulate') return
    this.atHome = false
    this.transition = undefined
    this.controls.enabled = false
    this.follow = true
    this.followYaw = this.robot.stats.yaw
    this.followPitch = -.19
    this.camera.fov = 69
    this.camera.updateProjectionMatrix()
    this.bot.visible = this.paths.visible = this.nav.visible = this.overlay.visible = false
    this.hooks.follow(true)
    this.invalidate()
  }
  private followRobot(stats: RobotStats, dt: number) {
    const [x,z] = stats.position
    const pitch = stats.goal && !stats.goal.home && (stats.state === 'arrived' || stats.mission?.observing)
      ? Math.atan2(stats.goal.center[1] - .86, Math.hypot(stats.goal.center[0] - x, stats.goal.center[2] - z)) : -.19
    const diff = Math.atan2(Math.sin(stats.yaw - this.followYaw), Math.cos(stats.yaw - this.followYaw))
    const weight = 1 - Math.exp(-dt * 12)
    this.followYaw += diff * weight
    this.followPitch += (pitch - this.followPitch) * weight
    this.camera.position.set(x, .86, z)
    this.controls.target.set(x + Math.sin(this.followYaw), .86 + Math.tan(this.followPitch), z + Math.cos(this.followYaw))
    this.camera.lookAt(this.controls.target)
    return Math.abs(diff) > .001 || Math.abs(pitch - this.followPitch) > .001
  }
  goTo(object: Landmark) {
    if (!this.robot) return false
    const ok = this.robot.goTo(object)
    this.invalidate()
    return ok
  }
  runMission(command: string, decisions?: Decisions): MissionProblem | null {
    const robot = this.robot
    if (!robot) return { ok: false, code:'unreachable', index: 0, message: 'There’s no passable ground.', choices: [] }
    const mission = planMission(robot.grid, robot.stats.position, this.room.objects, command, decisions)
    if (!mission.ok) return mission
    robot.follow(mission.legs,mission.skipped)
    this.invalidate()
    return null
  }
  stopRoute() { this.robot?.stop(); this.invalidate() }
  recoverRoute() {
    const ok = this.robot?.recover()
    this.invalidate()
    return ok
  }
  placeNear(pose: CameraPose) {
    if (!this.robot) return null
    const { grid } = this.robot
    const [x,,z] = pose.position
    const p = nearestOpen(grid, [x,z])
    if (!p) return null
    const distance = Math.hypot(p[0] - x, p[1] - z)
    if (distance > .75) return null
    this.robot = new Robot(grid, p)
    this.robot.stats.yaw = Math.atan2(pose.forward[0],pose.forward[2])
    this.invalidate()
    return distance
  }
  navigate(target?: Ground) { this.robot?.navigate(target); this.invalidate() }
  get robotPosition() { return this.robot?.stats.position ?? null }
  setStart(point: Ground) {
    if (!clear(this.ground, point)) return
    this.initial = point
    this.robot = new Robot(this.ground, point)
    this.overhead()
    this.invalidate()
  }
  resetRobot() {
    if (!this.robot || !this.initial) return
    const grid = this.robot.grid
    this.robot = new Robot(grid, this.initial)
    this.invalidate()
  }
  manual(key: Movement, pressed: boolean) { this.robot?.manual(key, pressed); this.invalidate() }
  pauseRoute() {
    this.robot?.togglePause()
    this.invalidate()
  }
  suspend(paused: boolean) {
    this.paused = paused
    if (paused && this.robot?.keys.size) {
      for (const key of this.robot.keys) this.robot.manual(key,false)
    }
    this.invalidate()
  }

  private tickBot(now: number, dt: number) {
    const robot = this.robot
    if (!robot) { this.hooks.stats(null); return false }
    if (!this.paused) robot.tick(dt)
    if (this.route !== robot.route) {
      this.route = robot.route
      removeContents(this.paths)
      if (this.route.length) this.paths.add(layers.routeOverlay(this.route))
    }
    const { position, yaw, goal } = robot.stats
    if (this.goalId !== goal?.id) {
      this.goalId = goal?.id
      const object = goal && !goal.home && this.room.objects.find(o => o.id === goal.id)
      this.updateOverlay(object ? layers.bounds(object) : undefined)
    }
    this.bot.position.set(position[0], 0, position[1])
    this.bot.rotation.y = yaw
    const turning = robot.keys.has('left') !== robot.keys.has('right')
    const running = !this.paused && (turning || robot.stats.state === 'driving' || robot.stats.state === 'moving')
    if (!running || now - this.statsTime >= 75) {
      this.statsTime = now
      this.hooks.stats({ ...robot.stats })
    }
    const rotating = this.follow && this.followRobot(robot.stats, dt)
    return !!running || rotating
  }

  // Project DOM markers after camera motion so labels stay legible while zooming.
  private labels() {
    const { clientWidth: w, clientHeight: h } = this.host
    const pins: { label: HTMLElement; x: number; y: number }[] = []
    for (const label of this.host.querySelectorAll<HTMLElement>('[data-xyz]')) {
      const pos = new T.Vector3().fromArray(label.dataset.xyz!.split(',').map(Number))
      pos.project(this.camera)
      const x = (pos.x + 1) * w / 2, y = (1 - pos.y) * h / 2
      label.hidden = this.looking || Math.abs(pos.z) > 1 || x < 22 || x > w - 22 || y < 36 || y > h - 12
      label.style.left = x + 'px'
      label.style.top = y + 'px'
      if (!label.hidden && label.matches('button.pin')) pins.push({ label, x, y })
    }
    // Lift overlapping labels without moving the dots off their anchors.
    const boxes = pins.map(p => ({ ...p, width: p.label.offsetWidth, height: p.label.firstElementChild!.clientHeight + 6 }))
    boxes.sort((a, b) => b.y - a.y)
    for (const [i, pin] of boxes.entries()) {
      const start = pin.y
      for (const other of boxes.slice(0, i).sort((a, b) => b.y - a.y)) {
        if (!other.label.hidden && Math.abs(pin.x - other.x) < (pin.width + other.width) / 2 &&
            Math.abs(pin.y - other.y) < pin.height) {
          pin.y = other.y - pin.height
        }
      }
      pin.label.hidden = pin.y < pin.height + 26 || start - pin.y > 3 * pin.height
      pin.label.style.setProperty('--lift', (start - pin.y) + 'px')
    }
    const inverse = this.camera.quaternion.clone().invert()
    const axes = [new T.Vector3(1, 0, 0), Y.clone(), new T.Vector3(0, 0, 1)]
    this.host.querySelectorAll<SVGGElement>('[data-axis]').forEach((el, i) => {
      const v = axes[i].applyQuaternion(inverse)
      const x = v.x * 25, y = -v.y * 25
      el.querySelector('line')?.setAttribute('x2', String(x))
      el.querySelector('line')?.setAttribute('y2', String(y))
      el.querySelector('g')?.setAttribute('transform', 'translate(' + x + ' ' + y + ')')
    })
  }

  invalidate = () => {
    this.dirty = true
    if (!this.raf && !this.disposed && !this.lost) this.raf = requestAnimationFrame(this.render)
  }

  private render = (now: number) => {
    const dt = Math.min(.05, (now - this.previous) / 1000)
    this.previous = now
    this.dirty = false
    if (this.transition) {
      const t = this.transition
      this.orbiting=true
      const fraction = Math.max(0, Math.min(1, (now - t.time) / 550))
      const progress = fraction * fraction * (3 - 2 * fraction)
      if (t.turn) {
        // Follow an arc around the current focus so zoom and elevation stay
        // constant. Carry any unspent angle over if another turn is queued.
        t.turn.remaining=t.turn.angle*(1-progress)
        this.camera.position.copy(t.start).sub(t.target).applyAxisAngle(Y,t.turn.angle*progress).add(t.target)
      } else this.camera.position.lerpVectors(t.start, t.pos, progress)
      this.controls.target.lerpVectors(t.old, t.target, progress)
      if (fraction >= 1) this.transition = undefined
    }
    // Don't advance the tail of orbit damping on an unrelated repaint.
    // Switching comparison layers must leave the exact same rays in view.
    if (this.orbiting && !this.looking && !this.follow) this.orbiting=this.controls.update()
    const running = this.mode === 'simulate' && this.tickBot(now, dt)
    const inspect=!!this.calibrated && this.looking && (this.check?.layer==='overlap' || this.check?.layer==='rim')
    const estimates=this.mode==='browse' && this.surfaceMode!=='hide' && !this.heat &&
      (!this.looking || inspect) && !this.dots.visible && !this.splat?.layer.visible
    const filling=estimates && !this.filtered?.marked.visible
    const detail=this.surfaceMode==='mark' && !this.check ? 'marker' : this.mesh.material===this.clay ? 'clay' : 'color'
    this.preview?.update(filling,detail,this.check?.layer==='overlap'?this.check.mode:undefined)
    this.backdrop.material.uniforms.estimates.value=this.preview?.layer.visible?1:0
    const floor=this.check?.layer==='floor' && this.check.mode
    const sides=this.check?.layer==='sides' && this.check.mode
    this.seams?.update(filling && floor!=='before',floor==='edges'?'edges':detail)
    this.sides?.update(filling && sides!=='before',sides==='edges'?'edges':detail)
    const rim=this.check?.layer==='rim' && this.check.mode
    this.rim?.update(filling && rim!=='before',rim==='edges'?'edges':detail,
      this.check?.layer!=='overlap' || this.check.mode==='after')
    if(this.rim?.layer.visible && detail==='color' && rim!=='edges' && this.balanceGain.value>0)
      this.sampleColors?.(this.camera.position,this.colorViews)
    this.backing?.update(!!this.calibrated && this.looking && !inspect && this.mode==='browse' && !this.heat,
      !!this.preview?.layer.visible || !!this.seams?.layer.visible || !!this.sides?.layer.visible || !!this.rim?.layer.visible)
    this.cutsFor(this.camera.position)
    if (this.splat?.layer.visible) this.splat.update(this.camera,this.renderer)
    this.renderer.render(this.scene, this.camera)
    this.labels()
    this.raf = 0
    if (this.dirty || this.transition || running) this.invalidate()
  }

  dispose() {
    this.disposed = true
    this.observer.disconnect()
    cancelAnimationFrame(this.raf)
    this.controls.dispose()
    const canvas = this.renderer.domElement
    canvas.removeEventListener('pointerdown', this.onDown)
    canvas.removeEventListener('pointerup', this.onUp)
    canvas.removeEventListener('pointermove', this.onMove)
    canvas.removeEventListener('pointercancel', this.cancel)
    canvas.removeEventListener('webglcontextlost', this.onLost)
    canvas.removeEventListener('webglcontextrestored', this.onRestored)
    if (this.filtered) {
      const {solid,textured}=this.filtered
      for (const layer of [solid,textured]) if (layer) {
        this.scene.remove(layer)
        layer.geometry.dispose()
      }
    }
    if (this.backing) {
      this.scene.remove(this.backing.layer)
      this.backing.dispose()
    }
    if (this.preview) this.scene.remove(this.preview.overlap)
    if (this.preview?.foreground) this.scene.remove(this.preview.foreground)
    for (const extra of [this.seams,this.sides,this.rim,this.preview]) if (extra) {
      this.scene.remove(extra.layer)
      extra.dispose()
    }
    removeContents(this.scene)
    this.supportMat.dispose()
    this.color.dispose()
    this.clay.dispose()
    this.renderer.dispose()
    canvas.remove()
  }
}
