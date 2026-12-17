import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, MapPin, ScanLine } from 'lucide-react'
import { inspectFloor, inspectTarget, type FloorReport } from './coverage'
import { CELL, OPEN, cellAt, center, nearestOpen, type Grid, type Ground } from './navigation'
import type { Landmark } from './scene'

const area = (n: number) => (n < .01 && n > 0 ? '< 0.01' : n.toFixed(2)) + ' m²'
const coord = ([x,z]: Ground) => 'X ' + x.toFixed(2) + ' Z ' + z.toFixed(2) + ' m'
const palette = [[18,24,30],[153,78,69],[82,78,73],[65,134,177],[69,203,166]]

function draw(canvas: HTMLCanvasElement, grid: Grid, report: FloorReport, start: Ground | null,
  target?: Landmark, visible?:Uint8Array) {
  const { columns:w, rows:h, cells } = grid
  const source = document.createElement('canvas')
  source.width = w
  source.height = h
  const raw = source.getContext('2d')!
  const data = raw.createImageData(w,h)
  const selected = start ? report.groups[cellAt(grid,start)] : -1
  cells.forEach((state,i) => {
    const [r,g,b] = visible?.[i] ? [210,184,255] : palette[state === OPEN && report.groups[i] === selected ? 4 : state]
    data.data[4*i]=r
    data.data[4*i+1]=g
    data.data[4*i+2]=b
    data.data[4*i+3]=255
  })
  raw.putImageData(data,0,0)
  const scale = Math.min(12,1152/Math.max(w,h))
  canvas.width = Math.round(w*scale)
  canvas.height = Math.round(h*scale)
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(source,0,0,canvas.width,canvas.height)
  ctx.scale(canvas.width/w, canvas.height/h)
  const unit = Math.max(w,h)/320
  ctx.lineWidth = .7*unit
  ctx.strokeStyle = '#d4f4ff26'
  for (const [a,b] of [[w,h],[h,w]]) {
    for (let n=a/2%20;n<a;n+=20) {
      ctx.beginPath()
      ctx.moveTo(n,0)
      ctx.lineTo(n,b)
      ctx.stroke()
    }
    ctx.transform(0,1,1,0,0,0)
  }
  for (const [x,z] of report.gaps) {
    const u=w/2+x/CELL, v=h/2+z/CELL
    ctx.beginPath()
    ctx.arc(u,v,Math.max(9*unit,.17/CELL),0,2*Math.PI)
    ctx.fillStyle = '#ffc47038'
    ctx.fill()
    ctx.setLineDash([3*unit,2*unit])
    ctx.lineWidth = 1.8*unit
    ctx.strokeStyle = '#ffd18b'
    ctx.stroke()
    ctx.setLineDash([])
  }
  if (target) {
    const u=w/2+target.center[0]/CELL, v=h/2+target.center[2]/CELL
    ctx.beginPath()
    ctx.moveTo(u,v-8*unit)
    ctx.lineTo(u+7*unit,v)
    ctx.lineTo(u,v+8*unit)
    ctx.lineTo(u-7*unit,v)
    ctx.closePath()
    ctx.lineWidth=1.6*unit
    ctx.strokeStyle='#1d1119'
    ctx.fillStyle='#ff87ac'
    ctx.fill()
    ctx.stroke()
  }
  if (start) {
    const u=w/2+start[0]/CELL, v=h/2+start[1]/CELL
    ctx.beginPath()
    ctx.arc(u,v,6*unit,0,2*Math.PI)
    ctx.lineWidth=2.2*unit
    ctx.strokeStyle='#162425'
    ctx.fillStyle='#fff'
    ctx.fill()
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(u,v,2*unit,0,2*Math.PI)
    ctx.fillStyle='#162425'
    ctx.fill()
  }
}

export function FloorMap({grid, position, choose, capture, target}: {
  grid:Grid; position:Ground | null; choose:(p:Ground) => void; capture:()=>void; target?:Landmark
}) {
  const report = useMemo(() => inspectFloor(grid), [grid])
  const diagnosis = useMemo(() => {
    if (!target) return
    const visible = new Uint8Array(grid.cells.length)
    return { ...inspectTarget(grid,report,target,visible),visible }
  },[grid,report,target])
  const [start,setStart] = useState(position)
  const [hint,setHint] = useState('')
  const canvas=useRef<HTMLCanvasElement>(null)
  const selected = start ? report.groups[cellAt(grid,start)] : -1
  const region = report.regions.find(r => r.id === selected)
  useEffect(() => { if (canvas.current) draw(canvas.current,grid,report,start,target,diagnosis?.visible) },[grid,report,start,target,diagnosis])
  const points = report.regions.filter((r,i) => i<20 || r.id===selected || diagnosis?.regions.includes(i+1))
  const gaps = report.gaps
  return <div className="floor-report">
    <div className="floor-stats">
      <div><b>{area(report.area)}</b>Total accessible area</div>
      <div><b>{area(region?.area ?? 0)}</b>Start-up connectivity area</div>
      <div><b>{report.regions.length}</b>Independent regions</div>
    </div>
    <div className="floor-canvas">
      <canvas ref={canvas} aria-label="Overlooking the general map to select the starting point of simulation on the coloured ground" onClick={event => {
        const rect=event.currentTarget.getBoundingClientRect()
        const x=((event.clientX-rect.left)/rect.width-.5)*grid.columns*CELL
        const z=((event.clientY-rect.top)/rect.height-.5)*grid.rows*CELL
        const i=cellAt(grid,[x,z])
        const p=grid.cells[i] === OPEN ? center(grid,i) : nearestOpen(grid,[x,z])
        if (!p || Math.hypot(x-p[0],z-p[1])>.075) { setHint('Please select a point within the green or blue range.'); return }
        setStart(p)
        setHint('')
      }}/>
      <small>Every cell 1 m</small>
    </div>
    <div className="floor-key"><span>Current Section</span><span>Other regions</span><span>Obstacle</span><span>Buffer</span><span>Unknown</span>
      {target && <><span>Target</span><span>Visible position</span></>}
    </div>
    {target && diagnosis && <p className="floor-diagnosis" aria-live="polite">
      <strong>{target.name}</strong> {diagnosis.regions.length ?
        region && diagnosis.regions.includes(report.regions.indexOf(region)+1) ? 'From the selected starting point, you can reach the purple view position.' :
          'From region '+diagnosis.regions.slice(0,6).join(', ')+(diagnosis.regions.length>6?' Wait':'')+' Observation. Please review the route between the starting point and the beginning.' :
        diagnosis.openArea ? 'There’s a passable ground nearby. We’re in a jam. Please check the object frame and shield.' : 'There’s a lack of ground around here to accommodate cars. Please review the furniture feet and floors.'}
      {diagnosis.unknownArea>0 && ' There’s an observation '+area(diagnosis.unknownArea)+' Ground not confirmed.'}
    </p>}
    {region && start && <div className="row split">
      <label><MapPin/><select aria-label="Select Simulation Start Area" value={selected} onChange={e => {
        const p=points.find(r=>r.id===Number(e.target.value))
        if (p) { setStart(p.start); setHint('') }
      }}>{points.map(r=><option value={r.id} key={r.id}>Region {report.regions.indexOf(r)+1} · {area(r.area)}
        {diagnosis?.regions.includes(report.regions.indexOf(r)+1) && ' · Observable'}</option>)}</select></label>
      <small>{coord(start)}</small>
    </div>}
    {hint && <p role="alert">{hint}</p>}
    {(!target || gaps.length>0) && <p>{gaps.length ? 'The yellow circle marked the observation gap that separates the different regions. When retook, the nearby floor and the fixed furniture are in the mirror to confirm if there is a real shield.' :
      report.regions.length > 1 ? 'The ground is separated and there may be shielding, scan gaps or too narrow passages.Review of furniture feet, doors and floors.' :
      !start ? 'No continuous ground was detected to accommodate the car. It is recommended that the camera angle be reduced to the ground and model scale checked.' :
      'Ground connectivity.Unscanned areas and body Buffers remain inaccessible.'}</p>}
    {start && <p>Click Green or Blue to adjust the white starting point or select a range from the list. The replacement starting point will reset this simulation and mileage.</p>}
    <div className="row floor-actions">
      <button className="secondary" onClick={capture}><ScanLine/>To take a picture</button>
      <button className="primary" disabled={!start} onClick={() => start && choose(start)}>Set as Simulation Start<ArrowRight/></button>
    </div>
  </div>
}
