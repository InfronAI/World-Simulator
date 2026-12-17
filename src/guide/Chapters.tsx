import { Download } from 'lucide-react'
import { Chapter, Code, WorkLink, type Progress } from './parts'
import starter from './data/room-starter.zip?url'
import { GridLab } from './GridLab'
import { PixelLab } from './PixelLab'
import { QueryPhotos, SearchLab, VoxelLab } from './Labs'
import type { Grid } from '../navigation'
import type { Room } from '../scene'
import lesson from './data/lesson.json'

const setup = `npm ci
python3.11 -m venv .venv
.venv/bin/python -m pip install -r tools/requirements.txt`
const testEnvironment = `node -v
.venv/bin/python -c "import cv2, open3d, numpy; print('RGB-D OK')"`
const readFrame = `import ARKit

func startCapture(_ session: ARSession) -> Bool {
    guard ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)
    else { return false }
    let config = ARWorldTrackingConfiguration()
    config.frameSemantics.insert(.sceneDepth)
    session.run(config)
    return true
}

func readFrame(_ frame: ARFrame) -> (
    time: TimeInterval, rgb: CVPixelBuffer, depth: CVPixelBuffer,
    intrinsics: [Float], pose: [[Float]]
)? {
    guard case .normal = frame.camera.trackingState,
          let depth = frame.sceneDepth?.depthMap else { return nil }
    let k = frame.camera.intrinsics
    let pose = frame.camera.transform
    let rows = (0..<4).map { r in (0..<4).map { c in pose[c][r] } }
    return (frame.timestamp, frame.capturedImage, depth,
            [k[0][0], k[1][1], k[2][0], k[2][1]], rows)
}`
const manifest = `{
  "name": "My living room",
  "source": "Local RGB-D",
  "size": [5.2, 2.35, 5.6],
  "frames": [
    {
      "rgb": "rgb/000.png",
      "depth": "depth/000.png",
      "intrinsics": [530, 530, 320, 240],
      "cameraToWorld": [
        [1,  0,  0, 0],
        [0, -1,  0, 1.4],
        [0,  0, -1, 1],
        [0,  0,  0, 1]
      ]
    }
  ],
  "objects": [],
  "queries": []
}`
const sampleObject = lesson.exampleObject
const objectEntry = `{
  "name": "Coffee table",
  "terms": "${sampleObject.terms}",
  "frame": ${sampleObject.frame},
  "center": [${sampleObject.center.join(', ')}],
  "size": [${sampleObject.size.join(', ')}],
  "yaw": ${sampleObject.yaw},
  "pinned": true
}`
const reproduce = `bash tools/download_demo.sh .cache/arkitscenes --geometry
.venv/bin/python tools/build_scene.py .cache/arkitscenes .cache/sunroom.zip --demo`
const evaluate = `node tools/evaluate.mjs .cache/arkitscenes .cache/localization.csv
node tools/evaluate_geometry.mjs .cache/arkitscenes
npm test`
const manifestUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(manifest + '\n')

export function Chapters({ room, grid, progress }: { room: Room | null; grid: Grid | null; progress: Progress }) {
  return <>
    <Chapter id="setup" progress={progress} check="The environment prints RGB-D OK.">
      <p>Download and extract the exercise. Open a terminal in room-starter, next to package.json. Use Node.js 22.18 or later and Python 3.11.</p>
      <a href={starter} download="room-starter.zip"><Download/> Download the 64-frame exercise</a>
      <Code text={setup} label="Install dependencies"/>
      <Code text={testEnvironment} label="Check the environment"/>
    </Chapter>
    <Chapter id="capture" progress={progress} check="Each color image has aligned depth, intrinsics and a camera pose.">
      <p>The exercise already contains a calibrated capture. To collect your own on a Mac, run these commands in the full project and open the phone capture panel.</p>
      <Code label="Mac setup" text={'npm ci\nnpm run setup:capture\nnpm run dev -- --port 5186'}/>
      <h3 id="phone-guide">Capture a room with World Capture</h3>
      <p>Install the iOS app from Xcode. Pair the phone and Mac on a trusted network and keep the app in the foreground. Walk slowly, keeping some of the previous view in each frame. Move sideways to see around corners. Include floor edges and doorways, then check for missing views before sending the scan.</p>
      <WorkLink params={{import:'1'}}>Open phone capture</WorkLink>
      <details><summary>Build a calibrated RGB-D input</summary>
        <p>For devices supporting scene depth, sample color and depth at the same timestamp. Align resolutions and rescale intrinsics. Convert the camera axes to right, down, forward before export. Save depth in millimeters as 16-bit PNG.</p>
        <Code language="swift" label="Read one ARKit frame" text={readFrame}/>
        <Code label="capture/capture.json" text={manifest} language="json"/>
        <a download="capture.json" href={manifestUrl}>Download template</a>
      </details>
    </Chapter>
    <Chapter id="points" progress={progress} check="The coffee table sample has a center depth of 1,455 mm at pixel (128, 96).">
      <p>Depth gives the distance along the optical axis. Subtract the principal point, divide by focal length and multiply by depth to get camera coordinates. Apply the pose to express the point in the room.</p>
      {room && <PixelLab room={room}/>}
    </Chapter>
    <Chapter id="fusion" progress={progress} check="The build produces output/room.zip with a mesh and feature index.">
      <p>Fuse nearby depth observations into a signed distance field, extract its zero surface and project color from compatible views. Compare voxel sizes before running the command in room-starter.</p>
      <VoxelLab/>
      <WorkLink params={{example:'rescan',track:'1'}}>Inspect aligned scans</WorkLink>
    </Chapter>
    <Chapter id="measure" progress={progress} check="Measure the same edge twice and check an independent length.">
      <p>Open output/room.zip in the workspace. Choose Measure and select two visible endpoints. Calibrate with a long reference edge if needed. Avoid gaps and thin surfaces.</p>
      <WorkLink params={{open:'1'}}>Import a scene</WorkLink> <WorkLink params={{example:'practice'}}>Open the practice scene</WorkLink>
    </Chapter>
    <Chapter id="search" progress={progress} check="The name and alias select the same box and source photograph.">
      <p>Give each object a name and alternate search terms. Check the box center, dimensions and rotation against the original view.</p>
      <Code label="Object record" text={objectEntry} language="json"/>
      {room && <SearchLab room={room}/>}
      <WorkLink params={{piece:'1',labels:'0'}}>Move the coffee table</WorkLink>
    </Chapter>
    <Chapter id="pose" progress={progress} check="Compare an accepted camera pose against the query image.">
      <p>Download a held-out view and load it in Photo localization. The solver matches image features to 3D landmarks and checks their projections. If too few agree, try a wider view with distinct features.</p>
      {room && <QueryPhotos room={room}/>}
      <WorkLink params={{mode:'locate'}}>Locate a photo</WorkLink>
      <Code label="Query records" language="json" text={JSON.stringify([lesson.query], null, 2)}/>
    </Chapter>
    <Chapter id="navigation" progress={progress} check="The rover avoids furniture and rejects a destination inside the table.">
      <p>Inspect the walkable cells. Choose a free destination, then try a blocked cell. In the full scene, enter <code>go to Coffee table, go to window sofa, return to start</code>.</p>
      {grid && <GridLab grid={grid}/>}
      <WorkLink params={{mode:'simulate'}}>Drive the rover</WorkLink> <WorkLink params={{changes:'demo'}}>Compare layouts</WorkLink> <WorkLink params={{join:'demo'}}>Join rooms</WorkLink>
    </Chapter>
    <Chapter id="verify" progress={progress} check="Reopen the exported scene and repeat the checks. Record failures and areas to rescan.">
      <p>To reproduce the full Sunroom, work in the repository root. The evaluation scripts read the bundled scene. Compare your rebuilt archive separately.</p>
      <Code text={setup} label="Prepare the repository"/>
      <Code text={reproduce} label="Download and reconstruct"/>
      <Code text={evaluate} label="Evaluate the bundled scene"/>
      <Code text={'npm run build\nnpm run portable'} label="Build the static site and offline viewer"/>
    </Chapter>
  </>
}
