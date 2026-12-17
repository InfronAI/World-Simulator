import { createRoot } from 'react-dom/client'
import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Activity, AlertTriangle, ArrowUp, BookOpen, Bot, Box, Camera, ChevronLeft, ChevronRight, CircleHelp, Cuboid, FileArchive,
  DoorOpen, FileBox, Film, FolderOpen, Focus, Fullscreen, Grid2X2, Image as ImageIcon, Info, Layers, LoaderCircle,
  Map as PlanIcon, Maximize, Minimize, Minus, Mouse, Move, Plus, RotateCw, Ruler, ScanLine, Slice, Smartphone, Triangle, Wifi, X,
} from 'lucide-react'
import { decodeGeometry } from './geometry'
import { photoLayer } from './texture'
import { Browser, LocatePanel, MeasurePanel, SimPanel, meters } from './panels'
import { distance, loadArchive, loadDemo, loadFolder, planLengths, type CameraPose, type Display, type Landmark, type Mode, type Room, type Vec3 } from './scene'
import { resolveIntent } from './intent'
import type { Movement, RobotStats } from './navigation'
import type { LocalizationResult } from './localization'
import { RoomView, type SurfaceCheck, type OcclusionMode, type SurfaceMode } from './viewer'
import { FloorMap } from './floor-map'
import { PlanPanel, SpanOverlay, type SpanReview } from './PlanPanel'
import { PiecePanel } from './PiecePanel'
import { ChangePanel, type ChangeReview } from './ChangePanel'
import { inFrame } from './structureViews'
import { JoinPanel } from './JoinPanel'
import { trialBarrier } from './placement'
import { GroupPanel } from './GroupPanel'
import { suggestions } from './grouping'
import { guideUrl, isPortable, workspaceUrl } from './routes'
import './style.css'
import { LivePanel, PatchButton, usePatchDraft } from './LivePanel'
import { MissingRays, PhotoWipe, StationOverlay, SurveyPanel, ViewpointBar } from './SurveyPanel'
import { readViewpoints, targetRegion, type Viewpoint } from './viewpoints'
import { usePhonePhoto } from './PhonePhoto'
import { suggestViews } from './patchEdges'
import { activeJob, reviewTargets, type PatchStop } from './capture'
import { homeProject, currentProject, loadSaved, QualityReport, SceneRepair, SceneUpgrade, useWorkshop, WorkshopPanel } from './workshop'
import { gapTips } from './survey'
import { AddMenu, CalibratePanel, EditToolbar, ObjectEditor, RevisionPanel, newItem, placed, useProject, type PlaceMode } from './edits'

const titles = {
  join:'Join rooms', changes:'Compare and replay',
  piece:'Separate and move',
  groups:'Review duplicate labels',
  plan:'Floor plan',
  live:'Live mapping', survey: 'Space quality analysis', floor: 'Floor and starting point',
  help: 'Help', image: 'View photo', open: 'Open scene', capture: 'Capture and reconstruct', library: 'Projects and scenes',
  add: 'Add to scene', edit: 'Edit object', versions: 'History and export', scale: 'Calibrate scale',
}

const modes = [
  ['browse', 'Explore', Box], ['measure', 'Measure', Ruler],
  ['locate', 'Photo localization', ScanLine], ['simulate', 'Navigation', Bot],
] as const
const keys: Record<string, Movement> = {
  KeyW: 'forward', ArrowUp: 'forward', KeyS: 'back', ArrowDown: 'back',
  KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right',
}

function DotCloud() {
  return <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden>
    {[0, 1, 2, 3].map(i => [0, 1, 2, 3].map(j =>
      <circle key={i*4+j} cx={2.5+5*i} cy={2.5+5*j} r={(i+j)%2 ? 1.2 : .87}/>))}
  </svg>
}

const displays = [['color', 'Color', ImageIcon], ['points', 'Points', DotCloud], ['geometry', 'Mesh', Cuboid]] as const
const checks = {
  floor: {name:'Floor seams', choices:[['before','Before'],['edges','Mark seams'],['after','After']]},
  sides: {name:'Back faces', choices:[['before','Front only'],['edges','Highlight back faces'],['after','Show both sides']]},
  rim: {name:'Edge fill', choices:[['before','Before fill'],['edges','Highlight edge fill'],['after','After fill']]},
  overlap: {name:'Occlusion', choices:[['before','Original overlay'],['edges','Highlight occlusion'],['after','Prefer reconstructed surfaces']]},
} as const

function Modal({ close, title, children }: { close: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} onCancel={e => { if (e.target === ref.current) close() }}
    onClick={e => { if (e.target === ref.current) close() }}>
    <div className="dialog-body">
      <div className="row split"><h2>{title}</h2><button className="icon" title="Close" onClick={close}><X/></button></div>
      {children}
    </div>
  </dialog>
}

function Help({ room, floor }: { room: Room; floor: () => void }) {
  return <div className="help">
    {room.capture && <QualityReport q={room.capture}/>}
    <button className="flat floor-open" onClick={floor}><Grid2X2/>Floor and starting point</button>
    <p><b>Phone capture</b> Open World Capture on the same Wi-Fi network. Select a paired scan or upload a video. Review automatic labels on your Mac.</p>
    <p><b>Explore</b> Drag to orbit, right-drag to pan and scroll to zoom. Press / to search by name or alias. Select an object to see its dimensions and photo.</p>
    {(room.previewUrl || room.capture?.input==='arkit' || room.capture?.surface) && <p><b>Estimated surfaces</b> Highlight inferred areas in orange. Inspect edges, seams and occlusion, or turn the preview off. Measurements and routes use reconstructed surfaces.</p>}
    <p><b>Measure</b> Pick two visible points. Press Esc to cancel. Thin surfaces and gaps can affect the result.</p>
    <p><b>Photo localization</b> ORB matches and a PnP solver estimate camera pose. Pixel error measures agreement between projections and image features.</p>
    <p><b>Navigation</b> The virtual rover stays on connected floor cells and avoids obstacles and unknown areas.</p>
    <p className="fine">Coordinates use meters with Y up. Processing runs locally.</p>
    <p><a href={guideUrl} target="_blank" rel="noopener">Open the build guide</a></p>
    {room.capture?.input === 'sample' && !room.capture.extension && <p>ARKitScenes scan {room.capture.referenceScan ?? '47331262'} supplied {room.capture.extracted} color images and poses. The exercise excludes source depth and labels.</p>}
    {room.capture?.input === 'video' && room.capture.referenceScan === '47331262' && <p>The 42-second video uses images from scan 47331262. Query photos come from scan 47331265.</p>}
    {room.source.startsWith('ARKitScenes') && !room.capture && <p>ARKitScenes {room.frameCount === 64 ? 'practice scan 47331262' : 'scans 47331262 and 47331266'}. Query photos come from scan 47331265.</p>}
    {room.licenseUrl && <a href={room.licenseUrl} target="_blank" rel="noreferrer">Source license · © 2021 Apple Inc.</a>}
  </div>
}

function Workspace({ room: base, initial, replace }: { room: Room; initial: boolean; replace: (r: Room) => void }) {
  const project = useProject(base)
  const { room, current: { records, scale } } = project
  const pieces=useMemo(()=>room.objects.filter(o=>o.piece),[room.objects])
  const moved=pieces.length>0
  const meshVersion=useMemo(()=>JSON.stringify(pieces.map(o=>[o.center,o.yaw,o.piece])),[pieces])
  const groups=useMemo(()=>suggestions(room.objects),[room.objects])
  const [params] = useState(() => new URLSearchParams(initial ? location.search : ''))
  const host = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const archive = useRef<HTMLInputElement>(null)
  const [view, setView] = useState<RoomView | null>(null)
  const [counts, setCounts] = useState<[number, number]>([0, 0])
  const [error, setError] = useState('')
  const [mode, setMode] = useState<Mode>(() => modes.find(([key]) => key === params.get('mode'))?.[0] ?? 'browse')
  const [gaussian,setGaussian] = useState(params.get('splat')==='1')
  const [display, setDisplay] = useState<Display>(gaussian ? 'points' : room.atlas && params.get('texture')!=='0' ? 'texture' : 'color')
  const [balanced,setBalanced]=useState(params.get('balance')!=='0')
  const [exposure,setExposure]=useState(params.get('balance')!=='fixed')
  const [surfaceMode, setSurfaceMode] = useState<SurfaceMode>(() => {
    const value = params.get('surface')
    return value === 'seams' || value === 'sides' || value === 'overlap' || value === 'rim' ? 'mark' : value === 'hide' || value === 'mark' ? value : 'show'
  })
  const [check,setCheck]=useState<SurfaceCheck|undefined>(()=>{
    const value=params.get('surface')
    if (value==='seams' || value==='sides' || value==='overlap' || value==='rim') return {layer:value==='seams'?'floor':value,mode:'edges'}
  })
  const activeCheck=check && view?.supportsCheck(check.layer) ? check : undefined
  const [shotFill,setShotFill]=useState<SurfaceCheck|undefined>(()=>{
    const layer=params.get('surface')
    if(params.get('frame') && (layer==='overlap' || layer==='rim')){
      const mode=params.get('compare')
      return {layer,mode:mode==='before' || mode==='after'?mode:'edges'}
    }
  })
  const [heat,setHeat] = useState(params.get('heat')==='1')
  const hasPreview=view?.hasEstimates
  const [occlusion,setOcclusion]=useState<OcclusionMode>(()=>{
    const value=params.get('occlusion')
    return value==='raw' || value==='mark'?value:'clean'
  })
  const [occluded,setOccluded]=useState<number>()
  const [checked,setChecked]=useState(0)
  const [cutaway,setCutaway]=useState(params.get('cutaway')!=='0')
  const [reviewIndex, setReviewIndex] = useState(-1)
  const [markRepairs,setMarkRepairs] = useState(params.get('repaired')==='1' || params.get('repairGap')==='1')
  const [repairLayer,setRepairLayer] = useState<'repairGap'|'added'|undefined>(
    params.get('repairGap')==='1'?'repairGap':params.get('repaired')==='1'?'added':undefined)
  const [beforeRepair,setBeforeRepair]=useState(false)
  const [shots,setShots]=useState<Viewpoint[]>([])
  const reviews = useMemo(()=>suggestViews(view?.surveyGeometry,room.support,shots,
    reviewTargets(moved?undefined:room.capture?.surface),scale),[view,room,shots,moved,scale])
  const review = reviews[reviewIndex]
  const patchDraft=usePatchDraft()
  const [scout,setScout]=useState<{stop:PatchStop;index:number}>()
  const pair=review && scout?.stop.frame===review.frame ? scout : undefined
  const station=pair?.stop.previews?.[pair.index]
  const [shotIndex,setShotIndex]=useState(-1)
  const [spanReview,setSpanReview]=useState<SpanReview>()
  const shot=shots[shotIndex]
  const region=useMemo(()=>review && targetRegion(shots[review.frame-1]?.missingMask,review.tiles,review.target),[shots,review])
  const [changeReview,setChangeReview]=useState<ChangeReview>()
  const mark=shot && changeReview?.frame===shot.frame && changeReview.current===project.current && inFrame(shot,changeReview.point)
  const evidence=useMemo(()=>{
    const items=new Map<number,Landmark>()
    for (const o of room.objects) {
      if (o.frame && o.cameraFrame && shots[o.cameraFrame-1] && !items.has(o.cameraFrame)) items.set(o.cameraFrame,o)
    }
    return items
  },[room.objects,shots])
  const [wipe,setWipe]=useState(false)
  const pairedPhoto=shot && wipe ? evidence.get(shot.frame)?.frame : undefined
  const initialFrame=useRef(Number(params.get('frame')))
  useEffect(()=>{
    let live=true
    setShots([])
    if (base.survey && base.capture) {
      const count=base.capture.registered
      void base.survey.text().then(text=>{
        if (live) setShots(readViewpoints(JSON.parse(text),count,scale))
      }).catch(()=>{/* The model still works if an older package has no calibrated track. */})
    }
    return ()=>{live=false}
  },[base,scale])
  const heatVisible = heat && !!view?.hasSupport && mode==='browse' && !review
  const [query, setQuery] = useState(params.get('search') ?? '')
  const [selectedId, setSelectedId] = useState<string|undefined>(()=>params.get('piece')??undefined)
  const selected = room.objects.find(item => item.id === selectedId) ?? null
  const [pinned, setPinned] = useState(params.get('labels') !== '0')
  const [editing, setEditing] = useState<Landmark>()
  const [picking, setPicking] = useState<PlaceMode>()
  const [reference, setReference] = useState(0)
  const [track, setTrack] = useState(params.get('track') === '1')
  const [start, setStart] = useState<Vec3 | null>(null)
  const [result, setResult] = useState<LocalizationResult | null>(null)
  const [photo, setPhoto] = useState('')
  const [lens, setLens] = useState(false)
  const [compare, setCompare] = useState(false)
  const [stats, setStats] = useState<RobotStats | null>(null)
  const [floorTarget,setFloorTarget] = useState<Landmark>()
  const [grid, setGrid] = useState(true)
  const [follow, setFollow] = useState(false)
  const [modal, setModal] = useState<keyof typeof titles | null>(
    params.has('changes') && mode==='browse'?'changes':
    params.has('join') && mode==='browse'?'join':
    selected && selected.kind!=='obstacle' && mode==='browse'?'piece':
    params.get('floorplan')==='1' && mode==='browse' ? 'plan' :
    !isPortable && params.get('live')==='1' ? 'live' : params.get('quality') === '1' && room.capture?.surface && !moved ? 'survey' : params.get('import') === '1' ? 'capture' : params.get('library') === '1' ? 'library' : params.get('open') === '1' ? 'open' : null)
  const workshop = useWorkshop(modal==='changes' || modal==='join' || modal==='live' || modal === 'survey' || modal === 'capture' || modal === 'library' || mode === 'locate')
  const roomProject=currentProject(workshop.data)
  const job = workshop.data?.job
  const wifi = workshop.offline ? undefined : workshop.data?.wifi
  const originalScan = room.libraryId && room.survey && room.capture?.input==='arkit' &&
    workshop.data?.scenes.some(s=>s.id===room.libraryId && !s.copy)
  const canBalance = originalScan && wifi && room.support && room.capture!.registered<=1080 && (!room.balance || (view?.canSampleRim && !room.rim))
  const canEdge = originalScan && wifi && room.support && room.capture!.registered<=1080 && !room.capture?.surface?.edge
  const canUpgrade = originalScan && wifi && !room.capture?.surface?.refinement && !room.capture?.surface?.repair && !room.capture?.surface?.edge
  const canRepair = originalScan && !room.capture?.surface?.edge && !room.capture?.surface?.repair && room.support && room.capture!.registered<=1080 &&
    workshop.data?.scenes.some(s=>s.id!==room.libraryId && !s.copy && s.quality.input==='arkit' &&
      !s.quality.surface?.repair && !s.quality.surface?.edge && s.quality.registered===room.capture!.registered)
  const captureLabel = activeJob(job) ? 'Graphics ' + job!.percent + '%' : job?.state === 'done' ? 'View new scenes'
    : wifi?.live && wifi?.device?.busy ? 'Live mapping' : wifi?.pairing ? 'Confirm pairing' : wifi?.transfer?.state === 'ready' ? 'Checked'
    : wifi?.transfer?.state === 'receiving' ? 'Receiving' : 'iPhone Scan'
  const captureTitle = captureLabel === 'iPhone Scan' && wifi?.device ? 'iPhone Scan · Wi-Fi Connected' : captureLabel
  const [openError, setOpenError] = useState('')
  const [opening, setOpening] = useState(false)
  const [preview, setPreview] = useState('')
  const [collapsed, setCollapsed] = useState(params.get('panel') === '0')
  const [full, setFull] = useState(false)
  const [toast, setToast] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const intent = resolveIntent(room.objects, query, stats?.position)
  const objects = intent.items
  const visiblePins = picking || heatVisible || review || shot ? [] : selected ? [selected] : !pinned ? [] : query.trim() ? objects.slice(0, 6) :
    [...objects.filter(o => o.pinned && o.kind).reverse(), ...objects.filter(o => o.pinned && !o.kind)].slice(0, 6)

  function notify(text: string) {
    setToast(text)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setToast(''), 2600)
  }

  function select(item: Landmark | null) {
    setPicking(undefined)
    if (item) setCollapsed(false)
    setSelectedId(item?.id)
    view?.select(item, !!item || !!selected)
  }
  function reviewAt(i: number, suggestion?:{stop:PatchStop;index:number}) {
    if (!view || !reviews.length) return
    const index = (i + reviews.length) % reviews.length
    setHeat(false)
    setDisplay('color')
    setShotIndex(-1)
    setSpanReview(undefined)
    setChangeReview(undefined)
    setReviewIndex(index)
    setScout(suggestion)
    const pose=shots[reviews[index].frame-1]
    if (pose && suggestion && suggestion.index>=0) {
      const {stop,index:n}=suggestion
      const preview=stop.previews?.[n]
      const frame=stop.pair?.[n]
      if(preview && frame && shots[frame-1]) {
        const aimed={...pose,position:shots[frame-1].position,forward:preview.forward,up:preview.up}
        view.throughLens(aimed,aimed)
        return
      }
    }
    view.throughLens(pose??reviews[index],pose)
  }
  function scoutAt(stop:PatchStop,index:number) {
    const i=reviews.findIndex(r=>r.frame===stop.frame)
    if(i<0 || !shots[stop.frame-1] || !stop.pair?.every(n=>shots[n-1])) return
    setModal(null)
    setMarkRepairs(false)
    reviewAt(i,{stop,index})
  }
  function shotAt(i:number,withPhoto=false,span?:SpanReview) {
    const target=shots[i]
    if (!target || !view || mode!=='browse' || moved) return
    setModal(null)
    setHeat(false)
    setPicking(undefined)
    setSelectedId(undefined)
    setReviewIndex(-1)
    setShotIndex(i)
    setSpanReview(span)
    setChangeReview(undefined)
    if (span && display==='points') setDisplay('color')
    setWipe(withPhoto)
    view.throughLens(target,target)
  }
  function edit(item?: Landmark) {
    setEditing(item)
    setModal(item ? 'edit' : 'add')
  }
  function pick(mode: PlaceMode) {
    setModal(null)
    setPicking(mode)
    setSelectedId(undefined)
    if (mode === 'obstacle' || typeof mode === 'object' && mode.kind === 'obstacle') view?.overhead()
    else if (selected || review || shot) view?.home()
  }
  function doneEditing(id?: string) {
    setModal(null)
    setQuery('')
    setSelectedId(id)
    if (!id) view?.home()
    notify(id ? 'Saved, can be withdrawn in version of the record' : 'Removed, can be withdrawn in version record')
  }
  function measure(point: Vec3) {
    if (!start) setStart(point)
    else if (distance(start, point) < .005) notify('Please select another location for the finish line')
    else {
      if (records.length >= 500) { notify('The measurements are full. Please remove some records first'); return }
      project.measure('Measure ' + meters(distance(start, point)), [...records, { start, end: point }])
      setStart(null)
    }
  }
  function undo() { if (start) setStart(null); else project.measure('Undo Recent Measurements', records.slice(0, -1)) }
  function show(src: string) { setPreview(src); setModal('image') }
  function changeMode(next: Mode) {
    setCollapsed(false)
    if (mode === next) return
    setHeat(false)
    if (gaussian && display==='points' && next!=='browse') setDisplay('color')
    setMode(next)
    setStart(null)
    setSelectedId(undefined)
    setPicking(undefined)
    setLens(false)
    setReviewIndex(-1)
    setShotIndex(-1)
    setToast('')
  }
  function goTo(object: Landmark) {
    if (!view) return
    changeMode('simulate')
    view.setMode('simulate')
    if (!view.goTo(object)) notify('There’s no connection to any observation')
    setQuery('')
  }
  function place(pose: CameraPose) {
    if (!view) return
    const offset = view.placeNear(pose)
    if (offset === null) { notify('Take a shot 75 cm There’s no access to the ground'); return }
    changeMode('simulate')
    notify('Car’s in position ' + meters(offset))
  }
  const onSelect = useEffectEvent((item: Landmark | null, point?: Vec3) => {
    if (!picking) { select(item); return }
    if (!point) { notify('Click on the visible surface of the model'); return }
    if ((picking === 'obstacle' || typeof picking === 'object' && picking.kind === 'obstacle') && Math.abs(point[1]) > .18) {
      notify('Please select the location on the ground')
      return
    }
    edit(typeof picking === 'string' ? newItem(picking, point) : placed(picking, point))
    setPicking(undefined)
  })
  const onMeasure = useEffectEvent(measure)
  const onMiss = useEffectEvent(() => notify(mode === 'measure' ? 'Click on the surface visible in the room' : 'Click on the ground in the model'))

  useEffect(() => {
    const controller = new AbortController()
    let viewer: RoomView | null = null
    setView(null)
    setStats(null)
    setError('')
    setResult(null)
    setFollow(false)
    setLens(false)
    setReviewIndex(-1)
    setShotIndex(-1)
    setStart(null)
    async function load() {
      const response = await fetch(room.meshUrl, { signal: controller.signal })
      if (!response.ok) throw new Error('Could not load 3D model.')
      const geometry = await decodeGeometry(await response.arrayBuffer(), true, scale, true, pieces)
      if (controller.signal.aborted) { geometry.dispose(); return }
      let preview
      if (room.previewUrl && !moved) {
        try {
          const layer = await fetch(room.previewUrl, { signal: controller.signal })
          if (!layer.ok) throw new Error('Could not load estimate supplement.')
          preview = await decodeGeometry(await layer.arrayBuffer(), false, scale)
        } catch {
          if (!controller.signal.aborted) notify('Estimating supplemental reading failed, main grid retained.')
        }
        if (controller.signal.aborted) { geometry.dispose(); preview?.dispose(); return }
      } else if (!moved && room.capture?.surface?.previewTriangles) {
        notify('The scenario package lacks an estimated supplement and the main grid is maintained.')
      }
      let layer
      if (room.atlas) {
        try { layer=await photoLayer(geometry,room.atlas,room.capture?.surface?.texture?.edge) }
        catch {
          if (!controller.signal.aborted) {
            setDisplay('color')
            notify('Texture reading failed, original colour retained.')
          }
        }
        if (controller.signal.aborted) {
          geometry.dispose()
          preview?.dispose()
          layer?.geometry.dispose()
          layer?.material.map?.dispose()
          layer?.material.dispose()
          return
        }
      }
      viewer = new RoomView(host.current!, room, geometry, {
        select: onSelect, measure: onMeasure, missed: onMiss, stats: setStats,
        moved: () => {
          setLens(false); setReviewIndex(-1); setShotIndex(-1)
          setShotFill(undefined)
          setBeforeRepair(false); setRepairLayer(undefined)
        }, follow: setFollow,
      }, preview, layer, scale, params.get('azimuth'))
      setCounts([geometry.attributes.position.count, geometry.index!.count / 3])
      setView(viewer)
    }
    load().catch(err => {
      if (!controller.signal.aborted) setError(/webgl/i.test(String(err)) ? 'Unable to open WebGL 2, Please check the graphic acceleration settings of the browser.' : 'Could not open model. Please confirm complete scene file.')
    })
    const checkFull = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', checkFull)
    return () => {
      document.removeEventListener('fullscreenchange', checkFull)
      controller.abort()
      viewer?.dispose()
    }
  }, [base,scale,meshVersion])

  useEffect(() => () => { clearTimeout(timer.current); base.dispose() }, [base])
  useEffect(() => { view?.updateRoom(room) }, [view,room])
  useEffect(() => { if (mode === 'browse') view?.select(selected) }, [view,selected,mode])
  useEffect(() => { view?.showTrajectory(track && !selected && !picking && !review && !shot) }, [track,mode,selected,picking,view,review,shot])
  useEffect(() => () => { if (photo.startsWith('blob:')) URL.revokeObjectURL(photo) }, [photo])
  useEffect(() => { view?.setMode(mode) }, [view, mode])
  const splatting = gaussian && display==='points' && !picking && !heatVisible && mode==='browse' && !!view?.canSplat
  useEffect(()=>{
    setOccluded(undefined)
    setChecked(0)
    if (!moved && view && shots.length) return view.checkOcclusion(shots,scale,setOccluded,setChecked)
  },[view,shots,scale,moved])
  const visibility=mode==='browse' && !picking && !shot && !review && !heatVisible &&
    display!=='points' && !!view?.hasSupport && (shots.length>0 || moved)
  const cleaning=visibility && occluded && occluded>0 ? occlusion : 'raw'
  useEffect(()=>{view?.setSection(visibility && cutaway)},[view,visibility,cutaway])
  useEffect(() => { view?.display(display, heatVisible && !picking, splatting,cleaning) },
    [view, display, heatVisible, picking, splatting, cleaning,mode])
  const showBalance=!!room.balance && !heatVisible && (display==='texture' || display==='color')
  useEffect(()=>{view?.balance(balanced,shots,exposure?shot?.frame:undefined)},[view,balanced,shots,exposure,shot])
  const canInspect=shot && (view?.hasOverlapCheck || view?.hasRim) && !picking && !spanReview && !changeReview &&
    !pairedPhoto && mode==='browse' && display!=='points' && !heatVisible
  const inspecting=canInspect && shotFill && view?.supportsCheck(shotFill.layer) ? shotFill : undefined
  useEffect(() => {
    if(inspecting) view?.setSurfaceMode('mark',inspecting)
    else if(picking || review || shot) view?.setSurfaceMode('hide')
    else view?.setSurfaceMode(surfaceMode,activeCheck)
  },[view,picking,review,shot,surfaceMode,activeCheck,inspecting])
  const gap = repairLayer==='repairGap' ? shot?.repairGap : repairLayer==='added' ? undefined : shot?.gap
  const canFetch=room.capture?.input==='arkit' && !moved && !station && !pairedPhoto && !picking &&
    !spanReview && !changeReview && mode==='browse' && !workshop.offline &&
    workshop.data?.scenes.some(s=>s.id===room.libraryId && !s.copy)
  const {photo:original,controls:photoControls,showMark}=usePhonePhoto(canFetch?room.libraryId:undefined,
    review?shots[review.frame-1]:shot,wifi,!!review || !!(gap && markRepairs && !inspecting))
  const showGap = !!(gap && !pairedPhoto && !inspecting && display!=='points' && !heatVisible)
  const canMark = (review || shot) && mode==='browse' && display!=='points' && !heatVisible &&
    !picking && !pairedPhoto && !original && !inspecting && view?.hasRepairs
  const latestRepair = room.capture?.surface?.edge ?? room.capture?.surface?.repair
  // A rescan comparison has its own frozen reticle. Only switch to the repair
  // reticle when reviewing the latest repair or when there is no older mask.
  const compareGap = !!(canMark && latestRepair && shot?.repairGap && (repairLayer || !shot.gap))
  const canCompare = !!(shot && canMark && latestRepair && (!showGap || compareGap))
  const before = canCompare && beforeRepair
  useEffect(()=>{view?.showRepairs(!!canMark && !showGap && !before && markRepairs,before)},[view,canMark,markRepairs,showGap,before])
  const markButton = canMark && <button className="mark-repairs" aria-pressed={!showGap && markRepairs}
    title="Mark the surface of this addition with green" onClick={()=>{
      setBeforeRepair(false)
      if (compareGap) setRepairLayer('added')
      setMarkRepairs(showGap || !markRepairs)
    }}>
    Show additions</button>
  const showInitialFrame=useEffectEvent(()=>{
    const frame=initialFrame.current
    initialFrame.current=0
    if (frame && !modal) shotAt(frame-1,params.get('compare')==='1')
  })
  useEffect(()=>{if (view && shots.length) showInitialFrame()},[view,shots])
  useEffect(() => { if (mode === 'measure') view?.setMeasurements(records, start) }, [mode, view, records, start])
  useEffect(() => { if (mode === 'simulate') view?.setGrid(grid) }, [view, mode, grid])
  useEffect(() => {
    if (mode === 'locate') view?.showPose(result && 'result' in result ? result.result : null)
  }, [mode, result, view])
  useEffect(() => { view?.invalidate() }, [view, selected, query, pinned, collapsed, lens])
  useEffect(() => { if (!lens) setCompare(false) }, [lens])
  useEffect(() => { if (stats?.state === 'blocked') view?.invalidate() }, [view, stats?.state])
  useEffect(() => { view?.suspend(!!modal) }, [view, modal])

  const handleKey = useEffectEvent((e: KeyboardEvent) => {
    if (modal || e.metaKey || e.ctrlKey || e.altKey) return
    if (shot && e.key==='Escape' && e.type==='keydown') {view?.home();return}
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return
    if (shot && e.type==='keydown' && (e.key==='ArrowLeft' || e.key==='ArrowRight')) {
      e.preventDefault()
      shotAt(shotIndex+(e.key==='ArrowLeft'?-1:1))
      return
    }
    if (mode === 'simulate' && keys[e.code]) {
      e.preventDefault()
      view?.manual(keys[e.code], e.type === 'keydown')
    } else if (e.type === 'keydown' && !e.repeat) {
      if (e.key === '/') {
        e.preventDefault()
        changeMode('browse')
        setSelectedId(undefined)
        setPicking(undefined)
        view?.select(null)
        requestAnimationFrame(() => input.current?.focus())
      }
      if (e.key === 'Escape') {
        if (review) view?.home()
        else if (picking) setPicking(undefined)
        else if (follow) view?.setFollow(false)
        else if (start) setStart(null)
        else if (selected) select(null)
        else if (query && mode === 'browse') setQuery('')
        else if (lens) view?.home()
      }
      if (review && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        const delta=e.key === 'ArrowLeft' ? -1 : 1
        if (pair) scoutAt(pair.stop,(pair.index+delta+4)%3-1)
        else reviewAt(reviewIndex + delta)
      }
    }
  })
  useEffect(() => {
    const key = (e: KeyboardEvent) => handleKey(e)
    const blur = () => { view?.suspend(true) }
    const focus = () => { if (!modal) view?.suspend(false) }
    window.addEventListener('keydown', key)
    window.addEventListener('keyup', key)
    window.addEventListener('blur', blur)
    window.addEventListener('focus', focus)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', key)
      window.removeEventListener('blur', blur)
      window.removeEventListener('focus', focus)
    }
  }, [view, modal])

  async function open(files?: File[] | File) {
    if (opening) return
    setOpening(true)
    setOpenError('')
    try {
      const data = await (!files ? loadDemo() : Array.isArray(files) ? loadFolder(files) : loadArchive(files))
      replace(data)
    } catch (e) {
      setOpenError(e instanceof SyntaxError ? 'Scene file format error.' : (e as Error).message)
      setOpening(false)
    }
  }

  async function toggleFull() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    } catch { notify('Browser does not support fullscreen mode') }
  }

  return <div className={'app' + (collapsed ? ' collapsed' : '') + (shot ? ' replaying' : '')}>
    <header>
      <div className="brand"><img src={document.querySelector<HTMLLinkElement>('link[rel=icon]')?.href} alt=""/>
        {roomProject ? <button className="project-switch" title={'Switch project · '+roomProject.name} onClick={()=>setModal('library')}>
          <small>World Simulator · Project</small><strong><span>{roomProject.name}</span><ChevronRight/></strong>
        </button> : 'World Simulator'}
      </div>
      <nav aria-label="Working Mode">
        {modes.map(([id, title, Icon]) => <button key={id} aria-pressed={id === mode} onClick={() => changeMode(id)}>
          <Icon/>{title}
        </button>)}
      </nav>
      <div className="header-actions">
        <a className="guide-link" title="Build guide" aria-label="Build guide" href={guideUrl} target="_blank" rel="noopener"><BookOpen/><span>Build guide</span></a>
        <button title={captureTitle} aria-label={captureTitle} className="primary capture-button" onClick={() => setModal(captureLabel==='Live mapping'?'live':'capture')}>
          {activeJob(job) ? <LoaderCircle className="spin"/> : wifi?.device || wifi?.pairing || wifi?.transfer ? <Wifi/> : <Smartphone/>}
          <span>{captureLabel}</span>
        </button>
        <button className="secondary open" title="Open scene" aria-label="Open scene" onClick={() => { setOpenError(''); setModal('open') }}><FolderOpen/><span>Open scene</span></button>
        <button title="Help" className="icon help-icon" onClick={() => setModal('help')}><CircleHelp/></button>
      </div>
    </header>
    <aside aria-label="Scene Panel" inert={collapsed}>
      <div className="scene-title">
        {roomProject && room.libraryId && !workshop.data?.scenes.some(s=>s.id===room.libraryId) &&
          <button className="project-outside" onClick={()=>setModal('library')}>The current scene is not in the selected item, toggle the item</button>}
        <div className="row split">
          <h1>{room.name}</h1>
          <button title="Scene details" className="icon muted" onClick={() => setModal('help')}><Info/></button>
        </div>
        <div className="source">{room.source}{scale !== 1 && ' · Calibrated ' + scale.toFixed(3) + '×'}</div>
      </div>
      {mode === 'browse' && <Browser query={query} change={setQuery} input={input} objects={objects} selected={selected}
        duplicates={groups.length?{count:groups.length,open:()=>setModal('groups')}:undefined}
        all={room.objects} intent={intent} goTo={goTo}
        separate={view?()=>{setHeat(false);setModal('piece')}:undefined}
        replay={view && !moved && evidence.size?n=>shotAt(n-1,true):undefined}
        edit={edit} track={room.trajectory?.length ? track : undefined} toggleTrack={() => setTrack(v => !v)}
        select={select} show={pinned} toggle={() => setPinned(!pinned)} preview={show}/>}
      {mode === 'measure' && <MeasurePanel records={records} start={start} undo={undo}
        scale={scale} video={room.capture?.input === 'video'} calibrate={i => { setReference(i); setModal('scale') }} reset={project.resetScale}
        clear={() => { project.measure('Clear the measurements', []); setStart(null) }} remove={i => project.measure('Remove measurement records', records.filter((_, j) => j !== i))}/>}
      {mode === 'locate' && <LocatePanel room={base} scale={scale} status={workshop} result={result} setResult={setResult} photo={photo} setPhoto={setPhoto}
        place={place}
        lens={lens} toggleLens={() => { if (lens) view?.home(); else { view?.throughLens(); setLens(true) } }} preview={show}/>}
      {mode === 'simulate' && <SimPanel viewer={view} stats={stats} grid={grid} toggle={() => setGrid(!grid)}
        objects={room.objects} goTo={goTo} follow={follow} floor={target => { setFloorTarget(target); setModal('floor') }}/>}
      <EditToolbar project={project} history={() => setModal('versions')}/>
    </aside>
    <main aria-label="3D View" data-portrait={!!shot && shot.aspect<=.8}>
      <div ref={host} className="stage">
        {shot && <div className="lens-frame review-frame"
          style={{aspectRatio:shot.aspect,width:'min(100cqw, '+shot.aspect*100+'cqh)'}}>
          {original && <PhotoWipe key={original.src} src={original.src} turns={original.turns}/>}
          {showGap && gap && markRepairs && showMark &&
            <svg className="gap-mask" viewBox="0 0 96 96" preserveAspectRatio="none" aria-hidden="true">
              <path d={gap.recovered} fill="#32f0be" fillOpacity=".5"/>
              <path d={gap.remaining} fill="#ff9138" fillOpacity=".68"/>
            </svg>}
          {pairedPhoto && <PhotoWipe key={pairedPhoto} src={pairedPhoto}/>}
          {mark && <><span className="change-marker" style={{left:mark.x*100+'%',top:mark.y*100+'%'}}><Focus/></span>
            <button className="change-back" onClick={()=>setModal('changes')}>Returns Change Comparison</button></>}
          {spanReview && <SpanOverlay span={spanReview} shot={shot} back={()=>setModal('plan')}
            next={frame=>shotAt(frame-1,false,spanReview)}/>}
        </div>}
        {review && <div className="lens-frame review-frame" aria-hidden={!original}
          style={{ aspectRatio: review.aspect, width: 'min(100cqw, ' + review.aspect * 100 + 'cqh)' }}>
          {original && <PhotoWipe key={original.src} src={original.src} turns={original.turns}
            initial={Math.min(98,Math.max(55,Math.round(review.target[0]*100)+13))}/>}
          {station ? <StationOverlay aspect={review.aspect} pose={station}/> : showMark && <>
            {review.tiles && <MissingRays tiles={review.tiles} region={region?.path}/>}
            <span style={{ left: review.target[0] * 100 + '%', top: review.target[1] * 100 + '%' }}><Focus/></span>
          </>}
        </div>}
        {lens && result && 'result' in result && <div className="lens-frame"
          style={{ aspectRatio: result.result.aspect, width: 'min(100cqw, ' + result.result.aspect * 100 + 'cqh)' }}>
          {compare && <img src={photo} alt="Compare photo"/>}
        </div>}
        {view && mode === 'browse' && visiblePins.map((o, i) => (
          <button key={o.id} className={'pin' + (selected ? ' selected' : '')}
            style={{ zIndex: 10 - i }} data-xyz={[o.center[0], o.center[1] + o.size[1] * .43, o.center[2]].join(',')}
            onClick={() => select(o)}>
            <span>{o.name}</span><i/>
          </button>))}
        {view && mode === 'browse' && track && !selected && !picking && room.trajectory?.[0] &&
          <span className="pin lens" data-xyz={room.trajectory[0].join(',')}><span><Camera/>Collect Start</span><i/></span>}
        {view && mode === 'measure' && records.map(({ start, end }, i) =>
          <span className="distance" key={i} data-xyz={start.map((v, j) => (v + end[j])/2).join(',')}>
            <b>{String(i + 1).padStart(2,'0')}</b>{meters(distance(start, end))}
          </span>)}
        {view && mode === 'locate' && result && 'result' in result &&
          <span className="pin lens" data-xyz={result.result.position.join(',')}><span><Camera/>Camera position</span><i/></span>}
        {view && mode === 'simulate' && stats && stats.state === 'blocked' &&
          <span className="distance collision" data-xyz={[stats.position[0], .7, stats.position[1]].join(',')}>Collision stopped</span>}
        {view && mode === 'simulate' && !follow && stats?.goal &&
          <span className="pin lens" data-xyz={stats.goal.center.join(',')}><span>{stats.goal.name}</span><i/></span>}
        <svg className="axes" viewBox="-38 -38 76 76" aria-hidden>
          {['X','Y','Z'].map(axis => <g key={axis} data-axis={axis}><line/><g><circle r="8.25"/><text y=".34em">{axis}</text></g></g>)}
          <circle r="3.5" fill="#c7d1d5"/>
        </svg>
      </div>
      <button className="collapse" title={collapsed ? 'Expand Panel' : 'Close Panel'} onClick={() => setCollapsed(!collapsed)}>
        {collapsed ? <ChevronRight/> : <ChevronLeft/>}
      </button>
      {!view && <div className="loading" role="status">
        {error ? <><AlertTriangle/>{error}<button className="secondary" onClick={() => open()}>Reopen Example</button></> :
          <><LoaderCircle className="spin"/>Loading 3D scenes</>}
      </div>}
      {view && <>
        <div className="display glass" hidden={!!review} role="group" aria-label="Show with">
          {view.hasTexture && <button aria-pressed={!compare && !heatVisible && display==='texture'}
            title="Show photo details as a priority and keep the original grid colours without a reliable projection"
            onClick={()=>{setHeat(false);setCompare(false);setDisplay('texture')}}><Layers/>{room.capture?.surface?.texture?'HD textures':'Texture'}</button>}
          {displays.map(([key, name, Icon]) => <button key={key} aria-pressed={!compare && !heatVisible && key === display} onClick={() => { setHeat(false); setCompare(false); setDisplay(key) }}>
            <Icon/>{name}
          </button>)}
          {showBalance && !shot && <button aria-pressed={balanced} title="Toggle original and corrected colors"
            onClick={()=>setBalanced(v=>!v)}>Color correction</button>}
          {canCompare && <button aria-pressed={before} title="Show only those surfaces that existed before restoration"
            onClick={()=>{setBeforeRepair(v=>!v);setMarkRepairs(false)}}>Before repair</button>}
          {showGap && !compareGap ? <button className="mark-repairs" aria-pressed={markRepairs}
            onClick={()=>setMarkRepairs(v=>!v)}>Gap comparison</button> : shot && markButton}
          {compareGap && <button className="mark-reticle" aria-pressed={showGap && markRepairs}
            title="Orange marks the missing areas in the original gap" onClick={()=>{
              setBeforeRepair(false)
              setRepairLayer('repairGap')
              setMarkRepairs(!showGap || !markRepairs)
            }}>Original gap</button>}
          {mode==='browse' && !picking && !shot && moved &&
            <button className="survey-open" title="The current edited grid allows the collection quality to be reviewed by the original scene" onClick={()=>setModal('versions')}>
              <Move/>Moved {pieces.length} items</button>}
          {mode==='browse' && !picking && !shot && room.capture?.surface && !moved &&
            <button className="survey-open" onClick={()=>setModal('survey')}><Activity/>Quality analysis</button>}
          {mode==='browse' && display==='points' && view.canSplat && !picking && !heatVisible &&
            <div className="surface-options" role="group" aria-label="Dock Cloud Display">
              <span>Dock Cloud Display</span>
              <button aria-pressed={!gaussian} onClick={()=>setGaussian(false)}>Original Point</button>
              <button aria-pressed={gaussian} onClick={()=>setGaussian(true)}>Gaussian Preview</button>
            </div>}
          {!moved && !heatVisible && !shot && (hasPreview || reviews.length > 0 || visibility) && mode === 'browse' && display !== 'points' && !picking &&
            <div className="surface-options" role="group" aria-label="Estimated surfaces" title="For browse only.Measuring and Navigating Auto-Exclusion of Estimation.">
              {hasPreview && <span>Estimated surfaces</span>}
              {hasPreview && ([['show','Show'],['mark','Highlight'],['hide','Close']] as const).map(([key,label]) =>
                <button key={key} aria-pressed={surfaceMode === key} data-surface={key}
                  onClick={() => {
                    if (key==='mark' && occlusion==='mark') setOcclusion('clean')
                    setCheck(undefined)
                    setSurfaceMode(key)
                  }}>{label}</button>)}
              {visibility && (occluded===undefined || occluded>0) &&
                <button className="cleanup" aria-label="Remove ghosting" disabled={occluded===undefined}
                  aria-pressed={cleaning==='clean'} title={occluded===undefined?'Checking the frame by frame':
                    (cleaning==='clean'?'Hide ':'Hideable ')+occluded.toLocaleString()+' Overlapping triangle. Only affect browse.'}
                  onClick={()=>setOcclusion(cleaning==='clean'?'raw':'clean')}>
                  {occluded===undefined?<LoaderCircle className="spin"/>:<Layers/>}
                  {occluded===undefined && checked>0?checked+'%':'Remove ghosting'}</button>}
              {reviews.length > 0 && <button className="review-start" title="View under-covered areas by original camera position"
                onClick={() => reviewAt(0)}><ScanLine/>View Gaps</button>}
            </div>}
        </div>
        <div className="camera-tools glass" hidden={!!review || !!shot}>
          <button title="Reset view" onClick={() => view.home()}><Focus/></button>
          <button title="Top view" onClick={() => view.overhead()}><Grid2X2/></button>
          {visibility && view.section && <button className="cutaway" aria-label="Room scan" aria-pressed={cutaway}
            title={cutaway?'Restore the ceiling and near walls':'Cut away the ceiling and near walls'}
            onClick={()=>{
              setCutaway(v=>!v)
              notify(cutaway?'Ceiling and near walls restored':'Cutaway enabled')
            }}><Slice/><small>Section</small></button>}
          {mode==='browse' && !picking && <button title="Floor plan" aria-label="Floor plan" onClick={()=>setModal('plan')}><PlanIcon/></button>}
          {mode==='browse' && !picking && <button title="Join rooms" aria-label="Join rooms" onClick={()=>setModal('join')}><DoorOpen/></button>}
          <i/>
          <button title="Zoom in" onClick={() => view.zoom(.78)}><Plus/></button>
          <button title="Zoom out" onClick={() => view.zoom(1.28)}><Minus/></button>
          <i/>
          <button title={full ? 'Exit Fullscreen' : 'Full Screen'} onClick={toggleFull}>{full ? <Minimize/> : <Maximize/>}</button>
        </div>
        {shot ? <ViewpointBar shots={shots} index={shotIndex} go={shotAt} gap={compareGap ? shot.repairGap : gap} before={before}
          photoControls={(photoControls || canInspect || showBalance) && <div className="shot-options">
            {showBalance && <label>Colours
              <select aria-label="Space Colour Comparison" value={!balanced?'off':exposure?'matched':'fixed'}
                onChange={e=>{setBalanced(e.target.value!=='off');setExposure(e.target.value!=='fixed')}}>
                <option value="off">Original Color</option>
                <option value="fixed">Balance colors</option>
                <option value="matched">Match exposure</option>
              </select>
            </label>}
            {canInspect && <label>Estimated surfaces
              <select aria-label="I’ll take a picture of the position" value={inspecting?(inspecting.layer==='rim'?'rim-':'')+inspecting.mode:''}
                onChange={e=>{
                  const value=e.target.value, layer=value.startsWith('rim-')?'rim':'overlap'
                  const mode=checks[layer].choices.find(([key])=>key===value.replace(/^rim-/,''))?.[0]
                  setShotFill(mode?{layer,mode}:undefined)
                }}>
                <option value="">Close</option>
                {view.hasOverlapCheck && checks.overlap.choices.map(([key,label])=><option key={key} value={key}>{label}</option>)}
                {view.hasRim && checks.rim.choices.map(([key,label])=><option key={key} value={'rim-'+key}>{label}</option>)}
              </select>
            </label>}
            {photoControls}
          </div>}
          close={()=>view.home()}
          evidence={evidence} comparing={!!pairedPhoto} report={()=>setModal('survey')}/> :
        pair ? <div className="review-bar station-bar glass" data-top={station?station.mark.some(p=>p[1]>.55):review.target[1]>.68}
          role="group" aria-label="By-catch View Preview">
          <div aria-live="polite">
            <strong>No. {review.frame} frames · {station?'Simulate View':'Original gap'}</strong>
            <span>Horizontal convention {pair.stop.lateralCm} cm</span>
            <p>{station?'The orange rings are the estimated range of the gap markers, and the green dots are the visible edges.':'Orange marks the original gap. Select the direction of the next preview of the machine.'}</p>
            {!station && photoControls}
            <div className="station-choices">
              <button aria-pressed={!station} onClick={()=>scoutAt(pair.stop,-1)}>Original gap</button>
              {pair.stop.pair?.map((frame,i)=><button key={frame} aria-pressed={i===pair.index}
                onClick={()=>scoutAt(pair.stop,i)}>Viewpoint {frame}</button>)}
              <button onClick={()=>setModal('survey')}>Back to the report</button>
            </div>
          </div>
          <button className="icon" title="Exit rescan preview" onClick={()=>view.home()}><X/></button>
        </div> :
        review ? <div className="review-bar glass" data-top={review.target[1] > .68} role="group" aria-label="Retrieval advice">
          <div aria-live="polite">
            <strong>Gap {reviewIndex + 1} / {reviews.length}</strong>
            <span>No. {review.frame} frames · Coverage {(review.coverage*100).toFixed(1)}%</span>
            {markButton}
            <p>{review.cue ? gapTips[review.cue] : { up: 'Raise the lens a little bit and keep the same section up as you move.', down: 'Take a little downwards and put the mark in the mirror with a clear edge.', level: 'Aim for orange tags, move to the left and left, and keep the adjacent image overlapping.' }[review.aim]}</p>
            {photoControls}
          </div>
          {shots.length>0 && <button className="icon" title="Hide hints and look back through frames" onClick={()=>shotAt(review.frame-1)}><Camera/></button>}
          {reviews.length > 1 && <>
            <button className="icon" title="Previous gap" onClick={() => reviewAt(reviewIndex-1)}><ChevronLeft/></button>
            <button className="icon" title="Next Gap" onClick={() => reviewAt(reviewIndex+1)}><ChevronRight/></button>
          </>}
          <button className="icon" title="Exit gap review" onClick={() => view.home()}><X/></button>
        </div> : picking ? <div className="pick-banner glass"><Focus/>
          {picking === 'obstacle' || typeof picking === 'object' && picking.kind === 'obstacle' ? 'Click ground to place the barrier' : 'Click on model surface to set the center of the tag'}
          <button className="flat" onClick={() => setPicking(undefined)}><X/>Cancel</button>
        </div> : heatVisible ? <div className="support-key glass">
          <span data-level="good">Visible by Switching</span><span data-level="partial">Less perspective</span><span>Missed</span>
          <button onClick={()=>setHeat(false)}>Close coverage map</button>
        </div> : <div className="hints">
          {lens ? <>
            <button className="primary" onClick={() => setCompare(v => !v)}><ImageIcon/>{compare ? 'View Model' : 'Compare photo'}</button>
            <button className="secondary" onClick={() => view.home()}><Fullscreen/>Exit camera view</button>
          </>
            : mode === 'measure' ? <span className="tip"><Ruler/>{start ? 'Click on the surface to select the end point' : 'Click on the surface to select the starting point'}</span>
            : mode === 'simulate' && follow ? <button className="secondary" onClick={() => view.setFollow(false)}><Grid2X2/>Overhead view</button>
            : mode === 'simulate' ? <span className="tip"><Bot/>Click the floor to set a goal</span>
            : splatting ? <span className="tip">Experiment Preview · Draws by grid to point distance, hidden estimate supplement</span>
            : cleaning==='mark' ? <span className="tip occlusion-tip" role="status">Pink is the overlapping candidate
                <button onClick={()=>setOcclusion('clean')}>Hide</button><button onClick={()=>setOcclusion('raw')}>Keep</button></span>
            : hasPreview && !picking && !shot && !review && mode === 'browse' && display !== 'points' && surfaceMode === 'mark' ?
              activeCheck ?
              <span className="tip surface-check" role="group" aria-label={checks[activeCheck.layer].name+'Contrast'}>
                <span>{checks[activeCheck.layer].name}</span>
                {checks[activeCheck.layer].choices.map(([key,text])=>
                  <button key={key} aria-pressed={activeCheck.mode===key}
                    onClick={()=>setCheck({layer:activeCheck.layer,mode:key})}>{text}</button>)}
                <button className="quarter" title="Rotate around the current centre 90°" aria-label="Rotate Perspective 90°"
                  onClick={()=>view.turnQuarter()}><RotateCw/>90°</button>
                <button onClick={()=>{setCheck(undefined);setSurfaceMode('show')}}>Done</button>
              </span> :
              <span className="tip surface-tip" role="status">Orange is an estimate area
                {view.hasOverlapCheck && <button onClick={()=>setCheck({layer:'overlap',mode:'edges'})}>Inspect occlusion</button>}
                {view.hasRim && <button onClick={()=>setCheck({layer:'rim',mode:'edges'})}>Inspect edges</button>}
                {view.hasSeams && <button onClick={()=>setCheck({layer:'floor',mode:'edges'})}>Check the ground</button>}
                {view.hasSides && <button onClick={()=>setCheck({layer:'sides',mode:'edges'})}>Check the back</button>}
              </span>
            : <><span><Mouse/>Drag to orbit</span><i/><span><Move/>Shift right</span><i/><span><ArrowUp/>Scroll to zoom</span></>}
        </div>}
      </>}
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
    <footer>
      <span className={view ? 'ready' : ''}><span className="dot"/>{view ? 'Scene ready' : error ? 'Loading Failed' : 'Loading'}</span>
      <i/><span><Camera/>{room.frameCount} frames</span>
      {view && <><span><Layers/>{counts[0].toLocaleString('en-US')} vertices</span>
        <span><Triangle/>{counts[1].toLocaleString('en-US')} triangles</span></>}
      <span className="units"><Ruler/>{scale !== 1 ? 'Calibrated · m' : room.capture?.input === 'video' ? 'Estimated scale · m' : 'Units · m'}</span>
    </footer>
    {modal && <Modal title={titles[modal]} close={() => setModal(null)}>
      {modal==='changes' && <ChangePanel project={project} list={workshop.data?.scenes??[]} initial={params.get('changes')??undefined}
        offer={room.libraryId && wifi && room.capture?.surface?.sectors && !moved &&
          workshop.data?.scenes.some(s=>s.id===room.libraryId && !s.copy) ? (frames,p)=>
          <PatchButton key={frames.join('-')} wifi={wifi} scene={room.libraryId!} targets={frames.map(frame=>({frame}))}
            point={p.map(n=>n/scale) as Vec3} working={activeJob(job)}
            joint={!!workshop.data?.scenes.find(s=>s.id===room.libraryId)?.fusionBytes}
            refresh={workshop.refresh} live={()=>setModal('live')}/> : undefined}
        back={mark?changeReview:undefined} review={view && shots.length && mode==='browse' && !moved ? item=>{
          shotAt(item.frame-1,true)
          setChangeReview(item)
        }:undefined}/>}
      {modal==='join' && (view?<JoinPanel survey={{room,shots,geometry:view.surveyGeometry,grid:view.ground}} scale={scale}
        list={workshop.data?.scenes??[]} open={replace} initial={params.get('join')??undefined}/>:<p>{error||'Reading current range…'}</p>)}
      {modal==='piece' && selected && (view?<PiecePanel survey={{room,shots,geometry:view.surveyGeometry,grid:view.ground}} item={selected}
        save={o=>{project.save(o);doneEditing(o.id)}}
        restore={()=>{project.returnPiece(selected);doneEditing(selected.id)}}/>:<p>{error||'Loading object surface…'}</p>)}
      {modal==='groups' && <GroupPanel groups={groups} confirm={(ids,id,name)=>{
        project.merge(ids,id,name)
        doneEditing(id)
      }}/>}
      {modal === 'add' && <AddMenu pick={pick}/>}
      {modal === 'edit' && editing && <ObjectEditor initial={editing} project={project} saved={doneEditing} pick={pick}
        survey={view?{geometry:view.surveyGeometry,grid:view.ground,room,shots}:undefined}/>}
      {modal === 'versions' && <RevisionPanel project={project} compare={()=>setModal('changes')} close={() => setModal(null)}
        copied={() => { void workshop.refresh(); setModal('library') }}/>}
      {modal === 'scale' && <CalibratePanel project={project} index={reference} close={() => { setModal(null); notify('Calibrated to actual length') }}/>}
      {(modal === 'capture' || modal === 'library') && <WorkshopPanel live={()=>setModal('live')} status={workshop} current={room.libraryId} replace={replace} initialTab={modal === 'library' ? 'library' : 'phone'}/>}
      {modal==='live' && <LivePanel wifi={wifi} job={job} capture={()=>setModal('capture')}/>}
      {modal==='plan' && (view ? <PlanPanel geometry={view.surveyGeometry} room={room} calibrated={scale!==1}
        shots={shots} grid={view.ground} initialIndex={shot?spanReview?.index:undefined}
        replay={(frame,span)=>shotAt(frame-1,false,span)}
        trial={record=>{
          if (shot || review) view.home()
          edit(trialBarrier(record))
        }}
        measure={record=>{
          const known=records.some(r=>r.estimate===record.estimate &&
            (distance(r.start,record.start)<.005 && distance(r.end,record.end)<.005 ||
             distance(r.start,record.end)<.005 && distance(r.end,record.start)<.005))
          setModal(null)
          changeMode('measure')
          if (shot || review) view.home()
          if (known) {notify('It’s already in the measurement records');return}
          if (records.length>=500) {notify('The measurements are full. Please remove some records first');return}
          project.measure('Map estimation · '+planLengths[record.estimate], [...records,record])
          notify('Measurements have been added, calibrated using live measurement length')
        }}
        review={i=>{setModal(null);reviewAt(i)}}
        focus={id=>{setModal(null);setHeat(false);select(room.objects.find(o=>o.id===id)??null)}}/>
        : <p>{error||'We’re extracting the observed surface…'}</p>)}
      {modal === 'survey' && room.capture?.surface && <SurveyPanel data={room.capture} targets={reviews}
        layers={view?.hasSupport && shots.length && mode==='browse'?
          {count:occluded,checked,total:counts[1],mode:occlusion,select:value=>{
            setModal(null)
            setHeat(false)
            if (display==='points') setDisplay('color')
            if (value==='mark' && surfaceMode==='mark') setSurfaceMode('show')
            setOcclusion(value)
          }}:undefined}
        replay={view && shots.length && mode==='browse'?(i,layer)=>{
          setBeforeRepair(false)
          setRepairLayer(layer)
          if (layer || shots[i]?.gap) {
            setMarkRepairs(true)
            if (display==='points') setDisplay('color')
          }
          shotAt(i)
        }:undefined}
        edge={canEdge ? <SceneUpgrade key="edge" room={room} status={workshop} started={()=>setModal('capture')} action="edge"/> : undefined}
        repair={canRepair ? <SceneRepair room={room} status={workshop} started={()=>setModal('capture')}/> : undefined}
        balance={canBalance ?
          <SceneUpgrade key={room.balance?'rim':'balance'} room={room} status={workshop} started={()=>setModal('capture')} action={room.balance?'rim':'balance'}/> : undefined}
        upgrade={canUpgrade && room.atlas && !room.capture.surface.texture ?
          <SceneUpgrade key="photos" room={room} status={workshop} started={()=>setModal('capture')}/> : undefined}
        refine={canUpgrade && room.support && room.capture.registered<=1080 ?
          <SceneUpgrade key="refine" room={room} status={workshop} started={()=>setModal('capture')} action="refine"/> : undefined}
        openReview={i=>{if (view) {setModal(null);reviewAt(i)}}}
        heat={view?.hasSupport?()=>{setModal(null);setHeat(true);setDisplay('color')}:undefined}>
        {view && mode==='browse' && <button className="secondary" onClick={()=>setModal('plan')}><PlanIcon/>View floor plan</button>}
        {originalScan && room.libraryId && room.capture.surface.sectors && reviews.length && wifi &&
          !workshop.data?.scenes.find(s=>s.id===room.libraryId)?.copy ?
          <PatchButton key={room.libraryId} wifi={wifi} scene={room.libraryId} working={activeJob(job)} targets={reviews}
            draft={patchDraft} returning={!!pair}
            replay={view && mode==='browse' && !moved && shots.length ? scoutAt : undefined}
            joint={!!workshop.data?.scenes.find(s=>s.id===room.libraryId)?.fusionBytes}
            refresh={workshop.refresh} live={()=>setModal('live')}/> : null}
      </SurveyPanel>}
      {modal === 'help' && <Help room={room} floor={() => { setFloorTarget(undefined); setModal('floor') }}/>}
      {modal === 'floor' && view && <FloorMap grid={view.ground} position={view.robotPosition} target={floorTarget}
        choose={point => {
          setModal(null)
          changeMode('simulate')
          view.setMode('simulate')
          view.setStart(point)
          setGrid(true)
        }} capture={() => setModal('capture')}/>}
      {modal === 'image' && <img className="large-image" alt="The room took a picture" src={preview}/>}
      {modal === 'open' && <div className="open-scene">
        <p>Choose a scene ZIP or folder. For raw scans or videos, open iPhone Scan.</p>
        <input type="file" hidden accept=".zip" ref={archive}
          onChange={e => { if (e.target.files?.[0]) open(e.target.files[0]); e.target.value = '' }}/>
        <input type="file" hidden multiple ref={file} {...{ webkitdirectory: '' }}
          onChange={e => { if (e.target.files?.length) open([...e.target.files]); e.target.value = '' }}/>
        {!isPortable && <button disabled={opening} className="primary wide" onClick={() => setModal('library')}><Layers/>Local scenes · {workshop.data?.scenes.length ?? 0}</button>}
        <button disabled={opening} className={(isPortable ? 'primary' : 'secondary') + ' wide'} onClick={() => archive.current?.click()}><FileArchive/>Choose scene ZIP</button>
        <button disabled={opening} className="secondary wide" onClick={() => file.current?.click()}><FolderOpen/>Select Scene Folder</button>
        <button disabled={opening || !view} className="secondary wide" onClick={()=>setModal('join')}><DoorOpen/>Join rooms</button>
        <button disabled={opening} className="secondary wide" onClick={() => open()}><FileBox/>Load example · Sunroom</button>
        <div className="example-links">
          <a className="flat" href={workspaceUrl({example:'video',track:'1'})}><Film/>Examples of video reconstruction</a>
          <a className="flat" href={workspaceUrl({example:'rescan',track:'1'})}><Layers/>A little bit of blending</a>
        </div>
        {opening && <div className="notice"><LoaderCircle className="spin"/>Reading scene…</div>}
        {openError && <div className="notice warning" role="alert">{openError}</div>}
      </div>}
    </Modal>}
  </div>
}

async function initialRoom() {
  const params = new URLSearchParams(location.search)
  const id = params.get('scene')
  if (id && !isPortable) return loadSaved(id)
  const example = params.get('example')
  if (!isPortable && !example && !id && [...params.keys()].every(k=>['library','import','live','open','labels','panel'].includes(k))) {
    const project=await homeProject().catch(()=>undefined)
    if (project?.head) return loadSaved(project.head)
    if (project && !params.has('open') && !params.has('live')) return null
  }
  if (example !== 'practice' && example !== 'rescan' && example !== 'video') return loadDemo()
  const { default: reference } = example === 'rescan' ? await import('./guide/data/room-rescan.zip?url') :
    example === 'video' ? await import('./guide/data/room-video.zip?url') :
    await import('./guide/data/room-reference.zip?url')
  const response = await fetch(reference)
  if (!response.ok) throw new Error('No practice scene found.')
  return loadArchive(await response.blob())
}

function ProjectStart({ replace }: {replace:(room:Room)=>void}) {
  const status=useWorkshop(true)
  return <main className="empty-project scroll"><section>
    <h1>Capture and reconstruct</h1>
    <WorkshopPanel status={status} initialTab={new URLSearchParams(location.search).has('library')?'library':'phone'}
      replace={replace} live={()=>window.location.assign('/?live=1')}/>
    <a className="flat" href="?example=practice">View Practice</a>
  </section></main>
}

function App() {
  const [room, setRoom] = useState<Room | null | undefined>(undefined)
  const [failed, setFailed] = useState('')
  const id = useRef(0)
  useEffect(() => { initialRoom().then(setRoom).catch(e => setFailed((e as Error).message)) }, [])
  if (room===null) return <ProjectStart replace={next=>{history.replaceState(null,'','?scene='+next.libraryId);id.current++;setRoom(next)}}/>
  if (!room) return <div className="loading">{failed ? <>{failed}<a href="?library=1">Go back to the scenery</a></> : 'Opening scene…'}</div>
  return <Workspace key={id.current} initial={id.current === 0} room={room} replace={newRoom => {
    if (!isPortable) history.replaceState(null, '', newRoom.libraryId ? '?scene=' + newRoom.libraryId : location.pathname)
    id.current++
    setRoom(newRoom)
  }}/>
}

createRoot(document.getElementById('root')!).render(<App/>)
