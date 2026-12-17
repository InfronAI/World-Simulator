#!/usr/bin/env node
// Local, headless access to the same scene, edit history, goals and collision grid.
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline'
import { LocalAgent } from '../src/agent.ts'
import { checkQuality, scanId } from '../src/capture.ts'
import { inspectFloor } from '../src/coverage.ts'
import { resolveIntent } from '../src/intent.ts'
import { navigationScene } from './scene-runtime.mjs'

const dir = process.env.WORLD_SIMULATOR_DATA || join(homedir(),
  process.platform === 'darwin' ? 'Library/Application Support/World Simulator' : '.world-simulator','Scenes')
const output = data => process.stdout.write(JSON.stringify(data) + '\n')
const help = `Usage: npm run --silent agent -- [--scene demo|video|rescan|ID|FILE.zip] [operation]
  --list            List examples and local scenes
  --floor           Show connected regions, starting points and gaps
  --region 2        Start in region 2
  --find "sofa"     List matching objects
  --plan "TV"       Plan without moving
  --go "go to Coffee table, go to window sofa, return to start"
  --stdio           Read and write one JSON record per line
With no operation, print a scene summary and rover observation.`

async function list() {
  const entries = [{ id:'demo', name:'Sunroom' }, {id:'video',name:'Sunroom · Video reconstruction'},
    {id:'rescan',name:'Sunroom · Two scans'}]
  const names = await readdir(dir).catch(e => { if (e.code !== 'ENOENT') throw e; return [] })
  for (const file of names) {
    const id = file.slice(0,-5)
    if (!file.endsWith('.json') || !scanId.test(id)) continue
    try {
      const record = JSON.parse(await readFile(join(dir,file),'utf8'))
      if (record.id === id && checkQuality(record.quality) && (await stat(join(dir,id+'.zip'))).isFile()) {
        entries.push({ id, name:record.name, created:record.created })
      }
    } catch { /* Incomplete or damaged entry. */ }
  }
  return entries
}

async function main() {
  const { values } = parseArgs({ options:{
    list:{type:'boolean'}, help:{type:'boolean',short:'h'}, stdio:{type:'boolean'},
    floor:{type:'boolean'}, region:{type:'string'},
    scene:{type:'string',default:'demo'}, find:{type:'string'}, plan:{type:'string'}, go:{type:'string'},
  } })
  if (values.help) { console.log(help); return }
  if (values.list) { output({ ok:true, scenes:await list() }); return }
  const modes = ['find','plan','go','stdio','floor'].filter(name => values[name] !== undefined)
  if (modes.length > 1) throw Error('Select an operation.')
  const source = values.scene
  const path = source === 'demo' ? 'public/scenes/sunroom' : source === 'rescan' || source === 'video'
    ? 'src/guide/data/room-'+source+'.zip' : scanId.test(source) ? join(dir,source+'.zip') : source
  if (source !== 'demo' && !/\.zip$/i.test(path)) throw Error('Please specify the scene number or ZIP.')
  const { room, grid, scale, origin: start } = await navigationScene(path)
  let origin = start
  const scene = { name:room.name, size:room.size, objects:room.objects.length, scale }
  if (values.floor || values.region !== undefined) {
    const { area,regions,gaps } = inspectFloor(grid)
    if (values.floor) return output({ ok:true, scene, floor:{ area, gaps,
      regions:regions.map((r,i) => ({number:i+1,area:r.area,start:r.start})) } })
    const region = regions[Number(values.region)-1]
    if (!region) throw Error('The selected area does not exist, please use --floor View Area Numbering.')
    origin = region.start
  }
  const agent = origin ? new LocalAgent(grid,origin,room.objects) : null
  const execute = message => {
    if (agent) return agent.execute(message)
    if (message?.action === 'observe') return { ok:true,observation:null }
    if (message?.action === 'find' && typeof message.query === 'string' && message.query.trim()) {
      const items = resolveIntent(room.objects,message.query).items
      return { ok:true, observation:null, items:items.map(({id,name,center,size,inferred}) => ({id,name,center,size,inferred:!!inferred})) }
    }
    return { ok:false, error:'The scene lacks access to the floor.', observation:null }
  }
  if (values.stdio) {
    const input = createInterface({ input:process.stdin, crlfDelay:Infinity, terminal:false })
    for await (const line of input) {
      let id
      try {
        const message = JSON.parse(line)
        if (typeof message?.id === 'string' || typeof message?.id === 'number') id = message.id
        output({ id, ...execute(message) })
      } catch (error) {
        output({ id, ok:false, error:error instanceof SyntaxError ? 'Invalid JSON.' : error.message })
      }
    }
  } else {
    const action = modes[0] ?? 'observe'
    const answer = execute({ action, query:values[action] })
    output({ scene, ...answer })
    if (!answer.ok) process.exitCode = 2
  }
}
main().catch(e => { output({ ok:false, error:e.code === 'ENOENT' ? 'No scene found. Check the number or file name.' : e.message }); process.exitCode=1 })
