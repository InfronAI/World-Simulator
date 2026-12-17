import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { FramePhoto } from '../server/framePhoto'
import type { Viewpoint } from '../src/viewpoints'

const bytes=readFileSync('public/scenes/sunroom/frames/75.jpg')
const scan={id:randomUUID(),name:'Test',created:'2026-01-01',count:57,method:'motion',distance:4,hasFloor:true}
const phone={address:'127.0.0.1',version:'0.2.13',busy:false,framePhotos:true,lidar:false,scans:[scan]}
const image={jpeg:bytes.toString('base64'),k:[220,210,127,90],width:256,height:192,turns:0}
function source(turns=0) {
  const [x,y]=[127.5/256,90.5/192]
  const [a,b]=[220/256,210/192]
  const lenses:[number,number,number,number][]=[[a,b,x,y],[b,a,1-y,x],[a,b,1-x,1-y],[b,a,y,1-x]]
  const view:Viewpoint={frame:65,run:2,position:[0,0,0],forward:[0,0,-1],up:[0,1,0],
    intrinsics:lenses[turns],aspect:turns%2?192/256:256/192,verticalFov:50,coverage:.87}
  return {view,scan:scan.id,shot:8,count:scan.count}
}

it.each([0,1,2,3])('matches off-centre intrinsics for %i clockwise quarter turns',async turns=>{
  const transfer=new FramePhoto()
  const result=transfer.request(source(turns),phone,new AbortController().signal)
  const order=transfer.sync(phone)!
  expect(order).toEqual({id:expect.any(String),scan:scan.id,shot:8,count:57})
  const packet={...order,...image,turns}
  for(const mismatch of [{scan:randomUUID()},{count:56},{shot:7},{id:randomUUID()}])
    expect(transfer.accept({...packet,...mismatch})).toBe(false)
  expect(transfer.accept(packet)).toBe(true)
  const photo=await result
  expect(photo.turns).toBe(turns)
  expect(photo.bytes.equals(bytes)).toBe(true)
  expect(transfer.sync(phone)).toBeUndefined()
  expect(transfer.accept(packet)).toBe(false)
})

it('rejects invalid lens, format, aspect or absent photos and releases the next request',async()=>{
  const transfer=new FramePhoto()
  for(const patch of [{turns:2},{turns:4},{width:192},{k:[220,210,128,90]},
      {jpeg:image.jpeg.slice(0,-8)},{jpeg:undefined}]) {
    const response=transfer.request(source(),phone,new AbortController().signal)
    expect(transfer.accept({...transfer.sync(phone),...image,...patch})).toBe(false)
    await expect(response).rejects.toThrow('Photo unavailable')
  }
})

it('clears stale photo orders when the viewer leaves, the phone changes state, or the timer expires',async()=>{
  const transfer=new FramePhoto(), abort=new AbortController()
  const response=transfer.request(source(),phone,abort.signal)
  const old=transfer.sync(phone)
  const request=()=>transfer.request(source(),phone,new AbortController().signal)
  expect(request).toThrow('another photo')
  abort.abort()
  await expect(response).rejects.toThrow('Cancel')
  for(const change of [{busy:true},{framePhotos:false},{scans:[{...scan,count:19}]}]) {
    expect(()=>transfer.request(source(),{...phone,...change},new AbortController().signal)).toThrow()
    const next=request()
    expect(transfer.accept({...old,...image})).toBe(false)
    expect(transfer.sync({...phone,...change})).toBeUndefined()
    await expect(next).rejects.toThrow('status changed')
  }
  vi.useFakeTimers()
  try {
    const timed=request()
    vi.advanceTimersByTime(15000)
    await expect(timed).rejects.toThrow('timed out')
    expect(transfer.sync(phone)).toBeUndefined()
  } finally {vi.useRealTimers()}
})
