"""Replay original cameras and verify an ordinary merge, without accessing raw captures."""
import argparse
import json
from pathlib import Path

import numpy as np

from evaluate_refinement import compare_rays, read
from refine_surface import caster
from survey import cameras, check_survey, decode_glb


def evaluate(before, after, native=False):
    base, merged = read(before), read(after)
    a, b = [json.loads(pkg['scene.json']) for pkg in (base, merged)]
    surveys = [check_survey(json.loads(pkg['survey.json']), scene['capture']['registered'])
               for pkg, scene in ((base, a), (merged, b))]
    prior, updated = surveys
    count = len(prior['cameras'])
    extension = b['capture']['extension']
    if (extension.get('joint') or b['capture']['surface'].get('refinement')
            or b['capture']['surface']['comparison']['count'] != count
            or prior['cameras'] != updated['cameras'][:count]
            or prior['sources'] != updated['sources'][:len(prior['sources'])]
            or a['size'] != b['size']):
        raise ValueError('Please select the background and the corresponding general integration results.')
    x, f, c = decode_glb(base['room.glb'])
    y, g, rgb = decode_glb(merged['room.glb'])
    report = dict(addedTriangles=extension['addedTriangles'], grids=[], targets=[])
    if extension.get('checked'):
        from seam_fusion import lens_keep
        keep = (lens_keep(x, f, list(cameras(updated['cameras'][count:]))) if a['capture']['method']=='motion'
                else np.ones(len(f), bool))
        removed = int((~keep).sum())
        extra = report['addedTriangles']
        if (removed != extension['removedTriangles'] or len(g) != keep.sum()+extra
                or not np.array_equal(y[g[:-extra]], x[f[keep]])
                or not np.array_equal(rgb[g[:-extra]], c[f[keep]])):
            raise ValueError('Changes in the order, position or colour of the original triangle retained.')
        if 'uv.bin' in base:
            uv = np.frombuffer(base['uv.bin'],'u1').reshape(-1, 12)[keep]
            if base['atlas.jpg']!=merged['atlas.jpg'] or uv.tobytes()+bytes(extra*12)!=merged['uv.bin']:
                raise ValueError('Changes in original photo texture or peg coordinates.')
        report.update(removedTriangles=removed, unchangedTriangles=int(keep.sum()))
    return compare_rays(caster(x, f), caster(y, g), prior, updated, report, native)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    parser.add_argument('--native', action='store_true')
    args = parser.parse_args()
    print(json.dumps(evaluate(args.before, args.after, args.native), ensure_ascii=False, default=int))
