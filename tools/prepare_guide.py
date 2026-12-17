"""Build the guide's portable, calibrated exercise from the published primary scan."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED, ZipInfo
import zlib

import numpy as np

from color import depth_mm
from sunroom import frames, SCAN

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / 'public/scenes/sunroom'
OUT = ROOT / 'src/guide/data'
SETTINGS = [.016, .025, .04]
FILES = ['build_scene.py', 'pack-mesh.mjs', 'requirements.txt', 'color.py']
NOTES = """# Sunroom reconstruction exercise

Use Node.js 22.18 or later and Python 3.11 on macOS or Linux. Open a terminal here.

```sh
npm ci
python3.11 -m venv .venv
.venv/bin/python -m pip install -r tools/requirements.txt
.venv/bin/python tools/build_scene.py capture output/room.zip --voxel 0.025
```

Choose Open scene in World Simulator and select output/room.zip. See capture-format.md for the input conventions.

The 64 aligned RGB-D frames come from Apple ARKitScenes visit 468267, scan 47331262. Localization queries come from a separate scan. Expect more gaps than in the 1,327-frame example.

Data © 2021 Apple Inc. See capture/LICENSE.txt and https://github.com/apple-aiml-research/ARKitScenes.
"""


def write_json(file, data):
    file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf8')


def prepare_capture(source, work):
    base = work / 'capture'
    for part in ['rgb', 'depth', 'queries']:
        (base / part).mkdir(parents=True)
    scene = json.loads((DEMO / 'scene.json').read_text())
    raw = frames(source, SCAN)
    evidence = [int(Path(obj['frame']).stem) for obj in scene['objects']]
    chosen = set(evidence)
    # Repeatedly bisect the largest time gap while preserving every evidence frame.
    chosen.update([0, len(raw)-1])
    while len(chosen) < 64:
        ordered = sorted(chosen)
        i, j = max(zip(ordered, ordered[1:]), key=lambda pair: pair[1]-pair[0])
        chosen.add((i+j)//2)
    ids = sorted(chosen)
    capture = dict(name='Sunroom · Practice', source='ARKitScenes · 468267 / 64 frames',
                   size=scene['size'], frames=[], objects=[], queries=[])
    # Keep metric depth, never a colorized depth preview, in the build input.
    for i, idx in enumerate(ids):
        src = raw[idx]
        item = dict(intrinsics=src['intrinsics'], cameraToWorld=src['cameraToWorld'].round(9).tolist())
        for channel in ('rgb', 'depth'):
            item[channel] = f'{channel}/{i:03d}.png'
            shutil.copyfile(src[channel], base / item[channel])
        capture['frames'].append(item)
    for obj, src in zip(scene['objects'], evidence):
        capture['objects'].append({**{k: v for k, v in obj.items() if k != 'id'}, 'frame': ids.index(src)})
    for i, query in enumerate(scene['queries']):
        path = f'queries/{i:03d}.png'
        shutil.copyfile(DEMO / query['image'], base / path)
        capture['queries'].append(dict(label=query['label'], rgb=path))
    write_json(base / 'capture.json', capture)
    samples, pixels = [], []
    for source_id in [441, 459, 99]:
        index = ids.index(source_id)
        depth = depth_mm(raw[source_id])
        height, width = depth.shape
        samples.append(dict(source=source_id, frame=index, width=width, height=height,
                            subject=scene['objects'][evidence.index(source_id)]['name'],
                            **capture['frames'][index]))
        pixels.append(depth.astype('<u2').tobytes())
    (OUT / 'depth.zlib').write_bytes(zlib.compress(b''.join(pixels), 9))
    return dict(samples=samples, name=capture['name'], source=capture['source'], size=capture['size'],
                exampleObject=capture['objects'][1], query=capture['queries'][0], frameCount=len(ids))


def package(work):
    lock = json.loads((ROOT / 'package-lock.json').read_text())['packages']
    names = ['@gltf-transform/core', '@gltf-transform/extensions', '@gltf-transform/functions', 'meshoptimizer']
    deps = {name: lock['node_modules/' + name]['version'] for name in names}
    write_json(work / 'package.json', dict(name='room-starter', type='module', private=True, dependencies=deps))
    subprocess.run(['npm', 'install', '--package-lock-only', '--ignore-scripts', '--no-fund', '--no-audit'],
                   cwd=work, check=True)
    (work / 'tools').mkdir()
    for name in FILES:
        shutil.copyfile(ROOT / 'tools' / name, work / 'tools' / name)
    shutil.copyfile(DEMO / 'LICENSE.txt', work / 'capture' / 'LICENSE.txt')
    shutil.copyfile(ROOT / 'docs/capture.md', work / 'capture-format.md')
    (work / 'README.md').write_text(NOTES, encoding='utf8')
    return make_archive(work, OUT / 'room-starter.zip', 'room-starter/')


def make_archive(work, out, prefix=''):
    # Keep fixed timestamps so the reference ZIP can be compared across rebuilds.
    with ZipFile(out, 'w') as archive:
        for path in sorted(work.rglob('*')):
            if not path.is_file():
                continue
            info = ZipInfo(prefix + path.relative_to(work).as_posix())
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, path.read_bytes())
    return out.stat().st_size


def compare_voxels(work):
    from build_scene import build, load_capture
    import struct
    stats = []
    for voxel in SETTINGS:
        output = work / f'check-{voxel}'
        build(load_capture(work / 'capture'), output, voxel)
        if voxel == .025:
            make_archive(output, OUT / 'room-reference.zip')
        glb = (output / 'room.glb').read_bytes()
        size = struct.unpack_from('<I', glb, 12)[0]
        gltf = json.loads(glb[20:20+size])
        primitive = gltf['meshes'][0]['primitives'][0]
        triangles = gltf['accessors'][primitive['indices']]['count'] // 3
        vertices = gltf['accessors'][primitive['attributes']['POSITION']]['count']
        stats.append(dict(voxel=voxel, vertices=vertices, triangles=triangles, bytes=len(glb)))
    return stats


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scans', type=Path, help='Folder from bash tools/download_demo.sh')
    args = parser.parse_args()
    OUT.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        meta = prepare_capture(args.scans, work)
        meta['archiveBytes'] = package(work)
        meta['variants'] = compare_voxels(work)
        write_json(OUT / 'lesson.json', meta)
