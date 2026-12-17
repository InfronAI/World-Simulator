import * as T from 'three'
import { Line2 } from 'three/addons/lines/Line2.js'
import { LineMaterial } from 'three/addons/lines/LineMaterial.js'
import { LineGeometry } from 'three/addons/lines/LineGeometry.js'
import { BUFFER, CELL, OBSTACLE, OPEN, RADIUS, type Grid, type Ground } from './navigation'
import type { CameraPose, Distance, Landmark, Vec3 } from './scene'

const MINT = 0x6df8d2
const AMBER = 0xffc776
const front = { transparent: true, depthTest: false, depthWrite: false }

function line(points: T.Vector3[], color = MINT, linewidth = 1.7) {
  const shape = new LineGeometry().setPositions(points.flatMap(p => p.toArray()))
  const object = new Line2(shape, new LineMaterial({ color, linewidth, ...front }))
  object.renderOrder = 6
  return object
}

function dot(position: T.Vector3, radius: number, color: number) {
  const marker = new T.Mesh(new T.SphereGeometry(radius, 16, 12),
    new T.MeshBasicMaterial({ color, ...front }))
  marker.position.copy(position)
  marker.renderOrder = 7
  return marker
}

export function bounds(obj: Landmark) {
  const group = new T.Group()
  const box = new T.BoxGeometry(...obj.size)
  group.add(new T.Mesh(box, new T.MeshBasicMaterial({ color: MINT, opacity: .09, ...front })))
  const stroke = new T.LineSegments(new T.EdgesGeometry(box), new T.LineBasicMaterial({ color: MINT, ...front }))
  stroke.renderOrder = 4
  group.add(stroke)
  group.position.fromArray(obj.center)
  group.rotation.y = obj.yaw
  return group
}

export function obstacle(item: Landmark) {
  const box = new T.BoxGeometry(...item.size)
  const body = new T.Mesh(box, new T.MeshStandardMaterial({
    color: 0xe99b4c, metalness: .08, roughness: .67, transparent: true, opacity: .86,
  }))
  body.add(new T.LineSegments(new T.EdgesGeometry(box), new T.LineBasicMaterial({ color: 0xffd098 })))
  body.position.fromArray(item.center)
  body.rotation.y = item.yaw
  return body
}

export function capturePath(points: Vec3[], color = AMBER) {
  const group = new T.Group()
  if (points.length < 2) return group
  // Break the line at registration gaps so the display does not imply an observed route.
  let segment: T.Vector3[] = []
  for (const xyz of points) {
    const p = new T.Vector3(...xyz)
    if (segment.length && p.distanceTo(segment.at(-1)!) > 1.1) {
      if (segment.length > 1) group.add(line(segment, color, 1.8))
      segment = []
    }
    segment.push(p)
  }
  if (segment.length > 1) group.add(line(segment, color, 1.8))
  group.add(dot(new T.Vector3(...points[0]), .055, MINT), dot(new T.Vector3(...points.at(-1)!), .055, color))
  return group
}

export function measures(records: Distance[], start: Vec3 | null, hover: Vec3 | null) {
  const group = new T.Group()
  for (const record of records) {
    const a = new T.Vector3(...record.start), b = new T.Vector3(...record.end)
    group.add(line([a, b], MINT, 2.4), dot(a, .035, MINT), dot(b, .035, MINT))
  }
  if (start) {
    const a = new T.Vector3(...start)
    group.add(dot(a, .032, AMBER))
    if (hover) group.add(line([a, new T.Vector3(...hover)], AMBER))
  }
  return group
}

export function frustum(pose: CameraPose) {
  const group = new T.Group()
  const center = new T.Vector3(...pose.position)
  const up = new T.Vector3(...pose.up), forward = new T.Vector3(...pose.forward)
  const right = new T.Vector3().crossVectors(forward, up)
  const h = .95 * Math.tan(T.MathUtils.degToRad(pose.verticalFov / 2))
  const corners = [[-1, 1], [1, 1], [1, -1], [-1, -1]].map(([x, y]) =>
    center.clone().addScaledVector(forward, .95).addScaledVector(up, y * h).addScaledVector(right, x * h * pose.aspect))
  group.add(dot(center, .06, MINT), line([...corners, corners[0]]))
  for (const p of corners) group.add(line([center, p]))
  const geometry = new T.BufferGeometry().setFromPoints([center, ...corners])
  geometry.setIndex([0,1,2, 0,2,3, 0,3,4, 0,4,1, 1,2,3, 1,3,4])
  group.add(new T.Mesh(geometry, new T.MeshBasicMaterial(
    { ...front, side: T.DoubleSide, color: MINT, opacity: .095 })))
  return group
}

export function navSurface(grid: Grid) {
  const data = new Uint8Array(grid.cells.length * 4)
  grid.cells.forEach((state, i) => {
    const rgba = state === OPEN ? [56, 236, 186, 119] : state === BUFFER ? [241, 168, 82, 100]
      : state === OBSTACLE ? [221, 86, 59, 136] : [20, 27, 30, 80]
    data.set(rgba, i * 4)
  })
  const map = new T.DataTexture(data, grid.columns, grid.rows)
  map.colorSpace = T.SRGBColorSpace
  map.flipY = true
  map.needsUpdate = true
  const plane = new T.Mesh(new T.PlaneGeometry(grid.columns * CELL, grid.rows * CELL),
    new T.MeshBasicMaterial({ map, transparent: true, depthWrite: false }))
  plane.rotation.x = -Math.PI / 2
  plane.position.y = .12
  return plane
}

export function routeOverlay(path: Ground[]) {
  const group = new T.Group()
  const points = path.map(([x, z]) => new T.Vector3(x, .135, z))
  if (points.length) {
    const outline = line(points, 0x16453e, 5.2)
    const route = line(points, MINT, 2.8)
    outline.material.depthTest = route.material.depthTest = true
    outline.renderOrder = 5
    group.add(outline, route)
    const goal = points.at(-1)!
    const ring = new T.Mesh(new T.RingGeometry(.095, .13, 36),
      new T.MeshBasicMaterial({ color: MINT, ...front }))
    ring.rotation.x = -Math.PI / 2
    ring.position.copy(goal)
    group.add(ring, dot(goal, .04, MINT))
  }
  return group
}

export function robotBody() {
  const group = new T.Group()
  function cylinder(radius: number, height: number, level: number, color: number) {
    const shell = new T.Mesh(new T.CylinderGeometry(radius, radius, height, 48),
      new T.MeshStandardMaterial({ color, roughness: .5 }))
    shell.position.y = level
    group.add(shell)
    return shell
  }
  cylinder(RADIUS, .12, .11, 0x152628)
  cylinder(RADIUS, .07, .2, 0xf5fffd)
  cylinder(.076, .052, .258, 0x1c3233)
  cylinder(.078, .012, .29, MINT)
  const lens = new T.Mesh(new T.BoxGeometry(.13, .035, .03),
    new T.MeshBasicMaterial({ color: MINT }))
  lens.position.set(0, .17, .17)
  group.add(lens)
  const triangle = new T.ConeGeometry(.085, .14, 3)
  const arrow = new T.Mesh(triangle, new T.MeshBasicMaterial({ color: 0x66ffdc }))
  arrow.rotation.x = Math.PI / 2
  arrow.position.set(0, .16, .31)
  group.add(arrow)
  const halo = new T.Mesh(new T.RingGeometry(.215, .235, 48), new T.MeshBasicMaterial({ color: MINT }))
  halo.rotation.x = -Math.PI / 2
  halo.position.y = .155
  group.add(halo)
  return group
}
