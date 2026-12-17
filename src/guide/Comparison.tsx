import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { ChevronsLeftRight, Cuboid, Grip, LoaderCircle } from 'lucide-react'
import * as T from 'three'
import { decodeGeometry, groundGrid, removeContents } from '../geometry'
import { buildGrid, type Grid } from '../navigation'
import type { Room } from '../scene'

/** Keep the same projection for both sides, then release the GPU resources.
 * Resizing, dragging and keyboard input only change the CSS crop. */
function drawComparison(room: Room, geometry: T.BufferGeometry, target: HTMLCanvasElement[]) {
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true })
  const layer = new T.Group()
  try {
    renderer.localClippingEnabled = true
    renderer.setSize(1920, 1024, false)
    const scene = new T.Scene()
    const [width, height, depth] = room.size
    const camera = new T.OrthographicCamera(-4.8, 4.8, 2.56, -2.56, .1, 50)
    camera.zoom = .875
    camera.updateProjectionMatrix()
    const focus = new T.Vector3(.09, height * .5, -.14)
    camera.position.set(-8.4, 5.5, 11).add(focus)
    camera.lookAt(focus)
    scene.add(layer)
    layer.add(groundGrid(width, depth))
    const clippingPlanes = [
      new T.Plane(new T.Vector3(1, 0, 0), width / 2 - .31),
      new T.Plane(new T.Vector3(0, 0, -1), depth / 2 - .31),
    ]
    const mesh = new T.Mesh(geometry, new T.MeshBasicMaterial({ vertexColors: true, clippingPlanes }))
    layer.add(mesh)
    const { position, color, normal } = geometry.attributes
    // Sample vertices so points stay distinct even at a narrow reading width.
    const count = Math.floor(position.count / 5)
    const points = new T.BufferGeometry()
    const xyz = new T.BufferAttribute(new Float32Array(count * 3), 3)
    const rgb = new T.BufferAttribute(new Float32Array(count * 3), 3)
    for (let n = 0; n < count; n++) {
      const i = n * 5
      xyz.setXYZ(n, position.getX(i), position.getY(i), position.getZ(i))
      const luma = .30 * color.getX(i) + .59 * color.getY(i) + .11 * color.getZ(i)
      const brightness = (.22 + Math.sqrt(luma)) * (.92 - .34 * Math.abs(normal.getY(i)))
      rgb.setXYZ(n, .16 * brightness, brightness, .84 * brightness)
    }
    points.setAttribute('position', xyz)
    points.setAttribute('color', rgb)
    const cloud = new T.Points(points, new T.PointsMaterial({
      size: 2.1, vertexColors: true, sizeAttenuation: false, clippingPlanes,
    }))
    layer.add(cloud)
    target.forEach((canvas, i) => {
      mesh.visible = i === 0
      cloud.visible = !mesh.visible
      renderer.render(scene, camera)
      canvas.width = renderer.domElement.width
      canvas.height = renderer.domElement.height
      canvas.getContext('2d')!.drawImage(renderer.domElement, 0, 0)
    })
  } finally {
    removeContents(layer)
    renderer.dispose()
    renderer.forceContextLoss()
  }
}

export function Comparison({ room, onGrid }: { room: Room | null; onGrid: (grid: Grid) => void }) {
  const mesh = useRef<HTMLCanvasElement>(null)
  const points = useRef<HTMLCanvasElement>(null)
  const [status, setStatus] = useState<'ready' | 'loading' | 'error'>('loading')
  const [split, setSplit] = useState(47)
  useEffect(() => {
    if (!room) return
    const abort = new AbortController()
    async function load(data: Room) {
      const response = await fetch(data.meshUrl, { signal: abort.signal })
      if (!response.ok) throw new Error('Could not read grid')
      const geometry = await decodeGeometry(await response.arrayBuffer(), false)
      try {
        if (abort.signal.aborted) return
        onGrid(buildGrid(data.size, geometry.attributes.position.array as Float32Array, data.objects))
        drawComparison(data, geometry, [mesh.current!, points.current!])
        setStatus('ready')
      } finally { geometry.dispose() }
    }
    load(room).catch(() => { if (!abort.signal.aborted) setStatus('error') })
    return () => abort.abort()
  }, [room, onGrid])
  return <figure className="g-comparison">
    <div className="g-render" style={{ '--cut': split + '%' } as CSSProperties}>
      <canvas ref={mesh} aria-hidden/>
      <canvas ref={points} aria-hidden/>
      {status === 'ready' ? <>
        <span className="g-badge"><Grip/>Points</span>
        <span className="g-badge"><Cuboid/>Colored mesh</span>
        <input type="range" aria-label="Drag the line to contrast clouds with colour grids" min={0} max={100} value={split}
          aria-valuetext={`Dot-doo-dang ${split}%`} onChange={e => setSplit(e.target.valueAsNumber)}/>
        <span className="g-rule"><ChevronsLeftRight/></span>
      </> : status === 'error' ? <div className="g-fallback">
        {room?.queries.map(q => <img key={q.label} src={q.image} alt={q.label}/>)}
        <span>The current browser failed to render a model. The following is the living room.</span>
      </div> : <span role="status"><LoaderCircle className="spin"/>Recovering the daylight room…</span>}
    </div>
    <figcaption>
      <span>Sunroom · Full example</span>
      <span>{status === 'ready' ? 'Drag to compare vertices and surfaces' : 'ARKitScenes · 468267'}</span>
    </figcaption>
  </figure>
}
