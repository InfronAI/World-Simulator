"""Register two local room packages and add surfaces not covered by the first."""

import argparse
import json
import re
import signal
import subprocess
import sys
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

import cv2
import numpy as np
from alignment import RETRY, Index, align, align_revisit
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
from survey import cameras, check_survey, decode_glb, freeze_gaps, inspect_glb, merge_survey

HERE = Path(__file__).resolve().parent


def progress(p, text):
    print('WS ' + json.dumps(dict(percent=p, text=text), ensure_ascii=False), flush=True)


class Package:
    def __init__(self, file, path):
        self.path = path
        path.mkdir(parents=True)
        self.files = {}
        with ZipFile(file) as z:
            total = sum(info.file_size for info in z.infolist())
            if total > 128 * 1024**2:
                raise ValueError('It’s too big. Please rebuild the subdistrict.')
            for name in z.namelist():
                if name in (
                    'scene.json',
                    'room.glb',
                    'preview.glb',
                    'atlas.jpg',
                    'uv.bin',
                    'support.bin',
                    'survey.json',
                    'features.bin',
                    'cover.jpg',
                    'LICENSE.txt',
                ) or re.fullmatch(r'frames/[a-zA-Z0-9_-]+\.(?:jpg|png)', name):
                    self.files[name] = z.read(name)
        data = self.data = json.loads(self.files['scene.json'])
        if data['version'] != 1 or 'capture' not in data or 'workspace' in data:
            raise ValueError('Please use two by Mac Original scene from the workstation.')
        self.index = Index.read(self.files['features.bin'], data['features']['counts'])
        self.info = data['capture']
        (path / 'room.glb').write_bytes(self.files['room.glb'])

    def mesh(self):
        subprocess.run(['node', HERE / 'expand_mesh.mjs', self.path], check=True, capture_output=True)
        vertices = np.fromfile(self.path / 'vertices', '<f4').reshape(-1, 3)
        faces = np.fromfile(self.path / 'faces', '<u4').reshape(-1, 3)
        colors = np.fromfile(self.path / 'colors', 'u1').reshape(-1, 3)
        if len(colors) != len(vertices) or not np.isfinite(vertices).all() or faces.max() >= len(vertices):
            raise ValueError('Grid Content Unusual.')
        return vertices, faces, colors


def separate_patches(faces, min_vertices=48):
    """Discard tiny clusters of residual noise after suppressing duplicates."""
    if len(faces) < 3:
        return faces
    ids, inv = np.unique(faces.reshape(-1), return_inverse=True)
    tri = inv.reshape(-1, 3)
    a = tri.reshape(-1)
    b = tri[:, [1, 2, 0]].reshape(-1)
    graph = coo_matrix((np.ones(len(a), dtype='u1'), (a, b)), shape=(len(ids), len(ids)))
    _, labels = connected_components(graph, directed=False)
    return faces[np.bincount(labels)[labels[tri[:, 0]]] >= min_vertices]


def inside(xyz, dimensions):
    width, height, depth = dimensions
    x, y, z = np.asarray(xyz).T
    return (abs(x) <= width / 2) & (abs(z) <= depth / 2) & (y >= -0.15) & (y <= height)


def clear_lens_conflicts(points, triangles, views):
    """Only clip near-camera conflicts in the derived mesh, never the input package."""
    from scan_surfaces import lens_artifacts

    remove = lens_artifacts(points, views)
    # A trajectory running through a substantial part of the model is likely
    # an alignment failure. Don't carve a path through a misregistered room.
    if remove.mean() > .025:
        raise ValueError('Too many conflicts with the original surface. Check for moved furniture or alignment errors.')
    return triangles[~remove[triangles].any(axis=1)]


def supplement(main, extra, step, dimensions, support=None):
    points, triangles, colors = extra
    # Gap filling stays in the primary room's coordinate bounds. A view into
    # another room must not enlarge the first one or shift all old positions.
    triangles = triangles[inside(points, dimensions)[triangles].all(axis=1)]
    nearest = cKDTree(main)
    distances, idx = nearest.query(points)
    overlap = float(np.mean(distances < 0.14))
    if overlap < 0.14:
        raise ValueError(RETRY)
    # Keep only islands that extend into unseen space. Add a narrow seam at
    # their boundary. Leave the base mesh exactly where it was measured.
    cutoff = np.clip(2.8 * step, 0.075, 0.15)
    floor = abs(points[:, 1]) < 0.13
    distances[floor] = np.minimum(
        distances[floor], np.linalg.norm((points[floor] - main[idx[floor]])[:, [0, 2]], axis=1)
    )
    novel = np.min(distances[triangles], axis=1) >= cutoff
    seeds = separate_patches(triangles[novel], max(26, round(0.095 / step**2)))
    if not len(seeds):
        raise ValueError('Scans overlap too much. No substantial new region was detected.')
    active = np.zeros(len(points), dtype=bool)
    active[seeds] = True
    for _ in range(max(1, int(cutoff / step))):
        neighbours = triangles[active[triangles].any(axis=1)]
        active[neighbours] = True
    # A second monocular reconstruction can have ghost surfaces well behind a
    # wall. Extend only a short band from observed geometry. Allow larger floor
    # patches where the independently estimated elevations agree.
    band = np.clip(4.5 * step, 0.15, 0.185)
    allowed = (distances <= band) | (floor & (distances <= 0.65))
    if support is not None and len(support) == len(points) and overlap >= .4:
        # Permit a wider seam on high wall patches independently seen from
        # two separated cameras. Keep the narrow band near furniture and doors.
        high = (points[:, 1] >= max(1.7, dimensions[1] - .85)) & (distances <= .55)
        allowed |= high & (support == 2)
    active &= allowed
    keep = separate_patches(triangles[active[triangles].all(axis=1)], 20)
    if len(keep) < 300:
        raise ValueError('There’s too few more active ones. Please take more pictures of the missing areas of the original scan.')
    verts, inv = np.unique(keep.reshape(-1), return_inverse=True)
    return (points[verts], inv.reshape(-1, 3), colors[verts]), overlap


def append_labels(base, extra, transform, geometry):
    items = base.data['objects']
    start = len(items)
    occupied_ids = set(o['id'] for o in items)
    for obj in extra.data['objects']:
        center = transform.transform(obj['center'])
        size = np.asarray(obj['size']) * transform.scale
        if not inside(center, base.data['size']) or geometry.query(center)[0] > min(
            0.45, 0.12 + max(size) * 0.5
        ):
            continue
        generic = re.sub(r'\s+\d+$', '', obj['name'])
        duplicate = False
        for other in items:
            d = np.linalg.norm(np.asarray(other['center']) - center)
            same = re.sub(r'\s+\d+$', '', other['name']) == generic
            if (same and d < max(0.28, 0.52 * max(*size, *other['size']))) or d < 0.145:
                duplicate = True
                break
        if duplicate:
            continue
        n = len(items)
        while 'add-' + str(n) in occupied_ids:
            n += 1
        key = 'add-' + str(n)
        frame = 'frames/' + key + '.jpg'
        base.files[frame] = extra.files[obj['frame']]
        name = obj['name']
        number = 1
        while any(o['name'] == name for o in items):
            number += 1
            name = f'{generic} {number:02d}'
        items.append(
            {
                **obj,
                'frame': frame,
                'name': name,
                'id': key,
                'pinned': len(items) < 5,
                'center': center.round(4).tolist(),
                'size': size.round(4).tolist(),
                'yaw': round(float(obj['yaw'] + transform.angle), 6),
            }
        )
        if 'cameraFrame' in obj:
            items[-1]['cameraFrame'] = base.info['registered'] + obj['cameraFrame']
        occupied_ids.add(key)
        if len(items) >= 100:
            break
    return len(items) - start


def pack_linear(folder, name, mesh, ordered):
    """Decoded mesh colours are already quantized in linear RGB."""
    vertices, faces, colors = mesh
    vertices.astype('<f4').tofile(folder / 'vertices')
    faces.astype('<u4').tofile(folder / 'faces')
    colors.astype('u1').tofile(folder / 'colors')
    flags = ['--preserve-order'] if ordered else []
    subprocess.run(['node', HERE / 'pack-mesh.mjs', folder, folder / name, *flags], check=True)
    return (folder / name).read_bytes()


def build(args):
    cv2.setNumThreads(3)
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        progress(4, 'Read two local scenes')
        base = Package(args.base, root / 'base')
        extra = Package(args.extra, root / 'extra')
        if extra.files['room.glb'] == base.files['room.glb']:
            raise ValueError('The two models are the same. Please choose another collection.')
        progress(15, 'Match space features of two scans')
        fixed = all(p.info['input'] != 'video' for p in [base, extra])
        try:
            transform, report = align(base.index, extra.index, fixed)
        except ValueError:
            if not all(p.info['input'] == 'arkit' and 'survey.json' in p.files for p in (base, extra)):
                raise
            progress(22, 'Rematched with more planes, two groups to check direction and position')
            try:
                transform, report = align_revisit(base.index, extra.index)
            except ValueError:
                if base.info.get('floor') != 'arkit' or extra.info.get('floor') not in ('surface', 'estimate'):
                    raise
                progress(27, 'There’s no ground anchor for the rescaning, so the group checks the altitude of the scene')
                transform, report = align_revisit(base.index, extra.index, infer_floor=True)
        progress(37, f'Found it {report["inliers"]} A point of convergence. Check for geometry')
        a, b = base.mesh(), extra.mesh()
        changed = (transform.transform(b[0]), b[1], b[2])
        if 'revisit' in report:
            distances = cKDTree(a[0]).query(changed[0])[0]
            if np.mean(distances < .14) < .5 or np.median(distances) > .085:
                raise ValueError(RETRY)
        step = min(base.info['voxel'], extra.info['voxel'] * transform.scale)
        # Preserve both calibrated ray sets, including exposures rejected by depth fusion.
        prior = survey = None
        review = getattr(args, 'review_frames', None)
        review_frames = [int(i) for i in review.split(',')] if review is not None else None
        if review_frames is not None and (
            not 1 <= len(review_frames) <= 2 or len(set(review_frames)) != len(review_frames)
            or any(i < 1 or i > base.info['registered'] for i in review_frames)
            or not all('survey.json' in p.files for p in (base, extra))
        ):
            raise ValueError('One to two effective base positions and retraces are required.')
        if all('survey.json' in p.files for p in (base, extra)):
            prior, incoming = [check_survey(json.loads(p.files['survey.json']), p.info['registered'])
                               for p in (base, extra)]
            originals = {s['key'] for s in prior['sources'] if s['key']}
            if originals.intersection(s['key'] for s in incoming['sources']):
                raise ValueError('Both scenes contain the same scans. Please select a separate back-lapse.')
            survey = merge_survey(prior, incoming, transform)
            check_survey(survey, base.info['registered'] + extra.info['registered'])
            requested = getattr(args, 'targets', None)
            # A change witness can be a fully covered pixel. Do not invent a
            # connected hole or a recovered-ray count at that location.
            if review_frames is None:
                freeze_gaps(survey, prior, base.info['surface'], a[:2],
                            [int(i) for i in requested.split(',')] if requested else None)
        planes = preview = 0
        texture_frames = prior_atlas = None
        jpeg = base.files.pop('atlas.jpg', None)
        uv = base.files.pop('uv.bin', None)
        baseline = np.frombuffer(base.files.pop('support.bin', b''), 'u1')
        backing = base.files.pop('preview.glb', None)
        ordered = False
        if getattr(args, 'joint', False):
            from refusion import refusion

            if not survey or not fixed:
                raise ValueError('We need two seats for joint reconstruction iPhone Scan.')
            overlap = float(np.mean(cKDTree(a[0]).query(changed[0])[0] < .14))
            if overlap < .14:
                raise ValueError(RETRY)
            paths = [p.with_suffix('.fusion') for p in (args.base, args.extra)]
            if not all(p.is_file() for p in paths):
                raise ValueError('No joint reconstruction material found, please switch to regular retweets for integration.')
            dest = args.output.with_suffix('.fusion') if args.keep_inputs else None
            args.output.parent.mkdir(exist_ok=True, parents=True)
            vertices, total, planes, preview, calibrated = refusion(
                base, extra, transform, survey, paths, dest, step, report['residual'], progress,
                incoming=changed if overlap >= .4 and report['residual'] <= .065 else None,
            )
            if step <= .025:
                texture_frames = calibrated
            report.update(joint=True, triangles=total)
            added = max(0, total - len(a[1]))
            base.files['room.glb'] = (base.path / 'room.glb').read_bytes()
        else:
            support = None
            keep = np.ones(len(a[1]), bool)
            if (survey and fixed and report['residual'] <= .065
                    and report['inliers'] >= 64 and report['views'] >= 8):
                from seam_fusion import lens_keep, measured_patches

                support = np.frombuffer(extra.files.get('support.bin', b''), 'u1')
                before = list(cameras(prior['cameras']))
                after = list(cameras(incoming['cameras'], transform))
                distances = cKDTree(a[0]).query(changed[0])[0]
                overlap = float(np.mean(distances < .14))
                ordered = bool(overlap >= .4 and len(baseline) == len(a[0]) and len(support) == len(b[0])
                           and support.max() <= 2 and baseline.max() <= 2 and support.any() and baseline.any())
                progress(42, 'Check the conflict near the camera. Keep the perimeter')
                if ordered:
                    if base.info['method'] == 'motion':
                        keep = lens_keep(a[0], a[1], after)
                    if extra.info['method'] == 'motion':
                        changed = (changed[0], b[1][lens_keep(changed[0], b[1], before)], b[2])
                    progress(48, 'Reconcile gaps and barriers by location, filter surfaces connected to base maps')
                    patches = measured_patches((a[0], a[1][keep]), changed, before, after,
                                               support, distances, inside(changed[0], base.data['size']))
                    report.update(checked=True, removedTriangles=int((~keep).sum()))
            primary = a[1][keep]
            if not ordered:
                if 'revisit' in report:
                    raise ValueError('Lack of re-readable surface observations, two separate scenes retained.')
                if support is not None:
                    # Legacy packages lack a reliable corner support map.
                    if base.info['method'] == 'motion':
                        primary = clear_lens_conflicts(a[0], a[1], after)
                    if extra.info['method'] == 'motion':
                        changed = (changed[0], clear_lens_conflicts(changed[0], b[1], before), b[2])
                patches, overlap = supplement(a[0], changed, step, base.data['size'], support)
                if jpeg and uv:
                    prior_atlas = (a[0], a[1], jpeg, uv)
            progress(62, 'Keep the basechart and add an uncovered surface')
            output = root / 'mesh'
            output.mkdir()
            vertices = np.vstack((a[0], patches[0]))
            faces = np.vstack((primary, patches[1] + len(a[0])))
            colors = np.vstack((a[2], patches[2]))
            if len(primary) != len(a[1]):
                kept, indices = np.unique(faces.ravel(), return_inverse=True)
                vertices, colors = vertices[kept], colors[kept]
                faces = indices.reshape(-1, 3)
            added = len(patches[1])
            base.files['room.glb'] = pack_linear(output, 'room.glb', (vertices, faces, colors), ordered)
            if ordered and backing:
                from seam_fusion import remaining_preview

                progress(66, 'Remove the estimated supplement to block the actual surface')
                remaining = remaining_preview(decode_glb(backing), (vertices, faces), patches, before, after)
                if remaining:
                    base.files['preview.glb'] = pack_linear(output, 'preview.glb', remaining, True)
                    preview = len(remaining[1])
                    planes = base.info.get('surface', {}).get('planes', 0)
        original = base.info.pop('surface', {})
        if survey:
            progress(74, 'Recheck FOV coverage along the base chart and camera position')
            quality, additions = inspect_glb(base.files['room.glb'], survey, prior, review_frames=review_frames,
                                             texture_frames=texture_frames, prior_atlas=prior_atlas)
            if ordered and jpeg and uv:
                from texture import MAX_FACES

                if len(uv) != len(keep)*12 or len(faces) > MAX_FACES:
                    raise ValueError('A base chart is not matched to the triangle or exceeds the capacity. Please retweet the partition.')
                mapped = np.frombuffer(uv, 'u1').reshape(-1, 12)[keep].tobytes()
                additions.update({'atlas.jpg': jpeg, 'uv.bin': mapped + bytes(12*added)})
            if (ordered or prior_atlas) and original.get('texture') and 'uv.bin' in additions:
                retained = np.frombuffer(additions['uv.bin'], '<u2').reshape(-1, 6)
                quality['texture'] = dict(original['texture'], triangles=len(retained),
                                          photographed=int(np.count_nonzero(retained[:, 0])))
            if preview and 'overview' in original:
                quality['overview'] = original['overview']
            base.files.update(additions)
            base.info['surface'] = dict(quality, planes=planes, previewTriangles=preview)
        else:
            base.files.pop('survey.json', None)
        progress(80, 'Merge objects, collect paths and positioning features')
        features = base.data['features']
        if sum(features['counts']) + sum(extra.index.counts) > 260000:
            raise ValueError('The consolidated index of location is too large and it is recommended that the room be split.')
        xyz = transform.transform(extra.index.xyz)
        geometry = cKDTree(vertices)
        keep = inside(xyz, base.data['size']) & (geometry.query(xyz)[0] < 0.125)
        starts = np.cumsum([0, *extra.index.counts[:-1]])
        counts = np.add.reduceat(keep.astype('i'), starts)
        keep &= np.repeat(counts >= 12, extra.index.counts)
        extra_index = Index(xyz[keep], extra.index.desc[keep], counts[counts >= 12].tolist())
        features['counts'] += extra_index.counts
        base.files['features.bin'] += extra_index.encode()
        report.update(
            overlap=round(overlap, 3),
            addedTriangles=added,
            addedObjects=append_labels(base, extra, transform, geometry),
            base=base.data['name'][:48],
            extra=extra.data['name'][:48],
            extraFrames=extra.info['used'],
        )
        supplemental = base.data.setdefault('supplementalPaths', [])
        for path in [extra.data.get('trajectory', []), *extra.data.get('supplementalPaths', [])]:
            if path:
                supplemental.append(transform.transform(path).round(4).tolist())
        paths = [p for p in [base.data.get('trajectory', []), *supplemental] if p]
        if len(paths) > 12:
            raise ValueError('Several paths have been merged so far. Please map the room partition.')
        info = base.info
        info['extension'] = report
        info.pop('walk', None)  # Single-run selection counts belong to the standalone archive.
        info.update(features=sum(features['counts']), objects=len(base.data['objects']))
        for key in ['used', 'registered', 'extracted', 'sensorFrames']:
            info[key] += extra.info[key]
        base.data.update(
            frameCount=info['used'],
            name=args.name.strip()[:48] or 'The back of the shoot',
            source=('Joint reconstruction · ' if report.get('joint') else 'Merge scans · ') + ('Video estimation' if info['input'] == 'video' else 'Continue bottom scale'),
        )
        base.files['scene.json'] = json.dumps(base.data, ensure_ascii=False, indent=2).encode()
        if 'LICENSE.txt' in extra.files:
            license_text = extra.files['LICENSE.txt']
            if license_text not in base.files.get('LICENSE.txt', b''):
                base.files['LICENSE.txt'] = (
                    base.files.get('LICENSE.txt', b'') + b'\n' + license_text
                ).strip() + b'\n'
        if sum(map(len, base.files.values())) > 125 * 1024**2:
            raise ValueError('The scene is too big. Please rebuild the area.')
        progress(93, 'Saves the results of the catch as a new scene')
        args.output.parent.mkdir(exist_ok=True, parents=True)
        partial = args.output.with_suffix('.zip.part')
        with ZipFile(partial, 'w', ZIP_DEFLATED) as z:
            for name, payload in sorted(base.files.items()):
                z.writestr(name, payload)
        partial.replace(args.output)
        print('REPORT ' + json.dumps(info, ensure_ascii=False), flush=True)
        progress(100, 'Recoupled')


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
    parser = argparse.ArgumentParser()
    parser.add_argument('--base', type=Path, required=True)
    parser.add_argument('--extra', type=Path, required=True)
    parser.add_argument('--joint', action='store_true')
    targets = parser.add_mutually_exclusive_group()
    targets.add_argument('--review-frames', help='Review of surface changes and separation by frame comma')
    targets.add_argument('--targets', help='Only recapturing the original target, separated by a comma on a frame')
    parser.add_argument('--keep-inputs', action='store_true')
    parser.add_argument('--name', default='The back of the shoot')
    parser.add_argument('--output', type=Path, required=True)
    try:
        options = parser.parse_args()
        if options.output.resolve() in (options.base.resolve(), options.extra.resolve()):
            raise ValueError('Output cannot overwrite any original scene.')
        build(options)
    except (
        ValueError,
        KeyError,
        RuntimeError,
        BadZipFile,
        OSError,
        TypeError,
        subprocess.CalledProcessError,
    ) as exc:
        print('FAILED ' + str(exc)[:260], file=sys.stderr)
        sys.exit(1)
