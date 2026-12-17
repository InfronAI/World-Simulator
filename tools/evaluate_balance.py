"""Score the actual stored layer, or refit without every fourth photo.

Only front hits on the unchanged mesh are scored. The original atlas and
mesh may use the validation photos. Exposure for a held-out frame is
interpolated inside its original scan, never from the validation image.
"""
import argparse
import json
import tempfile
from pathlib import Path

import cv2
import numpy as np

from balance import balance, expose
from evaluate_preview import front_hits, layer
from evaluate_texture import gradient, render, sample, smooth, srgb
from retexture import originals, read_package
from survey import cameras, camera_rays, decode_glb


def held_out(sources):
    start = 0
    for source in sources:
        end = start + source['count']
        yield from range(start, end, 4)
        start = end


def interpolate(offsets, sources, omit):
    start = 0
    for source in sources:
        end = start + source['count']
        test = [i for i in range(start, end) if i in omit]
        train = [i for i in range(start, end) if i not in omit]
        if train:
            offsets[test] = np.interp(test, train, offsets[train])
        start = end


def lowpass(image):
    # Approximate hardware mip level 1 and four bounded bilinear taps.
    x = image.astype('f')/255.
    linear = np.where(x < .04045, x/12.92, ((x+.055)/1.055)**2.4)
    return cv2.resize(linear, (2048, 2048), interpolation=cv2.INTER_AREA)


def shade(mesh, rays, tiles_low, rgba, offset, enhanced):
    _, faces, _, colors, tiles = mesh
    hit, ids, faces_at, dist, front, depth = front_hits(mesh, rays)
    wins = front & (depth[ids] == dist)
    ix = ids[wins]
    if not len(ix):
        return np.zeros((3, len(depth), 3), 'u1'), np.zeros(len(depth), bool)
    tri = faces_at[wins]
    uv = hit['primitive_uvs'].numpy()[wins]
    bary = np.column_stack([1-uv.sum(1), uv])
    def interp(x):
        return np.einsum('ij,ijk->ik', bary, x)
    prior = interp(colors[faces[tri]])
    rgba_hit = interp(rgba[faces[tri]])
    alpha = rgba_hit[:, 3:]
    base = rgba_hit[:, :3]/np.maximum(.0001, alpha)
    if tiles is None:
        old = np.rint(srgb(prior)*255)
    else:
        old = render(*tiles, tri, bary, prior, enhanced)
        uv, atlas, weight = tiles
        xy = interp(uv[tri])
        pix = sample(atlas, xy).astype('f')/255
        coarse = srgb(sum(sample(tiles_low, (xy+[dx, dy])*.5)
                          for dx in (-1.5, 1.5) for dy in (-1.5, 1.5))*.25)
        amount = .90*smooth((weight[tri]*bary).sum(1)/.95)[:, None]
        base += amount*(pix-(.84*coarse+.16*base))
    result = [old]
    for gain in (1, np.exp(offset)):
        tone = expose(255*np.clip(base, 0, 1), gain)
        result.append(np.rint(old*(1-alpha)+tone*alpha))
    outputs = np.zeros((3, len(depth), 3), 'u1')
    outputs[:, ix] = np.array(result)
    return outputs, np.isfinite(depth)


def metrics(outputs, valid, reference):
    h, w = reference.shape[:2]
    mask = cv2.erode(valid.reshape(h, w).astype('u1'), np.ones((3, 3), 'u1')) > 0
    if mask.sum() < 100:
        return
    g = gradient(reference)
    flat = (g < 8) & mask
    sharp = (g > 50) & mask
    def score(result):
        diff = abs(result[mask].astype('f')-reference[mask])
        edge = gradient(result)
        return dict(mae=float(diff.mean()), edgeMAE=float(abs(g[mask]-edge[mask]).mean()),
                    flatEdge=float(edge[flat].mean()) if flat.any() else None,
                    sharpEdge=float(edge[sharp].mean()) if sharp.any() else None)
    return dict(pixels=int(mask.sum()), **{key:score(im.reshape(h, w, 3))
            for key, im in zip(('original','fixed','matched'), outputs)})


def evaluate(path, scans, copy, native, selected):
    cv2.setNumThreads(2)
    files, data, survey = read_package(path, balance=True)
    views = list(cameras(survey['cameras']))
    v, f, _ = decode_glb(files['room.glb'])
    omitted = set(held_out(survey['sources'])) if not copy else set()
    numbers = sorted(i+1 for i in omitted) if omitted else list(range(1, len(views)+1))
    if selected:
        if not set(selected) <= set(numbers):
            raise ValueError('Please select the frame number to participate in this validation.')
        numbers = list(dict.fromkeys(selected))
    with tempfile.TemporaryDirectory() as t:
        photos = originals(scans, Path(t), survey)
        if copy:
            new, meta, _ = read_package(copy, balance=True)
            expected = {'balance.bin', 'rim.bin'} if meta['capture']['surface']['balance'].get('rim') else {'balance.bin'}
            if (set(new) != set(files) | expected or
                    any(new[k] != payload for k, payload in files.items() if k != 'scene.json')):
                raise ValueError('Corrected copy differs in mesh, pose or texture.')
            values = np.frombuffer(new['balance.bin'], 'u1').reshape(len(v), 4)
            info = meta['capture']['surface']['balance']
        else:
            values, info = balance(v, f, views, photos, lambda *_:None, omitted)
        offsets = np.array(info['offsets'])
        interpolate(offsets, survey['sources'], omitted)
        rgba = values[:, [2, 1, 0, 3]].astype('f')/255
        rgba[:, :3] *= rgba[:, 3:]
        main = layer(files, 'room.glb')
        low = lowpass(main[-1][1]) if main[-1] else None
        records = []
        for number in numbers:
            view = views[number-1]
            h, w = map(int, view[2]) if native else (120, 120)
            if h*w > 1024**2:
                raise ValueError('The detection resolution is too high.')
            y, x = np.mgrid[:h, :w].astype('f')+.5
            rays = camera_rays(*view, x/w, y/h).reshape(-1, 6).astype('f')
            outputs, valid = shade(main, rays, low, rgba, offsets[number-1], 'texture' in data['capture']['surface'])
            image = photos[number-1].read()
            target = sample(image, np.stack([x/w, y/h], axis=-1)*image.shape[1::-1])
            scores = metrics(outputs, valid, target)
            if scores:
                records.append(dict(frame=number, **scores))
    if not records:
        raise ValueError('Not enough live reference pixels.')
    result = dict(heldOut=len(omitted), native=native, scored=len(records),
                  vertices=len(v), corrected=info['corrected'], pixels=sum(r['pixels'] for r in records))
    for key in ('original','fixed','matched'):
        averages = {}
        for name in records[0][key]:
            values = [r[key][name] for r in records if r[key][name] is not None]
            averages[name] = round(float(np.mean(values)), 3) if values else None
        delta = [r[key]['mae']-r['original']['mae'] for r in records]
        result[key] = dict(**averages, improved=sum(d<0 for d in delta), worse=sum(d>0 for d in delta))
    return dict(**result, frames=records)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scene', type=Path)
    parser.add_argument('--copy', type=Path, help='Compare a saved copy. Without it, refit excluding every fourth view.')
    parser.add_argument('--scan', type=Path, action='append', required=True)
    parser.add_argument('--frame', type=int, action='append')
    parser.add_argument('--native', action='store_true')
    args = parser.parse_args()
    print(json.dumps(evaluate(args.scene, args.scan, args.copy, args.native, args.frame), indent=2))
