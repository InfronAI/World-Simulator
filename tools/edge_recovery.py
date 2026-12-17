"""Extend measured open boundaries using matched depth and photo observations."""
import numpy as np
from scipy.spatial import Delaunay, QhullError, cKDTree

from refine_scene import mesh_of
from refine_surface import cast, caster, corroborate, projected_risks, sightline_mask
from scan_surfaces import lens_artifacts
from seam_fusion import grids, native_grids
from survey import RAYS, camera_rays


def open_edges(faces, count):
    """Return the available *opposite* half-edges, ignoring ambiguous boundary vertices."""
    a = faces.ravel().astype('int64')
    b = np.roll(faces, 1, axis=1).ravel().astype('int64')
    key = np.minimum(a, b)*count+np.maximum(a, b)
    _, first, uses = np.unique(key, return_index=True, return_counts=True)
    ids = first[uses == 1]
    a, b = a[ids], b[ids]
    simple = (np.bincount(a, minlength=count) == 1) & (np.bincount(b, minlength=count) == 1)
    return np.column_stack((a, b))[simple[a] & simple[b]]


def gap_samples(scene, boundary, size, view, depth):
    """Use missing rays in the original mesh only. Protect uncertain near-floor levels."""
    h, w = depth.shape
    stride = max(1, round(max(h, w)/280))
    y, x = np.mgrid[stride//2:h:stride, stride//2:w:stride]
    z = depth[y, x]*.001
    keep = (z > .22) & (z < 4.5)
    y, x, z = y[keep], x[keep], z[keep]
    if not len(z):
        return
    rays = camera_rays(*view, (x+.5)/w, (y+.5)/h)
    gap = np.isinf(cast(scene, rays))
    if not gap.any():
        return
    xyz = rays[gap, :3]+rays[gap, 3:]*z[gap, None]
    width, height, length = size
    ok = ((abs(xyz[:, 0]) < width/2) & (abs(xyz[:, 2]) < length/2)
          & (xyz[:, 1] > .20) & (xyz[:, 1] < height)
          & (boundary.query(xyz, distance_upper_bound=.09)[0] < .09))
    if ok.any():
        return xyz[ok], np.column_stack((x[gap][ok], y[gap][ok]))


def triangulate(scene, vertices, anchors, boundary, keys, view, depth, points, pixels):
    """Triangulate in one exposure. Old-to-old edges must close a single free half-edge."""
    _, neighbours = boundary.query(points, k=8, distance_upper_bound=.05)
    j = np.unique(neighbours)
    j = anchors[j[j < len(anchors)]]
    if len(j) < 2:
        return
    pose, k, (h, w) = view
    eye = pose[:3, 3]
    delta = vertices[j]-eye
    local = delta @ pose[:3, :3]
    z = local[:, 2]
    uv = local[:, :2]*k[:2]/np.maximum(.05, z[:, None])+k[2:]
    rays = np.column_stack((np.broadcast_to(eye, delta.shape), delta))
    visible = ((z > .15) & (vertices[j, 1] > .20) & (uv >= 0).all(1) & (uv < [w-1, h-1]).all(1)
               & (cast(scene, rays) > 1-.006/np.maximum(.05, z)))
    j, uv = j[visible], uv[visible]
    if len(j) < 2:
        return
    coords = np.vstack((uv, pixels))
    orig = np.r_[j, np.full(len(points), -1)]
    xyz = np.vstack((vertices[j], points))
    try:
        tri = Delaunay(coords).simplices[:, [0, 2, 1]]
    except QhullError:
        return
    p = xyz[tri]
    lengths = np.linalg.norm(p-np.roll(p, 1, axis=1), axis=2)
    a, b, c = p.transpose(1, 0, 2)
    normal = np.cross(b-a, c-a)
    norm = np.linalg.norm(normal, axis=1)
    mid = p.mean(1)-eye
    valid = ((lengths.max(1) < .048) & (lengths.min(1) > .001) & (norm > .000003)
             & ((mid*normal).sum(1) < -.25*np.linalg.norm(mid, axis=1)*norm))
    old = orig[tri]
    other = np.roll(old, -1, axis=1)
    valid &= (old < 0).any(1) & ((old < 0) | (other < 0) | np.isin(old*len(vertices)+other, keys)).all(1)
    if not valid.any():
        return
    tri, mid = tri[valid], mid[valid]
    # A short edge alone cannot justify bridging two depth layers or an unobserved void.
    local = mid @ pose[:3, :3]
    x, y = np.rint(local[:, :2]*k[:2]/local[:, 2:]+k[2:]).astype(int).T
    rays = np.column_stack((np.broadcast_to(eye, mid.shape), mid))
    tri = tri[np.isinf(cast(scene, rays)) & (abs(depth[y, x]*.001-local[:, 2]) < .03)]
    if len(tri):
        ids, inverse = np.unique(tri, return_inverse=True)
        return xyz[ids], inverse.reshape(-1, 3), orig[ids], np.rint(coords[ids]).astype(int)


def select_strips(xyz, tri, orig, sources):
    """Keep edge-connected patches only. Never stitch competing exposures to the same rim."""
    groups, _, areas = mesh_of(xyz, tri).cluster_connected_triangles()
    groups = np.asarray(groups)
    roots = (orig[tri] >= 0).sum(1) == 2
    joined = np.bincount(groups, weights=roots, minlength=len(areas))
    parts = np.split(np.argsort(groups, kind='stable'), np.cumsum(np.bincount(groups))[:-1])
    # Use a single index for nearby observations. Resolve ties in frame order.
    mid = xyz[tri].mean(1)
    index = cKDTree(mid)
    accepted = np.zeros(len(tri), bool)
    occupied = set()
    for g in np.argsort(-np.asarray(areas), kind='stable'):
        if not joined[g] or areas[g] < .00002:
            continue
        ids = parts[g]
        current = tri[ids]
        border = set(orig[current][orig[current] >= 0])
        if not occupied.isdisjoint(border):
            continue
        frame = sources[current[0, 0]]
        if any(accepted[j] and sources[tri[j, 0]] != frame
               for row in index.query_ball_point(mid[ids], .012) for j in row):
            continue
        accepted[ids] = True
        occupied.update(border)
    return tri[accepted]


def intersections(xyz, faces, added):
    """Check actual triangle intersections in bounded neighbourhoods of the appended faces."""
    all_faces = np.vstack((added, faces))
    centers = xyz[all_faces].mean(1, dtype='d')
    radii = np.zeros(len(centers))
    for corner in all_faces.T:
        np.maximum(radii, np.linalg.norm(xyz[corner]-centers, axis=1), out=radii)
    small = np.flatnonzero(radii <= .06)
    large = np.flatnonzero(radii > .06)
    index = cKDTree(centers[small])
    conflict = np.zeros(len(added), bool)
    for start in range(0, len(added), 64):
        group = np.arange(start, min(start+64, len(added)))
        near = index.query_ball_point(centers[group], radii[group]+.060001)
        ids = small[np.unique(np.concatenate(near)).astype(int)]
        if len(large):
            lo, hi = centers[group]-radii[group, None], centers[group]+radii[group, None]
            mask = ((centers[large]+radii[large, None] >= lo.min(0)) &
                    (centers[large]-radii[large, None] <= hi.max(0))).all(1)
            ids = np.r_[ids, large[mask]]
        if len(ids) > 4096:
            conflict[group] = True
            continue
        vertices, local = np.unique(all_faces[ids], return_inverse=True)
        mesh = mesh_of(xyz[vertices], local.reshape(-1, 3))
        hit = ids[np.asarray(mesh.get_self_intersecting_triangles()).ravel()]
        conflict[hit[hit < len(added)]] = True
    return conflict


def clean_topology(xyz, faces, added, original):
    """Dropping faces can split a fan. Reject complete affected strips instead of leaving islands."""
    conflict = intersections(xyz, faces, added)
    added = added[~conflict]
    if not len(added):
        return added
    # A projected patch can touch an unrelated rim at just one corner.
    # Remove those fans, then require every remaining component to still
    # share an entire edge. A final check drops any newly split fan.
    for attempt in range(2):
        mesh = mesh_of(xyz, np.vstack((faces, added)))
        invalid = np.asarray(mesh.get_non_manifold_vertices())
        bad = np.isin(added, invalid).any(1)
        if not attempt:
            added = added[~bad]
            if not len(added):
                return added
    group, _, areas = mesh_of(xyz, added).cluster_connected_triangles()
    group = np.asarray(group)
    roots = (added < original).sum(1) == 2
    attached = np.bincount(group, weights=roots) > 0
    valid = (np.asarray(areas) >= .00002) & attached
    valid[group[bad]] = False
    return added[valid[group]]


def recover_edges(main, views, depths, image, size, progress):
    vertices, faces, _ = main
    edges = open_edges(faces, len(vertices))
    if not len(edges):
        return
    scene = caster(vertices, faces)
    keys = edges[:, 0]*len(vertices)+edges[:, 1]
    anchors = np.unique(edges)
    boundary = cKDTree(vertices[anchors])
    parts, count = [], 0
    for i, (view, depth) in enumerate(zip(views, depths, strict=True)):
        if depth is None:
            continue
        patch = gap_samples(scene, boundary, size, view, depth)
        if patch is None:
            continue
        xyz, pixels = patch
        count += len(xyz)
        parts.append((xyz, pixels, np.full(len(xyz), i), image(i)[pixels[:, 1], pixels[:, 0]]))
    if not parts:
        return
    xyz, pixels, sources, colors = map(np.concatenate, zip(*parts))
    progress(80, 'Check the view, colour and depth of the spaces')
    # A large multi-run scan can have more than 160k candidate pixels.
    # All views still vote on each batch, including later contradiction views.
    mask = np.zeros(count, bool)
    for start in range(0, count, 120000):
        group = slice(start, start+120000)
        local = xyz[group]
        mask[group] = corroborate(local, np.arange(len(local))[:, None], sources[group], views,
                                  depths, colors[group], image) & ~lens_artifacts(local, views)
    parts, count = [], 0
    for i in np.unique(sources[mask]):
        use = mask & (sources == i)
        patch = triangulate(scene, vertices, anchors, boundary, keys, views[i], depths[i], xyz[use], pixels[use])
        if patch is None:
            continue
        points, tri, orig, uv = patch
        parts.append((points, tri+count, orig, np.full(len(points), i), image(i)[uv[:, 1], uv[:, 0]]))
        count += len(points)
    if not parts:
        return
    xyz, tri, orig, sources, colors = map(np.concatenate, zip(*parts))
    progress(82, 'Check the three corners of each triangle for the same set of aircraft support')
    tri = tri[corroborate(xyz, tri, sources, views, depths, colors, image)]
    unsafe = projected_risks(scene, xyz, views) | lens_artifacts(xyz, views)
    tri = tri[~unsafe[tri].any(1)]
    if not len(tri):
        return
    p = xyz[tri]
    probes = np.concatenate(((p+np.roll(p, 1, axis=1))*.5, p.mean(1, keepdims=True)), axis=1)
    tri = tri[~projected_risks(scene, probes.reshape(-1, 3), views).reshape(-1, 4).any(1)]
    progress(84, 'Check the screen on the floor and keep the original surface')
    tri = tri[sightline_mask(scene, xyz, tri, grids(views, (RAYS, 137, 2*RAYS)))]
    progress(86, 'Review the fine gap by original aerial resolution')
    tri = tri[sightline_mask(scene, xyz, tri, native_grids(views))]
    if not len(tri):
        return
    tri = select_strips(xyz, tri, orig, sources)
    if len(tri):
        # Share actual original indices. Do not duplicate, move or recolour the rim.
        ids = np.unique(tri)
        new = ids[orig[ids] < 0]
        orig[new] = len(vertices)+np.arange(len(new))
        # Check exactly the float32 coordinates written to the GLB.
        combined = np.vstack((vertices, xyz[new])).astype('f')
        added = clean_topology(combined, faces, orig[tri], len(vertices))
        if not len(added):
            return
        used = np.unique(added[added >= len(vertices)])
        new = new[used-len(vertices)]
        fresh = added >= len(vertices)
        added[fresh] = len(vertices)+np.searchsorted(used, added[fresh])
        srgb = colors[new, ::-1]/255.
        linear = np.where(srgb <= .04045, srgb/12.92, ((srgb+.055)/1.055)**2.4)
        return xyz[new].astype('f'), added, np.rint(255*linear).astype('u1')
