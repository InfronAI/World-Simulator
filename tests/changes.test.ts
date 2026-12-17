import { expect,it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { PlaneGeometry } from 'three'
import { conflictCheck, floorChanges, sharedViews, surfaceChanges } from '../src/changes'
import { readViewpoints } from '../src/viewpoints'
import { center, OPEN, UNKNOWN } from '../src/navigation'

function shots(xs:number[]) {
  const cameras = xs.map(x=>[x,0,0,0,0,-1,0,1,0,75,75,49.5,49.5,100,100])
  return readViewpoints({cameras,sources:[{count:xs.length}],hits:xs.map(()=>0)},xs.length,1)
}
const wall=(z:number)=>new PlaneGeometry(4,4).translate(0,0,z)
const earlier=wall(-1),later=wall(-2)
const views=shots([-.15,.15])

it('accepts only sequences sharing the full original pose and calibration prefix',()=>{
  const xs=[0,.1,.2,.3,.4,.5,.6,.7]
  const first=shots(xs),second=shots([...xs,.8,.9])
  expect(sharedViews(first,second)).toBe(true)
  expect(sharedViews(first,first)).toBe(true)
  expect(sharedViews(second,first)).toBe(false)
  expect(sharedViews([],second)).toBe(false)
  const staticShots=shots(xs.map(()=>0))
  expect(sharedViews(staticShots,staticShots)).toBe(false)
  second[7].position[2]=.1
  expect(sharedViews(first,second)).toBe(false)
  second[7].position[2]=0
  second[3].intrinsics[0]+=.001
  expect(sharedViews(first,second)).toBe(false)
})

it('distinguishes an old surface missing from the new mesh from a conflict backed by two later views',()=>{
  const before=Float32Array.of(0,0,-1,.5,0,-.5)
  const after=Float32Array.of(0,0,-2,.54,0,-.5)
  const diff=surfaceChanges(before,after)
  expect(diff.counts).toMatchObject({missing:1,added:1,conflicts:0})
  const evidence=surfaceChanges(before,after,conflictCheck(later,views,earlier))
  expect(evidence.counts).toMatchObject({missing:1,added:1,conflicts:1})
  expect(evidence.examples).toEqual([{position:[0,0,-1],frames:[1,2]}])
  expect(surfaceChanges(before,before).counts).toMatchObject({missing:0,added:0,conflicts:0})
  expect(()=>surfaceChanges(Float32Array.of(NaN,0,0),before)).toThrow()
})

it('rejects in-place rotation, a missing background, occlusion, small depth offsets and weak visibility',()=>{
  for(const check of [
    conflictCheck(later,shots([.05,-.05]),earlier),
    conflictCheck(wall(2),views,earlier),
    conflictCheck(wall(-.8),views,earlier),
    conflictCheck(wall(-1.1),views,earlier),
    conflictCheck(later,views,wall(-.7)),
    conflictCheck(later,views,earlier,Uint8Array.of(1)),
    conflictCheck(later,views,earlier,Uint8Array.of(2),new Uint8Array(4)),
  ]) expect(check(0,0,-1,0)).toBeUndefined()
  expect(conflictCheck(later,views,earlier)(3,0,-1)).toBeUndefined()
})

it('compares connectivity at the old start even when the start is lost',()=>{
  const a={columns:20,rows:10,cells:new Uint8Array(200).fill(OPEN)}
  const b={...a,cells:a.cells.slice()}
  b.cells[0]=UNKNOWN
  expect(floorChanges(a,b,center(a,0)).counts).toEqual({earlier:.5,later:0,lost:.5,gained:0,blocked:true,unknown:.0025})
  expect(floorChanges(a,b,center(a,1)).counts).toMatchObject({lost:.0025,blocked:false})
  expect(()=>floorChanges(a,{...b,columns:19},null)).toThrow(/floor bounds/)
  expect(a.cells[0]).toBe(OPEN)
})

it('exports, reloads and replays a move without residual surface or floor differences after restoring',()=>{
  const result=JSON.parse(execFileSync(process.execPath,['tools/evaluate_changes.mjs'],{encoding:'utf8'}))
  expect(result.restored).toBe(true)
  expect(result.moved[0].shift).toBeCloseTo(.7308,3)
  expect(result.surface).toMatchObject({added:913,missing:768,conflicts:0})
  expect(result.areasM2).toMatchObject({earlier:8.23,later:7.57})
},25000)
