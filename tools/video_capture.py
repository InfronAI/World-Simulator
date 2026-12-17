"""Local monocular video -> calibrated, approximate-scale RGB camera trajectory."""

import cv2
import numpy as np


def decode_movie(path, folder, maximum=180):
    folder.mkdir(exist_ok=True, parents=True)
    stream = cv2.VideoCapture(str(path))
    try:
        fps = stream.get(cv2.CAP_PROP_FPS)
        n = stream.get(cv2.CAP_PROP_FRAME_COUNT)
        if not stream.isOpened() or not 0 < fps <= 250 or not 8 <= n <= 60000:
            raise ValueError('Could not decode video. Please record this using camera MOV or MP4 Snippets.')
        if n / fps > 181:
            raise ValueError('Up to one 3 Minutes, please intercept a video that’s taken consecutively.')
        step = max(1, round(fps / 6), int(np.ceil(n / maximum)))
        last = None
        stamps = {}
        for i in range(int(n)):
            if not stream.grab():
                break
            if i % step:
                continue
            ok, frame = stream.retrieve()
            if not ok or frame is None:
                continue
            h, w = frame.shape[:2]
            if min(h, w) < 128:
                raise ValueError('The video resolution is too low.')
            f = min(1.0, 900 / max(h, w))
            img = cv2.resize(frame, (round(w * f), round(h * f)), interpolation=cv2.INTER_AREA)
            tiny = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (144, 108), interpolation=cv2.INTER_AREA)
            if last is not None and cv2.absdiff(last, tiny).mean() < 3.5:
                continue
            last = tiny
            file = f'{len(stamps):04}.jpg'
            if not cv2.imwrite(str(folder / file), img, [cv2.IMWRITE_JPEG_QUALITY, 94]):
                raise ValueError('Could not close temporary folder s.')
            stamps[file] = i / fps
        if len(stamps) < 12:
            raise ValueError('Too few viewpoints. Walk slowly for 15 to 60 seconds instead of rotating in place.')
        return stamps
    finally:
        stream.release()


def run_mapping(folder, cache):
    import pycolmap as c

    db = cache / 'reconstruction.db'
    models = cache / 'models'
    models.mkdir(exist_ok=True)
    c.logging.minloglevel = 2
    ext = c.FeatureExtractionOptions()
    ext.num_threads = 4
    ext.sift.max_num_features = 1800
    ext.sift.peak_threshold = 0.004
    # Modern stabilized phone recordings are already rectified. Sharing one
    # focal length avoids unconstrained per-frame scale changes.
    reader = c.ImageReaderOptions(camera_model='SIMPLE_PINHOLE', default_focal_length_factor=0.92)
    c.extract_features(
        db,
        folder,
        camera_mode=c.CameraMode.SINGLE,
        reader_options=reader,
        extraction_options=ext,
        device=c.Device.cpu,
    )
    matching = c.FeatureMatchingOptions()
    matching.num_threads = 4
    matching.max_num_matches = 2500
    c.match_exhaustive(db, matching_options=matching, device=c.Device.cpu)
    options = c.IncrementalPipelineOptions()
    options.min_model_size = 7
    options.min_num_matches = 10
    options.num_threads = 4
    options.random_seed = 9
    options.max_num_models = 6
    options.mapper.init_min_num_inliers = 25
    options.mapper.init_min_tri_angle = 5.0
    options.mapper.abs_pose_min_num_inliers = 12
    options.mapper.abs_pose_min_inlier_ratio = 0.18
    options.ba_global_max_num_iterations = 25
    options.ba_global_max_refinements = 2
    options.ba_local_max_num_iterations = 15
    options.ba_local_max_refinements = 2
    maps = c.incremental_mapping(db, folder, models, options=options)
    if not maps:
        raise ValueError('The video angle is not aligned.Walk horizontally along the same wall, keep the lighting and the focus stable and get as much texture as possible.')
    return max(maps.values(), key=lambda item: item.num_reg_images())


def up_alignment(up):
    y = np.array([0.0, 1.0, 0.0])
    up = up / np.linalg.norm(up)
    cross = np.cross(up, y)
    length = np.linalg.norm(cross)
    if length < 1e-7:
        return np.eye(3) if np.dot(up, y) > 0 else np.diag([1.0, -1.0, -1.0])
    return cv2.Rodrigues(cross / length * np.arccos(np.clip(up @ y, -1, 1)))[0]


def refine_floor(points, centers, normal, height):
    """Fit to the whole floor patch, avoiding the bias of a three-point plane."""
    initial = normal
    origin = np.median(centers @ normal) - height
    for width in (0.035, 0.024, 0.016, 0.012, 0.01):
        residual = points @ normal - origin
        good = abs(residual) < width * height
        if good.sum() < 15:
            break
        p = points[good]
        weights = (1 - (residual[good] / (width * height)) ** 2) ** 2
        center = np.average(p, axis=0, weights=weights)
        offsets = p - center
        values, vectors = np.linalg.eigh(offsets.T @ (offsets * weights[:, None]) / weights.sum())
        direction = vectors[:, 0] * np.sign(vectors[:, 0] @ initial)
        # A thin line of matches under a cabinet cannot constrain a plane.
        if values[1] < (0.07 * height) ** 2 or direction @ initial < 0.995:
            break
        normal = direction
        origin = np.median(p @ normal)
        height = np.median(centers @ normal) - origin
    return normal, height


def estimate_up(poses, xyz):
    """Use the dominant low horizontal plane, with image up as a weak prior."""
    up = -np.median(poses[:, :3, 1], axis=0)
    up /= max(np.linalg.norm(up), 1e-7)
    centers = poses[:, :3, 3]
    # Reject wall normals when the camera is pitched at the ground.
    centered = centers - np.median(centers, axis=0)
    _, sv, vec = np.linalg.svd(centered, full_matrices=False)
    if sv[1] > sv[0] * 0.14 and sv[2] < sv[1] * 0.42 and abs(vec[-1] @ up) > 0.74:
        up = vec[-1] * np.sign(vec[-1] @ up)
    rng = np.random.default_rng(2026)
    sample = xyz[rng.choice(len(xyz), min(len(xyz), 6000), replace=False)]
    best = None
    for _ in range(450):
        p, q, r = sample[rng.choice(len(sample), 3, replace=False)]
        n = np.cross(q - p, r - p)
        norm = np.linalg.norm(n)
        if norm < 1e-7:
            continue
        n = n / norm * np.sign(n @ up)
        if n @ up < 0.86:
            continue
        height = np.median((centers - p) @ n)
        if height <= 0.001:
            continue
        y = (sample - p) @ n / height
        below = np.mean(y < -0.06)
        if below > 0.12:
            continue
        inliers = np.mean(abs(y) < 0.036)
        score = inliers - 0.9 * below + 0.35 * (n @ up)
        if inliers > 0.024 and (best is None or score > best[0]):
            best = (score, n, height)
    if best:
        direction, height = refine_floor(sample, centers, best[1], best[2])
        return direction, height, 'plane'
    height = np.median(centers @ up) - np.percentile(sample @ up, 2)
    return up, height, 'estimate'


def trajectory(model, folder, stamps, camera_height):
    ids = sorted(model.reg_image_ids(), key=lambda i: model.images[i].name)
    if len(ids) < max(9, len(stamps) * 0.25) or model.num_points3D() < 60:
        raise ValueError('There’s too little perspective on continuing registration. Keep 1× Cameras, walk around the furniture and rescan.')
    samples, poses = [], []
    for index in ids:
        view = model.images[index]
        pose = np.eye(4)
        pose[:3] = view.cam_from_world().inverse().matrix()
        poses.append(pose)
        samples.append([model.points3D[p.point3D_id].xyz for p in view.points2D if p.has_point3D()])
    xyz = np.asarray([pt.xyz for pt in model.points3D.values() if pt.error < 2.5])
    if len(xyz) < 50:
        raise ValueError('There’s not enough 3-D features for the stability. Please increase your side-way distance.')
    poses = np.asarray(poses)
    up, h, alignment = estimate_up(poses, xyz)
    if not np.isfinite(h) or h < 1e-5:
        raise ValueError('We can’t find the ground. Please hold your phone straight and get the floor.')
    scale = camera_height / h
    rotate = up_alignment(up)
    origin = np.median(poses[:, :3, 3], axis=0)
    frames = []
    for i, index in enumerate(ids):
        view = model.images[index]
        f, cx, cy = map(float, view.camera.params)
        pose = poses[i].copy()
        pose[:3, :3] = rotate @ pose[:3, :3]
        pose[:3, 3] = scale * (rotate @ (pose[:3, 3] - origin))
        sparse = (np.asarray(samples[i], float).reshape(-1, 3) - origin) @ rotate.T * scale
        frames.append(
            dict(
                rgb=folder / view.name,
                intrinsics=[f, f, cx - 0.5, cy - 0.5],
                timestamp=stamps[view.name],
                cameraToWorld=pose,
                sparse=sparse,
            )
        )
    return frames, dict(
        alignment=alignment,
        cameraHeight=camera_height,
        extracted=len(stamps),
        registered=len(ids),
        sparsePoints=int(model.num_points3D()),
    )
