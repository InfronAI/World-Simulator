"""Check browser occlusion candidates against independent Open3D first hits.

No preview surfaces, clipping or raw photographs are used. The archive is read
only. A discrepancy at any sampled camera pixel gives a nonzero exit status.
"""
import argparse
import json
import subprocess
import tempfile
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import open3d as o3d

from survey import HERE, RAYS, camera_rays, cameras, check_survey


def load_scene(archive):
    with ZipFile(archive) as z, tempfile.TemporaryDirectory() as tmp:
        if len(set(z.namelist())) != len(z.namelist()) or sum(f.file_size for f in z.infolist()) > 128 * 1024**2:
            raise ValueError("The scene is too big or contains duplicate files.")
        root = Path(tmp)
        scene = json.loads(z.read("scene.json"))
        for name in ("room.glb", "support.bin", "survey.json"):
            if name not in z.namelist():
                raise ValueError("Select a scenario package with organic bits and overlays.")
            (root / name).write_bytes(z.read(name))
        survey = check_survey(json.loads(z.read("survey.json")), scene["capture"]["registered"])
        subprocess.run(["node", HERE / "expand_mesh.mjs", tmp, "--visibility"], check=True, timeout=120)
        xyz = np.fromfile(root / "vertices", "<f4").reshape(-1, 3)
        faces = np.fromfile(root / "faces", "<u4").reshape(-1, 3)
        mask = np.fromfile(root / "mask", "u1")
        support = np.fromfile(root / "support.bin", "u1")
        if (mask.size != len(faces) or support.size != len(xyz) or not len(faces) or mask.max() > 1
                or faces.max() >= len(xyz) or not np.isfinite(xyz).all()):
            raise ValueError("Grid does not match the mask record.")
        hidden = mask.astype(bool)
        if support[faces[hidden]].any():
            raise ValueError("The error hides the top of the observation record.")
        fragments = json.loads((root / "fragments.json").read_text())
        return xyz, faces, hidden, list(cameras(survey["cameras"])), fragments


def evaluate(scene, views, hidden, width, height, indices):
    if width * height > 4096 * 4096:
        raise ValueError("Single frame size too big.")
    hits = removed = 0
    # Chunk by image rows as well as by frame count to bound memory.
    rows = max(1, 500000 // width)
    step = max(1, rows // height)
    for row in range(0, height, rows):
        y, x = np.mgrid[row:min(row+rows, height), :width].astype("f") + .5
        x /= width
        y /= height
        for start in range(0, len(indices), step):
            batch = [camera_rays(*views[i], x, y) for i in indices[start:start+step]]
            result = scene.cast_rays(o3d.core.Tensor(np.asarray(batch, dtype="f")), nthreads=4)
            depth = result["t_hit"].numpy()
            valid = (depth > .1) & (depth < 5.5)
            ids = result["primitive_ids"].numpy()[valid]
            hits += len(ids)
            removed += int(hidden[ids].sum())
    return dict(grid=[width, height], cameras=len(indices), rays=len(indices)*width*height,
                hits=hits, hiddenHits=removed)


def review_sides(scene, xyz, faces, views):
    """Separate holes caused by back-face culling from existing visible surfaces."""
    from seam_fusion import grids

    count = conflicts = 0
    filled = []
    for rays in grids(views, (RAYS,)):
        result = scene.cast_rays(o3d.core.Tensor(rays), nthreads=4)
        d = result['t_hit'].numpy()
        rev = (result['primitive_normals'].numpy()*rays[..., 3:]).sum(-1) > 0
        back = (d > .1) & (d < 5.5) & rev
        count += int(back.sum())
        visible = np.zeros_like(back)
        if back.any():
            subset = rays[back]
            layers = scene.list_intersections(o3d.core.Tensor(subset), nthreads=3)
            ids = layers['ray_ids'].numpy()
            a, b, c = xyz[faces[layers['primitive_ids'].numpy()]].transpose(1, 0, 2)
            facing = (np.cross(b-a, c-a)*subset[ids, 3:]).sum(1) < 0
            front = np.full(len(subset), np.inf)
            np.minimum.at(front, ids[facing], layers['t_hit'].numpy()[facing])
            visible[back] = ~np.isfinite(front)
            conflicts += int(((front < 5.5) & (front > d[back]+.05)).sum())
        filled.extend(visible.sum(axis=(1, 2)).tolist())
    return dict(firstBack=count, emptyWithFrontOnly=sum(filled), frontOver5cmBehind=conflicts,
                top=sorted(enumerate(filled, 1), key=lambda item: -item[1])[:5])


def main():
    parser = argparse.ArgumentParser(description="Re-read the re-engineering effects with the first visible surface of the original position, read only the scenario kit.")
    parser.add_argument("archive", type=Path)
    parser.add_argument("--native", action="store_true", help="And then we’re going to have a pixel-by-pixel recovery based on the recorded resolution of each plane")
    parser.add_argument("--sides", action="store_true", help="Check the area with only the back of the original position on a floor-by-floor basis")
    args = parser.parse_args()
    xyz, faces, hidden, views, fragments = load_scene(args.archive)
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(xyz), o3d.core.Tensor(faces))
    grids = defaultdict(list)
    for i, (_, _, (h, w)) in enumerate(views):
        sizes = {(RAYS, RAYS), (128, 128), (256, 256), (288, 384)}
        if args.native:
            sizes.add((int(w), int(h)))
        for size in sizes:
            grids[size].append(i)
    runs = [evaluate(scene, views, hidden, *size, ids) for size, ids in sorted(grids.items())]
    report = dict(faces=len(faces), hidden=int(hidden.sum()), fragments=fragments, runs=runs)
    if args.sides:
        report['review'] = review_sides(scene, xyz, faces, views)
    print(json.dumps(report, indent=2))
    if any(run["hiddenHits"] or not run["hits"] for run in runs):
        raise SystemExit("If you have detected the first hit or no hit, review it with the original grid.")


if __name__ == "__main__":
    main()
