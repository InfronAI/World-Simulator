import { useState } from 'react'
import { ArrowUpRight, Box, Search } from 'lucide-react'
import { search, type Room } from '../scene'
import { workspaceUrl } from '../routes'
import { Code, sizeMB } from './parts'
import { buildCommand } from './math'
import lesson from './data/lesson.json'

export function VoxelLab() {
  const [variant, setVariant] = useState(lesson.variants[1])
  return <>
    <div className="g-lab">
      <div className="g-lab-title">
        <strong><Box/>Voxel size<span className="g-print-value">{variant.voxel * 1000} mm</span></strong>
        <div role="group" aria-label="Voxel size" className="g-switch">
          {lesson.variants.map(v => <button key={v.voxel} aria-pressed={v === variant}
            onClick={() => setVariant(v)}>{v.voxel * 1000} mm</button>)}
        </div>
      </div>
      <div className="g-metrics" aria-live="polite">
        <div><small>Vertices</small><b>{variant.vertices.toLocaleString('en-US')}</b></div>
        <div><small>Triangles</small><b>{variant.triangles.toLocaleString('en-US')}</b></div>
        <div><small>room.glb size</small><b>{sizeMB(variant.bytes)}</b></div>
      </div>
      <p>These measurements use the 64-frame exercise. Select a voxel size to update the command. Start at 25 mm, use 16 mm for detail or 40 mm for a quick preview.</p>
    </div>
    <Code label="in room-starter Run in directory" text={buildCommand(variant.voxel)}/>
  </>
}

export function SearchLab({ room }: { room: Room }) {
  const [query, setQuery] = useState('sofa')
  const results = search(room.objects, query)
  return <div className="g-lab g-search">
    <label><Search/><input value={query} type="search" maxLength={80} placeholder="Search names and aliases" aria-label="Retrieving in the living room labels"
      onChange={e => setQuery(e.target.value)}/><small aria-live="polite">{results.length} / {room.objects.length} items</small></label>
    <div className="g-suggestions"><span>Try</span>{['sofa', 'window sofa', 'coffee table', 'fire extinguisher'].map(q =>
      <button key={q} onClick={() => setQuery(q)} aria-pressed={query === q}>{q}</button>)}</div>
    <div className="g-results">
      {results.map(o => <a key={o.id} href={workspaceUrl({ search: o.name })} target="_blank" rel="noopener" title={'View at the workstation' + o.name}>
        <img src={o.frame} alt=""/><span>{o.name}</span><ArrowUpRight/>
      </a>)}
      {!results.length && <p>No match. Check the name and aliases.</p>}
    </div>
  </div>
}

export function QueryPhotos({ room }: { room: Room }) {
  return <div className="g-photos">
    {room.queries.map((q, i) => <a download={'00' + i + '.png'} key={q.label} href={q.image}>
      <img alt={'It’s a stand-alone shot' + q.label} src={q.image}/><span>{q.label} <small>Download 00{i}.png</small></span>
    </a>)}
  </div>
}
