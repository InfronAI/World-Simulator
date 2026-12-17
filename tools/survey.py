"""Visibility on the delivered GLB, retaining calibrated viewpoints for repeatable rescans."""

import json
import re
import subprocess
import tempfile
from hashlib import sha256
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
RAYS = 96
PIXELS = RAYS * RAYS
SIDE = 24
MAX_CAMERAS = 12 * 360


def source_key(value):
    """The paired phone can recover its own reference photos, without embedding the original scan ID."""
    return sha256(value.lower().encode()).hexdigest() if isinstance(value, str) and value else ""


def camera_rows(views):
    return [np.r_[pose[:3, 3], pose[:3, 2], -pose[:3, 1], k, h, w].round(8).tolist()
            for pose, k, (h, w) in views]


def cameras(rows, transform=None):
    for row in rows:
        p, forward, up, k = row[:3], row[3:6], row[6:9], row[9:13]
        if transform:
            origin = transform.transform(np.zeros(3))
            p = transform.transform(p)
            forward = (transform.transform(forward) - origin) / transform.scale
            up = (transform.transform(up) - origin) / transform.scale
        # Vision convention: right, down, forward.
        pose = np.eye(4)
        pose[:3] = np.column_stack([np.cross(forward, up), -np.asarray(up), forward, p])
        yield pose, k, tuple(row[13:])


def check_survey(data, expected):
    rows = np.asarray(data["cameras"], float)
    sources = data["sources"]
    if (not 0 < expected <= MAX_CAMERAS or rows.shape != (expected, 15) or not np.isfinite(rows).all()
            or not isinstance(sources, list) or len(sources) > 12
            or any(not isinstance(r, dict) or type(r.get("count")) is not int or not 1 <= r["count"] <= 360
                   or not isinstance(r.get("key"), str) or not re.fullmatch("(?:[0-9a-f]{64})?", r["key"])
                   for r in sources) or sum(r["count"] for r in sources) != expected
            or (np.abs(rows[:, :3]) > 100).any() or (rows[:, 9:11] <= 0).any()
            or (rows[:, 13:] <= 0).any() or (np.abs(rows[:, 9:]) > 30000).any()
            or (rows[:, 13:] % 1 != 0).any()
            or not np.allclose(np.linalg.norm(rows[:, 3:9].reshape(-1, 3), axis=1), 1, atol=.003)
            or np.max(np.abs(np.sum(rows[:, 3:6] * rows[:, 6:9], axis=1))) > .003):
        raise ValueError("The position information was incorrect and the coverage could not be reviewed.")
    if "hits" in data or "targets" in data or "localTargets" in data:
        hits, targets = data.get("hits"), data.get("targets")
        if (not isinstance(hits, list) or len(hits) != expected
                or any(type(n) is not int or n < 0 or n > PIXELS for n in hits)
                or not isinstance(targets, list) or len(targets) > 4
                or any(type(n) is not int or not 1 <= n <= expected or hits[n - 1] >= PIXELS * .8
                       for n in targets) or len(set(targets)) != len(targets)):
            raise ValueError("Space statistics do not match the target of the shoot.")
        if "localTargets" in data:
            local = data["localTargets"]
            if (targets or not isinstance(local, list) or len(local) > 3
                    or any(type(i) is not int or not 1 <= i <= expected
                           or not .8*PIXELS <= hits[i-1] <= .94*PIXELS for i in local)
                    or len(set(local)) != len(local)):
                raise ValueError("Local gaps are not consistent with space statistics.")
    for prefix in ('rescan', 'repair'):
        if prefix+'Gaps' not in data and prefix+'Hits' not in data:
            continue
        masks = data.get(prefix+'Gaps')
        if (not isinstance(masks, dict) or not 1 <= len(masks) <= 4 or
                any(not re.fullmatch('[1-9][0-9]{0,3}', i) or int(i) > expected or not gap_mask(m).any()
                    for i, m in masks.items())):
            raise ValueError('The clipping gap is not consistent with the space.')
        if prefix+'Hits' in data or prefix == 'repair':
            found = data.get(prefix+'Hits')
            if (not isinstance(found, dict) or found.keys() != masks.keys() or
                    any((gap_mask(found[i]) & ~gap_mask(m)).any() for i, m in masks.items())):
                raise ValueError('Recovering beyond the original gap.')
    if 'targetMasks' in data:
        masks = data['targetMasks']
        if (not isinstance(masks, dict) or 'hits' not in data or
                masks.keys() != {str(i) for i in data.get('localTargets', data.get('targets', []))} or
                any(gap_mask(m).sum() != PIXELS-data['hits'][int(i)-1] for i, m in masks.items())):
            raise ValueError('The viewing gap is not consistent with space statistics.')
    return data


def merge_survey(a, b, transform):
    extra = list(cameras(b["cameras"], transform))
    return dict(cameras=a["cameras"] + camera_rows(extra), sources=a["sources"] + b["sources"])


def sector_ids(dirs):
    """World-space ray bearings. Column zero faces -Z, counting clockwise when viewed from above."""
    x, y, z = dirs.T
    horizon = np.hypot(x, z)
    upper = horizon * np.tan(np.deg2rad(20))
    row = np.where(y > upper, 0, np.where(y < -upper, 2, 1))
    column = np.floor(np.arctan2(x, -z) * (6 / np.pi) + .5).astype(int) % 12
    return row * 12 + column


def mask_string(valid):
    # A..Q encodes a hit count of 0..16 in each tile; sum recovers the exact ray count.
    tiles = valid.reshape(SIDE, 4, SIDE, 4).sum(axis=(1, 3))
    return (tiles + 65).astype("u1").tobytes().decode("ascii")


def support_pass(vertices, triangles, hits, visible, origin, first, confidence):
    """A second look only counts if the cameras moved *across* the viewing ray."""
    ids = np.unique(triangles[hits[visible].astype(int)])
    ids = ids[confidence[ids] < 2]
    fresh = confidence[ids] == 0
    first[ids[fresh]] = origin
    confidence[ids[fresh]] = 1
    again = ids[~fresh]
    ray = vertices[again] - first[again]
    delta = origin - first[again]
    base = np.linalg.norm(np.cross(ray, delta), axis=1) / np.maximum(np.linalg.norm(ray, axis=1), 1.e-6)
    confidence[again[base >= .14]] = 2


def camera_rays(pose, k, shape, xs, ys):
    h, w = shape
    x = (xs * w - .5 - k[2]) / k[0]
    y = (ys * h - .5 - k[3]) / k[1]
    d = np.stack([x, y, np.ones_like(x)], axis=-1) @ pose[:3, :3].T
    return np.concatenate([np.broadcast_to(pose[:3, 3], d.shape), d], axis=-1)


def local_gap(missing):
    """Ignore scattered pinholes. A secondary suggestion needs one broad, contiguous gap."""
    count, labels, stats, _ = cv2.connectedComponentsWithStats(missing.astype('u1'), connectivity=4)
    if count <= 1:
        return None
    largest = 1 + stats[1:, cv2.CC_STAT_AREA].argmax()
    if stats[largest, cv2.CC_STAT_AREA] < .06 * missing.size:
        return None
    region = labels == largest
    radius = cv2.distanceTransform(np.pad(region.astype("u1"), 1), cv2.DIST_L2, 5).max()
    return region if radius >= 5 else None


def freeze_gaps(survey, previous, surface, original, selected=None):
    """Freeze the connected hole under each reticle, before cutting or adding any faces."""
    from refine_surface import caster, cast

    available = previous.get('localTargets', previous['targets'])
    frames = available if selected is None else selected
    if not frames:
        return
    if not set(frames).issubset(available) or len(set(frames)) != len(frames):
        raise ValueError('The specified position is not consistent with the target of the base chart.')
    marks = {r['frame']: r['target'] for r in surface.get('localReview', surface.get('review', []))}
    model = caster(*original)
    masks = {}
    y, x = (np.mgrid[:RAYS, :RAYS].astype('f')+.5)/RAYS
    for frame in frames:
        if frame not in marks:
            raise ValueError('The bottom chart lacks a patch mark.')
        view = next(cameras([previous['cameras'][frame-1]]))
        z = cast(model, camera_rays(*view, x, y))
        missing = ~((z > .1) & (z < 5.5))
        _, labels = cv2.connectedComponents(missing.astype('u1'), connectivity=4)
        u, v = np.clip(np.asarray(marks[frame])*RAYS, 0, RAYS-1).astype(int)
        label = labels[v, u]
        if not label:
            raise ValueError('The original patch mark did not match the grid and could not review the gap.')
        masks[str(frame)] = np.packbits(labels == label).tobytes().hex()
    survey['rescanGaps'] = masks


def gap_mask(encoded):
    if not isinstance(encoded, str) or len(encoded) != PIXELS//4 or not re.fullmatch('[0-9a-f]+', encoded):
        raise ValueError('There’s been an error in the original gap mask.')
    return np.unpackbits(np.frombuffer(bytes.fromhex(encoded), 'u1')).reshape(RAYS, RAYS).astype(bool)


def coverage(mesh, views, *, survey=None, previous=None, review_frames=None):
    """Uniformly sample every registered exposure, even frames rejected from depth fusion."""
    import open3d as o3d
    from scan_surfaces import review_list, review_view

    vertices = np.asarray(mesh.vertices, dtype="f")
    triangles = np.asarray(mesh.triangles, dtype="uint32")
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(vertices), o3d.core.Tensor(triangles))
    n = len(views)
    if not n:
        raise ValueError("Missing collector space.")
    strength = np.zeros(len(vertices), "u1")
    eyes = np.zeros_like(vertices)
    counts = np.zeros(n, dtype=int)
    cells = np.zeros((36, 3), dtype=int)
    gaps = {int(i): gap_mask(m) for i, m in (survey or {}).get('rescanGaps', {}).items()}
    restored = {}
    if gaps:
        survey['rescanHits'] = {}
    weak = []
    local = []
    ys, xs = (np.mgrid[:RAYS, :RAYS].astype("f") + .5) / RAYS
    for start in range(0, n, 24):
        rays = [camera_rays(*view, xs, ys) for view in views[start:start+24]]
        result = scene.cast_rays(o3d.core.Tensor(np.asarray(rays, dtype="f")), nthreads=4)
        depth, faces = result["t_hit"].numpy(), result["primitive_ids"].numpy()
        for j, hit in enumerate((depth > .1) & (depth < 5.5)):
            i = start + j
            counts[i] = hit.sum()
            if i+1 in gaps:
                mask = gaps[i+1]
                survey['rescanHits'][str(i+1)] = np.packbits(hit & mask).tobytes().hex()
                restored[i+1] = dict(gapRays=int(mask.sum()), recoveredRays=int((hit & mask).sum()))
            if counts[i] < PIXELS * .8:
                target = review_view(views[i], i, ~hit)
                target["tiles"] = mask_string(hit)
                target["_missing"] = np.packbits(~hit).tobytes()
                weak.append(target)
            elif not weak and counts[i] <= PIXELS * .94:
                gap = local_gap(~hit)
                if gap is not None:
                    target = review_view(views[i], i, gap)
                    target["_missing"] = np.packbits(~hit).tobytes()
                    target.update(tiles=mask_string(hit), gapFraction=round(float(gap.mean()), 4),
                                  coverage=round(float(hit.mean()), 4))
                    local.append(target)
            bins = sector_ids(rays[j][..., 3:].reshape(-1, 3))
            observed = np.bincount(bins, minlength=36)
            cells[:, 0] += np.bincount(bins[hit.ravel()], minlength=36)
            cells[:, 1] += observed
            cells[:, 2] += observed >= 32
            if survey is not None:
                support_pass(vertices, triangles, faces[j], hit, views[i][0][:3, 3], eyes, strength)

    def scores(series):
        return dict(viewCoverage=round(float(np.mean(series) / PIXELS), 4),
                    weakViews=int(np.count_nonzero(series < PIXELS * .8)))

    report = dict(**scores(counts), sectors=cells.tolist(), review=review_list(weak))
    if not weak and local:
        report["localReview"] = review_list(local, limit=3)
    # Keep full-resolution masks only for selected targets, outside the library index.
    masks = {str(r['frame']): r.pop('_missing').hex() for r in report.get('localReview', report['review'])}
    if survey is not None:
        survey.pop('targetMasks', None)
        if masks:
            survey['targetMasks'] = masks
        survey["hits"] = counts.tolist()
        survey["targets"] = [r["frame"] for r in report["review"]]
        survey.pop("localTargets", None)
        if "localReview" in report:
            survey["localTargets"] = [r["frame"] for r in report["localReview"]]
        if previous:
            before = np.asarray(previous["hits"], int)
            length = len(previous["cameras"])
            if len(before) != length or not length < n or np.any((before < 0) | (before > PIXELS)):
                raise ValueError("Bottom view statistics are incomplete.")
            report["comparison"] = dict(
                count=length, before=scores(before), after=scores(counts[:length]),
                extra=scores(counts[length:]),
                targets=[dict(frame=i, before=round(int(before[i-1])/PIXELS, 4),
                              after=round(int(counts[i-1])/PIXELS, 4), **restored.get(i, {}))
                         for i in (review_frames or gaps or previous.get("localTargets", previous["targets"])) if 0 < i <= length],
            )
        elif restored:
            # A later refinement must rescore the same holes against its delivered mesh.
            report['gapScores'] = restored
    return report, strength


def decode_glb(glb):
    """Decode exactly the same vertex order/positions as the WebGL renderer after meshopt packing."""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp)
        (path / "room.glb").write_bytes(glb)
        subprocess.run(["node", HERE / "expand_mesh.mjs", tmp], check=True, capture_output=True)
        vertices = np.fromfile(path / "vertices", "<f4").reshape(-1, 3)
        triangles = np.fromfile(path / "faces", "<u4").reshape(-1, 3)
        colors = np.fromfile(path / "colors", "u1").reshape(-1, 3)
        if (not len(triangles) or not np.isfinite(vertices).all() or triangles.max() >= len(vertices)
                or len(colors) != len(vertices)):
            raise ValueError("Could not read reconstruct surface.")
        return vertices, triangles, colors


def inspect_glb(glb, survey, previous=None, *, texture_frames=None, prior_atlas=None, review_frames=None):
    import open3d as o3d
    vertices, triangles, _ = decode_glb(glb)
    views = list(cameras(survey["cameras"]))
    mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(vertices), o3d.utility.Vector3iVector(triangles))
    report, support = coverage(mesh, views, survey=survey, previous=previous, review_frames=review_frames)
    outputs = {"survey.json": json.dumps(survey, separators=(",", ":")).encode(),
               "support.bin": support.tobytes()}
    if texture_frames:
        from texture import bake

        outputs.update(bake(vertices, triangles, texture_frames, report))
    elif prior_atlas is not None:
        from texture import remap

        outputs.update(remap(vertices, triangles, *prior_atlas))
    return report, outputs
