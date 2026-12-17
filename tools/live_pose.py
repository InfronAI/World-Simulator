"""Relocalize a downscaled, opt-in live keyframe against a saved scene, entirely on this Mac."""
import os
os.environ.setdefault('OPENCV_IO_MAX_IMAGE_PIXELS', '800000')
import base64
import json
from pathlib import Path
import sys
from zipfile import ZipFile

import cv2
import numpy as np

from alignment import Index
from scan_input import orient


def yaw_matrix(yaw):
    c, s = np.cos(yaw), np.sin(yaw)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])


def delta(a, b):
    angle = abs(np.arctan2(np.sin(a[0] - b[0]), np.cos(a[0] - b[0])))
    return np.rad2deg(angle), np.linalg.norm(a[1:] - b[1:])


class LivePose:
    def __init__(self, path):
        with ZipFile(path) as z:
            data = json.loads(z.read('scene.json'))
            index = Index.read(z.read('features.bin'), data['features']['counts'])
        self.xyz, self.desc, _ = index.sample(limit=100000)
        self.orb = cv2.ORB_create(nfeatures=1080, edgeThreshold=16, fastThreshold=10, nlevels=6)
        self.matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
        self.recent = []
        self.run = None
        self.last = None

    def locate(self, image, pose, k):
        image, _, k, pose = orient(image, None, k, pose)
        h, w = image.shape[:2]
        scale = 384/w
        image = cv2.resize(image, (384, round(h*scale)))
        keys, desc = self.orb.detectAndCompute(image, None)
        if not keys or len(keys) < 24 or len(self.desc) < 20:
            return None
        pairs = self.matcher.knnMatch(desc, self.desc, k=2)
        pool = {}
        for a, b in pairs:
            if a.distance < 58 and a.distance < .84*b.distance:
                if a.trainIdx not in pool or a.distance < pool[a.trainIdx].distance:
                    pool[a.trainIdx] = a
        if len(pool) < 16:
            return None
        pts = self.xyz[list(pool)].astype('d')
        xy = np.asarray([keys[m.queryIdx].pt for m in pool.values()]) / scale
        fx, fy, cx, cy = k
        intrinsics = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]], 'd')
        ok, rv, t, inliers = cv2.solvePnPRansac(pts, xy, intrinsics, None, iterationsCount=320,
                                               reprojectionError=5/scale, confidence=.999,
                                               flags=cv2.SOLVEPNP_EPNP)
        if not ok or inliers is None or len(inliers) < max(12, len(pool)*.25):
            return None
        ids = inliers.ravel()
        if cv2.contourArea(cv2.convexHull(xy[ids].astype('f'))) < w*h*.045:
            return None
        rv, t = cv2.solvePnPRefineLM(pts[ids], xy[ids], intrinsics, None, rv, t)
        rot = cv2.Rodrigues(rv)[0]
        camera = -rot.T @ t.ravel()
        projected = cv2.projectPoints(pts[ids], rv, t, intrinsics, None)[0].reshape(-1, 2)
        error = np.median(np.linalg.norm(projected - xy[ids], axis=1)) * scale
        if error > 3.1 or np.min((pts[ids]-camera) @ rot[2]) < .08:
            return None
        relative = pose[:3, :3] @ rot
        if relative[1, 1] < np.cos(np.deg2rad(7)):
            return None
        angle = np.arctan2(relative[0, 2]-relative[2, 0], relative[0, 0]+relative[2, 2])
        translation = pose[:3, 3] - yaw_matrix(angle) @ camera
        candidate = np.r_[angle, translation]
        return candidate if np.isfinite(candidate).all() and np.linalg.norm(translation)<50 else None

    def process(self, packet):
        if packet['id'] != self.run:
            self.run = packet['id']
            self.recent.clear()
            self.last = None
        image = cv2.imdecode(np.frombuffer(base64.b64decode(packet['jpeg'], validate=True), 'u1'),
                             cv2.IMREAD_GRAYSCALE | cv2.IMREAD_IGNORE_ORIENTATION)
        if image is None or max(image.shape)>800 or min(image.shape)<100:
            return None
        pose = np.asarray(packet['pose'], 'd')
        if (pose.shape != (4,4) or abs(np.dot(np.cross(pose[0,:3],pose[1,:3]),pose[2,:3])-1) > .01 or
                not np.allclose(pose[:3,:3].T@pose[:3,:3], np.eye(3), atol=.01)):
            return None
        candidate = self.locate(image, pose, packet['k'])
        n = packet['index']
        self.recent = [(i, p) for i, p in self.recent if 0 < n-i <= 24][-6:]
        if candidate is None:
            return None
        # One pose can lock onto repeated textures. Require agreement across frames.
        matching = []
        for _, old in self.recent:
            angle, error = delta(candidate, old)
            if angle < 5 and error < .2:
                matching.append(old)
        self.recent.append((n,candidate))
        if not matching:
            return None
        keep = np.stack([candidate,*matching])
        keep[:,0] = candidate[0] + np.angle(np.exp(1j*(keep[:,0]-candidate[0])))
        anchor = np.median(keep, axis=0)
        if self.last is not None:
            angle, error = delta(anchor, self.last)
            # The phone stops recording upon tracking resets. Its transform should not jump.
            if angle > 6 or error > .25:
                return None
        elif len(matching) < 2:
            return None
        self.last = anchor
        return anchor.round(6).tolist()


def run(file):
    cv2.setNumThreads(2)
    matcher = LivePose(Path(file))
    for line in sys.stdin:
        try:
            solution = matcher.process(json.loads(line))
        except (cv2.error, ValueError, IndexError, KeyError, TypeError):
            solution = None
        print(json.dumps(solution),flush=True)


if __name__ == '__main__':
    run(sys.argv[1])
