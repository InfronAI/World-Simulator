"""Compare first-hit depth, gaps, topology and photographed corners at the exact same poses."""
import argparse
import json
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile
from io import BytesIO

from PIL import Image

import numpy as np

from refine_surface import cast, caster
from survey import RAYS, camera_rays, cameras, check_survey, decode_glb, gap_mask, local_gap


def read(file):
    with ZipFile(file) as z:
        if len(set(z.namelist())) != len(z.namelist()) or sum(f.file_size for f in z.infolist()) > 128*1024**2:
            raise ValueError('The scene is too big or contains duplicate files.')
        return {name: z.read(name) for name in z.namelist()}


def compare(first, second, native=False, *, preview=False):
    a, b = read(first), read(second)
    source, target = [json.loads(files['scene.json']) for files in (a, b)]
    surface = target['capture']['surface']
    edge = surface.get('edge')
    repair = edge or surface.get('repair')
    stage = repair or surface.get('refinement')
    removed = {'preview.glb'} if repair and 'preview.glb' not in b else set()
    if edge and 'rim.bin' not in b:
        removed.add('rim.bin')
    projected = not repair and 'atlas.jpg' in b and b['atlas.jpg'] != a.get('atlas.jpg')
    rebuilt = not repair and 'preview.glb' in b and b['preview.glb'] != a.get('preview.glb')
    layers = set()
    if projected:
        layers.update(('atlas.jpg', 'uv.bin'))
    if rebuilt:
        layers.add('preview.glb')
        _, triangles, _ = decode_glb(b['preview.glb'])
        if len(triangles) != surface['previewTriangles']:
            raise ValueError('Number of regenerated supplements is inconsistent.')
    if not repair:
        removed.update({'balance.bin', 'rim.bin'} - set(b))
    if ((set(a)-removed) | layers) != set(b) or not stage:
        raise ValueError('Select the scene and the corresponding copy of the repair or complementarities.')
    if any(source.get(k)!=target.get(k) for k in source.keys() | target.keys() if k not in ('capture','name')):
        raise ValueError('The scale, trajectory or object information of the two scenes is inconsistent.')
    for name in a:
        if name in layers or (name in removed and not repair):
            continue
        if edge and name in ('balance.bin', 'rim.bin'):
            continue
        if repair and name == 'preview.glb':
            check_preview(a[name], b.get(name), surface['previewTriangles'])
            continue
        if name not in ('room.glb','scene.json','uv.bin','survey.json','support.bin') and a[name]!=b[name]:
            raise ValueError('Changes in original photo, location data or preview layer.')
    n = source['capture']['registered']
    survey, updated = [check_survey(json.loads(files['survey.json']), n) for files in (a, b)]
    if survey['cameras']!=updated['cameras'] or survey['sources']!=updated['sources']:
        raise ValueError('Original camera parameters or batches are inconsistent.')
    x, f, c = decode_glb(a['room.glb'])
    y, g, rgb = decode_glb(b['room.glb'])
    if projected:
        meta = surface['texture']
        count = meta['photographed']
        with Image.open(BytesIO(b['atlas.jpg'])) as atlas:
            size = meta.get('atlas', 4096)
            if size not in (4096,6144) or atlas.size != (size, size) or atlas.format != 'JPEG':
                raise ValueError('New Atlas size or format does not match.')
        uv = np.frombuffer(b['uv.bin'], '<u2').reshape(len(g), 3, 2)
        if (meta['triangles'] != len(g) or len(uv) != len(g)
                or np.any((uv > 0).any((1,2)) != (uv > 0).all((1,2)))
                or np.count_nonzero(uv[:, 0, 0]) != count
                or count < source['capture']['surface'].get('texture', {}).get('photographed', 0)):
            raise ValueError('New tab does not match a triangle or angular point.')
    extra = len(g)-len(f)
    if (extra!=stage['addedTriangles'] or extra<0
            or not np.array_equal(f, g[:len(f)]) or not np.array_equal(c, rgb[:len(x)])
            or (not projected and 'uv.bin' in a and a['uv.bin']+bytes(12*extra)!=b['uv.bin'])):
        raise ValueError('Changes in the original triangle, angle colour or pixmap correspondence.')
    if repair:
        if edge:
            old = source['capture']['surface']
            if old.get('repair') != surface.get('repair'):
                raise ValueError('The original complementary repair record does not match.')
            if 'balance.bin' in a:
                info = surface['balance']
                prior = old['balance']
                if (a['balance.bin']+bytes(4*(len(y)-len(x))) != b['balance.bin']
                        or info['vertices'] != len(y) or ('rim' in info) != ('rim.bin' in b)
                        or any(prior[k] != info[k] for k in ('offsets','corrected','observations'))):
                    raise ValueError('The color layer does not match the edge-refined copy.')
        gains = np.subtract(updated['hits'], survey['hits'])
        best = [dict(frame=int(i+1), beforeHits=survey['hits'][i], afterHits=updated['hits'][i])
                for i in np.argsort(-gains, kind='stable')[:3] if gains[i] > 0]
        if (not np.array_equal(x, y[:len(x)]) or gains.min() < 0 or not gains.max()
                or repair['improvedViews'] != np.count_nonzero(gains) or repair['best'] != best
                or repair['missingBefore'] != n*RAYS**2-sum(survey['hits'])
                or repair['missingAfter'] != n*RAYS**2-sum(updated['hits'])
                or source['capture']['surface'].get('refinement') != surface.get('refinement')):
            raise ValueError('Complementarity repairs moved the top point or the statistics were not consistent with space records.')
    original, output = caster(x, f), caster(y, g)
    report = dict(addedTriangles=extra, maxMovementMM=round(float(np.linalg.norm(y[:len(x)]-x,axis=1).max())*1000,4),
                  grids=[], targets=[], mostImproved=[])
    if edge:
        report.update(check_edges(x, f, y, g))
    backings = None
    if preview:
        backings = [caster(*decode_glb(entry['preview.glb'])[:2]) if 'preview.glb' in entry else None
                    for entry in (a, b)]
        report['preview'] = dict(rays=n*RAYS**2, emptyBefore=0, emptyAfter=0)
    return compare_rays(original, output, survey, updated, report, native, backings)


def check_edges(x, f, y, g):
    from edge_recovery import intersections, open_edges
    from refine_scene import mesh_of

    patch = g[len(f):]
    if (not len(patch) or len(y) <= len(x) or (y[patch, 1] <= .20).any()
            or (patch < len(x)).all(1).any() or not np.array_equal(
                np.unique(patch[patch >= len(x)]), np.arange(len(x), len(y)))):
        raise ValueError('Add face with no top attached or reserved.')
    orig = open_edges(f, len(x))
    keys = set(orig[:, 0]*len(x)+orig[:, 1])
    a, b = patch.astype('int64'), np.roll(patch, -1, axis=1).astype('int64')
    shared = (a < len(x)) & (b < len(x))
    boundary = (a*len(x)+b)[shared]
    groups = np.asarray(mesh_of(y, patch).cluster_connected_triangles()[0])
    if (len(set(boundary)) != len(boundary) or not set(boundary) <= keys
            or not np.bincount(groups, weights=shared.any(1)).all()):
        raise ValueError('Add face does not correctly share the original grid.')
    original, updated = mesh_of(x, f), mesh_of(y, g)
    if (set(updated.get_non_manifold_vertices()) - set(original.get_non_manifold_vertices())
            or len(updated.get_non_manifold_edges()) > len(original.get_non_manifold_edges())
            or intersections(y, f, patch).any()):
        raise ValueError('There’s a split or a cross-section of the edge.')
    return dict(addedVertices=len(y)-len(x), sharedEdges=len(boundary), strips=int(groups.max()+1))


def check_preview(before, after, count):
    """The inferred backing may only lose faces, keeping the remaining corners in order."""
    if after is None:
        if count:
            raise ValueError('Missing estimate supplement.')
        return
    def corners(data):
        x, f, c = decode_glb(data)
        for row in np.column_stack([x, c])[f]:
            yield row.tobytes()
    original = corners(before)
    n = 0
    for face in corners(after):
        if face not in original:
            raise ValueError('Estimating that the supplement contains something that is not in the original diagram.')
        n += 1
    if n != count:
        raise ValueError('Estimates of supplemental quantities are inconsistent.')


def unfilled(scene, rays):
    """Only count remaining holes. This two-sided test ignores browser cutaways and culling."""
    if scene is None or not len(rays):
        return len(rays)
    depth = cast(scene, rays)
    return int(len(rays)-np.count_nonzero((depth > .1) & (depth < 5.5)))


def compare_rays(original, output, survey, updated, report, native, backings=None):
    views = list(cameras(survey['cameras']))
    grids = defaultdict(list)
    for i, (_, _, (h, w)) in enumerate(views):
        sizes = {(RAYS, RAYS), (137, 137), (192, 192)}
        if native:
            sizes.add((int(w),int(h)))
        for size in sizes:
            grids[size].append(i)
    gains = {}
    for (w, h), indices in sorted(grids.items()):
        missing = gained = lost = earlier = later = 0
        if w*h>4096**2:
            raise ValueError('Single frame size too big.')
        py, px = (np.mgrid[:h, :w].astype('f')+.5)
        step = max(1, 500000//(w*h))
        for start in range(0, len(indices), step):
            subset = indices[start:start+step]
            rays = np.array([camera_rays(*views[i], px/w, py/h) for i in subset], 'f')
            d, e = cast(original, rays), cast(output, rays)
            before, after = (d>.1)&(d<5.5), (e>.1)&(e<5.5)
            missing += np.count_nonzero(~before)
            gained += np.count_nonzero(~before & after)
            lost += np.count_nonzero(before & ~after)
            earlier += np.count_nonzero(before & after & (e<d-.05))
            later += np.count_nonzero(before & after & (e>d+.05))
            if (w,h)==(RAYS,RAYS):
                if backings is not None:
                    report['preview']['emptyBefore'] += unfilled(backings[0], rays[~before])
                    report['preview']['emptyAfter'] += unfilled(backings[1], rays[~after])
                for j,i in enumerate(subset):
                    lo, hi = int(before[j].sum()), int(after[j].sum())
                    if lo!=survey['hits'][i] or hi!=updated['hits'][i]:
                        raise ValueError('Location statistics do not match the export grid.')
                    gains[i+1] = hi-lo
                    key = 'rescan' if len(updated['cameras'])>len(views) else 'repair'
                    masks = updated.get(key+'Gaps', {})
                    selected = (str(i+1) in masks if masks else
                                i+1 in survey.get('localTargets', survey['targets']))
                    if selected:
                        if masks:
                            gap = gap_mask(masks[str(i+1)])
                            restored = gap_mask(updated[key+'Hits'][str(i+1)])
                            if (gap & before[j]).any() or not np.array_equal(gap & after[j], restored):
                                raise ValueError('The gap matches the actual grid.')
                        else:
                            gap = local_gap(~before[j])
                            if gap is None:
                                gap = ~before[j]
                        report['targets'].append(dict(frame=i+1, before=lo, after=hi, gap=int(gap.sum()),
                                                      recoveredInGap=int((gap & after[j]).sum())))
        report['grids'].append(dict(size=[w,h], rays=w*h*len(indices), missed=missing, recovered=gained,
                                    lost=lost, nearerOver5cm=earlier, fartherOver5cm=later))
    report['mostImproved'] = sorted(gains.items(),key=lambda item:-item[1])[:5]
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before',type=Path)
    parser.add_argument('after',type=Path)
    parser.add_argument('--native',action='store_true')
    parser.add_argument('--preview', action='store_true', help='Also count holes after estimated backing')
    args = parser.parse_args()
    result = compare(args.before,args.after,args.native,preview=args.preview)
    print(json.dumps(result, ensure_ascii=False, default=int))
    if result['maxMovementMM']>8.001 or any(r['lost'] or r['nearerOver5cm'] or r['fartherOver5cm']
            for r in result['grids'] if 'sharedEdges' in result or r['size'] in ([96,96],[192,192])):
        raise SystemExit('The standard rescan position is in the clear. Check the scene.')
