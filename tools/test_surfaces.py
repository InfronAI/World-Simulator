"""Synthetic geometry only. No phone, network, models or private photos needed."""

import unittest

import cv2
import numpy as np
import open3d as o3d
from alignment import Alignment
from survey import PIXELS, cameras, camera_rows, check_survey, coverage, local_gap, merge_survey, sector_ids, source_key
from texture import remap, scores
from preview_surfaces import approximate, free, pinholes, uniform_grid, upright_panels
from refusion import recover_observations
from reconstruct import resolve_depths
from scan_surfaces import (
    constrain_depth,
    coverage_report,
    expand_bounds,
    lens_artifacts,
    polygon_mask,
    surface_anchors,
)


def camera():
    return dict(cameraToWorld=np.eye(4), intrinsics=np.array([100.0, 100.0, 60.0, 50.0]))


def wall():
    return dict(kind="wall", boundary=[[-0.8, -0.7, 2], [0.8, -0.7, 2], [0.8, 0.7, 2], [-0.8, 0.7, 2]])


def geometry(vertices, faces):
    mesh = o3d.geometry.TriangleMesh()
    mesh.vertices = o3d.utility.Vector3dVector(np.asarray(vertices, float))
    mesh.triangles = o3d.utility.Vector3iVector(np.asarray(faces, np.int32))
    mesh.paint_uniform_color([0.7, 0.5, 0.3])
    return mesh


class RoomBacking(unittest.TestCase):
    def test_keep_concavity_and_decline_unconstrained_room(self):
        from room_backing import footprint, panels
        records = [wall(), dict(kind='wall', boundary=[[0,0,0],[0,2,0],[0,2,2],[0,0,2]]),
                   dict(kind='floor', boundary=[[-1,0,-1],[1,0,-1],[1,0,1],[-1,0,1]])]
        x, z = np.mgrid[-2:2:.02, -2:2:.02]
        keep = (x < 0) | (z < 0)
        points = np.column_stack((x[keep], np.zeros(keep.sum()), z[keep]))
        self.assertIsNone(footprint(points, surface_anchors(records[:2])))
        polygon, axes = footprint(points, surface_anchors(records))
        self.assertLess(cv2.pointPolygonTest(polygon.astype('f'), (1.,1.), True), -.5)
        self.assertGreater(cv2.pointPolygonTest(polygon.astype('f'), (-1.,1.), True), .5)
        floor, ceiling, *sides = list(panels(polygon, axes, 2.6))
        self.assertTrue(len(sides)>=6)
        self.assertEqual(floor[2][1], 1)
        self.assertEqual(ceiling[2][1], -1)
        for xyz, _, normal in sides:
            p = (xyz[0, len(xyz[0])//2]+.05*normal) @ axes.T
            self.assertGreater(cv2.pointPolygonTest(polygon.astype('f'), tuple(p), True), 0)

    def test_automatic_backing_uses_selected_views_and_keeps_the_real_mesh(self):
        from unittest.mock import patch
        from scan_surfaces import ScanRecovery
        from preview_surfaces import merge

        axis = np.linspace(-1.3, 1.3, 94)
        x, z = np.meshgrid(axis, axis)
        rgb = np.full((*x.shape, 3), .6)
        mask = np.ones(x.shape, bool)
        surfaces = [uniform_grid(np.stack((x, np.full_like(x,y), z), -1), mask, rgb, normal)
                    for y, normal in [(0,[0,1,0]), (2.5,[0,-1,0])]]
        surfaces.append(uniform_grid(np.stack((x, z+1.3, np.full_like(x,1.3)), -1), mask, rgb, [0,0,-1]))
        vertices, triangles, _ = merge(surfaces)
        mesh = geometry(vertices, triangles)
        anchors = surface_anchors([dict(kind='floor', boundary=[[-1,0,-1],[1,0,-1],[1,0,1],[-1,0,1]]),
                                   wall(), dict(kind='wall', boundary=[[1,0,0],[1,2,0],[1,2,1],[1,0,1]])])
        frames = [dict(camera(), rgb='calibrated.png') for _ in range(12)]
        for f, offset in zip(frames, np.linspace(-.3, .3, len(frames))):
            f['cameraToWorld'][:3, 3] = [offset,1.25,0]
        recovery = ScanRecovery(anchors, [], [np.full((100,120), 1.3)]*len(frames), 'arkit', True)
        with patch('cv2.imread', return_value=np.full((100,120,3), 153, 'u1')):
            report, backing = recovery.evaluate(mesh, frames, [3,2.7,3])
        self.assertGreater(report['previewTriangles'], 0)
        self.assertEqual(len(backing[1]), report['previewTriangles'])
        self.assertAlmostEqual(np.linalg.norm(report['overview']), 1, places=4)
        self.assertTrue(np.all(np.isfinite(backing[2])))
        np.testing.assert_array_equal(mesh.vertices, vertices)
        np.testing.assert_array_equal(mesh.triangles, triangles)

    def test_near_camera_and_open_door_do_not_receive_estimates(self):
        from room_backing import visible_samples
        from refine_surface import caster
        scene = caster(np.array([[-2,-2,3],[2,-2,3],[0,2,3]]), np.array([[0,1,2]]))
        views = [(np.eye(4), [100,100,60,50], (100,120))]*2
        depth = np.full((100,120), 3000, 'u2')
        points = np.array([[0,0,1.5],[0,0,3],[0,0,.08]])
        unsafe, _, good = visible_samples(points, np.tile([0,0,-1], (3,1)), scene, views,
                                           [depth]*2, lambda i: np.full((100,120,3), 120, 'u1'))
        np.testing.assert_equal(unsafe, [True, False, True])
        np.testing.assert_equal(good, [False, True, False])


class SurveyQuality(unittest.TestCase):
    def test_joint_recovery_requires_two_translated_views_and_preserves_openings(self):
        # A measured patch next to an existing wall, seen from both sides of the lens axis.
        vertices = np.array([[-.06, .3, 1], [.06, .3, 1], [.06, .42, 1], [-.06, .42, 1]])
        faces = np.array([[0, 1, 2], [0, 2, 3]])
        incoming = (vertices, faces, np.full_like(vertices, 100, 'u1'))
        mesh = geometry(vertices + [.15, 0, 0], faces)

        def attempt(shifts, depths, start=0, original=mesh):
            frames = [camera() for _ in shifts]
            for f, x in zip(frames, shifts):
                f['cameraToWorld'][:3, 3] = [x, .36, 0]
            views = [(f['cameraToWorld'], f['intrinsics'], (100, 120)) for f in frames]
            result = recover_observations(original, incoming, frames,
                                          [np.full((100, 120), z, 'f') for z in depths],
                                          start, [3, 2.5, 3], views)
            return len(result.triangles)

        self.assertEqual(attempt([-.1, .1], [1, 1]), 4)
        self.assertEqual(attempt([0, 0], [1, 1]), 2)
        self.assertEqual(attempt([-.1, .1], [1, 0]), 2)
        self.assertEqual(attempt([-.1, .1], [1, 1], original=geometry(vertices, faces)), 2)
        self.assertEqual(attempt([-.1, .1, -.1, .1], [2, 2, 1, 1], start=2), 2)
        self.assertEqual(len(mesh.triangles), 2)

    def test_repacked_texture_does_not_bleed_into_new_triangles(self):
        xyz = np.eye(4,3,dtype="f")
        faces = np.asarray([[0,1,2],[1,2,3]],"u4")
        uv = np.asarray([1,2,3,4,5,6],"<u2").tobytes()
        moved = np.roll(faces,1,axis=1)
        new = remap(xyz+.00001, moved, xyz, faces[:1], b"atlas", uv)
        np.testing.assert_equal(np.frombuffer(new["uv.bin"],"<u2"),[5,6,1,2,3,4,0,0,0,0,0,0])
        self.assertEqual(remap(xyz, moved, xyz, faces, b"atlas", uv), {})

    def test_texture_rejects_occluded_back_facing_and_missing_depth(self):
        from unittest.mock import patch

        sample = camera()
        sample["depth"] = None
        centers = np.asarray([[0,0,2],[0,0,3],[0,0,2],[.2,0,2]],"f")
        normals = np.asarray([[0,0,-1],[0,0,-1],[0,0,1],[0,0,-1]],"f")
        depth = np.full((100,120),2000,"u2")
        depth[50,70] = 0
        with patch("texture.depth_mm",return_value=depth):
            quality = scores(sample, centers, normals, 1)
        self.assertGreater(quality[0], 0)
        self.assertTrue(np.all(quality[1:] == 0))

    def setUp(self):
        self.view = (np.diag([1., -1., -1., 1.]), [96, 96, 47.5, 47.5], (96, 96))

    def survey(self, views):
        return dict(cameras=camera_rows(views), sources=[dict(key=source_key("one"), count=len(views))])

    def wall(self, right):
        return geometry([[-2, 2, -2], [right, 2, -2], [right, -2, -2], [-2, -2, -2]],
                        [[0, 1, 2], [0, 2, 3]])

    def test_hits_are_reproducible_and_weak_views_are_not_deduplicated(self):
        initial = self.survey([self.view] * 2)
        report, strength = coverage(self.wall(0), list(cameras(initial["cameras"])), survey=initial)
        self.assertEqual(report["viewCoverage"], .5)
        self.assertEqual(report["weakViews"], 2)
        self.assertEqual(len(report["review"]), 1)
        mask = report["review"][0]["tiles"]
        self.assertEqual(mask, ("Q"*12 + "A"*12)*24)
        self.assertEqual(sum(ord(c)-65 for c in mask), PIXELS//2)
        self.assertEqual(len(report["sectors"]), 36)
        self.assertEqual(sum(a for a, b, c in report["sectors"]), PIXELS)
        self.assertEqual(sum(b for a, b, c in report["sectors"]), 2*PIXELS)
        self.assertEqual(max(strength), 1)
        check_survey(initial, 2)
        # Two old poses, one new pose shifted laterally, no estimated geometry.
        merged = merge_survey(initial, self.survey([self.view]), Alignment(1, 0, np.array([.25, 0, 0])))
        after, strength = coverage(self.wall(2), list(cameras(merged["cameras"])), survey=merged, previous=initial)
        self.assertTrue(np.all(strength == 2))
        self.assertEqual(after["comparison"]["targets"], [dict(frame=1, before=.5, after=1)])
        self.assertEqual(after["comparison"]["count"], 2)
        self.assertEqual(after["comparison"]["after"], dict(viewCoverage=1., weakViews=0))
        self.assertEqual(after["weakViews"], 0)
        self.assertEqual(initial["hits"], [PIXELS//2]*2)

    def test_frozen_gap_only_counts_target_pixels_and_is_rechecked_after_refinement(self):
        from survey import freeze_gaps, gap_mask
        from refine_scene import update_report

        initial = self.survey([self.view])
        wall = self.wall(.75)
        old, _ = coverage(wall, [self.view], survey=initial)
        merged = merge_survey(initial, self.survey([self.view]), Alignment(1, 0, np.zeros(3)))
        mesh = np.asarray(wall.vertices), np.asarray(wall.triangles)
        for invalid in [[2], [1, 1]]:
            with self.assertRaises(ValueError):
                freeze_gaps(merged, initial, old, mesh, invalid)
        freeze_gaps(merged, initial, old, mesh, [1])
        check_survey(merged, 2)
        mask = gap_mask(merged['rescanGaps']['1'])
        self.assertEqual(mask.sum(), PIXELS//8)
        self.assertFalse(mask[:, :84].any())
        views = [self.view]*2
        result, _ = coverage(self.wall(.875), views, survey=merged, previous=initial)
        first = result['comparison']['targets'][0]
        self.assertEqual((first['gapRays'], first['recoveredRays']), (1152, 576))
        self.assertEqual(gap_mask(merged['rescanHits']['1']).sum(), 576)
        prior = merged['hits']
        improved, _ = coverage(self.wall(1.), views, survey=merged)
        improved['refinement'] = {}
        update_report(result, improved, prior, merged['hits'])
        self.assertEqual(improved['comparison']['targets'][0]['recoveredRays'], 1152)
        self.assertNotIn('gapScores', improved)
        np.testing.assert_equal(gap_mask(merged['rescanHits']['1']), mask)
        with self.assertRaises(ValueError):
            check_survey(dict(merged, rescanGaps={'1':'100'}), 2)

    def test_clip_only_faces_intersecting_lens_and_protect_the_far_rim(self):
        from seam_fusion import lens_keep

        points = np.array([[0, 0, -.09], [.02, 0, -.09], [0, .02, -.09],
                           [0, -.02, -.115], [.02, -.02, -.115], [-.02, .02, -.115]] + [[1., 0, -2]]*500)
        tri = np.array([[0, 1, 2], [3, 4, 5]])
        np.testing.assert_equal(lens_keep(points, tri, [self.view]), [False, True])
        with self.assertRaises(ValueError):
            lens_keep(points[:6], tri, [self.view])

    def test_patch_needs_rim_support_and_must_not_cover_existing_geometry(self):
        from seam_fusion import measured_patches, remaining_preview
        from scipy.spatial import cKDTree

        p = np.array([[-.4, .2, -1], [0, .2, -1], [0, -.2, -1], [-.4, -.2, -1]])
        f = np.array([[0,1,2], [0,2,3]])
        def attempt(x, z, confidence=2):
            xyz = p + [x, 0, z]
            dist = cKDTree(p).query(xyz)[0]
            return measured_patches((p,f), (xyz,f,np.ones_like(xyz)), [self.view], [self.view],
                                    np.full(4, confidence), dist, np.ones(4, bool))
        patch = attempt(.4, 0)
        self.assertEqual(len(patch[1]), 2)
        for args in [(.4,0,0), (.4,0,1), (.48,0,2), (.1,.15,2), (0,0,2)]:
            with self.assertRaises(ValueError):
                attempt(*args)
        # A second layer behind the front preview must be removed as well.
        preview = (np.vstack([patch[0]+[0,0,d] for d in (.1,.2,-.2)]),
                   np.vstack([f,f+4,f+8]), np.ones((12,3)))
        remaining = remaining_preview(preview, (p,f), patch, [self.view], [self.view])
        self.assertEqual(len(remaining[1]), 2)
        np.testing.assert_allclose(remaining[0][:,2], -1.2)

    def test_relative_rotation_and_scale_apply_once(self):
        transform = Alignment(1.3, np.pi/2, np.array([3., 1., 2.]))
        first = self.survey([self.view])
        merged = merge_survey(first, first, transform)
        pose, k, shape = list(cameras(check_survey(merged, 2)["cameras"]))[1]
        np.testing.assert_allclose(pose[:3, 3], transform.translation)
        np.testing.assert_allclose(pose[:3, 2], [-1,0,0])
        self.assertAlmostEqual(np.linalg.det(pose), 1)
        self.assertEqual((k, shape), self.view[1:])
        np.testing.assert_equal(sector_ids(np.array([[0,0,-1],[1,0,0],[0,1,-1],[0,-1,1]])), [12,15,0,30])

    def test_optional_contiguous_gap_does_not_inflate_weak_camera_count(self):
        initial = self.survey([self.view])
        report, _ = coverage(self.wall(.75), [self.view], survey=initial)
        self.assertEqual(report['weakViews'], 0)
        self.assertEqual(report['review'], [])
        self.assertEqual(report['localReview'][0]['gapFraction'], .125)
        self.assertGreater(report['localReview'][0]['target'][0], .875)
        self.assertEqual(check_survey(initial, 1)['localTargets'], [1])
        from survey import gap_mask
        mask = gap_mask(initial['targetMasks']['1'])
        self.assertTrue(mask[:,84:].all())
        self.assertFalse(mask[:,:84].any())
        self.assertNotIn('_missing', report['localReview'][0])
        with self.assertRaises(ValueError):
            check_survey(dict(initial, targetMasks={'1':'0'*2304}), 1)
        merged = merge_survey(initial, self.survey([self.view]), Alignment(1, 0, np.zeros(3)))
        after, _ = coverage(self.wall(2), list(cameras(merged["cameras"])), survey=merged, previous=initial)
        self.assertEqual(after['comparison']['targets'], [dict(frame=1, before=.875, after=1)])
        self.assertNotIn('localReview', after)
        self.assertNotIn('targetMasks', merged)
        with self.assertRaises(ValueError):
            check_survey({**initial, 'localTargets': [2]}, 1)
        self.assertIsNone(local_gap(np.indices((96, 96)).sum(axis=0) % 3 == 0))
        narrow = np.zeros((96, 96), bool)
        narrow[:, :7] = True
        self.assertIsNone(local_gap(narrow))

    def test_rejects_corrupt_calibration_and_measurements(self):
        survey = self.survey([self.view])
        check_survey(survey, 1)
        for delta in (dict(targets=[1],hits=[PIXELS]), dict(targets=[],hits=[-1]), dict(targets=[2],hits=[2]),
                      dict(sources=[dict(key="phone file", count=1)]), dict(cameras=[[0.]*15])):
            with self.assertRaises(ValueError):
                check_survey({**survey, **delta},1)


class DepthConstraints(unittest.TestCase):
    def test_only_bounded_consistent_planes(self):
        records = [
            wall(),
            dict(wall(), kind="door"),
            dict(wall(), kind="window"),
            dict(wall(), kind="floor"),
            dict(kind="wall", boundary=[[0, 0, 0]] * 4),
            dict(kind="seat", boundary=[[0, 0, 1], [0, 0, 1.1], [0.1, 0, 1]]),
        ]
        anchors = surface_anchors(records)
        self.assertEqual(len(anchors), 1)
        self.assertAlmostEqual(anchors[0].area, 2.24, places=4)
        shifted = anchors[0].shifted([0, 0, 1])
        np.testing.assert_allclose(shifted.middle, [0, 0, 1])
        np.testing.assert_allclose(anchors[0].middle, [0, 0, 2])

    def test_near_plane_clipping(self):
        polygon = np.array([[-1, -0.5, -1], [0.2, -0.5, 2], [0.2, 0.5, 2], [-1, 0.5, -1]])
        mask = polygon_mask(camera(), polygon, 100, 120)
        self.assertEqual(mask[50, 60], 1)
        self.assertEqual(mask[50, 110], 0)
        self.assertIsNone(polygon_mask(camera(), polygon - [0, 0, 3], 100, 120))

    def test_plane_correction_keeps_foreground_openings_and_unsupported_pixels(self):
        checked = np.full((100, 120), 2.05, "f")
        checked[40:44, 55:59] = 0
        checked[45:50, 74:84] = 0.81
        checked[65:70, 45:50] = 3.84
        raw = checked.copy()
        raw[40:43, 55:58] = 2.03
        result = constrain_depth(camera(), checked, raw, surface_anchors([wall()]))
        self.assertAlmostEqual(result[50, 60], 2.0)
        self.assertAlmostEqual(result[41, 56], 2.0)
        self.assertEqual(result[43, 58], 0)
        for index in [(46, 75), (66, 47), (50, 6)]:
            self.assertEqual(result[index], checked[index])
        self.assertEqual(checked[41, 56], 0)
        self.assertIs(constrain_depth(camera(), checked, raw, []), checked)
        blank = np.zeros_like(checked)
        self.assertIs(constrain_depth(camera(), blank, raw, surface_anchors([wall()])), blank)

    def test_sensor_depth_not_snapped(self):
        measurements = [np.full((100, 120), 2.06, "f") for _ in range(8)]
        result, info = resolve_depths([camera()] * 8, [], measurements, surface_anchors([wall()]))
        self.assertEqual(info["method"], "lidar")
        self.assertIs(result, measurements)

    def test_bounds_ignore_one_extreme_point_but_preserve_upper_wall(self):
        rng = np.random.default_rng(3)
        xyz = rng.uniform([-2, 0, -3], [2, 2.55, 3], (5000, 3))
        xyz[0] = [400, 700, -900]
        low, high, top = expand_bounds(np.array([-1.8, -2.7]), np.array([1.8, 2.7]), xyz, 2.04, 0)
        self.assertTrue(-3.08 < low[1] < -2.95)
        self.assertTrue(1.98 < high[0] < 2.1)
        self.assertTrue(2.5 < top < 2.66)

    def test_only_remove_near_lens_floaters(self):
        verts = np.array([[0, 0, 0.02], [0, 0, 0.11], [0, 0, -0.11], [0.1, 0, 0.11], [0, 0, 0.25]])
        result = lens_artifacts(verts, [(np.eye(4), camera()["intrinsics"], (100, 120))])
        self.assertEqual(result.tolist(), [True, True, False, False, False])


class SurfacePreview(unittest.TestCase):
    def test_walls_do_not_close_observed_openings(self):
        d = np.full((100, 120), 4.0, "f")
        d[:, :55] = 1.0
        d[:, 64:] = 2.0
        positions = np.array([[-0.5, 0, 2], [0, 0, 2], [0.5, 0, 2]])
        rejected = free(positions, [camera()] * 3, [d] * 3)
        self.assertEqual(rejected.tolist(), [False, True, False])

    def test_grid_respects_unsupported_cells_and_faces_up(self):
        y, x = np.mgrid[:5, :5]
        v = np.stack([x, x * 0, y], axis=2).astype(float)
        ok = np.ones_like(x, bool)
        ok[2, 2] = False
        p, f, _ = uniform_grid(v, ok, v * 0, [0, 1, 0])
        self.assertFalse(((p == [2, 0, 2]).all(axis=1)).any())
        a, b, c = p[f].transpose(1, 0, 2)
        self.assertTrue((np.cross(b - a, c - a)[:, 1] > 0).all())

    def test_pinholes_use_new_faces_only_and_preserve_open_sight_lines(self):
        y, x = np.mgrid[:17, :17] * 0.04 - 0.32
        v = np.stack([x, y, np.full_like(x, 2.0)], axis=2)
        keep = np.ones_like(x, bool)
        keep[8, 8] = False
        pts, faces, _ = uniform_grid(v, keep, v * 0, [0, 0, -1])
        mesh = geometry(pts, faces)
        frames = [camera()] * 3
        depth = np.full((100, 120), 2.0, "f")
        patch, tri, _ = pinholes(mesh, frames, [depth] * 3)
        self.assertLessEqual(len(tri), 8)
        self.assertLessEqual(abs(patch[:, :2]).max(), 0.041)
        self.assertIsNone(pinholes(mesh, frames, [depth + 1] * 3))
        np.testing.assert_array_equal(np.asarray(mesh.triangles), faces)

    def test_fitted_panels_require_one_sided_observation(self):
        y, x = np.mgrid[0:2:45j, -1:1:45j]
        pts = np.stack([x, y, x * 0 + 2], axis=2).reshape(-1, 3)
        normals = np.tile([0, 0, -1], (len(pts), 1))
        behind = camera()
        behind["cameraToWorld"][2, 3] = 3
        self.assertEqual(len(upright_panels(pts, normals, [], [camera()])), 1)
        self.assertFalse(upright_panels(pts, normals, [], [camera(), behind]))
        self.assertFalse(upright_panels(pts, normals, surface_anchors([wall()]), [camera()]))

    def test_no_floor_generated_from_a_single_unrelated_wall(self):
        m = geometry(wall()["boundary"], [[0, 2, 1], [0, 3, 2]])
        self.assertIsNone(approximate(m, [camera()], [np.full((100, 120), 2.0, "f")], [3.0, 3.0, 5.0], []))

    def test_coverage_uses_all_original_views_and_groups_duplicate_gaps(self):
        mesh = geometry([[-2, -2, 2], [2, -2, 2], [2, 2, 2], [-2, 2, 2]], [[0, 1, 2], [0, 2, 3]])
        view = (np.eye(4), camera()["intrinsics"], (100, 120))
        away = (np.diag([-1.0, 1.0, -1.0, 1.0]), *view[1:])
        report = coverage_report(mesh, [view, away, away, view])
        self.assertAlmostEqual(report["viewCoverage"], 0.5)
        self.assertEqual(report["weakViews"], 2)
        self.assertEqual(len(report["review"]), 1)
        hint = report["review"][0]
        self.assertEqual(hint["frame"], 2)
        self.assertEqual(hint["forward"], [0.0, 0.0, -1.0])
        self.assertEqual(hint["aim"], "level")
        np.testing.assert_allclose(hint["target"], [0.5, 0.5], atol=0.01)


if __name__ == "__main__":
    cv2.setNumThreads(2)
    unittest.main(verbosity=2)
