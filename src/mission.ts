import { resolveIntent } from './intent.ts'
import { approachObject, candidateLengths, plan, routeLength, type Goal, type Grid, type Ground, type Leg } from './navigation.ts'
import type { Landmark } from './scene'

// Station numbers are one-based, including when an earlier station is skipped.
// A null value is an explicit request to omit a station. Never guess an ID.
export type Decisions = Record<number, string | null>
export type MissionProblem = { ok: false; index: number; message: string; choices: Landmark[]
  code: 'invalid' | 'missing' | 'ambiguous' | 'unreachable'
  distances?: (number|null)[]; canSkip?: boolean; blocked?: Landmark }
export type Mission = MissionProblem | { ok: true; legs: Leg[]; length: number; skipped: number[] }

export function stops(command: string): string[] {
  const text = command.normalize('NFKC').trim().replace(/(?:[.!?]|,)+$/g, '')
  return text.split(/\s*(?:[,;→]|\s+then\s+)\s*/i)
    .map(part => part.trim().replace(/^(?:then|first|finally)\s+/i,'').trim())
    .filter(Boolean)
}

const home = /^(?:return(?: to (?:start|origin))?|go home)$/i

// Plan the entire command before moving. A relative reference such as
// "nearest" is evaluated at the previous stop, not the original position.
export function planMission(grid: Grid, start: Ground, objects: Landmark[], command: string, decisions: Decisions = {}): Mission {
  const parts = stops(command)
  const issue = (index: number, message: string, code: MissionProblem['code'] = 'invalid'): MissionProblem =>
    ({ ok:false, index, message, code, choices:[] })
  if (!parts.length) return issue(0,'Enter one or more destinations.')
  if (parts.length > 8 || command.length > 400 || parts.some(p => p.length > 100)) {
    return issue(0,'Shorten the command to at most 8 stop.')
  }
  if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions) ||
      Object.entries(decisions).some(([key,id]) => !/^[1-8]$/.test(key) || Number(key)>parts.length ||
        home.test(parts[Number(key)-1]) || (id !== null && (typeof id !== 'string' || !id)))) {
    return issue(0,'Choose an object by stop number. You cannot change or skip the return trip.')
  }
  const skipped = parts.flatMap((_,i) => decisions[i+1] === null ? [i+1] : [])
  const targets = parts.filter((p,i) => !home.test(p) && decisions[i+1] !== null).length
  if (skipped.length && !targets) return issue(0,'Keep at least one destination.')
  const legs: Leg[] = []
  let from = start
  for (const [i, part] of parts.entries()) {
    const selected = decisions[i+1]
    if (selected === null) continue
    const prefix = 'Stop ' + (i+1) + ' – '
    let goal: Goal, destination: Ground
    if (home.test(part)) {
      goal = { id: '$home', home: true, name: 'Start', center: [start[0],.08,start[1]] }
      destination = start
    } else {
      const items = resolveIntent(objects, part, from).items
      const canSkip = targets > 1
      if (!items.length) return { ...issue(i, prefix + 'No match for“' + part + '”.Check the name or alias.','missing'), canSkip }
      const item = selected === undefined ? (items.length === 1 ? items[0] : undefined) : items.find(o => o.id === selected)
      if (!item) {
        const message = selected === undefined ? 'Multiple matches. Choose one.' : 'Selection expired. Choose again.'
        const distances = candidateLengths(grid,from,items)
        return { ...issue(i,prefix + message,'ambiguous'), choices:items, distances, canSkip }
      }
      const target = approachObject(grid, from, item)
      if (!target) return { ...issue(i, prefix + '“' + item.name + '”has no reachable viewpoint.','unreachable'), canSkip, blocked:item }
      destination = target.point
      goal = { id: item.id, name: item.name, zone:item.zone, center: item.center, clearance: target.clearance }
    }
    const route = plan(grid, from, destination)
    if (!route) return { ...issue(i, prefix + 'No route available.','unreachable'), canSkip: !goal.home && targets>1 }
    legs.push({ goal, route, length: routeLength(route) })
    from = destination
  }
  return { ok: true, legs, skipped, length: legs.reduce((sum,leg) => sum+leg.length, 0) }
}
