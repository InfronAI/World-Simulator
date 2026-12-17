"""Optional local RGB-D working sets. They never travel inside a viewer ZIP."""

import json
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile, ZIP_STORED

import cv2
import numpy as np

from build_scene import pack_mesh
from color import depth_mm
from scan_surfaces import ScanRecovery, lens_artifacts, surface_anchors
from survey import camera_rays, cameras, support_pass

MAX_FRAMES = 1080


def fingerprint(survey):
    return sha256(json.dumps(survey["cameras"], separators=(",", ":")).encode()).hexdigest()


def write_inputs(target, frames, indices, planes, survey):
    """Retain resized color, metric depth and fitted planes only after explicit opt-in."""
    if len(frames) != len(indices) or len(indices) > MAX_FRAMES:
        raise ValueError("We have too many data for joint reconstruction. Please partition the room.")
    partial = target.with_suffix(".fusion.part")
    try:
        with partial.open("xb") as stream:
            partial.chmod(0o600)
            with ZipFile(stream, "w", ZIP_STORED) as z:
                for i, frame in enumerate(frames):
                    # Color is already registered to depth. Keep the same PNG on subsequent merges.
                    z.writestr(f"c{i}.png", Path(frame["rgb"]).read_bytes())
                    z.writestr(f"d{i}.png", Path(frame["depth"]).read_bytes())
                anchors = [dict(kind=p.kind, boundary=p.polygon.round(6).tolist()) for p in planes]
                z.writestr("inputs.json", json.dumps(dict(version=1, cameras=fingerprint(survey),
                            indices=indices, anchors=anchors), separators=(",", ":")))
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def read_inputs(path, survey, root, transform=None):
    with ZipFile(path) as z:
        if sum(f.file_size for f in z.infolist()) > 1100 * 1024**2 or z.getinfo("inputs.json").file_size > 9*1024**2:
            raise ValueError("The joint reconstruction material is too big.")
        data = json.loads(z.read("inputs.json"))
        indices = data["indices"]
        if (data.get("version") != 1 or data["cameras"] != fingerprint(survey)
                or not 1 <= len(indices) <= MAX_FRAMES or sorted(set(indices)) != indices
                or not all(type(i) is int and 0 <= i < len(survey["cameras"]) for i in indices)):
            raise ValueError("Rebuild material does not match the scene. Please recreate the map using the original records.")
        views = list(cameras(survey["cameras"], transform))
        frames = []
        for i, index in enumerate(indices):
            pose, k, _ = views[index]
            rgb, depth = root / f"c{i}.png", root / f"d{i}.png"
            for file in (rgb, depth):
                payload = z.read(file.name)
                shape = np.frombuffer(payload[16:24], ">u4")
                if (not payload.startswith(b"\x89PNG\r\n\x1a\n") or max(shape)>560
                        or tuple(shape[::-1]) != views[index][2]):
                    raise ValueError("Colour or depth charts do not match camera size.")
                file.write_bytes(payload)
            frames.append(dict(rgb=rgb, depth=depth, intrinsics=k, cameraToWorld=pose))
        if transform:
            for a in data["anchors"]:
                a["boundary"] = transform.transform(a["boundary"])
        return frames, indices, surface_anchors(data["anchors"])


def recover_observations(mesh, incoming, frames, depths, start, dimensions, views):
    """Recover existing rescan faces lost during averaging, never triangulate unseen gaps.

    A face must be visible in a hole in the joint mesh, with depth support
    across separate cameras. Check for contradictory free space in both runs.
    """
    import open3d as o3d
    from scipy.spatial import cKDTree
    from preview_surfaces import free

    vertices, faces, colors = incoming
    main = np.asarray(mesh.vertices)

    def raycaster(points, triangles):
        scene = o3d.t.geometry.RaycastingScene()
        scene.add_triangles(o3d.core.Tensor(np.asarray(points, 'f')),
                            o3d.core.Tensor(np.asarray(triangles, 'uint32')))
        return scene

    local = raycaster(vertices, faces)
    joint = raycaster(main, mesh.triangles)
    needed = np.zeros(len(vertices), bool)
    strength = np.zeros(len(vertices), 'u1')
    first = np.zeros_like(vertices)
    ys, xs = (np.mgrid[:128, :128].astype('f') + .5) / 128
    for frame, depth in zip(frames[start:], depths[start:]):
        h, w = depth.shape
        sample = depth[np.int32(ys*h), np.int32(xs*w)]
        valid = (sample > .2) & (sample < 4)
        if not valid.any():
            continue
        pose = frame['cameraToWorld']
        rays = camera_rays(pose, frame['intrinsics'], depth.shape, xs[valid], ys[valid]).astype('f')
        result = local.cast_rays(o3d.core.Tensor(rays), nthreads=3)
        measured = sample[valid]
        agree = abs(result['t_hit'].numpy() - measured) < .038 + .012*measured
        if not agree.any():
            continue
        hits = result['primitive_ids'].numpy()
        support_pass(vertices, faces, hits, agree, pose[:3, 3], first, strength)
        distance = joint.cast_rays(o3d.core.Tensor(rays[agree]), nthreads=3)['t_hit'].numpy()
        needed[faces[hits[agree][np.isinf(distance)]]] = True
    # Require two corners in a gap. Check even the third, adjoining corner
    # for depth consistency, camera clearance and room bounds.
    selected = faces[(strength[faces] == 2).all(axis=1) & (needed[faces].sum(axis=1) >= 2)]
    if not len(selected):
        return mesh
    ids = np.unique(selected)
    xyz = vertices[ids]
    width, height, depth = dimensions
    safe = np.zeros(len(vertices), bool)
    safe[ids] = ((abs(xyz[:, 0]) <= width/2) & (abs(xyz[:, 2]) <= depth/2)
                 & (xyz[:, 1] >= -.15) & (xyz[:, 1] <= height)
                 & (cKDTree(main).query(xyz, distance_upper_bound=.23)[0] < .23)
                 & ~lens_artifacts(xyz, views)
                 & ~free(xyz, frames, depths, .11, exhaustive=True))
    kept = selected[safe[selected].all(axis=1)]
    if not len(kept):
        return mesh
    ids, indices = np.unique(kept.ravel(), return_inverse=True)
    patch = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(vertices[ids]),
                                      o3d.utility.Vector3iVector(indices.reshape(-1, 3)))
    # The packed GLB stores linear RGB. colorize() expects nonlinear sRGB.
    rgb = colors[ids] / 255.
    patch.vertex_colors = o3d.utility.Vector3dVector(
        np.where(rgb <= .0031308, rgb*12.92, 1.055*rgb**(1/2.4) - .055))
    labels, _, areas = patch.cluster_connected_triangles()
    patch.remove_triangles_by_mask(np.asarray(areas)[np.asarray(labels)] < .004)
    patch.remove_unreferenced_vertices()
    return mesh + patch if patch.has_triangles() else mesh


def refusion(base, extra, transform, survey, paths, dest, step, residual, progress, *, incoming=None):
    """Rebuild one TSDF using both measurements in base coordinates, never estimated preview geometry."""
    import open3d as o3d
    from build_scene import fuse
    from color import colorize

    a, b = [json.loads(p.files["survey.json"]) for p in (base, extra)]
    f0, i0, planes0 = read_inputs(paths[0], a, base.path)
    f1, i1, planes1 = read_inputs(paths[1], b, extra.path, transform)
    frames = f0 + f1
    if len(frames) > MAX_FRAMES:
        raise ValueError("I’ll build up a single room together 1080 Frame, please select a shorter scan.")
    if len(f0) != base.info["used"] or len(f1) != extra.info["used"]:
        raise ValueError("Joint reconstruction material lacks integrated space.")
    planes = sorted(planes0 + planes1, key=lambda p: -p.area)[:64]
    motion = base.info["method"] == "motion" or extra.info["method"] == "motion"
    views = list(cameras(survey["cameras"]))
    progress(45, f"Reintegration in the same coordinate system {len(frames)} Frame Depth")
    mesh = fuse(frames, step, motion, residual)
    width, height, depth = base.data["size"]
    # Give a clipped wall top room to grow, but keep this tied to the original room.
    bounds = np.minimum(np.percentile(np.asarray(mesh.vertices)[:,1], 99.95) + .07, height + .55)
    dimensions = [width, round(max(height, bounds), 3), depth]
    mesh = mesh.crop(o3d.geometry.AxisAlignedBoundingBox(
        [-width/2, -.15, -depth/2], [width/2, dimensions[1], depth/2]))
    recovery = ScanRecovery(planes, views, [], base.info["floor"], motion)
    mesh = recovery.trim(mesh)
    depths = None
    if motion and incoming is not None:
        progress(53, "Review the depth of the rescaning and retrieve the local surfaces identified from multiple angles")
        depths = [depth_mm(f).astype("f") * .001 for f in frames]
        mesh = recover_observations(mesh, incoming, frames, depths, len(f0), dimensions, views)
    progress(56, "Check the mask along two tracks and recalculate surface colours")
    colorize(mesh, frames, dense=True)
    pack_mesh(mesh.vertices, mesh.triangles, mesh.vertex_colors, base.path / "room.glb")
    base.data["size"] = dimensions
    base.info.update(voxel=step, method="motion" if motion else "lidar")
    progress(68, "Recheck the estimated supplement based on the two scans")
    count = 0
    if base.info["floor"] != "estimate":
        if depths is None:
            depths = [depth_mm(f).astype("f") * .001 for f in frames]
        recovery.depths = depths
        report, preview = recovery.evaluate(mesh, frames, dimensions)
        if 'overview' in report:
            base.info['surface']['overview'] = report['overview']
        if preview is not None:
            pack_mesh(*preview, base.path / "preview.glb")
            base.files["preview.glb"] = (base.path / "preview.glb").read_bytes()
            count = len(preview[1])
    if dest:
        indices = i0 + [n+len(a["cameras"]) for n in i1]
        write_inputs(dest, frames, indices, planes, survey)
    return np.asarray(mesh.vertices).copy(), len(mesh.triangles), len(planes), count, frames
