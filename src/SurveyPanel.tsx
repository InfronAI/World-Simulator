import { useState, type ReactNode } from 'react'
import { ArrowRight, Camera, ChevronLeft, ChevronRight, Layers, ScanLine, X } from 'lucide-react'
import { reviewTargets, type Quality, type RepairInfo, type RepeatScore, type Sector, type StationPreview } from './capture'
import { bands, bucket, cueLabels, gapLabels, heatPath, pct, summarize } from './survey'
import type { Viewpoint } from './viewpoints'
import type { Landmark } from './scene'
import type { OcclusionMode } from './viewer'
import './survey.css'

export function StationOverlay({pose,aspect}:{pose:StationPreview;aspect:number}) {
  const [a,b]=pose.mark
  const w=1000*aspect
  return <svg className="gap-mask" viewBox={'0 0 '+w+' 1000'} preserveAspectRatio="none">
    <g stroke="#0c302b" strokeWidth="1.7" fill="#5dffe0">
      {pose.edges.map(([x,y],i)=><circle key={i} cx={x*w} cy={y*1000} r={5.5}/>)}
    </g>
    <line x1={a[0]*w} y1={a[1]*1000} x2={b[0]*w} y2={b[1]*1000}
      stroke="#ff982d" strokeWidth="19" strokeOpacity=".45" strokeLinecap="round"/>
    {pose.mark.map(([x,y],i)=><g key={i} transform={'translate('+x*w+','+y*1000+')'}>
      <circle r="14" stroke="#461e04" strokeWidth="6" fill="#ffa238" fillOpacity=".55"/>
      <circle r="14" stroke="#ffba5b" strokeWidth="3.5" fill="none"/>
    </g>)}
  </svg>
}

export function MissingRays({tiles,region}:{tiles:string;region?:string}) {
  if (region) return <svg className="gap-mask" viewBox="0 0 96 96" preserveAspectRatio="none" aria-hidden="true">
    <path fill="#ff9138" fillOpacity=".52" d={region}/>
  </svg>
  return <svg className="gap-mask" viewBox="0 0 24 24" preserveAspectRatio="none" aria-hidden="true">
    <path fill="#ff594d" fillOpacity=".44" d={heatPath(tiles,0,6)}/>
    <path fill="#ffad4f" fillOpacity=".4" d={heatPath(tiles,7,13)}/>
  </svg>
}

export function PhotoWipe({src,turns=0,initial=50}:{src:string;turns?:number;initial?:number}) {
  const [cut,setCut]=useState(initial)
  const [failed,setFailed]=useState(false)
  if (failed) return <div className="photo-error">Photo not available, model retained</div>
  return <div className="photo-wipe">
    <div className="photo-crop" style={{clipPath:'inset(0 '+(100-cut)+'% 0 0)'}}>
      <img alt="We’ll take a live picture of it" draggable={false} src={src} onError={()=>setFailed(true)}
        style={{transform:'translate(-50%,-50%) rotate('+turns*90+'deg)',
          width:turns%2?'100cqh':'100%',height:turns%2?'100cqw':'100%'}}/>
    </div>
    <div className="photo-split" aria-hidden="true" style={{left:cut+'%'}}>
      <div style={{transform:cut>92?'translate(-100%,-50%)':cut<8?'translate(0,-50%)':undefined}}>‹ ›</div>
    </div>
    {cut>14 && <strong>Real shoot</strong>}{cut<86 && <strong className="model-side">Model</strong>}
    <input type="range" min={0} max={100} value={cut} aria-label="The line between the real picture and the model"
      aria-valuetext={'Take a picture of him '+cut+'%'} onChange={e=>setCut(Number(e.target.value))}/>
  </div>
}

export function ViewpointBar({shots,index,go,close,evidence,comparing,report,gap,before,photoControls}:{
  shots:Viewpoint[];index:number;go:(index:number,compare?:boolean)=>void;close:()=>void
  evidence:Map<number,Landmark>;comparing:boolean;report:()=>void
  gap?:Viewpoint['gap']; before?:boolean
  photoControls?:ReactNode
}) {
  const shot=shots[index]
  const starts=shots.filter((s,i)=>s.run!==shots[i-1]?.run)
  return <div className="shot-bar glass" role="group" aria-label="Review viewpoints">
    {photoControls}
    {gap && !comparing && <div className="row gap-key">
      <b>Gaps restored {pct(gap.hits/gap.size)}</b><b>Remaining {gap.size-gap.hits} entries</b>
      <button onClick={report}>Back to the reset<ChevronRight/></button>
    </div>}
    <div className="row">
      <Camera/><strong>Review viewpoints</strong>
      {starts.length>1 && <select aria-label="Select Scan Batch" value={shot.run}
        onChange={e=>go(starts[Number(e.target.value)-1].frame-1)}>
        {starts.map(s=><option key={s.run} value={s.run}>No. {s.run} Scanner</option>)}
      </select>}
      {!!evidence.size && <select className="evidence-select" aria-label="Select the same position to take a live picture"
        value={comparing?shot.frame:''} onChange={e=>e.target.value?go(Number(e.target.value)-1,true):go(index)}>
        <option value="">I’ll take a comparison</option>
        {[...evidence].map(([frame,item])=><option key={frame} value={frame}>{item.name} · {frame}</option>)}
      </select>}
      {comparing ? <button className="end-wipe" onClick={()=>go(index)}>End of Comparison</button> :
        <span>{before?'Before repair':'Coverage '+pct(shot.coverage)}</span>}
      <button className="icon" aria-label="Get out of position and look back" onClick={close}><X/></button>
    </div>
    <div className="row">
      <button className="icon" disabled={!index} aria-label="Previous" onClick={()=>go(index-1)}><ChevronLeft/></button>
      <input aria-label="Shoot Frame" type="range" min={1} max={shots.length} value={shot.frame}
        onChange={e=>go(Number(e.target.value)-1)}/>
      <button className="icon" disabled={index===shots.length-1} aria-label="Next frame" onClick={()=>go(index+1)}><ChevronRight/></button>
      <output>{shot.frame} / {shots.length} frames</output>
    </div>
  </div>
}

function Sectors({cells}:{cells:Sector[]}) {
  const [active,pick] = useState<number>(() => {
    const scores = cells.map(([hits,rays,count])=> count ? hits/rays : 2)
    return scores.indexOf(Math.min(...scores))
  })
  const [hits,rays,views] = cells[active]
  const title = (i:number) => bands[Math.floor(i/12)] + ' · ' + i%12*30 + '°'
  return <section className="survey-sectors">
    <div className="row split"><h3>I’m trying to get a view</h3><small>from −Z Clockwise, every cell 30°</small></div>
    {summarize(cells).map(({label,cells:row,ratio},i)=>
      <div className="survey-row" key={label}><span>{label}</span>
        {row.map((c,j) => {
          const index = i*12+j
          const text = title(index)+' · '+(c[2] ? pct(c[0]/c[1])+' · '+c[2]+' views' : 'Insufficient sampling')
          return <button key={j} aria-label={text} title={text} aria-pressed={index===active}
            data-level={bucket(c)} onFocus={()=>pick(index)} onClick={()=>pick(index)}/>
        })}
        <strong>{ratio!=null?pct(ratio):'—'}</strong>
      </div>)}
    <div className="survey-callout" aria-live="polite"><b>{title(active)}</b>
      <span>{views ? views+' views · A ray hit '+pct(hits/rays) : 'We don’t have enough sample space. We’re recommending a change of position'}</span></div>
    <div className="survey-key"><span data-level="good">≥95%</span><span data-level="partial">Less or less perspective 95%</span>
      <span data-level="gap">Below 80%</span><span data-level="unknown">Insufficient sampling</span></div>
  </section>
}

function Comparison({c,total,replay}:{c:RepeatScore;total:number;replay?:(index:number)=>void}) {
  const gaps=c.targets.filter(t=>t.gapRays)
  return <section className="survey-comparison">
    <div className="row split"><h3>Before and after the shoot</h3><small>Fixed basechart {c.count} views</small></div>
    <div className="survey-diff">
      <span>View Overwrite</span><span>{pct(c.before.viewCoverage)}</span><ArrowRight/>
      <b data-weak={c.after.viewCoverage<c.before.viewCoverage}>{pct(c.after.viewCoverage)}</b>
      <span>Not enough 80% views</span><span>{c.before.weakViews} items</span><ArrowRight/>
      <b data-weak={c.after.weakViews>c.before.weakViews}>{c.after.weakViews} items</b>
      {c.targets.map(t=><div key={t.frame}>
        <span>Original Number {t.frame} frames</span><span>{pct(t.before)}</span><ArrowRight/>
        <b data-weak={t.after<.8 || t.after<t.before}>{pct(t.after)}</b>
      </div>)}
    </div>
    {!!gaps.length && <div className="rescan-results">
      <div className="row split"><h3>Original shortfall recovery ratio</h3><small>Only the consecutive gaps where the markers are counted</small></div>
      {gaps.map(t=><button key={t.frame} disabled={!replay} onClick={()=>replay?.(t.frame-1)}
          aria-label={'Look back '+t.frame+' The original gap in the frame'}>
        <span>No. {t.frame} frames</span>
        <progress value={t.recoveredRays} max={t.gapRays}/>
        <b>{pct(t.recoveredRays!/t.gapRays!)}</b>
        {replay && <ChevronRight/>}
      </button>)}
      {replay && <small>Look back at the frame. Green means the refilled view. Orange means the missing part.</small>}
    </div>}
    <p>Added {total-c.count} A position overwrite after integration as {pct(c.extra.viewCoverage)}, including {c.extra.weakViews} Not enough 80%.</p>
  </section>
}

type Replay = (index:number, layer?:'added'|'repairGap')=>void

function RepairResults({info,replay}:{info:RepairInfo; replay?:Replay}) {
  return <>
    <div className="row split"><h3>Overwrite Upgrade</h3><small>{info.improvedViews} We’ve got a better position</small></div>
    <div className="repair-results">
      {info.best.map(b=><button key={b.frame} onClick={()=>replay?.(b.frame-1,'added')} disabled={!replay}
        aria-label={'View Number '+b.frame+' Add Frame Surface'}>
        <span>No. {b.frame} frames</span><span>{pct(b.beforeHits/9216)}</span><ArrowRight/>
        <b>{pct(b.afterHits/9216)}</b><small>+{b.afterHits-b.beforeHits} entries</small>{replay && <ChevronRight/>}
      </button>)}
    </div>
    <p>Added {info.addedTriangles.toLocaleString()} triangles.Unhit from sight {info.missingBefore.toLocaleString()} Down to the bar {info.missingAfter.toLocaleString()} entries.{replay && 'Click a frame to see the new green surface and switch“Before repair”Check the original grid.'}</p>
    {!!info.targets.length && <div className="rescan-results">
      <div className="row split"><h3>View to be refilled in the original mark</h3><small>Only this continuous gap</small></div>
      {info.targets.map(t=><button key={t.frame} disabled={!replay} onClick={()=>replay?.(t.frame-1,'repairGap')}
        aria-label={'Comparison Number '+t.frame+' Gap before frame repair'}>
        <span>No. {t.frame} frames</span><progress value={t.recoveredRays} max={t.gapRays}/>
        <b data-empty={!t.recoveredRays}>{t.recoveredRays} / {t.gapRays.toLocaleString()}</b>{replay && <ChevronRight/>}
      </button>)}
      <small>The whole frame is improved and the markings may still be missing.{replay && 'Switching at the same slot“Show additions”and“Original gap”, The orange area still needs to be filmed.'}</small>
    </div>}
  </>
}

interface Props {
  data: Quality
  targets: ReturnType<typeof reviewTargets>
  upgrade?: ReactNode
  balance?: ReactNode
  refine?: ReactNode
  repair?: ReactNode
  edge?: ReactNode
  replay?: Replay
  layers?: {count?:number; checked:number; total:number; mode:OcclusionMode; select:(value:OcclusionMode)=>void}
  openReview: (n:number)=>void
  heat?: ()=>void
  children?: ReactNode
}
export function SurveyPanel({data,targets,openReview,heat,upgrade,balance,refine,repair,edge,replay,layers,children}:Props) {
  const q = data.surface!
  const t = q.texture
  const offset = data.extension?.revisit?.floorOffset
  const r = q.refinement
  const [section, setSection] = useState(q.edge?'edge':q.balance?'balance':q.repair?'repair':r?'refine':q.comparison?'change':'directions')
  return <div className="survey">
    <div className="survey-summary">
      <div><b>{q.edge || q.repair || r || data.extension?.checked?(q.viewCoverage*100).toFixed(2)+'%':pct(q.viewCoverage)}</b><small>Shooting view overlay</small></div>
      <div><b>{q.weakViews}<em> / {data.registered}</em></b><small>Not enough 80% views</small></div>
      <div><b>{data.used}<em> frames</em></b><small>Participation in integration</small></div>
    </div>
    {(q.comparison || t || upgrade || balance || q.balance || layers || r || refine || q.repair || repair || q.edge || edge) && <div className="survey-tabs">
      {q.comparison && <button aria-pressed={section==='change'} onClick={()=>setSection('change')}>Same position re-entry</button>}
      <button aria-pressed={section==='directions'} onClick={()=>setSection('directions')}>All slots</button>
      {(r || refine) && <button aria-pressed={section==='refine'} onClick={()=>setSection('refine')}>Local refinement</button>}
      {(q.repair || repair) && <button aria-pressed={section==='repair'} onClick={()=>setSection('repair')}>Combine views</button>}
      {(q.edge || edge) && <button aria-pressed={section==='edge'} onClick={()=>setSection('edge')}>Edge refinement</button>}
      {(t || upgrade) && <button aria-pressed={section==='photos'} onClick={()=>setSection('photos')}>{t?'HD textures':'Upgrade Texture'}</button>}
      {(q.balance || balance) && <button aria-pressed={section==='balance'} onClick={()=>setSection('balance')}>Multi-view color correction</button>}
      {layers && <button aria-pressed={section==='layers'} onClick={()=>setSection('layers')}>Overlapping</button>}
    </div>}
    {section==='edge' && (q.edge || edge) ? <section className="survey-refine">
      {q.edge ? <>
        <RepairResults info={q.edge} replay={replay}/>
        <p>New face shared with the original grid, checked by multi-space depth and colour.Out of the ground 20 Keep the area within centimetres.</p>
      </> : edge}
    </section> : section==='balance' && (q.balance || balance) ? <section className="survey-photos">
      {q.balance ? <>
        <div className="row split"><h3>Multi-view color correction</h3><small>{data.registered} views</small></div>
        <div className="survey-diff">
          <span>Participant to the top of the color</span><b>{q.balance.corrected.toLocaleString()} / {q.balance.vertices.toLocaleString()}</b>
          <span>Unshaded colour sampling</span><b>{q.balance.observations.toLocaleString()} Numbers</b>
          {q.balance.rim && <><span>The top of the top with the original color</span><b>{q.balance.rim.covered.toLocaleString()} / {q.balance.rim.vertices.toLocaleString()}</b></>}
        </div>
        <p>Browse Points“Color correction”Cut back to the original.During pose review, “Balance colors”Keep the room as bright as possible, “Match exposure”Adjusted to brightness at the time of the photograph, to allow comparison with the original cell phone.</p>
        <p>Reflections and pose errors can leave color artifacts. Correction affects appearance only. Repeat it after editing the mesh.</p>
        {q.balance.rim ? <p>Saved {q.balance.rim.samples.toLocaleString()} Subside colour sampling. Select when looking back at the position“Estimated surfaces → After fill”, Close reference plate color. The top shape is still an estimate“Close”.</p> : balance}
      </> : balance}
    </section> : section==='repair' && (q.repair || repair) ? <section className="survey-refine">
      {q.repair ? <>
        {q.edge && <p>It’s a record before the edge is fixed. Please check your latest position“Edge refinement”.</p>}
        <RepairResults info={q.repair} replay={q.edge?undefined:replay}/>
      </> : repair}
    </section> : section==='refine' && (r || refine) ? <section className="survey-refine">{r ? <>
      <div className="row split"><h3>{q.edge || q.repair?'The previous partial overhaul':'Before and after'}</h3><small>Same group {data.registered} views</small></div>
      <div className="survey-diff">
        <span>Not hit in sight</span><span>{r.missingBefore.toLocaleString()} entries</span><ArrowRight/>
        <b>{r.missingAfter.toLocaleString()} entries</b>
        {!!r.wallEdges && <><span>Walled French Line Corner</span><span>{r.bendBefore}°</span><ArrowRight/>
          <b>{r.bendAfter}°</b></>}
        {targets.map(item=>item.beforeHits!==undefined && <div key={item.frame}>
          <span>No. {item.frame} Frame Overwrite</span><span>{pct(item.beforeHits/9216)}</span><ArrowRight/>
          <b data-weak={item.coverage+.00005<item.beforeHits/9216}>{pct(item.coverage)}</b>
        </div>)}
      </div>
      <p>Added {r.addedTriangles.toLocaleString()} Triangular, down sight {(r.missingBefore-r.missingAfter).toLocaleString()} entries.{q.edge?'The surface of this recovery is please“Edge refinement”In View.':q.repair?'The surface of this recovery is please“Combine views”In View.':r.addedTriangles>0 && 'Back to the position“Show additions”, The green zone is a surface supported by depth and colours of different aircraft.'}</p>
      {t && <p>Photo Texture Overwrite {(100*t.photographed/t.triangles).toFixed(1)}% Triangular.Estimated supplementation can be marked or closed separately, without consideration of visual hit rate.</p>}
      {!!r.wallEdges && <p>The wall angles are the same from the adjustment area {r.wallEdges.toLocaleString()} , display the median number of angles of the two ends of the line. The smaller the angle, the smoother the area. The size still needs to be reviewed.</p>}
    </> : refine}</section> : section==='layers' && layers ? <section className="survey-layers">
      <div className="row split"><h3>Multispace mask check</h3>
        <small role="status">{layers.count===undefined?(layers.checked?'Checking '+layers.checked+'%':'Checking…'):layers.count<0?'Not completed, display the original grid':
          layers.count.toLocaleString()+' / '+layers.total.toLocaleString()+' triangles'}</small></div>
      <p>From the outside of the room, the overlapping layers behind the wall and the back of the furniture may cover the room.Workstations check multiple planes and then review the pieces that have been cleared and separated. Only candidates that have not been directly observed and that are blocked from different positions will be hidden.These areas can be checked with pink markers.</p>
      {layers.count!==undefined && layers.count>0 && <div className="occlusion-actions" role="group" aria-label="Overlap Display">
        {([['raw','Keep overlaps'],['mark','Mark overlaps'],['clean','Hide overlaps']] as const).map(([key,label])=>
          <button key={key} aria-pressed={key===layers.mode} onClick={()=>layers.select(key)}>{label}</button>)}
      </div>}
      <p>The part that’s blocked may be real.Right“Section”Control the display of the roof and the adjacent walls separately.Full grids are used to view, measure, locate and navigate.</p>
    </section> : section==='photos' && (t || upgrade) ? <section className="survey-photos">{t ? <>
      <div className="row split"><h3>Photo Texture</h3><small>Atlas {t.atlas ?? 4096} × {t.atlas ?? 4096}</small></div>
      <div className="survey-diff">
        <span>Photo Long Edge</span><b>{t.minEdge && t.minEdge+'–'}{t.edge} px</b>
        <span>Viewboard</span><b>{t.photos} items</b>
        <span>Diagram Triangle</span><b>{t.photographed.toLocaleString()} / {t.triangles.toLocaleString()}</b>
      </div>
      {t.fullEdgePhotos && <p>Yes {t.fullEdgePhotos} Press a position {t.edge} Pixels Long Edge. The smaller originals keep their own resolution.</p>}
      <p>Close to furniture, switch“HD textures”and“Color”Compare Photos to Integration Colors. The patches cover only the reconstructed surface, without changing size, view coverage and navigational routes.</p>
    </> : upgrade}</section> :
      section==='change' && q.comparison ? <>
        {offset!==undefined && <p>The patches don’t recognize the ground. After two sets of images are aligned separately, the re-show model is down to the bottom{offset>0?'Move Up':'Move Down'} {(Math.abs(offset)*100).toFixed(1)} cm.</p>}
        <Comparison c={q.comparison} total={data.registered} replay={replay}/>
      </> :
      q.sectors ? <Sectors cells={q.sectors}/> : <p>The old version of the scene saves only the overall coverage. We can recreate the original scan to see the partition heat attempt.</p>}
    {replay && <button className="secondary" onClick={()=>replay(0)}><Camera/>Look back on the camera tracks · {data.registered} frames</button>}
    <section>
      <div className="row split"><h3>{q.localReview?'Local Gaps · Selectable by-shots':'It’s suggested to take a back shot'}</h3>{heat && <button className="flat" onClick={heat}><Layers/>3D overlay map</button>}</div>
      {q.localReview && <p>All position coverages reached 80%, There’s still a continuous gap in the image below. Look back. Make sure it’s a clear surface, and then decide whether to take a back shot.</p>}
      <div className="survey-list">
        {targets.map((r,i)=><button key={r.frame} onClick={()=>openReview(i)}>
          <span><ScanLine/>{r.tiles && <MissingRays tiles={r.tiles}/>}</span>
          <div>{r.cue?cueLabels[r.cue]:gapLabels[r.aim]}<small>No. {r.frame} frames</small></div>
          <strong>{q.localReview?'Gap '+pct(r.gapFraction!):pct(r.coverage)}</strong><ChevronRight/>
        </button>)}
      </div>
      {!targets.length && <p>{q.weakViews ? 'Please check from the corner of the wall, door frames and furniture feet.' : 'Not found below 80% views. We still need to check the space that’s not in the mirror.'}</p>}
      {children}
    </section>
    <details><summary>How to understand coverage</summary><p>Every frame is projected evenly 96 × 96 Line of sight, count forward depth 0.1 to 5.5 The first time Mine hit the main grid.On-and-down, over-and below-level, respectively 20° , view the rest of the.At least in one cell 32 The number of slots is counted with a view.</p>
      <p>Estimating non-participation in statistics.Coverage cannot measure the accuracy of areas or dimensions that have never been reflected.Give priority to the maximum 4 Not enough 80% views. When all are met, choose the maximum number 3 At least a single frame 6% Continuing gaps.Red means most of the sights are missed. Orange means part of it is missed.</p>
    </details>
  </div>
}
