"""Project source colors onto the measured surfaces after TSDF fusion."""
import cv2
import numpy as np


def depth_mm(frame):
    depth = cv2.imread(str(frame['depth']), cv2.IMREAD_UNCHANGED)
    if depth is None or depth.dtype != np.uint16 or depth.ndim != 2:
        raise ValueError(f'Expected 16-bit depth in millimeters for {frame["depth"]}')
    if 'confidence' in frame:
        confidence = cv2.imread(str(frame['confidence']), cv2.IMREAD_UNCHANGED)
        depth[(confidence < 2) | (depth > 3600)] = 0
    return depth


def colorize(mesh, frames, dense=False):
    # Reject occluded samples and favor close, front-facing views. Keep the
    # original TSDF color as a prior where reliable observations are sparse.
    mesh.compute_vertex_normals()
    points = np.asarray(mesh.vertices, dtype=np.float32)
    normals = np.asarray(mesh.vertex_normals, dtype=np.float32)
    existing = np.asarray(mesh.vertex_colors)
    acc = np.zeros_like(points)
    weights = np.zeros(len(points), np.float32)
    for frame in frames[::1 if dense else 2]:
        pose = frame['cameraToWorld'].astype(np.float32)
        depth = depth_mm(frame) * np.float32(.001)
        h, w = depth.shape
        fx, fy, cx, cy = np.float32(frame['intrinsics'])
        local = points @ pose[:3, :3] - (pose[:3, 3] @ pose[:3, :3])
        x, y, z = local.T
        visible = np.flatnonzero((abs(x) * fx < (min(cx, w-cx) - 3) * z) &
                                 (abs(y) * fy < (min(cy, h-cy) - 3) * z) & (z > .25) & (z < 4))
        if not len(visible):
            continue
        u = x[visible] * fx / z[visible] + cx
        v = y[visible] * fy / z[visible] + cy
        error = abs(depth[np.rint(v).astype(int), np.rint(u).astype(int)] - z[visible])
        valid = error < .08
        ids = visible[valid]
        if not len(ids):
            continue
        rays = local[ids]
        cosines = -np.sum(rays * (normals[ids] @ pose[:3, :3]), axis=1) / np.linalg.norm(rays, axis=1)
        rgb = cv2.imread(str(frame['rgb']))
        uv = np.column_stack((u[valid], v[valid])).reshape(-1, 1, 2)
        # OpenCV remap limits each dimension to 32766 pixels.
        samples = np.concatenate([cv2.remap(rgb, uv[j:j+30000], None, cv2.INTER_LINEAR)[:, 0, ::-1]
                                  for j in range(0, len(uv), 30000)]).astype(np.float32) / 255
        score = np.maximum(cosines, 0)**3.5 * (1.25 / np.maximum(z[ids], .65))**3
        score *= np.exp(-(error[valid] / .042)**2)
        score *= 1 - np.maximum(abs(u[valid] - cx) / w, abs(v[valid] - cy) / h)
        if 'confidence' in frame:
            score *= .27
        acc[ids] += samples * score[:, None]
        weights[ids] += score
    prior = .045
    existing[:] = np.clip((existing * prior + acc) / (weights[:, None] + prior), 0, 1)
