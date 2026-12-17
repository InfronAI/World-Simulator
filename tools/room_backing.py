"""Display-only room backing for rechecked, multi-view indoor scans.

Fit the floor plan to supported observations (including recesses), never to
the rectangular volume containing the scan. The renderer treats these
surfaces separately; no part enters the measured mesh, support or survey.
"""
import cv2
import numpy as np
from scipy.spatial import cKDTree

from preview_surfaces import merge, uniform_grid
from refine_surface import caster, cast


def footprint(points, planes, step=.05):
    """Align a raster to dominant wall directions, retaining the largest connected room."""
    walls = [p for p in planes if p.kind in ('wall', 'vertical') and p.area >= .3]
    if len(walls) < 2 or not any(p.kind == 'floor' and p.area > .45 and abs(p.middle[1]) < .14 for p in planes):
        return
    votes = [np.exp(4j*np.arctan2(p.normal[2], p.normal[0]))*p.area for p in walls]
    if abs(sum(votes)) < .55*sum(map(abs, votes)):
        return
    angle = np.angle(sum(votes))/4
    axes = np.array([[np.cos(angle), 0, np.sin(angle)], [-np.sin(angle), 0, np.cos(angle)]])
    coords = points @ axes.T
    # A thin floating strip should not extend the floor past the room.
    if len(coords) < 1200 or np.ptp(coords, axis=0).max() > 14:
        return
    margin = 10
    low = coords.min(0) - step*margin
    cells = np.floor((coords-low)/step).astype('i')
    grid = np.zeros(cells.max(0)[::-1]+margin, 'i')
    np.add.at(grid, (cells[:, 1], cells[:, 0]), 1)
    mask = cv2.morphologyEx((grid >= 2).astype('u1'), cv2.MORPH_CLOSE, np.ones((11, 11), 'u1'))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((9, 9), 'u1'))
    loops, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not loops:
        return
    contour = max(loops, key=cv2.contourArea)
    if cv2.contourArea(contour)*step**2 < 2:
        return
    poly = cv2.approxPolyDP(contour, .22/step, True)[:, 0].astype(float)
    if not 4 <= len(poly) <= 36:
        return
    # Snap only near-axis segments. Diagonal walls keep their own slope.
    for i, p in enumerate(poly):
        q = poly[i-1]
        delta = np.abs(q-p)
        j = delta.argmin()
        if delta[j] <= .28*delta.max():
            p[j] = q[j] = (p[j]+q[j])/2
    outline = (poly+.5)*step+low
    if cv2.contourArea(outline.astype('f'), oriented=True) > 0:
        outline = outline[::-1]
    return outline, axes


def ceiling(points, normals, height):
    levels = points[(points[:, 1] > max(1.95, .75*height)) & (normals[:, 1] < -.76)]
    if len(levels) < 100:
        return
    y = levels[:, 1]
    peak = np.rint(y/.06).astype(int)
    top = np.bincount(peak).argmax()*.06
    flat = levels[np.abs(y-top) < .09]
    if len(flat) < 100 or np.prod(np.ptp(flat[:, (0, 2)], axis=0)) < 1.6:
        return
    return min(height-.02, float(np.median(flat[:, 1]))+.045)

def visible_samples(xyz, normals, scene, views, depths, image):
    """Count free-space contradictions and collect photo colour only on clear sightlines."""
    n = len(xyz)
    support = np.zeros(n, 'i')
    through = np.zeros(n, 'i')
    sums = np.zeros((n, 3), 'f')
    squared = np.zeros(n, 'f')
    count = np.zeros(n, 'i')
    for i, (pose, k, (h, w)) in enumerate(views):
        eye = pose[:3, 3]
        delta = xyz-eye
        x, y, z = (delta @ pose[:3, :3]).T
        u, v = x*k[0]+k[2]*z, y*k[1]+k[3]*z
        ids = np.flatnonzero((z > .15) & (z < 5.3) & (u > 2*z) & (u < (w-3)*z)
                             & (v > 2*z) & (v < (h-3)*z))
        if not len(ids):
            continue
        px = np.rint(u[ids]/z[ids]).astype(int)
        py = np.rint(v[ids]/z[ids]).astype(int)
        depth = depths[i]
        distance = depth[py, px]*.001 if depth is not None else np.zeros(len(ids))
        agree = abs(distance-z[ids]) < .15
        through[ids] += distance-z[ids] > .20+.018*z[ids]
        support[ids] += agree
        # Do not borrow colours from foreground furniture, or from the back
        # of a partition. Holes in the depth image require a clear model ray.
        incidence = -(delta[ids]*normals[ids]).sum(1)
        valid = (agree | (distance == 0)) & (incidence > .34*z[ids])
        active = ids[valid]
        if not len(active):
            continue
        rays = np.column_stack((np.broadcast_to(eye, (len(active), 3)), delta[active]))
        first = cast(scene, rays)
        clear = ((first-1)*z[active] > -.14) & ((first-1)*z[active] < .16)
        clear |= np.isinf(first)
        active = active[clear]
        if not len(active):
            continue
        rgb = image(i)[py[valid][clear], px[valid][clear], ::-1].astype('f')/255
        sums[active] += rgb
        squared[active] += (rgb*rgb).sum(1)
        count[active] += 1
    color = sums/np.maximum(1, count[:, None])
    spread = squared/np.maximum(1, count) - (color*color).sum(1)
    good = (count >= 2) & (spread < .033)
    near = cKDTree([p[:3, 3] for p, _, _ in views]).query(xyz)[0] < .22
    return near | ((through >= 2) & (through*2 > support)), color, good


def panels(poly, axes, top, step=.042):
    floor = -.045
    up = np.array([0, 1, 0])
    low, high = poly.min(0), poly.max(0)
    box = [np.linspace(a, b, int(np.ceil((b-a)/step))+1) for a, b in zip(low, high)]
    uv = np.stack(np.meshgrid(*box), -1)
    outline = poly.astype('f')
    inside = np.array([cv2.pointPolygonTest(outline, tuple(p), True) >= -.55*step
                       for p in uv.reshape(-1, 2)]).reshape(uv.shape[:2])
    for y, normal in [(floor, up), (top, -up)]:
        yield uv @ axes + up*y, inside, normal
    for p, q in zip(poly, np.roll(poly, -1, axis=0)):
        direction = (q-p) @ axes
        length = np.linalg.norm(direction)
        if length < step:
            continue
        u = np.linspace(0, 1, int(np.ceil(length/step))+1)
        v = np.linspace(floor, top, int(np.ceil((top-floor)/step))+1)
        xyz = p @ axes + direction*u[:, None] + up*v[:, None, None]
        yield xyz, np.ones(xyz.shape[:2], bool), np.cross(up, direction/length)


def overview(mesh, support, top):
    """Choose an oblique view with visible measured interior surfaces, avoiding backs."""
    import open3d as o3d

    points = np.asarray(mesh.vertices)
    tri = np.asarray(mesh.triangles)
    faces = tri[(points[tri, 1].max(1) < top-.2) & (support[tri] > 0).any(1)]
    if not len(faces):
        return
    model = caster(points, faces)
    radius = np.linalg.norm(np.ptp(points, axis=0))
    v, u = np.mgrid[-.52:.52:112j, -.52:.52:112j]*radius
    best = 0
    result = None
    for theta in np.arange(24)*np.pi/12:
        eye = np.array([np.cos(theta), 1.38, np.sin(theta)])
        eye /= np.linalg.norm(eye)
        right = np.array([np.sin(theta), 0, -np.cos(theta)])
        up = np.cross(eye, right)
        origins = eye*radius + right*u[..., None] + up*v[..., None] + [0, top*.45, 0]
        rays = np.concatenate((origins, np.broadcast_to(-eye, origins.shape)), -1)
        hit = model.cast_rays(o3d.core.Tensor(rays.astype('f')), nthreads=2)
        mask = np.isfinite(hit['t_hit'].numpy())
        normals = hit['primitive_normals'].numpy()[mask]
        facing = normals @ eye > .05
        # A clear sightline to the floor and furniture tops is more helpful
        # than filling the viewport with the outside of a wall.
        score = np.where(facing, 1 + 1.6*(normals[:, 1] > .65), -.65).sum()
        if score > best:
            result = eye.round(5).tolist()
            best = score
    return result


def horizontal_patches(points, normals, colors, axes, views, depths):
    """Continue broad, nearly flat tops only across small enclosed gaps."""
    from preview_surfaces import PlaneGrid, close, interpolate, seat_edges, free

    step = .035
    above = (normals[:, 1] > .75) & (points[:, 1] > .34) & (points[:, 1] < 1.12)
    if above.sum() < 300:
        return
    uv = points @ axes.T
    low = uv.min(0)-.28
    shape = tuple(np.ceil((uv.max(0)+.28-low)/step).astype(int)[::-1])
    levels = np.rint(points[above, 1]/.05).astype(int)
    heights = np.bincount(levels)
    frames = [dict(cameraToWorld=p, intrinsics=np.array(k)) for p, k, _ in views]
    meters = [d.astype('f')*.001 if d is not None else None for d in depths]
    for _ in range(3):
        b = heights.argmax()
        if heights[b] < 250:
            break
        heights[max(0,b-3):b+4] = 0
        level = np.median(points[above & (abs(points[:, 1]-b*.05)<.052), 1])
        grid = PlaneGrid(low@axes + [0, level, 0], [0,1,0], *axes, shape, step)
        samples = grid.sources(points, colors, normals, .063)
        seen = samples[:, :, 4] > 0
        region = close(seen, 6)
        count, labels, stats, _ = cv2.connectedComponentsWithStats(region.astype('u1'))
        for label in range(1, count):
            if stats[label, cv2.CC_STAT_AREA]*step**2 < .27:
                continue
            mask = labels == label
            if (seen & mask).sum() < .24*mask.sum():
                continue
            distance, values = interpolate(samples*mask[..., None])
            xyz = grid.points.copy()
            xyz[:, :, 1] += values[:, :, 3] - .022
            mask &= distance*step < .205
            mask[mask] &= ~free(xyz[mask], frames, meters, .085, exhaustive=True)
            paint = values[:, :, :3]
            yield uniform_grid(xyz, mask, paint, grid.n)
            if level < .6 and mask.sum()*step**2 > .9:
                yield seat_edges(grid, mask, xyz, paint, frames, meters)


def backing(mesh, support, planes, views, depths, image, size):
    """A bounded, one-sided layer. Decline a fit when the room is poorly constrained."""
    if len(views) < 12 or not 2.1 <= size[1] <= 6:
        return
    active = support > 0
    points = np.asarray(mesh.vertices)[active]
    normals = np.asarray(mesh.compute_vertex_normals().vertex_normals)[active]
    outline = footprint(points, planes)
    top = ceiling(points, normals, size[1])
    if outline is None or top is None:
        return
    poly, axes = outline
    if any(cv2.pointPolygonTest(poly.astype('f'), tuple(axes @ pose[:3, 3]), True) < -.04
           for pose, _, _ in views):
        return
    pieces = list(panels(poly, axes, top))
    if sum(mask.size for _, mask, _ in pieces) > 180000:
        return
    positions = np.vstack([p.reshape(-1, 3) for p, _, _ in pieces]).astype('f')
    directions = np.vstack([np.broadcast_to(n, (mask.size, 3)) for _, mask, n in pieces])
    scene = caster(mesh.vertices, mesh.triangles)
    free, photos, good = visible_samples(positions, directions, scene, views, depths, image)
    # Blend small gaps from their neighbours. Fall back to subdued colour
    # farther away. Do not project isolated, inconsistent photo details.
    measured = np.asarray(mesh.vertex_colors)[active]
    tree = cKDTree(points)
    distance, neighbors = tree.query(positions, k=8)
    near = distance[:, 0]
    local = np.median(measured[neighbors], axis=1)
    results = []
    start = 0
    for i, (xyz, region, normal) in enumerate(pieces):
        section = slice(start, start+region.size)
        start += region.size
        limit = .95 if i == 0 else .85
        trusted = (near[section] < .14) & region.ravel()
        if trusted.sum() < 20 and good[section].sum() < 40:
            continue
        fallback = np.median(local[section][trusted], axis=0) if trusted.any() else np.median(photos[section][good[section]], axis=0)
        mix = np.clip(1-near[section]/.42, 0, 1)[:, None]
        base = mix*local[section] + (1-mix)*fallback
        base = cv2.GaussianBlur(base.reshape(xyz.shape), (0, 0), 1.25).reshape(-1, 3)
        use = good[section]
        base[use] = .84*photos[section][use] + .16*base[use]
        mask = region & (~free[section] & ((near[section] <= limit) | use)).reshape(region.shape)
        results.append(uniform_grid(xyz, mask, base, normal))
    results.extend(horizontal_patches(points, normals, measured, axes, views, depths))
    return merge(results)
