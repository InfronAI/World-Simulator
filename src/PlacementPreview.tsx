import { useEffect, useMemo, useRef } from 'react'
import { CELL, OBSTACLE, UNKNOWN, type Ground } from './navigation'
import { useRoomPlan, type RoomSurvey } from './roomPlan'
import { placementCheck } from './placement'
import type { Landmark } from './scene'

type Compare=ReturnType<ReturnType<typeof placementCheck>>
const area=(value:number)=>value>0 && value<.005?'<0.01':value.toFixed(2)
const palette=['#0f191f','#344450','#243039','#34796f','#ff9d69','#75f6c3']

function draw(canvas:HTMLCanvasElement,change:Compare,old?:Landmark,draft?:Landmark) {
  const {grid:{columns,rows,cells},before,after,origin}=change
  const ctx=canvas.getContext('2d')
  if (!ctx) return
  const ratio=Math.min(6,1024/Math.max(rows,columns))
  canvas.width=Math.ceil(columns*ratio)
  canvas.height=Math.ceil(rows*ratio)
  ctx.scale(ratio,ratio)
  const unit=Math.max(columns,rows)/150
  const color=(i:number)=>before[i]?after[i]?3:4:after[i]?5:cells[i]===UNKNOWN?0:cells[i]===OBSTACLE?1:2
  for(let z=0;z<rows;z++){
    let x=0
    while(x<columns) {
      const start=x,n=color(z*columns+x++)
      while(x<columns && color(z*columns+x)===n) x++
      ctx.fillStyle=palette[n]
      ctx.fillRect(start,z,x-start,1)
    }
  }
  ctx.translate(columns/2,rows/2)
  function box(item:Landmark,dashed:boolean) {
    if (!ctx) return
    ctx.save()
    ctx.translate(item.center[0]/CELL,item.center[2]/CELL)
    ctx.rotate(-item.yaw)
    const w=item.size[0]/CELL,h=item.size[2]/CELL
    ctx.strokeStyle=dashed?'#abbac6':'#fff3cd'
    ctx.lineWidth=(dashed?1.1:1.8)*unit
    if (dashed) ctx.setLineDash([3*unit,2*unit])
    ctx.strokeRect(-w/2,-h/2,w,h)
    ctx.restore()
  }
  if (old) box(old,true)
  if (draft) box(draft,false)
  if (origin) {
    ctx.beginPath()
    ctx.arc(origin[0]/CELL,origin[1]/CELL,3*unit,0,2*Math.PI)
    ctx.lineWidth=unit
    ctx.fillStyle='#fff'
    ctx.fill()
    ctx.strokeStyle='#17232c'
    ctx.stroke()
  }
}

export function PlacementPreview({survey,item,remove,move,points,unchanged=false}:{
  survey:RoomSurvey;item:Landmark;remove:boolean;move:(point:Ground)=>void;points?:Float32Array;unchanged?:boolean
}) {
  const canvas=useRef<HTMLCanvasElement>(null)
  const {plan}=useRoomPlan(survey)
  const {room,geometry,grid}=survey
  const check=useMemo(()=>placementCheck(room,geometry.attributes.position.array as Float32Array,grid,plan),
    [room,geometry,grid,plan])
  const change=useMemo(()=>check(item,remove,points,unchanged),[check,item,remove,points,unchanged])
  const old=room.objects.find(o=>o.id===item.id)
  const movable=!remove && (item.kind==='obstacle' || !!points)
  useEffect(()=>{
    if (canvas.current) draw(canvas.current,change,old,remove?undefined:item)
  },[change,old,remove,item])
  const closed=change.doors.filter(o=>o.before && !o.after).length
  const opened=change.doors.filter(o=>!o.before && o.after).length
  return <div className="impact-preview">
    <canvas ref={canvas} aria-label="A general change map, white point is a simulation starting point, and a dot is the original range" data-movable={movable}
      onClick={e=>{
        if (!movable) return
        const rect=e.currentTarget.getBoundingClientRect()
        move([((e.clientX-rect.left)/rect.width-.5)*grid.columns*CELL,((e.clientY-rect.top)/rect.height-.5)*grid.rows*CELL])
      }}/>
    <div aria-live="polite">
      <strong>{unchanged?'Current':remove?'Remove After':'Save After'} · Area connected to starting point</strong>
      {change.origin?<><b>{area(change.oldArea)} → {area(change.newArea)} m²</b>
        {change.blocked?<em>The original starting point will be blocked</em>:
          <div><em>Reduction {area(change.lost)}</em> <span className="gain">Added {area(change.gained)}</span> m²</div>}
      </>:<em>The original grid does not have a starting point</em>}
      {!!closed && <em>{closed} You won’t be able to go straight</em>}
      {!!opened && <span className="gain">{opened} I’m back on my way</span>}
      {!closed && !opened && !!change.doors.length && <div>Open access status unchanged</div>}
      <p>White point as a starting point{movable?', Pointchart to change location':old?', Dotted Line is original range':''}.</p>
    </div>
  </div>
}
