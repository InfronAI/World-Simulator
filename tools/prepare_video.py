"""Reproduce the public, video-only example and register it for scoring.

The test photos and reference map are only opened AFTER the video reconstruction.
They never contribute to the reconstructed surfaces, landmarks or descriptors.
"""

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from hashlib import sha256
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

import cv2
import numpy as np
from alignment import Index, estimate, fit, matched_points
from sunroom import frames

ROOT = Path(__file__).resolve().parents[1]
ROOM = ROOT / 'public/scenes/sunroom'
NOTICE = """Apple ARKitScenes, validation visit 468267. See LICENSE.txt.
635 color frames from 47331262 were encoded as a synthetic 42.3 s H.264 video.
Camera height input: 1.57 m. Reconstruction was performed on the video alone.
No reference poses, sensor depth, labels or reference mesh were used.
Three localization queries from 47331265 were added after reconstruction.
"""


def video(source, folder, path):
    views = frames(source, '47331262')
    if len(views) != 635:
        raise ValueError('Expected all 635 primary frames')
    intermediate = folder / 'rgb.mp4'
    writer = cv2.VideoWriter(str(intermediate), cv2.VideoWriter_fourcc(*'mp4v'), 15, (512, 384))
    if not writer.isOpened():
        raise ValueError('OpenCV video writer unavailable')
    try:
        for frame in views:
            image = cv2.imread(str(frame['rgb']))
            writer.write(cv2.resize(image, (512, 384), interpolation=cv2.INTER_CUBIC))
    finally:
        writer.release()
    subprocess.run(
        [
            'ffmpeg',
            '-loglevel',
            'error',
            '-y',
            '-i',
            intermediate,
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '21',
            '-pix_fmt',
            'yuv420p',
            '-movflags',
            '+faststart',
            path,
        ],
        check=True,
    )


def registration(base, test):
    # Hold the camera correspondences, weights and rotation constant. If each
    # fit picked its own inliers, a scale change could also shift the origin.
    source, target, _, _ = matched_points(base, test)
    tolerance = 0.16
    _, valid, residual = estimate(source, target, False, tolerance)
    weights = (1 - (residual[valid] / tolerance) ** 2) ** 2
    a, b = source[valid], target[valid]

    def measure(fixed):
        transform = fit(a, b, fixed, weights)
        errors = np.linalg.norm(transform.transform(a) - b, axis=1)
        return {
            'matches': len(source),
            'commonInliers': len(a),
            'residual': round(float(np.median(errors)), 5),
            'scale': round(transform.scale, 7),
            'yaw': round(transform.angle, 7),
            'shift': transform.translation.round(7).tolist(),
        }

    return {'rigid': measure(True), 'similarity': measure(False)}


def package(raw, output):
    with ZipFile(raw) as z:
        data = {entry: z.read(entry) for entry in z.namelist()}
    scene = json.loads(data['scene.json'])
    if scene['capture']['input'] != 'video' or scene.get('workspace') or scene['capture'].get('extension'):
        raise ValueError('Expected the original video reconstruction')
    primary = json.loads((ROOM / 'scene.json').read_bytes())
    scene['name'] = 'Sunroom · Video reconstruction'
    scene['source'] = 'ARKitScenes · 47331262 · Video estimation'
    scene['capture']['referenceScan'] = '47331262'
    scene['queries'] = primary['queries']
    for item in scene['queries']:
        data[item['image']] = (ROOM / item['image']).read_bytes()
    data['LICENSE.txt'] = (ROOM / 'LICENSE.txt').read_bytes()
    data['SOURCE.txt'] = NOTICE.encode()
    data['scene.json'] = json.dumps(scene, ensure_ascii=False, indent=2).encode()
    # External scoring metadata stays outside the delivered scene.
    reference = (ROOM / 'features.bin').read_bytes()
    base = Index.read(reference, primary['features']['counts'])
    test = Index.read(data['features.bin'], scene['features']['counts'])
    report = {
        'videoIndex': sha256(data['features.bin']).hexdigest(),
        'referenceIndex': sha256(reference).hexdigest(),
        **registration(base, test),
    }
    with ZipFile(output / 'room-video.zip', 'w', ZIP_DEFLATED) as z:
        for key, payload in sorted(data.items()):
            z.writestr(key, payload)
    (output / 'video-registration.json').write_text(json.dumps(report, indent=2) + '\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path, help='Extracted ARKitScenes directory')
    parser.add_argument('--output', type=Path, default=ROOT / '.cache/video-example')
    args = parser.parse_args()
    cv2.setNumThreads(3)
    args.output.mkdir(exist_ok=True, parents=True)
    clip = args.output / 'room.mp4'
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        raw = folder / 'reconstruction.zip'
        video(args.source, folder, clip)
        subprocess.run(
            [
                sys.executable,
                ROOT / 'tools/reconstruct.py',
                '--movie',
                clip,
                '--height',
                '1.57',
                '--output',
                raw,
            ],
            check=True,
        )
        package(raw, args.output)
    shutil.copyfile(ROOM / 'LICENSE.txt', args.output / 'LICENSE.txt')
    (args.output / 'SOURCE.txt').write_text(NOTICE)
    print(args.output)


if __name__ == '__main__':
    main()
