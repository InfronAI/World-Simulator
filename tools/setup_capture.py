"""Install the two local inference models. No user images leave the machine."""

import subprocess
from hashlib import sha256
from pathlib import Path

MODELS = Path(__file__).resolve().parents[1] / '.cache/models'
WEIGHTS = {
    'depth': (
        'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/4472b7362082ad9968fee890ca0f1e5aca36b93d/onnx/model.onnx',
        'afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c',
    ),
    'yolox': (
        'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.onnx',
        'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063',
    ),
}


def digest(path):
    h = sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def install():
    MODELS.mkdir(parents=True, exist_ok=True)
    for name, (url, expected) in WEIGHTS.items():
        path = MODELS / (name + '.onnx')
        if not path.is_file() or digest(path) != expected:
            part = path.with_suffix('.part')
            subprocess.run(
                ['curl', '--fail', '--location', '--retry', '3', '--max-time', '600', url, '-o', str(part)],
                check=True,
            )
            if digest(part) != expected:
                part.unlink()
                raise ValueError(f'{name} Model check failed. Please re-download.')
            part.replace(path)
        print(f'{name} Checked')


if __name__ == '__main__':
    install()
