import { useMemo, useState } from 'react'
import { ArrowRight, Check, Eraser, Move, RotateCcw, RotateCw, Undo2, WandSparkles } from 'lucide-react'
import { useRoomPlan, type RoomSurvey } from './roomPlan'
import { PieceStage, type StageView } from './PieceStage'
import { PlacementPreview } from './PlacementPreview'
import { packPiece, pieceOwners } from './pieces'
import { cutCounts, followSurface, fittedBox, draftPose, overlapBoxes, paintSurface, selectSurface, trialPosition } from './separation'
import { suggestPosition } from './placement'
import { distance, type Landmark, type Vec3 } from './scene'
import type { Ground } from './navigation'
import './piece.css'

export function PiecePanel({survey,item,save,restore}:{
  survey:RoomSurvey;item:Landmark;save:(item:Landmark)=>void;restore:()=>void
}) {
  const {geometry,room}=survey
  const {plan}=useRoomPlan(survey)
  const [view,setView]=useState<StageView>(item.piece?'top':'cut')
  const [brush,setBrush]=useState<'orbit'|'erase'|'add'>('orbit')
  const [radius,setRadius]=useState(6)
  const [margin,setMargin]=useState(2.5)
  const [protect,setProtect]=useState(true)
  const [follow,setFollow]=useState(true)
  const [largest,setLargest]=useState(false)
  const [layers,setLayers]=useState<Uint8Array[]>([])
  const [angle,rotate]=useState(0)
  const [point,place]=useState<Ground>()
  const [message,note]=useState('')
  const surface=useMemo(()=>({xyz:geometry.attributes.position.array as Float32Array,
    normals:geometry.attributes.normal.array as Float32Array,index:geometry.index!.array,objects:room.objects,plan}),
    [geometry,room.objects,plan])
  const {xyz,index}=surface
  const {mask,locked,expanded}=useMemo(()=>{
    if (item.piece) return {mask:new Uint8Array(pieceOwners([item],xyz.length/3)),locked:0,expanded:false}
    return followSurface(surface,item,margin/100,protect,follow)
  },[surface,item,margin,protect,follow,xyz])
  const current=layers.at(-1)??mask
  const {selected,count,triangles,islands}=useMemo(()=>selectSurface(index,current,largest),[index,current,largest])
  const cuts=useMemo(()=>cutCounts(index,xyz,selected),[index,xyz,selected])
  const source=useMemo(()=>fittedBox(xyz,selected,item),[xyz,selected,item])
  const target=useMemo(()=>draftPose(source,point?.[0]??source.center[0],point?.[1]??source.center[2],angle),[source,point,angle])
  const cut=view==='cut'
  const trial=useMemo(()=>cut?undefined:trialPosition(xyz,selected,source,target,room.size),
    [cut,xyz,selected,source,target,room.size])
  const shift=distance(source.center,target.center)
  const changed=shift>.001 || Math.abs(angle%360)>.001
  const overlap=room.objects.find(o=>overlapBoxes(target,o))
  const warning=!changed?'':trial?.outside?'Out of room, please move back to the map':overlap?'and“'+overlap.name+'”Overlapping the label box':
    trial?.conflict?trial.conflict.toLocaleString()+' A background cap is in a new position':''
  const onFloor=source.center[1]-source.size[1]/2<=.15
  function resetMask() { setLayers([]);note('') }
  function move(x:number,z:number) {
    place([+x.toFixed(3),+z.toFixed(3)])
    note('')
  }
  function paint(p:Vec3) {
    if(item.piece || brush==='orbit') return
    setLayers(history=>{
      const last=history.at(-1)??mask
      const next=paintSurface(xyz,last,mask,p,radius/100,brush==='add')
      if(!next.some((n,i)=>n!==last[i])) return history
      return [...history.slice(-15),next]
    })
  }
  function suggest() {
    const found=suggestPosition(survey,xyz,plan,selected,source,target)
    if(!found) {note('There’s no suitable open space. Please try it.');return}
    place([found.target.center[0],found.target.center[2]])
    rotate((angle+found.turn)%360)
    note(found.closed?'Suggested position affects the opening. Check the chart.':'It’s been tested in an empty space with ground observation.')
  }
  function commit() {
    if(!trial || !changed || trial.outside || !triangles) return
    try {
      save({...target,piece:item.piece??packPiece(source,selected,item)})
    } catch(e) { note((e as Error).message) }
  }
  return <section className="piece-panel">
    <div className="piece-top">
      <h3>{item.name}</h3>
      <div className="piece-switch">
        {!item.piece && <button aria-pressed={cut} onClick={()=>setView('cut')}>Separate surfaces</button>}
        <button aria-pressed={view==='top'} disabled={!triangles} onClick={()=>setView('top')}>I’ll try it on my own</button>
        <button aria-pressed={view==='room'} disabled={!triangles} onClick={()=>setView('room')}>3D Preview</button>
      </div>
    </div>
    <div className="piece-grid">
      <div className="piece-area">
        <PieceStage survey={survey} item={item} source={source} target={target} selected={selected} allowed={mask}
          brush={brush} radius={radius/100} view={view} move={move} paint={paint} conflict={!!warning}/>
        <div className="piece-note">{view==='top'?'Click or drag to display · Orange dash is in place':
          cut && brush!=='orbit'?brush==='add'?'A light light surface and back to the constituency':'A light surface to erase the selection':'Drag to orbit · Scroll to zoom'}</div>
      </div>
      <div className="piece-controls">
        {cut?<><div className="piece-inspect">
          {item.frame && <img src={item.frame} alt="Body collection original"/>}
          <div><strong>{triangles.toLocaleString()} triangles</strong><p>{count.toLocaleString()} vertices · {islands} Blocks</p></div>
        </div>
        <label className="piece-slider">Balance of the border <b>{margin>0?'+':''}{margin} cm</b>
          <input type="range" min={-5} max={20} step={.5} value={margin} onChange={e=>{setMargin(+e.target.value);resetMask()}}/>
        </label>
        <label><input type="checkbox" checked={protect} onChange={()=>{setProtect(!protect);resetMask()}}/>Protect the wall and the cover</label>
        {item.center[1]-item.size[1]/2<=.15 && <label><input type="checkbox" checked={follow}
          onChange={()=>{setFollow(!follow);resetMask()}}/>Expanding along connected surfaces{expanded?' · Extended':''}</label>}
        <label><input type="checkbox" checked={largest} onChange={()=>setLargest(!largest)}/>Keep only the maximum connection block</label>
        <div className="piece-switch">
          <button aria-pressed={brush==='orbit'} onClick={()=>setBrush('orbit')}>Rotate</button>
          <button aria-pressed={brush==='erase'} onClick={()=>setBrush('erase')}><Eraser/>Erase</button>
          <button aria-pressed={brush==='add'} onClick={()=>setBrush('add')}>Add</button>
          <button disabled={!layers.length} aria-label="Undo trim" onClick={()=>setLayers(layers.slice(0,-1))}><Undo2/></button>
        </div>
        {brush!=='orbit' && <label className="piece-slider">Modified Radius <b>{radius} cm</b>
          <input type="range" min="1" max="30" step="1" value={radius} onChange={e=>setRadius(+e.target.value)}/>
        </label>}
        <p>{locked.toLocaleString()} The top is protected.Adjusting boundaries, protecting or expanding will reset and trim.</p>
        {cuts.total>0 && <p className={cuts.aboveFloor?'piece-alert':''}>
          Will be disconnected {cuts.total.toLocaleString()} Cross-border.{cuts.aboveFloor>0?
            'including '+cuts.aboveFloor.toLocaleString()+' It’s a long way from here 14 cm, Check the incision, please.':'The incisions are off the ground 14 cm Internal.'}
        </p>}
        {triangles<50 && <p className="piece-alert">Less observed to increase the surplus or to return correction of the label box.</p>}
        <button className="primary" disabled={!triangles} onClick={()=>setView('top')}>Next · Try it<ArrowRight/></button></>:<>
        <div className="piece-shift"><Move/>Move {shift.toFixed(2)} m <span>Rotate {angle}°</span></div>
        <div className="piece-switch">
          <button aria-label="Rotate Counterclockwise 15 degrees" onClick={()=>{rotate((angle+15)%360);note('')}}><RotateCcw/>15°</button>
          <button aria-label="Rotate Clockwise 15 degrees" onClick={()=>{rotate((angle-15)%360);note('')}}><RotateCw/>15°</button>
          <button onClick={()=>{place(undefined);rotate(0);note('')}}>Reset Try</button>
        </div>
        {onFloor && <button className="secondary" onClick={suggest}><WandSparkles/>Find an empty space around here</button>}
        {trial && <PlacementPreview survey={survey} item={target} points={trial.points} remove={false} unchanged={!changed}
          move={([x,z])=>move(x,z)}/>}
        <p>Move and rotate only, no door open range checked. The unobserved ground is still unknown.{!onFloor && 'Check if there’s any support down there.'}</p>
        {warning && <p className="piece-alert" role="alert">{warning}</p>}
        <button className="primary" disabled={!changed || !!trial?.outside} onClick={commit}><Check/>{warning?'Still save the trial':'Save Move'}</button>
        {item.piece && <button className="secondary" onClick={restore}>Revert to scan position</button>}
        </>}
        {message && <p role="status" className="piece-feedback">{message}</p>}
      </div>
    </div>
    <p>Constituency from original scan.Moving will update grids, labels and simulation collisions, preserving original photos and measuring coordinates.Unable to withdraw in version record.</p>
  </section>
}
