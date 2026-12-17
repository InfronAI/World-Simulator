"""Metric depth from known camera poses and multi-view triangulation.

The network only provides *relative inverse depth*. Scale and offset are
estimated independently for each image. Never treat network units as meters.
"""

import cv2
import numpy as np
from setup_capture import MODELS


def model(name):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    path = MODELS / (name + '.onnx')
    if not path.is_file():
        raise ValueError('No local model is available. Run in project npm run setup:capture.')
    return ort.InferenceSession(str(path), sess_options=options, providers=['CPUExecutionProvider'])


def inverse_depth(session, image):
    h, w = image.shape[:2]
    scale = 28 / max(h, w)
    shape = (max(14, round(w * scale)) * 14, max(14, round(h * scale)) * 14)
    x = cv2.resize(image, shape, interpolation=cv2.INTER_CUBIC)[:, :, ::-1].astype('f') / 255
    x -= np.float32([0.485, 0.456, 0.406])
    x /= np.float32([0.229, 0.224, 0.225])
    d = session.run(None, {'pixel_values': np.ascontiguousarray(x.transpose(2, 0, 1)[None])})[0][0]
    return cv2.resize(d, (w, h), interpolation=cv2.INTER_CUBIC)


def intrinsic(frame):
    fx, fy, cx, cy = frame['intrinsics']
    return np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]], dtype=float)


def ray_map(frame, h, w):
    fx, fy, cx, cy = frame['intrinsics']
    y, x = np.indices((h, w), dtype='f')
    return np.stack([(x - cx) / fx, (y - cy) / fy, np.ones_like(x)], axis=-1)


def project(xyz, frame):
    pose = frame['cameraToWorld']
    local = (xyz - pose[:3, 3]) @ pose[:3, :3]
    fx, fy, cx, cy = frame['intrinsics']
    z = local[..., 2]
    denom = np.maximum(z, 1e-5)
    return local[..., 0] * fx / denom + cx, local[..., 1] * fy / denom + cy, z


def neighbours(frames, limit=7):
    poses = np.stack([f['cameraToWorld'] for f in frames])
    origins, front = poses[:, :3, 3], poses[:, :3, 2]
    pairs = set()
    for i, p in enumerate(origins):
        movement = origins - p
        baseline = np.linalg.norm(movement, axis=1)
        cosine = front @ front[i]
        side = np.linalg.norm(np.cross(movement, front[i]), axis=1)
        score = abs(baseline - 0.27) + (1 - cosine) * 2.8 - np.minimum(side, 0.25) * 0.45
        valid = (baseline > 0.065) & (baseline < 1.35) & (cosine > 0.5)
        for j in np.argsort(np.where(valid, score, np.inf))[:limit]:
            if valid[j]:
                pairs.add(tuple(sorted((i, int(j)))))
    return sorted(pairs)


def features(image):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    if max(gray.shape) < 440:
        gray = cv2.resize(gray, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
    scale = gray.shape[1] / image.shape[1]
    keys, desc = cv2.SIFT_create(nfeatures=1000, contrastThreshold=0.015).detectAndCompute(gray, None)
    if desc is None:
        return np.empty((0, 2)), np.empty((0, 128), np.float32)
    xy = (np.array([k.pt for k in keys]) + 0.5) / scale - 0.5
    desc = np.sqrt(desc / np.maximum(desc.sum(axis=1, keepdims=True), 1e-8))
    return xy, desc


def correspondences(first, second, a, b):
    if min(len(a[0]), len(b[0])) < 4:
        return None
    matches = cv2.BFMatcher(cv2.NORM_L2).knnMatch(a[1], b[1], k=2)
    pairs = [(p.queryIdx, p.trainIdx) for p, q in matches if p.distance < 0.8 * q.distance]
    if len(pairs) < 5:
        return None
    i, j = np.asarray(pairs).T
    uv, xy = a[0][i], b[0][j]
    p1 = intrinsic(first) @ np.linalg.inv(first['cameraToWorld'])[:3]
    p2 = intrinsic(second) @ np.linalg.inv(second['cameraToWorld'])[:3]
    h = cv2.triangulatePoints(p1, p2, uv.T, xy.T).T
    h /= np.where(abs(h[:, 3:]) > 1e-8, h[:, 3:], 1e-8)
    q1, q2 = h @ p1.T, h @ p2.T
    keep = np.ones(len(h), bool)
    for q, points in ((q1, uv), (q2, xy)):
        z = q[:, 2]
        keep &= (z > 0.18) & (z < 8)
        keep &= np.linalg.norm(q[:, :2] / np.maximum(z[:, None], 1e-5) - points, axis=1) < 1.6
    r1 = h[:, :3] - first['cameraToWorld'][:3, 3]
    r2 = h[:, :3] - second['cameraToWorld'][:3, 3]
    keep &= np.linalg.norm(np.cross(r1, r2), axis=1) > 0.023 * np.linalg.norm(r1, axis=1) * np.linalg.norm(
        r2, axis=1
    )
    return np.column_stack((uv[keep], q1[keep, 2])), np.column_stack((xy[keep], q2[keep, 2]))


def triangulate(frames, pairs, images):
    # ARKit and SfM provide additional independently positioned sparse points.
    anchors = [[] for _ in frames]
    for i, frame in enumerate(frames):
        sparse = frame.get('sparse')
        if sparse is not None and len(sparse):
            anchors[i].append(np.column_stack(project(np.asarray(sparse), frame)))
    keys = [features(image) for image in images]
    for i, j in pairs:
        hit = correspondences(frames[i], frames[j], keys[i], keys[j])
        if hit:
            anchors[i].append(hit[0])
            anchors[j].append(hit[1])
    points = [np.vstack(rows) if rows else np.empty((0, 3)) for rows in anchors]
    return propagate(frames, images, points)


def propagate(frames, images, anchors, limit=1200):
    """Project corners into other views, retaining one per cell with similar color.

    A view that has too few pairwise matches to fit depth can still see points
    triangulated elsewhere. Preserve the original correspondences first.
    """
    xyz, colors = [], []
    blurred = [cv2.GaussianBlur(im, (5, 5), 1.25).astype('f') for im in images]
    for f, im, a in zip(frames, blurred, anchors):
        if not len(a):
            continue
        h, w = im.shape[:2]
        a = a[
            (a[:, 0] > 2)
            & (a[:, 0] < w - 3)
            & (a[:, 1] > 2)
            & (a[:, 1] < h - 3)
            & (a[:, 2] > 0.2)
            & (a[:, 2] < 5.5)
        ]
        u, v, z = a.T
        k = f['intrinsics']
        rays = np.column_stack(((u - k[2]) / k[0], (v - k[3]) / k[1], np.ones(len(u))))
        transform = f['cameraToWorld']
        xyz.append((rays * z[:, None]) @ transform[:3, :3].T + transform[:3, 3])
        colors.append(im[np.rint(v).astype(int), np.rint(u).astype(int)])
    if not xyz:
        return anchors
    xyz = np.vstack(xyz)
    colors = np.vstack(colors)
    _, ind = np.unique(np.rint(xyz / 0.018).astype(int), axis=0, return_index=True)
    xyz, colors = xyz[ind], colors[ind]
    if len(xyz) > 80000:
        chosen = np.random.default_rng(2).choice(len(xyz), 80000, replace=False)
        xyz, colors = xyz[chosen], colors[chosen]
    out = []
    for f, im, a in zip(frames, blurred, anchors):
        if len(a) > limit:
            out.append(a)
            continue
        h, w = im.shape[:2]
        u, v, z = project(xyz, f)
        visible = (u > 2) & (u < w - 3) & (v > 2) & (v < h - 3) & (z > 0.2) & (z < 5.5)
        u, v, z = u[visible], v[visible], z[visible]
        color = im[np.rint(v).astype(int), np.rint(u).astype(int)]
        match = np.mean(np.abs(color - colors[visible]), axis=1) < 17
        p = np.column_stack((u, v, z))[match]
        p = p[np.argsort(p[:, 2])]
        _, ind = np.unique(np.rint(p[:, :2] / 4).astype(int), axis=0, return_index=True)
        if len(ind) > limit:
            ind = ind[np.linspace(0, len(ind) - 1, limit, dtype=int)]
        out.append(np.vstack((a, p[ind])))
    return out


def refine_depth(depth, anchor):
    """Fit a smooth, low-resolution correction to the remaining relative error."""
    h, w = depth.shape
    u, v, z = anchor.T
    good = (z > 0.2) & (z < 5.5) & (u > 2) & (u < w - 3) & (v > 2) & (v < h - 3)
    u, v, z = np.rint(u[good]).astype(int), np.rint(v[good]).astype(int), z[good]
    residual = z / np.maximum(depth[v, u], 1e-5) - 1
    valid = np.abs(residual) < 0.23
    if valid.sum() < 10:
        return depth
    # Gaussian smoothing on a small grid of signed depth residuals.
    rh, rw = max(10, round(78 * h / max(h, w))), max(10, round(78 * w / max(h, w)))
    index = np.column_stack((np.floor(v[valid] * rh / h), np.floor(u[valid] * rw / w))).astype(int)
    weight = 1 / (1 + (residual[valid] / 0.17) ** 2)
    grid = np.zeros((rh, rw, 2), dtype='f')
    np.add.at(grid, tuple(index.T), np.column_stack((weight * residual[valid], weight)))
    mean = grid[:, :, 0] / np.maximum(grid[:, :, 1], 1e-5)
    grid[:, :, 1] = np.minimum(1, grid[:, :, 1])
    grid[:, :, 0] = mean * grid[:, :, 1]
    blur = cv2.GaussianBlur(grid, (0, 0), 4.0, borderType=cv2.BORDER_CONSTANT)
    correction = blur[:, :, 0] / (blur[:, :, 1] + 0.003)
    depth *= 1 + cv2.resize(correction, (w, h))
    depth[(depth < 0.2) | (depth >= 5.5)] = 0
    return depth


def fit_depth(relative, anchor):
    """Robust affine fit in inverse depth. Return None if geometry is unobservable."""
    h, w = relative.shape
    u, v, z = anchor.T
    good = (z > 0.2) & (z < 7.5) & (u > 2) & (u < w - 3) & (v > 2) & (v < h - 3)
    u, v, z = u[good], v[good], z[good]
    if len(z) < 12:
        return None
    # Repeated matches near a textured object should not outvote the room.
    _, idx = np.unique(np.column_stack((np.rint(u / 3), np.rint(v / 3))), axis=0, return_index=True)
    if len(idx) < 10:
        return None
    u, v, z = u[idx], v[idx], z[idx]
    x = relative[np.rint(v).astype(int), np.rint(u).astype(int)].astype(float)
    y = 1 / z
    if np.std(x) < 1e-5:
        return None
    rng = np.random.default_rng(42)
    i, j = rng.integers(0, len(x), (2, 240))
    valid = np.abs(x[i] - x[j]) > np.std(x) * 0.5
    i, j = i[valid], j[valid]
    slopes = (y[i] - y[j]) / (x[i] - x[j])
    offsets = y[i] - slopes * x[i]
    # Zero-intercept candidates regularize ambiguous flat views.
    slopes = np.r_[slopes, np.median(y / np.maximum(x, 1e-6))]
    offsets = np.r_[offsets, 0.0]
    possible = (slopes > 0) & (offsets > -0.55) & (offsets < 0.45)
    if not possible.any():
        return None
    slopes, offsets = slopes[possible], offsets[possible]
    error = np.abs((slopes[:, None] * x + offsets[:, None]) * z - 1)
    k = np.argmin(np.minimum(error / 0.13, 1).mean(axis=1) + 0.035 * np.abs(offsets))
    scale, shift = slopes[k], offsets[k]
    for _ in range(4):
        residual = np.abs((scale * x + shift) * z - 1)
        weight = 1 / (1 + (residual / 0.06) ** 2)
        weight[residual > 0.25] = 0
        mask = residual < 0.15
        if mask.sum() < 9 or mask.mean() < 0.32:
            return None
        xx = np.column_stack((x * z, z))
        gram = xx.T @ (weight[:, None] * xx)
        gram[1, 1] += len(x) * 0.035
        scale, shift = np.linalg.solve(gram, xx.T @ weight)
        if not scale > 0 or not np.isfinite(scale + shift):
            return None
    disparity = relative * scale + shift
    depth = 1 / np.maximum(disparity, 1e-6)
    depth[(depth < 0.2) | (depth >= 5.5)] = 0
    return refine_depth(depth.astype('f'), anchor), int(mask.sum()), float(np.median(residual))


def consensus(i, frames, depths, neighbours_by_frame, min_support=1):
    frame = frames[i]
    current = depths[i]
    if current is None:
        return None
    h, w = current.shape
    pose = frame['cameraToWorld'].astype('f')
    xyz = (ray_map(frame, h, w) * current[..., None]) @ pose[:3, :3].T + pose[:3, 3]
    support = np.zeros_like(current, dtype=np.uint8)
    projected = np.zeros_like(current, dtype=np.uint8)
    total = current.copy()
    for j in neighbours_by_frame[i]:
        other = depths[j]
        if other is None:
            continue
        u, v, z = project(xyz, frames[j])
        observed = cv2.remap(other, u.astype('f'), v.astype('f'), cv2.INTER_NEAREST)
        valid = (z > 0.1) & (observed > 0.1)
        projected += valid
        agrees = valid & (np.abs(observed - z) < 0.04 + 0.045 * z)
        support += agrees
        total[agrees] += current[agrees] + (observed[agrees] - z[agrees])
    merged = total / (1.0 + support)
    merged[(current <= 0) | (support < np.maximum(min_support, np.ceil(0.22 * projected)))] = 0
    return merged.astype('f')
