import { useEffect, useRef, useState } from 'react'
import { FileArchive, LoaderCircle, MoveRight } from 'lucide-react'
import { compareChanges, practiceHistory, type ChangeReport } from './changes'
import { ChangeMap, type OfferReview } from './ChangeMap'
import { loadProject, type Project } from './edits'
import { loadSaved } from './workshop'
import { loadArchive, type Room, type Vec3 } from './scene'
import type { SceneRecord } from './capture'
import type { Revision, Timeline } from './project'
import { isPortable } from './routes'
import './changes.css'

export interface ChangeReview {
  report:ChangeReport
  title:string
  frame:number
  point:Vec3
  current:Revision
}

export function ChangePanel({project,list,initial,review,back,offer}:{
  offer?:OfferReview
  project:Project;list:SceneRecord[];initial?:string;review?:(selection:ChangeReview)=>void;back?:ChangeReview
}) {
  const {base,current,timeline}=project
  const practice=base.source==='ARKitScenes · 468267' && base.name==='Sunroom' && !base.layout
  const [example,setExample]=useState<Timeline>()
  const [pair,setPair]=useState([Math.max(0,timeline.cursor-1),timeline.cursor || Math.min(1,timeline.revisions.length-1)])
  const [loaded,title]=useState(back?.title??'')
  const [report,setReport]=useState(back?.report)
  const [pending,busy]=useState('')
  const [error,setError]=useState('')
  const [id,select]=useState(initial && initial!=='demo' && initial!=='1' ? initial : '')
  const input=useRef<HTMLInputElement>(null)
  const active=useRef(0)
  const records=example?.revisions??timeline.revisions
  const earlier=list.filter(r=>r.id!==base.libraryId && r.quality.registered<=(base.capture?.registered??0))

  async function analyze(source?:()=>Promise<Room>, selection=pair, demo=false) {
    const run=++active.current
    setError('');setReport(undefined);title('')
    if(!source) select('')
    busy('Checking slots and two versions of the grid…')
    let external:Room|undefined
    try {
      await new Promise(resolve=>setTimeout(resolve,30))
      if(run!==active.current) return
      let first=base, left=records[selection[0]], right=records[selection[1]],name=''
      if(source) {
        external=first=await source()
        const saved=loadProject(first)
        left=saved.revisions[saved.cursor]
        right=current
        name=first.name+' · '+first.capture?.registered+' frames'
      } else if(demo) {
        const trial=await practiceHistory(base)
        if(run!==active.current) return
        setExample(trial)
        setPair([0,1])
        left=trial.revisions[0];right=trial.revisions[1]
      }
      if(run!==active.current) return
      const result=await compareChanges({base:first,revision:left},{base,revision:right})
      if(run!==active.current) return
      setReport(result)
      title(name)
    } catch(e) {
      if(run===active.current) setError((e as Error).message)
    } finally {
      external?.dispose()
      if(run===active.current) busy('')
    }
  }
  useEffect(()=>{
    if(!back) {
      if(initial && initial!=='demo' && initial!=='1' && !isPortable) void analyze(()=>loadSaved(initial))
      else if(practice && (initial==='demo' || records.length<2)) void analyze(undefined,pair,true)
      else if(records.length>=2) void analyze()
    }
    return ()=>{active.current++}
  },[])
  function pick(index:number,value:string) {
    const next=[...pair];next[index]=+value
    setPair(next)
    if(next[0]!==next[1]) void analyze(undefined,next)
    else {setError('Please choose two different versions.');setReport(undefined);title('')}
  }
  return <div className="changes">
    {records.length>=2 && <div className="change-pair row">
      {['Before','After'].map((label,i)=><label key={label}>{label}
        <select value={pair[i]} aria-label={label+'Version of the'} disabled={!!pending} onChange={e=>pick(i,e.target.value)}>
          {records.map((r,j)=><option key={j} value={j}>{j+1} · {r.label}</option>)}
        </select>
      </label>)}
      {example && <small>The teashow practice</small>}
    </div>}
    {!example && base.survey && <div className="row change-source">
      {!isPortable && <select aria-label="Select the scene before the shoot" value={id} disabled={!!pending || !earlier.length}
        onChange={e=>select(e.target.value)}>
        <option value="">Select the base chart before the rescaning</option>
        {earlier.map(r=><option key={r.id} value={r.id}>{r.name} · {r.quality.registered} frames · {new Date(r.created).toLocaleString('en-US')}</option>)}
      </select>}
      {!isPortable && <button className="secondary" disabled={!id || !!pending} onClick={()=>void analyze(()=>loadSaved(id))}>Contrast</button>}
      <input ref={input} hidden type="file" accept=".zip" onChange={e=>{
        const file=e.target.files?.[0];e.target.value=''
        if(file) void analyze(()=>loadArchive(file))
      }}/>
      <button className="secondary" disabled={!!pending} onClick={()=>input.current?.click()}><FileArchive/>Bottom ZIP</button>
    </div>}
    {loaded && <p className="change-source-names">{loaded}<MoveRight/>Current scene · {base.capture?.registered} frames</p>}
    {pending ? <p className="change-loading" role="status"><LoaderCircle className="spin"/>{pending}</p> :
      error ? <p role="alert">{error}</p> :
      report ? <ChangeMap report={report} offer={offer} photos={new Set(project.room.objects.flatMap(o=>o.frame && o.cameraFrame?[o.cameraFrame]:[]))} initial={back?.report===report?back.point:undefined}
        review={review && ((frame,point)=>review({frame,point,report,title:loaded,current}))}/> :
        <p className="intro">{base.survey?'Select the scene before the shoot.Two reconstructions require the same initial position and scale.':
          'When you move a furniture or add a virtual barrier, check two versions here.'}</p>}
  </div>
}
