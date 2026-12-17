"""Rebuild the two-pass example using only public RGB frames and poses.

No reference depth, original mesh, category labels or cross-scan alignment is
provided to the reconstruction. Each pass starts in a distinct coordinate frame.
"""

import argparse
import json
import shutil
import tempfile
from pathlib import Path

import cv2
import numpy as np
from extend_scene import build as merge
from reconstruct import assemble
from scan_input import read_scan
from sunroom import frames as synchronized_frames

ROOT = Path(__file__).resolve().parents[1]
LICENSE = ROOT / 'public/scenes/sunroom/LICENSE.txt'


def prepare(root, scan, folder, yaw, translation):
    (folder / 'rgb').mkdir(parents=True)
    source = synchronized_frames(root, scan)
    c, s = np.cos(yaw), np.sin(yaw)
    pose = np.eye(4)
    pose[:3, :3] = [[c, 0, s], [0, 1, 0], [-s, 0, c]]
    pose[:3, 3] = translation
    views = []
    for i, frame in enumerate(source[::5]):
        path = f'rgb/{i:04}.jpg'
        rgb = cv2.imread(str(frame['rgb']))
        if not cv2.imwrite(str(folder / path), rgb, [cv2.IMWRITE_JPEG_QUALITY, 95]):
            raise OSError('Could not write to practice frame.')
        views.append(
            dict(
                rgb=path,
                intrinsics=frame['intrinsics'],
                sparse=[],
                cameraToWorld=(pose @ frame['cameraToWorld']).tolist(),
            )
        )
    manifest = dict(format='world-capture-1', method='motion', frames=views, planes=[])
    (folder / 'scan.json').write_text(json.dumps(manifest))
    shutil.copyfile(LICENSE, folder / 'LICENSE.txt')
    return read_scan(folder)[0]


def reconstruct(root, scan, output, label, angle, shift):
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        frames = prepare(root, scan, folder, angle, shift)
        info = dict(input='sample', extracted=len(frames), referenceScan=scan)
        assemble(frames, [], folder, label, 'ARKitScenes · ' + scan + ' · Colours and Positions', info, 0.035, output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        'source', type=Path, help='Extracted ARKitScenes validation scans 47331262 and 47331265'
    )
    parser.add_argument('--output', type=Path, default=ROOT / '.cache/rescan')
    args = parser.parse_args()
    cv2.setNumThreads(3)
    base = args.output / 'first-pass.zip'
    extra = args.output / 'second-pass.zip'
    merged = args.output / 'room-rescan.zip'
    reconstruct(args.source, '47331262', base, 'Sunroom · First scan', 0, [0, -1.42, 0])
    reconstruct(args.source, '47331265', extra, 'Sunroom · Rescan', 1.46, [3.4, -1.25, -1.4])
    merge(argparse.Namespace(base=base, extra=extra, output=merged, name='Sunroom · Two scans'))
    print(merged)


if __name__ == '__main__':
    main()
