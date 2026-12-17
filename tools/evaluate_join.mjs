// Exercise the real two-map join, portable ZIP, collision map, route, and
// photograph solver. Output aggregate measures only for user-supplied scans.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'
import { PNG } from 'pngjs'
import { zipSync } from 'fflate'
import { demoFiles } from './demo-scene.mjs'
import { loadArchive, distance } from '../src/scene.ts'
import { decodeGeometry } from '../src/geometry.ts'
import { originalProject, readProject, effectiveRoom, exportProject } from '../src/project.ts'
import { readViewpoints } from '../src/viewpoints.ts'
import { surveyRoom } from '../src/structureViews.ts'
import { joinRooms, doorCandidates, practiceDoor, testJoin } from '../src/join.ts'
import { zoneIndex, zoneName } from '../src/layout.ts'
import { matchDoors } from '../src/doorMatch.ts'
import { buildGrid, Robot, canTravel, spawnPoint } from '../src/navigation.ts'
import { planMission } from '../src/mission.ts'
import { readIndexes, estimateAcross, photoCalibration } from '../src/localization.ts'

const rounded=n=>+n.toFixed(4)
async function source(blob,name,sample,second,number,flip) {
  const base=await loadArchive(blob)
  const timeline=base.workspace?readProject(base,base.workspace):originalProject(base)
  if(!timeline) throw Error('Could not read version record.')
  const {objects,scale}=timeline.revisions[timeline.cursor]
  const room=effectiveRoom(base,objects,scale)
  const geometry=await decodeGeometry(await (await fetch(room.meshUrl)).arrayBuffer(),true,scale,true,room.objects)
  const shots=room.survey?readViewpoints(JSON.parse(await room.survey.text()),room.capture.registered,scale):[]
  const doors=doorCandidates(surveyRoom(room,shots,geometry).plan,second)
  let door=practiceDoor
  if(!sample) {
    const pair=doors[Number(number)-1]
    if(!pair) throw Error('Do not find a corresponding opening. Please choose the two ends of the door frame manually at the workstation.')
    door={a:pair[0],b:pair[1]}
  }
  if(flip) door={a:door.b,b:door.a}
  return {room,geometry,scale,name,door}
}

function drive(grid,origin,legs) {
  const robot=new Robot(grid,origin)
  let zone=zoneIndex(grid.layout,origin),transitions=0
  if(legs) robot.follow(legs)
  else robot.navigate(testJoin(grid,grid.layout).route.at(-1))
  for(let i=0;i<36000 && robot.stats.state==='moving';i++) {
    const p=robot.stats.position
    robot.tick(1/60)
    const q=robot.stats.position
    assert(canTravel(grid,p,q),'The doorway route is through the impenetrable area')
    const next=zoneIndex(grid.layout,q)
    if(next!==zone) transitions++
    zone=next
  }
  assert.equal(robot.stats.state,'arrived')
  assert.equal(robot.stats.collisions,0)
  assert(transitions>0,'The route didn’t cross the door frame')
  if(legs) assert.deepEqual(robot.stats.position,origin)
  return {metres:rounded(robot.stats.traveled),transitions,collisions:robot.stats.collisions}
}

async function photos(reference,room) {
  const cv=createRequire(import.meta.url)('@techstark/opencv-js')
  await new Promise(resolve=>{if(cv.Mat) resolve();else cv.then(()=>resolve())})
  const kernel=new Uint8Array(await readFile('src/hamming.wasm')).buffer
  const indexes=async r=>readIndexes(await r.indexSource.arrayBuffer(),r.features,r.layout?.zones,kernel)
  const first=await indexes(reference),joined=await indexes(room)
  const results=[]
  for(const query of reference.queries) {
    const png=PNG.sync.read(Buffer.from(await (await fetch(query.image)).arrayBuffer()))
    const matrix=cv.matFromArray(png.height,png.width,cv.CV_8UC4,png.data)
    function probe(features) {
      const {width,focal}=photoCalibration(features,png.width/png.height)
      const height=Math.round(width*png.height/png.width),out=new cv.Mat()
      try {
        cv.resize(matrix,out,new cv.Size(width,height))
        return {focal,image:{width,height,data:new Uint8ClampedArray(out.data)}}
      } finally {out.delete()}
    }
    try {
      const before=estimateAcross(cv,[probe(reference.features)],first,reference.size)
      const after=estimateAcross(cv,room.layout.zones.map(z=>probe({...room.features,...z})),joined,room.size)
      const delta=distance(before.position,after.position)
      // The sample split uses the same coordinate frame on both sides.
      const expected=before.position[2]>practiceDoor.a[1]?'Dining area':'Living room'
      const actual=zoneName(room.layout,after.position)
      assert.equal(actual,expected)
      assert(delta<.25)
      results.push({zone:actual,deltaM:rounded(delta),inliers:after.inliers,medianPx:rounded(after.error)})
    } finally {matrix.delete()}
  }
  return results
}

async function run(o) {
  const sample=!o.base && !o.other
  if(!sample && !(o.base && o.other)) throw Error('Please also provide --base and --other.')
  const base=sample?zipSync(demoFiles(),{level:0}):await readFile(o.base)
  const left=await source(new Blob([base]),sample?'Living room':'Region A',sample,false,o.first,o['flip-first'])
  const right=await source(new Blob([await readFile(o.other??'src/guide/data/room-reference.zip')]),sample?'Dining area':'Region B',sample,true,o.second,o['flip-second'])
  let copy,room,geometry
  try {
    const direction=await matchDoors(left,right,new Uint8Array(await readFile('src/hamming.wasm')).buffer)
    const flip=!!direction?.reverse && !o['flip-first'] && !o['flip-second']
    if(flip) right.door={a:right.door.b,b:right.door.a}
    const joined=await joinRooms(left,right,!o['no-recovery'])
    copy=await loadArchive(joined.archive)
    room=await loadArchive(await exportProject(copy,originalProject(copy)))
    geometry=await decodeGeometry(await (await fetch(room.meshUrl)).arrayBuffer(),false)
    const grid=buildGrid(room.size,geometry.attributes.position.array,room.objects,room.layout)
    assert(Buffer.from(grid.cells).equals(Buffer.from(joined.grid.cells)),'Changes in the surface grid after export')
    const report=testJoin(grid,room.layout)
    const p=room.layout.start
    const origin=spawnPoint(grid,[p[0],p[2]])
    assert.equal(report.length,joined.report.length)
    const stats={zones:room.layout.zones.length,paired:direction?.count??0,flip,widthM:rounded(joined.width),mismatchM:rounded(joined.mismatch),
      yawDeg:rounded(joined.angle*180/Math.PI),restored:joined.restored,
      retained:geometry.index.count/3,frames:room.features.counts.length,objects:room.objects.length,
      firstM2:rounded(report.before),secondM2:rounded(report.after),passage:!!report.passage,
      crossing:report.route && origin?drive(grid,origin):null,roundtrip:true}
    if(sample && !o['flip-first'] && !o['flip-second']) {
      assert(origin)
      const mission=planMission(grid,origin,room.objects,'go to Living room Two-seat sofa, go to Dining area Dining table, return to start')
      assert(mission.ok)
      stats.mission=drive(grid,origin,mission.legs)
      stats.photos=await photos(left.room,room)
    }
    if(o.write) await writeFile(o.write,new Uint8Array(await joined.archive.arrayBuffer()),{flag:'wx'})
    console.log(JSON.stringify(stats))
  } finally {
    for(const item of [left.room,left.geometry,right.room,right.geometry,copy,room,geometry]) item?.dispose()
  }
}
try {
  const {values}=parseArgs({options:{base:{type:'string'},other:{type:'string'},write:{type:'string'},
    first:{type:'string',default:'1'},second:{type:'string',default:'1'},
    'flip-first':{type:'boolean'},'flip-second':{type:'boolean'},'no-recovery':{type:'boolean'}}})
  await run(values)
} catch(error) {
  console.error(error.message.slice(0,250))
  process.exitCode=1
}
