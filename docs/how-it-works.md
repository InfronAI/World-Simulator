# How World Simulator works

[Download the Sunroom demo](https://raw.githubusercontent.com/InfronAI/World-Simulator/main/docs/world-simulator.mp4) · [Run it locally](../README.md#try-a-mission) · [Check the experiments](validation.md)

The room mesh, photo index and floor grid share coordinates. A photograph can place a camera in that room. A furniture edit can change which floor cells the rover can reach. The workbench keeps the source observations available for comparison.

## Capture and reconstruct

| Starting material | What happens next |
| --- | --- |
| [World Capture for iPhone](mobile-capture.md) | Pair over Wi-Fi, choose a room project and walk freely or follow angle and position prompts. Check coverage, voice and haptic cues. During guided capture, preview the sparse points and camera path on the Mac. Retain the original batches on the phone for later review. |
| [Walkthrough video](mobile-capture.md#video-input) | Import a clip locally or transfer it through the temporary upload page. Camera height supplies a scale reference. Verify the estimated depth and scale with a measured distance. |
| [Calibrated RGB-D](capture.md) | Provide registered color and depth, camera intrinsics and poses. The [builder](../tools/build_scene.py) projects observations into a shared volume, fuses depth with a truncated signed distance field (TSDF) and extracts a colored mesh. It can also use an aligned mesh. |
| [Interactive build guide](http://127.0.0.1:5186/guide.html) | Start with 64 frames. Project a pixel into 3D, compare voxel sizes, inspect mesh detail and file size, then test scale, labels, camera pose and navigation. |

Open a finished scene ZIP or folder to skip reconstruction. In **Explore**, orbit and zoom, switch to a top view or cutaway, and compare color, texture, mesh, point cloud and Gaussian previews where available. The [local workspace](../src/workshop.tsx) manages projects, source batches, builds and saved scenes.

## Inspect and rescan

![A missing wall patch is checked from two offset positions, then examined from the original camera.](rescan.svg)

Use [Quality analysis](../src/SurveyPanel.tsx) in a compatible scan. Replay the trajectory by batch, display coverage and drag the comparison divider across the original view. On the local server, a paired phone with the original capture can supply individual photos.

* **Collect missing views.** Select gaps, preview candidate camera positions and send targets to the phone. A free or guided rescan uses visible landmarks to find the room again. Compare coverage at the original viewpoints after fusion.
* **Reuse existing observations.** Save a copy for local refinement, edge recovery, repair from compatible versions, HD retexturing or multi-view color correction. Check new geometry separately from changes in exposure.
* **Inspect inferred surfaces.** Mark estimated wall, floor and furniture fills. Check occlusion, back faces, floor seams and boundaries. Toggle ghost removal and cutaway views to inspect hidden areas. Visual fills never establish navigable floor.

## Locate a photo

![Four illustrative image features match indexed 3D points. A camera pose must pass geometric checks.](photo-pose.svg)

In [Photo localization](http://127.0.0.1:5186/?mode=locate&labels=0), select **Seating area** or drop in a photo. The [solver](../src/localization.ts) matches image descriptors to 3D points and fits the camera with perspective-n-point estimation and RANSAC. Check the inliers and reprojection error. Inspect an accepted pose in 3D, compare its view with the photo or start the rover nearby. In joined scenes, check the matched region too.

The filmed sample returned **83 inliers from 127 matches** and **1.41 px** median reprojection error. These describe one image. The [evaluation](validation.md#archived-sunroom-measurements) reports accepted and rejected poses across 576 queries.

## Measure and edit

![Measure a surface edge, isolate the mesh and test the furniture in a new position.](measure-edit.svg)

* **Measure.** Pick two surface points, keep measurement records and calibrate global scale with a known length. Local distortion can remain. In the [floor plan](http://127.0.0.1:5186/?floorplan=1), inspect estimated walls, openings and elevations, review camera tracks and add a span to your measurements. Export the visible layers as SVG.
* **Label.** Search by name, alias or spatial description. Check a detection against source photos. Add, edit, pin or remove labels, and review suspected duplicates before merging them.
* **Change the layout.** [Separate a coffee table](http://127.0.0.1:5186/?piece=1&labels=0), trim the selection, try a position in plan view and check the 3D preview. Saving moves the selected geometry, appearance and label together and updates collision checks. Use a virtual obstacle to test clearance without cutting a mesh.

## Compare layouts

![A 0.73 m table move reduces reachable floor by 0.66 square meters at the same start.](floor-change.svg)

The blue areas come from the [simulator’s connected floor cells](../src/changes.ts). Table symbols show approximate footprints. The white dot stays fixed. In the [coffee table exercise](http://127.0.0.1:5186/?changes=demo), choose **Movement change**. The rover loses access to 0.8275 m² and gains 0.1675 m². Its reachable area falls from **8.23 to 7.57 m²**. Run `npm run --silent eval:changes` to reproduce the comparison and verify that restoring the table reverses the changes.

For compatible rescans, compare versions with shared initial camera poses and equal scale. Replay before and after, filter surface changes by height, then check uncertain patches against the source views before requesting another scan.

## Connect rooms and run missions

![A schematic route crosses the shared opening, visits both zones and returns. The planner can ask for a choice, report a blocked stop or recover after manual driving.](doorway.svg)

The [doorway exercise](http://127.0.0.1:5186/?join=demo) joins two reconstructions of the same open space. Match the same opening, inspect the retained sides and verify clearance at the threshold. The drawing illustrates the route. The distance and crossing count come from `npm run --silent eval:join`.

| Decision | Browser and [local agent](agent.md) |
| --- | --- |
| Where can the rover start? | Inspect connected floor regions and choose a start. The 18 cm radius, 32 cm tall rover uses a 5 cm grid. Unknown cells and obstacle buffers restrict movement. |
| Which target? | Click a floor goal, pick a label or describe up to eight stops. Use a room prefix or a spatial phrase. Resolve ambiguous labels before moving. Object goals use reachable observation positions. |
| What happens en route? | Watch from above or in first person. Pause, drive with the keyboard, then resume from the new position. Inspect blocked targets, replan or explicitly skip a permitted stop. A skipped stop counts as partial completion. |
| How can a script repeat it? | Send one JSON request per line. Observe, find, plan, navigate, advance ticks, drive, recover or reset. Check distance, collisions, takeovers and skipped stops. Run `npm run --silent eval:missions` for the six recovery cases. |

## Keep and share a scene

Undo or redo edits, restore a saved revision and export the project as a ZIP with its history. The [portable HTML build](../README.md#build-your-own-scene) opens finished scenes offline. Reconstruction, phone transfers and the local library require the server. Review images and camera locations before sharing an archive.

[Back to World Simulator](../README.md) · [Sample data and license](../README.md#license-and-data)
