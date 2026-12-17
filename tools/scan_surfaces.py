"""Use bounded AR plane observations to stabilize metric, image-supported depths.

A plane is a constraint on a visible patch, never permission to color an
entire wall or mark unseen floor as traversable. See preview_surfaces for the
separate, non-measurable display layer.
"""

from dataclasses import dataclass, replace

import cv2
import numpy as np
from room_vision import ray_map


@dataclass
class Plane:
    kind: str
    normal: np.ndarray
    polygon: np.ndarray
    middle: np.ndarray
    area: float

    def shifted(self, origin):
        return replace(self, polygon=self.polygon - origin, middle=self.middle - origin)


@dataclass
class ScanRecovery:
    """Transient ARKit inputs. These never come from a scene manifest."""

    planes: list[Plane]
    views: list[tuple]
    depths: list
    floor: str
    motion: bool

    def trim(self, mesh):
        import open3d as o3d

        if self.motion:
            mesh.remove_vertices_by_mask(lens_artifacts(np.asarray(mesh.vertices), self.views))
        if not mesh.has_triangles():
            raise ValueError("There are too many deep clashes around the lens. Please stay away from the film.")
        # Enforce a physical minimum. A fixed triangle count discards
        # larger and larger patches as voxel spacing increases.
        labels, _, areas = mesh.cluster_connected_triangles()
        mesh.remove_triangles_by_mask(np.asarray(areas)[np.asarray(labels)] < min(0.085, max(areas)))
        mesh.remove_unreferenced_vertices()
        if self.motion:
            mesh = mesh.filter_smooth_taubin(
                number_of_iterations=2, filter_scope=o3d.geometry.FilterScope.Vertex
            )
        return mesh

    def evaluate(self, mesh, frames, size):
        from preview_surfaces import approximate

        report = dict(planes=len(self.planes))
        preview = None
        if self.floor != "estimate":
            from room_backing import backing, overview

            # "frames" and depths are the selected fusion subset. The full
            # survey can have many more poses, so derive each view here.
            if len(self.planes) >= 3 and len(frames) == len(self.depths):
                views = [(f['cameraToWorld'], f['intrinsics'], d.shape) for f, d in zip(frames, self.depths)]
                mm = [np.rint(np.where((d > .15) & (d < 5.5), d, 0)*1000).astype('u2') for d in self.depths]
                def image(i):
                    return cv2.imread(str(frames[i]['rgb']), cv2.IMREAD_COLOR)
                # This is the cropped and trimmed TSDF, before GLB packing.
                support = np.ones(len(mesh.vertices), 'u1')
                preview = backing(mesh, support, self.planes, views, mm, image, size)
                if preview is not None:
                    direction = overview(mesh, support, np.max(preview[0][:, 1]))
                    if direction:
                        report['overview'] = direction
            if preview is None:
                preview = approximate(mesh, frames, self.depths, size, self.planes)
        report["previewTriangles"] = len(preview[1]) if preview is not None else 0
        return report, preview


def surface_anchors(records):
    """Recover the plane from its vertices and reject degenerate or inconsistent anchors."""
    horizontal = ("floor", "seat", "horizontal", "table", "ceiling")
    result = []
    for plane in records:
        kind = plane.get("kind")
        if kind not in (*horizontal, "wall", "vertical"):
            continue
        pts = np.asarray(plane.get("boundary", []), float)
        if (
            not 3 <= len(pts) <= 2048
            or pts.shape[1:] != (3,)
            or not np.isfinite(pts).all()
            or np.max(np.abs(pts)) > 1000
        ):
            continue
        center = pts.mean(axis=0)
        p = pts - center
        _, w, rotation = np.linalg.svd(p, full_matrices=False)
        normal = rotation[2]
        if w[1] < 0.04 or np.max(np.abs(p @ normal)) > 0.03:
            continue
        if kind in horizontal and abs(normal[1]) < 0.97:
            continue
        if kind in ("wall", "vertical") and abs(normal[1]) > 0.24:
            continue
        area = abs(cv2.contourArea((p @ rotation[:2].T).astype("f")))
        if 0.055 < area < 300:
            result.append(Plane(kind, normal, pts, center, area))
    return sorted(result, key=lambda plane: -plane.area)[:48]


def polygon_mask(frame, polygon, h, w):
    """Clip polygons crossing the camera before perspective projection."""
    k = frame["intrinsics"]
    pose = frame["cameraToWorld"]
    p = (polygon - pose[:3, 3]) @ pose[:3, :3]
    if p[:, 2].max() < 0.14:
        return None
    if p[:, 2].min() < 0.05:
        pts = []
        a = p[-1]
        for b in p:
            if (a[2] < 0.05) != (b[2] < 0.05):
                pts.append(a + (0.05 - a[2]) / (b[2] - a[2]) * (b - a))
            if b[2] >= 0.05:
                pts.append(b)
            a = b
        if len(pts) < 3:
            return None
        p = np.asarray(pts)
    xy = p[:, :2] / p[:, 2, None] * k[:2] + k[2:4]
    x0, y0 = xy.min(axis=0)
    x1, y1 = xy.max(axis=0)
    if x0 >= w or x1 < 0 or y0 >= h or y1 < 0:
        return None
    mask = np.zeros((h, w), "u1")
    cv2.fillPoly(mask, [np.rint(xy.clip(-16000, 16000)).astype("i")], 1)
    return mask


def constrain_depth(frame, depth, estimate, anchors):
    """Robust point-to-plane corrections, including gaps with an independent image prediction.

    Both observed and restored pixels need a coherent neighbourhood near
    this plane. Preserve nearer objects, openings and grazing angles. Only
    use the pre-consensus prediction if the frame also has multi-view support.
    """
    if depth is None or estimate is None or not anchors or np.count_nonzero(depth) < 48:
        return depth
    h, w = depth.shape
    pose = frame["cameraToWorld"]
    rays = ray_map(frame, h, w)
    supported = depth > 0.18
    values = np.where(supported, depth, estimate)
    best = np.full_like(depth, 2)
    out = depth.copy()
    for anchor in anchors:
        normal = anchor.normal
        offset = normal @ (anchor.middle - pose[:3, 3])
        if abs(offset) < 0.1 or abs(offset) > 5.5:
            continue
        mask = polygon_mask(frame, anchor.polygon, h, w)
        if mask is None or cv2.countNonZero(mask) < 48:
            continue
        dot = rays @ (normal @ pose[:3, :3]).astype("f")
        strict = anchor.kind in ("seat", "horizontal", "vertical", "table")
        tolerance = 0.075 if strict else 0.135 if anchor.kind == "wall" else 0.12
        residual = np.abs(dot * values - offset)
        overlap = (mask != 0) & (dot * np.sign(offset) > 0.32) & (values > 0.2) & (residual < tolerance)
        if np.count_nonzero(overlap & supported) < 36:
            continue
        near = cv2.boxFilter((overlap & (residual < tolerance * 0.72)).astype("f"), -1, (11, 11))
        score = residual / tolerance + (0.13 if strict else 0)
        use = overlap & (near > 0.48) & (score < best)
        if not use.any():
            continue
        z = offset / dot[use]
        weight = np.clip(1.25 - 1.1 * (residual[use] / tolerance) ** 2, 0, 1)
        out[use] = np.where(supported[use], values[use] + (z - values[use]) * weight, z)
        best[use] = score[use]
    out[(out < 0.2) | (out > 5.5)] = 0
    return out


def expand_bounds(low, high, xyz, height, floor):
    """Keep high walls and off-centre details without letting outliers grow the room indefinitely."""
    outer_low, outer_high = np.percentile(xyz, [0.1, 99.9], axis=0)
    extent = np.array([0, 2])
    low = np.minimum(low, np.maximum(low - 0.52, outer_low[extent] - 0.04))
    high = np.maximum(high, np.minimum(high + 0.52, outer_high[extent] + 0.04))
    top = max(height, min(outer_high[1] - floor + 0.065, height + 0.62, 3.6))
    return low, high, top


def lens_artifacts(vertices, views):
    """Reject near-lens floaters left by overlapping monocular depth maps.

    Motion depth only starts at 20 cm. Limit the exclusion to the optical
    centre and the first 12 cm *inside* a recorded field of view, so a wall
    just behind the photographer is preserved.
    """
    from scipy.spatial import cKDTree

    tree = cKDTree(vertices)
    remove = np.zeros(len(vertices), bool)
    for pose, k, (h, w) in views:
        ids = tree.query_ball_point(pose[:3, 3], 0.2)
        if not ids:
            continue
        local = (vertices[ids] - pose[:3, 3]) @ pose[:3, :3]
        x, y, z = local.T
        u = x * k[0] + k[2] * z
        v = y * k[1] + k[3] * z
        inside = (z > 0) & (z < 0.12) & (u >= 0) & (u < w * z) & (v >= 0) & (v < h * z)
        remove[ids] |= (np.linalg.norm(local, axis=1) < 0.065) | inside
    return remove


def review_view(view, index, missing):
    """Keep the original viewpoint and the centre of the largest gap, without an extra photo."""
    pose, k, (h, w) = view
    # Use the thickest part of a gap. The centroid of several disjoint
    # regions can easily fall on a well-observed piece of furniture.
    mask = np.pad(missing.astype("u1"), 1)
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, 5)[1:-1, 1:-1]
    y, x = np.unravel_index(distance.argmax(), missing.shape)
    target = ((np.array([x, y]) + 0.5) / missing.shape[::-1]).round(4)
    dy = pose[1, :3] @ [(target[0] * w - k[2]) / k[0], (target[1] * h - k[3]) / k[1], 1]
    return dict(
        frame=index + 1,
        coverage=round(float(1 - missing.mean()), 4),
        target=target.tolist(),
        aim="up" if dy > 0.22 else "down" if dy < -0.22 else "level",
        position=pose[:3, 3].round(5).tolist(),
        forward=pose[:3, 2].round(6).tolist(),
        up=(-pose[:3, 1]).round(6).tolist(),
        verticalFov=round(float(np.degrees(2 * np.arctan(h / (2 * k[1])))), 4),
        aspect=round(w / h, 6),
    )


def review_list(weak, limit=4):
    """Prioritize different heights, then distinct camera positions and directions."""
    ranked = sorted(weak, key=lambda x: x["coverage"])
    selected = []
    for different_height in (True, False):
        for item in ranked:
            if different_height and any(x["aim"] == item["aim"] for x in selected):
                continue
            if any(
                np.dot(x["forward"], item["forward"]) > 0.88
                and np.linalg.norm(np.subtract(x["position"], item["position"])) < 0.7
                and x["aim"] == item["aim"]
                for x in selected
            ):
                continue
            selected.append(item)
            if len(selected) == limit:
                return selected
    return selected


def coverage_report(mesh, views):
    """Evaluate an in-memory mesh without generating the viewer's support overlay."""
    from survey import coverage

    return coverage(mesh, views)[0]
