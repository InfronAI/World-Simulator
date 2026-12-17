import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Route } from 'lucide-react'
import { BUFFER, CELL, OBSTACLE, OPEN, cellAt, center, nearestOpen, plan, type Grid, type Ground } from '../navigation'
import lesson from './data/lesson.json'

const colors = ['#171e28', '#96654a', '#4d5c68', '#267e70']
const labels = ['Unknown', 'Obstacle', 'Buffer', 'Accessible']
const table: Ground = [lesson.exampleObject.center[0], lesson.exampleObject.center[2]]

export function GridLab({ grid }: { grid: Grid }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [goal, setGoal] = useState<Ground>()
  const { columns, rows, cells } = grid
  const start = useMemo(() => nearestOpen(grid, [0, .25]), [grid])
  const path = start && plan(grid, start, goal)
  const destination = goal ?? path?.at(-1)
  const kind = destination && cells[cellAt(grid, destination)]
  const distance = path?.reduce((sum, [x, y], i) =>
    i ? sum + Math.hypot(path[i - 1][0] - x, path[i - 1][1] - y) : 0, 0)
  useEffect(() => {
    const ctx = canvas.current!.getContext('2d')!
    cells.forEach((c, i) => {
      ctx.fillStyle = colors[c]
      ctx.fillRect(i % columns, Math.floor(i / columns), 1, 1)
    })
  }, [cells, columns, rows])
  const px = ([x]: Ground) => x / CELL + columns / 2
  const py = ([, z]: Ground) => z / CELL + rows / 2
  function choose(e: MouseEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    const col = Math.floor((e.clientX - r.left) * columns / r.width)
    const row = Math.floor((e.clientY - r.top) * rows / r.height)
    if (col >= 0 && col < columns && row >= 0 && row < rows) setGoal(center(grid, row * columns + col))
  }
  const message = kind === OBSTACLE ? 'Target falls on furniture or other obstacles.'
    : kind === BUFFER ? 'The vehicle is too close to the barrier or unknown area.'
    : kind === OPEN ? 'This ground is not connected to the starting point.' : 'Unknown floor.'
  return <div className="g-lab g-route">
    <div className="g-map" style={{ aspectRatio: columns / rows }}>
      <canvas ref={canvas} width={columns} height={rows} onClick={choose} aria-label="Sunroom floor grid. Click to choose a destination."/>
      <svg viewBox={`0 0 ${columns} ${rows}`} aria-hidden>
        {path && <polyline points={path.map(p => px(p) + ',' + py(p)).join(' ')} stroke="#90ffe0" strokeWidth="1.1" fill="none"/>}
        {start && <circle cx={px(start)} cy={py(start)} r="2.3" fill="#fff" stroke="#102f28" strokeWidth=".75"/>}
        {destination && <circle cx={px(destination)} cy={py(destination)} r="2.5" fill={path ? '#81f8c9' : '#ff8768'} stroke="#fff" strokeWidth=".75"/>}
      </svg>
    </div>
    <div>
      <strong><Route/>Try to chart a course</strong>
      <p>The white dot marks the start. Click a destination or choose a preset.</p>
      <div className="g-key">{[OPEN, BUFFER, OBSTACLE, 0].map(i => <span key={i}><span style={{ background: colors[i] }}/>{labels[i]}</span>)}</div>
      <div className="g-switch" role="group" aria-label="Preset Endpoint">
        <button aria-pressed={!goal} onClick={() => setGoal(undefined)}>Distant point</button>
        <button aria-pressed={goal === table} onClick={() => setGoal(table)}>Coffee table center</button>
      </div>
      <div role="status" className={path ? 'g-valid' : 'g-invalid'}>
        <b>{path ? 'Reachable · ' + distance!.toFixed(2) + ' m' : 'Unreachable'}</b>
        {path ? 'Route segments: ' + (path.length - 1) + '' : message}
      </div>
    </div>
  </div>
}
