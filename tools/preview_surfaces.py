"""Constrained surface estimates for the viewer only. Never supply to spatial queries."""

import cv2
import numpy as np
from room_vision import ray_map
from scan_surfaces import Plane
from scipy import ndimage
from scipy.spatial import cKDTree


def disk(r):
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1,) * 2)


def close(mask, r):
    return (
        cv2.morphologyEx(
            mask.astype("u1"), cv2.MORPH_CLOSE, disk(r), borderType=cv2.BORDER_CONSTANT, borderValue=0
        )
        > 0
    )


def dilate(mask, r):
    return cv2.dilate(mask.astype("u1"), disk(r)) > 0


def blur(im, sigma):
    return cv2.GaussianBlur(im.astype("f"), (0, 0), sigma)


def free(vertices, frames, depths, limit=0.14, *, exhaustive=False):
    # A surface cannot close an opening if cameras actually saw through it.
    count = np.zeros(len(vertices), "i")
    agree = np.zeros_like(count)
    if not len(vertices):
        return count > 0
    stride = 1 if exhaustive else max(1, len(frames) // 75)
    for i in range(0, len(frames), stride):
        frame = frames[i]
        d = depths[i]
        if d is None:
            continue
        p = frame["cameraToWorld"]
        xyz = (vertices - p[:3, 3]) @ p[:3, :3]
        z = xyz[:, 2]
        k = frame["intrinsics"]
        uv = np.rint(xyz[:, :2] / np.maximum(z[:, None], 0.1) * k[:2] + k[2:4]).astype("i")
        ids = np.nonzero(
            (z > 0.10)
            & (uv[:, 0] > 2)
            & (uv[:, 1] > 2)
            & (uv[:, 0] < d.shape[1] - 3)
            & (uv[:, 1] < d.shape[0] - 3)
        )[0]
        if not len(ids):
            continue
        delta = d[uv[ids, 1], uv[ids, 0]] - z[ids]
        count[ids] += delta > limit + 0.015 * z[ids]
        agree[ids] += np.abs(delta) < 0.1
    # Do not recreate geometry directly over the camera path.
    near = cKDTree([f["cameraToWorld"][:3, 3] for f in frames]).query(vertices, distance_upper_bound=0.13)[
        0
    ]
    return (near < 0.13) | ((count >= 2) & (count * 2 >= agree + 1))


def uniform_grid(xyz, mask, c, n):
    h, w = mask.shape
    if min(h, w) < 2:
        return None
    pts = xyz.reshape(-1, 3)
    idx = np.arange(h * w).reshape(h, w)[:-1, :-1].ravel()
    tri = np.concatenate(
        (np.stack([idx, idx + 1, idx + w], axis=1), np.stack([idx + 1, idx + w + 1, idx + w], axis=1))
    )
    tri = tri[mask.ravel()[tri].all(axis=1)]
    if not len(tri):
        return None
    if np.dot(np.cross(pts[1] - pts[0], pts[w] - pts[0]), n) < 0:
        tri = tri[:, ::-1]
    used, idx = np.unique(tri.ravel(), return_inverse=True)
    return pts[used], idx.reshape(-1, 3), c.reshape(-1, 3)[used]


def merge(items):
    pieces = []
    triangles = []
    colors = []
    num = 0
    for value in items:
        if value is None:
            continue
        v, f, c = value
        pieces.append(v)
        triangles.append(f + num)
        colors.append(c)
        num += len(v)
    if num:
        return tuple(np.vstack(x) for x in (pieces, triangles, colors))


def pinholes(mesh, frames, depths):
    """Triangulate small enclosed loops. Only export new faces without observed free space."""
    import open3d as o3d

    vertices = np.asarray(mesh.vertices)
    faces = np.asarray(mesh.triangles)
    if not len(faces) or len(faces) > 1200000:
        return None
    geometry = o3d.t.geometry.TriangleMesh(o3d.core.Tensor(vertices.astype("f")), o3d.core.Tensor(faces))
    patched = geometry.fill_holes(hole_size=0.135).to_legacy()
    result = np.asarray(patched.triangles)
    if len(result) <= len(faces) or not np.array_equal(result[: len(faces)], faces):
        return None
    if not np.array_equal(np.asarray(patched.vertices), vertices.astype("f")):
        return None
    new = result[len(faces) :]
    corners = vertices[new]
    edges = np.linalg.norm(corners - np.roll(corners, 1, axis=1), axis=2)
    keep = (np.max(edges, axis=1) < 0.22) & (np.min(edges, axis=1) > 1e-5)
    keep &= ~free(corners.mean(axis=1), frames, depths, 0.10)
    if not keep.any():
        return None
    used, ids = np.unique(new[keep].ravel(), return_inverse=True)
    return vertices[used], ids.reshape(-1, 3), np.asarray(mesh.vertex_colors)[used]


class PlaneGrid:
    def __init__(self, origin, n, u, v, shape, step):
        self.origin = np.array(origin)
        self.n = np.asarray(n)
        self.directions = np.array([u, v])
        self.shape = shape
        self.step = step
        self.points = np.indices(shape)[::-1].transpose(1, 2, 0) @ self.directions * step + self.origin

    def uv(self, points):
        return np.rint((points - self.origin) @ self.directions.T / self.step).astype("i")

    def mask(self, poly):
        a = np.zeros(self.shape, "u1")
        cv2.fillPoly(a, [self.uv(poly).clip(-20000, 20000)], 1)
        return a > 0

    def sources(self, vertices, colors, normals, thickness):
        h, w = self.shape
        dist = (vertices - self.origin) @ self.n
        xy = self.uv(vertices)
        dot = normals @ self.n
        keep = (
            (xy[:, 0] >= 0)
            & (xy[:, 0] < w)
            & (xy[:, 1] >= 0)
            & (xy[:, 1] < h)
            & (abs(dist) < thickness)
            & (dot > 0.46)
        )
        samples = np.zeros((h, w, 5), "f")
        if keep.sum() > 0:
            weight = dot[keep] ** 2
            data = np.column_stack((colors[keep], dist[keep], np.ones(keep.sum())))
            np.add.at(samples, (xy[keep, 1], xy[keep, 0]), data * weight[:, None])
        return samples


def interpolate(a):
    # Pull local colors and offsets into shaded patches without copying furniture texture across gaps.
    known = a[:, :, 4] > 0
    d, ix = ndimage.distance_transform_edt(~known, return_indices=True)
    sm = blur(a, 1.1)
    sm = sm[:, :, :4] / np.maximum(1e-7, sm[:, :, 4:])
    values = sm[tuple(ix)]
    blur1 = blur(values, 2)
    blur2 = blur(values, 5)
    t = np.minimum(1, d[:, :, None] / 4)
    values = values * (1 - t) + blur1 * t
    t = np.clip((d[:, :, None] - 3) / 10, 0, 1)
    values = values * (1 - t) + blur2 * t
    return d, values


def floor_rays(g, frames, depths):
    """Horizontal footprint swept by visible depth rays. Preserve concave layouts."""
    votes = np.zeros(g.shape, "i")
    for i in range(0, len(frames), max(1, len(frames) // 90)):
        f = frames[i]
        d = depths[i]
        if d is None:
            continue
        pose = f["cameraToWorld"]
        pos = tuple(g.uv(pose[:3, 3]))
        step = max(5, round(max(d.shape) / 34))
        valid = d[::step, ::step] > 0.1
        xyz = ray_map(f, *d.shape)[::step, ::step][valid] * d[::step, ::step][valid][:, None]
        world = xyz @ pose[:3, :3].T + pose[:3, 3]
        ends = g.uv(world[(world[:, 1] > -0.1) & (world[:, 1] < 2.1)])
        mask = np.zeros(g.shape, "u1")
        for x, y in ends:
            cv2.line(mask, pos, (x, y), 1, 2)
        votes += mask
    return votes


def upright_panels(vertices, normals, anchors, frames):
    """Find large fragmented wall-like surfaces not already anchored by ARKit.

    Vote for a line in the horizontal projection, then refit it using
    the inliers. Never feed these hypotheses back into metric geometry.
    """
    valid = (abs(normals[:, 1]) < 0.44) & (vertices[:, 1] > 0.04)
    ids = np.flatnonzero(valid)
    if len(ids) < 720:
        return []
    if len(ids) > 18000:
        ids = ids[np.linspace(0, len(ids) - 1, 18000).astype(int)]
    pts = vertices[ids]
    cameras = np.array([f["cameraToWorld"][:3, 3] for f in frames])
    angles = np.linspace(0, np.pi, 48, endpoint=False)
    axes = np.stack([np.cos(angles), np.zeros(len(angles)), np.sin(angles)], 1)
    bins = np.rint((pts @ axes.T) / 0.055).astype(int)
    bins -= bins.min(axis=0)
    consistent = np.abs(normals[ids] @ axes.T) > 0.86
    panels = []
    live = np.ones(len(pts), bool)
    for _ in range(12):
        peaks = []
        for j in range(len(axes)):
            counts = np.bincount(bins[live & consistent[:, j], j])
            if len(counts) >= 3:
                votes = np.convolve(counts, [1, 2, 1], mode="same")
                peaks.append((votes.max(), j, votes.argmax()))
        if not peaks or max(peaks)[0] < 600:
            break
        _, j, k = max(peaks)
        use = live & consistent[:, j] & (np.abs(bins[:, j] - k) <= 2)
        live[use] = False
        if use.sum() < 720:
            continue
        center = pts[use].mean(0)
        aligned = pts[use] - center
        _, singular, rot = np.linalg.svd(aligned[:, [0, 2]], full_matrices=False)
        if singular[0] <= singular[1] * 4:
            continue
        normal = np.array([rot[1, 0], 0, rot[1, 1]])
        side = (cameras - center) @ normal
        if min((side < -0.12).mean(), (side > 0.12).mean()) > 0.10:
            continue
        if any(
            p.kind in ("wall", "vertical", "upright")
            and p.area > 1.3
            and abs(normal @ p.normal) > 0.96
            and abs((center - p.middle) @ p.normal) < 0.16
            for p in anchors + panels
        ):
            continue
        along = np.array([normal[2], 0, -normal[0]])
        low, high = np.percentile(aligned @ along, [1, 99])
        y0, y1 = np.percentile(aligned[:, 1], [1, 99])
        area = (high - low) * (y1 - y0)
        if high - low < 0.75 or y1 - y0 < 1.15 or len(aligned) < 150 * area:
            continue
        polygon = center + np.outer([low, low, high, high], along) + np.outer([y0, y1, y1, y0], [0, 1, 0])
        panels.append(Plane("upright", normal, polygon, center, area))
    return panels


def approximate(mesh, frames, depths, size, planes, step=0.035):
    """Construct a bounded, colored backing. It has no feature or collision index."""
    verts = np.asarray(mesh.vertices)
    colors = np.asarray(mesh.vertex_colors)
    normals = np.asarray(mesh.compute_vertex_normals().vertex_normals)
    a, b, c = size
    step = max(step, max(size) / 288)
    if min(size) < 0.5 or b > 12:
        return None
    planes = [p for p in planes if np.max(abs(p.polygon)) < max(size) + 0.8]
    g = PlaneGrid(
        [-a / 2, 0, -c / 2], [0, 1, 0], [1, 0, 0], [0, 0, 1], (int(c / step) + 1, int(a / step) + 1), step
    )
    pieces = [pinholes(mesh, frames, depths)]
    samples = g.sources(verts, colors, normals, 0.095)
    n = samples[:, :, 4] > 0
    known = np.zeros(g.shape, bool)
    for plane in planes:
        if plane.kind == "floor" and abs(plane.middle[1]) < 0.12:
            known |= g.mask(plane.polygon)
    if n.sum() * step**2 > 0.24:
        votes = floor_rays(g, frames, depths)
        d, values = interpolate(samples)
        support = (votes >= 2) | ((votes > 0) & (known | dilate(n, 5))) | n
        reach = 2.2 if known.any() else 0.42
        support &= d * step < reach
        pad = max(1, int(0.21 / step))
        smoothed = close(np.pad(support, pad + 1), pad)[pad + 1 : -pad - 1, pad + 1 : -pad - 1]
        support = blur(smoothed, 1.55) > 0.51
        support = (ndimage.binary_fill_holes(support) | n) & (d * step < reach) & dilate(votes > 0, 3)
        # Soft contact shadow under observed elevated surfaces.
        xy = g.uv(verts[(verts[:, 1] > 0.14) & (verts[:, 1] < 1.04)])
        occlude = np.zeros(g.shape, "u1")
        occlude[xy[:, 1].clip(0, g.shape[0] - 1), xy[:, 0].clip(0, g.shape[1] - 1)] = 1
        shade = np.clip(0.17 * blur(dilate(occlude, 2), 2) + 0.13 * blur(dilate(occlude, 2), 5), 0, 0.36)
        xyz = g.points.copy()
        xyz[:, :, 1] = np.clip(values[:, :, 3], -0.05, 0.02) - 0.032
        col = values[:, :, :3] * (1 - shade[:, :, None] * np.clip(d[:, :, None] / 4, 0, 1))
        region = support & dilate(d > 0, 2)
        region[region] &= ~free(xyz[region], frames, depths)
        pieces.append(uniform_grid(xyz, region, col, g.n))
    for p in planes:
        if p.kind not in ("seat", "table", "horizontal") or not 0.4 < p.middle[1] < 1.75 or p.area < 0.30:
            continue
        g.origin[1] = p.middle[1]
        src = g.sources(verts, colors, normals, 0.138)
        n = src[:, :, 4] > 0
        mask = g.mask(p.polygon)
        if (mask & n).sum() < 40:
            continue
        d, values = interpolate(src)
        region = (d * step < 0.47) & dilate(mask, 1)
        xyz = g.points.copy()
        xyz[:, :, 1] = p.middle[1] + values[:, :, 3] * 0.89 - 0.031
        # Missing triangles can be smaller than one cell. Continue the
        # backing under the measured top, inset along its normal.
        region[region] &= ~free(xyz[region], frames, depths)
        col = values[:, :, :3] * (1 - 0.07 * np.minimum(1, d[:, :, None] / 5))
        pieces.append(uniform_grid(xyz, region, col, g.n))
        if p.kind == "seat" and p.area > 1 and p.middle[1] < 0.92 and known.any():
            pieces.append(seat_edges(g, mask & (d * step < 0.38), xyz, col, frames, depths))
    for p in planes + upright_panels(verts, normals, planes, frames):
        if p.kind not in ("wall", "vertical", "upright") or p.area < 0.35:
            continue
        # local vertical projection
        normal = p.normal.copy()
        direction = np.array([normal[2], 0, -normal[0]])
        direction /= np.linalg.norm(direction)
        normal = np.cross(direction, [0, 1, 0])
        if np.median([(f["cameraToWorld"][:3, 3] - p.middle) @ normal for f in frames]) < 0:
            normal = -normal
        t = (p.polygon - p.middle) @ direction
        start = p.middle + (t.min() - 0.25) * direction
        start[1] = 0
        grid = PlaneGrid(
            start,
            normal,
            direction,
            [0, 1, 0],
            (int(b / step) + 1, int((np.ptp(t) + 0.5) / step) + 1),
            step,
        )
        src = grid.sources(verts, colors, normals, 0.16)
        n = src[:, :, 4] > 0
        mask = grid.mask(p.polygon)
        if (mask & n).sum() < 38:
            continue
        d, values = interpolate(src)
        extend = dilate(n, 3).mean(axis=0) > 0.22
        region = (mask | extend[None, :]) & (d * step < 0.44) & dilate(d > 0, 2)
        if p.kind == "upright":
            # A fitted panel can bridge short gaps between samples. Never
            # extrapolate an entire wall from its bounding rectangle.
            near = dilate(n, 2)
            across = np.maximum.accumulate(near, 1) & np.maximum.accumulate(near[:, ::-1], 1)[:, ::-1]
            vertical = np.maximum.accumulate(near, 0) & np.maximum.accumulate(near[::-1], 0)[::-1]
            region &= (across | vertical) & (d * step < 0.29) & dilate(mask, 2)
        if p.kind == "vertical":
            region &= dilate(mask, 2)
        inset = 0.058 if p.kind == "upright" else 0.037
        xyz = grid.points + ((values[:, :, 3] * 0.90 - inset)[:, :, None] * normal)
        region &= (abs(xyz[:, :, 0]) <= a / 2) & (abs(xyz[:, :, 2]) <= c / 2)
        region[region] &= ~free(xyz[region], frames, depths)
        col = values[:, :, :3] * (1 - 0.06 * np.minimum(1, d[:, :, None] / 5))
        pieces.append(uniform_grid(xyz, region, col, normal))
    return merge(pieces)


def seat_edges(grid, footprint, xyz, col, frames, depths):
    """Continue the edge of a broad low seat only in the shadow of the top.

    Never enclose a table or a narrow chair. Suppress portions intersected
    by rays to a surface behind the outline, including gaps beneath furniture.
    """
    from scipy.ndimage import gaussian_filter1d

    curves, _ = cv2.findContours(footprint.astype("u1"), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    strips = []
    for boundary in curves:
        if abs(cv2.contourArea(boundary)) * grid.step**2 < 0.83:
            continue
        pts = boundary[:, 0, :].astype("f")
        if len(pts) < 12:
            continue
        path = gaussian_filter1d(pts, 1.4, axis=0, mode="wrap")
        indices = tuple(np.rint(path).astype("i")[:, ::-1].T)
        xz = path @ grid.directions * grid.step + grid.origin
        xz[:, 1] = gaussian_filter1d(xyz[indices][:, 1], 1.65, axis=0, mode="wrap")
        xz[:, 1] = np.clip(xz[:, 1], grid.origin[1] - 0.16, grid.origin[1] + 0.055) + 0.012
        high = gaussian_filter1d(col[indices], 2.0, axis=0, mode="wrap")
        normal = np.roll(xz, 1, axis=0) - np.roll(xz, -1, axis=0)
        normal[:, 1] = 0
        normal = np.cross(normal, [0, 1, 0])
        normal /= np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-5)
        if (normal * (xz - xz.mean(0))).sum() < 0:
            normal = -normal
        pts = []
        colors = []
        num = max(7, int(grid.origin[1] / 0.036))
        for t in np.linspace(0, 1, num):
            offset = 0.012 + 0.025 * t
            p = xz - offset * normal
            p[:, 1] = xz[:, 1] * (1 - t) + (-0.035) * t
            pts.append(p)
            tint = 1 - 0.27 * t - 0.15 * np.exp(-(1 - t) * 12)
            scolor = np.median(high, axis=0)
            blend = np.minimum(0.85, t * 1.35)
            colors.append((scolor * blend + high * (1 - blend)) * tint)
        pts = np.array(pts)
        colors = np.array(colors)
        pts = np.concatenate((pts, pts[:, :1, :]), axis=1)
        colors = np.concatenate((colors, colors[:, :1, :]), axis=1)
        inside = ~free(pts.reshape(-1, 3), frames, depths, 0.105).reshape(pts.shape[:2])
        strips.append(uniform_grid(pts, inside, colors, normal[0]))
    return merge(strips)
