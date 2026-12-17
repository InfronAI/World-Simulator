"""Evaluate view-only patches at recorded camera pixels. No coverage report is altered.

Count only rays missing both orientations of the source mesh, the front
of the preview and the floor seams. Ignore cutaway and cleanup. Colour
comparisons in the other column omit the current frame from patch blending only. The original
mesh, exposures and colour priors are shared by all three variants.
"""
import argparse
import json
import tempfile
from pathlib import Path

import cv2
import numpy as np

from evaluate_balance import shade
from evaluate_preview import layer, project
from evaluate_texture import sample
from refine_surface import cast, caster
from retexture import originals, read_package
from rim_color import geometry
from survey import RAYS, camera_rays, cameras


def surface(v, f, colors=None):
    a, b, c = v[f].transpose(1, 0, 2)
    return caster(v, f), f, np.cross(b-a, c-a), colors, None


def evaluate(scene, scans, native, selected):
    cv2.setNumThreads(2)
    files, meta, survey = read_package(scene, balance=True)
    views = list(cameras(survey['cameras']))
    frames = list(dict.fromkeys(selected or [])) or list(range(1, len(views)+1))
    if not all(1 <= i <= len(views) for i in frames):
        raise ValueError('Location number exceeded range.')
    info = meta['capture']['surface'].get('balance', {})
    if 'balance.bin' not in files or 'support.bin' not in files or (scans and 'rim' not in info):
        raise ValueError('Choose a color-corrected scene with a separate copy for comparison.')
    targets = set(selected or survey.get('localTargets', survey.get('targets', [])))
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        audit = dict(preview='preview.glb' in files)
        if audit['preview']:
            (root/'preview.glb').write_bytes(files['preview.glb'])
        if scans:
            audit.update(info=info['rim'], indices=[i-1 for i in frames],
                         shots=[dict(position=p[:3, 3].tolist()) for p, _, _ in views])
            (root/'rim.bin').write_bytes(files['rim.bin'])
        (root/'audit.json').write_text(json.dumps(audit))
        result = geometry(root, files, meta['size'], audit=True)
        if not result:
            raise ValueError('No eligible boundary supplement found.')
        def read(key, kind='f', n=3):
            return np.fromfile(root/('rim.'+key), kind).reshape(-1, n)
        near = float((root/'rim.near').read_text())
        rim = surface(read('full'), read('faces', 'u4'), read('color')[:, ::-1])
        n = int((root/'rim.panels').read_text())
        panel = surface(read('full'), rim[1][:n], rim[3]) if n else None
        source = caster(read_file(root/'vertices', 'f'), read_file(root/'faces', 'u4'))
        extras = [layer(files, 'preview.glb')] if audit['preview'] else []
        if (root/'rim.floor').exists():
            extras.append(surface(read('floor'), read('floorIds', 'u4')))
        photos = originals(scans, root, survey) if scans else None
        records = []
        for number in frames:
            i = number-1
            view = views[i]
            h, w = map(int, view[2]) if native else (RAYS, RAYS)
            if h*w > 1024**2:
                raise ValueError('It’s too high resolution.')
            y, x = np.mgrid[:h, :w].astype('f')+.5
            rays = camera_rays(*view, x/w, y/h).reshape(-1, 6).astype('f')
            empty = np.flatnonzero(np.isinf(cast(source, rays)))
            cover = np.array([], int)
            previous = None
            for k, extra in enumerate(extras):
                if len(empty):
                    d, colors, _, _ = project(extra, rays[empty], bool(photos and k == 0))
                    if k == 0 and panel:
                        z = project(panel, rays[empty], False)[0]
                        replace = (z >= near) & (z < d) & np.isfinite(d)
                        cover = empty[replace]
                        if photos:
                            previous = colors[replace]
                    empty = empty[np.isinf(d)]
            hit = np.array([], int)
            clipped = 0
            if len(empty):
                # Count near samples conservatively. Exclude the entire ray when
                # there is a nearer estimate, even if a second lies behind it.
                depth = project(rim, rays[empty], False)[0]
                clipped = int(np.sum(depth < near))
                hit = empty[np.isfinite(depth) & (depth >= near)]
            row = dict(frame=number, pixels=len(rays), empty=len(empty), filled=len(hit), near=clipped)
            row['overlap'] = len(cover)
            if photos and (len(hit) or len(cover)):
                image = photos[i].read()
                for ids, mesh, prefix in ((hit, rim, ''), (cover, panel, 'overlap_')):
                    if not len(ids):
                        continue
                    xy = np.column_stack([x.ravel()[ids]/w, y.ravel()[ids]/h])*image.shape[1::-1]
                    reference = sample(image, xy).astype('f')
                    if prefix:
                        row['overlap_prior'] = float(abs(previous.astype('f')-reference).mean())
                    for name, key in (('boundary', 'balanced'), ('other', f'other{i}'), ('all', f'all{i}')):
                        colors = read(key, n=4)
                        colors[:, :3] *= colors[:, 3:]
                        rgb = colors[:, [2, 1, 0, 3]]
                        outputs, _ = shade(mesh, rays[ids], None, rgb, info['offsets'][i], False)
                        row[prefix+name] = round(float(abs(outputs[-1].astype('f')-reference).mean()), 4)
            records.append(row)
    summary = {key: sum(r[key] for r in records) for key in ('pixels', 'empty', 'filled', 'near', 'overlap')}
    scored = [r for r in records if 'other' in r]
    if scored:
        for name in ('boundary','other','all'):
            summary[name] = round(sum(r[name]*r['filled'] for r in scored)/summary['filled'], 4)
        summary.update(improved=sum(r['other'] < r['boundary'] for r in scored),
                       worse=sum(r['other'] > r['boundary'] for r in scored))
    covered = [r for r in records if 'overlap_other' in r]
    if covered:
        for name in ('overlap_prior','overlap_other','overlap_all'):
            summary[name] = round(sum(r[name]*r['overlap'] for r in covered)/summary['overlap'], 4)
    return dict(cameras=len(records), native=native, triangles=len(rim[1]),
                changed=sum(r['filled'] > 0 for r in records), **summary,
                targets=[r for r in records if r['frame'] in targets])


def read_file(path, kind):
    return np.fromfile(path, kind).reshape(-1, 3)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scene', type=Path)
    parser.add_argument('--scan', type=Path, action='append', help='Original ZIP in capture order. Repeat per scan.')
    parser.add_argument('--frame', type=int, action='append', help='One-based frame number.')
    parser.add_argument('--native', action='store_true')
    args = parser.parse_args()
    print(json.dumps(evaluate(args.scene, args.scan, args.native, args.frame), ensure_ascii=False, indent=2))
