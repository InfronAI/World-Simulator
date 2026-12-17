import { BUFFER, CELL, OBSTACLE, OPEN, UNKNOWN, center, facesObject, observationBand, type Grid, type Ground } from './navigation.ts'
import type { Landmark } from './scene'

export interface Region {
  id: number
  area: number
  start: Ground
}
export interface FloorReport {
  groups: Int32Array
  regions: Region[]
  area: number
  gaps: Ground[]
}

// Region numbers use the same descending area order as the floor selector.
export function inspectTarget(grid:Grid, report:FloorReport, item:Landmark, visible?:Uint8Array) {
  const band = observationBand(grid,item)
  const valid = new Set<number>()
  let unknown = 0, open = 0
  grid.cells.forEach((state,i) => {
    if (state!==OPEN && state!==UNKNOWN) return
    const p=center(grid,i)
    if (band(p)===null) return
    if (state===UNKNOWN) {unknown++;return}
    open++
    const region=report.groups[i]
    if ((visible || !valid.has(region)) && facesObject(grid,p,item)) {
      valid.add(region)
      if (visible) visible[i]=1
    }
  })
  return { regions:report.regions.flatMap((r,i)=>valid.has(r.id)?[i+1]:[]),
    openArea:+(open*CELL**2).toFixed(4),unknownArea:+(unknown*CELL**2).toFixed(4) }
}

function edges(grid: Grid, i: number) {
  const w = grid.columns
  return [i % w ? i-1 : -1, i%w < w-1 ? i+1 : -1, i-w, i+w]
}

// Find small unknown strips between distinct open regions. Never mark any of
// these cells navigable. A missing observation can also be an occlusion.
function findGaps(grid: Grid, groups: Int32Array, regions: Region[]) {
  const usable = regions.filter(r => r.area >= .08).slice(0,16)
  if (usable.length < 2) return []
  const relevant = new Set(usable.map(r => r.id))
  const from = new Int32Array(groups.length).fill(-1)
  const distance = new Uint8Array(groups.length)
  const owner = new Int32Array(groups.length).fill(-1)
  const frontier: number[] = []
  for (let i = 0; i < groups.length; i++) {
    if (!relevant.has(groups[i])) continue
    if (edges(grid,i).some(j => grid.cells[j] === BUFFER || grid.cells[j] === UNKNOWN)) {
      owner[i] = groups[i]
      frontier.push(i)
    }
  }
  const candidates = new Map<string,{ length:number; position:Ground }>()
  for (let k=0;k<frontier.length;k++) {
    const i = frontier[k]
    for (const j of edges(grid,i)) {
      if (j < 0 || j >= groups.length || grid.cells[j] === OBSTACLE) continue
      if (owner[j] < 0) {
        if (grid.cells[j] === OPEN || distance[i] >= 14) continue
        owner[j] = owner[i]
        from[j] = i
        distance[j] = distance[i]+1
        frontier.push(j)
      } else if (owner[j] !== owner[i]) {
        const key = [owner[i], owner[j]].sort((a,b) => a-b).join('-')
        const length = distance[i]+distance[j]+1
        if (length >= (candidates.get(key)?.length ?? Infinity)) continue
        const path: number[] = []
        for (let n=i;n>=0;n=from[n]) if (grid.cells[n]===UNKNOWN) path.unshift(n)
        for (let n=j;n>=0;n=from[n]) if (grid.cells[n]===UNKNOWN) path.push(n)
        if (path.length) candidates.set(key,{length, position:center(grid,path[Math.floor(path.length/2)])})
      }
    }
  }
  const picks: Ground[] = []
  for (const { position:p } of [...candidates.values()].sort((a,b) => a.length-b.length)) {
    if (picks.every(q => Math.hypot(p[0]-q[0],p[1]-q[1])>.55)) picks.push(p)
    if (picks.length >= 3) break
  }
  return picks
}

export function inspectFloor(grid: Grid): FloorReport {
  const groups = new Int32Array(grid.cells.length).fill(-1)
  const regions: Region[] = []
  let area = 0
  grid.cells.forEach((state,i) => {
    if (state !== OPEN || groups[i] !== -1) return
    const id = regions.length
    const points = [i]
    groups[i] = id
    let x=0, z=0
    for (let k=0;k<points.length;k++) {
      const n=points[k]
      x += n%grid.columns
      z += Math.floor(n/grid.columns)
      for (const j of edges(grid,n)) {
        if (groups[j] !== -1 || grid.cells[j] !== OPEN) continue
        groups[j] = id
        points.push(j)
      }
    }
    x /= points.length
    z /= points.length
    let best = Infinity, selected = i
    for (const n of points) {
      const d = (n%grid.columns-x)**2 + (Math.floor(n/grid.columns)-z)**2
      if (d < best) { selected=n; best=d }
    }
    regions.push({id,area:points.length*CELL**2,start:center(grid,selected)})
    area += points.length * CELL**2
  })
  regions.sort((a,b) => b.area-a.area)
  return { groups, regions, area, gaps:findGaps(grid,groups,regions) }
}
