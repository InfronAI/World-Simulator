import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  ArrowLeft, ArrowUp, ArrowDown, ArrowRight, ArrowUpRight, Camera, Check, ChevronRight, CircleAlert,
  Crosshair, Eye, EyeOff, FileImage, ImagePlus, LoaderCircle, MapPin, Merge, MonitorPlay, Pause, Play,
  Box, Move, Navigation, PencilLine, Plus, RotateCcw, Route, Ruler, Scan, Search, Trash2, Undo2, X,
} from 'lucide-react'
import { multiply } from './project'
import { zoneIndex, zoneName } from './layout'
import { LengthCheck } from './edits'
import { PhonePhoto, type useWorkshop } from './workshop'
import { distance, planLengths, type Distance, type Landmark, type Room, type Vec3 } from './scene'
import { nearby, resolveIntent, type Intent } from './intent'
import { stops, type Decisions, type MissionProblem } from './mission'
import { type Movement, type RobotStats } from './navigation'
import { photoCalibration, type Estimate, type LocalizationRequest, type LocalizationResult } from './localization'
import type { RoomView } from './viewer'
import LocalizeWorker from './localize.worker?worker'

export const meters = (value: number) => value.toFixed(2) + ' m'
export const dimensions = (s: Vec3) => [Math.max(s[0], s[2]), Math.min(s[0], s[2]), s[1]]
  .map(v => v.toFixed(2)).join(' × ') + ' m'

function Coordinates({ point }: { point: Vec3 }) {
  return <div className="coords">{point.map((v, i) =>
    <span key={i}><b>{'XYZ'[i]}</b> {v.toFixed(2)}</span>)}</div>
}

interface BrowserProps {
  query: string
  change: (s: string) => void
  input: RefObject<HTMLInputElement | null>
  objects: Landmark[]
  all: Landmark[]
  intent: Intent
  goTo: (item: Landmark) => void
  edit: (item?: Landmark) => void
  separate?:()=>void
  track?: boolean
  toggleTrack: () => void
  selected: Landmark | null
  select: (item: Landmark | null) => void
  show: boolean
  toggle: () => void
  preview: (src: string) => void
  replay?: (frame:number)=>void
  duplicates?: {count:number; open:()=>void}
}

export function Browser({ query, change, input, objects, all, intent, goTo, edit, separate, track, toggleTrack, selected, select, show, toggle, preview,duplicates,replay }: BrowserProps) {
  const execute = (item: Landmark) => intent.action === 'go' ? goTo(item) : select(item)
  if (selected) return <div className="panel scroll detail">
    <div className="row split back-row">
      <button className="flat back" onClick={() => select(null)}><ArrowLeft/>List of Objects</button>
      <button className="flat" onClick={() => edit(selected)}><PencilLine/>{selected.piece?'Edit Information':selected.inferred ? 'Correct Tags' : 'Edit'}</button>
    </div>
    {selected.frame ? <button className="evidence" onClick={() => preview(selected.frame)} aria-label="Zoom in on the original">
      <div className="source-frame">
        <img src={selected.frame} alt={selected.name + 'Take pictures'} onLoad={e => {
          const img = e.currentTarget
          img.parentElement?.style.setProperty('--frame-aspect', String(img.naturalWidth / img.naturalHeight))
        }}/>
        {selected.imageBox && selected.inferred && <b className="image-box" style={{
          left: selected.imageBox[0]*100 + '%', top: selected.imageBox[1]*100 + '%',
          width: (selected.imageBox[2]-selected.imageBox[0])*100 + '%',
          height: (selected.imageBox[3]-selected.imageBox[1])*100 + '%',
        }}/>}
      </div>
      <span><Camera/>Collect Original Chart</span><Scan/>
    </button> : <div className="manual-note"><Box/>{selected.kind === 'obstacle' ? 'Virtual obstacle · Participation in simulation collisions' : 'Manual tag · Bind scene coordinates'}</div>}
    <h2>{selected.zone && selected.zone+' · '}{selected.name}</h2>
    {selected.inferred && <p className="fine">AI Candidates{selected.views?' · '+selected.views+' Perspectives':''}{typeof selected.confidence === 'number' && ' · Maximum detection score ' + selected.confidence.toFixed(2)}.Please check the location and size.</p>}
    <p className="caption">Dimensions · Length × Width × Height</p>
    <div className="metric">{dimensions(selected.size)}</div>
    <p className="caption">Central Coordinates · m</p>
    <Coordinates point={selected.center}/>
    {selected.piece && <p className="fine">Source photos retain their original poses. Moved {selected.piece.count.toLocaleString()} vertices.</p>}
    {selected.kind!=='obstacle' && separate && <button className="secondary wide piece-open" onClick={separate}>
      <Move/>{selected.piece?'Keep moving or rewinding':'Separate and move'}</button>}
    <button className="primary wide to-object" onClick={() => goTo(selected)}><Navigation/>Navigate here</button>
    <button className="secondary wide" onClick={() => select(selected)}><Crosshair/>Focus on this object</button>
    {!!selected.cameraFrame && replay && <button className="secondary wide" onClick={()=>replay(selected.cameraFrame!)}>
      <Camera/>Compare with actual shoots · No. {selected.cameraFrame} frames</button>}
    {all.length > 1 && <div className="related">
      <div className="row split"><h3>Objects nearby</h3><small>Horizontal Centre Distance</small></div>
      {nearby(all, selected).slice(0, 3).map(({item,meters: gap}) => <button key={item.id} className="row split" onClick={() => select(item)}>
        <span>{item.name}</span><small>{meters(gap)}<ChevronRight/></small>
      </button>)}
    </div>}
  </div>
  return <div className="panel object-panel">
    <div className="row split">
      <h2>Scene objects <span className="count">{objects.length}</span></h2>
      <div className="row object-actions">
        {track !== undefined && <button className="icon muted" aria-pressed={track} title={track ? 'Hide Collection Tracks' : 'Show collection tracks'} onClick={toggleTrack}><Route/></button>}
        <button className="icon muted" title={show ? 'Hide object labels' : 'Show object labels'} onClick={toggle}>
          {show ? <Eye/> : <EyeOff/>}
        </button>
        <button className="icon muted" title="Add Tags or Virtual Barriers" onClick={() => edit()}><Plus/></button>
      </div>
    </div>
    {duplicates && !query && <button className="group-open" onClick={duplicates.open}><Merge/>Review duplicate labels · {duplicates.count} Group</button>}
    <label className="search">
      <Search/>
      <input ref={input} placeholder="Find an object or type “go to sofa”" aria-label="Search for objects" value={query}
        onChange={e => change(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' && objects.length && (objects.length === 1 || intent.action === 'find')) {
            execute(objects[0]); input.current?.blur()
          }
          if (e.key === 'Escape') { change(''); input.current?.blur() }
        }}/>
      {query ? <button className="icon" title="Clear Search" onClick={() => change('')}><X/></button> : <kbd>/</kbd>}
    </label>
    {intent.action === 'go' && objects.length > 0 && <small className="query-hint">
      {objects.length === 1 ? 'Press back into the car or click on the target. Start navigation' : 'Multiple matches. Please select a navigation target'}
    </small>}
    {intent.hint && <small className="query-hint">{intent.hint}</small>}
    <div className="list scroll" key={query}>
      {objects.map(obj => <button key={obj.id} className="item" onClick={() => execute(obj)}>
        {obj.frame ? <img src={obj.frame} alt=""/> : <span className={'custom-icon ' + obj.kind}><Box/></span>}
        <span><strong>{obj.name}{obj.inferred && <em>AI</em>}</strong><small>{obj.zone || dimensions(obj.size)}</small></span>
        {intent.action === 'go' ? <Navigation/> : <ChevronRight/>}
      </button>)}
      {!objects.length && <div className="empty">
        <Search/><strong>{query ? 'No match found' : 'No object to mark'}</strong>
        {query && <button className="flat" onClick={() => change('')}>Show all objects</button>}
      </div>}
    </div>
  </div>
}

interface MeasureProps {
  records: Distance[]
  start: Vec3 | null
  undo: () => void
  clear: () => void
  remove: (index: number) => void
  scale: number
  video: boolean
  calibrate: (index: number) => void
  reset: () => void
}
export function MeasurePanel({ records, start, undo, clear, remove, scale, video, calibrate, reset }: MeasureProps) {
  return <div className="panel scroll">
    <h2>Measure</h2>
    <p className="intro">Select two surface points to measure the straight-line distance.</p>
    {scale !== 1 ? <div className="row split scale-note">Scale calibrated · {scale.toFixed(3)}×<button onClick={reset}>Restore original</button></div> :
      video && <div className="scale-note">Calibrate the estimated video scale against a known length.</div>}
    <div className="guide">
      <div className={'step' + (!start ? ' current' : '')}><span>{start ? <Check/> : '1'}</span>Select the starting point</div>
      <div className="dash"/>
      <div className={'step' + (start ? ' current' : '')}><span>2</span>Select End</div>
    </div>
    {start && <Coordinates point={start}/>}
    <div className="section-head row split">
      <h3>Measurement records <span className="count">{records.length}</span></h3>
      <button className="icon" disabled={!records.length && !start} onClick={undo} title="Undo"><Undo2/></button>
    </div>
    {!records.length && <div className="empty"><Ruler/><span>No measurements yet</span></div>}
    {records.map(({ start: a, end: b, estimate, reference }, i) => <div className="record" key={i}>
      <div className="row split">
        <span className="num">{String(i + 1).padStart(2,'0')}</span>
        <strong>{meters(distance(a, b))}</strong>
        <button className="icon" title="Delete Record" onClick={() => remove(i)}><Trash2/></button>
      </div>
      {estimate && <small>Map estimation · {planLengths[estimate]} · We need to check it on site</small>}
      <small>Horizontal {meters(Math.hypot(a[0] - b[0], a[2] - b[2]))} <i/> High {meters(Math.abs(a[1] - b[1]))}</small>
      {reference?.role === 'scale' && <small>Calibration reference · Actual {reference.meters.toFixed(3)} m</small>}
      {reference?.role === 'check' && <LengthCheck record={records[i]} meters={reference.meters}/>}
      <button className="flat calibrate" onClick={() => calibrate(i)}><Ruler/>Use this length to calibrate</button>
    </div>)}
    {records.length > 0 && <button className="secondary wide" onClick={clear}>Clear Records</button>}
  </div>
}

interface LocateProps {
  room: Room
  scale: number
  status: ReturnType<typeof useWorkshop>
  result: LocalizationResult | null
  setResult: (r: LocalizationResult | null) => void
  photo: string
  setPhoto: (s: string) => void
  lens: boolean
  toggleLens: () => void
  preview: (src: string) => void
  place: (pose: Estimate) => void
}

async function pixels(src: string, {features,layout}:Room) {
  const im = new Image()
  im.src = src
  await im.decode()
  const images=new Map<number,ImageData>()
  return (layout?.zones??[features]).map(({focal:source,aspect})=>{
    const { width,focal } = photoCalibration({...features,focal:source,aspect}, im.width / im.height)
    const h = Math.round(im.height * width / im.width)
    if(!images.has(width)) {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = h
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(im, 0, 0, width, h)
      images.set(width,ctx.getImageData(0, 0, width, h))
    }
    return { image:images.get(width)!, focal }
  })
}

export function LocatePanel({ room, scale, status, result, setResult, photo, setPhoto, lens, toggleLens, preview, place }: LocateProps) {
  const file = useRef<HTMLInputElement>(null)
  const worker = useRef<Worker | null>(null)
  const [busy, setBusy] = useState(false)
  const [drag, setDrag] = useState(false)
  useEffect(() => () => { worker.current?.terminate(); worker.current = null }, [])

  async function locate(src: string) {
    if (busy) return
    setPhoto(src)
    setResult(null)
    setBusy(true)
    try {
      worker.current ??= new LocalizeWorker()
      const thread = worker.current
      thread.onmessage = (event: MessageEvent<LocalizationResult>) => {
        if ('result' in event.data) {
          const pose=event.data.result
          pose.zone=zoneName(room.layout,pose.position)
          pose.position = multiply(pose.position, scale)
        }
        setResult(event.data)
        setBusy(false)
      }
      thread.onerror = () => {
        thread.terminate()
        worker.current = null
        setResult({ message: 'Could not start positioning module. Please try again.' })
        setBusy(false)
      }
      const probes=await pixels(src,room)
      const request: LocalizationRequest = {probes,zones:room.layout?.zones,features:room.features,size:room.size,indexSource:room.indexSource}
      if (worker.current === thread) thread.postMessage(request, [...new Set(probes.map(p=>p.image.data.buffer))])
    } catch {
      setPhoto('')
      setResult({ message: 'Photo reading failed, select valid JPG, PNG or WebP Photo.' })
      setBusy(false)
    }
  }
  function load(file?: File) {
    if (!file || busy) return
    if (!['image/jpeg', 'image/webp', 'image/png'].includes(file.type) || file.size > 15 * 1024 * 1024) {
      setPhoto('')
      setResult({ message: 'Please upload 15 MB Within JPG, PNG or WebP Photo.' })
      return
    }
    void locate(URL.createObjectURL(file))
  }

  return <div className="panel scroll">
    <h2>Photo localization</h2>
    <p className="intro">Choose a photo of the same room to estimate camera position and orientation. Processing runs locally.</p>
    <input hidden ref={file} type="file" accept="image/png,image/jpeg,image/webp"
      onChange={e => { load(e.target.files?.[0]); e.target.value = '' }}/>
    <button className={'upload' + (drag ? ' drag' : '')} disabled={busy} onClick={() => file.current?.click()}
      onDragOver={e => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)}
      onDrop={e => { e.preventDefault(); setDrag(false); load(e.dataTransfer.files[0]) }}>
      {photo
        ? <><img src={photo} alt="To-do photos"/><span><FileImage/>Photo replacement</span></>
        : <><ImagePlus/><strong>Select or Drag Photo</strong><small>JPG · PNG · WebP</small></>}
    </button>
    <PhonePhoto status={status} load={load} disabled={busy}/>
    {busy && <div className="notice"><LoaderCircle className="spin"/>Matching 3D features…</div>}
    {result && ('result' in result
      ? <><LocationInfo pose={result.result} elapsed={result.elapsed} lens={lens} toggleLens={toggleLens}
        preview={() => preview(photo)}/>
        <button className="wide secondary pose-start" onClick={() => place(result.result)}><Navigation/>Start near this viewpoint</button></>
      : <div className="notice warning" role="alert"><CircleAlert/>{result.message}</div>)}
    {!!room.queries.length && <>
      <div className="section-head"><h3>Try a sample photo</h3></div>
      <div className="queries">
        {room.queries.map(q => <button key={q.image} disabled={busy}
          aria-pressed={photo === q.image} onClick={() => locate(q.image)}>
          <img src={q.image} alt=""/>{q.label}
        </button>)}
      </div>
    </>}
  </div>
}

function LocationInfo({ pose, elapsed, lens, toggleLens, preview }: {
  pose: Estimate; elapsed: number; lens: boolean; toggleLens: () => void; preview: () => void
}) {
  return <div className="pose">
    <div className="row split"><h3 className="success"><MapPin/>Located</h3>
      <button className="flat" onClick={preview}>View photo<ArrowUpRight/></button>
    </div>
    {pose.zone && <p className="linked-zone">Camera position · {pose.zone}</p>}
    <Coordinates point={pose.position}/>
    <dl>
      <div><dt>Internal / Match Point</dt><dd>{pose.inliers} / {pose.matches}</dd></div>
      <div><dt>Median reprojection error</dt><dd>{pose.error.toFixed(2)} px</dd></div>
      <div><dt>Confidence</dt><dd>{pose.confidence}</dd></div>
      <div><dt>Calculating Time</dt><dd>{elapsed} ms</dd></div>
    </dl>
    <button className="primary wide" onClick={toggleLens}><Camera/>{lens ? 'Back to Panorama' : 'View camera pose'}</button>
  </div>
}

const statuses = {
  idle: 'Ready', moving: 'Navigating automatically', driving: 'Manually driving', paused: 'Paused', arrived: 'Arrived',
  blocked: 'Obstruction stopped', unreachable: 'Unreachable. Choose another destination.',
}
const directions = [
  ['forward', ArrowUp, 'Forward'], ['left', ArrowLeft, 'Turn left'],
  ['back', ArrowDown, 'Reverse'], ['right', ArrowRight, 'Turn right'],
] as const

function GoalPicker({ items, goTo, stats, viewer, floor }: {
  items: Landmark[]; goTo: (item: Landmark) => void; stats: RobotStats; viewer: RoomView | null
  floor: (item:Landmark) => void
}) {
  const [command, setCommand] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [issue, setIssue] = useState<MissionProblem | null>(null)
  const [decisions, setDecisions] = useState<Decisions>({})
  const parts = stops(command)
  const multi = parts.length > 1
  const response = resolveIntent(items, command, stats.position)
  if (!items.length) return null
  const named=items.filter(o => o.kind !== 'obstacle' && !/[,;→]/.test(o.name))
  const a=named[0],b=named.find(o=>o.zone!==a.zone)??named[1]
  const label=(item:Landmark)=>(item.zone?item.zone+' ':'')+item.name
  const example = b && label(a)!==label(b) ? 'go to ' + label(a) + ', go to ' + label(b) + ', return to start' : ''
  function change(text: string) {
    setIssue(null)
    setDecisions({})
    setExpanded(true)
    setCommand(text)
  }
  function run(text: string, picks = decisions) {
    if (!viewer) return
    const problem = viewer.runMission(text,picks)
    setIssue(problem)
    setDecisions(problem ? picks : {})
    setCommand(problem ? text : '')
    setExpanded(!!problem)
    return !problem
  }
  function choose(item: Landmark) {
    if (command.trim()) {
      run(command,{...decisions,[(issue?.index ?? 0)+1]:item.id})
      return
    }
    goTo(item)
    setIssue(null)
    setCommand('')
    setExpanded(false)
  }
  const candidates = issue?.choices ?? (multi ? [] : response.items)
  const inspect = (item:Landmark) => {setIssue(null);floor(item)}
  return <div className="goal-search">
    <form className="search" onSubmit={e => {
      e.preventDefault()
      if (command.trim()) {
        if (run(command)) e.currentTarget.querySelector('input')?.blur()
      } else setExpanded(true)
    }}>
      <Navigation/>
      <input aria-label="Enter Navigation Target" placeholder="Enter stops, separated by commas" value={command} maxLength={400}
        onFocus={() => setExpanded(true)} onChange={e => change(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') { setExpanded(false); e.currentTarget.blur() } }}/>
      {expanded ? <button className="icon" type="button" title="Close Target List" onClick={() => setExpanded(false)}><X/></button> :
        <button className="icon" type="button" title="Target Selection" onClick={() => setExpanded(true)}><ChevronRight/></button>}
    </form>
    {expanded && <div className="goals scroll">
      {!command && example && <button className="row route-example" onClick={() => change(example)}><Route/>{example}</button>}
      {multi && !issue ? <button className="row split route-start" onClick={() => run(command)}>
        <span>{parts.join(' → ')}</span><small>Let’s go<ChevronRight/></small>
      </button> : <p>{issue?.message || (!response.items.length ? 'No target. Try the name or alias of the object.' : response.hint || (response.items.length > 1 ? 'Please select a navigation target' : 'Click on the target or press back into the car'))}</p>}
      {issue?.distances && <p>Distance from {issue.index ? 'previous stop' : 'current position'}</p>}
      {issue?.blocked && <button className="row route-example" onClick={()=>inspect(issue.blocked!)}>
        <MapPin/>Look around the target
      </button>}
      {candidates.map((item,i) => {
        const d = issue?.distances?.[i]
        const duplicate = candidates.some(o=>o.id!==item.id && label(o)===label(item))
        return <button key={item.id} className="row split" onClick={() => d===null ? inspect(item) : choose(item)}>
          <span>{label(item)}{duplicate && <small>X {meters(item.center[0])} Z {meters(item.center[2])}</small>}</span>
          <small className={d===null?'blocked-stop':undefined}>{d===null ? <><MapPin/>Unreachable · View</> : d===undefined ?
            meters(Math.hypot(item.center[0] - stats.position[0], item.center[2] - stats.position[1]))+' Line' : meters(d)}
            {d!==null && <ChevronRight/>}</small>
        </button>
      })}
      {issue?.canSkip && <button className="row split skip-stop" onClick={() => run(command,{...decisions,[issue.index+1]:null})}>
        Skip stop {issue.index+1} and continue<ChevronRight/>
      </button>}
    </div>}
  </div>
}

export function SimPanel({ viewer, stats, grid, toggle, objects, goTo, follow, floor }: {
  viewer: RoomView | null; stats: RobotStats | null; grid: boolean; toggle: () => void
  objects: Landmark[]; goTo: (item: Landmark) => void; follow: boolean; floor: (item?: Landmark) => void
}) {
  const [key, setKey] = useState<Movement | null>(null)
  const [failed, setFailed] = useState(false)
  const manual = (command: Movement, down: boolean) => {
    setKey(down ? command : null)
    viewer?.manual(command, down)
  }
  const active = stats?.state === 'moving' || stats?.state === 'paused'
  const progress = stats?.mission ?? stats?.recovery
  useEffect(() => { setFailed(false) }, [stats?.recovery])
  return <div className="panel scroll">
    <h2>Navigation</h2>
    <button className="flat floor-open" disabled={!viewer} onClick={()=>floor()}><MapPin/>Floor and starting point</button>
    <p className="intro">Choose an object or click a floor cell. Use WASD or the arrow keys to drive.</p>
    {stats ? <>
      {viewer?.ground.layout && <p className="linked-zone">Car position · {viewer.ground.layout.zones[zoneIndex(viewer.ground.layout,stats.position)].name}</p>}
      <GoalPicker items={objects} goTo={goTo} stats={stats} viewer={viewer} floor={floor}/>
      {progress && <div className="route-progress" aria-live="polite">
        <span>{stats.recovery ? 'Resume · ' : ''}Stop {progress.index + 1} of {progress.stops.length}</span>
        {(active || stats.recovery) && <button className="flat" onClick={() => viewer?.stopRoute()}>End route</button>}
        <p>{progress.stops.map((name,i) => <span key={i}>{i > 0 && ' → '}
          {i === progress.index ? <strong>{name}</strong> : name}</span>)}</p>
        {!!progress.skipped.length && <p className="omitted">Skipped stops · {progress.skipped.join(', ')}</p>}
        {stats.recovery && failed && <p className="omitted">Route blocked. Check the floor or reposition the rover.</p>}
      </div>}
      {stats.goal && <div className="goal-note">
        <b>{stats.goal.name}</b>
        <small>{stats.state === 'unreachable' ? 'has no reachable viewpoint' :
          stats.state === 'arrived' && stats.goal.clearance !== undefined ? 'Distance to the border ' + meters(stats.goal.clearance) :
          'Remaining ' + meters(stats.remaining || 0)}</small>
      </div>}
      {stats.state==='unreachable' && stats.goal && <button className="flat floor-open" onClick={()=>floor(objects.find(o=>o.id===stats.goal?.id))}>
        <MapPin/>Look around the target
      </button>}
      <div className={'sim-status ' + (['blocked', 'unreachable'].includes(stats.state) ? 'warning' : '')}>
        <span className="dot"/>{stats.mission?.observing && stats.state === 'moving' ? 'Observing target' :
          stats.state==='arrived' && progress?.skipped.length ? 'Remaining stops complete' : statuses[stats.state]}
      </div>
      <div className="readings drive-stats">
        <span><small>Distance</small><b>{meters(stats.traveled)}</b></span>
        <span><small>Collisions</small><b>{stats.collisions}</b></span>
        <span><small>Takeovers</small><b>{stats.takeovers}</b></span>
      </div>
      <div className="row">
        <button className="primary wide" disabled={!!stats.recovery && stats.state==='driving'}
          onClick={() => stats.recovery ? setFailed(!viewer?.recoverRoute()) : active ? viewer?.pauseRoute() : viewer?.navigate()}>
          {stats.state === 'moving' ? <Pause/> : <Play/>}
          {stats.recovery ? 'Continue from current position' : stats.state === 'moving' ? 'Pause Navigation' : stats.state === 'paused' ? 'Continue navigation' : 'Run demo'}
        </button>
        <button className="icon secondary" title="Reset rover" onClick={() => viewer?.resetRobot()}><RotateCcw/></button>
      </div>
      <button className="switch follow-switch" aria-pressed={follow} onClick={() => viewer?.setFollow(!follow)}><Camera/>First-person view<span/></button>
      <div className="section-head row split"><h3>Manual control</h3><span className="muted">Hold to drive</span></div>
      <div className="dpad">
        {directions.map(([command, Arrow, name]) => <button key={command} title={name} aria-pressed={command === key}
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); manual(command, true) }}
          onLostPointerCapture={() => manual(command, false)}
          onKeyDown={e => { if (e.key === ' ') manual(command, true) }}
          onKeyUp={e => { if (e.key === ' ') manual(command, false) }}>
          <Arrow/>
        </button>)}
      </div>
      <button className="switch" disabled={follow} aria-pressed={grid && !follow} onClick={toggle}><MonitorPlay/>Show floor grid<span/></button>
      {grid && !follow && <div className="legend"><span>Accessible</span><span>Buffer</span><span>Obstacle</span></div>}
      <p className="fine">The rover is 32 cm tall and 36 cm wide. Collision checks use a 5 cm grid. Unknown cells are blocked.</p>
    </> : <div className="notice">Insufficient connected floor.</div>}
  </div>
}
