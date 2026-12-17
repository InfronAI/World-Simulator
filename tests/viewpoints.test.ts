import { expect, it } from 'vitest'
import { legacyFrame, lensProjection, readViewpoints, targetRegion } from '../src/viewpoints'

const row=[1,2,3, 0,0,-1, 0,1,0, 434,431,282,201,420,560]
const survey={cameras:[row,row,row],sources:[{count:1},{count:2}],hits:[9216,4608,0]}
it('matches the iPhone reticle at ray resolution without bridging disconnected pixels or wrapping rows',()=>{
  const mask='d'+'0'.repeat(22)+'18'+'0'.repeat(2279)
  const tiles='M'+'Q'.repeat(22)+'P'+'Q'.repeat(552)
  expect(targetRegion(mask,tiles,[.005,.005])).toEqual({size:3,path:'M0 0H2v1H0ZM0 1H1v1H0Z'})
  expect(targetRegion(mask,tiles,[.035,.005])?.size).toBe(1)
  expect(targetRegion(mask,tiles,[1,1])).toBeUndefined()
  for (const invalid of [undefined,mask.slice(1),'f'+mask.slice(1),'g'+mask.slice(1)])
    expect(targetRegion(invalid,tiles,[0,0])).toBeUndefined()
  const whole='f'.repeat(2304), empty='0'.repeat(2304)
  const shot=readViewpoints({...survey,rescanGaps:{2:whole},rescanHits:{2:empty},
    repairGaps:{2:mask},repairHits:{2:mask},targetMasks:{2:mask}},3,1)[1]
  expect(shot.gap?.hits).toBe(0)
  expect(shot.repairGap?.hits).toBe(5)
  expect(shot.missingMask).toBe(mask)
})
it('links old evidence only to an unambiguous original camera in the first pass',()=>{
  const shots=readViewpoints(survey,3,1)
  expect(legacyFrame('frames/0.jpg',[[1.00004,2,3]],shots)).toBe(1)
  expect(legacyFrame('frames/add-0.jpg',[[1,2,3]],shots)).toBeUndefined()
  expect(legacyFrame('frames/0.jpg',[[1,2.001,3]],shots)).toBeUndefined()
  expect(legacyFrame('frames/0.jpg',[[1,2,3]],[...shots,shots[0]])).toBeUndefined()
})
it('uses all registered shots and the calibrated distance scale exactly once',()=>{
  const shots=readViewpoints(survey,3,1.6)
  expect(shots.map(s=>[s.frame,s.run,s.coverage])).toEqual([[1,1,1],[2,2,.5],[3,2,0]])
  expect(shots[1].position[0]).toBe(1.6)
  expect(shots[1].aspect).toBeCloseTo(4/3)
  expect(shots[1].forward).toEqual([0,0,-1])
  expect(row.slice(0,3)).toEqual([1,2,3])
})
it('projects the original calibrated rays at the same pixel inside a portrait or landscape canvas',()=>{
  const pose=readViewpoints(survey,3,1)[0]
  for (const aspect of [.48,4/3,2.1]) {
    const {xx,yy,xz,yz}=lensProjection(pose,aspect)
    for (const [u,v] of [[0,0],[1,1],[.4,.7],[.5,.5]]) {
      const x=(u*560-.5-row[11])/row[9],y=(v*420-.5-row[12])/row[10]
      expect(x*xx-xz).toBeCloseTo((2*u-1)*Math.min(1,pose.aspect/aspect),9)
      expect(-y*yy-yz).toBeCloseTo((1-2*v)*Math.min(1,aspect/pose.aspect),9)
    }
  }
})
it('omits the replay controls on partial or invalid surveys',()=>{
  const wrong=row.slice()
  wrong[6]=1
  for (const patch of [{hits:[1,0]}, {cameras:[row,wrong,row]}, {sources:[{count:2}]},
      {hits:[0,9217,1]}, {cameras:[row,[...row.slice(0,11),999,10,420,560],row]}]) {
    expect(readViewpoints({...survey,...patch},3,1)).toEqual([])
  }
})
