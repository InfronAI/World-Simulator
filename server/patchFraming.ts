import type { BufferGeometry } from 'three'
import type { ReviewView } from '../src/capture.ts'
import type { Viewpoint } from '../src/viewpoints.ts'
import { patchEdges, sample } from '../src/patchEdges.ts'
import { findStations } from './patchStations.ts'

export function patchFraming(mesh:BufferGeometry,support:Uint8Array,shot:Viewpoint,target:ReviewView,shots?:Viewpoint[]) {
  const result=patchEdges(mesh,support,shot,target)
  if(!result) return
  const {nearCue,framing,probes}=result
  if (!framing || !probes) return {nearCue}
  if (shots?.length) {
    const {tree,eye,ray,region,direction}=probes
    const indices:number[]=[]
    region.pixels.forEach((p,i)=>{ if (p) indices.push(i) })
    framing.stations=findStations(tree,shots,eye,ray,framing,
      sample(indices,96).map(direction),indices.map(direction))
  }
  return {nearCue,framing}
}
