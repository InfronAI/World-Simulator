"""Sparse photographic samples for display-only patches. The original mesh is immutable."""
import json
import subprocess

import cv2
import numpy as np

from balance import expose, project
from refine_surface import caster
from survey import HERE

MAX_SAMPLES = 400_000


def geometry(root, files, size, *, audit=False):
    # The browser and the offline builder must agree on every patch vertex.
    for key in ('room.glb', 'support.bin', 'balance.bin'):
        if key in files:
            (root / key).write_bytes(files[key])
    cmd = ['node', HERE / 'expand_mesh.mjs', root, '--rim', json.dumps(size)]
    if audit:
        cmd.append('--audit')
    subprocess.run(cmd, check=True, timeout=90)
    if not (root / 'rim.xyz').exists():
        return
    return tuple(np.fromfile(root / ('rim.'+key), 'f').reshape(-1, 3) for key in ('xyz', 'normals'))


def encode(points, eyes, rows):
    """Store only projections supported by several different camera positions."""
    if not rows:
        return
    ids, frames, rgb, cosine = map(np.concatenate, zip(*rows))
    counts = np.bincount(ids, minlength=len(points))
    # Same-centre panning through the same image cannot validate a patch.
    first = np.full(len(points), len(eyes), 'i')
    np.minimum.at(first, ids, frames)
    baseline = np.linalg.norm(eyes[frames]-eyes[first[ids]], axis=1)
    translated = np.bincount(ids[baseline >= .07], minlength=len(points))
    valid = (counts >= 3) & (translated > 0)
    keep = valid[ids]
    if not keep.any():
        return
    # XYZ prefix binds the sample table to this particular triangulation.
    # Rows in (frame, vertex) order: two little-endian u16 indices, neutral
    # sRGB and incidence. No captured image or path is stored.
    records = np.empty((int(keep.sum()), 8), 'u1')
    records[:, :4].view('<u2')[:] = np.column_stack((ids[keep], frames[keep]))
    records[:, 4:7] = rgb[keep]
    records[:, 7] = np.rint(255*np.clip(cosine[keep], 0, 1))
    return (points.astype('<f4').tobytes()+records.tobytes(),
            dict(vertices=len(points), covered=int(valid.sum()), samples=len(records)))


def sample_patches(root, files, size, vertices, faces, views, photos, offsets, progress, *, upgrade=False):
    patch = geometry(root, files, size)
    if patch is None:
        return
    points, normals = patch
    if not 0 < len(points) <= 65535:
        return
    scene = caster(vertices, faces)
    eyes = np.array([p[:3, 3] for p, _, _ in views])
    rows, total = [], 0
    start = 52 if upgrade else 91
    for i, (view, photo) in enumerate(zip(views, photos, strict=True)):
        if i % 24 == 0:
            progress(start+int((96-start)*i/len(views)), f'Check to fill colours with shades · {i+1} / {len(views)}')
        ids, xy, cos = project(points, normals, scene, view)
        visible = cos > .25
        if not visible.any():
            continue
        ids, cos = ids[visible], cos[visible]
        total += len(ids)
        if total > MAX_SAMPLES:
            return
        image = photo.read()
        uv = (xy[visible]*image.shape[1::-1]-.5).astype('f')
        bgr = np.concatenate([cv2.remap(image, q[:, None], None, cv2.INTER_LINEAR)[:, 0]
                              for q in np.array_split(uv, len(uv)//30000+1)])
        rgb = np.rint(expose(bgr[:, ::-1], np.exp(-offsets[i]))).astype('u1')
        rows.append((ids, np.full(len(ids), i, 'i'), rgb, cos))
    return encode(points, eyes, rows)
