"""Recheck a saved scene against the same original captures and save a separate ZIP."""
import tempfile
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np
import open3d as o3d

from build_scene import pack_mesh
from reconstruct import resolve_depths
from refine_surface import caster, cast, guard_edges, recover, straighten
from refusion import MAX_FRAMES
from retexture import originals, progress, read_package, save_copy
from scan_input import read_scan, prepare
from scan_surfaces import surface_anchors
from survey import PIXELS, RAYS, camera_rays, cameras, decode_glb, inspect_glb, local_gap
from texture import MAX_FACES, reproject
from room_backing import backing, overview


def observations(root, survey, views):
    """Solve each run in its native coordinates, then align its bounded plane observations."""
    depths, planes = [], []
    for i, source in enumerate(survey['sources']):
        frames, anchors = read_scan(root / f'scan{i}')
        images, sensors = prepare(frames)
        transform = views[len(depths)][0] @ np.linalg.inv(frames[0]['cameraToWorld'])
        def report(percent, message):
            part = (len(depths)+source['count']*(percent-29)/31)/len(views)
            progress(int(46+32*part), f'No. {i+1} Group · {message}')
        solved, _ = resolve_depths(frames, images, sensors, surface_anchors(anchors), report=report)
        for d in solved:
            if d is None or np.mean(d > .18) < .07:
                depths.append(None)
            else:
                depths.append(np.rint(np.where((d > .15) & (d < 5.5), d, 0)*1000).astype('u2'))
        for a in anchors:
            if a.get('boundary'):
                a['boundary'] = np.array(a['boundary']) @ transform[:3, :3].T + transform[:3, 3]
        planes.extend(surface_anchors(anchors))
        del solved, images, sensors
    return depths, planes


def bend(mesh, edges):
    normals = np.asarray(mesh.compute_vertex_normals().vertex_normals)
    a, b = edges
    angles = np.degrees(np.arccos(np.clip((normals[a]*normals[b]).sum(1), -1, 1)))
    return round(float(np.median(angles)), 3) if len(angles) else 0


def wall_metrics(before, after, faces):
    changed = np.linalg.norm(after-before, axis=1) >= .0004
    a, b = faces.ravel(), np.roll(faces, 1, axis=1).ravel()
    # One sample per undirected interior edge on the identical before/after subset.
    active = changed[a] & changed[b] & (a < b)
    edges = a[active], b[active]
    values = [bend(mesh_of(p, faces), edges) for p in (before, after)]
    return dict(wallVertices=int(changed.sum()), wallEdges=len(edges[0]),
                bendBefore=values[0], bendAfter=values[1])


def mesh_of(points, faces):
    return o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(points), o3d.utility.Vector3iVector(faces))


def cue(image, depth, missing):
    """Describe the recorded evidence, without claiming to classify the missing object."""
    area = local_gap(missing)
    if area is None:
        area = missing
    pixels = cv2.resize(image, (RAYS, RAYS), interpolation=cv2.INTER_AREA)[area]
    if len(pixels) and np.mean(pixels.min(1) >= 245) > .10:
        return 'glare'
    if depth is not None:
        d = cv2.resize(depth, (RAYS, RAYS), interpolation=cv2.INTER_NEAREST_EXACT)[area]
        d = d[d > 0]
        if len(d) >= 32:
            lo, median, hi = np.percentile(d, [15, 50, 85])
            if median < 450:
                return 'near'
            if hi-lo > 500 and hi > 1.6*lo:
                return 'layers'
    return 'overlap'


def update_report(old, result, prior, hits):
    """Keep the historical baseline from the last rescan and remeasure its two groups."""
    def score(series):
        return dict(viewCoverage=round(float(np.mean(series)/PIXELS), 4),
                    weakViews=int(np.count_nonzero(np.asarray(series) < .8*PIXELS)))
    scores = result.pop('gapScores', {})
    if 'comparison' in old:
        comparison = old['comparison']
        n = comparison['count']
        result['comparison'] = dict(comparison, after=score(hits[:n]), extra=score(hits[n:]),
            targets=[dict(r, after=round(hits[r['frame']-1]/PIXELS, 4), **scores.get(r['frame'], {}))
                     for r in comparison['targets']])
    missing = lambda counts: len(counts)*PIXELS - sum(counts)
    if missing(hits) > missing(prior) or result['weakViews'] > old['weakViews']:
        raise ValueError('Recovering detected a decline in coverage and the scene was retained. Change your seats.')
    stage = next(result[key] for key in ('edge', 'repair', 'refinement') if key in result)
    stage.update(missingBefore=missing(prior), missingAfter=missing(hits))


def process(contents, data, survey, views, depths, planes, image, path):
    info = data['capture']
    old = info['surface']
    points, faces, colors = decode_glb(contents['room.glb'])
    support = np.frombuffer(contents['support.bin'], 'u1')
    if len(support) != len(points) or support.max() > 2:
        raise ValueError('The grid of the scene does not match the coverage.')
    progress(79, 'Check the wall boundaries, lock the thin edges and grab the view')
    mesh = mesh_of(points, faces)
    updated = straighten(mesh, planes, support)
    updated = guard_edges(points, updated, faces, np.asarray(mesh.vertex_normals), views)
    stats = wall_metrics(points, updated, faces)
    if stats['bendAfter'] > stats['bendBefore']:
        updated = points
        stats = wall_metrics(points, updated, faces)
    progress(85, 'Check the differences, depths and colours of the gaps everywhere')
    patches = recover(updated, faces, views, depths, image, data['size'])
    srgb = colors/255.
    srgb = np.where(srgb <= .0031308, srgb*12.92, 1.055*srgb**(1/2.4)-.055)
    added = 0
    if patches is not None:
        vertices, triangles, rgb = patches
        added = len(triangles)
        updated = np.vstack((updated, vertices)).astype('f')
        faces = np.vstack((faces, triangles+len(points)))
        srgb = np.vstack((srgb, rgb))
    stats['addedTriangles'] = added
    if not added and not stats['wallVertices'] and not (old.get('review') or old.get('localReview')):
        raise ValueError('No further gaps or walls were found and the scene was kept.')
    progress(91, 'Retain textures, check triangles and sizes')
    pack_mesh(updated, faces, srgb, path, preserve_order=True)
    contents['room.glb'] = path.read_bytes()
    prior = survey['hits']
    if 'uv.bin' in contents:
        if len(faces) > MAX_FACES or len(contents['uv.bin']) != (len(faces)-added)*12:
            raise ValueError('Triangular does not match the texture of the photograph or exceeds capacity limits.')
        contents['uv.bin'] += bytes(12*added)
    progress(94, 'Recheck the overlay and the remaining gaps with the in situ')
    report, files = inspect_glb(contents['room.glb'], survey)
    report.update(refinement=stats, planes=old['planes'], previewTriangles=old['previewTriangles'])
    update_report(old, report, prior, survey['hits'])
    if 'texture' in old:
        report['texture'] = dict(old['texture'], triangles=len(faces))
    if info.get('extension', {}).get('joint'):
        info['extension']['triangles'] = len(faces)
    model = caster(updated, faces)
    y, x = (np.mgrid[:RAYS, :RAYS].astype('f')+.5)/RAYS
    for item in report.get('localReview', report['review']):
        i = item['frame']-1
        d = cast(model, camera_rays(*views[i], x, y))
        item['cue'] = cue(image(i), depths[i], ~((d > .1) & (d < 5.5)))
        item['beforeHits'] = prior[i]
    info['surface'] = report
    # Changed vertex positions invalidate the source colour projections.
    contents.pop('balance.bin', None)
    contents.pop('rim.bin', None)
    contents.update(files)
    return stats


def finish_surfaces(contents, data, views, depths, planes, image, shots, root):
    """Reproject after the final quantization. Never feed the backing into a survey."""
    report = data['capture']['surface']
    points, faces, colors = decode_glb(contents['room.glb'])
    progress(96, 'Select clear originals from all scans, check cover and re-paint')
    files, meta = reproject(points, faces, colors, views, depths, image, shots)
    old = report.get('texture')
    if files and (not old or (meta['photographed'] >= old['photographed'] and meta['edge'] >= old['edge'])):
        contents.update(files)
        report['texture'] = meta
    progress(98, 'Checked room boundaries on walltops, ground and patch areas')
    mesh = mesh_of(points, faces)
    linear = colors/255.
    srgb = np.where(linear <= .0031308, linear*12.92, 1.055*linear**(1/2.4)-.055)
    mesh.vertex_colors = o3d.utility.Vector3dVector(srgb)
    support = np.frombuffer(contents['support.bin'], 'u1')
    result = backing(mesh, support, planes, views, depths, image, data['size'])
    if result is not None:
        path = root/'preview.glb'
        pack_mesh(*result, path)
        contents['preview.glb'] = path.read_bytes()
        report.update(previewTriangles=len(result[1]), planes=len(planes))
        direction = overview(mesh, support, np.max(result[0][:, 1]))
        if direction:
            report['overview'] = direction


def refine(base, paths, output, name=None, *, edge=False):
    if output.exists() or output in [base, *paths]:
        raise ValueError('Please specify a new scene ZIP File.')
    cv2.setNumThreads(2)
    progress(43, 'Verify scan with all camera tracks')
    contents, data, survey = read_package(base, refine=True, edge=edge)
    views = list(cameras(survey['cameras']))
    if len(views) > MAX_FRAMES or 'hits' not in survey or 'support.bin' not in contents:
        raise ValueError('The overhaul needs to contain the most overlayed maps 1080 The original scene of the frame.')
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        shots = originals(paths, root, survey)
        @lru_cache(24)
        def image(i):
            h, w = views[i][2]
            return cv2.resize(shots[i].read(), (int(w), int(h)), interpolation=cv2.INTER_AREA)
        depths, planes = observations(root, survey, views)
        if edge:
            from repair_scene import stitch

            stats = stitch(contents, data, survey, views, depths, image, root, shots)
        else:
            stats = process(contents, data, survey, views, depths, planes, image, root/'room.glb')
            finish_surfaces(contents, data, views, depths, planes, image, shots, root)
    title = 'Edge refinement' if edge else 'Local refinement'
    data['name'] = ((name or '').strip() or data['name'][:38]+' · '+title)[:48]
    save_copy(output, data, contents)
    progress(100, 'The perfect scene has been saved')
    return stats
