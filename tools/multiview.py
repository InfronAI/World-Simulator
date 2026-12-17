"""Estimate extra depths for textured corners with a calibrated plane sweep.

Each 5x5 patch is warped through hypothesized fronto-parallel planes into
neighbouring views. A corner only contributes an anchor at a distinct peak
in patch agreement, with enough parallax to distinguish the hypotheses.
"""

import cv2
import numpy as np

# < 32767 rows per cv2.remap call, including all tested disparities.
MAX_CORNERS = 400
PLANES = np.linspace(1 / 5.3, 2.38, 79, dtype='f')
SAMPLE_X, SAMPLE_Y = (np.indices((5, 5)).reshape(2, -1) - 2) * 2


def matching_views(frames, images):
    views = []
    for frame, image in zip(frames, images):
        h, w = image.shape[:2]
        ratio = min(1.0, 288 / max(h, w))
        width, height = round(w * ratio), round(h * ratio)
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        if ratio < 1:
            gray = cv2.resize(gray, (width, height), interpolation=cv2.INTER_AREA)
        sx, sy = width / w, height / h
        fx, fy, cx, cy = frame['intrinsics']
        k = np.array([[sx * fx, 0, (cx + 0.5) * sx - 0.5], [0, sy * fy, (cy + 0.5) * sy - 0.5], [0, 0, 1]])
        views.append((gray, k, frame['cameraToWorld'], np.array([sx, sy])))
    return views


def sweep(views, i, neighbours):
    image, intrinsic, pose, scaling = views[i]
    h, w = image.shape
    corners = cv2.goodFeaturesToTrack(image, MAX_CORNERS, 0.002, max(4, round(max(w, h) / 48)), blockSize=7)
    empty = np.empty((0, 3))
    if corners is None or not neighbours:
        return empty
    points = corners.reshape(-1, 2).astype(int)
    points = points[np.all((points > 5) & (points < [w - 6, h - 6]), axis=1)]
    if len(points) < 12:
        return empty
    x = points[:, 0, None] + SAMPLE_X
    y = points[:, 1, None] + SAMPLE_Y
    pixels = np.stack([x, y, np.ones_like(x)], axis=-1).astype('f')
    template = image[y, x].astype('f')
    mean = template.mean(axis=1, keepdims=True)
    template -= mean
    norm = 1 / np.sqrt(np.sum(template**2, axis=1) + 36)
    score = np.zeros((len(points), len(PLANES)), dtype='f')
    source_rays = pose[:3, :3] @ np.linalg.inv(intrinsic)
    for j in neighbours:
        other, k, transform, _ = views[j]
        # Pixel ~ K_j [R_j^T R_i K_i^-1 pixel_i + R_j^T(t_i-t_j) / depth].
        r = k @ transform[:3, :3].T
        rays = pixels @ (r @ source_rays).T.astype('f')
        t = (r @ (pose[:3, 3] - transform[:3, 3])).astype('f')
        denom = rays[:, None, :, 2] + t[2] * PLANES[:, None]
        inv = 1 / np.maximum(denom, 1e-5)
        u = (rays[:, None, :, 0] + t[0] * PLANES[:, None]) * inv
        v = (rays[:, None, :, 1] + t[1] * PLANES[:, None]) * inv
        height, width = other.shape
        cx, cy = u[:, :, 12], v[:, :, 12]
        valid = (denom[:, :, 12] > 0.15) & (cx > 5) & (cx < width - 5) & (cy > 5) & (cy < height - 5)
        valid &= np.hypot(cx[:, 0] - cx[:, -1], cy[:, 0] - cy[:, -1])[:, None] > 3
        if valid.sum() < 24:
            continue
        warped = cv2.remap(other, u[valid], v[valid], cv2.INTER_LINEAR).astype('f')
        brightness = warped.mean(axis=1, keepdims=True)
        warped -= brightness
        rows, columns = np.nonzero(valid)
        correlation = (
            np.einsum('ij,ij->i', warped, template[rows])
            * norm[rows]
            / np.sqrt(36 + np.sum(warped * warped, axis=1))
        )
        difference = np.minimum(80, np.abs(brightness[:, 0] - mean[rows, 0]))
        score[rows, columns] += np.maximum(0, correlation - 0.005 * difference - 0.42)
    rows = np.arange(len(points))
    best = np.argmax(score, axis=1)
    peak = score[rows, best]
    # Interpolate between adjacent samples for sub-pixel disparity.
    left = score[rows, np.maximum(0, best - 1)]
    right = score[rows, np.minimum(len(PLANES) - 1, best + 1)]
    offset = 0.5 * (right - left) / np.maximum(2 * peak - left - right, 1e-5)
    depth = 1 / (PLANES[best] + np.clip(offset, -0.5, 0.5) * (PLANES[1] - PLANES[0]))
    for delta in range(-2, 3):
        score[rows, (best + delta).clip(0, len(PLANES) - 1)] = 0
    valid = (peak > 0.34) & (peak - score.max(axis=1) > 0.07) & (best > 0) & (best < len(PLANES) - 1)
    return np.column_stack(((points + 0.5) / scaling - 0.5, depth))[valid]
