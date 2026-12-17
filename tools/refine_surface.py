"""Conservative post-fusion corrections using the calibrated source observations."""
import cv2
import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

from scan_surfaces import lens_artifacts
from survey import camera_rays


def caster(vertices, faces):
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(np.asarray(vertices, 'f')), o3d.core.Tensor(np.asarray(faces, 'u4')))
    return scene


def cast(scene, rays):
    return scene.cast_rays(o3d.core.Tensor(rays.astype('f')), nthreads=3)['t_hit'].numpy()


def gap_faces(scene, view, depth):
    """Make candidates only from neighbouring pixels in actual depth maps (mm)."""
    h, w = depth.shape
    stride = max(1, round(max(h, w)/144))
    y, x = np.mgrid[stride//2:h:stride, stride//2:w:stride]
    z = depth[y, x].astype('f')*.001
    valid = (z > .22) & (z < 4.5)
    rays = camera_rays(*view, (x+.5)/w, (y+.5)/h)
    hits = np.zeros(z.shape, 'f')
    if not valid.any():
        return
    hits[valid] = cast(scene, rays[valid])
    gap = np.isinf(hits)
    if not gap.any():
        return
    # A rim vertex may touch the original surface, but never cross a depth edge.
    use = valid & (gap | (abs(hits-z)<.025))
    step = z.shape[1]
    ids = np.arange(z.size).reshape(z.shape)[:-1, :-1].ravel()
    tri = np.concatenate([ids[:, None]+[0, step, 1], ids[:, None]+[1, step, step+1]])
    tri = tri[use.ravel()[tri].all(1) & (gap.ravel()[tri].sum(1) >= 2)]
    if not len(tri):
        return
    values = z.ravel()[tri]
    tri = tri[np.ptp(values, axis=1) < .012+.015*values.mean(1)]
    if not len(tri):
        return
    point_ids, inverse = np.unique(tri, return_inverse=True)
    xyz = rays[:, :, :3] + rays[:, :, 3:]*z[:, :, None]
    return xyz.reshape(-1, 3)[point_ids], inverse.reshape(-1, 3), x.ravel()[point_ids], y.ravel()[point_ids]


def corroborate(points, faces, sources, views, depths, colors, image):
    """One other translated exposure must agree at all three corners.

    Also veto a face when another calibrated view measured free space through
    any corner. A repeated photograph from one optical centre cannot help.
    """
    origins = np.array([pose[:3, 3] for pose, _, _ in views])
    direction = points-origins[sources]
    length = np.linalg.norm(direction, axis=1)
    direction /= np.maximum(length[:, None], 1e-6)
    conflict = np.zeros(len(points), bool)
    votes = np.zeros(len(faces), int)
    for j, ((pose, k, _), depth) in enumerate(zip(views, depths)):
        if depth is None:
            continue
        delta = points-origins[j]
        local = delta @ pose[:3, :3]
        x, y, z = local.T
        h, w = depth.shape
        u, v = x*k[0]+k[2]*z, y*k[1]+k[3]*z
        ids = np.flatnonzero((z > .15) & (u >= 0) & (u <= (w-1)*z) & (v >= 0) & (v <= (h-1)*z)
                             & (sources != j))
        if not len(ids):
            continue
        px = np.rint(u[ids]/z[ids]).astype(int)
        py = np.rint(v[ids]/z[ids]).astype(int)
        actual = depth[py, px]*.001
        error = actual-z[ids]
        conflict[ids[error > .10+.015*z[ids]]] = True
        lateral = np.linalg.norm(np.cross(delta[ids], direction[ids]), axis=1)
        ok = (abs(error) < .03+.012*z[ids]) & (lateral >= np.maximum(.07, .05*length[ids]))
        ok &= (delta[ids]*direction[ids]).sum(1) > .45*np.linalg.norm(delta[ids], axis=1)
        if not ok.any():
            continue
        diff = abs(image(j)[py[ok], px[ok]].astype('f') - colors[ids[ok]])
        agree = np.zeros(len(points), bool)
        agree[ids[ok]] = (diff.mean(axis=1) < 32) & (diff.max(axis=1) < 55)
        votes += agree[faces].all(1)
    return (votes > 0) & ~conflict[faces].any(1)


def verified_batch(parts, views, depths, image):
    """Bound candidate memory, while still testing every batch against every camera."""
    xyz, tri, sources, colors = [np.concatenate(items) for items in zip(*parts)]
    safe = ~lens_artifacts(xyz, views)
    tri = tri[safe[tri].all(1)]
    if len(tri):
        tri = tri[corroborate(xyz, tri, sources, views, depths, colors, image)]
    if len(tri):
        ids, inverse = np.unique(tri, return_inverse=True)
        return xyz[ids], inverse.reshape(-1, 3), sources[ids], colors[ids]


def recover(vertices, faces, views, depths, image, size, *, batch_size=120000):
    """Recover observed patches next to the mesh. Never use display-only infill as input."""
    scene = caster(vertices, faces)
    tree = cKDTree(vertices)
    width, height, depth = size
    parts, verified = [], []
    count = 0

    def flush():
        nonlocal count
        batch = verified_batch(parts, views, depths, image)
        if batch is not None:
            verified.append(batch)
        parts.clear()
        count = 0

    for i, (view, measured) in enumerate(zip(views, depths)):
        if measured is None:
            continue
        candidate = gap_faces(scene, view, measured)
        if candidate is None:
            continue
        xyz, tri, x, y = candidate
        ok = ((abs(xyz[:, 0]) < width/2) & (abs(xyz[:, 2]) < depth/2)
              & (xyz[:, 1] > -.15) & (xyz[:, 1] < height)
              & (tree.query(xyz, distance_upper_bound=.16)[0] < .16))
        tri = tri[ok[tri].all(1)]
        if not len(tri):
            continue
        ids, inverse = np.unique(tri, return_inverse=True)
        parts.append((xyz[ids], inverse.reshape(-1, 3)+count, np.full(len(ids), i), image(i)[y[ids], x[ids]]))
        count += len(ids)
        if count >= batch_size:
            flush()
    if parts:
        flush()
    if not verified:
        return
    # Resolve overlaps across runs only once, after joining all accepted candidates.
    offset = 0
    for points, triangles, _, _ in verified:
        triangles += offset
        offset += len(points)
    xyz, tri, sources, colors = [np.concatenate(items) for items in zip(*verified)]
    del verified
    if len(tri):
        blocked = projected_risks(scene, xyz, views)
        tri = tri[~blocked[tri].any(1)]
    if len(tri):
        tri = tri[~projected_risks(scene, xyz[tri].mean(1), views)]
    tri = clear_sightlines(scene, xyz, tri, views)
    if not len(tri):
        return
    return select_patches(xyz, tri, sources, colors, tree)


def select_patches(xyz, tri, sources, colors, tree):
    """Keep connected patches touching the rim. Avoid stacking the same patch from multiple views."""
    labels = sources[tri[:, 0]]
    kept = []
    prior = None
    for i in np.argsort(-np.bincount(labels), kind='stable'):
        current = tri[labels == i]
        if not len(current):
            break
        if prior is not None:
            far = prior.query(xyz[current].mean(1), distance_upper_bound=.018)[0] > .018
            current = current[far]
        if not len(current):
            continue
        ids, inverse = np.unique(current, return_inverse=True)
        patch = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(xyz[ids]),
                                           o3d.utility.Vector3iVector(inverse.reshape(-1, 3)))
        groups, _, areas = patch.cluster_connected_triangles()
        groups = np.asarray(groups)
        rim = tree.query(xyz[ids], distance_upper_bound=.035)[0] < .035
        connected = np.bincount(groups, weights=rim[inverse.reshape(-1, 3)].any(1))
        good = (np.asarray(areas) > .0015) & (connected >= 2)
        if good.any():
            kept.append(current[good[groups]])
            prior = cKDTree(xyz[np.unique(np.vstack(kept))])
    if not kept:
        return
    ids, inverse = np.unique(np.vstack(kept), return_inverse=True)
    return xyz[ids], inverse.reshape(-1, 3), colors[ids, ::-1]/255.


def projected_risks(scene, points, views, normals=None):
    """Probe exact rays to candidates too small to be caught by the survey grid."""
    blocked = np.zeros(len(points), bool)
    for pose, k, (h, w) in views:
        eye = pose[:3, 3]
        delta = points-eye
        x, y, z = (delta @ pose[:3, :3]).T
        u, v = x*k[0]+k[2]*z, y*k[1]+k[3]*z
        ok = (~blocked & (z > .1) & (u >= 0) & (u < w*z) & (v >= 0) & (v < h*z))
        if normals is not None:
            ok &= abs((normals*delta).sum(1)) < .23*np.linalg.norm(delta, axis=1)
        ids = np.flatnonzero(ok)
        if not len(ids):
            continue
        rays = np.column_stack((np.broadcast_to(eye, (len(ids), 3)), delta[ids]))
        d = cast(scene, rays)*z[ids]
        if normals is not None:
            # Lock surfaces visible at grazing angles, even if only the rim is seen.
            blocked[ids[d > z[ids]-.05]] = True
        else:
            blocked[ids[(d > z[ids]+.04) & (d < 5.5)]] = True
    return blocked


def sightline_mask(original, xyz, tri, batches):
    """Check every layer, including faces behind another rejected patch."""
    blocked = np.zeros(len(tri), bool)
    if not len(tri):
        return ~blocked
    patch = caster(xyz, tri)
    for rays in batches:
        hits = np.isfinite(cast(patch, rays))
        if not hits.any():
            continue
        subset = rays[hits]
        result = patch.list_intersections(o3d.core.Tensor(subset), nthreads=3)
        dist = cast(original, subset)[result['ray_ids'].numpy()]
        d = result['t_hit'].numpy()
        conflict = ((dist < 5.5) & (dist-d > .045)) | (d < .12)
        blocked[result['primitive_ids'].numpy()[conflict]] = True
    return ~blocked


def clear_sightlines(original, xyz, tri, views, grids=(96, 192)):
    """Reject patches in front of prior first hits, including views without usable depth."""
    def batches():
        for side in grids:
            y, x = (np.mgrid[:side, :side].astype('f')+.5)/side
            for start in range(0, len(views), 16):
                yield np.array([camera_rays(*view, x, y) for view in views[start:start+16]], 'f')
    return tri[sightline_mask(original, xyz, tri, batches())]


def straighten(mesh, planes, support):
    """Relax only the interiors of multi-view walls along their measured normals.

    The neighbours, not the absolute anchor position, set the local offset.
    This avoids steps when anchors from several runs differ by a few cm.
    """
    from scipy.sparse import csr_matrix

    points = np.asarray(mesh.vertices).copy()
    faces = np.asarray(mesh.triangles)
    normals = np.asarray(mesh.compute_vertex_normals().vertex_normals)
    fixed = support != 2
    fixed[np.asarray(mesh.get_non_manifold_edges(allow_boundary_edges=False)).reshape(-1)] = True
    a, b = faces.ravel(), np.roll(faces, 1, axis=1).ravel()
    pair = np.sum(normals[a]*normals[b], axis=1)
    fixed[a[pair < .94]] = True
    fixed[b[pair < .94]] = True
    # A complete one-ring is required on every side of an edge.
    graph = csr_matrix((np.ones(len(a), 'f'), (a, b)), shape=(len(points),)*2)
    graph = graph + graph.T
    fixed |= (graph @ fixed.astype('f')) > 0
    delta = np.zeros_like(points)
    score = np.zeros(len(points))
    for plane in planes:
        if plane.kind not in ('wall', 'vertical') or plane.area < .35:
            continue
        n = plane.normal
        offset = (points-plane.middle)@n
        facing = abs(normals@n)
        rows = np.flatnonzero((facing > .90) & (abs(offset) < .035) & (support == 2))
        if len(rows) < 80:
            continue
        axes = np.argsort(abs(n))[:2]
        contour = np.ascontiguousarray(plane.polygon[:, axes], 'f')
        near = np.array([cv2.pointPolygonTest(contour, tuple(p), True)
                         for p in points[rows][:, axes]])
        inside = near > .02
        ids = rows[inside]
        if len(ids) < 80:
            continue
        adj = graph[ids][:, ids]
        degree = np.asarray(adj.sum(1)).ravel()
        dist = offset[ids]
        smooth = dist
        for _ in range(6):
            smooth = .35*smooth+.65*(adj @ smooth)/np.maximum(degree, 1)
        weight = np.clip((facing[ids]-.90)/.08, 0, 1)
        weight *= np.clip((.035-abs(dist))/.012, 0, 1)*np.clip((near[inside]-.02)/.06, 0, 1)
        weight[fixed[ids] | (degree < 8)] = 0
        take = weight > score[ids]
        change = np.clip((smooth-dist)*weight, -.008, .008)
        delta[ids[take]] = change[take, None]*n
        score[ids[take]] = weight[take]
    # A very short edge can still cause a fold. Lock all vertices around such faces.
    def vectors(p):
        a, b, c = p[faces].transpose(1, 0, 2)
        return np.cross(b-a, c-a)
    prev = vectors(points)
    for _ in range(4):
        now = vectors(points+delta)
        bad = np.sum(prev*now, 1) < .65*np.sum(prev*prev, 1)
        if not bad.any():
            break
        delta[faces[bad]] = 0
    else:
        return points
    return points+delta


def guard_edges(points, updated, faces, normals, views, grids=(96, 192)):
    """Freeze walls at grazing angles and depth edges where smoothing changes visibility."""
    changed = np.any(points != updated.astype('f'), axis=1)
    if not changed.any():
        return points
    touched = faces[changed[faces].any(1)]
    original = caster(points, faces)
    proposed = caster(updated, faces)
    before = caster(points, touched)
    after = caster(updated, touched)
    lock = np.zeros(len(points), bool)
    for side in grids:
        y, x = (np.mgrid[:side, :side].astype('f')+.5)/side
        for start in range(0, len(views), 16):
            rays = np.array([camera_rays(*view, x, y) for view in views[start:start+16]], 'f')
            mask = np.isfinite(cast(before, rays)) | np.isfinite(cast(after, rays))
            if not mask.any():
                continue
            subset = o3d.core.Tensor(rays[mask])
            a, b = [s.cast_rays(subset, nthreads=3) for s in (original, proposed)]
            u, v = a['t_hit'].numpy(), b['t_hit'].numpy()
            bad = (u > v+.022) | (v > u+.022) | (((u>.1) & (u<5.5)) != ((v>.1) & (v<5.5)))
            for result, depth in ((a, u), (b, v)):
                ids = result['primitive_ids'].numpy()[bad & np.isfinite(depth)]
                lock[faces[ids]] = True
    lock[faces[lock[faces].any(1)]] = True
    ids = np.flatnonzero(changed & ~lock)
    if len(ids):
        lock[ids] = projected_risks(original, points[ids], views, normals[ids])
    return np.where(lock[:, None], points, updated).astype('f')
