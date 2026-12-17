# Evaluation protocol

## Navigation

Run `npm run --silent eval:join` from the repository root. The fixture pairs a doorway across two reconstructions of one space. Check the width discrepancy, floor connectivity, number of crossings, collision count, reloaded grid and photo assignments. The reference run used a 1.36 m opening and assigned all three queries to their expected regions.

Run `npm run --silent eval:missions` for six paired scenarios. Each pair has the same scene, starting position and intended destinations. A second pass supplies scripted answers when the planner requests a decision. Scenarios include repeated chairs, a missing target, an artificial gap at the threshold and a manual takeover. A skipped stop counts as partial completion. These are regression fixtures, not an estimate of autonomous performance.

## Archived Sunroom measurements

The following results come from the original ARKitScenes validation run for visit 468267. Rebuilding the project does not rerun this evaluation. The main scan 47331262 contributed 635 frames. A second scan 47331266 contributed 692 aligned views after filtering. Fusion used 1.6 cm voxels. Scan 47331265 supplied independent query images and was excluded from fusion, color projection and feature indexing.

| Check | Coverage | Median error on the evaluated subset |
| --- | --- | --- |
| [Mesh intersections](geometry.json) | 6,407 hits from 6,495 valid reference points in 121 views | 3.38 cm |
| [Two-point lengths](geometry.json) | 504 pairs with both hits from 508 valid pairs | 2.12 cm absolute error |
| [Photo localization](localization.json) | 346 accepted and 230 rejected from 576 queries | 4.29 cm translation and 0.98° rotation among accepted poses |

Of all 576 queries, 340 were accepted within 25 cm and 10°. See [per-image results](localization.csv). Geometry uses independent laser depth as a reference. Misses and rejected poses are excluded from the reported medians.

## Reproduction

Install the [RGB-D prerequisites](capture.md). The following commands fetch public data, build a separate archive and evaluate the bundled scene. Keep the bundled baseline separate from the new archive.

```sh
mkdir -p .cache
bash tools/download_demo.sh .cache/arkitscenes --geometry
.venv/bin/python tools/build_scene.py .cache/arkitscenes .cache/sunroom.zip --demo
node tools/evaluate.mjs .cache/arkitscenes .cache/localization.csv
node tools/evaluate_geometry.mjs .cache/arkitscenes
```

For optional end-to-end tests after capture setup, use the public fixtures in [Scan-Practice](../release/Scan-Practice/). The recorded poses and simulated timestamps cannot test live camera tracking.

```sh
WORLD_WIFI_E2E=1 WORLD_PATCH_E2E=1 WORLD_WALK_E2E=1 npm test -- --maxWorkers=2
```
