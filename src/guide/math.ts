import type { Vec3 } from '../scene'

export interface Calibration {
  intrinsics: number[]
  cameraToWorld: number[][]
}

// capture.json stores z-depth along the optical axis, in millimeters.
export function unproject({ intrinsics, cameraToWorld }: Calibration, u: number, v: number, depth: number) {
  const z = depth / 1000
  if (!(z > 0 && z < 5.5)) return null
  const [fx, fy, cx, cy] = intrinsics
  const camera: Vec3 = [(u - cx) * z / fx, (v - cy) * z / fy, z]
  const world = cameraToWorld.slice(0, 3).map(([a, b, c, t]) =>
    a * camera[0] + b * camera[1] + c * z + t) as Vec3
  return { camera, world }
}

export function formatVector(point: number[]) {
  return point.map(n => n.toFixed(3)).join(', ')
}

export function buildCommand(voxel: number) {
  return '.venv/bin/python tools/build_scene.py capture output/room.zip --voxel ' + voxel.toFixed(3)
}
