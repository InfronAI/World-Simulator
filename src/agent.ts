import { resolveIntent } from './intent.ts'
import { planMission, type Decisions } from './mission.ts'
import { Robot, type Ground, type Grid, type Movement } from './navigation.ts'
import type { Landmark } from './scene'
import { zoneIndex } from './layout.ts'
import { inspectFloor, inspectTarget } from './coverage.ts'

const stepTime = 1 / 60
const rounded = (n: number) => Number(n.toFixed(4))
const directions = ['forward','back','left','right'] as const

// A process-local simulation. Inputs are data only and can never select a file or device.
export class LocalAgent {
  readonly objects: Landmark[]
  readonly origin: Ground
  readonly grid: Grid
  robot: Robot
  private ticks = 0

  constructor(grid: Grid, start: Ground, objects: Landmark[]) {
    this.grid = grid
    this.origin = start
    this.objects = objects
    this.robot = new Robot(grid,start)
  }

  private item(o: Landmark) {
    const [x,z] = this.robot.stats.position
    return { id: o.id, name:o.name, zone:o.zone, center:o.center, size:o.size, inferred:!!o.inferred, kind:o.kind,
      distance:rounded(Math.hypot(o.center[0]-x, o.center[2]-z)) }
  }

  observe() {
    const s = this.robot.stats
    return { time: rounded(this.ticks*stepTime), position: s.position.map(rounded), yaw: rounded(s.yaw),
      zone:this.grid.layout?.zones[zoneIndex(this.grid.layout,s.position)].name,
      state: s.state, traveled: rounded(s.traveled), collisions: s.collisions, takeovers:s.takeovers, recovery:s.recovery,
      remaining: s.remaining === undefined ? undefined : rounded(s.remaining),
      goal: s.goal?.name, mission: s.mission,
      nearby: this.objects.map(o => this.item(o)).sort((a,b) => a.distance-b.distance).slice(0,4) }
  }

  private advance(ticks: number, untilArrival = false) {
    for (let i=0;i<ticks;i++) {
      if (untilArrival && this.robot.stats.state !== 'moving') break
      this.robot.tick(stepTime)
      this.ticks++
    }
  }

  execute(input: unknown) {
    if (!input || typeof input !== 'object') throw new Error('Yes JSON Command Object.')
    const { action, query, ticks, direction, decisions } = input as Record<string,unknown>
    const result = (extra: object = {}) => ({ ok: true, ...extra, observation: this.observe() })
    switch (action) {
      case 'reset':
        this.robot = new Robot(this.grid,this.origin)
        this.ticks = 0
        return result()
      case 'observe': return result()
      case 'stop': this.robot.stop(); return result()
      case 'recover':
        if (!this.robot.recover()) return {ok:false, error:this.robot.stats.recovery ?
          'Could not close temporary folder s. Check the ground, please.' : 'There’s no recoverable route.', observation:this.observe()}
        return result()
      case 'pause': case 'resume':
        if (this.robot.stats.state !== (action === 'pause' ? 'moving' : 'paused')) throw new Error('There is no current route to switch state.')
        this.robot.togglePause()
        return result()
      case 'step': case 'drive': {
        const n = ticks ?? 1
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > 3600) throw new Error('ticks For 1 to 3600 Integer.')
        if (action === 'drive') {
          const d = direction as Movement
          if (!directions.includes(d)) throw new Error('The direction should read forward, back, left or right.')
          this.robot.manual(d,true)
          this.advance(n)
          this.robot.manual(d,false)
        } else this.advance(n)
        return result()
      }
      case 'find': case 'plan': case 'navigate': case 'go': {
        if (typeof query !== 'string' || !query.trim() || query.length > 400) throw new Error('Enter 1 to 400 The object of the word.')
        if (action === 'find') {
          const found = resolveIntent(this.objects,query,this.robot.stats.position)
          return result({ items:found.items.map(item => this.item(item)), hint:found.hint })
        }
        const mission = planMission(this.grid,this.robot.stats.position,this.objects,query,decisions as Decisions|undefined)
        if (!mission.ok) return { ok:false, code:mission.code, error:mission.message, stop:mission.index+1, canSkip:!!mission.canSkip,
          blocked:mission.blocked && { id:mission.blocked.id, ...inspectTarget(this.grid,inspectFloor(this.grid),mission.blocked) },
          choices:mission.choices.map((o,i) => {
            const d = mission.distances?.[i]
            return { ...this.item(o), legLength:d == null ? null : rounded(d) }
          }), observation:this.observe() }
        const route = { length:rounded(mission.length), skipped:mission.skipped, stops:mission.legs.map(leg => ({
          id:leg.goal.id, name:leg.goal.name, zone:leg.goal.zone, length:rounded(leg.length), points:leg.route.map(p => p.map(rounded)),
        })) }
        if (action !== 'plan') this.robot.follow(mission.legs,mission.skipped)
        if (action === 'go') {
          this.advance(60*600,true)
          if (this.robot.stats.state !== 'arrived') return { ok:false, error:this.robot.stats.state==='blocked' ?
            'The route is blocked. It’s stopped.' : 'Can’t be here 600 Seconds arriving within simulation time.', observation:this.observe() }
        }
        return result({ route })
      }
      default: throw new Error('Unknown action. Available actions: observe, find, plan, navigate, go, step, drive, pause, resume, recover, stop, reset.')
    }
  }
}
