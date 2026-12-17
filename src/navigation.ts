import type { Landmark, Vec3 } from './scene'
import { wallTest, zoneIndex, type Layout } from './layout.ts'

export type Ground = [number, number]
export const CELL = .05
export const RADIUS = .18
export const HEIGHT = .32
export const UNKNOWN = 0, OBSTACLE = 1, BUFFER = 2, OPEN = 3

export interface Grid {
  layout?:Layout
  columns: number
  rows: number
  cells: Uint8Array
  // Occupied 10 cm slices for checking sightlines to elevated targets.
  heights?: Uint32Array
}

export function cellAt(grid: Grid, [x, z]: Ground) {
  const col = Math.floor(x / CELL + grid.columns / 2)
  const row = Math.floor(z / CELL + grid.rows / 2)
  return col < 0 || row < 0 || col >= grid.columns || row >= grid.rows ? -1 : row * grid.columns + col
}

export function center(grid: Grid, id: number): Ground {
  return [(id % grid.columns + .5 - grid.columns / 2) * CELL,
    (Math.floor(id / grid.columns) + .5 - grid.rows / 2) * CELL]
}

export function clear(grid: Grid, point: Ground) {
  return grid.cells[cellAt(grid, point)] === OPEN
}

function overlaps([x, z]: Ground, obj: Landmark) {
  if (obj.inferred) return false
  const dx = x - obj.center[0], dz = z - obj.center[2]
  const c = Math.cos(obj.yaw), s = Math.sin(obj.yaw)
  return obj.center[1] - obj.size[1] / 2 < HEIGHT &&
    Math.abs(dx * c - dz * s) <= obj.size[0] / 2 &&
    Math.abs(dx * s + dz * c) <= obj.size[2] / 2
}

// Dense RGB-D vertices form a height slice. Unknown space stays closed except
// for isolated one-cell sampling holes. Inflate obstacles by the robot footprint.
export function buildGrid(size: Vec3, vertices: Float32Array, objects: Landmark[],layout?:Layout): Grid {
  const columns = Math.ceil(size[0] / CELL), rows = Math.ceil(size[2] / CELL)
  const cells = new Uint8Array(columns * rows)
  const heights = new Uint32Array(cells.length)
  const grid = { columns, rows, cells, heights, layout }
  const wall=layout && wallTest(layout,CELL)
  const floor = new Uint16Array(cells.length), hits = new Uint16Array(cells.length)
  for (let i = 0; i < vertices.length; i += 3) {
    const id = cellAt(grid, [vertices[i], vertices[i+2]])
    const height = vertices[i+1]
    if (id >= 0 && height > .12 && height < 3.2) heights[id] |= 1 << Math.floor(height * 10)
    if (id < 0 || height < -.15 || height > HEIGHT + .04) continue
    if (height < .115) floor[id]++
    else hits[id]++
  }
  for (let i = 0; i < cells.length; i++) {
    const point = center(grid, i)
    if (hits[i] >= 2 || objects.some(o => overlaps(point, o)) || wall?.(point[0],point[1])) cells[i] = OBSTACLE
    else if (floor[i] || (i % columns > 0 && i % columns < columns-1 &&
      floor[i-1] && floor[i+1] && floor[i-columns] && floor[i+columns])) cells[i] = OPEN
  }
  const padding = Math.ceil(RADIUS / CELL + .5)
  for (let id = 0; id < cells.length; id++) {
    if (cells[id] !== OPEN) continue
    const x = id % columns, z = Math.floor(id / columns)
    for (let dz = -padding; dz <= padding && cells[id] === OPEN; dz++) {
      for (let dx = -padding; dx <= padding; dx++) {
        if ((dx*dx + dz*dz) * CELL*CELL > (RADIUS + CELL * .7) ** 2) continue
        const i = x + dx, j = z + dz
        if (i < 0 || j < 0 || i >= columns || j >= rows || cells[j*columns+i] < BUFFER) {
          cells[id] = BUFFER
          break
        }
      }
    }
  }
  return grid
}

export function nearestOpen(grid: Grid, target: Ground): Ground | null {
  const zone=grid.layout && zoneIndex(grid.layout,target)
  let best = Infinity, match: Ground | null = null
  grid.cells.forEach((state, id) => {
    if (state !== OPEN) return
    const point = center(grid, id)
    if(grid.layout && zoneIndex(grid.layout,point)!==zone) return
    const d = Math.hypot(point[0] - target[0], point[1] - target[1])
    if (d < best) { best = d; match = point }
  })
  return match
}

function flood(grid: Grid, start: number, parents: Int32Array, end?: number, steps?: Int32Array) {
  const queue = [start]
  parents[start] = start
  const width = grid.columns
  for (let n = 0; n < queue.length; n++) {
    const i = queue[n]
    if (i === end) break
    for (const delta of [1, -1, width, -width]) {
      if ((delta === 1 && i % width === width - 1) || (delta === -1 && i % width === 0)) continue
      const j = i + delta
      if (parents[j] !== -1 || grid.cells[j] !== OPEN) continue
      parents[j] = i
      if (steps) steps[j] = steps[i] + 1
      queue.push(j)
    }
  }
  return queue
}

export function reachableCells(grid:Grid,origin:Ground|null) {
  const mask=new Uint8Array(grid.cells.length)
  if (origin && clear(grid,origin)) {
    const parents=new Int32Array(mask.length).fill(-1)
    for (const i of flood(grid,cellAt(grid,origin),parents)) mask[i]=1
  }
  return mask
}

// A noisy video often has several disconnected patches. Avoid spawning on
// a solitary speck just because it happens to be closest to the first camera.
export function spawnPoint(grid: Grid, preferred: Ground): Ground | null {
  if(grid.layout) return clear(grid,preferred)?preferred:nearestOpen(grid,preferred)
  const seen = new Int32Array(grid.cells.length).fill(-1)
  let chosen: Ground | null = null
  let best = 0, closest = Infinity, chosenId = -1
  grid.cells.forEach((state, i) => {
    if (state !== OPEN || seen[i] !== -1) return
    const area = flood(grid, i, seen)
    if (area.length < best) return
    if (area.length > best) closest = Infinity
    best = area.length
    for (const id of area) {
      const p = center(grid, id)
      const d = Math.hypot(p[0] - preferred[0], p[1] - preferred[1])
      if (d < closest || (d === closest && id < chosenId)) { chosen = p; closest = d; chosenId = id }
    }
  })
  return chosen
}

function distanceFromBox([x,z]: Ground, obj: Landmark) {
  const dx = x - obj.center[0], dz = z - obj.center[2]
  const c = Math.cos(obj.yaw), s = Math.sin(obj.yaw)
  return Math.hypot(Math.max(0, Math.abs(dx*c - dz*s) - obj.size[0]/2),
    Math.max(0, Math.abs(dx*s + dz*c) - obj.size[2]/2))
}

export function facesObject(grid: Grid, p: Ground, obj: Landmark) {
  const dx = obj.center[0] - p[0], dz = obj.center[2] - p[1]
  const count = Math.ceil(Math.hypot(dx,dz) / (CELL*.5))
  for (let i = 1; i < count; i++) {
    const q: Ground = [p[0] + dx*i/count, p[1] + dz*i/count]
    if (distanceFromBox(q, obj) < .09) return true
    const cell = cellAt(grid, q)
    if (cell < 0) return false
    if (obj.center[1] - obj.size[1]*.5 > HEIGHT && grid.heights) {
      const height = .86 + (obj.center[1] - .86) * i/count
      if (grid.heights[cell] & (1 << Math.floor(height * 10))) return false
    } else if (grid.cells[cell] === OBSTACLE || grid.cells[cell] === UNKNOWN) return false
  }
  return true
}

export interface Approach {
  point: Ground
  clearance: number
}

// Diagnostics and route planning use the same observation band.
export function observationBand(grid: Grid, obj: Landmark) {
  const zone=grid.layout && zoneIndex(grid.layout,[obj.center[0],obj.center[2]])
  const high = obj.center[1] - obj.size[1]*.5 > HEIGHT
  return (p: Ground) => {
    const gap = distanceFromBox(p, obj)
    if (gap < RADIUS + .02 || gap > (high ? 1.85 : 1.05)) return null
    if (grid.layout && zoneIndex(grid.layout,p)!==zone) return null
    return gap
  }
}

function approach(grid:Grid, reachable:number[], steps:Int32Array, obj:Landmark): Approach | null {
  let best = Infinity, match: Approach | null = null
  const band = observationBand(grid,obj)
  const high = obj.center[1] - obj.size[1]*.5 > HEIGHT
  for (const i of reachable) {
    const p = center(grid, i)
    const gap = band(p)
    if (gap===null) continue
    const range = Math.hypot(p[0] - obj.center[0], p[1] - obj.center[2])
    const score = Math.abs(gap - (high ? .86 : .44)) + .085 * CELL * steps[i] + .18 * range
    if (score < best && facesObject(grid, p, obj)) {
      match = { point: p, clearance: gap }
      best = score
    }
  }
  return match
}

export function approachObject(grid: Grid, start: Ground, obj: Landmark) {
  if (!clear(grid,start)) return null
  const steps = new Int32Array(grid.cells.length)
  return approach(grid,flood(grid,cellAt(grid,start),new Int32Array(steps.length).fill(-1),undefined,steps),steps,obj)
}

// Compare all candidates against one search tree rooted at the previous stop.
export function candidateLengths(grid:Grid, from:Ground, objects:Landmark[]) {
  if (!clear(grid,from)) return objects.map(()=>null)
  const steps = new Int32Array(grid.cells.length)
  const parents = new Int32Array(steps.length).fill(-1)
  const reachable = flood(grid,cellAt(grid,from),parents,undefined,steps)
  return objects.map(obj => {
    const p = approach(grid,reachable,steps,obj)?.point
    const route = p && trace(grid,from,cellAt(grid,p),parents,p)
    return route ? routeLength(route) : null
  })
}

// Traverse every cell the segment crosses. Uniform point samples can miss a
// sliver of a blocked cell, yielding a route that fails at some frame rates.
export function canTravel(grid: Grid, a: Ground, b: Ground) {
  const { cells, columns, rows } = grid
  const start = cellAt(grid, a), end = cellAt(grid, b)
  if (cells[start] !== OPEN || cells[end] !== OPEN) return false
  if (start === end) return true
  let x = start % columns, z = Math.floor(start / columns)
  const endX = end % columns, endZ = Math.floor(end / columns)
  const sx = Math.sign(endX - x), sz = Math.sign(endZ - z)
  const dx = (b[0] - a[0]) / CELL, dz = (b[1] - a[1]) / CELL
  const originX = a[0] / CELL + columns / 2, originZ = a[1] / CELL + rows / 2
  while (x !== endX || z !== endZ) {
    const tx = x === endX ? Infinity : (x + (sx > 0 ? 1 : 0) - originX) / dx
    const tz = z === endZ ? Infinity : (z + (sz > 0 ? 1 : 0) - originZ) / dz
    if (Math.abs(tx - tz) < 1e-10) {
      // At an exact corner require clearance on both sides of the diagonal.
      if (cells[z * columns + x + sx] !== OPEN || cells[(z + sz) * columns + x] !== OPEN) return false
      x += sx
      z += sz
    } else if (tx < tz) x += sx
    else z += sz
    if (cells[z * columns + x] !== OPEN) return false
  }
  return true
}

// Four-connected breadth-first search followed by line-of-sight simplification.
// With no destination, pick the furthest reachable cell for a demonstration.
export function plan(grid: Grid, from: Ground, to?: Ground): Ground[] | null {
  if (!clear(grid, from) || (to && !clear(grid, to))) return null
  const start = cellAt(grid, from)
  const destination = to ? cellAt(grid, to) : undefined
  const parents = new Int32Array(grid.cells.length).fill(-1)
  const queue = flood(grid, start, parents, destination)
  const end = destination ?? queue.at(-1)!
  return trace(grid,from,end,parents,to)
}

function trace(grid:Grid,from:Ground,end:number,parents:Int32Array,to?:Ground) {
  const start=cellAt(grid,from)
  if (parents[end] === -1) return null
  const raw = [to ?? center(grid, end)]
  for (let i = end; i !== start; i = parents[i]) raw.push(center(grid, i))
  raw.push(center(grid, start), from)
  raw.reverse()
  const smooth = [from]
  for (let i = 0; i < raw.length - 1;) {
    let j = raw.length - 1
    while (j > i && !canTravel(grid, raw[i], raw[j])) j--
    if (i === j) return null
    smooth.push(raw[j])
    i = j
  }
  return smooth
}

export type Movement = 'forward' | 'back' | 'left' | 'right'
export type RobotState = 'idle' | 'moving' | 'driving' | 'arrived' | 'blocked' | 'unreachable' | 'paused'
export type Goal = { id: string; name: string; zone?:string; center: Vec3; clearance?: number; home?: boolean }
export type Leg = { goal: Goal; route: Ground[]; length: number }
export const routeLength = (points: Ground[]) => points.slice(1).reduce((sum,p,i) =>
  sum + Math.hypot(p[0] - points[i][0], p[1] - points[i][1]), 0)

type Progress = { index: number; stops: string[]; skipped: number[] }
export interface RobotStats {
  position: Ground
  yaw: number
  state: RobotState
  collisions: number
  traveled: number
  takeovers: number
  goal?: Goal
  remaining?: number
  mission?: Progress & { observing: boolean }
  recovery?: Progress
}

export class Robot {
  grid: Grid
  stats: RobotStats
  route: Ground[] = []
  keys = new Set<Movement>()
  private next = 1
  private legs: Leg[] = []
  private wait = 0
  private startYaw = 0

  constructor(grid: Grid, start: Ground) {
    this.grid = grid
    this.stats = { position: start, yaw: Math.PI, state: 'idle', collisions: 0, traveled: 0, takeovers: 0 }
  }

  navigate(to?: Ground) {
    this.stop()
    this.route = plan(this.grid, this.stats.position, to) ?? []
    this.stats.remaining = routeLength(this.route)
    this.next = 1
    this.stats.state = this.route.length ? 'moving' : 'unreachable'
  }

  follow(legs: Leg[], skipped: number[] = []) {
    if (!legs.length) return false
    this.stop()
    this.legs = legs
    this.startYaw = this.stats.yaw
    const stops = legs.map(({goal}) => goal.zone ? goal.zone + ' · ' + goal.name : goal.name)
    this.stats.mission = { index: 0, stops, observing: false, skipped }
    this.stats.remaining = legs.reduce((sum, leg) => sum + leg.length, 0)
    this.beginLeg(0)
    return true
  }

  private beginLeg(i: number) {
    const { route, goal } = this.legs[i]
    this.stats.mission = { ...this.stats.mission!, index: i, observing: false }
    this.stats.goal = goal
    this.route = route
    this.next = 1
    this.stats.state = 'moving'
  }

  goTo(obj: Landmark) {
    const approach = approachObject(this.grid, this.stats.position, obj)
    const route = approach && plan(this.grid, this.stats.position, approach.point)
    const goal = { id: obj.id, center: obj.center, name: obj.name, zone:obj.zone, clearance: approach?.clearance }
    if (route) return this.follow([{goal, route, length:routeLength(route)}])
    if (!this.route.length && !this.stats.recovery) {
      this.stop()
      this.stats.state = 'unreachable'
      this.stats.goal = goal
    }
    return false
  }

  stop() {
    this.keys.clear()
    this.route = []
    delete this.stats.goal
    delete this.stats.remaining
    delete this.stats.mission
    delete this.stats.recovery
    this.legs = []
    this.wait = 0
    this.stats.state = 'idle'
  }

  togglePause() {
    if (!this.route.length) return
    this.stats.state = this.stats.state === 'paused' ? 'moving' : 'paused'
  }

  // Freeze the chosen destinations and original home pose. A stop already
  // reached at the start of a dwell must not be visited twice on recovery.
  private interrupt(manual: boolean) {
    const s = this.stats
    if (s.mission && this.legs.length) {
      const {index, stops, observing, skipped} = s.mission
      s.recovery = { index:index + Number(observing), stops, skipped }
      if (manual) s.takeovers++
    }
    this.route = []
    this.wait = 0
    delete s.mission
    delete s.goal
    delete s.remaining
  }

  recover() {
    const pending = this.stats.recovery
    if (!pending || this.keys.size) return false
    const legs = this.legs.slice(0,pending.index)
    let from = this.stats.position, remaining = 0
    for (const leg of this.legs.slice(pending.index)) {
      const destination = leg.route.at(-1)!
      const route = plan(this.grid,from,destination)
      if (!route) return false
      const length = routeLength(route)
      legs.push({ goal:leg.goal, route, length })
      remaining += length
      from = destination
    }
    this.legs = legs
    this.stats.mission = { ...pending, observing:false }
    delete this.stats.recovery
    this.stats.remaining = remaining
    this.beginLeg(pending.index)
    return true
  }

  manual(key: Movement, pressed: boolean) {
    if (pressed) {
      if (this.route.length || this.stats.goal || this.stats.mission) this.interrupt(true)
      if (!this.keys.has(key)) this.stats.state = 'driving'
      this.keys.add(key)
    } else this.keys.delete(key)
    if (!this.keys.size && this.stats.state === 'driving') this.stats.state = 'idle'
  }

  tick(dt: number) {
    const s = this.stats
    if (this.route.length && s.state === 'paused') return
    if (s.mission?.observing) {
      this.wait -= dt
      if (this.wait <= 0) this.beginLeg(s.mission.index + 1)
      return
    }
    const [x, z] = s.position
    const target = this.route[this.next]
    let next: Ground
    if (target) {
      const dx = target[0] - x, dz = target[1] - z
      const d = Math.hypot(dx, dz)
      if (d > 1e-7) s.yaw = Math.atan2(dx, dz)
      if (d <= dt * .68) {
        next = target
        this.next++
      } else next = [x + dx * dt * .68 / d, z + dz * dt * .68 / d]
    } else if (this.keys.size) {
      const turn = (+this.keys.has('left')) - (+this.keys.has('right'))
      // A smaller frame interval must not restart the same blocked command
      // and count the same contact again. Turning or a new command releases it.
      if (s.state === 'blocked' && !turn) return
      s.yaw += turn * dt * 2.4
      const d = ((+this.keys.has('forward')) - (+this.keys.has('back'))) * dt * .8
      next = [x + Math.sin(s.yaw) * d, z + Math.cos(s.yaw) * d]
    } else return
    if (!canTravel(this.grid, s.position, next)) {
      if (s.state !== 'blocked') s.collisions++
      if (target) this.interrupt(false)
      s.state = 'blocked'
      return
    }
    s.position = next
    const step = Math.hypot(next[0] - x, next[1] - z)
    s.traveled += step
    if (s.remaining !== undefined) s.remaining = Math.max(0, s.remaining - step)
    s.state = target ? 'moving' : 'driving'
    if (target && this.next === this.route.length) {
      if (s.goal) s.yaw = s.goal.home ? this.startYaw : Math.atan2(s.goal.center[0] - next[0], s.goal.center[2] - next[1])
      if (s.mission && s.mission.index + 1 < this.legs.length) {
        s.mission = { ...s.mission, observing: true }
        this.wait = 1
        return
      }
      s.state = 'arrived'
      s.remaining = 0
      this.route = []
      this.legs = []
    }
  }
}
