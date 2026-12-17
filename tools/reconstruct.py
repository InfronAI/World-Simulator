"""Create a local World Simulator scene from iPhone frames, a Files ZIP or video."""

import argparse
import json
import signal
import sys
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

import cv2
import numpy as np
from build_scene import build
from multiview import matching_views, sweep
from phone import pull
from room_vision import (
    consensus,
    fit_depth,
    inverse_depth,
    model,
    neighbours,
    propagate,
    ray_map,
    triangulate,
)
from scan_input import prepare, read_scan, unpack
from scan_surfaces import ScanRecovery, constrain_depth, expand_bounds, surface_anchors
from survey import camera_rows, inspect_glb, source_key
from video_capture import decode_movie, run_mapping, trajectory


def progress(percent, title):
    print('WS ' + json.dumps(dict(percent=int(percent), text=title), ensure_ascii=False), flush=True)


def starter(base):
    """Read only RGB + camera poses from our teaching set, withholding recorded depth and labels."""
    archive = Path(__file__).resolve().parents[1] / 'src/guide/data/room-starter.zip'
    prefix = 'room-starter/capture/'
    with ZipFile(archive) as z:
        metadata = json.loads(z.read(prefix + 'capture.json'))
        frames = []
        (base / 'LICENSE.txt').write_bytes(z.read(prefix + 'LICENSE.txt'))
        for i, f in enumerate(metadata['frames']):
            frame = base / f'{i:04}.png'
            frame.write_bytes(z.read(prefix + f['rgb']))
            frames.append(
                dict(rgb=frame, intrinsics=f['intrinsics'], cameraToWorld=np.array(f['cameraToWorld']))
            )
    return frames


def resolve_depths(frames, images, sensors, surfaces=(), *, report=progress):
    count = len(frames)
    measured = sum(s is not None for s in sensors)
    if measured >= 0.8 * count:
        return sensors, {'sensorFrames': measured, 'method': 'lidar'}
    report(29, 'Matching adjacent angles, triangulation features')
    pairs = neighbours(frames)
    others = [[] for _ in frames]
    for i, j in pairs:
        others[i].append(j)
        others[j].append(i)
    anchors = triangulate(frames, pairs, images)
    report(31, 'Check texture and vision differences in overlapping images')
    views = matching_views(frames, images)
    corners = [sweep(views, i, near) for i, near in enumerate(others)]
    recovered = propagate(frames, images, corners)
    del views, corners
    network = model('depth')
    estimated, inliers = [], []
    for i, (im, pts, sensor) in enumerate(zip(images, anchors, sensors)):
        if i % 3 == 0:
            report(32 + 28 * i / count, f'Estimated depth · {i + 1} / {count}')
        fitted = None
        if sensor is None and len(pts) + len(recovered[i]) >= 12:
            relative = inverse_depth(network, im)
            fitted = fit_depth(relative, np.vstack((pts, recovered[i])))
            if fitted is None and len(pts) >= 12:
                fitted = fit_depth(relative, pts)
        if fitted is not None:
            depth, matches, _ = fitted
            inliers.append(matches)
            estimated.append(depth)
        else:
            estimated.append(sensor)
    del network, anchors, recovered
    report(60, 'Check depth consistency to remove conflict surfaces')
    result = []
    for i, sensor in enumerate(sensors):
        if sensor is not None:
            result.append(sensor)
            continue
        checked = consensus(i, frames, estimated, others)
        result.append(constrain_depth(frames[i], checked, estimated[i], surfaces))
    return result, dict(
        sensorFrames=measured,
        method='motion',
        fitted=len(inliers),
        medianAnchors=int(np.median(inliers)) if inliers else 0,
    )


def align_room(frames, depths, planes, recover=False):
    """Set a robust floor height and center the projected room in XZ."""
    samples = []
    for frame, depth in zip(frames, depths):
        h, w = depth.shape
        points = ray_map(frame, h, w)[::8, ::8] * depth[::8, ::8, None]
        camera = frame['cameraToWorld']
        xyz = points[points[..., 2] > 0.18] @ camera[:3, :3].T + camera[:3, 3]
        samples.append(xyz)
    xyz = np.vstack(samples)
    camera_centers = np.array([f['cameraToWorld'][:3, 3] for f in frames])
    cy = np.median(camera_centers[:, 1])
    floor_candidates = []
    for surface in planes:
        if surface.get('kind') != 'floor':
            continue
        points = np.asarray(surface.get('boundary', []), float)
        if len(points) >= 3 and np.isfinite(points).all():
            y = np.median(points[:, 1])
            if 0.35 < cy - y < 2.5:
                floor_candidates.append(y)
    if floor_candidates:
        floor, floor_source = float(np.median(floor_candidates)), 'arkit'
    else:
        heights = xyz[:, 1]
        # Estimate a low horizontal peak without turning a solitary outlier into a floor.
        base = np.percentile(heights, 2)
        heights = heights[(heights >= base - 0.09) & (heights < min(base + 0.25, cy - 0.4))]
        if len(heights) > 50:
            hist, bounds = np.histogram(heights, bins=np.arange(base - 0.10, base + 0.31, 0.035))
            peak = bounds[hist.argmax()] + 0.0175
            floor, floor_source = float(np.median(heights[abs(heights - peak) < 0.06])), 'surface'
        else:
            floor, floor_source = float(cy - 1.4), 'estimate'
    xz = xyz[:, [0, 2]]
    low, high = np.percentile(xz, [0.75, 99.25], axis=0)
    height = np.clip(np.percentile(xyz[:, 1], 96.5) - floor - 0.04, 1.85, 2.7)
    if recover:
        low, high, height = expand_bounds(low, high, xyz, height, floor)
    low = np.minimum(low, camera_centers[:, [0, 2]].min(axis=0) - 0.25)
    high = np.maximum(high, camera_centers[:, [0, 2]].max(axis=0) + 0.25)
    span = np.maximum(high - low + 0.10, [1.3, 1.3])
    if not np.isfinite(span).all() or np.max(span) > 35:
        raise ValueError('Camera trajectory anomaly. Please shorten the scan range and avoid moving fast.')
    center = (low + high) / 2
    shift = np.array([center[0], floor, center[1]])
    height = max(height, np.percentile(camera_centers[:, 1], 95) - floor + 0.12)
    for f in frames:
        f['cameraToWorld'][:3, 3] -= shift
    return np.round([span[0], height, span[1]], 3).tolist(), floor_source, shift


def walk_frames(frames, images, sensors):
    """Rank close exposures together. Retain distinct angles and all source frame numbers."""
    scores = []
    for image, sensor in zip(images, sensors):
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        visible = np.mean((gray > 14) & (gray < 249))
        detail = float(cv2.Laplacian(cv2.GaussianBlur(gray, (3, 3), .65), cv2.CV_32F).var())
        depth = 0 if sensor is None else np.mean((sensor > .18) & (sensor < 5.5))
        # Keep textureless surfaces when the device actually measured depth.
        if depth < .07 and (visible < .11 or detail < 1.4):
            scores.append(0.)
        else:
            scores.append(float(visible * np.log1p(detail) + 5 * depth))
    poses = np.array([frame['cameraToWorld'] for frame in frames])
    chosen = []
    for i in np.argsort(-np.asarray(scores), kind='stable'):
        if scores[i] <= 0:
            break
        if chosen:
            others = poses[chosen]
            distance = np.linalg.norm(others[:, :3, 3] - poses[i, :3, 3], axis=1)
            overlap = others[:, :3, 2] @ poses[i, :3, 2]
            roll = others[:, :3, 1] @ poses[i, :3, 1]
            if np.any((distance < .072) & (overlap > .993) & (roll > .985)):
                continue
        chosen.append(int(i))
    invalid = scores.count(0.)
    if len(chosen) < 8:
        raise ValueError('It’s too clear and it’s very small in different locations. Turn on the lights, hold on to your cell phone, and walk slowly in the room.')
    return sorted(chosen), dict(selected=len(chosen), rejected=invalid, duplicates=len(frames)-invalid-len(chosen))


def walk_depths(frames, images, sensors, surfaces, report=progress):
    report(27, 'Free scan · More clarity, exposure, and duplicate position')
    indices, stats = walk_frames(frames, images, sensors)
    report(28, f'from {len(frames)} A screen selection {len(indices)} Chang, the overlap area matching different locations')
    subset = [[items[i] for i in indices] for items in (frames, images, sensors)]
    depths, method = resolve_depths(*subset, surfaces, report=report)
    # The survey, photo requests, and repeat measurements use the full sequence.
    # Only depth inference / fusion operate on selected exposures.
    ordered = [None] * len(frames)
    for i, depth in zip(indices, depths):
        ordered[i] = depth
    return ordered, {**method, 'walk': stats}


def assemble(frames, planes, base, name, source, info, voxel, output, annotations=True, scan_key="", keep_inputs=False, walk=False):
    progress(26, 'Correct camera direction and resolution')
    recover = info['input'] == 'arkit'
    if recover and voxel <= .025:
        from texture_detail import Photo

        for frame in frames:
            frame['original'] = Photo.from_frame(frame)
    images, sensors = prepare(frames)
    surfaces = surface_anchors(planes) if recover else []
    solve = walk_depths if walk and recover else resolve_depths
    depths, method = solve(frames, images, sensors, surfaces)
    keep = [i for i, d in enumerate(depths) if d is not None and np.mean(d > 0.18) >= 0.07]
    if len(keep) < max(6, len(frames) * 0.20):
        raise ValueError(
            'Insufficient reliable depth coverage. Please increase the horizontal movement so that the door and table corners continue to appear in the adjacent image, avoiding mirrors and white walls.'
        )
    info.update(method)
    info['registered'] = len(frames)
    if recover:
        views = [(f['cameraToWorld'].copy(), f['intrinsics'], im.shape[:2]) for f, im in zip(frames, images)]
    images = [images[i] for i in keep]
    frames = [frames[i] for i in keep]
    depths = [depths[i] for i in keep]
    progress(65, 'Determine the boundaries of the room and the height of the ground')
    size, floor, origin = align_room(frames, depths, planes, recover)
    info.update(
        used=len(frames),
        floor=floor,
        voxel=voxel,
        origin=origin.round(5).tolist(),
        medianValidFraction=round(float(np.median([np.mean(d > 0.18) for d in depths])), 3),
    )
    inputs = base / 'calibrated'
    inputs.mkdir(exist_ok=True)
    for i, (frame, rgb, depth) in enumerate(zip(frames, images, depths)):
        frame.update(rgb=inputs / f'rgb{i}.png', depth=inputs / f'd{i}.png')
        mm = np.where(np.isfinite(depth) & (depth > 0.15) & (depth < 5.5), depth, 0)
        if not cv2.imwrite(str(frame['rgb']), rgb) or not cv2.imwrite(
            str(frame['depth']), np.rint(mm * 1000).astype('uint16')
        ):
            raise ValueError('Failed to save temporary data. Please check storage space.')
    if annotations:
        progress(70, 'Identify furniture, merge multi-view labels')
        from semantics import annotate

        objects = annotate(frames, images, depths, size)
    else:
        objects = []
    info['objects'] = len(objects)
    scene = dict(name=name, size=size, frames=frames, source=source, objects=objects, queries=[])
    recovery = None
    if recover:
        for pose, _, _ in views:
            pose[:3, 3] -= origin
        recovery = ScanRecovery(
            planes=[s.shifted(origin) for s in surfaces],
            views=views,
            depths=depths,
            floor=floor,
            motion=method['method'] == 'motion',
        )
    if info['input'] == 'sample':
        scene['license'] = base / 'LICENSE.txt'
    path = base / 'scene'
    progress(80, f'Integration {len(frames)} Frames to generate colour grids and positioning indexes')
    report = build(scene, path, voxel=voxel, recovery=recovery)
    manifest = path / 'scene.json'
    data = json.loads(manifest.read_text())
    if report is not None:
        progress(93, 'Analysis 36 Field of view coverage and change of position in one direction')
        survey = dict(cameras=camera_rows(views), sources=[dict(key=scan_key, count=len(views))])
        quality, files = inspect_glb((path / 'room.glb').read_bytes(), survey,
                                    texture_frames=frames if voxel <= .025 else None)
        for filename, content in files.items():
            (path / filename).write_bytes(content)
        info['surface'] = {**report, **quality}
        if keep_inputs:
            from refusion import write_inputs

            output.parent.mkdir(exist_ok=True, parents=True)
            write_inputs(output.with_suffix('.fusion'), frames, keep, recovery.planes, survey)
    data['features']['aspect'] = round(images[0].shape[1] / images[0].shape[0], 6)
    # Preserve the local coordinates of the camera that started the scan.
    info['start'] = frames[0]['cameraToWorld'][:3, 3].round(4).tolist()
    data['trajectory'] = [f['cameraToWorld'][:3, 3].round(4).tolist() for f in frames]
    for item, original in zip(data['objects'], objects):
        if recover:
            item['cameraFrame'] = keep[original['frame']] + 1
        item.update(
            confidence=original['confidence'],
            views=original['views'],
            inferred=True,
            imageBox=original['imageBox'],
        )
    info['features'] = sum(data['features']['counts'])
    data['capture'] = info
    cover = images[objects[0]['frame'] if objects else len(images) // 2]
    h, w = cover.shape[:2]
    if not cv2.imwrite(
        str(path / 'cover.jpg'), cv2.resize(cover, (224, round(224 * h / w))), [cv2.IMWRITE_JPEG_QUALITY, 85]
    ):
        raise ValueError('Could not write scenario preview.')
    manifest.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    progress(96, 'Packing scene and quality report')
    output.parent.mkdir(exist_ok=True, parents=True)
    partial = output.with_suffix('.zip.part')
    with ZipFile(partial, 'w', ZIP_DEFLATED) as z:
        for f in sorted(path.rglob('*')):
            if f.is_file():
                z.write(f, f.relative_to(path))
    partial.replace(output)
    print('REPORT ' + json.dumps(info, ensure_ascii=False), flush=True)
    progress(100, 'Map complete')


def main(args):
    cv2.setNumThreads(3)
    if not 0.5 <= args.height <= 2.5:
        raise ValueError('The lens should be at altitude 0.5 to 2.5 Between rice and rice.')
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        progress(3, 'Read Collecting Data')
        manifest = {}
        if args.sample:
            frames = starter(base)
            info = dict(extracted=len(frames), referenceScan='47331262')
            source, planes = 'ARKitScenes · Colour charts and slots only', []
        elif args.movie:
            folder = base / 'frames'
            stamps = decode_movie(args.movie, folder)
            progress(10, f'I took it from the video {len(stamps)} Frame, matching position')
            result = run_mapping(folder, base)
            frames, info = trajectory(result, folder, stamps, args.height)
            source, planes = 'Video reconstruction · Estimated scale', []
            del result
        else:
            if args.phone:
                progress(7, 'Pass USB Read Selected Scan')
                folder = pull(args.phone, base / 'capture')
            elif args.archive:
                folder = unpack(args.archive, base / 'capture')
            else:
                folder = args.scan
            frames, planes = read_scan(folder)
            manifest = json.loads((folder / 'scan.json').read_text())
            lidar = any('depth' in f for f in frames)
            source = 'iPhone · ' + ('LiDAR' if lidar else 'Multi-view depth')
            info = dict(extracted=len(frames))
        info['input'] = 'sample' if args.sample else 'video' if args.movie else 'arkit'
        assemble(
            frames,
            planes,
            base,
            args.name.strip()[:48] or 'New room',
            source,
            info,
            args.voxel,
            args.output,
            not args.no_labels,
            source_key(manifest.get('id')),
            args.keep_inputs, walk=manifest.get('captureMode') == 'walk',
        )


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(130))
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--phone', help='UUID of a completed scan')
    group.add_argument('--sample', action='store_true', help='Test with built-in RGB images and poses')
    group.add_argument('--movie', type=Path)
    group.add_argument('--scan', type=Path)
    group.add_argument('--archive', type=Path)
    parser.add_argument('--name', default='My room')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--voxel', type=float, choices=[0.025, 0.035, 0.05], default=0.035)
    parser.add_argument('--height', type=float, default=1.4)
    parser.add_argument('--no-labels', action='store_true')
    parser.add_argument('--keep-inputs', action='store_true')
    try:
        main(parser.parse_args())
    except (ValueError, RuntimeError, BadZipFile, KeyError, OSError, TypeError) as error:
        print('FAILED ' + str(error)[:260], file=sys.stderr)
        sys.exit(1)
