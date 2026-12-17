import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { unzlibSync } from 'fflate'
import { Crosshair } from 'lucide-react'
import type { Room } from '../scene'
import { formatVector, unproject } from './math'
import lesson from './data/lesson.json'
import depthUrl from './data/depth.zlib?url'

const { samples } = lesson
const { width, height } = samples[0]
const scale = [[255, 219, 115], [93, 236, 199], [30, 125, 171], [59, 48, 121], [17, 20, 41]]
const bound = (x: number, max: number) => Math.max(0, Math.min(Math.floor(x), max - 1))

function paintDepth(canvas: HTMLCanvasElement, depths: Uint16Array) {
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(width, height)
  depths.forEach((mm, i) => {
    if (!mm) return
    const fraction = Math.min(mm / 4000, .99999) * (scale.length - 1)
    const left = Math.floor(fraction)
    const progress = fraction - left
    for (let c = 0; c < 3; c++) {
      image.data[4 * i + c] = (1 - progress) * scale[left][c] + progress * scale[left + 1][c]
    }
    image.data[4 * i + 3] = 255
  })
  ctx.putImageData(image, 0, 0)
}

export function PixelLab({ room }: { room: Room }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [source, setSource] = useState<Uint16Array | null>(null)
  const [error, setError] = useState(false)
  const [index, setIndex] = useState(0)
  const [[u, v], setXY] = useState([128, 96])
  const sample = samples[index]
  const photo = room.objects.find(o => o.name === sample.subject)?.frame
  useEffect(() => {
    const abort = new AbortController()
    async function load() {
      const res = await fetch(depthUrl, { signal: abort.signal })
      if (!res.ok) throw new Error('Could not load depth chart')
      const raw = unzlibSync(new Uint8Array(await res.arrayBuffer()))
      if (raw.byteLength !== samples.length * width * height * 2) throw new Error('Incomplete bathymetry')
      setSource(new Uint16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2))
    }
    load().catch(() => { if (!abort.signal.aborted) setError(true) })
    return () => abort.abort()
  }, [])
  useEffect(() => {
    if (source && canvas.current) paintDepth(canvas.current, source.subarray(index * width * height, (index + 1) * width * height))
  }, [source, index])
  const depth = source?.[index * width * height + v * width + u]
  const result = depth && unproject(sample, u, v, depth)
  const marker = <span className="g-cross" style={{ left: (u + .5) / width * 100 + '%', top: (v + .5) / height * 100 + '%' }}/>
  function select(e: MouseEvent<HTMLButtonElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    if (!e.detail) return setXY([128, 96])
    setXY([bound((e.clientX - rect.left) / rect.width * width, width),
      bound((e.clientY - rect.top) / rect.height * height, height)])
  }
  function nudge(e: KeyboardEvent<HTMLButtonElement>) {
    const step = e.shiftKey ? 10 : 1
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
    if (!dx && !dy) return
    e.preventDefault()
    setXY([bound(u + dx * step, width), bound(v + dy * step, height)])
  }
  if (error || !photo) return <p>Depth preview unavailable. See capture/depth in the exercise.</p>
  return <div className="g-lab">
    <div className="g-lab-title">
      <strong><Crosshair/>Select a pixel</strong>
      <div className="g-switch" aria-label="Select Model Frame" role="group">
        {samples.map((s, i) => <button key={s.source} aria-pressed={index === i}
          onClick={() => { setIndex(i); setXY([128, 96]) }}>{s.subject}</button>)}
      </div>
    </div>
    <div className="g-pair">
      <div>
        <button className="g-pick" onClick={select} onKeyDown={nudge} aria-label="Pick a color pixel. Use arrows to move and Enter to reset.">
          <img width={width} height={height} src={photo} alt={sample.subject}/>{marker}
        </button>
        <small>Color image · {sample.rgb}</small>
      </div>
      <div>
        <button className="g-pick" onClick={select} onKeyDown={nudge} aria-label="Pick a depth pixel. Use arrows to move and Enter to reset.">
          <canvas width={width} height={height} ref={canvas}/>{marker}
        </button>
        <small>Depth map <span className="g-scale"/> Near → Far</small>
      </div>
    </div>
    <div className="g-metrics" aria-live="polite">
      <div><small>Pixels (u, v)</small><b>({u}, {v})</b></div>
      <div><small>Depth Z</small><b>{depth === undefined ? 'Reading' : depth + ' mm'}</b></div>
      <div><small>World Coordinates (X, Y, Z) · m</small><b>{result ? '(' + formatVector(result.world) + ')' : depth === undefined ? '…' : 'Skipped invalid depth'}</b></div>
    </div>
    <details>
      <summary>Camera parameters for frame {sample.frame}</summary>
      <p>Contents [fx, fy, cx, cy] = [{sample.intrinsics.join(', ')}].Current pixel in camera coordinates {result ? '(' + formatVector(result.camera) + ') m' : 'Unknown'}.</p>
      <pre>{'cameraToWorld =\n' + sample.cameraToWorld.map(row => '[' + row.map(n => n.toFixed(6).padStart(9)).join('  ') + ']').join('\n')}</pre>
      <p>Click either image. Use arrows to move one pixel or Shift and arrows to move ten. Press Enter to reset. Depth comes from the original 16-bit image.</p>
    </details>
  </div>
}
