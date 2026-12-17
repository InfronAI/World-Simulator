import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowRight, Cable, Check, ChevronDown, ChevronRight, CircleCheck, CloudOff, Database, Download,
  FileArchive, Film, FolderInput, FolderOpen, FolderPlus, Layers, LoaderCircle, Monitor, PencilLine, Play, QrCode,
  RefreshCw, ScanLine, Smartphone, Trash2, Upload, Wifi, X,
} from 'lucide-react'
import { activeJob, matchOriginals, maxUpload, methodLabel, movieExt, reviewTargets, scanId, type Alternate, type DeviceInfo, type PhoneLink,
  type Quality, type RoomProject, type ScanJob, type SceneRecord, type WorkshopStatus } from './capture'
import { loadArchive, type Room } from './scene'
import { removeLibraryDraft, type Timeline } from './project'
import { guideUrl, isPortable } from './routes'
import { ScanChoices, WiFiCard } from './WiFiCard'
import './workshop.css'

const api = '/api/workshop'
const savedURL = (id: string) => api + '/scenes/' + id
const bytes = (n: number) => (n / 1024 ** 2).toFixed(1) + ' MB'
const percent = (p: number) => Math.round(p * 100) + '%'

export async function loadSaved(id: string) {
  if (!scanId.test(id) || isPortable) throw new Error('Invalid local scene.')
  const response = await fetch(savedURL(id) + '.zip', { cache: 'no-store' })
  if (!response.ok) throw new Error('We can’t find this scene. Please re-select the site.')
  const room = await loadArchive(await response.blob())
  room.libraryId = id
  // Begin while the browser decodes the mesh and atlas. This optional result
  // is never serialized in the workspace or requested for local file imports.
  if (room.survey && room.support) {
    room.visibilityMask = fetch(savedURL(id) + '/visibility', {method:'POST', cache:'no-store',
      headers:{'X-World-Workshop':'1'},signal:AbortSignal.timeout?.(27000)})
      .then(async r=>r.status===200 && r.headers.get('content-type')==='application/octet-stream'
        ? new Uint8Array(await r.arrayBuffer()) : undefined)
      .catch(()=>undefined)
  }
  return room
}

async function request<T = unknown>(path: string, method = 'GET', name?: string, body?: Blob): Promise<T> {
  const res = await fetch(api + path, { method, body, cache: 'no-store', headers: {
    'X-World-Workshop': '1', ...(name && { 'X-World-Name': encodeURIComponent(name) }),
    ...(body && { 'Content-Type': 'application/octet-stream' }),
  } })
  if (!res.headers.get('content-type')?.includes('application/json')) throw new Error('Unconnected Mac Graphical services.')
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || 'The current workstation is not available for the time being.')
  return data as T
}

export function currentProject(data?:WorkshopStatus|null) {
  return data?.projects?.find(item=>item.id===data.activeProject)
}

export async function homeProject() {
  const data=await request<WorkshopStatus>('/status')
  return data.projects?.length===1 && !data.scenes.length && data.projects[0].name==='Default project' ? undefined : currentProject(data)
}

export function saveCopy(source: string, name: string, timeline: Timeline) {
  return request<SceneRecord>('/scenes/' + source + '/copies', 'POST', name, new Blob([JSON.stringify(timeline)]))
}

export function useWorkshop(visible: boolean) {
  const [data, setData] = useState<WorkshopStatus | null>(null)
  const [offline, setOffline] = useState(isPortable)
  const counter = useRef(0)
  const refresh = useCallback(async () => {
    if (isPortable) return
    const generation = ++counter.current
    try {
      const status = await request<WorkshopStatus>('/status')
      if (generation === counter.current) { setData(status); setOffline(false) }
    } catch {
      if (generation === counter.current) setOffline(true)
    }
  }, [])
  const running = activeJob(data?.job)
  const waiting = !!data?.phone || !!data?.wifi?.transfer || !!data?.wifi?.pairing
  const wireless = !!data?.wifi && data.wifi.state !== 'off'
  useEffect(() => {
    if (isPortable) return
    void refresh()
    if (visible || running || waiting || wireless) {
      const timer = window.setInterval(refresh, running || waiting ? 1300 : visible && wireless ? 2000 : 6500)
      return () => clearInterval(timer)
    }
  }, [running, waiting, visible, wireless, refresh])
  return { data, offline, refresh }
}

export function SceneUpgrade({room, status, started, action='photos'}: {
  room:Room; status:ReturnType<typeof useWorkshop>; started:()=>void; action?:'photos'|'refine'|'balance'|'rim'|'edge'
}) {
  const refine=action==='refine', balance=action==='balance', rim=action==='rim', edge=action==='edge'
  const [match,setMatch]=useState<{count:number;found:number}|null>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const wifi=status.data?.wifi
  const scans=wifi?.device?.scans
  const survey=room.survey, total=room.capture!.registered
  useEffect(()=>{
    let current=true
    if (survey) void survey.text().then(text=>matchOriginals(JSON.parse(text),total,scans??[]))
      .then(ids=>{if (current) setMatch(ids && {count:ids.length,found:ids.filter(Boolean).length})})
      .catch(()=>{if (current) setMatch(null)})
    return ()=>{current=false}
  },[survey,total,scans])
  const submit=async()=>{
    setBusy(true)
    setError('')
    try {
      await request('/scenes/'+room.libraryId+'/'+action,'POST')
      await status.refresh()
      started()
    } catch(e) {setError((e as Error).message)}
    finally {setBusy(false)}
  }
  if (match===null) return <p>Synchronising folder. We can re-program it from the original scan.</p>
  const reason = !match ? 'Checking original position…' :
    !wifi?.device || status.offline ? 'Please Wi-Fi open“World Capture”, Keep App in the foreground.' :
    wifi.plan || wifi.transfer || wifi.device.busy || activeJob(status.data?.job) ? 'Please wait until the shooting, transmission or drawing is over.' :
    match.found!==match.count ? 'The original records on the cell phone are incomplete.' : ''
  return <>
    <div className="row split"><h3>{edge?'Recover the margin with the original scan':rim?'Colouring for supplement from nearby position':balance?'We’ll reduce the colours with multiple originals':refine?'Fill the gap with the original scan and re-tweet the high texture':'from iPhone Upgrade Texture'}</h3>
      {match && <small>Match {match.found} / {match.count} Group Scan</small>}</div>
    {edge ? <>
      <p>Mac The original scan will be read on a temporary basis and the colour, depth and mask of multiple slots will be checked.Just follow the already existing grid, off the ground 20 Within centimetres and invisible areas remain as they are.</p>
      <p>It takes a few minutes to process. After saving a copy, you can view the new surface by its original position. The scenes and cell phone records are kept and the temporary files are cleared.</p>
      {!room.capture?.surface?.refinement && <p>If you need to upgrade the textures or local modifications, please complete these steps first.</p>}
    </> : rim ? <p>Mac It will read the matching original scan temporarily and collect colours for small gaps in the ceiling and vertical surfaces.Saved copies only keep colour samples and estimates only for browsing.Clear temporary photos after completion.</p> : balance ? <>
      <p>Fits for a dark and colorful landscape on the edges of the furniture.Mac Reads the original scan temporarily and corrects exposure differences in multiple slots.Just keep the color of less than five photos.</p>
      <p>If there’s enough observations, it’s also colored for the estimates. The copy can be returned to the original color, with the original grid and texture.Follow-up editor and joint reconstruction materials remain on the scene and the photos are cleared when they are processed.</p>
    </> : refine ? <>
      <p>Mac The original scan will be received on a temporary basis and the depth will be reestimated. Only add to local surfaces with the same depth and colour after the change of position and level the wall.Unsupported area retains a tip.</p>
      <p>Mac They re-select the areas to be re-enacted, check the screens, and keep the original textures when the photos are not covered.Estimating that the supplement is used only for browsing, not for measurements and navigation.</p>
      <p>It takes a few minutes to process. The results were saved as copies, the scenes were kept as editor records and the joint reconstruction material.Clear provisional files after completion.</p>
    </> : <p>After clicking the bottom button, Mac A matching scan package will be received on an ad hoc basis, and the original image will be retraced and the scene will be saved.Clear temporary material after completion. The new scene will retain the original results of the original map and will not contain follow-up editing and joint reconstruction materials.</p>}
    {reason && <p role="status">{reason}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <button className="primary" disabled={!!reason || busy} onClick={submit}>
      {busy?<LoaderCircle className="spin"/>:<Layers/>}{edge?'Generate a copy of the edge refined':rim?'Generate a colour copy of the side':balance?'Generate proof copy':refine?'Generate refined copies':'Generate Quality Copy'}</button>
  </>
}

export function SceneRepair({room,status,started}:{
  room:Room; status:ReturnType<typeof useWorkshop>; started:()=>void
}) {
  const [choices,setChoices]=useState<Alternate[]>()
  const [choice,setChoice]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const base=room.libraryId!
  useEffect(()=>{
    let current=true
    void request<Alternate[]>('/scenes/'+base+'/alternates')
      .then(data=>{if (current) {setChoices(data); setChoice(data[0]?.id??'')}})
      .catch(e=>{if (current) setError((e as Error).message)})
    return ()=>{current=false}
  },[base])
  const submit=async()=>{
    if (!choice || busy) return
    setBusy(true)
    setError('')
    try {
      const query = new URLSearchParams({source:'repair',base,extra:choice})
      await request('/build?'+query,'POST',room.name.slice(0,38)+' · Combine views')
      await status.refresh()
      started()
    } catch(e) {setError((e as Error).message)}
    finally {setBusy(false)}
  }
  const item=choices?.find(c=>c.id===choice)
  const running=activeJob(status.data?.job)
  return <>
    <div className="row split"><h3>Get the surface back from the other version</h3><small>Only on-line processing</small></div>
    {!choices && !error && <p role="status">Checking scan batch and camera tracks…</p>}
    {choices?.length===0 && <p>There’s no other re-establishment of a fully coherent and partially complete view in the scenery. You can switch the scene with the bottom tip.</p>}
    {choices && item && <>
      <select className="alternate-source" aria-label="Select Same Location Rebuilding" value={choice}
        onChange={e=>setChoice(e.target.value)}>
        {choices.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <p>Corresponding {room.capture!.registered} Other Organiser {item.betterViews} A higher one.Mac It would exclude the lack of multi-dimensional support or cover-up of the original surface, and the actual recovery could be smaller.</p>
      <p>Keep the original grid and tabs of the current scene and save a copy of the restoration results.Follow-up editor and joint reconstruction materials left on the scene. You don’t have to connect to your cell phone.</p>
      <button className="primary" onClick={submit} disabled={busy || running || status.offline}>
        {busy?<LoaderCircle className="spin"/>:<Layers/>}{running?'Mapping task in progress':'Generate a copy of the complementary restoration'}</button>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </>
}

export function QualityReport({ q }: { q: Quality }) {
  const t=q.surface?.texture
  const balance=q.surface?.balance
  const r=q.surface?.refinement
  const repair=q.surface?.edge ?? q.surface?.repair
  return <div className="quality">
    <div className="quality-numbers">
      <div><b>{q.used} <em>/ {q.extracted}</em></b><small>Fused / extracted frames</small></div>
      <div><b>{percent(q.medianValidFraction)}</b><small>{q.extension ? 'Base depth validity' : 'Median valid depth'}</small></div>
      <div><b>{q.objects}</b><small>Object candidates</small></div>
      <div><b>{q.features.toLocaleString()}</b><small>Localization features</small></div>
    </div>
    {q.walk && <p><b>Free scan</b> Depth estimation used {q.walk.selected} views and skipped {q.walk.duplicates} duplicates and {q.walk.rejected} low-quality frames. The phone retains the originals.</p>}
    {balance && <p><b>Color correction</b> Multiple photos support {balance.corrected.toLocaleString()} vertices. Compare the colors in Quality analysis.</p>}
    {t && <p><b>HD textures · {t.minEdge && t.minEdge+'–'}{t.edge} px</b> Photos from {t.photos} viewpoints cover {t.photographed.toLocaleString()} triangles. Other surfaces retain their fused colors.</p>}
    {repair && <p><b>{q.surface?.edge?'Edge refinement':'Combined views'}</b> Coverage improved in {repair.improvedViews} views, recovering {(repair.missingBefore-repair.missingAfter).toLocaleString()} rays. Inspect the original gaps in Quality analysis.</p>}
    {r && <p><b>Local refinement</b> Added {r.addedTriangles.toLocaleString()} triangles. Missing rays decreased from {r.missingBefore.toLocaleString()} to {r.missingAfter.toLocaleString()}.</p>}
    {q.surface && <p><b>View coverage {(100*q.surface.viewCoverage).toFixed(1)}%</b> Across {q.registered} viewpoints, {q.surface.weakViews} fell below 80% coverage. This excludes estimated surfaces.
      {!!reviewTargets(q.surface).length && ' Select View Gaps to revisit the orange markers.'}
      {q.surface.previewTriangles > 0 && ' Highlight estimated surfaces to inspect inferred areas.'}</p>}
    {q.extension && <p>Combined “{q.extension.base}” with “{q.extension.extra}”. {q.extension.inliers.toLocaleString()} of {q.extension.matches.toLocaleString()} matches agreed. Median 3D residual was {(q.extension.residual * 100).toFixed(1)} cm. {q.extension.joint ? 'Joint reconstruction produced '+q.extension.triangles!.toLocaleString()+' triangles' : 'Added '+q.extension.addedTriangles.toLocaleString()+' triangles'} and {q.extension.addedObjects} new object candidates. Orange marks the original path and blue marks the rescan.</p>}
    <p>Registered {q.registered} frames at a voxel size of {(q.voxel * 100).toFixed(1)} cm.
      {q.input === 'video' ? ` Scale assumes a camera height of ${q.cameraHeight ?? 'about 1.4'} m. Check a known length before measuring.`
        : q.method === 'motion' ? ' Depth from images and poses can miss thin or reflective surfaces.' : ' Sensor depth can contain noise.'}
      {(q.floor === 'estimate' || q.alignment === 'estimate') && ' Verify the floor height.'}
      {(q.used / q.extracted < .6 || q.medianValidFraction < .4) && ' Rescan floors, corners and gaps.'}</p>
  </div>
}

interface DeviceProps {
  device: DeviceInfo | null
  checking: boolean
  refresh: () => void
  scan: string
  select: (id: string, name: string) => void
  imageCapture?: () => void
}
function Device({ device, checking, refresh, scan, select, imageCapture }: DeviceProps) {
  return <div className="device">
    <div className="row">
      <div className={'device-icon' + (device?.connected ? ' connected' : '')}><Smartphone/></div>
      <div className="source-status">
        <h3>{checking ? 'Checking iPhone' : device?.connected ? device.model + ' · USB Connected' : 'Pass USB Connect iPhone'}</h3>
        <p>{device?.message ?? 'Unlock your cell phone and trust this one Mac.'}</p>
      </div>
      <button className="icon" onClick={refresh} disabled={checking} title="Refresh Device" aria-label="Refresh Device"><RefreshCw className={checking ? 'spin' : ''}/></button>
    </div>
    {device?.guide && <details>
      <summary><ScanLine/>World Capture {device.version} · How to follow the phone?<ChevronRight/></summary>
      <p>in“World Capture”points“Start free scan”.Walk slowly along the room and let the corner, the furniture and the ground go into the mirror.Maintain after completion App At the foreground, paired Mac Auto-selection and drawing.</p>
      <p>The green dot on the phone means we’re clear. Orange slants are recommended again.Recoup is open“Live guidance”Then we’ll clean up the same set of furniture, then we’re gonna locate it, then it’s gonna clean up inside and outside the line. Change items before changing rooms.</p>
      <a href={guideUrl + '#phone-guide'} target="_blank" rel="noopener">Look at the cell phone view</a>
    </details>}
    {imageCapture && <details>
      <summary><Film/>using USB Import Camera Video<ChevronRight/></summary>
      <p>Unlock the phone. Open it Mac“Image Capture”.Select in Device Bar iPhone, Import only the video you want to create, then drag the file to“Local files”Medium.</p>
      <button onClick={imageCapture} className="secondary usb-guide"><Upload/>Open“Image Capture”</button>
    </details>}
    {!device?.installed && <details>
      <summary><Cable/>Install Native Collections<ChevronRight/></summary>
      <p>in Xcode of Apple Accounts Other Organiser.Unlock device and enable developers mode, and then run in the project directory</p>
      <code>npm run iphone:install</code>
      <p>in“World Capture”Start and finish a scan, keep your cell phone unlocked, refresh here.Videos taken by a normal camera can be sent directly.</p>
    </details>}
    {device?.installed && <div className="scan-list">
      <p>{device.lidar ? 'Support LiDAR Depth' : 'Use ARKit Position and multi-view depth'} · Import only selected records</p>
      <ScanChoices records={device.scans} selected={scan} choose={select}/>
    </div>}
  </div>
}

function TransferBox({ link, toggle, busy }: { link: PhoneLink | null; toggle: () => void; busy: boolean }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (link) {
      setNow(Date.now())
      const t = window.setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(t)
    }
  }, [!!link])
  const sec = Math.max(0, Math.ceil(((link?.expires || 0) - now) / 1000))
  const countdown = Math.floor(sec / 60) + ' min ' + String(sec % 60).padStart(2, '0') + ' s'
  return <div className="phone-inbox">
    {!link ? <>
      <div className="row"><QrCode/><h3>Photo taken with a system camera, no need to install App</h3></div>
      <p>Turn on the lights. Take the back 1× Walking through it 15–60 s. Keep the lens high and steady, so that the ground and furniture overlap in the adjacent image.</p>
      <button className="primary wide" disabled={busy} onClick={toggle}><Wifi/>Turn on the sweep code</button>
      <small>It’s only credible Wi-Fi Under Use.LAN HTTP Transfer, a file, 5 Minutes valid.</small>
    </> : <div className="row link-status">
      {link.state === 'waiting' && <img className="qr" alt="Use iPhone Camera Scanning" src={link.qr}/>}
      <div>
        {link.state === 'waiting' ? <>
          <h3>using iPhone Camera Scanning</h3>
          <p>Connect to the same trusted Wi-Fi, Scanning{link.purpose === 'photo' ? 'Photos or drawings' : 'Filming or selecting files'}.{countdown}Post-deactivating.</p>
        </> : link.state === 'receiving' ? <>
          <h3>Receiving · {bytes(link.bytes)}</h3>
          <progress max={link.total} value={link.bytes}/>
        </> : <>
          <h3><CircleCheck/> Received {link.fileType?.toUpperCase()} · {bytes(link.bytes)}</h3>
          <p>Received Closed. Use {countdown} Internal{link.purpose === 'photo' ? 'Locate' : 'Build scene'}.</p>
        </>}
        <button className="flat" onClick={toggle} disabled={busy}><X/>{link.state === 'ready' ? 'Discard temporary documents' : 'Close Received'}</button>
      </div>
    </div>}
  </div>
}

export function PhonePhoto({ status, load, disabled }: {
  status: ReturnType<typeof useWorkshop>; load: (file: File) => void; disabled: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const link = status.data?.phone
  if (!status.data?.ready || status.offline) return null
  async function act(operation: 'start'|'stop'|'read') {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (operation === 'read') {
        const response = await fetch(api + '/transfer/photo', { method:'POST', headers: { 'X-World-Workshop': '1' } })
        if (!response.ok) throw new Error('Can’t accept this photo. Please re-scan it.')
        load(new File([await response.blob()], 'iPhone.jpg', { type: 'image/jpeg' }))
      } else await request('/transfer?purpose=photo', operation === 'start' ? 'POST' : 'DELETE')
      await status.refresh()
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false) }
  }
  return <div className="workshop incoming-photo">
    {!link ? <>
      <button className="secondary wide" disabled={disabled || busy} onClick={() => act('start')}><QrCode/>using iPhone Scanning photos</button>
      <small>Trust only Wi-Fi · LAN HTTP Single Transfers</small>
    </> : link.purpose === 'photo' ? <>
      <TransferBox link={link} toggle={() => act('stop')} busy={busy}/>
      {link.state === 'ready' && <button className="primary wide" disabled={disabled || busy} onClick={() => act('read')}><ScanLine/>Positioning with Photo</button>}
    </> : <p>“iPhone Scan”I’m receiving the file. Please process the transmission.</p>}
    {error && <div role="alert" className="notice warning">{error}</div>}
  </div>
}

function Progress({ job, busy, open, dismiss }: {
  job: ScanJob; busy: boolean; open: (id: string) => void; dismiss: () => void
}) {
  return <div className={'job ' + job.state} role="status">
    <div className="row split"><h3>{activeJob(job) ? <LoaderCircle className="spin"/> : job.state === 'done' && <CircleCheck/>}{job.name}</h3>
      {activeJob(job) && <b>{job.percent}%</b>}</div>
    <p>{job.text}</p>
    {activeJob(job) && <>
      <progress value={job.percent} max="100"/>
      <p>Can close this window to continue browsing. Keep Mac And local services run.</p>
    </>}
    {job.quality && <QualityReport q={job.quality}/>}
    <div className="row job-actions">
      {job.state === 'done' && <button className="primary" disabled={busy} onClick={() => open(job.id)}>Open a new scene<ArrowRight/></button>}
      <button className="secondary" disabled={busy || job.state === 'cancelling'} onClick={dismiss}>{activeJob(job) ? 'Cancel Chart' : job.state === 'done' ? 'Keep collecting' : 'Returns Settings'}</button>
    </div>
  </div>
}

function ProjectBar({ data, busy, expanded, change }: {
  data: WorkshopStatus
  busy: boolean
  expanded: boolean
  change: (path:string,method:string,name?:string)=>Promise<boolean>
}) {
  const [show,setShow]=useState(expanded)
  const [edit,setEdit]=useState<'add'|'rename'>()
  const [name,setName]=useState('')
  const current=currentProject(data)
  if (!current) return null
  const locked=!!(activeJob(data.job) || data.phone || data.wifi?.transfer || data.wifi?.plan || data.wifi?.device?.busy)
  const start=(type:'add'|'rename')=>{setName(type==='add'?'':current.name);setEdit(type)}
  return <section className="room-projects" aria-label="Local project">
    <div className="row">
      <button className="project-current" aria-expanded={show} aria-label={'Switch project, Current'+current.name}
        onClick={()=>{setShow(!show);setEdit(undefined)}}>
        <FolderOpen/><span><small>Current item</small><strong>{current.name}</strong></span><ChevronDown/>
      </button>
      <button className="icon" title="Rename Item" aria-label="Rename Item" disabled={locked||busy} onClick={()=>start('rename')}><PencilLine/></button>
      <button className="secondary" disabled={locked||busy} onClick={()=>start('add')}><FolderPlus/>New Item</button>
    </div>
    {locked && <small className="project-hint">Toggle items after filming, transmitting or drawing</small>}
    {edit && <form className="row project-edit" onSubmit={async e=>{
      e.preventDefault()
      if (await change(edit==='add'?'/projects':'/projects/'+current.id,edit==='add'?'POST':'PATCH',name.trim())) setEdit(undefined)
    }}>
      <input autoFocus maxLength={48} placeholder="Project name, e.g., living room" aria-label="Title of project" value={name} onChange={e=>setName(e.target.value)}/>
      <button className="flat" type="button" onClick={()=>setEdit(undefined)}>Cancel</button>
      <button className="primary" disabled={!name.trim()||locked||busy}>{edit==='add'?'Create and Switch':'Save'}</button>
    </form>}
    {show && !edit && <div className="project-list scroll">
      {data.projects?.map(p=><button key={p.id} aria-pressed={current.id===p.id} disabled={busy||locked}
        onClick={()=>{if(current.id===p.id) setShow(false); else void change('/projects/'+p.id+'/select','POST')}}>
        {p.head ? <img src={savedURL(p.head)+'.jpg'} alt=""/> : <FolderOpen/>}
        <span>{p.name}</span><small>{p.count} The scene</small>{current.id===p.id ? <Check/>:<ChevronRight/>}
      </button>)}
    </div>}
  </section>
}

function Library({ list, current, busy, open, update, merge, locked, clear, projects, move }: {
  projects: RoomProject[]
  move: (scene:string,project:string)=>Promise<boolean>
  list: SceneRecord[]
  current?: string
  busy: boolean
  open: (id: string) => void
  update: (id: string, name?: string) => void
  merge: (base: string, extra: string, name: string, joint:boolean, keep:boolean) => void
  clear: (id:string) => void
  locked: boolean
}) {
  const [edit, setEdit] = useState('')
  const [confirm, setConfirm] = useState('')
  const [value, setValue] = useState('')
  const [detail, setDetail] = useState('')
  const [base, setBase] = useState('')
  const [extra, setExtra] = useState('')
  const [name, setName] = useState('')
  const [joint,setJoint] = useState(true)
  const [retain,setRetain] = useState(false)
  const [removeInputs,setRemoveInputs] = useState('')
  const [moving,setMoving]=useState('')
  const [destination,setDestination]=useState('')
  const jointPossible = !!list.find(o => o.id===base)?.fusionBytes && !!list.find(o=>o.id===extra)?.fusionBytes
  const originals = list.filter(item => !item.copy)
  if (!list.length) return <div className="library-empty"><Database/><h3>No scenes to save</h3><p>Import videos, scan mobile phones or run an exercise, and when done, they will be automatically stored on this stage Mac Go! Go!.</p></div>
  return <div className="library">
    {list.map(item => <div key={item.id} className="library-item">
      <div className="row">
        <button className="cover" title="Open 3D scenes" disabled={busy} onClick={() => open(item.id)}><img alt="" src={savedURL(item.id)+'.jpg'}/></button>
        {edit === item.id ? <form className="row rename" onSubmit={e => { e.preventDefault(); update(item.id, value); setEdit('') }}>
          <input autoFocus aria-label="Change scene name" value={value} onChange={e => setValue(e.target.value)} maxLength={48}/>
          <button className="icon" title="Save Name" disabled={!value.trim() || busy}><Check/></button>
          <button className="icon" title="Cancel" type="button" onClick={() => setEdit('')}><X/></button>
        </form> : <>
          <button className="library-title" disabled={busy} onClick={() => open(item.id)}>
            <strong>{item.name}{current === item.id && <small>Current</small>}</strong>
            <small>{item.copy ? 'Working copy · ' + item.copy.scale.toFixed(3) + '×' : methodLabel(item.quality)} · {item.quality.used} frames · {bytes(item.bytes)}</small>
            <small>{new Date(item.created).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small>
          </button>
          <button className="secondary" disabled={busy} onClick={() => open(item.id)}>Open</button>
        </>}
      </div>
      <div className="row library-actions">
        <button className="flat" onClick={() => setDetail(detail === item.id ? '' : item.id)}>Chart report<ChevronRight className={detail === item.id ? 'down' : ''}/></button>
        {!item.copy && originals.length > 1 && <button className="flat merge-toggle" disabled={busy || locked} onClick={() => {
          setJoint(true);setRetain(false)
          setBase(base === item.id ? '' : item.id)
          setExtra((originals.find(o=>o.id!==item.id && o.fusionBytes) ?? originals.find(o => o.id !== item.id)!).id)
          setName(item.name.slice(0,40) + ' · Rescan')
          setEdit('')
          setConfirm('')
        }}><Layers/>Merge scans</button>}
        {projects.length>0 && <button className="icon" title="Move to Other Items" aria-label="Move to Other Items" disabled={busy||locked}
          onClick={()=>{setMoving(moving===item.id?'':item.id);setDestination('');setConfirm('');setEdit('')}}><FolderInput/></button>}
        <button className="icon" disabled={busy} title="Rename" onClick={() => { setValue(item.name); setEdit(item.id); setConfirm('') }}><PencilLine/></button>
        <a className="icon" title="Download ZIP Scene archive" href={savedURL(item.id)+'.zip'} download={item.name + '.zip'}><Download/></a>
        <button className="icon" disabled={busy || current === item.id} title={current === item.id ? 'Please switch to another scene' : 'Remove local scene'}
          onClick={() => { setEdit(''); setConfirm(item.id) }}><Trash2/></button>
      </div>
      {moving===item.id && <div className="row project-move">
        <select aria-label="Target items" value={destination} onChange={e=>setDestination(e.target.value)}>
          <option value="">Select Target Item</option>
          {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <button className="flat" onClick={()=>setMoving('')}>Cancel</button>
        <button className="secondary" disabled={busy||locked||!destination} onClick={async()=>{
          if(await move(item.id,destination)) setMoving('')
        }}>Move this scene</button>
      </div>}
      {confirm === item.id && <div className="row confirm-delete"><span>This prototype and changes in the current browser will be deleted and cannot be removed.</span>
        <button className="flat" onClick={() => setConfirm('')}>Cancel</button>
        <button className="flat" disabled={busy} onClick={() => update(item.id)}>Confirm Delete</button>
      </div>}
      {detail === item.id && <>{!!item.fusionBytes && <div className="inputs-info">
        {removeInputs!==item.id ? <p>This is a re-establishment material {bytes(item.fusionBytes)} <button disabled={busy || locked} className="flat" onClick={()=>setRemoveInputs(item.id)}>Cleaning material</button></p>
          : <p>It’s still accessible after cleanup, and joint reconstruction requires re-import of the original scan. <button className="flat" onClick={()=>setRemoveInputs('')}>Cancel</button> <button className="flat" disabled={busy || locked} onClick={()=>{clear(item.id);setRemoveInputs('')}}>Confirm cleanup</button></p>}
      </div>}{item.copy && <p>Save Version · {item.copy.revision}.Below is the original map report.</p>}<QualityReport q={item.quality}/></>}
      {base === item.id && <form className="merge-form" onSubmit={e => { e.preventDefault(); merge(base, extra, name, jointPossible && joint, jointPossible && joint && retain) }}>
        <label>Select another collection in the same room
          <select className="room-input" value={extra} onChange={e => setExtra(e.target.value)}>
            {originals.filter(other => other.id !== item.id).map(other => <option key={other.id} value={other.id}>{other.name} · {other.quality.used} frames</option>)}
          </select>
        </label>
        <label>New scene name<input required maxLength={48} value={name} onChange={e => setName(e.target.value)}/></label>
                {jointPossible && <label className="fusion-opt"><input type="checkbox" checked={joint} onChange={e=>setJoint(e.target.checked)}/>Joint re-establishment of two sets of depths, recalculating surfaces and colors</label>}
        {jointPossible && joint && <label className="fusion-opt"><input type="checkbox" checked={retain} onChange={e=>setRetain(e.target.checked)}/>Rebuilding materials at the side of the new scene for next integration</label>}
        <p>{jointPossible && joint?'Recreate the map under the same coordinate chain.':'Only fill the gap in the base map.'}Two scans require a common area and the furniture should be identically located.All original scenes are kept and the changes in the browser are exported separately.</p>
        <button className="primary wide" disabled={busy || locked || !name.trim() || !list.some(o => o.id === extra)}>Merge and Save as New<ArrowRight/></button>
      </form>}
    </div>)}
  </div>
}

type Tab = 'phone' | 'file' | 'library'
interface WorkshopProps {
  live: ()=>void
  status: ReturnType<typeof useWorkshop>
  current?: string
  replace: (room: Room) => void
  initialTab: Tab
}
const tabs = [['phone', 'Phone capture', Smartphone], ['file', 'Local files', Monitor], ['library', 'Scene Library', FolderOpen]] as const
const extension = (file?: File) => file?.name.split('.').pop()?.toLowerCase() || ''

export function WorkshopPanel({ status: { data, offline, refresh }, current, replace, initialTab, live }: WorkshopProps) {
  const [tab, setTab] = useState<Tab>(initialTab)
  const [device, setDevice] = useState<DeviceInfo | null>(null)
  const [checking, setChecking] = useState(false)
  const [file, setFile] = useState<File>()
  const [scan, setScan] = useState('')
  const [wirelessScan, setWirelessScan] = useState('')
  const [name, setName] = useState('')
  const [keepInputs,setKeepInputs] = useState(false)
  const [voxelChoice, setVoxel] = useState<string>()
  const [height, setHeight] = useState('1.4')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [drag, setDrag] = useState(false)
  const chooser = useRef<HTMLInputElement>(null)
  const phone = data?.phone ?? null
  const wifi = data?.wifi
  const delivery = wifi?.transfer
  const receivingQR = !!phone && phone.state !== 'waiting'
  const wifiID = receivingQR ? '' : delivery?.state === 'ready' ? delivery.scan : delivery || wifi?.device?.busy ? '' :
    wifi?.device?.scans.some(item => item.id === wirelessScan) ? wirelessScan : ''
  const job = data?.job
  const source = tab === 'file' && file ? 'file' : tab === 'phone' && phone?.state === 'ready' && phone.purpose === 'scan' ? 'transfer'
    : tab === 'phone' && wifiID ? 'wifi'
    : tab === 'phone' && scan ? 'phone' : null
  useEffect(() => {
    if (!receivingQR && delivery?.state === 'ready' && tab === 'phone') {
      setName(delivery.name)
      setWirelessScan('')
      setScan('')
    }
  }, [delivery?.state, delivery?.id, tab, receivingQR])
  useEffect(() => {
    if (wirelessScan && !wifiID) setWirelessScan('')
  }, [wirelessScan, wifiID])
  const video = (source === 'transfer' ? phone?.fileType : source === 'file' ? extension(file) : 'zip') !== 'zip'
  const voxel = voxelChoice ?? (source && !video ? '.025' : '.035')
  useEffect(() => {
    if (source === 'transfer' && phone?.cameraHeight) setHeight(String(phone.cameraHeight))
  }, [source, phone?.cameraHeight, phone?.expires])

  const checkDevice = useCallback(async () => {
    setChecking(true)
    try {
      const d = await request<DeviceInfo>('/device')
      setDevice(d)
      setScan(old => d.scans.some(item => item.id === old) ? old : '')
    } catch (e) { setError((e as Error).message) }
    finally { setChecking(false) }
  }, [])
  useEffect(() => {
    if (data?.ready && tab === 'phone' && !device && !job && !wifi?.device) void checkDevice()
  }, [data?.ready, tab, device, !!job, !!wifi?.device, checkDevice])
  async function action(run: () => Promise<unknown>) {
    if (busy) return
    setBusy(true)
    setError('')
    try { await run() }
    catch (e) { setError(e instanceof TypeError ? 'Connection aborted. Check it out Mac On-the-chart service.' : (e as Error).message) }
    finally { setBusy(false); await refresh() }
  }
  function choose(f?: File) {
    setDrag(false)
    if (!f) return
    if (!movieExt.test(extension(f)) || !f.size || f.size > maxUpload) {
      setError('Select 1 GB Within MOV, MP4, M4V Or scan ZIP.')
      setFile(undefined)
      return
    }
    setError('')
    setFile(f)
    setName(f.name.replace(/\.[^.]*$/, '').slice(0, 48))
  }
  function build(sample = false) {
    if (!sample && !source) return
    const query = new URLSearchParams({ source: sample ? 'sample' : source!, voxel, height: video && !sample ? height : '1.4' })
    if (!sample && !video && keepInputs) query.set('keep','1')
    if (!sample && source === 'phone') query.set('scan', scan)
    if (!sample && source === 'wifi') query.set('scan', wifiID)
    if (!sample && source === 'file') query.set('ext', extension(file))
    if(data?.activeProject) query.set('project',data.activeProject)
    const title = sample ? 'Multi-view practice · Sunroom' : name.trim() || 'My room'
    void action(async () => {
      await request('/build?' + query, 'POST', title, !sample && source === 'file' ? file : undefined)
      if (source === 'wifi') setWirelessScan('')
      if (sample) setTab('file')
    })
  }
  const open = (id: string) => action(async () => {
    const room = await loadSaved(id)
    if (job?.id === id) await request('/job?id=' + job.id, 'DELETE').catch(() => {})
    replace(room)
  })
  async function changeProject(path:string,method:string,title?:string) {
    let ok=false
    await action(async()=>{
      const params=(path.includes('?')?'&':'?')+'from='+encodeURIComponent(data?.activeProject??'')
      const next=await request<WorkshopStatus>(path+params,method,title)
      const active=currentProject(next)
      ok=true
      if(!active || (active.id===data?.activeProject && (!current || next.scenes.some(s=>s.id===current)))) return
      if(active.head) replace(await loadSaved(active.head))
      else window.location.replace('/?import=1')
    })
    return ok
  }
  if (offline) return <div className="workshop offline">
    <CloudOff/><h3>Charting needs Mac Local services</h3>
    <p>Run the command below the project directory and import mobile video at the local workstation.Offline opens the generated directly ZIP Scene archive.</p>
    <code>npm run dev -- --port 5186</code>
    <a className="flat" target="_blank" rel="noopener" href="http://127.0.0.1:5186/?import=1">Open Mac Workstation <ArrowRight/></a>
    {!isPortable && <button className="secondary" onClick={refresh}>Retry Connection</button>}
  </div>
  return <div className="workshop">
    {data && <ProjectBar key={data.activeProject} data={data} busy={busy} expanded={initialTab==='library'} change={changeProject}/>}
    <div className="work-tabs" role="group" aria-label="Collection and scenery library">
      {tabs.map(([id, label, Icon]) => <button key={id} aria-pressed={tab === id}
        onClick={() => { setTab(id); setError('') }}><Icon/>{label}{id === 'library' && !!data?.scenes.length && <small>{data.scenes.length}</small>}</button>)}
    </div>
    {error && <div role="alert" className="notice warning">{error}</div>}
    {!data ? <div className="notice"><LoaderCircle className="spin"/>Check local mapping environment…</div>
      : tab === 'library' ? <Library key={data.activeProject} list={data.scenes} busy={busy} current={current} open={open} locked={activeJob(job)}
        projects={data.projects?.filter(p=>p.id!==data.activeProject)??[]}
        move={(scene,id)=>changeProject('/projects/'+id+'/move?scene='+scene,'POST')}
        clear={id=>action(()=>request('/scenes/'+id+'/inputs','DELETE'))}
        merge={(base,extra,title,joint,keep) => action(async () => {
          await request('/build?' + new URLSearchParams({source:'merge',base,extra,joint:joint?'1':'0',keep:keep?'1':'0',voxel:'.035',height:'1.4'}), 'POST',title)
          setTab('file')
        })}
        update={(id, value) => action(async () => {
          await request('/scenes/' + id, value ? 'PATCH' : 'DELETE', value?.trim())
          if (value === undefined) removeLibraryDraft(id)
        })}/>
      : job ? <Progress job={job} busy={busy} open={open} dismiss={() => action(() => request('/job?id=' + job.id, 'DELETE'))}/>
      : !data.ready ? <div className="offline">
        <h3>Please complete your host setting for the first time</h3>
        <p>Run command in project directory, install map reliance with two reasoning models.Recheck after completion.</p>
        <code>npm run setup:capture</code>
        <button className="secondary" onClick={refresh}>Recheck</button>
      </div> : <>
        {tab === 'phone' ? <>
          {wifi && <button className="secondary wide" onClick={live}><ScanLine/>Live mapping
            {wifi.live && ' · '+wifi.live.samples.toLocaleString()+' points'}<ChevronRight/></button>}
          {wifi && (!phone || phone.state === 'waiting' || wifi.pairing) && <WiFiCard wifi={wifi} disabled={busy}
            selected={wirelessScan} choose={(id,label)=>{ setScan(''); setWirelessScan(id); setName(id ? label : '') }}
            usb={device} checking={checking} refresh={checkDevice} run={(op,id) => action(() => request('/wifi/' + op + (id ? '?id=' + id : ''),'POST'))}/>}
          {phone && (phone.purpose === 'photo' ? <p>Single photo reception opened. Please come back“Photo localization”The panel continues, or closes the reception before sending the video.</p> :
            <TransferBox link={phone} toggle={() => action(() => request('/transfer','DELETE'))} busy={busy}/>)}
          {!phone && !delivery && !wirelessScan && <>
            <details className="other-device" open={!wifi || !!scan || undefined}
              onToggle={e => { if (e.currentTarget.open && wifi && !checking && !scan) void checkDevice() }}>
              <summary><Cable/>Pass USB Import<ChevronRight/></summary>
              <Device device={device} checking={checking} refresh={checkDevice} scan={scan}
                imageCapture={data.imageCapture ? () => action(async () => { await request('/image-capture','POST'); setTab('file') }) : undefined}
                select={(id, label) => { setWirelessScan('');setScan(id);setName(id ? label : '') }}/>
            </details>
            {!scan && <details className="other-device" open={!wifi || undefined}>
              <summary><QrCode/>Scanning video with system cameras<ChevronRight/></summary>
              <TransferBox link={null} toggle={() => action(() => request('/transfer','POST'))} busy={busy}/>
            </details>}
          </>}
        </> : <>
          <input ref={chooser} type="file" hidden accept=".mp4,.mov,.m4v,.zip"
            onChange={e => { choose(e.target.files?.[0]); e.target.value = '' }}/>
          <button className={'capture-drop' + (drag ? ' drag' : '')} disabled={busy} onClick={() => chooser.current?.click()}
            onDragOver={e => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)}
            onDrop={e => { e.preventDefault(); choose(e.dataTransfer.files[0]) }}>
            {file ? extension(file) === 'zip' ? <FileArchive/> : <Film/> : <Upload/>}
            <strong>{file ? file.name : 'Select or drag into video, scan ZIP'}</strong>
            <small>{file ? bytes(file.size) + ' · Click to re-select' : 'MOV / MP4 / M4V / ZIP · Max 1 GB'}</small>
          </button>
          {!file && <p>Air-separated delivery of the General iPhone Message to Mac. Select 15–60 Seconds, walk-by footage, longest 3 min.Scan ZIP To Contain“World Capture”Generated scan.json.</p>}
        </>}
        {source && <form className="build-form" onSubmit={e => { e.preventDefault(); build() }}>
          <div className="row"><label>Scene Name<input placeholder="My room" maxLength={48} value={name} onChange={e => setName(e.target.value)}/></label>
            {video && <label className="height">The camera’s off the ground (m)<input type="number" step=".01" min=".5" max="2.5" required
              value={height} onChange={e => setHeight(e.target.value)}/></label>}</div>
          <div className="row quality-toggle"><span>Grid Precision</span>{[['.05', 'Quick'], ['.035', 'Standard'], ['.025', 'Fine']].map(([v, text]) =>
            <button type="button" key={v} aria-pressed={voxel === v} onClick={() => setVoxel(v)}>{text}<small>{Number((Number(v)*100).toFixed(1))} cm</small></button>)}</div>
          {!video && <label className="fusion-opt"><input type="checkbox" checked={keepInputs} onChange={e=>setKeepInputs(e.target.checked)}/>Retention of joint reconstruction material</label>}
          {!video && keepInputs && <p>A smaller colour and depth map is saved independently on this stage Mac.Both scans can be re-established together when the material is kept. It can be cleaned up from the scenario report.</p>}
          {!video && voxel==='.025' && <p>The fine drawings prioritize high-cleaning with the camera’s original. Keep normal tabs when the atlas space is insufficient.Export bag contains textures.</p>}
          <p>{source === 'wifi' && delivery?.state !== 'ready' && 'Please hold after the start“World Capture”in the foreground.'}
            {video ? 'The lens height is used to estimate the scale. Errors affect measurements and navigation.' : 'When the map is constructed, the view gap will be checked.Estimating supplementation only for browsing.'}
            Remove temporary files after processing, and the scene contains partial collection.</p>
          <button className="primary wide" disabled={busy}>{busy ? <LoaderCircle className="spin"/> : <ScanLine/>}Build scene</button>
        </form>}
        {!source && !phone && <button className="practice" disabled={busy} onClick={() => build(true)}>
          <Play/><span>First 64 Practicing a sample diagram<small>Colour maps and machine space only are provided for automatic depth estimation and recognition of furniture</small></span><ArrowRight/>
        </button>}
      </>}
  </div>
}
