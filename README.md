# World Simulator

**Turn a room scan into a place where a virtual rover can follow instructions.** Reconstruct the room, locate a photograph, move furniture and test whether a route still works. The browser and the command-line agent use the same scene, object labels and collision grid.

[![World Simulator in Sunroom. Download the 32-second demo to see what happens when the coffee table moves.](docs/demo.webp)](https://raw.githubusercontent.com/InfronAI/World-Simulator/main/docs/world-simulator.mp4)

[Download the 32-second MP4](https://raw.githubusercontent.com/InfronAI/World-Simulator/main/docs/world-simulator.mp4) · [Still cover](docs/demo.jpg) · [Illustrated feature guide](docs/how-it-works.md)

In the Sunroom demo, moving the coffee table **0.73 m** reduces the floor the rover can reach from **8.23 m² to 7.57 m²**. Both layouts use the same starting point. The video shows the original route, then compares the two layouts.

## Try a mission

The bundled Sunroom works without a phone, a Python environment or an API key. Use Node.js 22.18 or later and npm.

```sh
git clone https://github.com/InfronAI/World-Simulator.git
cd World-Simulator
npm ci
npm run dev -- --port 5186
```

Open [Navigation](http://127.0.0.1:5186/?mode=simulate&labels=0) and enter **go to Coffee table, go to window sofa, return to start**. Watch the rover approach the table, stop near the armchair by the window and return. Try **go to sofa** next. Three objects match, so the planner asks you to choose before it moves.

Run the same experiment in a terminal without starting the web server.

```sh
npm run --silent agent -- --find "sofa"
npm run --silent agent -- --go "go to Coffee table, go to window sofa, return to start"
```

## How it works

![Camera views produce a textured mesh, object labels and a 3D feature index. The same room supports gap repair, photo localization, measurement, furniture edits, doorway alignment and rover missions.](docs/principle.svg)

[Capture and reconstruction](docs/how-it-works.md#capture-and-reconstruct) · [Rescans and repair](docs/how-it-works.md#inspect-and-rescan) · [Photo localization](docs/how-it-works.md#locate-a-photo) · [Measurement and editing](docs/how-it-works.md#measure-and-edit) · [Room joins and recovery](docs/how-it-works.md#connect-rooms-and-run-missions) · [Scene export](docs/how-it-works.md#keep-and-share-a-scene)

## What the project tests

| Task | What to do | What to check |
| --- | --- | --- |
| [Reconstruct a room](http://127.0.0.1:5186/guide.html) | Fuse 64 calibrated RGB-D frames at different voxel sizes. | Compare mesh detail, triangle count and file size. |
| [Locate a photo](http://127.0.0.1:5186/?mode=locate) | Match a held-out image to indexed 3D features. | Inspect the recovered viewpoint and rejection cases. |
| [Change the layout](http://127.0.0.1:5186/?changes=demo) | Compare the coffee table before and after a move. | Identify floor cells that became blocked or accessible. |
| [Join two regions](http://127.0.0.1:5186/?join=demo) | Check a shared doorway and plan a round trip. | Verify that the rover crosses only through the opening. |
| [Recover a mission](docs/agent.md) | Interrupt a route, choose among duplicate labels or skip a blocked stop. | Distinguish completed routes from partial runs. |

## Why the design matters

**A visual edit has a measurable consequence.** A table occupies space in the scene and on the navigation grid. Moving it lets you test the same instruction against a changed layout. The rover uses 5 cm cells, an 18 cm radius and a 32 cm height. It seeks a reachable observation point near the object and avoids unknown floor.

[![The Sunroom exercise shows 8.23 square meters reachable before the table moves and 7.57 after. Hatching marks lost access and green marks newly accessible cells.](docs/floor-change.svg)](docs/how-it-works.md#compare-layouts)

Run `npm run --silent eval:changes` to [reproduce the floor comparison](docs/how-it-works.md#compare-layouts) and verify that restoring the table restores the original result.

**A plausible surface can still be uncertain.** The viewer can fill gaps for inspection and highlight the inferred areas. Measurements and route planning continue to use reconstructed geometry. Compare an uncertain area with its source views before deciding where to rescan.

**An agent can explain where a route failed.** The planner resolves up to eight stops before motion begins. A missing object, an ambiguous name and an unreachable target produce different responses. A script can select an object by ID, request a new plan or explicitly skip a stop.

## Reproduce the navigation checks

```sh
npm run --silent eval:join
npm run --silent eval:missions
```

The bundled doorway exercise produced a **3.2795 m round trip**, two crossings and zero simulated collisions. It joins two reconstructions of the same open space. This checks alignment and routing under controlled conditions. It does not establish performance in independently scanned buildings.

Across six scripted missions, one completed directly. With scripted choices and recovery, four completed and two finished partially. Both runs recorded zero collisions. The cases deliberately include ambiguous labels and missing floor. See the [evaluation protocol and sample measurements](docs/validation.md).

## Build your own scene

* **iPhone and Mac** — Follow the [capture guide](docs/mobile-capture.md) for World Capture, Wi-Fi pairing and video input. On macOS, [Start.command](Start.command) starts the workspace.
* **Calibrated cameras** — Prepare [aligned color, depth and camera poses](docs/capture.md), build a scene ZIP and import it with **Open scene**.
* **Offline viewing** — Run `npm run build` and `npm run portable`. Open `release/World-Simulator.html` locally. Phone transfer, the scene library and reconstruction require the local server.

## Development

| Command | Purpose |
| --- | --- |
| `npm test` | Run the TypeScript suite. Tests requiring capture models or explicit integration flags can be skipped. |
| `npm run build` | Type-check and bundle the workspace and guide in dist/. |
| `npm run setup:capture` | Install Python dependencies and download depth and detection models. |
| `npm run test:capture` | Check capture, surfaces, textures and refinement after setup. |

Start with [reconstruction](tools/build_scene.py), [photo localization](src/localization.ts), [navigation](src/navigation.ts), [mission planning](src/mission.ts) or the [iOS capture app](ios/WorldCapture). The [agent protocol](docs/agent.md) supports one JSON request per line.

This is a planar simulator. Scan gaps, scale errors, reflections and thin surfaces can change results. Verify measurements independently. The software does not control a physical robot.

## License and data

Project code is available under the [MIT License](LICENSE). The Sunroom mesh, images and practice data derive from [Apple ARKitScenes](https://github.com/apple-aiml-research/ARKitScenes), validation visit 468267. The [Apple data license](public/scenes/sunroom/LICENSE.txt), [practice provenance](release/Scan-Practice/SOURCE.txt) and [third-party notices](public/THIRD_PARTY_NOTICES.txt) accompany the distribution.
