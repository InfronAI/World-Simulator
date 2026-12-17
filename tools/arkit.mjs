// ARKitScenes world-to-camera trajectory to the viewer's meter-scale world.
import { readFileSync } from 'node:fs'
import { Matrix4, Quaternion, Vector3 } from 'three'

export function readTrajectory(path, registration = new Matrix4()) {
  // Same room alignment as sunroom.py.
  const c = Math.cos(.02), s = Math.sin(.02)
  const align = new Matrix4().set(c,s,0,.11, 0,0,1,1.415, s,-c,0,1.35, 0,0,0,1).multiply(registration)
  const frames = readFileSync(path, 'utf8').trim().split('\n').map(line => {
    const [time, rx, ry, rz, x, y, z] = line.trim().split(/\s+/).map(Number)
    const axis = new Vector3(rx, ry, rz)
    const angle = axis.length()
    const pose = new Matrix4().makeRotationAxis(axis.normalize(), angle)
      .setPosition(x, y, z).invert().premultiply(align)
    return { time, pose }
  })
  return (time, interpolate = false) => {
    const frame = frames.reduce((a, b) => Math.abs(a.time-time) < Math.abs(b.time-time) ? a : b)
    if (Math.abs(frame.time-time) <= .002) return frame.pose.clone()
    if (!interpolate) throw new Error('Unsynchronized trajectory')
    const i = frames.findIndex(f => f.time > time)
    if (i < 1 || frames[i].time - frames[i-1].time > .15) throw new Error('Gap in trajectory')
    const a = frames[i-1], b = frames[i]
    const f = (time - a.time) / (b.time - a.time)
    const p = new Vector3().setFromMatrixPosition(a.pose).lerp(new Vector3().setFromMatrixPosition(b.pose), f)
    const q = new Quaternion().setFromRotationMatrix(a.pose).slerp(new Quaternion().setFromRotationMatrix(b.pose), f)
    return new Matrix4().makeRotationFromQuaternion(q).setPosition(p)
  }
}

export function summary(values) {
  if (!values.length) return null
  const sorted = values.toSorted((a, b) => a - b)
  const mean = sorted.reduce((s, a) => s + a, 0) / sorted.length
  const quantile = p => sorted[Math.ceil(p * sorted.length) - 1]
  return { mean, median: quantile(.5), p90: quantile(.9) }
}
