import { useRef, useState } from 'react'
import { ArrowUpRight, Camera, Download, Route, Ruler } from 'lucide-react'
import { spanEstimate, type Plan, type Segment } from './structure'
import { inFrame, passage } from './structureViews'
import { useRoomPlan, type RoomSurvey } from './roomPlan'
import type { Viewpoint } from './viewpoints'
import type { Vec3 } from './scene'
import { gapLabels, pct } from './survey'
import { reviewTargets } from './capture'
import './plan.css'

type Layer = 'walls'|'furniture'|'gaps'
export type SpanReview = {line:ReturnType<typeof spanEstimate>;frames:number[];index:number}
type Props = RoomSurvey & {
  calibrated:boolean
  initialIndex?:number
  replay:(frame:number,span:SpanReview)=>void
  measure:(record:ReturnType<typeof spanEstimate>)=>void
  trial:(record:ReturnType<typeof spanEstimate>)=>void
  review:(index:number)=>void
  focus:(id:string)=>void
}
type XY = [number,number]
const ink=['#24514c','#4c6370','#879da5']
const colors={walls:'#dceceb',furniture:'#f5c185',gaps:'#ff8965'}
const lineColors={wall:colors.walls,opening:'#ffbd75',upright:'#a9beef',raised:'#e3a7ff'}
const lineNames={wall:'Wall Line',opening:'Open up',upright:'To be nucletic',raised:'Gaps from the ground'}
const categories=['Floor','Cross section of the object','Straight surface','Wall Line Candidates','Open the door','To be nucletic','Gaps from the ground','Not observed']
const fills=[...ink,...Object.values(lineColors),'#10191f']
const routeColors=['#ffc475','#78bcff','#55ecc7','#ff8fbb','#b4a2ff','#dbec82',
  '#ff8861','#8de2f3','#fac3ee','#8ded89','#e7dfba','#f59393','#d6d8ff']
const routeName=(i:number)=>i?'Rescan '+i:'First scan'
const length=(n:number)=>n.toFixed(2)+' m'
function path(line:Vec3[],plan:Plan) {
  return line.map((p,i)=>{
    const [x,y]=plan.project(p)
    const before=line[i-1]
    return (before && Math.hypot(p[0]-before[0],p[2]-before[2])<=.65?'L':'M')+x.toFixed(3)+' '+y.toFixed(3)
  }).join('')
}

function save(svg:SVGSVGElement,name:string,heading:string,legend:string[],routes:number[]) {
  const copy=svg.cloneNode(true) as SVGSVGElement
  const start=100+Math.ceil(categories.length/3)*19+Math.ceil(routes.length/3)*19
  const height=Math.max(500,legend.length*21+start+16)
  copy.setAttribute('viewBox','0 0 826 '+height)
  copy.setAttribute('width','1652')
  copy.setAttribute('height',String(height*2))
  const element=(key:string,props:Record<string,string|number>,label='')=>{
    const child=document.createElementNS('http://www.w3.org/2000/svg',key)
    for(const [attr,value] of Object.entries(props)) child.setAttribute(attr,String(value))
    child.textContent=label
    copy.append(child)
    return child
  }
  const bg=element('rect',{width:826,height,fill:'#10191f'})
  copy.prepend(bg)
  element('rect',{x:564,y:12,width:250,height:height-24,rx:9,fill:'#1a252c'})
  const label=(x:number,y:number,value:string,fill='#dde9ee',size=12)=>
    element('text',{x,y,fill,'font-size':size,'text-anchor':'start'},value)
  label(580,38,name.slice(0,14),'#e7f8f6',15)
  label(580,60,heading+' · The candidate structure needs to be checked on-site','#83dac6')
  categories.forEach((key,i)=>{
    const x=580+(i%3)*74, y=80+Math.floor(i/3)*19
    element('rect',{x,y:y-8,width:9,height:9,fill:fills[i],rx:2})
    label(x+14,y,key,'#bdcbd5',11)
  })
  routes.forEach((index,i)=>{
    const x=580+(i%3)*74,y=80+Math.ceil(categories.length/3)*19+Math.floor(i/3)*19
    element('rect',{x,y:y-5,width:10,height:3,fill:routeColors[index],rx:1})
    label(x+14,y,routeName(index),'#bdcbd5',11)
  })
  legend.forEach((key,i)=>label(580,start+21*i,(i+1)+'   '+key))
  const content=new XMLSerializer().serializeToString(copy)
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([content],{type:'image/svg+xml;charset=utf-8'}))
  link.download=name.replace(/[/\\]/g,'-')+' · Floor plan.svg'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),60000)
}

function Elevation({line}:{line:Segment}) {
  const run=160/line.profile.length
  const cells:string[]=[]
  line.profile.forEach((mask,i)=>{
    for (let h=0;h<32;h++) if ((mask>>>h)&1) cells.push('M'+i*run+' '+(62-h*2)+'h'+run+'v2H'+i*run+'Z')
  })
  return <svg className="plan-profile" viewBox="0 0 190 68" role="img" aria-label="Stand-up observation. Bright colours represent scanned surfaces">
    <rect width="160" height="64" rx="3" fill="#10191f"/>
    <path d={cells.join('')} fill={lineColors[line.kind]}/>
    {[1,2,3].map(m=><g key={m} transform={'translate(0 '+(64-m*20)+')'}>
      <path d="M0 0H160" stroke="#738896" strokeDasharray="3 3"/>
      <text x="165" y="4" fontSize="10" fill="#bccad1">{m} m</text>
    </g>)}
    <path d="M0 64H160" stroke="#7ed6be"/>
  </svg>
}

export function SpanOverlay({span,shot,back,next}:{span:SpanReview;shot:Viewpoint;back:()=>void;next:(frame:number)=>void}) {
  const {start,end,estimate}=span.line
  const a=inFrame(shot,start),b=inFrame(shot,end),i=span.frames.indexOf(shot.frame)
  if (!a || !b || i<0) return null
  const width=length(Math.hypot(start[0]-end[0],start[2]-end[2]))
  return <>
    <svg className="span-overlay" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
      <path d={'M'+a.x*1000+' '+a.y*1000+'L'+b.x*1000+' '+b.y*1000} stroke="#ffcf82" strokeDasharray="6 4" vectorEffect="non-scaling-stroke"/>
      {[a,b].map(({x,y},k)=><path key={k} d={'M'+x*1000+' '+(y*1000-18)+'v36'} stroke="#ffcf82" vectorEffect="non-scaling-stroke"/>)}
    </svg>
    <div className="span-controls">
      <button onClick={back}>Back to floor plan</button>
      <b>{lineNames[estimate]}about {width}</b>
      {span.frames.length>1 && <button onClick={()=>next(span.frames[(i+1)%span.frames.length])}>Change angle {i+1}/{span.frames.length}</button>}
    </div>
  </>
}

export function PlanPanel(props:Props) {
  const {grid,room,calibrated,review,focus,replay,measure,trial,initialIndex}=props
  const {paths,plan}=useRoomPlan(props)
  const svg=useRef<SVGSVGElement>(null)
  const list=useRef<HTMLDivElement>(null)
  const [layer,set]=useState<Layer>('walls')
  const [selection,select]=useState<number|undefined>(initialIndex)
  const [trail,toggle]=useState(false)
  const [hidden,hide]=useState<number[]>([])
  const visible=trail?paths.map((_,i)=>i).filter(i=>!hidden.includes(i)):[]
  const {width,depth,project,step,walls,openings,angle}=plan
  const moved=room.objects.some(o=>o.piece)
  const reviews=reviewTargets(moved?undefined:room.capture?.surface)
  const objects=room.objects
  const doors=openings.filter(o=>o.kind==='opening')
  const segments=[...doors,...openings.filter(o=>o.kind==='raised'),...walls.filter(o=>o.kind==='wall'),...walls.filter(o=>o.kind==='upright')]
  const active=selection??(layer==='walls' && segments.length?0:-1)
  const current=layer==='walls'?segments[active]:undefined
  const routes=doors.map(o=>passage(plan,o,grid))
  const route=layer==='walls'?routes[active]:undefined
  const verdict=(i:number)=>routes[i]?'It’s a simulation':'Simulation not connected'
  const scale=Math.min(466/width,404/depth)
  const x0=(560-width*scale)/2, y0=(500-depth*scale)/2+5
  const pos=([x,y]:XY):XY=>[x0+x*scale,y0+y*scale]
  const p3=(v:Vec3)=>pos(project(v))
  const item=(i:number)=>layer==='walls'?(segments[i].joined?'Unlock your mouth':lineNames[segments[i].kind]):
    layer==='gaps'?gapLabels[reviews[i].aim]:objects[i].name
  const scope=calibrated?'Calibrated':room.capture?.input==='video'?'Estimated scale':'Model scale'
  function exportMap() {
    if (!svg.current) return
    save(svg.current,room.name,layer==='walls'?'Wall lines and openings':layer==='gaps'?'The camera position':'Scope of the object',
      Array.from({length:count},(_,i)=>{
        const value=layer==='walls'?length(segments[i].length):layer==='gaps'?
          'No. '+reviews[i].frame+' frames  Coverage '+pct(reviews[i].coverage):
          objects[i].size[0].toFixed(2)+' × '+length(objects[i].size[2])
        const status=layer==='walls' && i<doors.length?'   '+verdict(i):''
        return item(i).slice(0,8)+'   '+value+status
      }),visible)
  }
  const layers=[['walls','Structure',segments.length],['furniture','Objects',objects.length],['gaps','Rescan',reviews.length]] as const
  const items=layer==='walls'?segments:layer==='gaps'?reviews:objects
  const locations:XY[]=[]
  const unit=scale<36?Math.ceil(50/scale):scale>145?.5:1
  function pin(center:XY,index:number,color:string,label:string) {
    const [x,y]=center
    let u=x,v=y
    // Move only the callout. The small dot stays on the observed feature.
    for(let attempt=0;attempt<90;attempt++){
      const r=7*Math.sqrt(attempt)
      u=Math.max(22,Math.min(539,x+r*Math.cos(attempt*2.4)))
      v=Math.max(41,Math.min(465,y+r*Math.sin(attempt*2.4)))
      if(locations.every(p=>Math.hypot(p[0]-u,p[1]-v)>24)) break
    }
    locations.push([u,v])
    const highlighted=index===active
    return <g key={index} onClick={()=>{
      select(index)
      list.current?.children[index]?.scrollIntoView({block:'nearest'})
    }} style={{cursor:'pointer'}}>
      <title>{label}</title>
      <line x1={x} x2={u} y1={y} y2={v} stroke={color} strokeWidth={1.3}/>
      <circle cx={x} cy={y} r={2.5} fill={color}/>
      <circle cx={u} cy={v} r={highlighted?13:10.3} fill={highlighted?color:'#101b22'} stroke={color} strokeWidth={1.5}/>
      <text x={u} y={v+4} fill={highlighted?'#111d24':color} fontSize="11" fontWeight="600">{index+1}</text>
    </g>
  }
  const segment=(line:Segment,i:number)=>{
    const [x,y]=pos(line.start),[u,v]=pos(line.end)
    const hot=layer==='walls' && active===i
    return <line key={i} x1={x} y1={y} x2={u} y2={v} stroke={hot?'#71ffe1':lineColors[line.kind]}
      strokeDasharray={line.kind==='wall'?undefined:line.kind==='upright'?'2 5':'5 4'}
      strokeWidth={hot?6:line.kind==='wall'?4:3} strokeLinecap="round" />
  }
  const count=items.length
  const show=(i:number)=>{
    if(layer==='gaps') review(i)
    else if(layer==='furniture') focus(objects[i].id)
    else select(active===i?-1:i)
  }
  return <section className="plan-panel">
    <div className="plan-switch">
      <div>{layers.map(([value,label,count])=><button aria-pressed={layer===value} key={value} onClick={()=>{set(value);select(undefined)}}>
        {label} <small>{count}</small>
      </button>)}</div>
      <button className="secondary" onClick={exportMap}><Download/>Export SVG</button>
    </div>
    <div className="plan-layout">
      <div className="plan-view">
        <svg ref={svg} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 500" width="1120" height="1000"
          aria-label="Flat map by main grid" textAnchor="middle" fontFamily="system-ui,sans-serif" fontSize="13">
          <title>{room.name} · Floor plan · {scope} · Mark only the main grid observation range</title>
          <defs>
            <pattern id="plan-grid" x={x0} y={y0} width={unit*scale} height={unit*scale} patternUnits="userSpaceOnUse">
              <path d={'M0 '+unit*scale+'V0H'+unit*scale} fill="none" stroke="#bbcee5" strokeOpacity=".19" strokeWidth="1.2"/>
            </pattern>
          </defs>
          <rect width="560" height="500" fill="#10191f"/>
          <g transform={'translate('+x0+' '+y0+') scale('+scale*step+')'}>
            {plan.areas.map((d,i)=><path fill={ink[i]} key={i} d={d}/>)}
          </g>
          <rect x={x0} y={y0} width={scale*width} height={scale*depth} fill="url(#plan-grid)" stroke="#6d89974d" strokeDasharray="4 4"/>
          <g stroke="#8da5b5" fill="none" strokeWidth=".85">
            <path d={'M'+x0+' '+(y0-11)+'v8m0 -4h'+scale*width+'m0 -4v8'}/>
            <path d={'M'+(x0-12)+' '+y0+'h8m-4 0v'+scale*depth+'m-4 0h8'}/>
          </g>
          <g fill="#d1dce3">
            <text x="280" y={y0-16}>{length(width)}</text>
            <text transform={'translate('+(x0-17)+' 255) rotate(-90)'}>{length(depth)}</text>
          </g>
          {segments.map(segment).reverse()}
          {route && <path d={route.map(([x,z],i)=>(i?'L':'M')+p3([x,0,z]).join(' ')).join('')}
            stroke="#71ffe1" strokeWidth="3" strokeLinecap="round"><title>Simulate straight through position</title></path>}
          {trail && <g transform={'translate('+x0+' '+y0+') scale('+scale+')'} fill="none">
            {visible.map(i=>
              <path key={i} d={path(paths[i],plan)} stroke={routeColors[i]} strokeWidth={1.7/scale} strokeLinejoin="round">
                <title>{routeName(i)}</title></path>)}
          </g>}
          {layer==='furniture' && objects.map((o,i)=>{
            const [x,y]=p3(o.center),w=o.size[0]*scale,h=o.size[2]*scale
            return <rect key={o.id} x={x-w/2} y={y-h/2} width={w} height={h}
              transform={'rotate('+(-(angle+o.yaw)*180/Math.PI)+' '+x+' '+y+')'}
              fill={colors.furniture} fillOpacity={i===active?.52:.15} stroke={colors.furniture}
              strokeDasharray={o.inferred?'4 3':undefined} strokeWidth={i===active?2:1}/>
          })}
          {layer==='gaps' && reviews.map((r,i)=>{
            const [x,y]=p3(r.position)
            const heading=Math.atan2(r.forward[2],r.forward[0])-angle
            return <path transform={'translate('+x+' '+y+') rotate('+(heading*180/Math.PI)+')'} key={i}
              d="M0 0 L46 -22 Q56 0 46 22 Z" fill={colors.gaps} fillOpacity={active===i?.48:.22} stroke={colors.gaps}/>
          })}
          {count<=40 && Array.from({length:count},(_,i)=>{
            const a=segments[i]
            const p:XY=layer==='walls'?pos([(a.start[0]+a.end[0])/2,(a.start[1]+a.end[1])/2]):
              p3(layer==='gaps'?reviews[i].position:objects[i].center)
            const color=layer==='walls'?lineColors[a.kind]:colors[layer]
            return pin(p,i,color,item(i))
          })}
          {count>40 && active>=0 && pin(layer==='walls'?pos(segments[active].start):p3(objects[active].center),active,colors[layer],item(active))}
          <g fill="#adc2ce" fontSize="11.5">
            <text x="16" y="484" textAnchor="start">{scope} · Grid {unit} m</text>
            <text x="544" y="484" textAnchor="end">Observe boundaries · Dimensions for information only</text>
          </g>
        </svg>
      </div>
      <div className="plan-section">
        <div className="plan-stats"><div><b>{plan.floor.toFixed(2)} m²</b>Visible ground</div><div><b>{doors.length} locations</b>I’m gonna give you a shot</div></div>
        {current ? <div className="plan-detail">
          <div className="plan-name"><strong>{active+1} · {item(active)}</strong>about {length(current.length)}</div>
          {!current.joined && <Elevation line={current}/>}
          <div className="plan-evidence">
            {current.kind==='opening'?<>
              <div className="plan-name"><b className={route?'':'unlinked'}>{verdict(active)}</b>
                <button onClick={()=>trial(spanEstimate(plan,current))}>Test-off barrier<ArrowUpRight/></button></div>
              {current.joined?'Align the selected door frames on both sides and require on-site review':current.frames.length>0?(moved?'Original Scan ':'')+current.frames.length+' I’ve got a visual on the back of the opening':'Geometric candidate'}
              {!!current.crossings.length && <div>{current.crossings.map(routeName).join(', ')}Track through</div>}
            </>:current.kind==='raised'?'Windowhole to core · There’s a table below':current.kind==='upright'?'It could be a high cabinet or a broken wall':'Light is on the observed side, please review the wall'}
          </div>
          <div className="plan-actions">
            {!moved && !!current.frames.length && <button onClick={()=>replay(current.frames[0],{line:spanEstimate(plan,current),frames:current.frames,index:active})}>
              <Camera/>Look back {current.frames[0]} frames</button>}
            <button onClick={()=>measure(spanEstimate(plan,current))}><Ruler/>Add Measurement</button>
          </div>
        </div> : <div className="plan-caption">{layer==='walls'?'Select Numbering to View Stereograms and Dimensions.':
          layer==='gaps'?'Sectors indicate a view towards the right of the frame coverage. Click below entry to look back.':'The dotted line is the recognition of the candidate. The right-marked model width. Select name to view 3D position.'}</div>
        }
        <div className="plan-list scroll" key={layer} ref={list}>
          {Array.from({length:count},(_,i)=><button key={i} aria-pressed={active===i}
            onFocus={()=>{if(layer!=='walls')select(i)}} onClick={()=>show(i)}>
            <span>{i+1}</span><div>{item(i)}{layer==='gaps' && <small className="plan-frame">No. {reviews[i].frame} frames</small>}</div>
            <small>{layer==='walls'?length(segments[i].length):layer==='gaps'?pct(reviews[i].coverage):length(objects[i].size[0])}</small>
            {layer!=='walls' && <ArrowUpRight/>}
          </button>)}
          {!count && <p>There is no record of the current layer to mark.</p>}
        </div>
        {!!room.trajectory?.length && <button className="plan-route" aria-pressed={trail}
          onClick={()=>{hide([]);toggle(v=>!v)}}><Route/>{trail?'Hide':'Show'}Shoot Tracks</button>}
      </div>
    </div>
    {trail && paths.length>1 && <div className="plan-trails" role="group" aria-label="Select to shoot tracks">
      {paths.map((_,i)=><button key={i} aria-pressed={!hidden.includes(i)}
        onClick={()=>hide(hidden.includes(i)?hidden.filter(k=>k!==i):[...hidden,i])}>
        <i style={{background:routeColors[i]}}/>{routeName(i)}
      </button>)}
    </div>}
    <div className="plan-key">{categories.map((label,i)=>
      <span key={i}><i style={{background:fills[i]}}/>{label}</span>)}</div>
    <p>{moved?'Structured line from original scan, general calculation based on current settings. You can go back to the original scene and see where the collector was.':'Main grid observations only, not included in the estimated supplement.'}The opening is estimated by the distance between the walls and requires a back-up of the scene.Simulation check diameter only 36 cm The robots are on both sides of the opening 32 cm Can we go straight inside?.</p>
  </section>
}
