"""Recover observed surfaces from another reconstruction of exactly the same iPhone captures."""
import argparse
import signal
import sys
import tempfile
from pathlib import Path
from zipfile import BadZipFile

import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

from extend_scene import pack_linear
from refine_scene import update_report
from refine_surface import cast, caster, projected_risks, sightline_mask
from refusion import MAX_FRAMES
from retexture import progress, read_package, save_copy
from scan_surfaces import lens_artifacts
from seam_fusion import anchored, grids, native_grids, remaining_preview
from survey import RAYS, camera_rays, cameras, decode_glb, freeze_gaps, gap_mask, inspect_glb, support_pass
from texture import MAX_FACES


def find_seeds(original, alternate, views, prior, other):
    """Require real first hits and recompute lateral support on the delivered alternate mesh."""
    xyz, faces, _ = alternate
    source = caster(xyz, faces)
    seeds = np.zeros(len(faces), bool)
    strength = np.zeros(len(xyz), 'u1')
    eyes = np.zeros_like(xyz)
    i = 0
    for rays in grids(views):
        d = cast(original, rays)
        result = source.cast_rays(o3d.core.Tensor(rays), nthreads=3)
        z, ids = result['t_hit'].numpy(), result['primitive_ids'].numpy()
        hit = (z > .1) & (z < 5.5)
        seeds[ids[hit & (d >= 5.5)]] = True
        if i == len(views):
            # Denser samples reveal narrow rims. Keep the original support criterion.
            continue
        for j, visible in enumerate(hit):
            if prior[i] != ((d[j] > .1) & (d[j] < 5.5)).sum() or other[i] != visible.sum():
                raise ValueError('Space statistics do not match grids. Please recreate the map.')
            support_pass(xyz, faces, ids[j], visible, views[i][0][:3, 3], eyes, strength)
            i += 1
    return seeds, strength


def patches(main, alternate, views, prior, other, dimensions):
    """Limit each patch to a verified gap and at most one neighbouring ring."""
    original = caster(*main[:2])
    xyz, faces, colors = alternate
    seeds, strength = find_seeds(original, alternate, views, prior, other)
    if not seeds.any():
        return
    progress(28, 'Check the horizontal view of each angle and the margin of the gap')
    dist = cKDTree(main[0]).query(xyz, distance_upper_bound=.20)[0]
    w, h, l = dimensions
    # Do not manufacture a floor connection from an alternate solution.
    valid = ((strength == 2) & (dist < .20) & ~lens_artifacts(xyz, views)
             & (abs(xyz[:, 0]) < w/2) & (abs(xyz[:, 2]) < l/2)
             & (xyz[:, 1] > .12) & (xyz[:, 1] < h))
    allowed = valid[faces].all(1)
    rim = np.zeros(len(xyz), bool)
    rim[faces[allowed & seeds]] = True
    ids = np.flatnonzero(allowed & rim[faces].any(1))
    if not len(ids):
        return
    # Drop coincident backing that would shimmer behind the photographed surface.
    centers = xyz[faces[ids]].mean(1)
    distances = original.compute_distance(o3d.core.Tensor(centers.astype('f')), nthreads=3).numpy()
    ids = ids[distances > .0005]
    progress(38, 'Block the triangle from the original surface on a layer by layer')
    ids = ids[sightline_mask(original, xyz, faces[ids], grids(views, (RAYS, 137, 2*RAYS)))]
    if not len(ids):
        return
    vertices, index = np.unique(faces[ids], return_inverse=True)
    blocked = projected_risks(original, xyz[vertices], views)
    ids = ids[~blocked[index.reshape(-1, 3)].any(1)]
    if not len(ids):
        return
    triangles = xyz[faces[ids]]
    mid = (triangles + np.roll(triangles, 1, axis=1))*.5
    samples = np.concatenate([mid, triangles.mean(1, keepdims=True)], axis=1)
    blocked = projected_risks(original, samples.reshape(-1, 3), views).reshape(-1, 4)
    ids = ids[~blocked.any(1)]
    progress(54, 'Check the mask at the reconstruction resolution of each frame')
    ids = ids[sightline_mask(original, xyz, faces[ids], native_grids(views))]
    tri = anchored(xyz, faces[ids], dist, seeds[ids])
    if len(tri):
        vertices, index = np.unique(tri, return_inverse=True)
        return xyz[vertices], index.reshape(-1, 3), colors[vertices]


def require_matching(a, b):
    if (not a.get('hits') or not b.get('hits') or len(a['cameras']) > MAX_FRAMES
            or len({s['key'] for s in a['sources']}) != len(a['sources'])
            or not all(s['key'] for s in a['sources']) or a['sources'] != b['sources']
            or a['cameras'] != b['cameras']):
        raise ValueError('Please select two reconstructions that match the parameters of the scan, the full range and the camera.')


def measure_targets(survey, old, main, combined, views):
    """Keep the original reticles separate from earlier rescan and future phone targets."""
    # The viewer compares the most recent addition. A prior stage may have
    # resolved every reticle, in which case its masks must not leak through.
    survey.pop('repairGaps', None)
    survey.pop('repairHits', None)
    frozen = {}
    freeze_gaps(frozen, survey, old, main[:2])
    if not frozen:
        return []
    scene = caster(*combined[:2])
    y, x = (np.mgrid[:RAYS, :RAYS].astype('f')+.5)/RAYS
    survey['repairGaps'] = frozen['rescanGaps']
    survey['repairHits'] = {}
    targets = []
    for key, mask in survey['repairGaps'].items():
        i = int(key)-1
        gap = gap_mask(mask)
        d = cast(scene, camera_rays(*views[i], x, y))
        recovered = gap & (d > .1) & (d < 5.5)
        survey['repairHits'][key] = np.packbits(recovered).tobytes().hex()
        targets.append(dict(frame=i+1, gapRays=int(gap.sum()), recoveredRays=int(recovered.sum())))
    return targets


def repair(base, extra, output, name=None):
    if output.exists() or output in (base, extra):
        raise ValueError('Please specify a new scene ZIP File.')
    progress(5, 'Compare original scan batch to all camera parameters')
    contents, data, survey = read_package(base, repair=True)
    files, other, incoming = read_package(extra, repair=True)
    require_matching(survey, incoming)
    if ('layout' in data or 'layout' in other or contents['room.glb'] == files['room.glb']
            or data['capture']['origin'] != other['capture']['origin']
            or data['capture']['floor'] != other['capture']['floor']):
        raise ValueError('Two different grids under the same coordinate.')
    main, alternate = [decode_glb(f['room.glb']) for f in (contents, files)]
    for mesh, package in ((main, contents), (alternate, files)):
        support = package.get('support.bin', b'')
        if len(mesh[0]) != len(support) or max(support) > 2:
            raise ValueError('Lack of coverage map matching scene.')
    views = list(cameras(survey['cameras']))
    prior = survey['hits']
    progress(12, 'We’ll search through the frame for the gaps that we can see on the other edition')
    patch = patches(main, alternate, views, prior, incoming['hits'], data['size'])
    if patch is None:
        raise ValueError('There are no combustible surfaces for these two versions. Please change the other version or take a side shot at the tip. The scene has been saved.')
    append = (patch[0], patch[1]+len(main[0]), patch[2])
    stats, _ = append_faces(contents, data, survey, views, main, append, 'repair')
    data['name'] = ((name or '').strip() or data['name'][:38]+' · Combine views')[:48]
    save_copy(output, data, contents)
    progress(100, 'Complementary restoration copy saved')
    return stats


def append_faces(contents, data, survey, views, main, patch, stage):
    """Append with global vertex indices, preserving original corners and earlier metrics."""
    prior = survey['hits']
    added = len(patch[1])
    combined = tuple(np.vstack((before, extra)) for before, extra in zip(main, patch))
    total = len(combined[1])
    if 'uv.bin' in contents:
        if total > MAX_FACES or len(contents['uv.bin']) != len(main[1])*12:
            raise ValueError('Triangular does not match the texture of the photograph or exceeds capacity limits.')
        contents['uv.bin'] += bytes(12*added)
    progress(88 if stage == 'edge' else 78, 'Retain original grids and tabs and clean the estimated supplement to shield the new surface')
    preview_count = 0
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        contents['room.glb'] = pack_linear(root, 'room.glb', combined, True)
        if 'preview.glb' in contents:
            preview = remaining_preview(decode_glb(contents.pop('preview.glb')), main[:2],
                                        (combined[0], patch[1]), views, [],
                                        gaps_only=True)
            if preview is not None:
                contents['preview.glb'] = pack_linear(root, 'preview.glb', preview, True)
                preview_count = len(preview[1])
    progress(90 if stage == 'edge' else 92, 'Recount co-location coverage and remaining gaps')
    info = data['capture']
    old = info['surface']
    targets = measure_targets(survey, old, main, combined, views)
    report, additions = inspect_glb(contents['room.glb'], survey)
    hits = survey['hits']
    gain = np.subtract(hits, prior)
    if gain.min() < 0 or not gain.max():
        raise ValueError('No steady upscaling of the recovery. We’ve kept the scene.')
    best = [dict(frame=int(i+1), beforeHits=prior[i], afterHits=hits[i])
            for i in np.argsort(-gain, kind='stable')[:3] if gain[i] > 0]
    stats = dict(addedTriangles=added, improvedViews=int(np.count_nonzero(gain)), best=best, targets=targets)
    report.update(planes=old['planes'], previewTriangles=preview_count)
    report[stage] = stats
    update_report(old, report, prior, hits)
    for key in ('refinement', 'repair', 'overview'):
        if key in old:
            report[key] = old[key]
    if 'texture' in old:
        report['texture'] = dict(old['texture'], triangles=total)
    if info.get('extension', {}).get('joint'):
        info['extension']['triangles'] = total
    earlier = {r['frame']: r for r in old.get('localReview', old['review'])}
    for item in report.get('localReview', report['review']):
        previous = earlier.get(item['frame'])
        if previous and 'cue' in previous and np.linalg.norm(np.subtract(item['target'], previous['target'])) < .08:
            item['cue'] = previous['cue']
    info['surface'] = report
    contents.update(additions)
    if stage == 'edge' and 'balance' in old:
        layer = contents['balance.bin']
        if len(layer) != 4*len(main[0]) or len(old['balance']['offsets']) != len(views):
            raise ValueError('Color correction data does not match the mesh or camera poses.')
        # Old vertices have not moved. New vertices use the original source colour.
        contents['balance.bin'] = layer + bytes(len(patch[0])*4)
        report['balance'] = dict(old['balance'], vertices=len(combined[0]))
        report['balance'].pop('rim', None)
    else:
        contents.pop('balance.bin', None)
    contents.pop('rim.bin', None)
    return stats, combined


def stitch(contents, data, survey, views, depths, image, root, photos):
    from edge_recovery import recover_edges
    from rim_color import sample_patches

    main = decode_glb(contents['room.glb'])
    support = contents['support.bin']
    if len(support) != len(main[0]) or max(support) > 2:
        raise ValueError('The grid of the scene does not match the coverage.')
    progress(78, 'Find verifiable depth along the open boundary of the original grid')
    patch = recover_edges(main, views, depths, image, data['size'], progress)
    if patch is None:
        raise ValueError('There’s a lack of multi-space co-support surfaces near the border. Change of position, please.')
    refresh = 'rim' in data['capture']['surface'].get('balance', {})
    stats, combined = append_faces(contents, data, survey, views, main, patch, 'edge')
    if refresh:
        info = data['capture']['surface']['balance']
        # Patch colours are indexed by the generated display geometry. Its
        # triangulation can change after stitching, so never reuse old indices.
        patches = sample_patches(root, contents, data['size'], *combined[:2],
                                 views, photos, info['offsets'], progress)
        if patches:
            contents['rim.bin'], info['rim'] = patches
    return stats


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('base', 'extra', 'output'):
        parser.add_argument('--'+key, type=Path, required=True)
    parser.add_argument('--name')
    args = parser.parse_args()
    try:
        repair(args.base, args.extra, args.output, args.name)
    except ValueError as error:
        print('FAILED ' + str(error)[:260], file=sys.stderr)
        sys.exit(1)
    except (OSError, RuntimeError, BadZipFile, TypeError, KeyError, IndexError):
        print('FAILED Please check the scenario, the plane records and disk space.', file=sys.stderr)
        sys.exit(1)
