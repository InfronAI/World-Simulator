import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Pause, Play } from 'lucide-react'
import { EARLIER, LATER, SAME, type ChangeReport } from './changes'
import { CELL } from './navigation'
import type { Vec3 } from './scene'

const palette=['#12181e','#415863','#f2ad67','#58debf','#f787b1']
const count=(n:number)=>n.toLocaleString('en-US')
const area=(n:number)=>n.toFixed(2)+' m²'
const bands=[[-Infinity,Infinity],[-.15,.12],[.12,1.6],[1.6,Infinity]]
const labels=['Before','Change','After']

function draw(canvas:HTMLCanvasElement,report:ChangeReport,ground:boolean,stage:number,band:number,spot?:Vec3) {
  const {columns:w,rows:h,cells,origin}=report.floor
  const {points,before,after,tags}=report.surface
  const layer=new Uint8Array(w*h)
  const heights=new Float32Array(w*h)
  const [lo,hi]=bands[band]
  if(ground) {
    for(let i=0;i<cells.length;i++) {
      const tag=cells[i]
      if(stage===1) layer[i]=tag
      else if(tag && tag!==(stage===0?LATER:EARLIER)) layer[i]=LATER
    }
  } else {
    const vertices=stage===0?before:after
    for(let i=0;i<vertices.length;i+=3) {
      const y=vertices[i+1]
      if(y<lo || y>=hi) continue
      const x=Math.floor(w/2+vertices[i]/CELL),z=Math.floor(h/2+vertices[i+2]/CELL)
      if(x<0 || z<0 || x>=w || z>=h) continue
      const j=z*w+x
      layer[j]=SAME
      if (y<2 || band===3) heights[j]=Math.max(heights[j],y)
    }
    if (stage===1) for(let n=0;n<tags.length;n++) {
      const tag=tags[n]
      if(tag===SAME) continue
      const i=3*n,y=points[i+1]
      if(y<lo || y>=hi) continue
      const x=Math.floor(w/2+points[i]/CELL),z=Math.floor(h/2+points[i+2]/CELL)
      if(x<0 || z<0 || x>=w || z>=h) continue
      const j=z*w+x
      layer[j]=Math.max(layer[j],tag)
    }
  }
  const k=Math.max(1,Math.min(10,Math.floor(1500/Math.max(w,h))))
  canvas.width=k*w;canvas.height=k*h
  const ctx=canvas.getContext('2d')!
  ctx.scale(k,k)
  ctx.fillStyle=palette[0];ctx.fillRect(0,0,w,h)
  const shades=Array.from({length:100},(_,i)=>'hsl(199 19% '+(21+i*.53)+'%)')
  for(let i=0;i<layer.length;i++) if(layer[i]) {
    if(layer[i]===SAME && !ground) {
      const y=heights[i]
      const edge=Math.min(1,Math.max(-1,y-(heights[i-w]??y)))
      const level=(Math.min(y,1.9)*38+edge*18)*(stage===1 ? .64 : 1)
      ctx.fillStyle=shades[Math.max(0,Math.min(99,Math.round(level)))]
    } else ctx.fillStyle=palette[layer[i]]
    ctx.fillRect(i%w,Math.floor(i/w),1,1)
  }
  ctx.strokeStyle='#bce3f21f'
  ctx.lineWidth=.26
  for(let x=w/2%20;x<w;x+=20){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke()}
  for(let y=h/2%20;y<h;y+=20){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke()}
  const unit=Math.max(w,h)/320
  const circle=(x:number,z:number,radius:number,color:string)=>{
    ctx.beginPath();ctx.arc(w/2+x/CELL,h/2+z/CELL,radius*unit,0,Math.PI*2)
    ctx.strokeStyle='#12181e';ctx.lineWidth=4*unit;ctx.stroke()
    ctx.strokeStyle=color;ctx.lineWidth=1.8*unit;ctx.stroke()
  }
  if(ground && origin) circle(...origin,4,'#fff')
  if(spot && !ground && stage===1 && spot[1]>=lo && spot[1]<hi) circle(spot[0],spot[2],9,'#fff')
  if(!ground && stage===1) for(const {from,to} of report.moved) {
    const a=w/2+from[0]/CELL,b=h/2+from[2]/CELL,c=w/2+to[0]/CELL,d=h/2+to[2]/CELL
    const angle=Math.atan2(d-b,c-a)
    if(Math.hypot(c-a,d-b)<5*unit) continue
    ctx.beginPath();ctx.moveTo(a,b);ctx.lineTo(c,d)
    for(const edge of [angle-.52,angle+.52]) {ctx.moveTo(c,d);ctx.lineTo(c-9*unit*Math.cos(edge),d-9*unit*Math.sin(edge))}
    ctx.lineCap='round';ctx.strokeStyle='#12181e';ctx.lineWidth=4*unit;ctx.stroke()
    ctx.strokeStyle='#fff';ctx.lineWidth=1.8*unit;ctx.stroke()
  }
}

export type OfferReview = (frames:number[],point:Vec3)=>ReactNode

export function ChangeMap({report,review,initial,photos,offer}:{report:ChangeReport;offer?:OfferReview;photos:Set<number>;initial?:Vec3;review?:(frame:number,p:Vec3)=>void}) {
  const [ground,setGround]=useState(false)
  const [stage,setStage]=useState(1)
  const [band,setBand]=useState(0)
  const [play,setPlay]=useState(false)
  const [example,setExample]=useState(()=>Math.max(0,report.surface.examples.findIndex(p=>p.position===initial)))
  const canvas=useRef<HTMLCanvasElement>(null)
  const {surface,floor,common,extra,moved}=report
  const s=surface.counts,f=floor.counts
  const sample=surface.examples[example]
  useEffect(()=>{
    if(canvas.current) draw(canvas.current,report,ground,stage,band,sample?.position)
  },[report,ground,stage,band,sample])
  useEffect(()=>{
    if(!play) return
    const timer=setInterval(()=>setStage(v=>v===0?2:0),1100)
    return ()=>clearInterval(timer)
  },[play])
  function show(i:number) {setStage(i);setPlay(false)}
  return <>
    <div className="change-tabs row split">
      <div className="row">
        <button aria-pressed={!ground} onClick={()=>setGround(false)}>Surface changes</button>
        <button aria-pressed={ground} onClick={()=>setGround(true)}>Movement change</button>
      </div>
      {!ground && <select aria-label="Change Diagram Height" value={band} onChange={e=>setBand(+e.target.value)}>
        {['All Height','Near the floor','12 cm to 1.6 m','1.6 m Above'].map((t,i)=><option key={t} value={i}>{t}</option>)}
      </select>}
    </div>
    <div className="change-layout">
      <div>
        <div className="change-canvas">
          <canvas ref={canvas} aria-label={(ground?'Connected to region':'Surface')+'Top view · '+labels[stage]}/>
          <small>Every cell 1 m</small>
        </div>
        <div className="row change-controls">
          {labels.map((text,i)=><button key={text} aria-pressed={stage===i} onClick={()=>show(i)}>{text}</button>)}
          <button onClick={()=>{setStage(play?1:0);setPlay(!play)}}>{play?<><Pause/>Pause</>:<><Play/>Playback</>}</button>
        </div>
      </div>
      <section className="change-stats">
        <small>{ground?'Connected area from the same starting point':report.local?'Same scene · 5 cm Voxel':'Common '+common+' frames · Follow-up '+extra+' frames'}</small>
        <h3>{ground?area(f.earlier):count(s.earlier)} → {ground?area(f.later):count(s.later)}</h3>
        <dl>
          <dt>Added{ground?'Pass':'Surface'}</dt><dd>{ground?area(f.gained):count(s.added)}</dd>
          <dt>Just before{ground?'Cutta':'Present'}</dt><dd>{ground?area(f.lost):count(s.missing-s.conflicts)}</dd>
          {!ground && extra>=2 && <><dt>Pending nuclear conflict</dt><dd>{count(s.conflicts)}</dd></>}
        </dl>
        {ground ? <p>{!floor.origin?'Original version does not have a starting point.':f.blocked?'The original starting point has been blocked. No automatic selection of other starting points.':
          'White Circle Marks Fixed Start.Count only the same starting point to reach the ground. The grey blue area can be reached in both versions.'}
          {f.unknown>0 && ' including '+area(f.unknown)+' It’s unknown.'}</p> : <>
          {moved.map((m,i)=><p key={i}><b>{m.name}</b> Move {m.shift.toFixed(2)} m, Rotate {m.turn}°</p>)}
          <p>Count the body count of the entire space.Height Filter changes only the views overflowing. The grayer the blue the higher the surface.Full Height Diagram Use 2 m Show furniture contour on the following surface.</p>
          {sample && <div className="change-witness">
            <label>To-do Location<select aria-label="Select To-do Location" value={example} onChange={e=>{setExample(+e.target.value);setBand(0);show(1)}}>
              {surface.examples.map((p,i)=><option key={i} value={i}>{i+1} · Height {p.position[1].toFixed(2)} m</option>)}
            </select></label>
            <div className="row">{sample.frames.map(frame=>review?
              <button key={frame} onClick={()=>review(frame,sample.position)}>{photos.has(frame)?'Real shoot':'Viewpoint'} {frame}</button>:
              <span key={frame}>No. {frame} frames</span>)}</div>
          </div>}
        </>}
      </section>
    </div>
    {!ground && sample && stage===1 && !band && offer?.(sample.frames,sample.position)}
    <p className="change-foot">{ground?'The recovery follows the old starting point and no automatic re-selection of other regions. The range of accessibility will also be influenced by scales, labelling and construction accuracy.':
      report.local ? 'Replay alternate display of two selected versions, without altering archive. The old position after the trial may still be on the ground.' :
      extra>=2 ? 'The pink position is on the surface of the old grid, and then the model view of at least two of the aircraft passes through it. You can do it when you have the original.Discrepancies can also result from shielding, alignment and construction errors.' :
      'No additional space is available, only surface differences are compared. A map parameter or local overhaul may also change the surface.'}</p>
  </>
}
