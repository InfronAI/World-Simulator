"""Convert the ARKitScenes demo to the same manifest as a personal capture."""
import json
from pathlib import Path

import cv2
import numpy as np

SCAN = '47331262'
QUERY = '47331265'
EXTRA = '47331266'
# Registration of scan 66 to scan 62 by point-to-plane ICP on the original
# meshes (9 matching furniture centers for initialization, .15/.08/.04 m).
EXTRA_TO_SCAN = np.array([
    [-.303721987, -.952760460, .000678188, -1.40194523],
    [.952757655, -.303719139, .002745065, -3.24741574],
    [-.002409410, .001479886, .999996002, .118180407],
    [0, 0, 0, 1],
])
# Fit to the room floor and the two dominant wall directions. Discard hallway.
C, S = np.cos(0.02), np.sin(0.02)
ALIGN = np.array([[C, S, 0, 0.11], [0, 0, 1, 1.415], [S, -C, 0, 1.35], [0, 0, 0, 1]])

# Index in the published annotation, display name, search terms, source frame.
LANDMARKS = [
    (0, 'Two-seat sofa', 'cream leather loveseat couch sofa', 459),
    (3, 'Coffee table', 'coffee table low table Table wooden coffee table', 441),
    (7, 'TV', 'TV display screen TV monitor television', 99),
    (8, 'Dining table', 'dinner long Table dining dining table', 59),
    (6, 'Glass bookcase', 'shelves tall display cupboard cabinet bookshelf', 75),
    (4, 'Window cabinet', 'wooden bookcase sideboard storage cabinet', 297),
    (5, 'TV stand', 'low TV stand cabinet', 108),
    (1, 'Armchair 01', 'cream wall armchair armchair sofa', 380),
    (2, 'Armchair 02', 'cream window armchair armchair sofa', 392),
    *[(9 + i, f'Dining chair 0{i+1}', 'wooden Chair dining chair dining', frame)
      for i, frame in enumerate([609, 45, 38, 139, 132, 72])],
]
# Additional manually labelled volumes, checked against depth in the evidence frame.
EXTRAS = [
    ('Acoustic guitar', 'black instrument guitar', 331, [1.74, 3.91, -.87], [.37, .24, 1.06]),
    ('Paper lantern', 'white floor lamp lampshade lantern lamp', 333, [1.13, 3.59, -1.07], [.42, .42, .65]),
    ('Window plant', 'plant potted pot plant', 318, [2.02, 3.56, .18], [.71, .6, .73]),
    ('Triptych', 'wall frame art mural painting', 480, [-2.60, 1.64, .32], [.06, .95, .65]),
]


def frames(root: Path, scan: str):
    base = root / scan / f'{scan}_frames'
    trajectory = np.loadtxt(base / 'lowres_wide.traj')
    result = []
    for file in sorted((base / 'lowres_wide').glob('*.png')):
        timestamp = float(file.stem.split('_')[-1])
        row = trajectory[np.argmin(abs(trajectory[:, 0] - timestamp))]
        if abs(row[0] - timestamp) > .002:
            raise ValueError(f'No synchronized pose for {file}')
        _, _, fx, fy, cx, cy = np.loadtxt(base / 'lowres_wide_intrinsics' / (file.stem + '.pincam'))
        w2c = np.eye(4)
        w2c[:3, :3] = cv2.Rodrigues(row[1:4])[0]
        w2c[:3, 3] = row[4:]
        result.append(dict(rgb=file, depth=base / 'lowres_depth' / file.name,
                           intrinsics=[fx, fy, cx, cy], cameraToWorld=ALIGN @ np.linalg.inv(w2c)))
    return result


def demo(root: Path):
    src = root / SCAN
    boxes = json.loads((src / f'{SCAN}_3dod_annotation.json').read_text())['data']
    objects = []
    for i, name, terms, frame in LANDMARKS:
        box = boxes[i]['segments']['obbAligned']
        axis = box['normalizedAxes'][:2]
        x, y, z = box['axesLengths']
        objects.append(dict(name=name, terms=terms, frame=frame, pinned=i in (0, 3, 7, 8),
                            center=(ALIGN @ [*box['centroid'], 1])[:3], size=[x, z, y],
                            yaw=np.arctan2(axis[1], axis[0]) - .02))
    for name, terms, frame, center, size in EXTRAS:
        objects.append(dict(name=name, terms=terms, frame=frame, center=(ALIGN @ [*center, 1])[:3],
                            size=size, yaw=-.02))
    data = frames(root, SCAN)
    # The second mapping pass uses only pixels with the highest depth confidence.
    extras = []
    transform = ALIGN @ EXTRA_TO_SCAN @ np.linalg.inv(ALIGN)
    for frame in frames(root, EXTRA):
        confidence = root / EXTRA / 'confidence' / frame['rgb'].name
        if not confidence.is_file():
            continue
        certainty = cv2.imread(str(confidence), cv2.IMREAD_UNCHANGED)
        depth = cv2.imread(str(frame['depth']), cv2.IMREAD_UNCHANGED)
        if np.mean((certainty == 2) & (depth > 0) & (depth <= 3600)) < .35:
            continue
        frame.update(confidence=confidence, cameraToWorld=transform @ frame['cameraToWorld'])
        extras.append(frame)
    if not extras:
        raise ValueError('Missing ARKitScenes confidence maps for the extra pass')
    other = frames(root, QUERY)
    license_file = Path(__file__).resolve().parents[1] / 'public/scenes/sunroom/LICENSE.txt'
    return dict(name='Sunroom', source='ARKitScenes · 468267', size=[5.18, 2.24, 5.60], license=license_file,
                frames=data, extras=extras, objects=objects, mesh=src / f'{SCAN}_3dod_mesh.ply', alignment=ALIGN,
                queries=[dict(label=label, rgb=other[i]['rgb']) for label, i in
                         [('TV wall', 51), ('Seating area', 176), ('By the dining table', 514)]])
