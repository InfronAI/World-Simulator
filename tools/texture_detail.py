"""Pack only photographed surface islands, with a bounded 4K or 6K atlas."""

from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from PIL import Image

from scan_input import upright_turns
from texture import GRID, MAX_FACES, SIZE, TILE, project

BLOCK = 8
PAD = 5
DETAIL_SIZE = 6144
BASE_EDGE = TILE - 12


@dataclass
class Photo:
    file: Path
    turns: int

    @classmethod
    def from_frame(cls, frame):
        return cls(frame['rgb'], upright_turns(frame['cameraToWorld']))

    def size(self):
        with Image.open(self.file) as im:
            if max(im.size) > 3000 or min(im.size) < 120:
                raise ValueError("The original colour chart is not in the right size.")
            return im.size[::-1] if self.turns % 2 else im.size

    def read(self):
        rgb = cv2.imread(str(self.file), cv2.IMREAD_COLOR | cv2.IMREAD_IGNORE_ORIENTATION)
        if rgb is None or max(rgb.shape) > 3000 or min(rgb.shape[:2]) < 120:
            raise ValueError("Original colour map missing or incorrect size.")
        return np.ascontiguousarray(np.rot90(rgb, -self.turns))


def islands(faces, labels):
    """Shared vertices photographed from the same camera must keep identical UVs."""
    rows = np.flatnonzero(labels >= 0)
    keys = faces[rows].astype('i8') * GRID**2 + labels[rows, None]
    keys, indices = np.unique(keys, return_inverse=True)
    tri = indices.reshape(-1, 3)
    a, b = tri.ravel(), np.roll(tri, -1, axis=1).ravel()
    graph = coo_matrix((np.ones(len(a), 'u1'), (a, b)), shape=(len(keys),) * 2)
    n, groups = connected_components(graph, directed=False)
    if n > 20000:
        return []
    ids = groups[tri[:, 0]]
    return np.split(rows[np.argsort(ids)], np.cumsum(np.bincount(ids)[:-1]))


@dataclass
class Chart:
    indices: np.ndarray
    label: int
    origin: np.ndarray
    pixels: np.ndarray
    mask: np.ndarray
    cells: np.ndarray
    offset: tuple = (0, 0)


def chart(indices, label, pixels):
    # The five-pixel margin prevents filter footprints from picking up a
    # neighbouring view. Do not copy the rest of the source photograph.
    origin = np.floor(pixels.min((0, 1))).astype('i') - PAD
    xy = pixels - origin
    size = np.floor(xy.max((0, 1))).astype('i') + PAD + 1
    w, h = (size + BLOCK - 1) // BLOCK
    mask = np.zeros((h*BLOCK, w*BLOCK), 'u1')
    for f in xy.astype('i4'):
        cv2.fillConvexPoly(mask, f, 1)
    mask = cv2.dilate(mask, np.ones((2*PAD+1, 2*PAD+1), 'u1'))
    cells = mask.reshape(h, BLOCK, w, BLOCK).max((1, 3))
    return Chart(indices, label, origin, xy, mask, cells)


def layout(parts, size=SIZE):
    """Place irregular islands by binary correlation, then fill small holes using row bitsets."""
    side = size // BLOCK
    sheet = np.zeros((side, side), 'u1')
    large, small = [], []
    for part in parts:
        (large if max(part.cells.shape) > 9 else small).append(part)
    area = sum(int(p.cells.sum()) for p in large) + sum(p.cells.size for p in small)
    if area > side**2:
        return False
    for part in sorted(large, key=lambda p: -max(p.cells.shape)*np.sqrt(p.cells.sum())):
        h, w = part.cells.shape
        fit = cv2.matchTemplate(sheet, part.cells, cv2.TM_CCORR)
        clear = fit < .5
        first = int(clear.argmax())
        y, x = divmod(first, side - w + 1)
        if not clear[y, x] or (sheet[y:y+h, x:x+w] & part.cells).any():
            return False
        sheet[y:y+h, x:x+w] |= part.cells
        part.offset = (x*BLOCK, y*BLOCK)
    rows = [int.from_bytes(r, 'little') for r in np.packbits(sheet, axis=1, bitorder='little')]
    first_free = {}
    for part in sorted(small, key=lambda p: -p.cells.size):
        h, w = part.cells.shape
        for y in range(first_free.get((h, w), 0), side - h + 1):
            taken = 0
            for k in range(y, y+h):
                taken |= rows[k]
            slots = (1 << (side-w+1)) - 1
            for dx in range(w):
                slots &= ~(taken >> dx)
            if not slots:
                continue
            x = (slots & -slots).bit_length() - 1
            first_free[h, w] = y
            for k in range(y, y+h):
                rows[k] |= ((1 << w) - 1) << x
            part.offset = (x*BLOCK, y*BLOCK)
            break
        else:
            return False
    return True


def paint(parts, photos, dimensions, count, size=SIZE):
    uv = np.zeros((count, 3, 2), '<u2')
    atlas = np.zeros((size, size, 3), 'u1')
    for label in sorted(photos):
        rgb = photos[label].read()
        dims = dimensions[label]
        if tuple(dims) != rgb.shape[:2][::-1]:
            rgb = cv2.resize(rgb, tuple(dims), interpolation=cv2.INTER_AREA)
        # At a picture border, replicate only the nearest sample.
        for p in parts[label]:
            x, y = p.offset
            h, w = p.mask.shape
            j, i = np.nonzero(p.mask)
            sx = np.clip(i + p.origin[0], 0, rgb.shape[1] - 1)
            sy = np.clip(j + p.origin[1], 0, rgb.shape[0] - 1)
            atlas[y:y+h, x:x+w][j, i] = rgb[sy, sx]
            uv[p.indices] = np.rint((p.pixels + p.offset) * (65535/size)).astype('<u2')
    params = [cv2.IMWRITE_JPEG_QUALITY, 96]
    if hasattr(cv2, 'IMWRITE_JPEG_SAMPLING_FACTOR_444'):
        params.extend([cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444])
    # Preserve the projected pixel density on large atlases before falling
    # back to a smaller layout. Keep full chroma at every quality level.
    for quality in (96, 94, 92, 90):
        params[1] = quality
        ok, jpeg = cv2.imencode('.jpg', atlas, params)
        if ok and jpeg.nbytes <= 16*1024**2:
            return {'atlas.jpg': jpeg.tobytes(), 'uv.bin': uv.tobytes()}
    return {}


def pack(faces, labels, normalized, photos, *, size=SIZE, edges=(1536, 1360, 1200, 1024, 940, 872, 816, 768, 712, 656, 600, 560)):
    """normalized is in source image coordinates with 0 at the outer edge of pixel 0."""
    if size not in (SIZE, DETAIL_SIZE):
        raise ValueError('Invalid texture set size.')
    count = len(faces)
    used = labels >= 0
    if not 0 < count <= MAX_FACES or not used.any() or not photos:
        return {}, None
    if (labels.shape != (count,) or labels.dtype.kind != 'i' or normalized.shape != (count,3,2)
            or set(labels[used]) != set(photos) or max(photos) >= GRID**2 or
            not np.all((normalized[used] >= 0) & (normalized[used] <= 1))):
        raise ValueError("Photos and triangle responses are incomplete.")
    dims = {i: np.array(photo.size()) for i, photo in photos.items()}
    # Cap each source independently. Old scans in a mixed project must
    # neither be upsampled nor limit the detail of later observations.
    lengths = [max(shape) for shape in dims.values()]
    limit = max(lengths)
    if min(lengths) < min(edges):
        return {}, None
    groups = islands(faces, labels)
    if not groups:
        return {}, None
    for edge in edges:
        if edge > limit:
            continue
        scaled = {i: np.rint(size*min(1, edge/max(size))).astype('i') for i, size in dims.items()}
        parts = []
        pixels = 0
        by_label = {i: [] for i in photos}
        for indices in groups:
            label = int(labels[indices[0]])
            part = chart(indices, label, normalized[indices] * scaled[label])
            pixels += part.mask.size
            if pixels > 128 * 1024**2:
                break
            by_label[label].append(part)
            parts.append(part)
        if len(parts) == len(groups) and layout(parts, size):
            files = paint(by_label, photos, scaled, count, size)
            if files:
                meta = dict(edge=edge, photos=len(photos), charts=len(parts),
                            photographed=int(used.sum()), triangles=count)
                if size != SIZE:
                    meta['atlas'] = size
                if min(lengths) < edge:
                    meta['minEdge'] = int(min(lengths))
                    meta['fullEdgePhotos'] = sum(int(n >= edge) for n in lengths)
                return files, meta
    return {}, None


def match_tiles(vertices, faces, texcoords, views):
    """Recover legacy tile assignments by projection, independently checking every corner.

    The old fixed atlas contains no frame numbers. Never guess from recording
    order, and reject ambiguous cameras and packages with reprojected UVs.
    """
    if len(texcoords) != 12*len(faces) or not 0 < len(faces) <= MAX_FACES:
        raise ValueError("Texture coordinates do not match the main grid.")
    xy = np.frombuffer(texcoords, '<u2').reshape(-1, 3, 2) * (SIZE/65535.)
    used = xy[:, 0, 0] > 0
    if xy[~used].any() or not views:
        raise ValueError("Texture coordinates or machine slots are incomplete.")
    if not used.any():
        raise ValueError("There’s no perfect photo texture.")
    tiles = (xy[:, 0, 1]//TILE * GRID + xy[:, 0, 0]//TILE).astype('i')
    if (xy[used]//TILE != xy[used, :1]//TILE).any():
        raise ValueError("Please use a fixed piece-painted scene to improve the texture.")
    tiles[~used] = -1
    indices = {i: np.flatnonzero(tiles == i) for i in np.unique(tiles[used])}
    sample = np.array([rows[np.linspace(0, len(rows)-1, 24, dtype=int)] for rows in indices.values()])
    xyz = vertices[faces[sample]].reshape(-1, 3)
    target = xy[sample] % TILE
    candidates = []
    for pose, k, (h, w) in views:
        x, y, z = project(xyz, dict(cameraToWorld=pose, intrinsics=k))
        tw, th = round(w * min(1, BASE_EDGE/max(h, w))), round(h * min(1, BASE_EDGE/max(h, w)))
        px = np.stack([(x+.5)*tw/w + (TILE-tw)//2, (y+.5)*th/h + (TILE-th)//2], axis=-1)
        px[z < .15] = -1e4
        candidates.append(np.median(np.max(abs(px.reshape(target.shape) - target), axis=(2, 3)), axis=1))
    errors = np.asarray(candidates)
    assignment = {}
    coords = np.zeros_like(xy, dtype='f')
    for column, (tile, rows) in enumerate(indices.items()):
        matches = np.flatnonzero(errors[:, column] < .14)
        if len(matches) != 1:
            raise ValueError("The original position is not unique or the texture has changed. Please re-create the map from the original scan.")
        shot = int(matches[0])
        pose, k, (h, w) = views[shot]
        x, y, z = project(vertices[faces[rows]].reshape(-1, 3), dict(cameraToWorld=pose, intrinsics=k))
        norm = np.stack([(x+.5)/w, (y+.5)/h], axis=-1).reshape(-1, 3, 2)
        size = np.rint(np.array([w, h])*min(1, BASE_EDGE/max(h, w)))
        delta = np.abs(norm * size + (TILE-size)//2 - xy[rows] % TILE).max(axis=(1, 2))
        # A repacked mesh can move by a fraction of a millimetre. Reuse the
        # exact original projections in that case to preserve all UV seams.
        if delta.max() > 1.5 or (z < .15).any():
            raise ValueError("The original tab cannot be aligned with the scanner position.")
        coords[rows] = (xy[rows] % TILE - (TILE-size)//2) / size
        assignment[int(tile)] = shot
    return tiles, coords, assignment
