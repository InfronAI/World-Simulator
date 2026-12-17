"""Gravity-constrained alignment between two independently built rooms."""

from dataclasses import dataclass

import cv2
import numpy as np

RETRY = 'The common region is inadequate and cannot be reliably aligned. Please start with the texture-rich corners of the original scan, repeat the shot for a few seconds, then turn to the gap.'


@dataclass
class Index:
    xyz: np.ndarray
    desc: np.ndarray
    counts: list

    @staticmethod
    def read(payload, counts):
        if not counts or any(not isinstance(n, int) or n < 1 for n in counts):
            raise ValueError('Lack of positioning features to match.')
        if len(payload) != 44 * sum(counts):
            raise ValueError('There’s been an error in the index length.')
        desc, xyz = [], []
        offset = 0
        for n in counts:
            desc.append(np.frombuffer(payload, 'u1', count=n * 32, offset=offset).reshape(n, 32))
            offset += n * 32
            xyz.append(np.frombuffer(payload, '<f4', count=n * 3, offset=offset).reshape(n, 3))
            offset += n * 12
        points = np.vstack(xyz)
        if not np.isfinite(points).all():
            raise ValueError('Position features include abnormal coordinates.')
        return Index(points, np.vstack(desc), counts)

    def encode(self):
        parts = []
        i = 0
        for count in self.counts:
            parts.extend(
                [self.desc[i : i + count].tobytes(), self.xyz[i : i + count].astype('<f4').tobytes()]
            )
            i += count
        return b''.join(parts)

    def sample(self, limit=28000):
        take = np.linspace(0, len(self.xyz) - 1, min(limit, len(self.xyz)), dtype=int)
        views = np.searchsorted(np.cumsum(self.counts), take, side='right')
        return self.xyz[take], self.desc[take], views


@dataclass
class Alignment:
    scale: float
    angle: float
    translation: np.ndarray

    def transform(self, xyz):
        c, s = np.cos(self.angle), np.sin(self.angle)
        rotation = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
        return self.scale * (np.asarray(xyz) @ rotation.T) + self.translation


def fit(src, dst, fixed, weights=None):
    """Only yaw, uniform scale and translation are unknown after gravity alignment."""
    a = np.average(src, axis=0, weights=weights)
    b = np.average(dst, axis=0, weights=weights)
    u = (src[:, 0] - a[0]) - 1j * (src[:, 2] - a[2])
    v = (dst[:, 0] - b[0]) - 1j * (dst[:, 2] - b[2])
    cross = np.average(v * np.conj(u), weights=weights)
    angle = float(np.angle(cross))
    source_norm = np.average(np.abs(u) ** 2 + (src[:, 1] - a[1]) ** 2, weights=weights)
    if source_norm < 1e-6:
        return None
    scale = (
        1.0
        if fixed
        else (abs(cross) + np.average((src[:, 1] - a[1]) * (dst[:, 1] - b[1]), weights=weights)) / source_norm
    )
    result = Alignment(float(scale), angle, np.zeros(3))
    result.translation = b - result.transform(a)
    return result


def estimate(src, dst, fixed, tolerance=0.16):
    """RANSAC over well-separated correspondence pairs, then robust adjustment."""
    if len(src) < 24 or len(src) != len(dst):
        raise ValueError(RETRY)
    rng = np.random.default_rng(625)
    best_score, best = 0.0, None
    for i, j in rng.integers(0, len(src), size=(1400, 2)):
        if np.hypot(*(dst[i] - dst[j])[[0, 2]]) < 0.55:
            continue
        result = fit(src[[i, j]], dst[[i, j]], fixed)
        if not result or not 0.45 < result.scale < 2.2 or abs(result.translation[1]) > 0.32:
            continue
        d = np.linalg.norm(result.transform(src) - dst, axis=1)
        score = np.maximum(0, 1 - (d / tolerance) ** 2).sum()
        if score > best_score:
            best, best_score = result, score
    if best is None:
        raise ValueError(RETRY)
    for _ in range(7):
        d = np.linalg.norm(best.transform(src) - dst, axis=1)
        weights = np.maximum(0, 1 - (d / tolerance) ** 2) ** 2
        if np.count_nonzero(weights) < 20:
            raise ValueError(RETRY)
        best = fit(src, dst, fixed, weights)
        if best is None:
            raise ValueError(RETRY)
    residual = np.linalg.norm(best.transform(src) - dst, axis=1)
    consistent = residual < tolerance
    if (
        consistent.sum() < max(24, 0.13 * len(src))
        or abs(best.translation[1]) > 0.24
        or not 0.5 <= best.scale <= 2
    ):
        raise ValueError(RETRY)
    points = dst[consistent]
    spread = np.ptp(np.percentile(points, [5, 95], axis=0), axis=0)
    occupied = np.unique(np.floor(points / 0.23).astype(int), axis=0)
    if len(occupied) < 9 or np.hypot(spread[0], spread[2]) < 0.85 or spread[1] < 0.23:
        raise ValueError('Match points are concentrated in a very small area, please take more fixed furniture and keep different details.')
    return best, consistent, residual


def matched_points(base, extra):
    target, train, target_views = base.sample()
    source, query, source_views = extra.sample()
    matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
    pairs = matcher.knnMatch(query, train, k=2)
    # Ratio filtering avoids repeated textures. Keep a single vote per target feature.
    pool = {}
    for pair in pairs:
        if len(pair) != 2:
            continue
        a, b = pair
        if a.distance >= 56 or a.distance >= 0.82 * b.distance:
            continue
        if a.trainIdx not in pool or pool[a.trainIdx].distance > a.distance:
            pool[a.trainIdx] = a
    good = sorted(pool.values(), key=lambda m: m.distance)[:5000]
    if len(good) < 24:
        raise ValueError(RETRY)
    i = np.array([p.queryIdx for p in good])
    j = np.array([p.trainIdx for p in good])
    return source[i], target[j], source_views[i], target_views[j]


def align(base, extra, fixed):
    source, target, source_views, target_views = matched_points(base, extra)
    result, mask, errors = estimate(source, target, fixed)
    return alignment_report(result, mask, errors, source_views, target_views)


def alignment_report(result, mask, errors, source_views, target_views):
    views = min(len(np.unique(source_views[mask])), len(np.unique(target_views[mask])))
    if views < 4:
        raise ValueError('Matches are concentrated in too few images. More perspectives are needed.')
    return result, dict(
        matches=len(mask),
        inliers=int(mask.sum()),
        views=views,
        residual=float(np.round(np.median(errors[mask]), 4)),
        scale=round(result.scale, 5),
        yaw=round(result.angle, 6),
        shift=result.translation.round(5).tolist(),
    )


def reciprocal_pairs(base, extra):
    """A second pass for metric captures with many repeated observations of the same corner."""
    target, train, target_views = base.sample(260000)
    source, query, source_views = extra.sample(40000)
    if min(len(train), len(query)) < 64:
        raise ValueError(RETRY)
    matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
    # Two similar descriptors in the base can belong to adjacent photos of
    # the same feature. Require a unique return match to the incoming scan.
    forward = matcher.knnMatch(query, train, k=2)
    candidates = [(m.queryIdx, m.trainIdx, int(m.distance)) for row in forward for m in row
                  if m.distance < 56 and abs(source[m.queryIdx, 1] - target[m.trainIdx, 1]) < .24]
    if len(candidates) < 64:
        raise ValueError(RETRY)
    q, t, d = np.asarray(candidates).T
    unique, inv = np.unique(t, return_inverse=True)
    reverse = matcher.knnMatch(train[unique], query, k=2)
    best = np.array([a.trainIdx if a.distance < b.distance else -1 for a, b in reverse])
    selected = np.flatnonzero(best[inv] == q)
    # The first surviving forward match wins. Both ends now vote at most once.
    selected = selected[np.unique(q[selected], return_index=True)[1]]
    if len(selected) < 64:
        raise ValueError(RETRY)
    if len(selected) > 3200:
        selected = selected[np.argsort(d[selected], kind='stable')[:3200]]
    i, j = q[selected], t[selected]
    return source[i], target[j], source_views[i], target_views[j]


def supported_pairs(src, dst, src_views, dst_views):
    """Each feature needs distant witnesses with consistent height, span and yaw."""
    a = src[:, 0] - 1j * src[:, 2]
    b = dst[:, 0] - 1j * dst[:, 2]
    height = dst[:, 1] - src[:, 1]
    votes = np.zeros((len(src), 72), dtype=np.int32)
    # Bounded row batches avoid a large dense all-pairs tensor.
    for first in range(0, len(src), 96):
        rows = slice(first, first+96)
        consistent = (np.abs(height[rows, None] - height) < .08)
        consistent &= src_views[rows, None] != src_views
        consistent &= dst_views[rows, None] != dst_views
        i, j = np.nonzero(consistent)
        i += first
        left, right = a[i] - a[j], b[i] - b[j]
        keep = (abs(left) > .65) & (abs(abs(left)-abs(right)) < .08)
        bins = np.rint(np.angle(right[keep] / left[keep]) * (36 / np.pi)).astype(int)
        np.add.at(votes, (i[keep], bins % 72), 1)
    total = votes + np.roll(votes, 1, axis=1) + np.roll(votes, -1, axis=1)
    return total.max(axis=1) >= 10


def _revisit_fit(src, dst, infer_floor):
    if not infer_floor:
        return estimate(src, dst, True, .13)
    # With no floor anchor, the origin can be on a desk or bed. Estimate
    # height independently for each split before using the usual metric fit.
    if len(src) < 24:
        raise ValueError(RETRY)
    offsets = dst[:, 1] - src[:, 1]
    height = float(np.median(offsets))
    if abs(height) > 1 or np.mean(np.abs(offsets - height) < .09) < .55:
        raise ValueError(RETRY)
    shifted = src.astype(np.float64, copy=True)
    shifted[:, 1] += height
    transform, mask, errors = estimate(shifted, dst, True, .13)
    transform.translation[1] += height
    if abs(transform.translation[1] - height) > .09 or abs(transform.translation[1]) > 1:
        raise ValueError(RETRY)
    return transform, mask, errors


def align_revisit(base, extra, *, infer_floor=False):
    """Validate a weak-overlap ARKit revisit with two disjoint sets of keyframes."""
    # Reciprocal matching assumes both floors coincide. For a missing floor
    # use distinctive one-to-one matches without a prior on absolute height.
    pairs = matched_points(base, extra) if infer_floor else reciprocal_pairs(base, extra)
    keep = supported_pairs(*pairs)
    src, dst, sv, tv = [a[keep] for a in pairs]
    if len(src) < 64:
        raise ValueError(RETRY)
    halves = []
    for parity in (0, 1):
        select = (sv % 2) == parity
        transform, mask, errors = _revisit_fit(src[select], dst[select], infer_floor)
        alignment_report(transform, mask, errors, sv[select], tv[select])
        halves.append(transform)
    # Compare horizontal rotations across the -pi / pi boundary.
    angle = abs(np.angle(np.exp(1j * (halves[0].angle - halves[1].angle))))
    shift = np.linalg.norm(halves[0].translation - halves[1].translation)
    if angle > np.deg2rad(2.5) or shift > .09:
        raise ValueError(RETRY)
    transform, mask, errors = _revisit_fit(src, dst, infer_floor)
    _, report = alignment_report(transform, mask, errors, sv, tv)
    if (report['inliers'] < 64 or report['views'] < 8 or np.median(errors[mask]) > .065
            or len(np.unique(np.floor(dst[mask] / .23), axis=0)) < 16
            or any(np.linalg.norm(t.transform(src[mask])-transform.transform(src[mask]), axis=1).mean() > .085
                   for t in halves)):
        raise ValueError(RETRY)
    # Reject a second comparable solution on the remaining points, e.g. two
    # identical bays. The original cameras must identify one room position.
    try:
        _, alternate, _ = _revisit_fit(src[~mask], dst[~mask], infer_floor)
    except ValueError:
        pass
    else:
        if alternate.sum() >= mask.sum() * .6:
            raise ValueError(RETRY)
    if infer_floor and (abs(transform.translation[1]) <= .24 or mask.sum() < .4 * len(pairs[0])):
        raise ValueError(RETRY)
    report['revisit'] = dict(angle=round(float(np.rad2deg(angle)), 3), shift=round(float(shift), 4))
    if infer_floor:
        report['revisit']['floorOffset'] = report['shift'][1]
    return transform, report
