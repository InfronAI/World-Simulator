import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, DoorOpen, Download, FileArchive, FlipVertical2, LoaderCircle, RotateCcw, Route } from 'lucide-react'
import { decodeGeometry } from './geometry'
import { loadArchive, type Room } from './scene'
import { effectiveRoom } from './project'
import { loadProject } from './edits'
import { loadSaved } from './workshop'
import type { SceneRecord } from './capture'
import { useRoomPlan, type RoomSurvey } from './roomPlan'
import { surveyRoom } from './structureViews'
import { readViewpoints } from './viewpoints'
import type { Plan } from './structure'
import { alignment, checkPair, doorCandidates as candidates, joinRooms, practiceDoor, type JoinInput } from './join'
import { doorway } from './layout'
import { matchDoors } from './doorMatch'
import kernelUrl from './hamming.wasm?url'
import { asDoor, DoorMap, JoinedMap, type Joined, type Selection } from './JoinMaps'
import { isPortable, workspaceUrl } from './routes'
import './join.css'

type Source=Omit<JoinInput,'door'|'name'> & {plan:Plan}
const metres=(v:number)=>v.toFixed(2)+' m'

function Area({second,source,name,rename,selection,set,remove}:{
  source:Source;second:boolean;name:string;rename:(n:string)=>void;selection:Selection;set:(p:Selection)=>void;remove?:()=>void
}) {
  const {plan,room}=source
  const door=asDoor(selection)
  const doors=candidates(plan,second)
  const title=second?'Neighborhood':'Current Section'
  return <section className="join-area" data-second={second}>
    <div className="join-label">
      <b>{second?'B':'A'}</b>
      <input aria-label={title+'Name'} value={name} maxLength={24} onChange={e=>rename(e.target.value)} disabled={!!room.layout}/>
      <span title={room.name}>{room.name}</span>
      {remove && <button onClick={remove}>Replacement</button>}
    </div>
    <DoorMap plan={plan} second={second} selection={selection} change={set}/>
    <div className="join-options">
      {door?<strong>{metres(doorway(door).length)}</strong>:<span>{selection.length?'Point the other side of the door frame':'Click on both ends of the door box'}</span>}
      {doors.length>0 && <button onClick={()=>{
        const i=doors.findIndex(p=>p.every(q=>selection.some(s=>Math.hypot(s[0]-q[0],s[1]-q[1])<.001)))
        set(doors[(i+1)%doors.length])
      }}>Can I have your word?{doors.length>1?' × '+doors.length:''}</button>}
      <button aria-label={title+'Flip the reserved side'} disabled={!door} onClick={()=>set(selection.slice().reverse())}><FlipVertical2/>Flip the reserved side</button>
      <button aria-label={title+'Reselect'} disabled={!selection.length} onClick={()=>set([])}><RotateCcw/>Reselect</button>
    </div>
  </section>
}

async function sourceRoom(base:Room):Promise<Source> {
  let geometry
  try {
    if(base.layout) throw Error('Please use the existing multi-room scenes as the current area and access the single room.')
    const timeline=loadProject(base)
    const {objects,scale}=timeline.revisions[timeline.cursor]
    const room=effectiveRoom(base,objects,scale)
    const response=await fetch(room.meshUrl)
    if(!response.ok) throw Error('Could not read adjacent area.')
    geometry=await decodeGeometry(await response.arrayBuffer(),true,scale,true,room.objects)
    const shots=room.survey && room.capture?readViewpoints(JSON.parse(await room.survey.text()),room.capture.registered,scale):[]
    const {plan}=surveyRoom(room,shots,geometry)
    return {room,scale,geometry,plan}
  } catch(e) {geometry?.dispose();base.dispose();throw e}
}

function dispose(source?:Source) {source?.geometry.dispose();source?.room.dispose()}

function download(result:Joined) {
  const a=document.createElement('a')
  a.href=URL.createObjectURL(result.archive)
  a.download=result.scene.name.slice(0,80).replace(/[/\\]/g,'-')+' · Multiple rooms.zip'
  a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),60000)
}

export function JoinPanel({survey,scale,list,open,initial}:{
  survey:RoomSurvey;scale:number;list:SceneRecord[];open:(room:Room)=>void;initial?:string
}) {
  const {plan}=useRoomPlan(survey)
  const {room,geometry}=survey
  const sample=room.source==='ARKitScenes · 468267' && !room.layout && Math.abs(scale-1)<1e-6 &&
    room.name==='Sunroom' && !room.objects.some(o=>o.piece)
  const first={room,geometry,scale,plan}
  const input=useRef<HTMLInputElement>(null)
  const [nameA,renameA]=useState(room.layout?room.name:'Region A')
  const [nameB,renameB]=useState('Region B')
  const [left,setLeft]=useState<Selection>(()=>candidates(plan,false)[0]??[])
  const [right,setRight]=useState<Selection>([])
  const [other,setOther]=useState<Source>()
  const [example,setExample]=useState(false)
  const [direction,setDirection]=useState('')
  const [recover,setRecover]=useState(true)
  const [error,setError]=useState('')
  const [pending,busy]=useState('')
  const [result,preview]=useState<Joined>()
  const active=useRef(true)
  useEffect(()=>()=>dispose(other),[other])
  useEffect(()=>{
    active.current=true
    if(initial==='demo' && sample) void practice()
    else if(initial && initial!=='1' && initial!==room.libraryId && !isPortable && initial!=='demo') void receive(()=>loadSaved(initial))
    return ()=>{active.current=false}
  },[])
  async function verify(source:Source,p:Selection,q:Selection) {
    const a=asDoor(p),b=asDoor(q)
    if(!a || !b) return
    busy('Checking directions with two-sided photos…')
    try {
      const kernel=await fetch(kernelUrl).then(r=>r.arrayBuffer()).catch(()=>undefined)
      const vote=await matchDoors({...first,door:a},{...source,door:b},kernel)
      if(vote?.reverse) setRight(q.slice().reverse())
      setDirection(vote?vote.count.toLocaleString()+' Group characteristics match, '+(vote.reverse?'Flipd B zone':'We’re in the same direction'):'There’s not enough common features. Check the side of the reservation')
    } catch {setDirection('Unable to check automatically. Please check the side of the reservation')}
    finally {busy('')}
  }
  async function receive(load:()=>Promise<Room>,practice=false) {
    setError('');busy('Reading adjacent area…')
    try {
      const source=await sourceRoom(await load())
      if(!active.current) {dispose(source);return}
      setOther(source)
      setExample(practice)
      if(practice) {
        const points:Selection=[practiceDoor.a,practiceDoor.b]
        setLeft(points);setRight(points)
        renameA('Living room');renameB('Dining area')
        await verify(source,points,points)
      } else {
        const selected=candidates(source.plan,true)[0]??[]
        setRight(selected)
        renameB(room.layout?'Region '+(room.layout.zones.length+1):'Region B')
        await verify(source,left,selected)
      }
    } catch(e) {setError((e as Error).message)} finally {busy('')}
  }
  function practice() {
    return receive(async()=>{
      const {default:link}=await import('./guide/data/room-reference.zip?url')
      return loadArchive(await (await fetch(link)).blob())
    },true)
  }
  const a=asDoor(left),b=asDoor(right)
  const aligned=a && b && alignment(a,b)
  let issue=''
  if(a && b) {
    try {checkPair(a,b)} catch(e) {issue=(e as Error).message}
  }
  async function build() {
    if(!a || !b || !other || pending) return
    setError('');busy('Cutting grids, aligning aircraft positions and testing traffic…')
    try {
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
      if(!active.current) return
      const data=await joinRooms({...first,name:nameA.trim(),door:a},{...other,name:nameB.trim(),door:b},recover)
      preview(data)
    } catch(e) {setError((e as Error).message)} finally {busy('')}
  }
  async function enter(data:Joined) {
    busy('Opening the collage scene…');setError('')
    try {
      const next=await loadArchive(data.archive)
      if(active.current) open(next)
      else next.dispose()
    } catch(e) {setError((e as Error).message)} finally {busy('')}
  }
  const available=list.filter(o=>o.id!==room.libraryId)
  return <section className="join-panel">
    <p className="join-lead">{result?'Check the route from the starting point to the adjacent area. The dotted line is the chosen opening and the white line is a small car route.':
      'Pick two ends of the same door box on both charts. Drag the dots fine-tune, keep the bright zone, cut the dark zone. Each side should keep one room.'}</p>
    {example && <p className="join-example">Practice two reconstructions using the same open space, dividing lines set for practice. You can check the collage directly, you can re-select the peer.</p>}
    {result?<div className="join-result">
      <JoinedMap joined={result}/>
      <div className="join-report">
        <h3><Route/>{result.report.route?'Cross-sectional route found':'No cross-sectional route found'}</h3>
        <p>{result.report.passage?'Open the door on both sides 35 cm Direct.':'No direct route found near the opening.'}
          {!result.report.route && 'Please check directions, threshold barriers and ground gaps and, if necessary, rescan on both sides of the door frame.'}</p>
        <div className="join-readings">
          <span>Connection Range<b>{metres(result.width)}</b></span>
          <span>Try the route<b>{result.report.route?metres(result.report.length):'Unreachable'}</b></span>
        </div>
        <p>Acquireable area from the starting point of the map</p>
        <div className="join-stats"><span>{nameA}</span>{result.report.before.toFixed(2)} m²</div>
        <div className="join-stats" data-second="true"><span>{nameB}</span>{result.report.after.toFixed(2)} m²</div>
        <p>{result.restored>0 && 'Get it back from the other side '+result.restored.toLocaleString()+' A ground triangle.'}Keep {result.scene.objects.length} Markup and {result.scene.features.counts.length} Frame Positioning Characteristics. The new scene uses top colours, the original photo texture and version records are kept in the source scene. Please export ZIP Retention.</p>
        <button className="secondary" disabled={!!pending} onClick={()=>download(result)}><Download/>Export multirooms ZIP</button>
      </div>
    </div>:<fieldset className="join-pair" disabled={!!pending}>
      <Area second={false} source={first} name={nameA} rename={renameA} selection={left}
        set={p=>{setLeft(p);setDirection('');setError('')}}/>
      {other?<Area second source={other} name={nameB} rename={renameB} selection={right}
        set={p=>{setRight(p);setDirection('');setError('')}}
        remove={()=>{setOther(undefined);setRight([]);setExample(false);setError('');setDirection('')}}/>:
        <div className="join-empty">
          <DoorOpen/><h3>Access to adjacent areas</h3>
          <p>Please select the same level, calibrated scale and get another scan of the common door frame.</p>
          {!isPortable && <select aria-label="Select the adjacent area from the scene library" value="" disabled={!available.length} onChange={e=>{
            const id=e.target.value
            if(id) void receive(()=>loadSaved(id))
          }}>
            <option value="" disabled>Select from Scene Library · {available.length}</option>
            {available.map(o=><option key={o.id} value={o.id}>{o.name} · {new Date(o.created).toLocaleString('en-US')}</option>)}
          </select>}
          <input ref={input} hidden type="file" accept=".zip" onChange={e=>{
            const file=e.target.files?.[0]
            if(file) void receive(()=>loadArchive(file))
            e.target.value=''
          }}/>
          <button className="secondary" onClick={()=>input.current?.click()}><FileArchive/>Select the adjacent scene ZIP</button>
          {sample?<button className="flat" onClick={practice}>Example of a trial living room and dining area<ArrowRight/></button>:
            <a href={workspaceUrl({join:'demo'})} target="_blank" rel="noopener">Open the living room and the dining area</a>}
        </div>}
    </fieldset>}
    {!result && other?<div className="join-direction" aria-live="polite">
      {error || issue?<span role="alert">{error || issue}</span>:!aligned?'Pick two endpoints on each side and check the collage.':
        direction?<span>{direction}</span>:!pending &&
          <button className="flat" onClick={()=>verify(other,left,right)}>Reconciling directions with common features</button>}
    </div>:error && <p role="alert" className="join-warning">{error}</p>}
    <div className="join-actions">
      {pending?<p role="status"><LoaderCircle className="spin"/>{pending}</p>:result?
        <button className="flat" onClick={()=>{preview(undefined);setError('')}}><ArrowLeft/>returns adjustment</button>:
        <div>{aligned?'The width between the sides is different '+(aligned.mismatch*100).toFixed(1)+' cm Rotate '+(aligned.angle*180/Math.PI).toFixed(1)+'° Connect to a narrower side':'Just align position and direction. The original scene will be preserved.'}
          {other && <label><input type="checkbox" checked={recover} onChange={e=>setRecover(e.target.checked)}/>Use the other side of the ground to make up the gap at the door</label>}</div>}
      {result?<button className="primary" disabled={!!pending} onClick={()=>enter(result)}><Check/>Open the collage scene</button>:
        <button className="primary" disabled={!!pending || !!issue || !other || !a || !b} onClick={build}>Checking the combo<ArrowRight/></button>}
    </div>
  </section>
}
