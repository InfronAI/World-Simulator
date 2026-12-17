"""Evaluate monocular depth against measurements withheld from reconstruction."""

import argparse
import contextlib
import json
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile

import cv2
import numpy as np
from reconstruct import resolve_depths, starter
from sunroom import frames as synchronized_frames


def load_sample(folder):
    frames = starter(folder)
    archive = Path(__file__).resolve().parents[1] / 'src/guide/data/room-starter.zip'
    prefix = 'room-starter/capture/'
    with ZipFile(archive) as z:
        refs = json.loads(z.read(prefix + 'capture.json'))['frames']
        depth = [cv2.imdecode(np.frombuffer(z.read(prefix + f['depth']), 'u1'), -1) for f in refs]
    return frames, depth


def evaluate(frames, measured):
    """Compare the common pixels in matching original image orientations."""
    images = [cv2.imread(str(f['rgb']), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION) for f in frames]
    if not frames or any(
        im is None or d is None or im.shape[:2] != d.shape for im, d in zip(images, measured)
    ):
        raise ValueError('No corresponding synchronised image and millimetre depth map found.')
    with contextlib.redirect_stdout(sys.stderr):
        predicted, stats = resolve_depths(frames, images, [None] * len(images))
    errors, samples = [], []
    for prediction, mm in zip(predicted, measured):
        if prediction is None or np.mean(prediction > 0.18) < 0.07:
            continue
        reference = mm * 0.001
        valid = (reference > 0.2) & (prediction > 0.2)
        if valid.sum() < 10:
            continue
        delta = np.abs(reference[valid] - prediction[valid])
        samples.append(
            [valid.mean(), np.median(delta), np.median(delta / reference[valid]), np.mean(delta < 0.1)]
        )
        errors.append(delta)
    if not errors:
        raise ValueError('No comparable depth pixels.')
    coverage, err, rel, within = np.median(samples, axis=0)
    all_errors = np.concatenate(errors)
    return dict(
        input=len(frames),
        fitted=stats['fitted'],
        evaluated=len(errors),
        commonPixels=len(all_errors),
        medianFrameCoverage=round(float(coverage), 4),
        medianFrameErrorMeters=round(float(err), 4),
        medianFrameRelativeError=round(float(rel), 4),
        medianFrameWithin10cm=round(float(within), 4),
        pixelErrorP90Meters=round(float(np.percentile(all_errors, 90)), 4),
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, help='Optional ARKitScenes root with synchronized lowres data')
    parser.add_argument('--scan', default='47331265')
    parser.add_argument('--stride', type=int, default=5)
    args = parser.parse_args()
    cv2.setNumThreads(3)
    with tempfile.TemporaryDirectory() as tmp:
        if args.source:
            if not args.scan.isdigit() or args.stride < 1:
                parser.error('Required numbering and positive integer sampling steps.')
            truth = synchronized_frames(args.source, args.scan)[:: args.stride]
            views = [{k: f[k] for k in ('rgb', 'intrinsics', 'cameraToWorld')} for f in truth]
            refs = [cv2.imread(str(f['depth']), -1) for f in truth]
        else:
            views, refs = load_sample(Path(tmp))
        print(json.dumps(evaluate(views, refs), ensure_ascii=False, indent=2))
