import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRight, Check, ChevronRight, Database, Download, History, LoaderCircle, MapPin, PackagePlus, Route,
  Redo2, RotateCcw, Save, Trash2, Undo2, X,
} from 'lucide-react'
import { calibrate, changeScale, deviation, effectiveRoom, exportProject, originalProject, projectKey,
  readProject, removeObject, returnObject, revise, saveObject, type CheckLength } from './project'
import { distance, type Distance, type Landmark, type Room, type Vec3 } from './scene'
import { saveCopy } from './workshop'
import { mergeCandidates } from './grouping'
import { PlacementPreview } from './PlacementPreview'
import type { RoomSurvey } from './roomPlan'
import './edits.css'

export type PlaceMode = 'manual' | 'obstacle' | Landmark
export function loadProject(room: Room) {
  let saved
  try {
    const raw = localStorage.getItem(projectKey(room))
    if (raw) saved = readProject(room, JSON.parse(raw))
  } catch { /* File URLs and private browsing may have no storage. */ }
  return saved ?? readProject(room, room.workspace) ?? originalProject(room)
}

export function useProject(base: Room) {
  const [timeline, setTimeline] = useState(() => loadProject(base))
  const [unsaved, setUnsaved] = useState(false)
  const current = timeline.revisions[timeline.cursor]
  const room = useMemo(() => effectiveRoom(base, current.objects, current.scale), [base, current.objects, current.scale])
  useEffect(() => {
    if (timeline.revisions.length === 1) return
    try { localStorage.setItem(projectKey(base), JSON.stringify(timeline)); setUnsaved(false) }
    catch { setUnsaved(true) }
  }, [base,timeline])
  const restore = (index: number) => {
    if (index >= 0 && index < timeline.revisions.length) setTimeline({ ...timeline, cursor: index })
  }
  const measure = (label: string, records: Distance[]) => setTimeline(revise(timeline, label, { records }))
  return {
    base, timeline, current, room, unsaved, restore, measure,
    save: (item: Landmark) => setTimeline(saveObject(timeline, item)),
    returnPiece: (item:Landmark)=>setTimeline(returnObject(timeline,item)),
    merge: (ids:string[],photo:string,name:string) => setTimeline(mergeCandidates(timeline,ids,photo,name)),
    remove: (item: Landmark) => setTimeline(removeObject(timeline, item)),
    calibrate: (index: number, meters: number, check?: CheckLength) =>
      setTimeline(calibrate(timeline, base, index, meters, check)),
    resetScale: () => setTimeline(changeScale(timeline, base, 1/current.scale, 'Restore Original Scale')),
  }
}
export type Project = ReturnType<typeof useProject>

export function EditToolbar({ project, history }: { project: Project; history: () => void }) {
  const { cursor, revisions } = project.timeline
  return <div className="edit-tools row">
    <button className="flat" onClick={history}><History/>{project.unsaved ? 'Unsaved · Export' : 'History and export'}</button>
    <button className="icon" title="Undo Changes" disabled={!cursor} onClick={() => project.restore(cursor-1)}><Undo2/></button>
    <button className="icon" title="Redo Changes" disabled={cursor+1 >= revisions.length} onClick={() => project.restore(cursor+1)}><Redo2/></button>
  </div>
}

export function RevisionPanel({ project, close, copied, compare }: { project: Project; compare:()=>void; close: () => void; copied: () => void }) {
  const { revisions, cursor } = project.timeline
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState(project.base.name.slice(0,40) + ' · Copy')
  async function duplicate() {
    if (!project.base.libraryId || saving) return
    setSaving(true)
    setError('')
    try {
      await saveCopy(project.base.libraryId, name.trim(), project.timeline)
      copied()
    } catch (e) { setError((e as Error).message) }
    finally { setSaving(false) }
  }
  async function download() {
    setSaving(true)
    setError('')
    try {
      const blob = await exportProject(project.base, project.timeline)
      const el = document.createElement('a')
      el.href = URL.createObjectURL(blob)
      el.download = project.room.name.replace(/[/\\]/g, '-') + ' · Working copy.zip'
      el.click()
      window.setTimeout(() => URL.revokeObjectURL(el.href), 60_000)
    } catch (e) { setError((e as Error).message) }
    finally { setSaving(false) }
  }
  return <div className="versions">
    <p className="intro">{project.unsaved ? 'Browser storage space is insufficient. Please export before closing.' : 'Modify to save the current browser, keep the original scene and recent 23 Version.'}Toggle to the old version and modify it again, overwrite the subsequent version.</p>
    <button className="secondary wide" disabled={saving} onClick={compare}><History/>Compare and replay</button>
    <div className="version-list scroll">
      {revisions.map((entry, i) => <button key={i} aria-pressed={cursor === i} className="row" onClick={() => { project.restore(i); close() }}>
        {cursor === i ? <Check/> : <RotateCcw/>}
        <span><strong>{entry.label}</strong>
          <small>{entry.objects.length} labels · {entry.records.length} Sub-measurement · {entry.scale.toFixed(3)}×</small>
        </span>
        <small>{entry.time ? new Date(entry.time).toLocaleTimeString('en-US') : 'Initial'}</small>
      </button>).reverse()}
    </div>
    <button className="primary wide" disabled={saving} onClick={download}>{saving ? <LoaderCircle className="spin"/> : <Download/>}Export with modified ZIP</button>
    {project.base.libraryId && (naming ?
      <form className="row snapshot-form" onSubmit={e => {e.preventDefault(); void duplicate()}}>
        <input autoFocus required aria-label="Other Organiser" className="room-input" maxLength={48} value={name} onChange={e=>setName(e.target.value)}/>
        <button className="secondary" disabled={!name.trim() || saving}>Save</button>
        <button type="button" className="icon" title="Cancel Save" disabled={saving} onClick={()=>setNaming(false)}><X/></button>
      </form> :
      <button className="secondary wide snapshot-action" disabled={saving} onClick={()=>setNaming(true)}><Database/>Save a local copy</button>)}
    <p className="fine">Include original grids, take photographs, positioning features and edit records.using“Open scene”If loaded, you may continue to modify. Please check your privacy before sharing.</p>
    {error && <div role="alert" className="notice warning">{error}</div>}
  </div>
}

export function newItem(kind: 'manual' | 'obstacle', point: Vec3): Landmark {
  const virtual = kind === 'obstacle'
  return { id: 'local-' + crypto.randomUUID(), name: virtual ? 'Virtual obstacle' : '', terms: '', kind,
    center: virtual ? [point[0], .35, point[2]] : [...point], size: virtual ? [.55, .7, .55] : [.4, .4, .4],
    frame: '', pinned: true, yaw: 0 }
}
export function AddMenu({ pick }: { pick: (mode: PlaceMode) => void }) {
  return <div className="add-types">
    <p className="intro">Added to change name, adjust size, or withdraw from version of the record.</p>
    <button onClick={() => pick('manual')}><MapPin/><span>Mark the real thing<small>Select a point on the surface of the model and correct the 3-D tab.</small></span><ChevronRight/></button>
    <button onClick={() => pick('obstacle')}><PackagePlus/><span>Place virtual barriers<small>Place moving blocks on the ground and test the car around.</small></span><ChevronRight/></button>
  </div>
}
export function placed(item: Landmark, point: Vec3): Landmark {
  const center: Vec3 = item.kind === 'obstacle' ? [point[0], item.size[1]/2, point[2]] : [...point]
  return { ...item, center }
}

type Fields = [string,string,string]
const fields = (p: Vec3): Fields => p.map(x => String(+x.toFixed(4))) as Fields
const vector = (p: Fields): Vec3 => p.map(Number) as Vec3

export function ObjectEditor({ initial, project, saved, pick, survey }: {
  initial: Landmark
  project: Project
  survey?:RoomSurvey
  saved: (id?: string) => void
  pick: (item: Landmark) => void
}) {
  const [name, setName] = useState(initial.name)
  const [tags, setTags] = useState(initial.terms)
  const [center, setCenter] = useState(() => fields(initial.center))
  const [size, setSize] = useState(() => fields(initial.size))
  const [yaw, setYaw] = useState(String(+(initial.yaw * 180 / Math.PI).toFixed(3)))
  const [pinned, setPinned] = useState(initial.pinned)
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const exists = project.room.objects.some(o => o.id === initial.id)
  const obstacle = initial.kind === 'obstacle'
  const [preview,setPreview]=useState(obstacle)
  const create = (): Landmark => {
    if (initial.piece) return { ...initial, name:name.trim(), terms:tags.trim(), pinned }
    const p = vector(center), dims = vector(size)
    if (obstacle) p[1] = dims[1] / 2
    return { ...initial, name: name.trim(), terms: tags.trim(), center: p, size: dims,
      yaw: (Number(yaw) % 360) * Math.PI / 180, pinned }
  }
  const draft=useMemo(create,[initial,center,size,yaw,pinned,name,tags])
  function placementError(o:Landmark) {
    const bounds = project.room.size
    if (size.includes('') || !yaw || center.some((n,i)=>!n && !(obstacle && i===1)) ||
        !Number.isFinite(o.yaw) || o.size.some(n=>!Number.isFinite(n) || n<.01)) return 'Please complete coordinates, dimensions and angles.'
    if (o.center.some((v,i) => !Number.isFinite(v) || (i === 1 ? v < -.2 || v > bounds[1]+.25 : Math.abs(v) > bounds[i]/2 + .1))) {
      return 'Central coordinates are beyond the boundaries of the room. Please re-check.'
    }
    if (o.size.some(v => v > Math.max(...bounds) + .5)) return 'The size is greater than the room’s breadth.'
  }
  const problem=initial.piece?undefined:placementError(draft)
  const submit = () => {
    if (deleting) return
    if (problem) { setError(problem); return }
    try { project.save(draft); saved(draft.id) }
    catch (e) { setError((e as Error).message) }
  }
  function xyz(title: string, value: Fields, update: (v: Fields) => void, dimensions: boolean) {
    return <fieldset><legend>{title}</legend><div className="row">
      {value.map((n, i) => <label key={i}>{'XYZ'[i]}
        <input aria-label={title + ' ' + 'XYZ'[i]} className="room-input" type="number" step="any" required
          min={dimensions ? .01 : undefined} disabled={obstacle && !dimensions && i === 1}
          value={obstacle && !dimensions && i === 1 ? (+size[1]/2).toFixed(3) : n}
          onChange={e => { const next: Fields = [...value]; next[i] = e.target.value; update(next) }}/>
      </label>)}
    </div></fieldset>
  }
  return <form className="object-editor" onSubmit={e => { e.preventDefault(); submit() }}>
    <p className="intro">{initial.piece?'Modify Search Information and Tab Display. To reposition, please use“Keep moving or rewinding”.Revert to remarry or remove labels.':
      obstacle ? 'Virtual diamonds fall on the ground, participating in simulation collisions.Remove and restore access.' :
      'Adjust the label and retrieve the information and the original grid remains unchanged. When you confirm the markings close to the ground, the navigation will avoid the area.'}</p>
    <label>Name of object<input autoFocus className="room-input" required maxLength={48} value={name} placeholder="For example, a reading chair" onChange={e => setName(e.target.value)}/></label>
    <label>Alias and attributes<input className="room-input" value={tags} maxLength={160} placeholder="Separate with spaces, for example wooden Against the window chair" onChange={e => setTags(e.target.value)}/></label>
    {!initial.piece && xyz('Central Coordinates (m)', center, setCenter, false)}
    {!initial.piece && xyz('Local Axis Size (m)', size, setSize, true)}
    <div className="row editor-options">
      {!initial.piece && <label>Rotate Angle (°)<input type="number" step="any" required className="room-input" value={yaw} onChange={e => setYaw(e.target.value)}/></label>}
      <label className="check-label"><input type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)}/>Show Tabs</label>
    </div>
    {!initial.piece && survey && <section className="impact">
      <button type="button" className="impact-toggle" aria-expanded={preview} onClick={()=>setPreview(v=>!v)}>
        <Route/>Preview of general changes<ChevronRight/>
      </button>
      {preview && (problem && !deleting?<p>{problem}</p>:<PlacementPreview survey={survey} item={draft} remove={deleting}
        move={([x,z])=>{setCenter(fields([x,draft.center[1],z]));setError('')}}/>)}
    </section>}
    {error && <div role="alert" className="notice warning">{error}</div>}
    {deleting ? <div className="row editor-submit">
      <button type="button" className="secondary" onClick={() => setDeleting(false)}><X/>Cancel</button>
      <button type="button" className="primary" onClick={() => { project.remove(initial); saved() }}>Confirm Remove{obstacle ? 'Obstacle' : 'annotation'}</button>
    </div> : <div className="row editor-submit">
      {exists && !initial.piece && <button type="button" className="icon" title="Remove Tags" onClick={() => setDeleting(true)}><Trash2/></button>}
      {!initial.piece && <button type="button" className="secondary" onClick={() => pick(create())}><MapPin/>Re-select Points</button>}
      <button type="submit" className="primary"><Save/>{initial.inferred ? 'Confirming the labels' : 'Save'}</button>
    </div>}
  </form>
}

export function LengthCheck({record, meters, factor}: {record:Distance; meters:number; factor?:number}) {
  const { estimated, delta, percent } = deviation(record,meters,factor)
  const sign = delta > 0 ? '+' : ''
  const review = Math.abs(percent) > 5.00001
  return <div className={'check-result'+(review ? ' review' : '')}>
    {factor !== undefined ? 'Projected after calibration ' + estimated.toFixed(3) : 'Recovery verification measurements ' + meters.toFixed(3)} m
    <strong>deviation {sign}{(delta*100).toFixed(1)} cm ({sign}{percent.toFixed(1)}%)</strong>
    {review && <span>More than 5%, Suggested review endpoints and units.</span>}
  </div>
}

export function CalibratePanel({ project, index, close }: { project: Project; index: number; close: () => void }) {
  const records = project.current.records
  const record = records[index]
  const length = distance(record.start, record.end)
  const prior = records.findIndex((item,i) => i !== index && item.reference?.role === 'check')
  const [known, setKnown] = useState(String(record.reference?.meters ?? ''))
  const [compare,setCompare] = useState(prior)
  const [actual,setActual] = useState(String(records[prior]?.reference?.meters ?? ''))
  const [error, setError] = useState('')
  const factor = Number(known) / length
  const valid = Number.isFinite(factor) && factor > 0
  return <form className="object-editor" onSubmit={e => {
    e.preventDefault()
    try {
      project.calibrate(index, Number(known), compare < 0 ? undefined : {index:compare, meters:Number(actual)})
      close()
    }
    catch (e) { setError((e as Error).message) }
  }}>
    <p className="intro">Select a clear and known distance at both ends.It’s recommended to use a straight edge of more than one metre.Equivalent models, tags, survey records, location and navigation maps will be taken.</p>
    <label>Actual length (m)<input type="number" required min=".001" max="100" autoFocus step="any" className="room-input"
      placeholder="Enter the actual length" value={known} onChange={e => setKnown(e.target.value)}/></label>
    <div className="row conversion"><strong>{length.toFixed(3)} m</strong><ArrowRight/>{valid ? Number(known).toFixed(3) + ' m · ' + factor.toFixed(3) + '×' : 'Waiting for input'}</div>
    {records.length > 1 ? <>
      <label>Use the other side of the review (Optional)
        <select className="room-input" value={compare} onChange={e => {
          const i = Number(e.target.value)
          setCompare(i)
          setActual(String(records[i]?.reference?.meters ?? ''))
        }}>
          <option value="-1">Only calibrate the current record</option>
          {records.map((item,i)=> i !== index && <option key={i} value={i}>
            Records {String(i+1).padStart(2,'0')} · {distance(item.start,item.end).toFixed(3)} m
          </option>)}
        </select>
      </label>
      {compare >= 0 && <>
        <label>Review margin physical length (m)<input type="number" required min=".001" max="100" step="any" className="room-input"
          placeholder="Just compare, not scale" value={actual} onChange={e => setActual(e.target.value)}/></label>
        {valid && Number(actual)>0 && <LengthCheck record={records[compare]} meters={Number(actual)} factor={factor}/>}
      </>}
    </> : <p className="fine">One more side, and we can use it to review the calibration results independently.</p>}
    <p className="fine">Equivalence only fixes the whole scale.Local deformation and scan holes still affect readings.</p>
    {error && <div role="alert" className="notice warning">{error}</div>}
    <button type="submit" className="primary wide" disabled={!known}><Check/>Apply to the whole scene</button>
  </form>
}
