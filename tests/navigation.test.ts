import { expect, it } from 'vitest'
import { BUFFER, buildGrid, canTravel, center, nearestOpen, OBSTACLE, OPEN, plan, Robot, type Grid } from '../src/navigation'

it('keeps unknown space closed and avoids crossing barriers even on a long movement', () => {
  const grid: Grid = { columns: 5, rows: 3, cells: new Uint8Array(15).fill(OPEN) }
  const left = center(grid, 5), right = center(grid, 9)
  expect(canTravel(grid, left, right)).toBe(true)
  for (const i of [2, 7, 12]) grid.cells[i] = OBSTACLE
  expect(canTravel(grid, left, right)).toBe(false)
  expect(plan(grid, left, right)).toBeNull()
  expect(plan(grid, left, [2, 2])).toBeNull()
  grid.cells[2] = OPEN
  const route = plan(grid, left, right)!
  expect(route.length).toBeGreaterThan(2)
  expect(route.slice(1).every((p,i) => canTravel(grid, route[i], p))).toBe(true)
  const empty = buildGrid([3, 2, 3], new Float32Array(), [])
  expect(nearestOpen(empty, [0,0])).toBeNull()
})

it('keeps a smoothed route out of clipped cell corners at different frame rates', () => {
  const grid: Grid = { columns: 6, rows: 5, cells: new Uint8Array(30).fill(OPEN) }
  const start = center(grid, 0), end = center(grid, 29)
  grid.cells[28] = BUFFER
  expect(canTravel(grid, start, end)).toBe(false)
  expect(canTravel(grid, end, start)).toBe(false)
  for (const fps of [20, 30, 48, 60, 120]) {
    const r = new Robot(grid, start)
    r.navigate(end)
    expect(r.route.length).toBeGreaterThan(2)
    for (let i = 0; i < fps * 2; i++) r.tick(1 / fps)
    expect(r.stats.state).toBe('arrived')
    expect(r.stats.collisions).toBe(0)
  }
})

it('does not squeeze diagonally through the corner of an obstacle', () => {
  const grid: Grid = { columns: 2, rows: 2, cells: new Uint8Array([OPEN, OBSTACLE, BUFFER, OPEN]) }
  expect(canTravel(grid, center(grid, 0), center(grid, 3))).toBe(false)
  expect(canTravel(grid, center(grid, 3), center(grid, 0))).toBe(false)
  expect(canTravel(grid, center(grid, 0), center(grid, 0))).toBe(true)
  expect(canTravel(grid, center(grid, 0), [100, 0])).toBe(false)
})
