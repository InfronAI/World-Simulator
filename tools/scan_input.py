"""Load an exported iPhone scan and rotate intrinsics, depth and poses together."""

import json
import re
import shutil
from pathlib import Path
from zipfile import ZipFile

import cv2
import numpy as np

FILES = {'rgb': re.compile(r'rgb/[0-9]{4}\.jpg'), 'depth': re.compile(r'depth/[0-9]{4}\.u16')}


def unpack(archive, directory):
    with ZipFile(archive) as z:
        manifests = [p for p in z.namelist() if Path(p).name == 'scan.json' and not p.startswith('__MACOSX/')]
        if len(manifests) != 1:
            raise ValueError('Single scan required. Choose a World Capture ZIP. Use Open scene for an existing reconstruction.')
        root = manifests[0][: -len('scan.json')]
        total = 0
        for member in z.infolist():
            if not member.filename.startswith(root):
                continue
            name = member.filename[len(root) :]
            if name != 'scan.json' and not any(p.fullmatch(name) for p in FILES.values()):
                continue
            total += member.file_size
            if total > 750 * 1024**2 or member.file_size > 24 * 1024**2:
                raise ValueError('Scanning files beyond capacity limit.')
            path = directory / name
            path.parent.mkdir(exist_ok=True, parents=True)
            with z.open(member) as src, path.open('xb') as dest:
                shutil.copyfileobj(src, dest)
    return directory


def read_scan(root):
    path = root / 'scan.json'
    if not path.is_file() or path.stat().st_size > 24 * 1024**2:
        raise ValueError('Scan list not complete.')
    data = json.loads(path.read_text())
    if not isinstance(data, dict) or data.get('format') != 'world-capture-1':
        raise ValueError('Unknown scan format, please“World Capture”Re-export.')
    frames = data.get('frames', [])
    if not isinstance(frames, list) or len(frames) < 10:
        raise ValueError('Too few usable frames. Walk slowly and record 60 to 150 frames.')
    if len(frames) > 360:
        raise ValueError('We can’t get more than one scan 360 frames.')
    planes = data.get('planes', [])
    if not isinstance(planes, list):
        raise ValueError('Flat Info Format Error.')
    for plane in planes:
        if not isinstance(plane, dict):
            raise ValueError('Flat Info Format Error.')
        boundary = np.asarray(plane.get('boundary', []), float)
        if boundary.size and (
            boundary.ndim != 2 or boundary.shape[1] != 3 or not np.isfinite(boundary).all()
        ):
            raise ValueError('Flat boundary format error.')
    seen = set()
    for f in frames:
        if not isinstance(f, dict) or not all(key in f for key in ['rgb', 'intrinsics', 'cameraToWorld']):
            raise ValueError('Scan frame information is incomplete.')
        for name, pattern in FILES.items():
            if name not in f:
                continue
            file = f[name]
            if (
                not isinstance(file, str)
                or not pattern.fullmatch(file)
                or not (root / file).resolve().is_relative_to(root.resolve())
            ):
                raise ValueError('Scanning file path is incorrect.')
            if file in seen or not (root / file).is_file():
                raise ValueError('Scan files duplicated or missing, please re-export.')
            seen.add(file)
            f[name] = root / file
        if 'depth' in f:
            size = f.get('depthSize')
            if (
                not isinstance(size, list)
                or len(size) != 2
                or not all(type(d) is int and 0 < d <= 4096 for d in size)
                or f['depth'].stat().st_size != 2 * size[0] * size[1]
            ):
                raise ValueError('Diagram sizes and data are inconsistent.')
        k = np.asarray(f['intrinsics'], float)
        pose = np.asarray(f['cameraToWorld'], float)
        sparse = np.asarray(f.get('sparse', []), float).reshape(-1, 3)
        if (
            pose.shape != (4, 4)
            or not np.isfinite(pose).all()
            or not np.allclose(pose[3], [0, 0, 0, 1])
            or not np.isclose(np.linalg.det(pose[:3, :3]), 1, atol=0.002)
            or not np.allclose(pose[:3, :3].T @ pose[:3, :3], np.eye(3), atol=0.002)
            or k.shape != (4,)
            or not np.isfinite(k).all()
            or not np.all(k[:2] > 0)
            or len(sparse) > 5000
            or not np.isfinite(sparse).all()
        ):
            raise ValueError('We’ve got an abnormal camera parameter. Check the scan list.')
        f.update(cameraToWorld=pose, sparse=sparse)
    positions = np.array([f['cameraToWorld'][:3, 3] for f in frames])
    if np.ptp(positions, axis=0).max() < 0.17 and data.get('method') != 'lidar':
        raise ValueError('Insufficient parallax. Move at least one meter horizontally while recording.')
    return frames, planes


def upright_turns(pose):
    # Pick the 90-degree rotation whose vertical points most nearly down.
    right, down = pose[1, 0], pose[1, 1]
    # After a clockwise turn, down in the rotated image = right in the source.
    return int(np.argmax([-down, -right, down, right]))


def scaled_camera(k, w, h):
    scale = min(1.0, 560 / max(h, w))
    nh, nw = round(h * scale), round(w * scale)
    fx, fy, cx, cy = k
    return [fx * nw / w, fy * nh / h, (cx + .5) * nw / w - .5, (cy + .5) * nh / h - .5], nw, nh


def upright_camera(k, pose, w, h):
    pose = pose.copy()
    fx, fy, cx, cy = k
    for _ in range(upright_turns(pose)):  # clockwise
        fx, fy, cx, cy = fy, fx, h - 1 - cy, cx
        pose[:, [0, 1]] = pose[:, [1, 0]] * [-1, 1]
        h, w = w, h
    return pose, [fx, fy, cx, cy], (h, w)


def orient(rgb, depth, k, pose):
    turns = upright_turns(pose)
    if turns == 0:
        return rgb, depth, k, pose
    pose, k, _ = upright_camera(k, pose, *rgb.shape[:2][::-1])
    return (
        np.ascontiguousarray(np.rot90(rgb, -turns)),
        np.ascontiguousarray(np.rot90(depth, -turns)) if depth is not None else None,
        k,
        pose,
    )


def prepare(frames):
    images, sensors = [], []
    for f in frames:
        im = cv2.imread(str(f['rgb']), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
        if im is None or max(im.shape) > 3000 or min(im.shape[:2]) < 120:
            raise ValueError('Can not get folder s Question.')
        h, w = im.shape[:2]
        k, nw, nh = scaled_camera(f['intrinsics'], w, h)
        depth = None
        if 'depth' in f:
            dw, dh = map(int, f['depthSize'])
            if not (1 <= dw <= 4096 and 1 <= dh <= 4096):
                raise ValueError('The depth chart resolution is invalid.')
            depth = np.fromfile(f['depth'], '<u2').reshape(dh, dw)
            depth = cv2.resize(depth, (nw, nh), interpolation=cv2.INTER_NEAREST).astype('f') * 0.001
        rgb = cv2.resize(im, (nw, nh), interpolation=cv2.INTER_AREA)
        rgb, depth, k, pose = orient(rgb, depth, k, f['cameraToWorld'])
        f.update(intrinsics=k, cameraToWorld=pose)
        images.append(rgb)
        sensors.append(depth)
    return images, sensors
