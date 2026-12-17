"""A reversible display layer from matched iPhone photographs and fixed geometry.

Fit one exposure per image and a shared colour per vertex. No image, depth,
UV, position or face is replaced. The fourth byte gates the display layer.
"""
import cv2
import numpy as np
import open3d as o3d

from refine_surface import caster

MAX_OBSERVATIONS = 8_000_000
MAX_VERTICES = 1_000_000
MAX_VIEWS = 1080


def project(points, normals, scene, view):
    pose, (fx, fy, cx, cy), (h, w) = view
    origin = pose[:3, 3].astype('f')
    local = (points-origin) @ pose[:3, :3].astype('f')
    x, y, z = local.T
    inside = ((z > .2) & (z < 5.5) & (x*fx > (1-cx)*z) & (x*fx < (w-2-cx)*z)
              & (y*fy > (1-cy)*z) & (y*fy < (h-2-cy)*z))
    ids = np.flatnonzero(inside)
    rays = points[ids]-origin
    cosine = -(rays*normals[ids]).sum(1)/np.linalg.norm(rays, axis=1)
    front = cosine > .05
    ids = ids[front]
    if not len(ids):
        return ids, np.empty((0, 2)), cosine[front]
    # Ray parameter 1 is the vertex itself. Avoid counting the adjacent faces
    # at the endpoint and reject intervening surfaces of either orientation.
    query = np.column_stack([np.broadcast_to(origin, (len(ids), 3)), rays[front]])
    clear = ~scene.test_occlusions(o3d.core.Tensor(query), tnear=.003, tfar=.998, nthreads=3).numpy()
    ids = ids[clear]
    xy = (local[ids, :2]/z[ids, None]*[fx, fy]+[cx+.5, cy+.5])/[w, h]
    return ids, xy, cosine[front][clear]


def observations(points, faces, views, photos, progress, exclude):
    scene = caster(points, faces)
    mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(points), o3d.utility.Vector3iVector(faces))
    normals = np.array(mesh.compute_vertex_normals().vertex_normals, dtype='f')
    del mesh
    # Keep the same expected sampling rate for early and late frames. Avoid
    # materializing a vertex-by-camera matrix for long overlapping passes.
    rng = np.random.default_rng(2026)
    rows, total, rate = [], 0, 1.
    for i, (view, photo) in enumerate(zip(views, photos, strict=True)):
        if i in exclude:
            continue
        if i % 12 == 0:
            progress(52+int(26*i/len(views)), f'Check the mask in the photo · {i+1} / {len(views)}')
        ids, xy, cosine = project(points, normals, scene, view)
        if not len(ids):
            continue
        if rate < 1:
            use = rng.random(len(ids)) < rate
            ids, xy, cosine = ids[use], xy[use], cosine[use]
        if not len(ids):
            continue
        image = photo.read()
        uv = (xy*image.shape[1::-1]-.5).astype('f')
        pixels = np.concatenate([cv2.remap(image, part[:, None], None, cv2.INTER_LINEAR)[:, 0, ::-1]
                                 for part in np.array_split(uv, len(uv)//30000+1)])
        rows.append((ids.astype('i'), np.full(len(ids), i, 'i2'), pixels, cosine))
        total += len(ids)
        if total > MAX_OBSERVATIONS:
            rows = [tuple(x[use] for x in row) for row in rows for use in [rng.random(len(row[0])) < .5]]
            total = sum(len(row[0]) for row in rows)
            rate *= .5
    if not rows or not total:
        raise ValueError('No unobstructed photos available for color correction.')
    return tuple(map(np.concatenate, zip(*rows)))


def expose(rgb, gains):
    """Bounded contrast transform in sRGB. Keep highlights and deep shadows."""
    x = (rgb.astype('f')+4)/263
    return np.clip(263*x*gains/(1+x*(gains-1))-4, 0, 255)


def exposure_fit(ids, frame, rgb, angle, count):
    # Solve for one neutral offset per image in log-odds space. A shared
    # offset for all channels preserves the light's original colour.
    def avg(index, weight, value, length=0):
        den = np.bincount(index, weight, minlength=length)
        num = np.bincount(index, weight*value, minlength=length)
        return (num/np.maximum(1.e-6, den)).astype('f')

    light = np.zeros(len(rgb), 'f')
    for channel, coefficient in zip(rgb.T, (.299, .587, .114)):
        x = channel.astype('f')
        light += np.log((x+4)/(259-x))*coefficient
    peak = rgb.max(1).astype('f')
    weight = angle*np.clip((peak-25)/40, .05, 1)*np.clip((255-peak)/25, .05, 1)
    weight *= np.bincount(ids)[ids] >= 3
    populated = np.bincount(frame, weight, minlength=count) > 0
    if not populated.any():
        raise ValueError('There’s not enough common surfaces between the planes. Please take a second shot.')
    offsets = np.zeros(count, 'f')
    current = weight
    for _ in range(15):
        surface = avg(ids, current, light-offsets[frame])
        residual = light-surface[ids]
        adjustment = avg(frame, current, residual, count)
        adjustment -= adjustment[populated].mean()
        # Regularize each update toward neutral. Otherwise loosely connected
        # camera groups can make an entire wall drift bright or dark.
        offsets = np.clip(adjustment*.88, -.98, .98)
        offsets[~populated] = 0
        current = weight / np.hypot(1, (residual-offsets[frame])/.105)**1.6
    return offsets


def fuse(ids, frame, rgb, angle, offsets, vertices):
    corrected = expose(rgb, np.exp(-offsets[frame, None]))
    current = angle
    # A robust joint RGB estimate keeps one moving object, reflection or
    # poor registration from dominating a vertex. Never combine RGB channels
    # taken independently from unrelated observations.
    for step in range(4):
        den = np.bincount(ids, current, minlength=vertices).astype('f')
        colors = np.stack([np.bincount(ids, x*current, minlength=vertices)
                           for x in corrected.T], 1).astype('f')/np.maximum(1.e-5, den[:, None])
        if step < 3:
            dev = np.abs(corrected-colors[ids]).max(1)
            current = angle/np.hypot(1, dev/(17.5/2**step))
    # A few mutually inconsistent observations are not sufficient to
    # replace a sharp original texture. Fade out at unstable boundaries.
    count = np.bincount(ids, minlength=vertices)
    disagreement = np.abs(corrected-colors[ids]).mean(1)
    spread = np.bincount(ids, disagreement, minlength=vertices)/np.maximum(1, count)
    confidence = np.clip((count-4)/6, 0, 1)*np.clip((42-spread)/24, 0, 1)
    result = np.zeros((vertices, 4), 'u1')
    result[:, 3] = np.rint(confidence*255).astype('u1')
    valid = result[:, 3] > 0
    result[valid, :3] = np.rint(colors[valid]).astype('u1')
    return result


def balance(points, faces, views, photos, progress, exclude=()):
    if not 0 < len(points) <= MAX_VERTICES or not 3 <= len(views) <= MAX_VIEWS:
        raise ValueError('Color correction requires 3 to 1,080 views within the vertex limit.')
    ids, frame, rgb, cosine = observations(points, faces, views, photos, progress, exclude)
    progress(79, 'Estimate exposure from shared visible surfaces')
    angle = np.sqrt(cosine)
    offsets = exposure_fit(ids, frame, rgb, angle, len(views))
    progress(90, 'Merge colours of different slots and keep photo details')
    values = fuse(ids, frame, rgb, angle, offsets, len(points))
    if not values[:, 3].any():
        raise ValueError('No stable colours for at least five photos, please change angles.')
    info = dict(vertices=len(points), corrected=int(np.count_nonzero(values[:, 3])),
                observations=len(ids), offsets=offsets.astype('d').round(5).tolist())
    return values, info
