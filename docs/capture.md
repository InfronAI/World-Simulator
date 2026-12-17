# Calibrated RGB-D input

Use Python 3.11 and Node.js 22.18 or later on macOS or Linux. Run these commands from the project or extracted starter directory.

```sh
npm ci
python3.11 -m venv .venv
.venv/bin/python -m pip install -r tools/requirements.txt
.venv/bin/python tools/build_scene.py capture output/room.zip --voxel 0.025
```

In `capture/capture.json`, list frames with relative paths. Repeat the frame record for each viewpoint. Supply overlapping images of a static room.

```json
{
  "name": "Study",
  "source": "Local RGB-D",
  "size": [5.2, 2.35, 5.6],
  "frames": [{
    "rgb": "rgb/000.png",
    "depth": "depth/000.png",
    "intrinsics": [530, 530, 320, 240],
    "cameraToWorld": [[1,0,0,0],[0,-1,0,1.4],[0,0,-1,1],[0,0,0,1]]
  }],
  "objects": [],
  "queries": []
}
```

* Register color and depth at the same resolution. Use rectified images and single-channel 16-bit PNG for optical-axis depth in millimeters. Zero means invalid. The fusion range ends at 5.5 m.
* Store intrinsics as fx, fy, cx, cy in pixels. The camera axes point right, down and forward. The world is right-handed with Y up, the floor near zero and the room centered in XZ.
* Store the camera-to-world transform by row. Multiply a homogeneous column vector on the left by this matrix. Invert world-to-camera poses first. For a Y-up, backward-Z camera, right-multiply the pose by diag(1, -1, -1, 1) before world alignment.
* Hold out independent photos for localization. Measure several physical reference lengths. Calibrating one edge does not correct local distortion.

Open output/room.zip in World Simulator. The input folder and the starter ZIP contain raw observations and cannot be loaded as finished scenes.
