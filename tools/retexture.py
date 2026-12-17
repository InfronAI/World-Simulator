"""Upgrade a local scene's fixed photo atlas, leaving its measured model untouched."""
import argparse
import json
import os
import signal
import sys
import tempfile
from hashlib import sha256
from pathlib import Path
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

import cv2
import numpy as np

from scan_input import read_scan, scaled_camera, unpack, upright_camera
from survey import cameras, check_survey, decode_glb, source_key
from texture_detail import Photo, match_tiles, pack, SIZE, DETAIL_SIZE


def progress(percent, text):
    print('WS ' + json.dumps(dict(percent=percent, text=text), ensure_ascii=False), flush=True)


def read_package(path, *, refine=False, repair=False, balance=False, edge=False):
    with ZipFile(path) as z:
        if (sum(f.file_size for f in z.infolist()) > 128 * 1024**2
                or len(z.namelist()) != len(set(z.namelist()))):
            raise ValueError('The scene is too big or contains duplicate files.')
        contents = {key: z.read(key) for key in z.namelist()}
    data = json.loads(contents['scene.json'])
    capture = data.get('capture', {})
    if not balance and 'edge' in (capture.get('surface') or {}):
        raise ValueError('Edge refinement already applied. Select the original scene.')
    if (data.get('version') != 1 or 'workspace' in data or capture.get('input') != 'arkit'
            or not capture.get('surface') or (not (balance or edge) and 'repair' in capture['surface'])
            or (not (balance or repair or edge) and 'refinement' in capture['surface'])
            or not {'room.glb', 'survey.json'} <= contents.keys()):
        raise ValueError('Choose an original iPhone scene with camera poses.' if balance or edge else
                         'Choose an iPhone scene with poses before repair.' if repair
                         else 'Choose an unrefined iPhone scene with camera poses.')
    if not (refine or repair or balance or edge) and ('texture' in capture['surface'] or not {'atlas.jpg', 'uv.bin'} <= contents.keys()):
        raise ValueError('Choose an original iPhone scene with a photo atlas.')
    survey = check_survey(json.loads(contents['survey.json']), capture['registered'])
    return contents, data, survey


def balance_copy(base, paths, output, name=None, *, rim=False):
    from balance import balance, MAX_VIEWS
    from rim_color import sample_patches

    if output.exists() or output in [base, *paths]:
        raise ValueError('Choose a new output file for the color-corrected copy.')
    cv2.setNumThreads(2)
    progress(43, 'Check original scenes with overlay maps')
    contents, data, survey = read_package(base, balance=True)
    surface = data['capture']['surface']
    if rim:
        if not surface.get('balance') or 'balance.bin' not in contents:
            raise ValueError('Create a color-corrected copy first.')
        if 'rim' in surface['balance'] or 'rim.bin' in contents:
            raise ValueError('The estimated surfaces already have colors.')
    elif 'balance' in surface or 'balance.bin' in contents:
        raise ValueError('Color correction has already been applied.')
    vertices, faces, _ = decode_glb(contents['room.glb'])
    support = contents.get('support.bin', b'')
    if len(support) != len(vertices) or max(support) > 2 or len(survey['cameras']) > MAX_VIEWS:
        raise ValueError('Choose a scene with complete coverage data and at most 1,080 frames.')
    progress(47, 'Check original photos, camera parameters and tracks')
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        photos = originals(paths, root, survey)
        views = list(cameras(survey['cameras']))
        if rim:
            info = surface['balance']
            if len(contents['balance.bin']) != len(vertices)*4 or len(info['offsets']) != len(views):
                raise ValueError('Color correction data does not match the mesh or camera poses.')
        else:
            colors, info = balance(vertices, faces, views, photos, progress)
            surface['balance'] = info
            contents['balance.bin'] = colors.tobytes()
        patches = data.get('size') and sample_patches(root, contents, data['size'], vertices, faces,
            views, photos, info['offsets'], progress, upgrade=rim)
        if patches and sum(map(len, contents.values()))+len(patches[0]) < 124*1024**2:
            contents['rim.bin'], info['rim'] = patches
        elif rim:
            raise ValueError('The lack of multi-view support for supplemental or scenario beyond capacity limits has been retained.')
    progress(96, 'Saving a corrected copy with the original mesh, colors and photo texture')
    title = 'Fill colours' if rim else 'Multi-view color correction'
    data['name'] = ((name or '').strip() or data['name'][:38]+' · '+title)[:48]
    save_copy(output, data, contents)
    progress(100, 'Color-corrected copy saved')
    return info


def originals(paths, root, survey):
    """Require the same capture, intrinsics, orientation and rigid camera track for each run."""
    sources = survey['sources']
    if len(paths) != len(sources):
        raise ValueError('Please provide all original scans in order of construction.')
    views = iter(cameras(survey['cameras']))
    photos = []
    for i, (path, source) in enumerate(zip(paths, sources)):
        folder = unpack(path, root / f'scan{i}')
        frames, _ = read_scan(folder)
        key = source_key(json.loads((folder / 'scan.json').read_text()).get('id'))
        if not key or key != source['key'] or len(frames) != source['count']:
            raise ValueError(f'No. {i+1} The group scan did not match the scene record.')
        transform = None
        for frame in frames:
            photo = Photo.from_frame(frame)
            size = photo.size()
            k, w, h = scaled_camera(frame['intrinsics'], *(size[::-1] if photo.turns % 2 else size))
            pose, k, shape = upright_camera(k, frame['cameraToWorld'], w, h)
            target, saved_k, saved_shape = next(views)
            if transform is None:
                transform = target @ np.linalg.inv(pose)
            if (shape != saved_shape or not np.allclose(k, saved_k, atol=.001, rtol=0)
                    or not np.allclose(transform @ pose, target, atol=.001, rtol=0)):
                raise ValueError(f'Track or camera parameters differ for scan {i+1}.')
            photos.append(photo)
    return photos


def link_evidence(data, contents, shots, survey):
    """Recover old evidence indices even when merging renamed the thumbnails.

    Compare the exact JPEGs produced by build_scene.save_objects, never a
    nearest-looking photo. A non-unique digest leaves the link unset.
    """
    pending = [(obj, sha256(contents[obj['frame']]).digest()) for obj in data.get('objects', [])
               if obj.get('frame') in contents and 'cameraFrame' not in obj]
    if not pending:
        return
    index = {key: [] for _, key in pending}
    for n, (shot, row) in enumerate(zip(shots, survey['cameras'])):
        image = cv2.imread(str(shot.file), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
        if image is None:
            continue
        h, w = map(int, row[13:15])
        size = (h, w) if shot.turns%2 else (w, h)
        image = cv2.resize(image, size, interpolation=cv2.INTER_AREA)
        ok, jpeg = cv2.imencode('.jpg', np.rot90(image, -shot.turns), [cv2.IMWRITE_JPEG_QUALITY, 97])
        if ok and (key := sha256(jpeg).digest()) in index:
            index[key].append(n+1)
    for obj, key in pending:
        if len(index[key]) == 1:
            obj['cameraFrame'] = index[key][0]


def build(base, paths, output, name=None):
    if output.exists() or output in [base, *paths]:
        raise ValueError('Please choose a new scene for the high clearance ZIP File.')
    cv2.setNumThreads(2)
    progress(43, 'Verify original scenes with grids')
    contents, data, survey = read_package(base)
    vertices, faces, _ = decode_glb(contents['room.glb'])
    progress(51, 'Check the photo projection and the correspondence of each triangle')
    labels, coords, match = match_tiles(vertices, faces, contents['uv.bin'], list(cameras(survey['cameras'])))
    with tempfile.TemporaryDirectory() as tmp:
        progress(62, 'Check the original scan’s position, direction and camera parameters')
        shots = originals(paths, Path(tmp), survey)
        progress(68, 'Original position for matching object photos')
        link_evidence(data, contents, shots, survey)
        progress(76, f'using {len(match)} A photo re-routed')
        files, meta = pack(faces, labels, coords, {i: shots[n] for i, n in match.items()},
                           size=DETAIL_SIZE if len(faces) >= 120000 else SIZE)
    if not files:
        raise ValueError('Current photo resolution or atlas space is insufficient, original texture is retained.')
    progress(94, 'Save high clearance scenes and keep the original grid, tops and location data')
    info = data['capture']
    info['surface']['texture'] = meta
    data['name'] = ((name or '').strip() or data['name'][:38]+' · HD textures')[:48]
    contents.update(files)
    save_copy(output, data, contents)
    progress(100, 'Quality scene saved')
    return meta


def save_copy(output, data, contents):
    contents['scene.json'] = json.dumps(data, ensure_ascii=False, indent=2).encode()
    if sum(map(len, contents.values())) > 125*1024**2:
        raise ValueError('The scene is over capacity limit. Please map the partitions.')
    output.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, suffix='.zip.part') as stream:
        with ZipFile(stream, 'w', ZIP_DEFLATED, compresslevel=2) as z:
            for key, value in contents.items():
                z.writestr(key, value)
        stream.flush()
        os.link(stream.name, output)
    print('REPORT ' + json.dumps(data['capture'], ensure_ascii=False), flush=True)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', type=Path, required=True)
    parser.add_argument('--scan', type=Path, action='append', required=True, help='Repeat in capture order')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--name')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--edge', action='store_true', help='Stitch corroborated depth samples to open mesh edges')
    mode.add_argument('--refine', action='store_true', help='Recover geometry from matched scans')
    mode.add_argument('--rim', action='store_true', help='Add patch colours to an older balanced scene')
    mode.add_argument('--balance', action='store_true', help='Estimate a reversible colour layer from matched scans')
    args = parser.parse_args()
    try:
        if args.balance or args.rim:
            balance_copy(args.base, args.scan, args.output, args.name, rim=args.rim)
        elif args.refine or args.edge:
            from refine_scene import refine

            refine(args.base, args.scan, args.output, args.name, edge=args.edge)
        else:
            build(args.base, args.scan, args.output, args.name)
    except ValueError as error:
        print('FAILED ' + str(error)[:260], file=sys.stderr)
        sys.exit(1)
    except (OSError, RuntimeError, BadZipFile, TypeError, KeyError):
        print('FAILED Please check the scene, scan packages and disk space.', file=sys.stderr)
        sys.exit(1)
