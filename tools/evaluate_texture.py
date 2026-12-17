"""Compare an original and an upgraded atlas without modifying the scenes.

CPU rendering at the recorded camera resolution, without GPU mipmaps, anisotropy
or distance fade. Validation views did not supply atlas tiles. They may have
contributed depth or vertex colors to the common underlying reconstruction.
"""
import argparse
import json
import tempfile
from pathlib import Path
from zipfile import ZipFile

import cv2
import numpy as np
import open3d as o3d

from retexture import originals, read_package
from survey import cameras, camera_rays, decode_glb
from texture_detail import SIZE, DETAIL_SIZE, match_tiles


def sample(image, xy):
    # OpenCV remap has a signed 16-bit dimension limit.
    flat = (xy.reshape(-1, 2) - .5).astype('f')
    parts = [cv2.remap(image, part[:, None, :], None, cv2.INTER_LINEAR,
                       borderMode=cv2.BORDER_REPLICATE)[:, 0]
             for part in np.array_split(flat, len(flat)//30000+1)]
    return np.concatenate(parts).reshape(*xy.shape[:-1], 3)


def atlas(files, faces, vertex_count):
    corners = np.frombuffer(files['uv.bin'], '<u2').reshape(len(faces), 3, 2)
    values = corners[:, :, 0].astype('u4') + corners[:, :, 1].astype('u4') * 65536
    # Mirror photoGeometry. A shared vertex takes the fused color on every
    # incident face if even one of its source coordinates disagrees.
    first = np.zeros(vertex_count, 'u4')
    first[faces] = values
    seam = np.zeros(vertex_count, bool)
    seam[faces[values != first[faces]]] = True
    first[seam] = 0
    jpeg = files['atlas.jpg']
    image = cv2.imdecode(np.frombuffer(jpeg, 'u1'), cv2.IMREAD_COLOR)
    if image is None or image.shape[:2] not in ((SIZE, SIZE), (DETAIL_SIZE, DETAIL_SIZE)):
        raise ValueError('Note size does not match.')
    uv = corners * (image.shape[0]/65535.)
    a, b = np.diff(uv, axis=1).transpose(1, 0, 2)
    area = .5*np.abs(a[:, 0]*b[:, 1] - a[:, 1]*b[:, 0]).sum()
    summary = dict(jpegBytes=len(jpeg), areaPx=round(float(area), 1), seamVertices=int(seam.sum()))
    return uv, image, (first[faces] > 0).astype('f'), seam, summary


def srgb(x):
    return np.where(x < .0031308, x*12.92, 1.055*np.maximum(x, 0)**(1/2.4)-.055)


def smooth(x):
    x = np.clip(x, 0, 1)
    return x*x*(3-2*x)


def render(uv, image, weight, face, bary, colors, enhanced):
    xy = np.einsum('ij,ijk->ik', bary, uv[face])
    photo = sample(image, xy).astype('f')/255.
    linear = np.where(photo < .04045, photo/12.92, ((photo+.055)/1.055)**2.4)
    alpha = .9*smooth((weight[face]*bary).sum(1)/.95)[:, None]
    if enhanced:
        mismatch = np.max(np.abs(srgb(colors)-photo), axis=1)[:, None]
        alpha *= 1.-.75*smooth((mismatch-.14)/.36)
    return np.clip(np.rint(srgb(colors*(1-alpha)+linear*alpha)*255.), 0, 255).astype('u1')


def gradient(image):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).astype('f')
    return np.hypot(cv2.Sobel(gray, -1, 1, 0), cv2.Sobel(gray, -1, 0, 1))


def validation_frames(survey, assigned):
    start = 0
    for source in survey['sources']:
        end = start+source['count']
        pool = [i for i in range(start, end) if i not in assigned]
        # Up to eight across each pass, avoiding its first and last few exposures.
        margin = min(5, max(0, (len(pool)-8)//2))
        stop = len(pool)-max(1, margin)
        for i in np.rint(np.linspace(margin, stop, min(len(pool), 8))).astype(int):
            yield pool[i]
        start = end


def compare(base, detail, scans, root):
    cv2.setNumThreads(2)
    files, _, survey = read_package(base)
    with ZipFile(detail) as z:
        changed = {'scene.json', 'uv.bin', 'atlas.jpg'}
        if (sum(i.file_size for i in z.infolist()) > 128*1024**2 or set(z.namelist()) != set(files)
                or any(z.read(k) != files[k] for k in files.keys()-changed)
                or not json.loads(z.read('scene.json'))['capture']['surface'].get('texture')):
            raise ValueError('We need a copy of the same scene.')
        new = {k: z.read(k) for k in changed}
    vertices, faces, colors = decode_glb(files['room.glb'])
    views = list(cameras(survey['cameras']))
    labels, coords, match = match_tiles(vertices, faces, files['uv.bin'], views)
    photos = originals(scans, root, survey)
    layers = [atlas(data, faces, len(vertices)) for data in (files, new)]
    old, fresh = layers
    used = labels >= 0
    if (not np.array_equal(old[2], fresh[2]) or not np.array_equal(old[3], fresh[3])
            or not np.array_equal(fresh[0][:, 0, 0] > 0, used)):
        raise ValueError('Changes in the seams or coverage of old and new textures.')
    samples = np.array([[.5,.25,.25], [.25,.5,.25], [.25,.25,.5], [1/3]*3], 'f')
    ref = np.zeros((len(faces), len(samples), 3), 'f')
    for label, shot in match.items():
        image = photos[shot].read()
        sub = labels == label
        ref[sub] = sample(image, samples @ (coords[sub]*image.shape[:2][::-1]))
    for uv, image, _, _, summary in layers:
        summary['sourceMAE'] = round(float(np.abs(sample(image, samples @ uv[used])-ref[used]).mean()), 3)
    mesh = o3d.t.geometry.RaycastingScene()
    mesh.add_triangles(o3d.core.Tensor(vertices), o3d.core.Tensor(faces))
    vertex_colors = colors[:, ::-1].astype('f')/255.
    measures, frames = [], []
    for i in validation_frames(survey, set(match.values())):
        image = photos[i].read()
        h, w = image.shape[:2]
        y, x = np.mgrid[:h, :w].astype('f')+.5
        rays = camera_rays(*views[i], x/w, y/h)
        hit = mesh.cast_rays(o3d.core.Tensor(rays.astype('f')), nthreads=4)
        depth = hit['t_hit'].numpy()
        ids = hit['primitive_ids'].numpy().astype('i')
        ids[ids < 0] = 0
        mask = (depth > .25) & (depth < 4.8) & used[ids] & np.any(old[2][ids] > 0, axis=-1)
        valid = cv2.erode(mask.astype('u1'), np.ones((3,3), 'u1')) > 0
        if valid.sum() < 100:
            continue
        fi = ids[mask]
        bc = hit['primitive_uvs'].numpy()[mask]
        bary = np.column_stack([1-bc.sum(1), bc])
        rgb = np.einsum('ij,ijk->ik', bary, vertex_colors[faces[fi]])
        target = gradient(image)[valid]
        scores = []
        for n, layer in enumerate(layers):
            result = np.zeros_like(image)
            result[mask] = render(*layer[:3], fi, bary, rgb, n == 1)
            delta = np.abs(result[mask].astype('f')-image[mask])
            edge = gradient(result)[valid]
            scores.append([delta.mean(), np.sqrt((delta**2).mean()), edge.mean(), target.mean(),
                           np.abs(edge-target).mean()])
        measures.append(scores)
        frames.append(i+1)
    if not frames:
        raise ValueError('Not enough independent tab validation slots.')
    scores = np.asarray(measures, 'd')
    for layer, mean in zip(layers, scores.mean(0)):
        layer[-1].update(zip(['mae','rmse','edge','photoEdge','edgeMAE'], mean.round(3).tolist()))
    return dict(triangles=len(faces), photographed=int(used.sum()), areaRatio=round(fresh[-1]['areaPx']/old[-1]['areaPx'],3),
                validationFrames=frames, improvedMAE=int((scores[:, 1, 0] < scores[:, 0, 0]).sum()),
                before=old[-1], after=fresh[-1])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', type=Path, required=True)
    parser.add_argument('--detail', type=Path, required=True)
    parser.add_argument('--scan', type=Path, action='append', required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        print(json.dumps(compare(args.base, args.detail, args.scan, Path(folder)), indent=2))
