import { useId, useMemo, useRef, type PointerEvent } from 'react'
import { doorway, zoneIndex, type Door } from './layout'
import { CELL, center, OPEN, BUFFER, OBSTACLE, reachableCells, type Ground } from './navigation'
import type { Plan } from './structure'
import type { joinRooms } from './join'

export type Selection=Ground[]
export const asDoor=(points:Selection):Door|undefined=>points.length===2 &&
  Math.hypot(points[0][0]-points[1][0],points[0][1]-points[1][1])>.001?{a:points[0],b:points[1]}:undefined

export function DoorMap({plan,selection,change,second}:{plan:Plan;selection:Selection;change:(p:Selection)=>void;second:boolean}) {
  const id=useId()
  const svg=useRef<SVGSVGElement>(null)
  const drag=useRef<{id:number;end:number}|null>(null)
  const scale=Math.min(356/plan.width,238/plan.depth)
  const x0=190-plan.width*scale/2,y0=134-plan.depth*scale/2
  function pos([x,z]:Ground):Ground {
    const [u,v]=plan.project([x,0,z])
    return [x0+u*scale,y0+v*scale]
  }
  const door=asDoor(selection)
  const frame=door && doorway(door)
  const color=second?'#ffbe82':'#65f1d4'
  const span=frame && [frame.at(-200,0),frame.at(200,0),frame.at(200,second?-200:200),frame.at(-200,second?-200:200)]
  function pick(e:PointerEvent<SVGSVGElement>,start:boolean) {
    if(!e.isPrimary || (start?e.button!==0:drag.current?.id!==e.pointerId)) return
    const svgNode=svg.current,ctm=svgNode?.getScreenCTM()
    if(!ctm || !svgNode) return
    const p=new DOMPoint(e.clientX,e.clientY).matrixTransform(ctm.inverse())
    const inside=(width:number,x:number)=>Math.max(0,Math.min(width,x))
    const [x,,z]=plan.world([inside(plan.width,(p.x-x0)/scale),inside(plan.depth,(p.y-y0)/scale)],0)
    if(start) {
      const end=selection.findIndex(point=>{
        const [u,v]=pos(point)
        return Math.hypot(p.x-u,p.y-v)<15
      })
      if(end<0 && selection.length===2) return
      drag.current={id:e.pointerId,end:end>=0?end:selection.length}
      svgNode.setPointerCapture(e.pointerId)
    }
    const next=selection.slice()
    next[drag.current!.end]=[+x.toFixed(4),+z.toFixed(4)]
    change(next)
  }
  const end=()=>{drag.current=null}
  return <svg ref={svg} className="join-map" aria-label={(second?'Neighborhood':'Current Section')+'Checkpoint Diagram for the door frame'} viewBox="0 0 380 268"
    onPointerDown={e=>pick(e,true)} onPointerMove={e=>pick(e,false)}
    onPointerCancel={end} onPointerUp={end} onLostPointerCapture={end}>
    <defs><pattern id={id} width={scale*.5} height={scale*.5} x={x0} y={y0} patternUnits="userSpaceOnUse">
      <path d={'M0 '+scale*.5+'V0H'+scale*.5} fill="none" stroke="#b8e5ef21" strokeWidth=".8"/>
    </pattern></defs>
    <rect width="380" height="268" fill="#0e171d"/>
    <g transform={'translate('+x0+' '+y0+') scale('+scale*plan.step+')'}>
      {plan.areas.map((d,i)=><path key={i} d={d} fill={['#27504e','#506673','#8ea7b3'][i]}/>)}
    </g>
    <rect width="380" height="268" fill={'url(#'+id+')'}/>
    {plan.walls.filter(w=>w.kind==='wall').map((w,i)=>
      <line key={i} x1={x0+w.start[0]*scale} x2={x0+w.end[0]*scale} y1={y0+w.start[1]*scale} y2={y0+w.end[1]*scale}
        stroke="#d3e2e6" strokeWidth="2.6" strokeLinecap="round"/>)}
    {span && frame && <>
      <polygon points={span.map(p=>pos(p).join(',')).join(' ')} fill="#071016cf"/>
      <line x1={pos(span[0])[0]} y1={pos(span[0])[1]} x2={pos(span[1])[0]} y2={pos(span[1])[1]}
        stroke="#f0f8ff91" strokeWidth="1.2" strokeDasharray="4 5"/>
      <line x1={pos(selection[0])[0]} y1={pos(selection[0])[1]} x2={pos(selection[1])[0]} y2={pos(selection[1])[1]}
        stroke={color} strokeWidth="5" strokeLinecap="round"/>
      {(()=>{
        const [x,y]=pos(frame.at(0,(second?1:-1)*33/scale))
        return <g transform={'translate('+Math.max(32,Math.min(348,x))+' '+Math.max(14,Math.min(254,y))+')'}>
          <rect x="-24" y="-11" width="48" height="22" rx="6" fill="#0b141bf2"/>
          <text textAnchor="middle" y="4" fontWeight="600" fill={color} fontSize="11">Keep</text>
        </g>
      })()}
    </>}
    {selection.map((p,i)=>{
      const [x,y]=pos(p)
      return <g key={i} transform={'translate('+x+' '+y+')'} style={{cursor:'grab'}}>
        <circle r="11" fill={color} stroke="#0e1c24" strokeWidth="2"/>
        <text fill="#091e28" fontSize="11" y="4" fontWeight="700" textAnchor="middle">{i+1}</text>
      </g>
    })}
    <g transform="translate(14 249)" fill="#dceaf0" fontSize="10">
      <path d={'M0 0v4h'+scale+'v-4'} stroke="#aac2cc" fill="none" />
      <text y="-4">1 m</text>
    </g>
  </svg>
}

export type Joined=Awaited<ReturnType<typeof joinRooms>>

export function JoinedMap({joined}:{joined:Joined}) {
  const {scene:{layout},grid,report}=joined
  const {columns,rows}=grid
  const d=Math.max(columns,rows)/90
  const pt=([x,z]:Ground):Ground=>[x/CELL+columns/2,z/CELL+rows/2]
  const paths=useMemo(()=>{
    const [x,,z]=layout!.start
    const mask=reachableCells(grid,[x,z])
    const parts=['','','','','']
    for(let k=0;k<grid.cells.length;k++) {
      const state=grid.cells[k]
      const i=mask[k]?zoneIndex(layout!,center(grid,k))===layout!.zones.length-1?4:3:
        state===OBSTACLE?0:state===BUFFER?1:state===OPEN?2:-1
      if(i>=0) parts[i]+='M'+k%columns+' '+Math.floor(k/columns)+'h1v1h-1Z'
    }
    return parts
  },[grid,layout,columns])
  return <svg className="joined-map" viewBox={[-2,-2,columns+4,rows+4].join(' ')} aria-label="Cross-door routes and accessibility after integration">
    <g shapeRendering="crispEdges">
      {paths.map((path,i)=><path key={i} d={path} fill={['#405361','#24323d','#57687c','#27796f','#956241'][i]}/>)}
    </g>
    {layout!.joins.map((j,i)=>{
      const [x,y]=pt(j.a),[u,v]=pt(j.b)
      return <g key={i} stroke="#fff0c7" strokeWidth={d*.8}>
        <path d={'M'+x+' '+y+'L'+u+' '+v} strokeDasharray={d+' '+d}/>
        <circle cx={x} cy={y} r={d} fill="#10171d"/><circle cx={u} cy={v} r={d} fill="#10171d"/>
      </g>
    })}
    {report.route && <polyline points={report.route.map(q=>pt(q).join(',')).join(' ')}
      fill="none" stroke="#eafffc" strokeWidth={d} strokeLinecap="round" strokeLinejoin="round"/>}
    {([[layout!.start[0],layout!.start[2]],report.route?.at(-1)] as (Ground|undefined)[]).map((point,i)=>{
      if(!point) return null
      const [x,y]=pt(point)
      return <circle key={i} cx={x} cy={y} r={d*1.65} stroke="white" fill={i?'#f69148':'#28b28e'} strokeWidth={d*.7}/>
    })}
  </svg>
}
