"""Local YOLOX-S detections grounded in the reconstructed depth images."""

import cv2
import numpy as np
from room_vision import model, ray_map

# COCO ids. Ignore people, reflections of people and non-room categories.
CATEGORIES = {
    13: ('The bench', 'Stool bench'),
    15: ('Cat', 'cat'),
    16: ('Dog', 'dog'),
    24: ('Backpack', 'Bag backpack'),
    25: ('Umbrella', 'umbrella'),
    26: ('Handbag', 'handbag'),
    28: ('The suitcase', 'Box suitcase'),
    39: ('The bottle', 'Water bottle Beverage bottle'),
    40: ('Wine', 'Cups wine glass'),
    41: ('Cups', 'Water cups cup'),
    45: ('Bowl', 'bowl'),
    56: ('Chair', 'Dining chair chair'),
    57: ('sofa', 'couch sofa'),
    58: ('potted', 'Plant plant potted plant'),
    59: ('Bed', 'bed'),
    60: ('Table', 'Dining table Coffee table Desk dining table desk'),
    61: ('The toilet', 'Sitting on a toilet toilet'),
    62: ('TV', 'TV screen display tv monitor'),
    63: ('Laptops', 'Computer laptop'),
    64: ('Mouse', 'mouse'),
    65: ('Remote control', 'remote'),
    66: ('Keyboard', 'keyboard'),
    67: ('Cell phone', 'cell phone'),
    68: ('Microwave', 'microwave'),
    69: ('The oven', 'oven'),
    70: ('Toaster', 'toaster'),
    71: ('The sink', 'Hand-washing pool sink'),
    72: ('Fridge', 'fridge refrigerator'),
    73: ('Books', 'Books book'),
    74: ('Clock', 'The clock clock'),
    75: ('A vase', 'vase'),
    77: ('Toy bear', 'teddy bear'),
}
LARGE = {13, 56, 57, 58, 59, 60, 61, 62, 69, 71, 72}


def detect(session, im):
    h, w = im.shape[:2]
    scale = 640 / max(h, w)
    resized = cv2.resize(im, (round(w * scale), round(h * scale)))
    net = np.full((640, 640, 3), 114, dtype='f')
    net[: resized.shape[0], : resized.shape[1]] = resized
    # YOLOX's original ONNX export uses raw BGR input, top-left letterboxing.
    raw = session.run(None, {'images': np.ascontiguousarray(net.transpose(2, 0, 1)[None])})[0][0]
    step = 0
    for stride in [8, 16, 32]:
        n = 640 // stride
        indices = np.indices((n, n))[::-1].reshape(2, -1).T
        rows = raw[step : step + n * n]
        rows[:, :2] = (rows[:, :2] + indices) * stride
        rows[:, 2:4] = np.exp(rows[:, 2:4]) * stride
        step += n * n
    cls = raw[:, 5:].argmax(axis=1)
    scores = raw[:, 4] * raw[:, 5:].max(axis=1)
    boxes = raw[:, :4].copy() / scale
    boxes[:, :2] -= boxes[:, 2:] * 0.5
    for cat in sorted(set(cls[scores > 0.33]).intersection(CATEGORIES)):
        selected = np.flatnonzero((cls == cat) & (scores > 0.33))
        for index in cv2.dnn.NMSBoxes(boxes[selected].tolist(), scores[selected].tolist(), 0.33, 0.5):
            i = selected[int(index)]
            x, y, bw, bh = boxes[i]
            x1, x2 = np.clip([round(x), round(x + bw)], 0, w)
            y1, y2 = np.clip([round(y), round(y + bh)], 0, h)
            if min(x2 - x1, y2 - y1) < min(w, h) * 0.052 or (x2 - x1) * (y2 - y1) > 0.83 * w * h:
                continue
            yield int(cat), (x1, y1, x2, y2), float(scores[i])


def locate_box(cat, box, depth, rays, pose):
    x1, y1, x2, y2 = box
    dx, dy = int(0.08 * (x2 - x1)), int(0.08 * (y2 - y1))
    ys, xs = slice(y1 + dy, y2 - dy), slice(x1 + dx, x2 - dx)
    region = depth[ys, xs]
    core = depth[y1 + 3 * dy : y2 - 3 * dy, x1 + 3 * dx : x2 - 3 * dx]
    valid = core > 0.15
    if valid.sum() < 16 or valid.mean() < 0.22:
        return None
    z = np.median(core[valid])
    tolerance = np.clip(z * 0.26, 0.26, 0.75) if cat in LARGE else np.clip(z * 0.105, 0.10, 0.32)
    keep = (region > 0.15) & (abs(region - z) < tolerance)
    if keep.mean() < 0.19:
        return None
    points = rays[ys, xs][keep] * region[keep, None]
    points = points @ pose[:3, :3].T + pose[:3, 3]
    low, high = np.percentile(points, [3, 97], axis=0)
    size = np.maximum(high - low, 0.05)
    if max(size) > (3.8 if cat in LARGE else 1.6):
        return None
    return (low + high) / 2, size


def annotate(frames, images, depths, size):
    session = model('yolox')
    groups = []
    sampled = np.unique(np.linspace(0, len(images) - 1, min(55, len(images)), dtype=int))
    for i in sampled:
        frame, depth = frames[i], depths[i]
        rays = ray_map(frame, *depth.shape)
        for cat, box, score in sorted(detect(session, images[i]), key=lambda row: -row[2]):
            located = locate_box(cat, box, depth, rays, frame['cameraToWorld'])
            if located is None:
                continue
            center, dims = located
            if not (
                abs(center[0]) < size[0] / 2 and 0 < center[1] < size[1] and abs(center[2]) < size[2] / 2
            ):
                continue
            hit = None
            radius = 0.52 if cat in (57, 59, 60, 62) else 0.33 if cat in LARGE else 0.17
            for group in groups:
                if group['cat'] != cat or i in group['frames']:
                    continue
                distance = np.linalg.norm(np.median(group['centers'], axis=0) - center)
                if distance < radius:
                    radius = distance
                    hit = group
            if hit is None:
                hit = dict(cat=cat, frames=[], centers=[], sizes=[], scores=[], boxes=[])
                groups.append(hit)
            hit['frames'].append(int(i))
            hit['centers'].append(center)
            hit['sizes'].append(dims)
            hit['scores'].append(score)
            h, w = depth.shape
            hit['boxes'].append(np.round(np.divide(box, [w, h, w, h]), 5).tolist())
    records = []
    for group in groups:
        cat = group['cat']
        best = int(np.argmax(group['scores']))
        count = len(group['frames'])
        score = group['scores'][best]
        # Repeated detections must agree spatially. Never accept a solitary
        # frame even at a high score, particularly for small objects.
        if (
            count < 2
            or score < 0.58
            or np.mean(group['scores']) < 0.48
            or (count == 2 and score < 0.68)
            or (cat not in LARGE and count < 3 and score < 0.76)
        ):
            continue
        center = np.median(group['centers'], axis=0)
        dims = np.percentile(group['sizes'], 65, axis=0)
        name, terms = CATEGORIES[cat]
        records.append(
            dict(
                name=name,
                terms=terms,
                center=center.tolist(),
                size=dims.tolist(),
                yaw=0.0,
                frame=group['frames'][best],
                imageBox=group['boxes'][best],
                views=count,
                confidence=round(score, 3),
            )
        )
    records.sort(key=lambda r: -(min(r['views'], 8) * 0.12 + r['confidence']))
    results = []
    for item in records:
        # Prune repeat predictions on a large object seen from opposite ends.
        if any(
            other['name'] == item['name']
            and np.all(
                abs(np.array(other['center']) - item['center'])
                < np.maximum(0.13, np.add(other['size'], item['size']) * 0.33)
            )
            for other in results
        ):
            continue
        item['pinned'] = len(results) < 5
        results.append(item)
    totals = [item['name'] for item in results]
    for i, item in enumerate(results):
        title = totals[i]
        if totals.count(title) > 1:
            item['name'] += f' {totals[: i + 1].count(title):02d}'
    return results[:60]
