// Headless comparison uses the same artifacts and observation tests as the UI.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { zipSync } from 'fflate'
import { demoFiles } from './demo-scene.mjs'
import { loadArchive } from '../src/scene.ts'
import { originalProject, readProject, exportProject } from '../src/project.ts'
import { compareChanges, practiceHistory } from '../src/changes.ts'

const archive=async path=>loadArchive(new Blob([await readFile(path)]))
function current(base) {
  const timeline = base.workspace ? readProject(base,base.workspace) : originalProject(base)
  if(!timeline) throw Error('Could not read version.')
  return {base,revision:timeline.revisions[timeline.cursor]}
}
async function run({before,after,scene,object,write}) {
  if (!!before!==!!after || before && (scene || write || object)) throw Error('Please provide two scenes of alignment, or specify a scene and practice object.')
  let a,b,copy,restored
  try {
    let report
    if (before) {
      a=await archive(before)
      b=await archive(after)
      report=await compareChanges(current(a),current(b))
    } else {
      a=scene?await archive(scene):await loadArchive(new Blob([zipSync(demoFiles(),{level:0})]))
      const timeline=await practiceHistory(a,object)
      const blob=await exportProject(a,timeline)
      copy=await loadArchive(blob)
      const saved=readProject(copy,copy.workspace)
      assert(saved && saved.cursor===1 && saved.revisions.length===3)
      const at=i=>({base:copy,revision:saved.revisions[i]})
      report=await compareChanges(at(0),at(1))
      const reset=await compareChanges(at(0),at(2))
      assert.equal(reset.surface.counts.missing+reset.surface.counts.added,0)
      assert.equal(reset.floor.counts.lost+reset.floor.counts.gained,0)
      assert(report.moved.length===1 && report.surface.counts.added>0)
      restored=true
      if (write) await writeFile(write,new Uint8Array(await blob.arrayBuffer()),{flag:'wx'})
    }
    const {floor,surface,common,extra,moved}=report
    console.log(JSON.stringify({surface:surface.counts,areasM2:floor.counts,common,extra,
      moved:moved.map(({shift,turn})=>({shift,turn})),restored}))
  } finally {for(const r of [a,b,copy]) r?.dispose()}
}
try {
  const {values}=parseArgs({options:Object.fromEntries(['scene','object','before','after','write'].map(name=>[name,{type:'string'}]))})
  await run(values)
} catch(e) {
  console.error(e.message.slice(0,220))
  process.exitCode=1
}
