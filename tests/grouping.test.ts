import { expect, it } from 'vitest'
import { category, envelope, mergeCandidates, suggestions } from '../src/grouping'
import { originalProject, readProject } from '../src/project'
import type { Landmark, SceneData } from '../src/scene'

const bed=(id:string,x:number,yaw=0):Landmark=>({
  name:'Bed '+id,terms:'Bedroom bed',id,pinned:id==='02',frame:id+'.jpg',inferred:true,
  center:[x,.45,0],size:[1,.46,.72],yaw,views:5,confidence:.98,
})
const a=bed('01',0), b=bed('02',.7,Math.PI/2), c=bed('03',-3)

it('suggests nearby detections of the same category, preserving different levels and hand labels',()=>{
  expect(category(a)).toBe('Bed')
  const more:Landmark[]=[a,b,c,{...a,id:'4',kind:'manual'},{...a,id:'5',name:'sofa 01'},
    {...a,id:'6',center:[0,1.2,0]},{...a,id:'7',inferred:false}]
  expect(suggestions(more)).toEqual([[a,b]])
  expect(envelope([a,b]).size.sort((x,y)=>x-y)).toEqual([expect.closeTo(.46),1,expect.closeTo(1.56)])
})
it('stores one reversible change, keeps the chosen reference and never increases the AI confidence',()=>{
  const room={size:[10,4,8],objects:[a,b,c]} as SceneData
  const start=originalProject(room)
  const next=mergeCandidates(start,['01','02'],'02','Double bed')
  expect(start.revisions[0].objects).toHaveLength(3)
  expect(next.revisions[1].objects.map(o=>o.id)).toEqual(['02','03'])
  const first=next.revisions[1].objects[0]
  expect(first.name).toBe('Double bed')
  expect(first.terms).toContain('Bed 01')
  expect(first.inferred).toBe(true)
  expect(first.views).toBeUndefined()
  expect(first.confidence).toBeUndefined()
  expect(readProject(room,JSON.parse(JSON.stringify(next)))?.cursor).toBe(1)
  expect(()=>mergeCandidates(start,['01','02'],'03','Bed')).toThrow()
  expect(()=>mergeCandidates(start,['01','01'],'01','Bed')).toThrow()
})
