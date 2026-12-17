"""Join registered iPhone meshes when original depth maps are no longer available."""

import numpy as np
import open3d as o3d

from refine_surface import cast, caster, clear_sightlines, projected_risks, sightline_mask
from scan_surfaces import lens_artifacts
from survey import RAYS, camera_rays


def grids(views, sides=(RAYS, 2*RAYS)):
    for side in sides:
        y, x = (np.mgrid[:side, :side].astype('f')+.5)/side
        for start in range(0, len(views), 12):
            yield np.asarray([camera_rays(*v, x, y) for v in views[start:start+12]], 'f')


def native_grids(views):
    """Recheck at each frame's reconstruction resolution, including mixed orientations."""
    previous = None
    for pose, k, shape in views:
        if shape != previous:
            h, w = map(int, shape)
            if w*h > 1024**2:
                raise ValueError('The resolution exceeds the surface review process.')
            v, u = np.mgrid[:h, :w].astype('f')+.5
            x, y = u/w, v/h
            previous = shape
        yield camera_rays(pose, k, shape, x, y).astype('f')


def lens_keep(points, faces, views):
    """Retain neighbours of near-camera faces unless they too intersect the lens cone."""
    near = lens_artifacts(points, views)
    if near.mean() > .025:
        raise ValueError('Too many conflicts with the original surface. Check for moved furniture or alignment errors.')
    candidates = np.flatnonzero(near[faces].any(1))
    keep = np.ones(len(faces), bool)
    if len(candidates):
        scene = caster(points, faces[candidates])
        for rays in grids(views):
            close = rays[cast(scene, rays) <= .1]
            if len(close):
                hits = scene.list_intersections(o3d.core.Tensor(close), nthreads=3)
                keep[candidates[hits['primitive_ids'].numpy()[hits['t_hit'].numpy() <= .1]]] = False
    return keep


def anchored(points, faces, distances, seeds=None):
    """Require two faces at the seam in each edge-connected component."""
    if not len(faces):
        return faces
    ids, inverse = np.unique(faces, return_inverse=True)
    mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(points[ids]),
                                     o3d.utility.Vector3iVector(inverse.reshape(-1, 3)))
    groups, _, areas = mesh.cluster_connected_triangles()
    groups = np.asarray(groups)
    rim = np.bincount(groups, weights=(distances[faces].min(1) < .065))
    valid = (np.asarray(areas) > .0025) & (rim >= 2)
    if seeds is not None:
        valid &= np.bincount(groups, weights=seeds) > 0
    return faces[valid[groups]]


def measured_patches(primary, extra, before, after, support, distances, bounds):
    """Find first hits in missing regions, then check every layer against the base views."""
    xyz, faces, colors = extra
    original = caster(*primary)
    incoming = caster(xyz, faces)
    seeds = np.zeros(len(faces), bool)
    conflict = np.zeros(len(faces), bool)
    for views in (before, after):
        for rays in grids(views, (RAYS,)):
            d = cast(original, rays)
            out = incoming.cast_rays(o3d.core.Tensor(rays), nthreads=3)
            z, ids = out['t_hit'].numpy(), out['primitive_ids'].numpy()
            measured = (z > .1) & (z < 5.5)
            seeds[ids[measured & (d >= 5.5)]] = True
            if views is before:
                conflict[ids[measured & (d < 5.5) & (z < d-.045)]] = True
    # Only allow a single viewpoint in the narrow seam. Beyond it require
    # transverse support from two cameras in the independent incoming scan.
    supported = (support == 2) | ((support == 1) & (distances < .15))
    allowed = (bounds & supported & (distances < .65))[faces].all(1) & ~conflict
    active = np.zeros(len(xyz), bool)
    active[faces[seeds & allowed]] = True
    eligible = faces[allowed]
    for _ in range(3):
        active[eligible[active[eligible].any(1)]] = True
    tri = eligible[active[eligible].all(1)]
    tri = clear_sightlines(original, xyz, tri, before, grids=(RAYS, 137, 2*RAYS))
    if len(tri):
        ids, inverse = np.unique(tri, return_inverse=True)
        bad = projected_risks(original, xyz[ids], before)
        tri = tri[~bad[inverse.reshape(-1, 3)].any(1)]
        tri = tri[~projected_risks(original, xyz[tri].mean(1), before)]
    # Thin triangles can fall between the coarse coverage rays. Check all
    # layers at the actual resolution before deciding which islands attach.
    tri = tri[sightline_mask(original, xyz, tri, native_grids(before))]
    tri = anchored(xyz, tri, distances)
    if not len(tri):
        raise ValueError('No verifiable gaps are covered by the retrenchment. Please retrace the gap and the edges around it.')
    ids, inverse = np.unique(tri, return_inverse=True)
    return xyz[ids], inverse.reshape(-1, 3), colors[ids]


def remaining_preview(preview, model, patches, before, after, *, gaps_only=False):
    """Remove all layers of inferred backing that could cover new measured surfaces."""
    xyz, faces, colors = preview
    keep = ~lens_artifacts(xyz, after)[faces].any(1)
    backing = caster(xyz, faces)
    original = caster(*model)
    for views, measured in ((before, caster(*patches[:2])), (after, original)):
        for rays in grids(views):
            d = cast(backing, rays)
            if not np.isfinite(d).any():
                continue
            z = cast(measured, rays)
            affected = (z > .1) & (z < 5.5) & (d < z+.01)
            if gaps_only and affected.any():
                # A patch projected behind a nearer, existing object cannot
                # justify removing that object's display-only backing.
                affected[affected] = cast(original, rays[affected]) >= 5.5
            if not affected.any():
                continue
            result = backing.list_intersections(o3d.core.Tensor(rays[affected]), nthreads=3)
            conflict = result['t_hit'].numpy() < z[affected][result['ray_ids'].numpy()]+.01
            keep[result['primitive_ids'].numpy()[conflict]] = False
    if keep.any():
        ids, inverse = np.unique(faces[keep], return_inverse=True)
        return xyz[ids], inverse.reshape(-1, 3), colors[ids]
