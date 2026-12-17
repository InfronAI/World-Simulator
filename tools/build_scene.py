"""Fuse a calibrated RGB-D capture, then build a static room for the viewer."""
import argparse
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

import cv2
import numpy as np

from color import colorize, depth_mm

HERE = Path(__file__).resolve().parent
IMAGE_WIDTH = 384
N_FEATURES = 340


def image(path, flags=cv2.IMREAD_COLOR):
    frame = cv2.imread(str(path), flags)
    if frame is None:
        raise ValueError(f'Cannot read {path}')
    return frame


def load_capture(folder):
    data = json.loads((folder / 'capture.json').read_text())
    size = np.asarray(data['size'], dtype=float)
    if size.shape != (3,) or not np.all((size > 0) & (size < 100)):
        raise ValueError('size must contain three positive room dimensions in meters, each below 100')
    if not data['frames']:
        raise ValueError('No RGB-D frames')
    for i, frame in enumerate(data['frames']):
        for key in ('rgb', 'depth'):
            frame[key] = folder / frame[key]
        k = np.asarray(frame['intrinsics'], dtype=float)
        if k.shape != (4,) or not np.isfinite(k).all() or np.any(k[:2] <= 0):
            raise ValueError(f'Frame {i} requires [fx, fy, cx, cy] in pixels')
        pose = np.asarray(frame['cameraToWorld'], dtype=float)
        if (pose.shape != (4, 4) or not np.isfinite(pose).all() or
                not np.allclose(pose[3], [0, 0, 0, 1]) or
                not np.allclose(pose[:3, :3].T @ pose[:3, :3], np.eye(3), atol=.002) or
                np.linalg.det(pose[:3, :3]) < 0):
            raise ValueError(f'Frame {i} requires a right-handed 4x4 cameraToWorld pose')
        frame['cameraToWorld'] = pose
    for obj in data.get('objects', []):
        if not 0 <= obj['frame'] < len(data['frames']):
            raise ValueError(f'Invalid evidence frame for {obj["name"]}')
    for query in data.get('queries', []):
        query['rgb'] = folder / query['rgb']
    if 'mesh' in data:
        data['mesh'] = folder / data['mesh']
    if (folder / 'LICENSE.txt').is_file():
        data['license'] = folder / 'LICENSE.txt'
    return data


def fuse(frames, voxel, motion=False, alignment_error=0):
    import open3d as o3d
    integration = o3d.pipelines.integration
    volume = integration.ScalableTSDFVolume(
        # Monocular residuals do not get smaller with the voxel spacing.
        voxel_length=voxel, sdf_trunc=min(.23, np.clip(5 * voxel, .17, .21) + alignment_error) if motion else voxel * 4,
        color_type=integration.TSDFVolumeColorType.RGB8,
    )
    for i, frame in enumerate(frames):
        color = image(frame['rgb'])
        depth = depth_mm(frame)
        if depth.dtype != np.uint16 or depth.shape != color.shape[:2]:
            raise ValueError('Depth must be a registered 16-bit millimeter image matching the RGB dimensions')
        h, w = depth.shape
        intrinsic = o3d.camera.PinholeCameraIntrinsic(w, h, *frame['intrinsics'])
        rgbd = o3d.geometry.RGBDImage.create_from_color_and_depth(
            o3d.geometry.Image(cv2.cvtColor(color, cv2.COLOR_BGR2RGB)), o3d.geometry.Image(depth),
            depth_scale=1000, depth_trunc=5.5, convert_rgb_to_intensity=False,
        )
        volume.integrate(rgbd, intrinsic, np.linalg.inv(frame['cameraToWorld']))
        if i % 100 == 0:
            print(f'Fusing {i+1}/{len(frames)}', flush=True)
    return volume.extract_triangle_mesh()


def make_mesh(data, output, voxel, use_mesh, recovery=None):
    import open3d as o3d
    if use_mesh:
        recovery = None
        mesh = o3d.io.read_triangle_mesh(str(data['mesh']))
        mesh.transform(np.asarray(data.get('alignment', np.eye(4))))
    else:
        frames = data['frames'] + data.get('extras', [])
        mesh = fuse(frames, voxel, motion=recovery is not None and recovery.motion)
    x, y, z = data['size']
    mesh = mesh.crop(o3d.geometry.AxisAlignedBoundingBox([-x/2, -.15, -z/2], [x/2, y, z/2]))
    if not mesh.has_triangles() or not mesh.has_vertex_colors():
        raise ValueError('Expected a non-empty colored mesh. Check camera axes and scene bounds.')
    # Isolated patches in the scan do not provide stable surfaces for measurement.
    if recovery:
        mesh = recovery.trim(mesh)
    else:
        labels, counts, _ = mesh.cluster_connected_triangles()
        mesh.remove_triangles_by_mask(np.asarray(counts)[np.asarray(labels)] < min(380, max(counts)))
        mesh.remove_unreferenced_vertices()
    print(f'{len(mesh.vertices):,} vertices, {len(mesh.triangles):,} triangles', flush=True)
    if not use_mesh:
        print('Refining surface colors', flush=True)
        colorize(mesh, frames, dense=bool(recovery))
    report = None
    if recovery:
        print('WS {"percent":89,"text":"Go back to all the planes, check the gaps and generate a stand-alone supplement"}', flush=True)
        report, preview = recovery.evaluate(mesh, frames, data['size'])
        if preview is not None:
            pack_mesh(*preview, output / 'preview.glb')
    pack_mesh(mesh.vertices, mesh.triangles, mesh.vertex_colors, output / 'room.glb')
    return report


def pack_mesh(vertices, faces, colors, target, *, preserve_order=False):
    with tempfile.TemporaryDirectory() as folder:
        tmp = Path(folder)
        np.asarray(vertices, dtype='<f4').tofile(tmp / 'vertices')
        np.asarray(faces, dtype='<u4').tofile(tmp / 'faces')
        rgb = np.clip(np.asarray(colors), 0, 1)
        linear = np.where(rgb <= .04045, rgb / 12.92, ((rgb + .055) / 1.055) ** 2.4)
        np.round(np.clip(linear, 0, 1) * 255).astype(np.uint8).tofile(tmp / 'colors')
        flags = ['--preserve-order'] if preserve_order else []
        subprocess.run(['node', HERE / 'pack-mesh.mjs', tmp, target, *flags], check=True)


def make_index(frames, output, extras=()):
    """ORB descriptors with positions from depth. One partition per keyframe."""
    orb = cv2.ORB_create(nfeatures=N_FEATURES, edgeThreshold=16, fastThreshold=10, nlevels=6)
    counts = []
    with (output / 'features.bin').open('wb') as stream:
        keyframes = [f for group in (frames, extras) for f in group[::max(1, round(len(group) / 160))]]
        for f in keyframes:
            gray = image(f['rgb'], cv2.IMREAD_GRAYSCALE)
            depth = depth_mm(f)
            if depth.dtype != np.uint16 or depth.shape != gray.shape:
                raise ValueError(f'Invalid depth image for {f["rgb"]}')
            h, w = gray.shape
            k = IMAGE_WIDTH / w
            resized = cv2.resize(gray, (IMAGE_WIDTH, round(h * k)))
            points, desc = orb.detectAndCompute(resized, None)
            if len(points) < 12:
                continue
            uv = np.array([p.pt for p in points]) / k
            samples = np.rint(uv).astype(int)
            z = depth[samples[:, 1], samples[:, 0]].astype(float) / 1000
            keep = (z > .15) & (z < 5.5)
            fx, fy, cx, cy = f['intrinsics']
            rays = np.column_stack(((uv - [cx, cy]) / [fx, fy], np.ones(len(uv))))
            c2w = f['cameraToWorld']
            xyz = (rays * z[:, None]) @ c2w[:3, :3].T + c2w[:3, 3]
            if keep.sum() < 12:
                continue
            desc[keep].tofile(stream)
            xyz[keep].astype('<f4').tofile(stream)
            counts.append(int(keep.sum()))
    print(f'{sum(counts):,} 3D features across {len(counts)} keyframes')
    _, width = image(frames[0]['rgb']).shape[:2]
    return dict(counts=counts, width=IMAGE_WIDTH, focal=frames[0]['intrinsics'][0] / width)


def write_image(path, frame, options=()):
    if not cv2.imwrite(str(path), frame, list(options)):
        raise OSError(f'Cannot write {path}')


def save_objects(data, output):
    records = []
    for i, obj in enumerate(data.get('objects', [])):
        frame_id = obj['frame']
        frame = data['frames'][frame_id]
        path = f'frames/{frame_id}.jpg'
        write_image(output / path, image(frame['rgb']), [cv2.IMWRITE_JPEG_QUALITY, 97])
        records.append(dict(id=str(i), name=obj['name'], terms=obj.get('terms', ''),
                            pinned=obj.get('pinned', False), frame=path,
                            center=np.round(obj['center'], 4).tolist(), size=np.round(obj['size'], 4).tolist(),
                            yaw=round(float(obj.get('yaw', 0)), 5)))
    return records


def build(data, output, voxel=.016, use_mesh=False, index_only=False, recovery=None):
    output.mkdir(exist_ok=True, parents=True)
    (output / 'frames').mkdir(exist_ok=True)
    if index_only and not (output / 'room.glb').is_file():
        raise ValueError('--index-only requires an existing room.glb in the output folder')
    report = None if index_only else make_mesh(data, output, voxel, use_mesh, recovery)
    features = make_index(data['frames'], output, () if use_mesh else data.get('extras', []))
    objects = save_objects(data, output)
    queries = []
    for i, query in enumerate(data.get('queries', [])):
        path = f'frames/query-{i}.png'
        write_image(output / path, image(query['rgb']))
        queries.append(dict(label=query['label'], image=path))
    manifest = dict(version=1, name=data['name'], source=data.get('source', 'RGB-D'),
                    size=data['size'], objects=objects, queries=queries,
                    frameCount=len(data['frames']) + (0 if use_mesh else len(data.get('extras', []))), features=features)
    (output / 'scene.json').write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n')
    if 'license' in data:
        destination = output / 'LICENSE.txt'
        if data['license'].resolve() != destination.resolve():
            shutil.copyfile(data['license'], destination)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('capture', type=Path)
    parser.add_argument('output', type=Path, help='Scene directory or a .zip file')
    parser.add_argument('--demo', action='store_true', help='Read the example ARKitScenes scans instead of capture.json')
    parser.add_argument('--use-mesh', action='store_true', help='Use a registered colored mesh instead of TSDF fusion')
    parser.add_argument('--index-only', action='store_true', help='Keep an already-built room.glb')
    parser.add_argument('--voxel', type=float, default=.016)
    args = parser.parse_args()
    if args.demo:
        from sunroom import demo
        capture = demo(args.capture)
    else:
        capture = load_capture(args.capture)
    if not np.isfinite(args.voxel) or args.voxel <= 0:
        parser.error('--voxel must be a positive length in meters')
    if args.use_mesh and 'mesh' not in capture:
        parser.error('--use-mesh requires a registered mesh in capture.json')
    if args.output.suffix.lower() == '.zip':
        if args.index_only:
            parser.error('--index-only requires a scene directory')
        with tempfile.TemporaryDirectory() as staging:
            folder = Path(staging)
            build(capture, folder, args.voxel, args.use_mesh)
            args.output.parent.mkdir(exist_ok=True, parents=True)
            with ZipFile(args.output, 'w', ZIP_DEFLATED) as archive:
                for file in sorted(folder.rglob('*')):
                    if file.is_file():
                        archive.write(file, file.relative_to(folder))
    else:
        build(capture, args.output, args.voxel, args.use_mesh, args.index_only)
