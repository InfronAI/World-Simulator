"""Local reconstruction regressions. No connected device, download or private data."""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import cv2
import numpy as np
import phone
import pair_wifi
from alignment import Alignment, Index, align, align_revisit, estimate
from extend_scene import clear_lens_conflicts, supplement
from multiview import matching_views, sweep
from prepare_video import registration
from reconstruct import align_room, resolve_depths, walk_depths, walk_frames
from room_vision import consensus, fit_depth, neighbours, ray_map
from scan_input import orient, prepare, read_scan, unpack
from video_capture import decode_movie, estimate_up, up_alignment


class PhoneIndex(unittest.TestCase):
    def test_wifi_status_keeps_only_the_diagnostic(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(phone, 'copy'):
            root = Path(tmp)
            record = root / 'wifi-state.json'
            self.assertIsNone(phone.wifi_status('test', root))
            safe = dict(state='permission', found=False, recording=True, updated=100)
            record.write_text(json.dumps(dict(safe, token='private', name='test room')))
            self.assertEqual(phone.wifi_status('test', root), safe)
            for bad in ('null', '[]', '{}', '{"state":"unknown"}', '{"state":"connected","updated":null}', 'x' * 1025):
                record.write_text(bad)
                self.assertIsNone(phone.wifi_status('test', root))

    def test_wifi_handoff_uses_private_app_library_and_returns_only_a_digest(self):
        saved = []

        def copy(*args, **kwargs):
            if args[:3] == ('device', 'info', 'apps'):
                return {'apps': [{'bundleIdentifier': phone.BUNDLE}]}
            self.assertEqual(args[:3], ('device', 'copy', 'to'))
            self.assertEqual(args[args.index('--domain-identifier') + 1], phone.BUNDLE)
            self.assertEqual(args[args.index('--destination') + 1], 'Library/WorldCapturePair.json')
            file = Path(args[args.index('--source') + 1])
            saved.append((file, json.loads(file.read_text())))

        with patch.object(pair_wifi, 'select', return_value=('test', 'phone')), patch.object(pair_wifi, 'ctl', copy):
            for _ in range(2):
                digest = pair_wifi.enroll('192.168.1.10', 5187, 'f' * 64)
                source, record = saved[-1]
                self.assertFalse(source.exists())
                self.assertEqual(set(record), {'token', 'pin', 'port', 'address'})
                self.assertRegex(record['token'], '^[0-9a-f]{64}$')
                self.assertEqual(hashlib.sha256(record['token'].encode()).hexdigest(), digest)
            self.assertNotEqual(saved[0][1]['token'], saved[1][1]['token'])
            for host, port in [('127.0.0.1', 5187), ('192.168.1.10', 80), ('example.invalid', 5187)]:
                with self.assertRaises(ValueError):
                    pair_wifi.enroll(host, port, 'f' * 64)
            self.assertEqual(len(saved), 2)

    def test_empty_app_directory_and_file_destination(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(phone, 'ctl') as commands:
            target = Path(tmp)
            for path in ('Index', 'Scans/example'):
                phone.copy('test', path, target / path)
                self.assertTrue((target / path).is_dir())
            phone.copy('test', 'capabilities.json', target / 'capabilities.json')
            self.assertFalse((target / 'capabilities.json').exists())
            self.assertEqual(commands.call_count, 3)

    def test_guide_counts_do_not_require_private_frame_data(self):
        legacy = dict(id='test', name='Study', created='2026-01-01', method='motion', count=82,
                      distance=5.4, hasFloor=True)
        self.assertEqual(phone.scan_summary(legacy), legacy)
        guide = dict(frames=82, seen=0b111111100001, multiple=0b001110100001)
        summary = phone.scan_summary(dict(legacy, guidance=guide))
        self.assertEqual(summary, dict(legacy, directions=8, multiViewDirections=5))
        for heights in [dict(lower=16, upper=3), dict(lower=True), dict(upper=-1), 'bad']:
            self.assertEqual(phone.scan_summary(dict(legacy, guidance=dict(guide, heights=heights))), summary)
        detail = dict(guide, heights=dict(lower=7, upper=9))
        self.assertEqual(phone.scan_summary(dict(legacy, guidance=detail)), dict(summary, lowerSides=3, upperSides=2))
        for bad in (dict(frames=82), dict(guide, frames=92), dict(guide, multiple=4),
                    dict(guide, seen=8191), dict(guide, seen='bad')):
            self.assertEqual(phone.scan_summary(dict(legacy, guidance=bad)), legacy)


class CaptureFiles(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.scan = self.base / 'scan'
        (self.scan / 'rgb').mkdir(parents=True)
        (self.scan / 'depth').mkdir()
        self.frames = []
        for i in range(10):
            pose = np.diag([1.0, -1.0, -1.0, 1.0])
            pose[:3, 3] = [0.1 * i, 1.3, 0]
            rgb, dep = f'rgb/{i:04}.jpg', f'depth/{i:04}.u16'
            self.assertTrue(cv2.imwrite(str(self.scan / rgb), np.full((128, 160, 3), i * 20, np.uint8)))
            np.full((32, 40), 1250, '<u2').tofile(self.scan / dep)
            self.frames.append(
                dict(
                    rgb=rgb,
                    depth=dep,
                    depthSize=[40, 32],
                    cameraToWorld=pose.tolist(),
                    intrinsics=[121.5, 122, 79.5, 63.5],
                    sparse=[],
                )
            )
        self.manifest = dict(
            format='world-capture-1',
            method='lidar',
            frames=self.frames,
            planes=[dict(kind='floor', boundary=[[-1, 0, -1], [-1, 0, 1], [1, 0, -1]])],
        )
        self.save()

    def save(self):
        (self.scan / 'scan.json').write_text(json.dumps(self.manifest))

    def test_iphone_zip_sensor_and_floor(self):
        archive = self.base / 'mobile.zip'
        with ZipFile(archive, 'w') as z:
            z.writestr('__MACOSX/metadata/scan.json', 'ignore')
            z.writestr('folder/../unknown', 'ignore')
            for f in self.scan.rglob('*'):
                if f.is_file():
                    z.write(f, 'folder/' + str(f.relative_to(self.scan)))
        folder = unpack(archive, self.base / 'expanded')
        self.assertFalse((self.base / 'unknown').exists())
        frames, planes = read_scan(folder)
        images, sensors = prepare(frames)
        estimated, stats = resolve_depths(frames, images, sensors)
        self.assertEqual(stats, {'method': 'lidar', 'sensorFrames': 10})
        self.assertEqual(estimated[0].shape, (128, 160))
        np.testing.assert_allclose(estimated[0], 1.25)
        size, source, shift = align_room(frames, estimated, planes)
        self.assertEqual(source, 'arkit')
        self.assertEqual(shift[1], 0)
        self.assertGreater(size[0], 1.4)

    def test_manifest_rejects_invalid_records(self):
        frame = dict(self.frames[0])
        for change in [
            dict(rgb=None),
            dict(rgb='../scan.json'),
            dict(rgb='depth/0000.u16'),
            dict(rgb='rgb/0001.jpg'),
            dict(depthSize=[0, 1]),
            dict(depthSize=[39, 32]),
            dict(cameraToWorld=np.zeros((4, 4)).tolist()),
            dict(intrinsics=[0, 1, 2, 3]),
            dict(sparse=[[1, float('nan'), 2]]),
        ]:
            with self.subTest(change=change):
                self.frames[0] = {**frame, **change}
                self.save()
                with self.assertRaises(ValueError):
                    read_scan(self.scan)

    def test_low_parallax_or_short_scan(self):
        self.manifest['method'] = 'motion'
        for frame in self.frames:
            frame['cameraToWorld'][0][3] = 0
            del frame['depth']
        self.save()
        with self.assertRaisesRegex(ValueError, 'Insufficient parallax'):
            read_scan(self.scan)
        self.frames.pop()
        self.save()
        with self.assertRaisesRegex(ValueError, 'Too few usable frames'):
            read_scan(self.scan)

    def test_reject_ambiguous_export(self):
        file = self.base / 'two.zip'
        with ZipFile(file, 'w') as z:
            z.writestr('a/scan.json', '{}')
            z.writestr('b/scan.json', '{}')
        with self.assertRaisesRegex(ValueError, 'Single'):
            unpack(file, self.base / 'two')

    def test_stationary_movie(self):
        path = self.base / 'still.mp4'
        video = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*'mp4v'), 12, (160, 128))
        self.assertTrue(video.isOpened())
        try:
            for _ in range(40):
                video.write(np.full((128, 160, 3), 80, 'u1'))
        finally:
            video.release()
        with self.assertRaisesRegex(ValueError, 'Too few viewpoints'):
            decode_movie(path, self.base / 'movie')


class CameraGeometry(unittest.TestCase):
    def test_textured_plane_and_ambiguous_surface(self):
        rng = np.random.default_rng(91)
        texture = rng.integers(30, 225, (192, 420, 3), dtype='u1')
        texture = cv2.GaussianBlur(texture, (5, 5), 0.9)
        frames = []
        images = []
        for shift in [0, 24, 32, -12]:
            pose = np.eye(4)
            pose[0, 3] = shift * 2 / 220
            frames.append(dict(cameraToWorld=pose, intrinsics=[220, 220, 127.5, 95.5]))
            images.append(texture[:, 70 + shift : 326 + shift])
        views = matching_views(frames, images)
        points = sweep(views, 0, [1, 2, 3])
        self.assertGreater(len(points), 120)
        self.assertLess(np.median(abs(points[:, 2] - 2)), 0.025)
        empty = matching_views(frames, [np.ones_like(im) for im in images])
        self.assertEqual(sweep(empty, 0, [1, 2]).shape, (0, 3))
        self.assertEqual(sweep(views, 0, [0]).shape, (0, 3))

    def test_rotated_rays_and_pixels_match_in_all_orientations(self):
        h, w = 7, 11
        depth = np.arange(h * w, dtype='f').reshape(h, w) + 1
        rgb = np.repeat(depth[..., None], 3, axis=2).astype('u1')
        k = [9.5, 8.3, 4.7, 3.1]
        for turn in range(4):
            with self.subTest(turn=turn):
                pose = np.diag([1.0, -1.0, -1.0, 1.0])
                pose[:3, :3] = pose[:3, :3] @ cv2.Rodrigues(np.array([0.0, 0.0, np.pi / 2 * turn]))[0]
                pose[:3, 3] = [2, 1, 5]
                colors, z, adjusted, world = orient(rgb, depth, k, pose)
                self.assertLess(world[1, 1], -0.99)
                self.assertAlmostEqual(np.linalg.det(world[:3, :3]), 1.0)
                self.assertEqual(z.shape, (w, h) if turn % 2 else (h, w))
                np.testing.assert_equal(colors[:, :, 1], z)
                before = ray_map({'intrinsics': k}, h, w) @ pose[:3, :3].T
                after = ray_map({'intrinsics': adjusted}, *z.shape) @ world[:3, :3].T
                np.testing.assert_allclose(after, before.reshape(-1, 3)[z.astype(int) - 1], atol=1e-6)
                self.assertIsNone(orient(rgb, None, k, pose)[1])

    def test_robust_inverse_depth(self):
        y, x = np.indices((120, 160), dtype='f')
        expected = 1 + x * 0.01 + y * 0.004
        relative = (1 / expected - 0.015) / 0.14
        coords = (y % 8 == 4) & (x % 8 == 4)
        points = np.column_stack([x[coords], y[coords], expected[coords]])
        points[::7, 2] = 4.8
        actual, count, _ = fit_depth(relative, points)
        self.assertGreater(count, 200)
        self.assertLess(np.median(abs(actual - expected)), 0.01)
        self.assertIsNone(fit_depth(np.ones_like(expected), points))
        self.assertIsNone(fit_depth(relative, np.repeat(points[:1], 60, axis=0)))
        self.assertIsNone(fit_depth(relative, points[:5]))

    def test_view_consensus(self):
        poses = []
        for i in [0.0, 0.16, 0.30, 4.0]:
            pose = np.eye(4)
            pose[0, 3] = i
            poses.append(dict(intrinsics=[70, 70, 39.5, 29.5], cameraToWorld=pose))
        self.assertEqual(neighbours(poses), [(0, 1), (0, 2), (1, 2)])
        depth = np.full((60, 80), 2, 'f')
        pred = consensus(0, poses, [depth, depth, depth * 1.6, None], [[1, 2]])
        self.assertEqual(pred[30, 41], 2)
        self.assertEqual(pred[30, 0], 0)
        self.assertFalse(consensus(0, poses, [depth, depth * 1.6], [[1]]).any())

    def test_video_gravity_and_scale(self):
        rng = np.random.default_rng(1)
        pitch = cv2.Rodrigues(np.array([0.22, 0.06, 0.11]))[0]
        poses = np.repeat(np.diag([1.0, -1.0, -1.0, 1.0])[None], 24, axis=0)
        poses[:, :3, :3] = pitch @ poses[:, :3, :3]
        poses[:, :3, 3] = rng.uniform([-1, 1.6, -1], [1, 1.6, 1], (24, 3)) @ pitch.T
        xyz = rng.uniform([-2, 0, -2], [2, 1.7, 2], (1200, 3))
        xyz[:800, 1] = 0
        up, height, source = estimate_up(poses, xyz @ pitch.T)
        self.assertEqual(source, 'plane')
        self.assertAlmostEqual(height, 1.6, delta=0.001)
        self.assertLess(np.linalg.norm(up_alignment(up) @ pitch[:, 1] - [0, 1, 0]), 0.0001)
        xyz[:800, 1] += rng.normal(0, 0.006, 800)
        direction, h, _ = estimate_up(poses, xyz @ pitch.T)
        self.assertAlmostEqual(h, 1.6, delta=0.008)
        self.assertGreater(direction @ pitch[:, 1], 0.9999)


class SupplementaryScan(unittest.TestCase):
    def test_free_selection_keeps_original_indices_and_sharper_frames(self):
        rng = np.random.default_rng(3)
        frames = [dict(cameraToWorld=np.eye(4)) for _ in range(13)]
        for i, f in enumerate(frames):
            f['cameraToWorld'][0, 3] = min(i, 10) * .12
        color = rng.integers(0, 240, (80, 80, 3), dtype='u1')
        images = [color] * 10 + [cv2.GaussianBlur(color, (5, 5), 1), color, color * 0]
        indices, stats = walk_frames(frames, images, [None] * 13)
        self.assertEqual(indices, [*range(10), 11])
        self.assertEqual(stats, dict(selected=11, rejected=1, duplicates=1))
        def solve(fs, ims, sensor, surfaces, report):
            self.assertEqual(len(fs), 11)
            return list(range(11)), {}
        with patch('reconstruct.resolve_depths', solve):
            depths, report = walk_depths(frames, images, [None] * 13, [], lambda *_:None)
        self.assertEqual(depths, [*range(10), None, 10, None])
        self.assertEqual(report['walk'], stats)
        with self.assertRaises(ValueError):
            walk_frames(frames, [color*0]*13, [None]*13)
        keep, _ = walk_frames(frames, [color*0]*13, [np.ones((80, 80))]*13)
        self.assertEqual(len(keep), 11)

    def test_revisit_disambiguates_repeated_observations_and_checks_disjoint_views(self):
        rng = np.random.default_rng(17)
        src = rng.uniform([-2, 0, -2], [2, 2, 2], (144, 3))
        desc = rng.integers(0, 256, (144, 32), dtype='u1')
        change = Alignment(1., 2.9, np.array([.18, .03, -.7]))
        target = change.transform(src)
        extra = Index(src, desc, [12]*12)
        def base(points):
            return Index(np.repeat(points, 2, axis=0), np.repeat(desc, 2, axis=0), [24]*12)
        with self.assertRaises(ValueError):
            align(base(target), extra, True)
        recovered, report = align_revisit(base(target), extra)
        np.testing.assert_allclose(recovered.transform(src), target, atol=1e-5)
        self.assertEqual(report['inliers'], len(src))
        self.assertLess(report['revisit']['shift'], .001)
        conflict = target.copy()
        conflict[np.repeat(np.arange(12)%2 == 0,12)] += [.36,0,.24]
        for bad in [conflict, rng.uniform([-2, 0, -2], [2, 2, 2], src.shape)]:
            with self.assertRaises(ValueError):
                align_revisit(base(bad), extra)

    def test_revisit_missing_floor_requires_independent_height_agreement(self):
        rng = np.random.default_rng(104)
        src = rng.uniform([-2, 0, -2], [2, 2, 2], (144, 3))
        desc = rng.integers(0, 256, (144, 32), dtype='u1')
        extra = Index(src, desc, [12]*12)
        def base(points):
            return Index(points, desc, [12]*12)
        target = Alignment(1., 1.14, np.array([.1, .64, .41])).transform(src)
        with self.assertRaises(ValueError):
            align(base(target), extra, True)
        with self.assertRaises(ValueError):
            align_revisit(base(target), extra)
        before = src.copy()
        recovered, report = align_revisit(base(target), extra, infer_floor=True)
        np.testing.assert_allclose(recovered.transform(src), target, atol=1e-5)
        np.testing.assert_array_equal(src, before)
        self.assertAlmostEqual(report['revisit']['floorOffset'], .64)
        conflict = target.copy()
        conflict[np.repeat(np.arange(12)%2 == 0,12), 1] += .21
        # Even with perfect descriptors reject split levels, large shifts,
        # weak evidence and a second plausible horizontal position.
        repeated = target.copy()
        repeated[::2, 0] += .8
        noisy = target.copy()
        noisy[:105] = rng.normal(size=(105,3))
        for bad in (conflict, target + [0, 1, 0], noisy, repeated):
            with self.assertRaises(ValueError):
                align_revisit(base(bad), extra, infer_floor=True)

    def test_video_comparison_keeps_inliers_and_rotation_fixed(self):
        rng = np.random.default_rng(91)
        src = rng.uniform([-2, 0.1, -2], [2, 2.0, 2], (150, 3))
        desc = rng.integers(0, 256, (150, 32), dtype='u1')
        aligned = Alignment(0.91, -0.43, np.array([0.4, 0.02, -0.33])).transform(src)
        aligned[::5] = rng.normal(size=aligned[::5].shape)
        result = registration(Index(aligned, desc, [15] * 10), Index(src, desc, [15] * 10))
        before, after = result['rigid'], result['similarity']
        self.assertEqual(before['commonInliers'], after['commonInliers'])
        self.assertEqual(before['yaw'], after['yaw'])
        self.assertEqual(before['scale'], 1)
        self.assertAlmostEqual(after['scale'], 0.91, delta=0.001)
        self.assertLess(after['residual'], before['residual'])

    def test_scale_alignment_with_outliers(self):
        rng = np.random.default_rng(87)
        src = rng.uniform([-2, 0.1, -2], [2, 2.0, 2], (300, 3))
        truth = Alignment(1.18, 0.41, np.array([-0.95, 0.08, 0.4]))
        target = truth.transform(src) + rng.normal(scale=0.008, size=src.shape)
        target[::3] = rng.normal(size=target[::3].shape)
        estimated, mask, errors = estimate(src, target, False)
        self.assertAlmostEqual(estimated.scale, truth.scale, delta=0.003)
        self.assertAlmostEqual(estimated.angle, truth.angle, delta=0.003)
        self.assertGreaterEqual(mask.sum(), 200)
        self.assertLess(np.median(errors[mask]), 0.025)
        with self.assertRaises(ValueError):
            estimate(src, target, True)
        with self.assertRaises(ValueError):
            estimate(src[:20], target[:20], False)

    def test_index_codec_and_fixed_alignment(self):
        rng = np.random.default_rng(8)
        src = rng.uniform([-2, 0.1, -2], [2, 2.0, 2], (120, 3))
        desc = rng.integers(0, 256, (120, 32), dtype='u1')
        data = Index(src, desc, [15] * 8)
        payload = data.encode()
        decoded = Index.read(payload, [15] * 8)
        self.assertEqual(payload, decoded.encode())
        with self.assertRaises(ValueError):
            Index.read(payload[:-1], [15] * 8)
        transform = Alignment(1.0, -0.54, np.array([0.1, -0.03, 0.6]))
        target = Index(transform.transform(src), desc, [15] * 8)
        result, info = align(target, decoded, True)
        self.assertEqual(info['inliers'], 120)
        self.assertEqual(info['views'], 8)
        np.testing.assert_allclose(result.transform(src), target.xyz, atol=1e-5)

    def test_fill_only_new_connected_floor(self):
        z, x = np.indices((36, 42))
        p = np.column_stack([x.ravel() * 0.035 - 0.72, np.zeros(x.size), z.ravel() * 0.035 - 0.6])
        top = np.arange(x.size).reshape(x.shape)[:-1, :-1].ravel()
        faces = np.vstack(
            [np.column_stack([top, top + 1, top + 42]), np.column_stack([top + 1, top + 43, top + 42])]
        )
        patch = (p, faces, np.full_like(p, 127, 'u1'))
        with self.assertRaisesRegex(ValueError, 'Scans overlap'):
            supplement(p, patch, 0.035, [2, 2, 2])
        with self.assertRaisesRegex(ValueError, 'common region'):
            supplement(p + 8, patch, 0.035, [2, 2, 2])
        (pts, tri, _), overlap = supplement(p[p[:, 0] < 0.18], patch, 0.035, [2, 2, 2])
        self.assertGreater(overlap, 0.4)
        self.assertGreater(len(tri), 300)
        self.assertGreater(pts[:, 0].min(), 0.1)
        self.assertLess(len(pts), len(p))

    def test_registered_patch_clears_conflicts_in_front_of_lens_only(self):
        view = (np.eye(4), [100., 100., 50., 50.], (100, 100))
        p = np.full((250, 3), 1.)
        p[:3] = [[0, 0, .01], [.01, .01, .03], [0, 0, .11]]
        p[3:6] = [[0, 0, -.11], [.01, .01, -.09], [.01, 0, -.11]]
        faces = np.array([[0, 1, 2], [3, 4, 5], [2, 3, 4]])
        kept = clear_lens_conflicts(p, faces, iter([view]))
        np.testing.assert_array_equal(kept, [[3, 4, 5]])
        self.assertEqual(len(faces), 3)
        with self.assertRaisesRegex(ValueError, 'Too many conflicts'):
            clear_lens_conflicts(p[:8], faces, [view])

    def test_wider_wall_patch_requires_high_and_multiview_surfaces(self):
        y, x = np.indices((42, 53))
        p = np.column_stack([x.ravel() * .02 - .53, y.ravel() * .02 + 1.71, np.zeros(x.size)])
        t = np.arange(x.size).reshape(x.shape)[:-1, :-1].ravel()
        faces = np.vstack([np.column_stack([t, t + 1, t + 53]), np.column_stack([t + 1, t + 54, t + 53])])
        patch = (p, faces, np.full_like(p, 100, 'u1'))

        def extent(confidence):
            (vertices, _, _), _ = supplement(p[p[:, 0] < 0], patch, .02, [2, 2.55, 2],
                                              np.full(len(p), confidence, 'u1'))
            return vertices[:, 0].max()
        self.assertLess(extent(1), .19)
        self.assertGreater(extent(2), .45)
        p[:, 1] -= 1
        self.assertLess(extent(2), .19)


if __name__ == '__main__':
    cv2.setNumThreads(2)
    unittest.main(verbosity=2)
