"""Synthetic calibrated images for both capture-time and later texture baking."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from zipfile import ZipFile

import cv2
import numpy as np

from build_scene import pack_mesh
from balance import expose, exposure_fit, fuse, project
from evaluate_balance import held_out, interpolate
from refine_surface import caster
from rim_color import encode
from retexture import balance_copy, build, link_evidence, originals
from scan_input import prepare
from survey import camera_rows, decode_glb, source_key
from texture import bake, reproject
from texture_detail import Photo, match_tiles, pack


class PhotoDetail(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name)
        y, x = np.mgrid[:768, :1024]
        image = np.stack([x//4, y//3, (x//16 % 2)*150+30], axis=-1).astype('u1')
        self.jpg = cv2.imencode('.jpg', image)[1].tobytes()
        original = root/'raw.jpg'
        original.write_bytes(self.jpg)
        self.frame = dict(rgb=original, intrinsics=[800.,800.,511.5,383.5],
                          cameraToWorld=np.diag([1.,-1.,-1.,1.]))
        self.photo = Photo.from_frame(self.frame)
        rgb = prepare([self.frame])[0][0]
        self.frame.update(rgb=root/'rgb.png', depth=root/'d.png')
        cv2.imwrite(str(self.frame['rgb']), rgb)
        cv2.imwrite(str(self.frame['depth']), np.full(rgb.shape[:2], 2000, 'u2'))
        self.view = (self.frame['cameraToWorld'], self.frame['intrinsics'], rgb.shape[:2])
        self.xyz = np.array([[-.5,-.3,-2], [.5,-.3,-2], [.5,.3,-2], [-.5,.3,-2]], 'f')
        self.faces = np.array([[0,1,2], [0,2,3]], 'u4')

    def test_fine_capture_preserves_seams_and_clips_unreferenced_pixels(self):
        report = {}
        layer = bake(self.xyz, self.faces, [dict(self.frame, original=self.photo)], report)
        self.assertEqual(report['texture'], dict(edge=1024, photos=1, charts=1, photographed=2, triangles=2))
        corners = np.frombuffer(layer['uv.bin'], '<u2').reshape(-1,3,2)
        np.testing.assert_equal(corners[0, [0,2]], corners[1, [0,1]])
        img = cv2.imdecode(np.frombuffer(layer['atlas.jpg'], 'u1'), cv2.IMREAD_COLOR)
        self.assertEqual(img.shape, (4096,4096,3))
        self.assertFalse(img[700:].any())
        xy = corners[0].astype('f')*(4096/65535)
        a, b = np.rint(xy.mean(0)).astype('i')
        self.assertGreater(img[b,a,0], 130)
        self.assertGreater(img[b,a,1], 140)
        self.assertEqual(Photo(self.photo.file, 1).size(), (768,1024))

    def test_reproject_rejects_an_occluded_duplicate_even_with_missing_depth(self):
        vertices = np.vstack((self.xyz, self.xyz*1.5))
        faces = np.vstack((self.faces, self.faces+4))
        shape = self.view[2]
        missing = np.zeros(shape, 'u2')
        gray = np.full((*shape, 3), 128, 'u1')
        linear = np.full(vertices.shape, 55, 'u1')
        files, meta = reproject(vertices, faces, linear, [self.view], [missing], lambda i:gray, [self.photo])
        self.assertEqual(meta['photographed'], 2)
        self.assertTrue(any(files['uv.bin'][:24]))
        self.assertEqual(files['uv.bin'][24:], bytes(24))
        # Where depth explicitly contradicts the surface, a colour match cannot override it.
        near = np.full(shape, 800, 'u2')
        self.assertEqual(reproject(vertices, faces, linear, [self.view], [near], lambda i:gray, [self.photo]),
                         ({}, None))

    def test_hd_atlas_preserves_normalized_corners(self):
        from evaluate_texture import atlas
        coords = np.array([[[.3,.5],[.4,.5],[.4,.7]],[[0,0]]*3], 'f')
        files, meta = pack(self.faces, np.array([0,-1], 'i'), coords, {0:self.photo}, size=6144)
        self.assertEqual(meta['atlas'], 6144)
        uv, img, *_ = atlas(files, self.faces, len(self.xyz))
        self.assertEqual(img.shape, (6144,6144,3))
        np.testing.assert_allclose(uv[0,1]-uv[0,0], [102.4,0], atol=.11)
        with self.assertRaises(ValueError):
            pack(self.faces, np.array([0,-1], 'i'), coords, {0:self.photo}, size=8192)

    def test_mixed_scans_keep_each_photos_native_resolution(self):
        high = self.root/'hd.jpg'
        cv2.imwrite(str(high), np.full((1152,1536,3), 190, 'u1'))
        coords = np.array([[[.3,.5],[.4,.5],[.4,.7]]]*2, 'f')
        photos = {0:self.photo, 1:Photo(high,0)}
        files, meta = pack(self.faces, np.array([0,1], 'i'), coords, photos)
        self.assertEqual((meta['minEdge'], meta['edge'], meta['fullEdgePhotos']), (1024,1536,1))
        corners = np.frombuffer(files['uv.bin'], '<u2').reshape(-1,3,2)*(4096/65535.)
        np.testing.assert_allclose(corners[:,1,0]-corners[:,0,0], [102.4,153.6], atol=.1)
        # For identical depth and angle, the higher resolution image wins.
        report = {}
        bake(self.xyz, self.faces, [dict(self.frame,original=p) for p in photos.values()], report)
        self.assertEqual(report['texture']['edge'], 1536)
        self.assertEqual(report['texture']['photos'], 1)

    def test_no_paint_on_unobserved_geometry_and_no_enlargement(self):
        labels = np.array([0,-1], 'i')
        coords = np.array([[[.3,.5],[.4,.5],[.4,.7]],[[0,0]]*3], 'f')
        files, _ = pack(self.faces, labels, coords, {0:self.photo})
        self.assertEqual(files['uv.bin'][12:], bytes(12))
        small = self.root/'small.jpg'
        cv2.imwrite(str(small), np.ones((192,256,3),'u1'))
        self.assertEqual(pack(self.faces, labels, coords, {0:Photo(small,0)}), ({},None))
        coords[0,1,1] = 1.001
        with self.assertRaises(ValueError):
            pack(self.faces, labels, coords, {0:self.photo})

    def test_refuses_ambiguous_or_inconsistent_projection(self):
        layer = bake(self.xyz, self.faces, [self.frame])
        args = self.xyz, self.faces, layer['uv.bin']
        self.assertEqual(match_tiles(*args, [self.view])[2], {0:0})
        with self.assertRaises(ValueError):
            match_tiles(*args, [self.view, self.view])
        with self.assertRaises(ValueError):
            match_tiles(*args, [(self.view[0], [300,300,200,200], self.view[2])])

    def archive(self, wrong=False):
        path = self.root/'scan.zip'
        rows, frames = [], []
        with ZipFile(path, 'w') as z:
            for i in range(10):
                pose = self.view[0].copy()
                pose[0,3] += i*.03
                rows.append((pose.copy(), *self.view[1:]))
                if wrong and i == 5:
                    pose[0,3] += .04
                name = f'rgb/{i:04d}.jpg'
                z.writestr(name, self.jpg)
                frames.append(dict(rgb=name, intrinsics=[800.,800.,511.5,383.5], cameraToWorld=pose.tolist()))
            z.writestr('scan.json', json.dumps(dict(id='track', format='world-capture-1', frames=frames)))
        return path, dict(cameras=camera_rows(rows), sources=[dict(key=source_key('track'), count=10)])

    def test_same_id_different_track_is_rejected(self):
        path, survey = self.archive(wrong=True)
        with self.assertRaisesRegex(ValueError, 'Track'):
            originals([path], self.root, survey)

    def test_occluded_vertex_does_not_take_colour_from_nearer_wall(self):
        xyz = np.vstack([self.xyz, [0, 0, -3], [0, 0, -1], [0, 0, -1.5]]).astype('f')
        normals = np.tile([0., 0., 1.], (len(xyz), 1)).astype('f')
        normals[-1] *= -1
        ids, uv, _ = project(xyz, normals, caster(xyz, self.faces), self.view)
        np.testing.assert_array_equal(ids, [0, 1, 2, 3, 5])
        np.testing.assert_allclose(uv[-1], [.5, .5], atol=.002)

    def test_exposure_and_disagreement(self):
        n = 24
        steps = np.linspace(-.5, .5, 11).astype('f')
        colors = np.tile(np.linspace(40., 210., n)[:, None], (1, 3))
        pixels = np.rint(expose(colors, np.exp(steps[:, None, None]))).reshape(-1, 3).astype('u1')
        ids, frame = np.tile(np.arange(n), len(steps)), np.repeat(np.arange(len(steps)), n)
        weight = np.ones(len(ids), 'f')
        offsets = exposure_fit(ids, frame, pixels, weight, len(steps))
        np.testing.assert_allclose(offsets, steps, atol=.08)
        output = fuse(ids, frame, pixels, weight, offsets, n)
        np.testing.assert_allclose(output[:, :3], colors, atol=1)
        self.assertTrue((output[:, 3] == 255).all())
        # Saturated conflicting observations, fewer than five, and no evidence.
        pixels[ids == 0] = np.arange(11)[:, None] % 2 * 255
        ok = (ids != 1) | (frame < 4)
        output = fuse(ids[ok], frame[ok], pixels[ok], weight[ok], offsets, n+1)
        np.testing.assert_array_equal(output[[0,1,n]], np.zeros((3,4)))

    def test_exposure_validation_stays_in_the_original_scan(self):
        sources = [dict(count=5), dict(count=6)]
        omit = set(held_out(sources))
        self.assertEqual(omit, {0,4,5,9})
        offsets = np.arange(11, dtype='f')
        offsets[list(omit)] = -99
        interpolate(offsets, sources, omit)
        np.testing.assert_equal(offsets, [1,1,2,3,3,6,6,7,8,9,10])

    def test_patch_samples_require_separate_camera_centres_and_three_views(self):
        xyz = np.array([[0, 0, 1], [.2, .3, 1]], 'f')
        eyes = np.array([[0, 0, 0], [.01, 0, 0], [.02, 0, 0]], 'f')
        ids = np.array([0, 1, 0, 1, 0])
        frames = np.array([0, 0, 1, 1, 2])
        rows = [(ids, frames, np.full((5, 3), 130, 'u1'), np.ones(5))]
        self.assertIsNone(encode(xyz, eyes, []))
        self.assertIsNone(encode(xyz, eyes, rows))
        eyes[2, 0] = .1
        data, info = encode(xyz, eyes, rows)
        self.assertEqual(info, dict(vertices=2, covered=1, samples=3))
        self.assertEqual(data[:24], xyz.tobytes())
        self.assertEqual(data[24:], b''.join(bytes([0, 0, i, 0, 130, 130, 130, 255]) for i in range(3)))

    def test_balance_repaired_copy_without_modifying_any_input(self):
        root = self.root
        pack_mesh(self.xyz, self.faces, np.ones_like(self.xyz)*.3, root/'room.glb')
        scan, survey = self.archive()
        data = dict(name='Room', version=1, capture=dict(input='arkit', registered=10,
                    surface={'planes':1, 'repair':{'addedTriangles':1}}))
        files = {'room.glb':(root/'room.glb').read_bytes(), 'survey.json':json.dumps(survey),
                 'support.bin':bytes([2]*4), 'features.bin':b'index', 'preview.glb':b'preview',
                 'scene.json':json.dumps(data)}
        src, dest = root/'old.zip', root/'new.zip'
        with ZipFile(src, 'w') as z:
            for key, payload in files.items():
                z.writestr(key, payload)
        before = src.read_bytes()
        with redirect_stdout(io.StringIO()):
            info = balance_copy(src, [scan], dest)
            self.assertEqual(info['corrected'], 4)
            self.assertEqual(len(info['offsets']), 10)
            with self.assertRaisesRegex(ValueError, 'Color correction has already been applied'):
                balance_copy(dest, [scan], root/'again.zip')
        self.assertEqual(src.read_bytes(), before)
        with ZipFile(src) as a, ZipFile(dest) as b:
            self.assertEqual(set(b.namelist()), set(a.namelist()) | {'balance.bin'})
            self.assertEqual(len(b.read('balance.bin')), 16)
            self.assertEqual({k for k in files if a.read(k)!=b.read(k)}, {'scene.json'})
        with self.assertRaises(ValueError):
            balance_copy(src, [scan], src)

    def test_renamed_evidence_requires_a_unique_exact_jpeg(self):
        rgb = cv2.imread(str(self.frame['rgb']))
        jpeg = cv2.imencode('.jpg', rgb, [cv2.IMWRITE_JPEG_QUALITY, 97])[1].tobytes()
        item = dict(frame='frames/add-1.jpg')
        args = dict(objects=[item]), {item['frame']:jpeg}
        link_evidence(*args, [self.photo]*2, dict(cameras=camera_rows([self.view]*2)))
        self.assertNotIn('cameraFrame', item)
        link_evidence(*args, [self.photo], dict(cameras=camera_rows([self.view])))
        self.assertEqual(item['cameraFrame'], 1)

    def test_only_texture_and_manifest_changed(self):
        root = self.root
        pack_mesh(self.xyz, self.faces, np.ones_like(self.xyz)*.3, root/'room.glb')
        mesh = (root/'room.glb').read_bytes()
        xyz, faces, _ = decode_glb(mesh)
        scan, survey = self.archive()
        data = dict(name='Room', version=1, capture=dict(input='arkit', registered=10, surface={'planes':1}))
        files = {'room.glb':mesh, 'survey.json':json.dumps(survey), 'support.bin':b'support',
                 'features.bin':b'index', 'preview.glb':b'preview', 'LICENSE.txt':b'conditions',
                 'scene.json':json.dumps(data), **bake(xyz, faces, [self.frame])}
        src, dest = root/'old.zip', root/'new.zip'
        with ZipFile(src, 'w') as z:
            for key, payload in files.items():
                z.writestr(key, payload)
        with redirect_stdout(io.StringIO()):
            self.assertEqual(build(src, [scan], dest)['edge'], 1024)
        with ZipFile(src) as a, ZipFile(dest) as b:
            self.assertEqual(set(a.namelist()), set(b.namelist()))
            self.assertEqual({k for k in files if a.read(k)!=b.read(k)}, {'scene.json','atlas.jpg','uv.bin'})
        with self.assertRaises(ValueError):
            build(src, [scan], src)


if __name__ == '__main__':
    cv2.setNumThreads(2)
    unittest.main(verbosity=2)
