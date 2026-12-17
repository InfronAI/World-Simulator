// Compare accessible floor and targets from the same starting point after a rescan.
import { inspectFloor } from '../src/coverage.ts'
import { Robot, plan, canTravel, routeLength, clear, cellAt } from '../src/navigation.ts'
import { navigationScene } from './scene-runtime.mjs'

function evaluate({room, grid, scale, origin}, goals = room.objects) {
  const accessible = [], blocked = []
  let collisions = 0
  const floor = inspectFloor(grid)
  const region = origin && clear(grid,origin) ?
    floor.regions.find(r=>r.id===floor.groups[cellAt(grid,origin)]) : undefined
  for (const goal of goals) {
    if (!region) { blocked.push(goal.name); continue }
    const robot = new Robot(grid, origin)
    if (!robot.goTo(goal)) { blocked.push(goal.name); continue }
    if (!robot.route.slice(1).every((point,i) => canTravel(grid,robot.route[i],point))) throw Error('Invalid segment')
    for (let i = 0; i < 8000 && robot.stats.state === 'moving'; i++) robot.tick(1/60)
    if (robot.stats.state !== 'arrived') throw Error('Failed to reach ' + goal.name)
    collisions += robot.stats.collisions
    accessible.push(goal.name)
  }
  const route = region ? plan(grid, origin) : []
  return { room: room.name, scale, openArea: +floor.area.toFixed(4),
    connectedArea: +(region?.area??0).toFixed(4), regions: floor.regions.length,
    demoLength: +routeLength(route).toFixed(2), collisions, accessible, blocked }
}

async function compare(paths) {
  if (paths.length!==2) throw Error('Please specify two ZIP, The base chart, then the integration results.')
  const [base,merged]=await Promise.all(paths.map(navigationScene))
  const count=base.room.capture?.registered
  const surface = merged.room.capture?.surface
  const refined = !!(surface?.refinement || surface?.repair || surface?.edge) && merged.room.capture.registered===count
  if (!count || !base.room.survey || !merged.room.survey || base.scale!==merged.scale ||
      (!refined && merged.room.capture?.surface?.comparison?.count!==count)) {
    throw Error('Choose a base scene with camera poses and a matching rescan at the same scale.')
  }
  const [a,b]=await Promise.all([base,merged].map(async s=>JSON.parse(await s.room.survey.text())))
  if (!Array.isArray(a.cameras) || !Array.isArray(b.cameras) || a.cameras.length!==count ||
      (refined ? b.cameras.length!==count : b.cameras.length<=count) ||
      JSON.stringify(a.cameras)!==JSON.stringify(b.cameras.slice(0,count))) {
    throw Error('The bottom of the two scenes was inconsistent, and it was not possible to fix the start-up.')
  }
  if (!base.origin) throw Error('There is no simulation starting point available in the bottom chart.')
  // Freeze both the start and the original boxes, including AI candidates
  // which share the same name. Never respawn in a different component.
  return { origin:base.origin, targets:base.room.objects.length,
    startStillOpen:clear(merged.grid,base.origin), before:evaluate(base),
    after:evaluate({...merged,origin:base.origin},base.room.objects) }
}

const paths = process.argv.slice(2)
try {
  if (paths[0]==='--compare') console.log(JSON.stringify(await compare(paths.slice(1))))
  else for (const path of paths.length ? paths : ['public/scenes/sunroom']) {
    console.log(JSON.stringify(evaluate(await navigationScene(path))))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode=1
}
