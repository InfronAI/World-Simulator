import type { Ground } from './navigation'
import type { Landmark } from './scene'

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[,.?!]/g, ' ').trim()
const travel = /^(?:go to|take me to|navigate to|drive to)(?:\s+|$)/
const find = /^(?:find|show me|show|locate)(?:\s+|$)/
const clean = (s: string) => s.trim().replace(/^(?:the|a|an)\s+/, '')

function matches(objects: Landmark[], text: string) {
  const phrase = clean(text)
  if (!phrase) return []
  const exact = objects.filter(o => normalize(o.name).replaceAll(' ', '') === phrase.replaceAll(' ', ''))
  if (exact.length) return exact
  const words = phrase.split(/\s+/)
  return objects.filter(o => {
    const data = normalize(o.name + ' ' + o.terms + ' ' + (o.zone ?? ''))
    return words.every(word => data.includes(word))
  })
}

export function planarDistance(a: Landmark, b: Landmark) {
  return Math.hypot(a.center[0] - b.center[0], a.center[2] - b.center[2])
}

export function nearby(objects: Landmark[], item: Landmark) {
  return objects.filter(other => other.id !== item.id).map(other => ({
    item: other, meters: planarDistance(item, other),
  })).sort((a, b) => a.meters - b.meters)
}

export interface Intent {
  action: 'go' | 'find'
  items: Landmark[]
  hint?: string
}

export function resolveIntent(objects: Landmark[], query: string, robot?: Ground): Intent {
  const normalized = normalize(query).slice(0, 100).replace(/^please\s+/, '')
  const action = travel.test(normalized) ? 'go' : 'find'
  if (!normalized) return { action, items: objects }
  const target = clean(normalized.replace(travel, '').replace(find, ''))
  // A literal name can contain a spatial relation.
  const literal = objects.filter(o => normalize(o.name).replaceAll(' ','') === target.replaceAll(' ',''))
  if (literal.length) return { action, items: literal }
  const zone = [...new Set(objects.flatMap(o => o.zone ? [normalize(o.zone)] : []))]
    .sort((a,b) => b.length-a.length).find(name => target === name || target.startsWith(name+' '))
  if (zone) {
    const local = objects.filter(o => o.zone && normalize(o.zone) === zone)
    const suffix = target.slice(zone.length).trim()
    return {action, items: suffix ? matches(local,suffix) : local}
  }
  const local = /^nearest (.+)$/.exec(target)
  if (local && robot) {
    const dist = (o: Landmark) => Math.hypot(o.center[0]-robot[0], o.center[2]-robot[1])
    const items = matches(objects, local[1]).sort((a,b) => dist(a)-dist(b))
    return { action, items: items.slice(0,1), hint: 'Nearest to the rover on the floor plan' }
  }
  const relation = /^(.+?)\s+(near|nearest to|farthest from|next to|by|left of|right of|above)\s+(.+)$/.exec(target)
  if (relation) {
    const ref = matches(objects, relation[3])
    const kind = relation[2]
    const ranked = kind === 'nearest to' || kind === 'farthest from'
    const candidates = matches(objects, relation[1])
    if (ref.length && candidates.length) {
      const pairs = candidates.flatMap(item => ref.flatMap(anchor => {
        if (item.id === anchor.id) return []
        const x = item.center[0] - anchor.center[0]
        const y = item.center[1] - anchor.center[1]
        const dist = planarDistance(item, anchor)
        if (kind === 'left of' && x > -.05 || kind === 'right of' && x < .05) return []
        if (kind === 'above' && (y <= 0 || dist > Math.hypot(anchor.size[0], anchor.size[2]) / 2 + .12)) return []
        if (!ranked && dist > Math.hypot(anchor.size[0], anchor.size[2])/2 +
          Math.hypot(item.size[0], item.size[2])/2 + 1.3) return []
        return [{ item, anchor, dist }]
      })).sort((a,b) => (a.dist - b.dist) * (kind === 'farthest from' ? -1 : 1))
      if (!pairs.length) return { action, items: [] }
      const items = [...new Set(pairs.map(x => x.item))]
      return { action, items: ranked ? items.slice(0, 1) : items,
        hint: kind.endsWith(" of") ? "Directions use the top view" : `Horizontal distance to ${pairs[0].anchor.name}: ${pairs[0].dist.toFixed(2)} m` }
    }
  }
  return { action, items: matches(objects, target) }
}
