"""Bake a display-only photo atlas on the final quantized triangles.

Each face uses one unobstructed view. Penalize seams between adjacent faces,
and keep vertex color wherever no observation passes the depth check. The
atlas omits unreferenced source pixels except for a small filtering margin.
"""
import cv2
import numpy as np

from color import depth_mm

TILE = 512
GRID = 8
SIZE = TILE * GRID
MAX_FACES = 850_000


def remap(vertices, faces, original, source, jpeg, coordinates):
    """After a local mesh extension, preserve only matching original corners.

    Meshopt is free to reorder triangles and rotate their starting corners.
    Newly added geometry has no UV in this atlas and uses its own vertex colors.
    """
    from scipy.spatial import cKDTree

    if len(coordinates) != 12*len(source) or len(faces) > MAX_FACES or not len(source):
        return {}
    uv = np.frombuffer(coordinates, "<u2").reshape(-1,3,2)
    new = np.zeros((len(faces),3,2), "<u2")
    # Quantization after repacking can move a coordinate by half a step.
    tolerance = np.clip(np.ptp(vertices,axis=0).max()/16383, .0003, .002)
    xyz = vertices[faces]
    old = original[source]
    dist, match = cKDTree(old.mean(axis=1)).query(xyz.mean(axis=1), distance_upper_bound=tolerance)
    n = np.flatnonzero(np.isfinite(dist))
    for offset in range(3):
        if not len(n):
            break
        mapped = match[n]
        delta = np.roll(old[mapped], offset, axis=1) - xyz[n]
        good = np.max(np.abs(delta), axis=(1,2)) <= tolerance
        new[n[good]] = np.roll(uv[mapped[good]], offset, axis=1)
        n = n[~good]
    return {"atlas.jpg":jpeg, "uv.bin":new.tobytes()} if new.any() else {}


def project(xyz, frame):
    pose = np.asarray(frame["cameraToWorld"], "f")
    fx, fy, cx, cy = np.float32(frame["intrinsics"])
    x, y, z = ((xyz - pose[:3, 3]) @ pose[:3, :3]).T
    denom = np.maximum(z, .05)
    return x * fx / denom + cx, y * fy / denom + cy, z


def scores(frame, centers, normals, sharpness, colors=None):
    depth = (frame["measured"] if "measured" in frame else depth_mm(frame)) * np.float32(.001)
    h, w = depth.shape
    u, v, z = project(centers, frame)
    valid = np.flatnonzero((z > .25) & (z < 4.8) & (u > 4) & (u < w-5) & (v > 4) & (v < h-5))
    out = np.zeros(len(z), "u1")
    if not valid.size:
        return out
    x = u[valid].round().astype(int)
    y = v[valid].round().astype(int)
    err = np.abs(depth[y, x] - z[valid])
    # A nearer surface in the same pixel hides this face. Do not bridge depth edges.
    ok = err < np.clip(z[valid] * .025 + .02, .035, .085)
    if "scene" in frame:
        from refine_surface import cast

        # A missing depth pixel can still supply colour on the reconstructed
        # mesh. Only use it when it agrees with the independent fused colour,
        # has no depth contradiction and passes the exact visibility test.
        if colors is not None:
            missing = np.flatnonzero(depth[y, x] == 0)
            if len(missing):
                rgb = frame["image"](frame["index"])[y[missing], x[missing], ::-1]
                delta = np.abs(rgb-colors[valid[missing]])
                extra = missing[(delta.mean(1) <= 26) & (delta.max(1) <= 48)]
                ok[extra] = True
                err[extra] = .057
        # The estimated depth map alone can see straight through a chair or
        # a thin foreground object. Check the final mesh at the exact ray too.
        camera = frame["cameraToWorld"][:3, 3]
        ids = valid[ok]
        if not len(ids):
            return out
        rays = np.column_stack((np.broadcast_to(camera, (len(ids), 3)), centers[ids]-camera))
        distance = cast(frame["scene"], rays)
        ok[ok] = np.abs(distance-1)*z[ids] < .022
    idx, err = valid[ok], err[ok]
    ray = frame["cameraToWorld"][:3, 3].astype("f") - centers[idx]
    cosine = np.einsum("ij,ij->i", ray, normals[idx]) / np.maximum(np.linalg.norm(ray, axis=1), .01)
    edge = np.maximum(np.abs(u[idx]/w-.5), np.abs(v[idx]/h-.5))
    q = sharpness * np.maximum(0, cosine)**1.4 * (1 - 1.45*edge**2)
    q *= np.exp(-.5*(err/.042)**2) / (z[idx]+.38)
    out[idx] = np.clip(np.sqrt(q) * 175, 0, 255).astype("u1")
    return out


def shortlist(frames, centers, normals, colors=None):
    # Greedy marginal gain, evaluated on a fixed sample. A long look at one
    # wall must not monopolize the atlas when other areas have few observations.
    ids = np.linspace(0, len(centers)-1, min(8000, len(centers)), dtype=int)
    sharp = []
    for frame in frames:
        if 'sharpness' in frame:
            sharp.append(frame['sharpness'])
        else:
            image = cv2.imread(str(frame["rgb"]), cv2.IMREAD_GRAYSCALE)
            sharp.append(cv2.Laplacian(image, cv2.CV_32F).var())
    sharp = np.clip((np.asarray(sharp)+1)/(np.median(sharp)+1), .25, 3.)**.2
    if all('original' in f for f in frames):
        # Normalized previews hide differences in native resolution. Give
        # detailed sources a small preference among otherwise similar views.
        edges = np.array([max(f['original'].size()) for f in frames])
        sharp *= np.clip((edges / edges.min()) ** .4, 1., 1.18)
    sample_colors = None if colors is None else colors[ids]
    sample = np.array([scores(f, centers[ids], normals[ids], s, sample_colors) for f, s in zip(frames, sharp)], "i2")
    best = np.zeros(len(ids), "i2")
    selected = []
    for _ in range(min(len(frames), GRID**2)):
        gain = np.maximum(sample - best, 0).sum(axis=1)
        i = int(gain.argmax())
        if not gain[i]:
            break
        selected.append((frames[i], sharp[i]))
        best = np.maximum(best, sample[i])
    return selected


def coherent_views(faces, quality):
    # Group pairs of faces sharing an edge. Boundary edges vote for no change.
    a, b = faces.reshape(-1), np.roll(faces, -1, axis=1).reshape(-1)
    edge = (np.minimum(a,b).astype("u8") << 32) | np.maximum(a,b)
    order = np.argsort(edge)
    pairs = np.flatnonzero(np.diff(edge[order]) == 0)
    left, right = order[pairs], order[pairs+1]
    adjacent = np.arange(len(a), dtype="i4") // 3
    adjacent[left], adjacent[right] = right//3, left//3
    adjacent = adjacent.reshape(-1,3)
    labels = quality.argmax(axis=0).astype("u1")
    index = np.arange(len(faces))
    top = quality[labels, index].astype("i2")
    for _ in range(4):
        votes = labels[adjacent]
        best = quality[labels,index] + 22 * (votes == labels[:,None]).sum(axis=1)
        updated = labels.copy()
        for alt in votes.T:
            q = quality[alt, index]
            merit = q + 22 * (votes == alt[:,None]).sum(axis=1)
            change = (merit > best) & (q >= top*.62) & (q >= 24)
            updated[change] = alt[change]
            best[change] = merit[change]
        if np.array_equal(updated, labels):
            break
        labels = updated
    labels[top < 24] = 255
    return labels


def assign_views(vertices, faces, frames, colors=None):
    xyz = vertices[faces]
    centers = xyz.mean(axis=1)
    normals = np.cross(xyz[:,1]-xyz[:,0], xyz[:,2]-xyz[:,0])
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1.e-9)
    selected = shortlist(frames, centers, normals, colors)
    if not selected:
        return None
    quality = np.stack([scores(f, centers, normals, s, colors) for f, s in selected])
    labels = coherent_views(faces, quality)
    del quality
    assigned = np.full(len(faces), -1, 'i2')
    coords = np.zeros((len(faces),3,2), 'f')
    for i, (frame, _) in enumerate(selected):
        indices = np.flatnonzero(labels == i)
        if not len(indices):
            continue
        h, w = frame['measured'].shape if 'measured' in frame else depth_mm(frame).shape
        x, y, z = project(xyz[indices].reshape(-1,3), frame)
        inside = (x>=1) & (x<w-1) & (y>=1) & (y<h-1) & (z>.15)
        ok = inside.reshape(-1,3).all(axis=1)
        assigned[indices[ok]] = i
        coords[indices[ok]] = np.stack([(x+.5)/w, (y+.5)/h], axis=-1).reshape(-1,3,2)[ok]
    used = np.unique(assigned[assigned >= 0])
    if not len(used):
        return None
    return assigned, coords, selected, used


def reproject(vertices, faces, colors, views, depths, image, shots):
    """Reassign all faces in the final coordinate system, including every later run."""
    from refine_surface import caster
    from texture_detail import pack, DETAIL_SIZE

    if not 0 < len(faces) <= MAX_FACES:
        return {}, None
    scene = caster(vertices, faces)
    frames = []
    for i, ((pose, k, shape), depth) in enumerate(zip(views, depths)):
        if depth is None or depth.shape != shape:
            continue
        gray = cv2.cvtColor(image(i), cv2.COLOR_BGR2GRAY)
        sharp = cv2.Laplacian(gray, cv2.CV_32F).var()
        frames.append(dict(intrinsics=k, cameraToWorld=pose, measured=depth,
                           original=shots[i], sharpness=sharp, scene=scene, image=image, index=i))
    if not frames:
        return {}, None
    linear = colors.astype('f')/255
    srgb = np.where(linear <= .0031308, linear*12.92, 1.055*linear**(1/2.4)-.055)
    result = assign_views(vertices, faces, frames, srgb[faces].mean(1)*255)
    if result is None:
        return {}, None
    assigned, coords, selected, used = result
    photos = {int(i): selected[i][0]['original'] for i in used}
    size = DETAIL_SIZE if len(faces) >= 120000 else SIZE
    return pack(faces, assigned, coords, photos, size=size)


def bake(vertices, faces, frames, report=None):
    if not frames or not 0 < len(faces) <= MAX_FACES:
        return {}
    result = assign_views(vertices, faces, frames)
    if result is None:
        return {}
    assigned, coords, selected, used = result
    if report is not None and all('original' in selected[i][0] for i in used):
        from texture_detail import pack, DETAIL_SIZE

        photos = {int(i): selected[i][0]['original'] for i in used}
        size = DETAIL_SIZE if len(faces) >= 120000 else SIZE
        result, meta = pack(faces, assigned, coords, photos, size=size)
        if result:
            report['texture'] = meta
            return result
    # Fallback for small originals, very fragmented scenes and resized joint inputs.
    # UV=(0,0) reserves the original vertex color.
    uv = np.zeros((len(faces),3,2), "<u2")
    atlas = np.zeros((SIZE, SIZE, 3), "u1")
    for i in used:
        indices = np.flatnonzero(assigned == i)
        rgb = cv2.imread(str(selected[i][0]["rgb"]))
        h, w = rgb.shape[:2]
        scale = min(1., (TILE-12)/max(w,h))
        tw, th = round(w*scale), round(h*scale)
        ox, oy = (TILE-tw)//2, (TILE-th)//2
        xy = coords[indices] * [tw, th] + [ox, oy]
        tx, ty = (i%GRID)*TILE, (i//GRID)*TILE
        uv[indices] = np.rint((xy+[tx, ty]) * (65535/SIZE)).astype("<u2")
        mask = np.zeros((TILE,TILE), "u1")
        for tri in np.floor(xy).astype("i4"):
            cv2.fillConvexPoly(mask, tri, 255)
        mask = cv2.dilate(mask, np.ones((11,11), "u1"))
        tile = cv2.resize(rgb,(tw,th), interpolation=cv2.INTER_AREA)
        tile = cv2.copyMakeBorder(tile,oy,TILE-th-oy,ox,TILE-tw-ox,cv2.BORDER_REPLICATE)
        tile[mask==0] = 0
        atlas[ty:ty+TILE, tx:tx+TILE] = tile
    if not uv.any():
        return {}
    success, jpeg = cv2.imencode(".jpg", atlas, [cv2.IMWRITE_JPEG_QUALITY, 94])
    return {"atlas.jpg": jpeg.tobytes(), "uv.bin": uv.tobytes()} if success else {}
