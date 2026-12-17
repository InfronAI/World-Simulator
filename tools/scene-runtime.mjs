// Shared by the command-line agent and navigation benchmark. Work copies
// retain the original mesh, so resolve their selected revision before gridding.
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeGeometry } from '../src/geometry.ts'
import { buildGrid, spawnPoint } from '../src/navigation.ts'
import { effectiveRoom, readProject } from '../src/project.ts'
import { loadArchive } from '../src/scene.ts'

async function readScene(path) {
  const info = await stat(path)
  if (info.isDirectory()) {
    const base = JSON.parse(await readFile(join(path,'scene.json'),'utf8'))
    const mesh = new Uint8Array(await readFile(join(path,'room.glb'))).buffer
    return { base, mesh }
  }
  if (!/\.zip$/i.test(path) || info.size > 128*1024**2) throw Error('Select 128 MB Within ZIP.')
  const base = await loadArchive(new Blob([await readFile(path)]))
  try {
    const mesh = await (await fetch(base.meshUrl)).arrayBuffer()
    return { base, mesh }
  } finally { base.dispose() }
}

export async function runtimeScene(path) {
  const { base, mesh } = await readScene(path)
  let room = base, scale = 1
  if (base.workspace !== undefined) {
    const timeline = readProject(base,base.workspace)
    if (!timeline) throw Error('Could not read version of the scene.')
    const current = timeline.revisions[timeline.cursor]
    scale = current.scale
    room = effectiveRoom(base,current.objects,scale)
  }
  return {room,mesh,scale}
}

export async function navigationScene(path) {
  const {room,mesh,scale}=await runtimeScene(path)
  const geometry = await decodeGeometry(mesh,false,scale,false,room.objects)
  try {
    const grid = buildGrid(room.size, geometry.attributes.position.array, room.objects,room.layout)
    const p = room.layout?.start??room.capture?.start
    const origin = spawnPoint(grid,p ? [p[0],p[2]] : [0,.25])
    return { room, scale, grid, origin }
  } finally { geometry.dispose() }
}
