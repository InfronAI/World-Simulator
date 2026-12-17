import { expect, it } from 'vitest'
import { buildGrid, cellAt, OBSTACLE, type Ground } from '../src/navigation'
import { placementCheck, trialBarrier } from '../src/placement'
import { spanEstimate, structure } from '../src/structure'
import type { Landmark, Vec3 } from '../src/scene'

const size:Vec3=[5,3,3]
const block:Landmark={id:'test',name:'Try',kind:'obstacle',center:[0,.4,0],size:[.3,.8,2.9],
  frame:'',terms:'',pinned:false,yaw:0}

function testRoom(objects:Landmark[]=[],fixed=false) {
  const vertices:number[]=[],normals:number[]=[]
  for (let i=-99;i<100;i++) {
    const x=i*.025+.01
    for (let k=-59;k<60;k++) {
      vertices.push(x,0,k*.025)
      normals.push(0,1,0)
    }
    for (let j=0;j<26;j++) if (Math.abs(x)>.65 || j>20 || fixed && Math.abs(x)<.25) {
      vertices.push(x,j*.1+.05,0)
      normals.push(0,0,1)
    }
  }
  const xyz=new Float32Array(vertices)
  const grid=buildGrid(size,xyz,objects)
  const plan=structure(xyz,new Float32Array(normals))
  return {grid,plan,check:placementCheck({size,objects},xyz,grid,plan)}
}

it('tests a turned obstacle in the opening, leaves the room untouched and restores the route when moved',()=>{
  const item={...block,center:[0,.4,0] as Vec3,size:[.3,.8,1.15] as Vec3,yaw:Math.PI/2}
  const {check,grid,plan}=testRoom()
  expect(plan.openings).toHaveLength(1)
  const draft=trialBarrier(spanEstimate(plan,plan.openings[0]))
  expect(draft.size[0]).toBeCloseTo(plan.openings[0].length-.2)
  expect(check(draft).doors[0].after).toBe(false)
  const previous=grid.cells.slice()
  const stop=check(item)
  expect(stop.doors).toEqual([{before:true,after:false}])
  expect(stop.lost).toBeGreaterThan(0)
  expect(stop.newArea).toBeCloseTo(stop.oldArea-stop.lost,6)
  expect(grid.cells).toEqual(previous)
  const shifted={...item,center:[1.65,.4,.95] as Vec3}
  const moving=testRoom([item])
  const result=moving.check(shifted)
  expect(result.doors).toEqual([{before:false,after:true}])
  expect(result.grid.cells).toEqual(testRoom([shifted]).grid.cells)
  expect(result.gained).toBeGreaterThan(0)
  expect(moving.check(item,true).grid.cells).toEqual(previous)
})

it('keeps the old origin fixed even when another component is larger or the old origin is blocked',()=>{
  const {check}=testRoom()
  const preview=check({...block,center:[-.65,.4,0]})
  expect(preview.blocked).toBe(false)
  expect(preview.gained).toBe(0)
  const [x,z]=preview.origin as Ground
  const result=check({...block,center:[x,.4,z]})
  expect(result.blocked).toBe(true)
  expect(result.origin).toEqual(preview.origin)
  expect(result.newArea).toBe(0)
  expect(result.lost).toBeCloseTo(result.oldArea)
  const full=testRoom([{...block,size:[5,.8,3]}]).check(block,true)
  expect(full.origin).toBeNull()
  expect(full.blocked).toBe(false)
})

it('accounts for confirmation of an inferred box and keeps original surfaces when removing it',()=>{
  const candidate={...block,kind:undefined,inferred:true}
  const {check}=testRoom([candidate])
  expect(check(candidate).lost).toBeGreaterThan(0)
  expect(candidate.inferred).toBe(true)
  expect(check({...candidate,center:[0,1,0]}).lost).toBe(0)
  const original=testRoom([block],true).check(block,true)
  expect(original.grid.cells[cellAt(original.grid,[0,0])]).toBe(OBSTACLE)
})
