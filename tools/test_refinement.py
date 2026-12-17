"""Depth consistency, plane regularization and ZIP compatibility on synthetic data."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from zipfile import ZipFile

import numpy as np

from build_scene import pack_mesh
from refine_scene import cue, mesh_of, update_report, wall_metrics
from refine_surface import clear_sightlines, caster, recover, straighten
from scan_surfaces import surface_anchors
from evaluate_refinement import compare
from evaluate_preview import count, project
from repair_scene import patches, repair, require_matching, stitch
from edge_recovery import clean_topology, intersections, open_edges, recover_edges
from retexture import read_package, save_copy
from survey import camera_rows, cameras, check_survey, coverage, decode_glb, gap_mask, source_key


def wall():
    y, x = np.mgrid[-24:25, -24:25]
    vertices = np.column_stack((x.ravel()*.02, y.ravel()*.02+.9, np.ones(x.size)))
    cells = np.arange(x.size).reshape(x.shape)[:-1, :-1].ravel()
    faces = np.vstack((cells[:, None]+[0, 49, 1], cells[:, None]+[1, 49, 50]))
    return vertices, faces


def view(x):
    p = np.eye(4)
    p[:3, 3] = [x, .9, 0]
    return p, [105, 105, 60, 50], (100, 120)


class LocalRefinement(unittest.TestCase):
    def test_preview_separates_empty_pixels_and_a_supported_top_from_nearer_infill(self):
        depths = [.3, .5, .7]
        points = np.array([[x, y, z] for z in depths for x, y in [(-1,-1),(0,1),(1,-1)]], 'f')
        faces = np.arange(9).reshape(-1,3)
        faces[0] = faces[0, ::-1]  # A back face is never a valid first hit here.
        a, b, c = points[faces].transpose(1, 0, 2)
        layer = (caster(points, faces), faces, np.cross(b-a, c-a), np.repeat(np.eye(3), 3, axis=0), None)
        rays = np.array([[0,0,0,0,0,1], [0,0,0,0,.1,1], [0,0,0,0,-.1,1], [0,0,0,3,0,1]], 'f')
        z, rgb, top, top_rgb = project(layer, rays, True, np.array([False, False, True]))
        np.testing.assert_allclose(z, [.5,.5,.5,np.inf])
        np.testing.assert_allclose(top, [.7,.7,.7,np.inf])
        np.testing.assert_array_equal(rgb[0], [0,255,0])
        np.testing.assert_array_equal(top_rgb[0], [0,0,255])
        stats, overlap, keep = count(np.array([.76, 1., np.inf, 1.]), z, top, .18)
        self.assertEqual(stats, dict(overlap=2, protected=1, foreground=1, emptyFilled=1))
        np.testing.assert_array_equal(overlap, [True,True,False,False])
        np.testing.assert_array_equal(keep, [True,False,False,False])

    def test_edge_recovery_requires_shift_and_matching_depth_and_colour(self):
        p, f = wall()
        center = p[f].mean(1)
        f = f[(abs(center[:, 0]) > .105) | (abs(center[:, 1]-.9) > .105)]
        main = (p.astype('f'), f.astype('u4'), np.full_like(p, 100, 'u1'))
        depth = np.full((100, 120), 1000, 'u2')
        def attempt(other, depth2, color, free=None):
            views = [view(-.08), view(other)]
            depths = [depth, depth2]
            if free is not None:
                views.append(view(0))
                depths.append(free)
            return recover_edges(main, views, depths, lambda i:np.full((100,120,3), color if i else 128,'u1'),
                                 [2, 2.5, 3], lambda *_:None)
        self.assertIsNone(attempt(-.08, depth, 128))
        self.assertIsNone(attempt(.08, depth, 250))
        self.assertIsNone(attempt(.08, depth+200, 128))
        self.assertIsNone(attempt(.08, depth, 128, depth+250))
        xyz, tri, _ = attempt(.08, depth, 128)
        self.assertGreater(len(xyz), 0)
        self.assertTrue(((tri < len(p)).sum(1) == 2).any())
        np.testing.assert_allclose(xyz[:, 2], 1)
        np.testing.assert_array_equal(open_edges(f, len(p)), open_edges(f[::-1], len(p)))

    def test_edge_topology_disallows_intersection_and_point_contact(self):
        xyz = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, -1, 0],
                        [.25, -.3, -1], [.25, -.3, 1], [.25, -.6, 1], [-1, -1, 0]])
        original = np.array([[0, 1, 2]])
        valid = np.array([[1, 0, 3]])
        np.testing.assert_array_equal(clean_topology(xyz, original, valid, 3), valid)
        self.assertFalse(len(clean_topology(xyz, original, np.array([[0, 7, 3]]), 3)))
        self.assertTrue(intersections(xyz, np.array([[4, 5, 6]]), valid)[0])
        self.assertFalse(intersections(xyz, original, valid)[0])

    def test_edge_copy_keeps_old_uv_colours_history_and_rejects_repetition(self):
        p, f = wall()
        center = p[f].mean(1)
        hole = (abs(center[:, 0]) < .105) & (abs(center[:, 1]-.9) < .105)
        ids, inverse = np.unique(f[~hole], return_inverse=True)
        p, f = p[ids].astype('f'), inverse.reshape(-1, 3)
        rows = camera_rows([view(-.08), view(.08)])
        views = list(cameras(rows))
        with tempfile.TemporaryDirectory() as directory, redirect_stdout(io.StringIO()):
            root = Path(directory)
            base, output = root/'before.zip', root/'after.zip'
            pack_mesh(p, f, np.full(p.shape,.6), root/'room.glb', preserve_order=True)
            survey = dict(cameras=rows, sources=[dict(key=source_key('edge'), count=2)])
            report, support = coverage(mesh_of(p, f), views, survey=survey)
            previous = dict(addedTriangles=3, missingAfter=2*9216-sum(survey['hits']))
            surface = dict(report, planes=1, previewTriangles=0, repair=previous, balance=dict(
                vertices=len(p), corrected=len(p), offsets=[0, 0], observations=2*len(p)))
            capture = dict(registered=2, origin=[0,0,0], floor='arkit', input='arkit', surface=surface)
            data = dict(version=1, name='room', capture=capture, size=[2,2.5,3])
            files = {'survey.json':json.dumps(survey).encode(), 'room.glb':(root/'room.glb').read_bytes(),
                     'uv.bin':bytes([5])*(12*len(f)), 'support.bin':support.tobytes(),
                     'balance.bin':bytes([128])*4*len(p)}
            save_copy(base, data, files)
            original = base.read_bytes()
            files, data, survey = read_package(base, edge=True)
            stats = stitch(files, data, survey, views, [np.full((100,120),1000,'u2')]*2,
                           lambda i:np.full((100,120,3),128,'u1'), root, [])
            self.assertEqual(data['capture']['surface']['repair'], previous)
            self.assertEqual(stats['missingBefore'], previous['missingAfter'])
            self.assertGreater(stats['missingBefore'], stats['missingAfter'])
            save_copy(output, data, files)
            result = compare(base, output, native=True, preview=True)
            visual = result['preview']
            self.assertLessEqual(visual['emptyBefore'], result['grids'][0]['missed'])
            self.assertLessEqual(visual['emptyAfter'], visual['rays'])
            self.assertGreater(result['sharedEdges'], 0)
            self.assertEqual(result['maxMovementMM'], 0)
            for grid in result['grids']:
                self.assertGreater(grid['recovered'], 0)
                self.assertEqual(grid['lost']+grid['nearerOver5cm']+grid['fartherOver5cm'], 0)
            for mode in ('edge', 'refine', 'repair'):
                with self.assertRaisesRegex(ValueError, 'Edge refinement'):
                    read_package(output, **{mode:True})
            self.assertEqual(original, base.read_bytes())

    def test_repair_rejects_changed_intrinsics_or_missing_scan_identity(self):
        original = dict(cameras=camera_rows([view(0)]), sources=[dict(key=source_key('a'),count=1)], hits=[5200])
        require_matching(original, dict(original, hits=[6100]))
        for other in [dict(original, sources=[dict(key=source_key('b'),count=1)]),
                      dict(original, cameras=camera_rows([view(.01)])),
                      dict(original, cameras=[original['cameras'][0][:9]+[110,105,60,50,100,120]]),
                      dict(original, sources=[dict(key='',count=1)])]:
            with self.assertRaises(ValueError):
                require_matching(original, other)

    def test_repair_preserves_original_glb_uv_and_reports_actual_hole(self):
        p, f = wall()
        p = p.astype('f')
        center = p[f].mean(1)
        hole = (abs(center[:, 0]) < .12) & (abs(center[:, 1]-.9) < .12)
        rows = camera_rows([view(-.09), view(.09)])
        with tempfile.TemporaryDirectory() as directory, redirect_stdout(io.StringIO()):
            root = Path(directory)
            def package(name, faces):
                ids, index = np.unique(faces, return_inverse=True)
                path = root / name
                glb = root/'room.glb'
                pack_mesh(p[ids], index.reshape(-1,3), np.full((len(ids),3),.55), glb, preserve_order=True)
                survey = dict(cameras=rows, sources=[dict(key=source_key('r'), count=2)])
                report, support = coverage(mesh_of(p[ids], index.reshape(-1,3)), list(cameras(rows)), survey=survey)
                info = dict(registered=2,origin=[0,0,0],floor='arkit',input='arkit',
                            surface=dict(report,planes=1,previewTriangles=0))
                data = dict(version=1,name='room',capture=info,size=[2,2.5,3])
                with ZipFile(path, 'w') as z:
                    z.writestr('scene.json',json.dumps(data))
                    z.writestr('survey.json',json.dumps(survey))
                    z.writestr('room.glb',glb.read_bytes())
                    z.writestr('uv.bin',bytes([5])*(12*len(faces)))
                    z.writestr('support.bin',support.tobytes())
                return path
            base = package('before.zip', f[~hole])
            other = package('other.zip', f)
            output = root/'after.zip'
            saved = base.read_bytes(), other.read_bytes()
            result = repair(base, other, output)
            self.assertGreater(result['addedTriangles'], 10)
            self.assertEqual(result['improvedViews'], 2)
            checked = compare(base, output, native=True)
            self.assertEqual(checked['maxMovementMM'], 0)
            for grid in checked['grids']:
                self.assertGreater(grid['recovered'], 0)
                self.assertEqual(grid['lost']+grid['nearerOver5cm']+grid['fartherOver5cm'], 0)
            with ZipFile(output) as z:
                survey = check_survey(json.loads(z.read('survey.json')), 2)
            self.assertTrue(result['targets'])
            for item in result['targets']:
                key = str(item['frame'])
                self.assertGreater(item['recoveredRays'], 0)
                self.assertEqual(gap_mask(survey['repairHits'][key]).sum(), item['recoveredRays'])
                self.assertEqual(gap_mask(survey['repairGaps'][key]).sum(), item['gapRays'])
            for a,b,c in [(base,other,base), (base,base,root/'same.zip'), (output,other,root/'again.zip')]:
                with self.assertRaises(ValueError):
                    repair(a,b,c)
            self.assertEqual(saved, (base.read_bytes(),other.read_bytes()))

    def test_alternate_surface_requires_real_camera_motion_and_matching_counts(self):
        p,f = wall()
        center = p[f].mean(1)
        keep = (abs(center[:,0])>.09) | (abs(center[:,1]-.9)>.09)
        views = [view(0),view(0)]
        def counts(faces):
            s = {}
            coverage(mesh_of(p,faces),views,survey=s)
            return s['hits']
        args = ((p,f[keep]), (p,f,p), views, counts(f[keep]),counts(f))
        with redirect_stdout(io.StringIO()):
            self.assertIsNone(patches(*args,[2,2.5,3]))
            with self.assertRaisesRegex(ValueError,'Space statistics'):
                patches(*args[:3], [0,0],args[-1],[2,2.5,3])

    def test_requires_baseline_and_vetoes_contradictions(self):
        p, f = wall()
        center = p[f].mean(1)
        f = f[(abs(center[:, 0])>.08) | (abs(center[:, 1]-.9)>.08)]
        ids, remap = np.unique(f, return_inverse=True)
        def patch(xs, ds, colors, batch=120000):
            return recover(p[ids], remap.reshape(-1, 3), [view(x) for x in xs],
                           [np.full((100,120), d, 'u2') for d in ds],
                           lambda i: np.full((100,120,3), colors[i], 'u1'), [2,2.5,3], batch_size=batch)
        good = patch([0,.16], [1000,1000], [150,155])
        self.assertIsNotNone(good)
        self.assertGreater(len(good[1]), 20)
        separate = patch([0,.16], [1000,1000], [150,155], batch=1)
        for a, b in zip(good, separate):
            np.testing.assert_array_equal(a, b)
        self.assertIsNone(patch([0,.16,.08], [1000,1000,1750], [150,155,150], batch=1))
        self.assertTrue((abs(good[0][:, 2]-1)<1e-5).all())
        self.assertIsNone(patch([0,0], [1000,1000], [150,155]))
        self.assertIsNone(patch([0,.16], [1000,1000], [150,20]))
        self.assertIsNone(patch([0,.16,.08], [1000,1000,1750], [150,155,150]))
        self.assertIsNone(patch([0,.16], [1000,1100], [150,155]))

    def test_does_not_cover_observed_openings_even_with_two_layers(self):
        p, f = wall()
        tri = np.array([[0,1,2],[3,4,5]])
        v = np.array([[-.1,.8,.65],[.1,.8,.65],[0,1,.65]])
        self.assertFalse(len(clear_sightlines(caster(p, f), np.vstack((v, v+[0,0,.15])), tri, [view(0)])))

    def test_plane_correction_locks_boundary_and_unsupported_vertices(self):
        p, f = wall()
        p[:, 2] += .004*np.sin(p[:, 0]*42)*np.cos(p[:, 1]*55)
        anchors = surface_anchors([dict(kind='wall',boundary=[[-.5,.36,1],[.5,.36,1],[.5,1.44,1],[-.5,1.44,1]])])
        support = np.where(p[:, 0] < -.1, 1, 2)
        new = straighten(mesh_of(p, f), anchors, support)
        locked = (p[:,0] < -.1) | (abs(p[:,0])>.47)
        np.testing.assert_array_equal(new[locked], p[locked])
        np.testing.assert_allclose(new[:,:2], p[:,:2])
        self.assertLessEqual(np.linalg.norm(new-p,axis=1).max(),.008001)
        metrics = wall_metrics(p,new,f)
        self.assertGreater(metrics['wallEdges'], 500)
        self.assertLess(metrics['bendAfter'], metrics['bendBefore'])
        np.testing.assert_array_equal(straighten(mesh_of(p, f), [], support),p)

    def test_keeps_order_and_exact_color_indices_after_export(self):
        p, f = wall()
        p[:, 2] += np.sin(p[:, 1])*.00317
        colors = np.random.default_rng(200).random(p.shape)
        with tempfile.TemporaryDirectory() as directory:
            dest = Path(directory)/'test.glb'
            pack_mesh(p,f,colors,dest,preserve_order=True)
            xyz, faces, rgb = decode_glb(dest.read_bytes())
        np.testing.assert_array_equal(xyz,p.astype('f'))
        np.testing.assert_array_equal(faces,f)
        linear = np.where(colors<=.04045,colors/12.92,((colors+.055)/1.055)**2.4)
        np.testing.assert_array_equal(rgb,np.rint(linear*255))

    def test_exposure_range_and_depth_layers(self):
        mask = np.ones((96,96),bool)
        depth = np.full((96,96),370,'u2')
        im = np.full((96,96,3),100,'u1')
        self.assertEqual(cue(im,depth,mask),'near')
        depth[45:] = 1300
        self.assertEqual(cue(im,depth,mask),'layers')
        im[:25] = 255
        self.assertEqual(cue(im,depth,mask),'glare')
        self.assertEqual(cue(im*0,None,mask),'overlap')

    def test_historical_baseline_and_worse_coverage(self):
        old = dict(weakViews=1,comparison=dict(count=1, before=dict(weakViews=1),
                                               targets=[dict(frame=1,before=.1,after=.7)]))
        result = dict(weakViews=0, refinement={})
        update_report(old,result,[7000,8200],[7800,8520])
        self.assertEqual(result['comparison']['before'],old['comparison']['before'])
        self.assertAlmostEqual(result['comparison']['targets'][0]['after'],7800/9216,4)
        self.assertEqual(result['refinement']['missingBefore']-result['refinement']['missingAfter'],1120)
        with self.assertRaises(ValueError):
            update_report(dict(weakViews=0),result,[8100],[7800])


if __name__ == '__main__':
    unittest.main()
