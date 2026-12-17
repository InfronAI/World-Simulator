"""Pass a public RGB sequence through the iOS writer and Mac importer, without a phone."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile, is_zipfile

import cv2
import numpy as np
from phone import scan_summary
from scan_input import read_scan, unpack

ROOT = Path(__file__).resolve().parents[1]


def fixture(folder):
    prefix = 'room-starter/capture/'
    views = []
    with ZipFile(ROOT / 'src/guide/data/room-starter.zip') as z:
        records = json.loads(z.read(prefix + 'capture.json'))['frames']
        for i, sample in enumerate(records):
            color = f'{i}.png'
            (folder / color).write_bytes(z.read(prefix + sample['rgb']))
            camera = np.asarray(sample['cameraToWorld']) @ np.diag([1, -1, -1, 1])
            views.append(dict(rgb=color, intrinsics=sample['intrinsics'], camera=camera.tolist()))
    (folder / 'input.json').write_text(json.dumps(views))
    return records


def simulator(name):
    data = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'devices', 'available', '-j']))
    devices = [
        d
        for runtime, group in data['devices'].items()
        if 'SimRuntime.iOS-' in runtime
        for d in group
        if 'iPhone' in d['deviceTypeIdentifier'] and (not name or name in (d['udid'], d['name']))
    ]
    if not devices:
        raise ValueError('Not available iPhone Simulator, please Xcode Installed iOS Simulator.')
    return max(devices, key=lambda d: (d['state'] == 'Booted', d['name'].endswith(' Pro')))


def run_tests(folder, device, screenshots=None):
    result = folder / 'capture.xcresult'
    files = folder / 'attachments'
    udid = device['udid']
    print('iOS Simulator · ' + device['name'], flush=True)
    try:
        subprocess.run(
            [
                'xcodebuild',
                '-quiet',
                '-project',
                'ios/WorldCapture.xcodeproj',
                '-scheme',
                'WorldCapture',
                '-configuration',
                'Debug',
                '-derivedDataPath',
                '.cache/phone/sim',
                '-resultBundlePath',
                result,
                '-destination',
                'platform=iOS Simulator,id=' + udid,
                '-parallel-testing-enabled',
                'NO',
                'CODE_SIGNING_ALLOWED=NO',
                'test',
            ],
            cwd=ROOT,
            env={**os.environ, 'TEST_RUNNER_WORLD_CAPTURE_FIXTURE': str(folder)},
            check=True,
        )
    finally:
        if device['state'] == 'Shutdown':
            subprocess.run(
                ['xcrun', 'simctl', 'shutdown', udid], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
            )
    subprocess.run(
        [
            'xcrun',
            'xcresulttool',
            'export',
            'attachments',
            '--path',
            result,
            '--output-path',
            files,
        ],
        check=True,
    )
    archives = [f for f in files.iterdir() if f.is_file() and is_zipfile(f)]
    if len(archives) != 1:
        raise ValueError('Not available iOS Exported Scan ZIP, Please check XCTest Log.')
    if screenshots:
        screenshots.mkdir(parents=True, exist_ok=True)
        shots = set()
        for record in json.loads((files / 'manifest.json').read_text()):
            for attachment in record['attachments']:
                name = attachment['suggestedHumanReadableName'].split('_')[0]
                if name.startswith('Guide') and name.isalpha():
                    shutil.copyfile(files / attachment['exportedFileName'], screenshots / (name + '.png'))
                    shots.add(name)
        if not {'GuidePortrait', 'GuideLandscape', 'GuideHold', 'GuideCompact', 'GuideReview', 'GuideUpper',
                'GuideLive', 'GuidePatchReview', 'GuideGapPhoto', 'GuidePreciseGap',
                'GuideFraming', 'GuideFramingWide', 'GuideSide', 'GuidePatchHome', 'GuidePatchLive',
                'GuidePatchSmall', 'GuidePatchWide', 'GuidePatchBright', 'GuidePatchNext',
                'GuideFindRoom', 'GuideApproach', 'GuideAngle', 'GuideWalkHome', 'GuideWalkPatch', 'GuideWalk', 'GuideWalkWide',
                'GuideWalkFind', 'GuideWalkMove', 'GuideWalkAim', 'GuideWalkTurn', 'GuideWalkSolo'} <= shots:
            raise ValueError('Missing lead view screenshot.')
        # Portrait fixture at 2x. The full strip above the separate status
        # captions must stay identical during warnings and successful matches.
        views = [cv2.imread(str(screenshots / f'GuideWalk{stage}.png')) for stage in ('Find', 'Move', 'Aim')]
        top = views[0][118:366, 24:726]
        if any(not np.array_equal(top, view[118:366, 24:726]) for view in views[1:]):
            raise ValueError('As the status of the photograph changed, the fixed reference photograph or tag changed.')
        captions = [view[366:402, 44:706] for view in views]
        if any(np.array_equal(a, b) for a, b in zip(captions, captions[1:])):
            raise ValueError('Mirrored status not updated separately.')
        print('Fixed supplemental reference chart passed · 4 locations · 3 Type Status')
    return archives[0]


def validate(archive, folder, records):
    root = unpack(archive, folder / 'capture')
    frames, _ = read_scan(root)
    if len(frames) != 64 or any('depth' in f for f in frames):
        raise ValueError('This should only contain 64 Color image and Space.')
    scan = json.loads((root / 'scan.json').read_text())
    guide = scan['guidance']
    positions = np.asarray([r['cameraToWorld'] for r in records])[:, :3, 3]
    deltas = np.diff(positions, axis=0)
    np.testing.assert_allclose(scan['pathLength'], np.linalg.norm(deltas, axis=1).sum(), atol=1e-4)
    np.testing.assert_allclose(guide['travel'], np.linalg.norm(deltas[:, [0, 2]], axis=1).sum(), atol=1e-4)
    summary = scan_summary(dict(id='test', name='', created='', method='motion', count=len(frames),
                                distance=scan['pathLength'], hasFloor=False, guidance=guide))
    if summary.get('directions') != 12 or summary.get('multiViewDirections') != 11:
        raise ValueError('Direction loop or multi-position statistics do not match the reference trajectory.')
    if summary.get('lowerSides') != 3 or summary.get('upperSides') != 0:
        raise ValueError('Ground or walltop change statistics do not match the reference trajectory.')
    print('iOS Viewing records through · 12 A chandelier · 11 Dial with multiple slots')
    errors = []
    for i, (frame, ref) in enumerate(zip(frames, records, strict=True)):
        np.testing.assert_allclose(frame['cameraToWorld'], ref['cameraToWorld'], atol=1e-6)
        np.testing.assert_allclose(frame['intrinsics'], ref['intrinsics'], atol=1e-4)
        image = cv2.imread(str(frame['rgb']))
        original = cv2.imread(str(folder / f'{i}.png'))
        if image is None or image.shape != original.shape:
            raise ValueError('Colour image size changes.')
        errors.append(float(cv2.absdiff(image, original).mean()))
    if max(errors) > 15:
        raise ValueError('JPEG Colors or spatial directions are inconsistent.')
    print(f'Check with Images via Camera Parameters · {len(frames)} frames · Maximum frame-by-frame average color difference {max(errors):.2f}/255')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--simulator', help='iOS Simulator name or identifier')
    parser.add_argument('--screenshots', type=Path, help='Save simulator guidance screenshots')
    parser.add_argument('--output', type=Path, default=ROOT / '.cache/phone/example')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        records = fixture(folder)
        archive = run_tests(folder, simulator(args.simulator), args.screenshots)
        validate(archive, folder, records)
        args.output.mkdir(parents=True, exist_ok=True)
        raw = args.output / 'scan.zip'
        shutil.copyfile(archive, raw)
        shutil.copyfile(ROOT / 'public/scenes/sunroom/LICENSE.txt', args.output / 'LICENSE.txt')
        scene = args.output / 'room.zip'
        subprocess.run(
            [
                sys.executable,
                ROOT / 'tools/reconstruct.py',
                '--archive',
                raw,
                '--output',
                scene,
                '--name',
                'Simulator Scan · Sunroom',
            ],
            check=True,
        )
        with ZipFile(scene) as z:
            report = json.loads(z.read('scene.json'))['capture']
            if not (
                report['method'] == 'motion'
                and report['sensorFrames'] == 0
                and report['used'] >= 32
                and report['features'] >= 1000
                and 0 < report['surface']['viewCoverage'] <= 1
                and ('preview.glb' in z.namelist()) == (report['surface']['previewTriangles'] > 0)
                and z.testzip() is None
            ):
                raise ValueError('The simulator’s scanner did not generate the desired multi-view model.')
        subprocess.run(['node', 'tools/evaluate_navigation.mjs', scene.resolve()], cwd=ROOT, check=True)
        print('Simulator collects packages with Mac The result of the construction is', args.output)


if __name__ == '__main__':
    main()
