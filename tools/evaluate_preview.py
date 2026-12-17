"""Compare overlapping preview and reconstructed front faces at recorded camera pixels.

Use the browser's foreground mask and uncut meshes. CPU rendering samples
the atlas without GPU mipmaps, distance fade, antialiasing or later side
and floor passes. Photos are optional. No image or scene is written back.
"""
import argparse
import json
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile

import cv2
import numpy as np
import open3d as o3d

from evaluate_texture import atlas, render, sample, srgb
from refine_surface import caster
from retexture import originals
from survey import HERE, RAYS, camera_rays, cameras, check_survey, decode_glb


def foreground(root, files):
    for key in ('room.glb', 'preview.glb', 'support.bin'):
        (root / key).write_bytes(files[key])
    subprocess.run(['node', HERE / 'expand_mesh.mjs', root, '--preview'], check=True, timeout=90)
    return np.fromfile(root / 'tops', 'u1').astype(bool), float((root / 'gap').read_text())


def layer(files, key):
    v, f, rgb = decode_glb(files[key])
    tiles = None
    if key == 'room.glb' and {'uv.bin', 'atlas.jpg'} <= files.keys():
        tiles = atlas(files, f, len(v))[:3]
    a, b, c = v[f].transpose(1, 0, 2)
    return caster(v, f), f, np.cross(b-a, c-a), rgb[:, ::-1].astype('f')/255, tiles


def front_hits(mesh, rays):
    """All intersections matter. The nearest triangle may face away from this camera."""
    scene, faces, normals, colors, tiles = mesh
    result = scene.list_intersections(o3d.core.Tensor(rays), nthreads=3)
    ids = result['ray_ids'].numpy()
    face = result['primitive_ids'].numpy()
    d = result['t_hit'].numpy()
    front = ((normals[face]*rays[ids, 3:]).sum(1) < 0) & (d >= .015) & (d <= 120)
    depth = np.full(len(rays), np.inf)
    np.minimum.at(depth, ids[front], d[front])
    return result, ids, face, d, front, depth


def project(mesh, rays, photos, tops=None, enhanced=False):
    _, faces, _, colors, tiles = mesh
    result, ids, face, d, front, depth = front_hits(mesh, rays)
    top = np.full_like(depth, np.inf)
    if tops is not None:
        eligible = front & tops[face]
        np.minimum.at(top, ids[eligible], d[eligible])
    output = top_rgb = None
    if photos:
        output = np.zeros((len(depth), 3), 'u1')
        winners = front & (depth[ids] == d)
        if winners.any():
            uv = result['primitive_uvs'].numpy()[winners]
            bary = np.column_stack([1-uv.sum(1), uv])
            tri = face[winners]
            rgb = np.einsum('ij,ijk->ik', bary, colors[faces[tri]])
            output[ids[winners]] = (render(*tiles, tri, bary, rgb, enhanced) if tiles else
                                    np.clip(np.rint(srgb(rgb)*255.), 0, 255))
        if tops is not None:
            # Only these faces participate in the foreground pass, even
            # if the original backing had a different, nearer first hit.
            top_rgb = np.zeros_like(output)
            accepted = eligible & (top[ids] == d)
            uv = result['primitive_uvs'].numpy()[accepted]
            bary = np.column_stack([1-uv.sum(1), uv])
            rgb = np.einsum('ij,ijk->ik', bary, colors[faces[face[accepted]]])
            top_rgb[ids[accepted]] = np.clip(np.rint(srgb(rgb)*255.), 0, 255)
    return depth, output, top, top_rgb


def count(primary, preview, top, gap):
    blocked = np.isfinite(primary) & (preview < primary)
    restore = blocked & (top+gap > primary)
    return dict(overlap=int(blocked.sum()), protected=int(restore.sum()),
                foreground=int((blocked & ~restore).sum()),
                emptyFilled=int((~np.isfinite(primary) & np.isfinite(preview)).sum())), blocked, restore


def evaluate(path, scans, native, selected=()):
    cv2.setNumThreads(2)
    with ZipFile(path) as z:
        keys = {'room.glb', 'preview.glb', 'support.bin', 'scene.json', 'survey.json', 'uv.bin', 'atlas.jpg'}
        if sum(i.file_size for i in z.infolist()) > 128*1024**2 or len(set(z.namelist())) != len(z.namelist()):
            raise ValueError('The scene is too big or contains duplicate files.')
        files = {key: z.read(key) for key in keys.intersection(z.namelist())}
    if keys - {'uv.bin', 'atlas.jpg'} - files.keys():
        raise ValueError('Please select the original scan scene with the position, the overlay and the estimated supplement.')
    meta = json.loads(files['scene.json'])
    capture = meta['capture']
    if 'workspace' in meta:
        raise ValueError('Use unedited scenario package.')
    survey = check_survey(json.loads(files['survey.json']), capture['registered'])
    views = list(cameras(survey['cameras']))
    frames = list(dict.fromkeys(selected)) or list(range(1, len(views)+1))
    if not all(1 <= i <= len(views) for i in frames):
        raise ValueError('Location number exceeded range.')
    targets = set(selected) or set(survey.get('localTargets', survey.get('targets', [])))
    main, estimate = (layer(files, key) for key in ('room.glb', 'preview.glb'))
    records = []
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        tops, gap = foreground(root, files)
        if tops.size != len(estimate[1]):
            raise ValueError('Pixel triangle order does not match.')
        photos = originals(scans, root, survey) if scans else None
        for number in frames:
            view = views[number-1]
            h, w = map(int, view[2]) if native else (RAYS, RAYS)
            if h*w > 1024**2:
                raise ValueError('The detection resolution is too high.')
            y, x = (np.mgrid[:h, :w].astype('f')+.5)
            rays = camera_rays(*view, x/w, y/h).reshape(-1, 6).astype('f')
            a, rgb, _, _ = project(main, rays, bool(photos), enhanced='texture' in capture['surface'])
            b, backing, top, top_rgb = project(estimate, rays, bool(photos), tops)
            row, overlap, keep = count(a, b, top, gap)
            row.update(frame=number, rays=h*w)
            if photos and overlap.any():
                image = photos[number-1].read()
                xy = np.column_stack([x.ravel()/w, y.ravel()/h])*image.shape[1::-1]
                reference = sample(image, xy[overlap]).astype('f')
                new = np.where(keep[overlap, None], rgb[overlap], top_rgb[overlap])
                row.update(before=float(abs(backing[overlap]-reference).mean()),
                           after=float(abs(new-reference).mean()))
            records.append(row)
    summary = {k: sum(row[k] for row in records) for k in ('rays','overlap','protected','foreground','emptyFilled')}
    matched = [r for r in records if 'before' in r]
    if matched:
        impact = [((r['after']-r['before'])*r['overlap']/r['rays'], r['frame']) for r in matched]
        delta, number = max(impact)
        summary['maxFrameDelta'] = dict(frame=number, change=round(delta, 3))
        for k in ('before','after'):
            summary[k] = round(sum(r[k]*r['overlap'] for r in matched)/summary['overlap'], 3)
        summary.update(scored=len(matched), improved=sum(r['after'] < r['before'] for r in matched),
                       worse=sum(r['after'] > r['before'] for r in matched))
    return dict(cameras=len(frames), native=native, topFaces=int(tops.sum()), **summary,
                targets=[r for r in records if r['frame'] in targets])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scene', type=Path)
    parser.add_argument('--scan', type=Path, action='append', help='Original ZIP in capture order. Repeat for each scan.')
    parser.add_argument('--frame', type=int, action='append', help='One-based camera number. Repeat to compare several.')
    parser.add_argument('--native', action='store_true')
    args = parser.parse_args()
    print(json.dumps(evaluate(args.scene, args.scan, args.native, args.frame or []), ensure_ascii=False, indent=2))
