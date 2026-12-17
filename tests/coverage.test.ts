import {expect,it} from 'vitest'
import { inspectFloor } from '../src/coverage'
import { BUFFER, CELL, OBSTACLE, OPEN, UNKNOWN, cellAt, clear, plan, type Grid } from '../src/navigation'

function splitGrid(gap: number): Grid {
  const g = { columns:40,rows:24,cells:new Uint8Array(40*24).fill(OPEN) }
  for (let i=0;i<24;i++) {
    for (let j=11;j<=18;j++) g.cells[i*40+j] = j===14 || j===15 ? gap : BUFFER
  }
  return g
}
it('highlights unobserved gaps without opening a path through them', () => {
  const grid=splitGrid(UNKNOWN)
  const before=grid.cells.slice()
  const report=inspectFloor(grid)
  expect(report.area).toBeCloseTo(32*24*CELL**2)
  expect(report.regions).toHaveLength(2)
  expect(report.regions[0].area).toBeGreaterThan(report.regions[1].area)
  expect(report.gaps).toHaveLength(1)
  expect(grid.cells[cellAt(grid,report.gaps[0])]).toBe(UNKNOWN)
  expect(grid.cells).toEqual(before)
  const [first,second]=report.regions
  expect(clear(grid,first.start)).toBe(true)
  expect(clear(grid,second.start)).toBe(true)
  expect(plan(grid,first.start,second.start)).toBeNull()
})
it('keeps known walls and narrow observed spaces out of the proposed rescan positions', () => {
  expect(inspectFloor(splitGrid(OBSTACLE)).gaps).toEqual([])
  expect(inspectFloor(splitGrid(BUFFER)).gaps).toEqual([])
  const grid=splitGrid(UNKNOWN)
  grid.cells.fill(UNKNOWN)
  expect(inspectFloor(grid)).toMatchObject({area:0,regions:[],gaps:[]})
})
