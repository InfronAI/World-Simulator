// Compare against the independently captured ARKit trajectory. Its scan is
// registered to the map by ICP, so these are consistency checks, not survey truth.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Matrix4, Vector3 } from 'three'
import { PNG } from 'pngjs'
import { unzipSync } from 'fflate'
import { readTrajectory, summary } from './arkit.mjs'
import { estimatePose, readIndex, photoCalibration } from '../src/localization.ts'

const { positionals: [root, csv], values } = parseArgs({
  options: { sample: { type: 'string' }, portrait: { type: 'boolean' },
    video: { type: 'boolean' }, 'fit-scale': { type: 'boolean' } }, allowPositionals:true,
})
if (!root) throw new Error('Specify the folder containing the extracted ARKitScenes scans.')
if ((values.video && values.sample) || (values['fit-scale'] && !values.video)) {
  throw Error('Use --sample path.zip or --video [--fit-scale] separately.')
}
const folder = join(root, '47331265/47331265_frames')
const scenePath = 'public/scenes/sunroom/'
const source = values.video ? 'src/guide/data/room-video.zip' : values.sample
const archive = source && unzipSync(readFileSync(source))
const read = key => archive ? archive[key] : readFileSync(scenePath + key)
const scene = JSON.parse(new TextDecoder().decode(read('scene.json')))
if (values.sample && (scene.capture?.input !== 'sample' || scene.capture.extension || scene.workspace ||
  scene.capture.extracted !== 64 || (scene.capture.referenceScan ?? '47331262') !== '47331262')) {
  throw Error('Use a fresh 64-frame --sample reconstruction. Other scans could contain the held-out queries.')
}
// The video has an arbitrary origin and yaw. Align its 3D index to the original
// room once, without consulting any of the 576 poses used for comparison.
let registration
if (values.video) {
  const transforms = JSON.parse(readFileSync('src/guide/data/video-registration.json','utf8'))
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  if (digest(read('features.bin')) !== transforms.videoIndex ||
      digest(readFileSync(scenePath+'features.bin')) !== transforms.referenceIndex) {
    throw Error('Video or reference features changed. Regenerate the registration using prepare_video.py.')
  }
  registration = values['fit-scale'] ? transforms.similarity : transforms.rigid
}
const kernel = new Uint8Array(readFileSync('src/hamming.wasm')).buffer
const index = readIndex(new Uint8Array(read('features.bin')).buffer, scene.features.counts, kernel)
const cv = createRequire(import.meta.url)('@techstark/opencv-js')
await new Promise(resolve => cv.then(() => resolve()))

const transform = new Matrix4().set(
  .965288559, -.261089397, .007093997, -.957284799,
  .261085721, .965314522, .001455750, -1.08665086,
  -.007228019, .000446923, .999973778, .095597075,
  0, 0, 0, 1,
)
const reference = readTrajectory(join(folder, 'lowres_wide.traj'), transform)
const calibration = photoCalibration(scene.features,values.portrait ? 3/4 : 4/3)

function query(file) {
  const png = PNG.sync.read(readFileSync(join(folder, 'lowres_wide', file)))
  const mat = cv.matFromArray(png.height, png.width, cv.CV_8UC4, png.data)
  const out = new cv.Mat()
  cv.resize(mat, out, new cv.Size(384, 288))
  let data = new Uint8ClampedArray(out.data)
  if (values.portrait) {
    const turned = new cv.Mat()
    cv.rotate(out,turned,cv.ROTATE_90_CLOCKWISE)
    data = new Uint8ClampedArray(turned.data)
    turned.delete()
  }
  mat.delete()
  out.delete()
  return { width:calibration.width, height:values.portrait ? 384 : 288, data }
}

const files = readdirSync(join(folder, 'lowres_wide')).filter(f => f.endsWith('.png')).sort()
if (files.length !== 576) throw new Error('The evaluation requires all 576 frames of scan 47331265.')
const positions = [], angles = [], times = []
const rows = ['file,accepted,translation_m,rotation_deg,confidence,solve_ms']
for (const [i, file] of files.entries()) {
  const expected = reference(Number(file.slice(9, -4)))
  if (values.sample) expected.premultiply(new Matrix4().makeTranslation(...scene.capture.origin.map(v => -v)))
  if (values.portrait) expected.multiply(new Matrix4().makeRotationZ(-Math.PI/2))
  const image = query(file)
  const start = performance.now()
  let row = [file, 0, '', '', '']
  try {
    const pose = estimatePose(cv, image, index, calibration.focal, scene.size)
    const up = new Vector3(...pose.up), ahead = new Vector3(...pose.forward)
    const measured = new Matrix4().makeBasis(ahead.clone().cross(up), up.negate(), ahead)
      .setPosition(...pose.position)
    if (registration) {
      // Apply scale only to the camera center, never to the axes used for angle error.
      measured.setPosition(new Vector3(...pose.position).multiplyScalar(registration.scale))
        .premultiply(new Matrix4().makeRotationY(registration.yaw).setPosition(...registration.shift))
    }
    const delta = expected.invert().multiply(measured)
    const e = delta.elements
    positions.push(new Vector3().setFromMatrixPosition(delta).length())
    angles.push(Math.acos(Math.min(1, Math.max(-1, (e[0] + e[5] + e[10] - 1) / 2))) * 180 / Math.PI)
    row = [file, 1, positions.at(-1).toFixed(5), angles.at(-1).toFixed(4), pose.confidence]
  } catch (err) {
    if (!(err instanceof Error && err.message.includes('Insufficient matches'))) throw err
  }
  times.push(performance.now() - start)
  rows.push([...row, times.at(-1).toFixed(2)].join(','))
  if ((i+1) % 50 === 0) console.error('Evaluated', i+1, '/', files.length)
}
if (csv) writeFileSync(csv, rows.join('\n') + '\n')
console.log(JSON.stringify({
  registration,
  total: files.length, accepted: positions.length, rejected: files.length - positions.length,
  within25cm10deg: positions.filter((d, i) => d <= .25 && angles[i] <= 10).length,
  translationMetersAccepted: summary(positions), rotationDegreesAccepted: summary(angles),
  solveTimeMsAll: summary(times),
}, null, 2))
