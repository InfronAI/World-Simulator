# Capture a room

Use a Mac with Node.js 22.18 or later and Python 3.11. The setup script creates a local Python environment and downloads depth and object detection models. The browser demo works independently of these downloads.

```sh
npm ci
npm run setup:capture
npm run dev -- --port 5186
```

Open the [capture panel](http://127.0.0.1:5186/?import=1). To keep test data separate, set WORLD_SIMULATOR_DATA to a dedicated directory before starting the server. The default Mac library is under ~/Library/Application Support/World Simulator/Scenes.

## World Capture for iOS

1. Open [the Xcode project](../ios/WorldCapture.xcodeproj) on your Mac. Choose the WorldCapture target, set a development team and use a unique bundle identifier if required. Select a compatible physical device running iOS 17 or later and run the app.
2. Allow camera and local network access. Pair with the workspace on a trusted Wi-Fi network. Keep the app in the foreground during transfers.
3. Start in a static, well-lit area. Walk slowly with the camera aimed at a recognizable corner. Overlap views and move sideways to reveal depth. Include floor edges, furniture legs and both sides of each doorway.
4. Review missing directions on the phone. Finish the scan and select it on the Mac. Keep every original batch on the device if you plan to refine textures or fill gaps.
5. Build a scene and inspect its source views. Verify automatic object boxes before using them as targets. Check a known length and validate the scale against a second distance.

## Video input

Record a continuous 15–60 second walkthrough with the rear camera at 1× zoom. Avoid cuts, digital zoom and long rotations in place. Measure the lens height above the floor. Import the video locally or use the temporary phone upload page. Enter the camera height for scale. Video-derived depth and scale are estimates.

Temporary phone uploads use local HTTP. Use a trusted network. Exported scene archives can contain room images, object positions and camera poses. Review their contents before sharing.

## Review and refine

Use Quality analysis to compare the model with the original viewpoints. Highlight estimated surfaces to identify visual fills. Revisit missing areas with fixed landmarks visible in both captures. Save refinements as separate copies. Review the same camera position before and after refinement, and check the floor separately before planning a route.

To join rooms, select the same physical opening in both scans. Check its width, orientation and retained sides before accepting the preview. If a route cannot cross, inspect the threshold for missing floor or insufficient clearance. To compare furniture changes, choose versions with a common starting frame and scale.

The [public practice archives](../release/Scan-Practice/SOURCE.txt) use simulated capture data. Their original scan ZIP is an input. The room and refined ZIPs are finished scenes.
