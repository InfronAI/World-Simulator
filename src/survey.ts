import type { Sector } from './capture'

export const bands = ['Roll it up', 'Flatize', 'Slap'] as const
export const pct = (r: number) => (r*100).toFixed(1)+'%'
export const gapLabels = { up:'View Up', level:'View View', down:'Tilt down' }
export const gapTips = {
  near:'The lens is closer to the surface.Pull the distance and move across the edges.',
  glare:'Locally over-blowed. Avoid direct light and bring the clear edges around.',
  layers:'How deep is the gap?.View from the slope, separate the edges.',
  overlap:'Keep fixed reference and move slowly across to allow the adjacent image to overlap.'
}
export const cueLabels = {near:'Pull away',glare:'Avoid the light',layers:'Slash View',overlap:'Increase in overlap'}

export function bucket([hits, rays, views]:Sector) {
  if (!rays || !views) return 'unknown'
  if (hits/rays < .8) return 'gap'
  if (views < 2 || hits/rays < .95) return 'partial'
  return 'good'
}

export function summarize(sectors: Sector[]) {
  return bands.map((label, row) => {
    const cells = sectors.slice(row*12, row*12+12)
    const hits = cells.reduce((n,c)=>n+c[0],0)
    const total = cells.reduce((n,c)=>n+c[1],0)
    return { label, cells, ratio: total ? hits/total : null }
  })
}

// Each 4×4 tile summarizes sixteen rays. Merge adjacent cells for a small SVG.
export function heatPath(tiles:string, from:number, to:number) {
  let d = ''
  for (let y=0;y<24;y++) {
    let first = -1
    for (let x=0;x<=24;x++) {
      const n = tiles.charCodeAt(y*24+x)-65
      if (x<24 && n>=from && n<=to) {
        if (first<0) first=x
      } else if (first>=0) {
        d+='M'+first+' '+y+'h'+(x-first)+'v1H'+first+'Z'
        first=-1
      }
    }
  }
  return d
}
