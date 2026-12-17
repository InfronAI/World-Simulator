#!/usr/bin/env bash
# Only needed to regenerate the demo or run the full trajectory comparison.
set -euo pipefail

folder="${1:-.cache/arkitscenes}"
mkdir -p "$folder"
cd "$folder"
base='https://docs-assets.developer.apple.com/ml-research/datasets/arkitscenes/v1'
download_scan() {
    local name="$1" path="$2" sha="$3" dest="$4"
    if [[ ! -f "$name" ]]; then
        curl --fail --location --retry 3 "$base/$path" -o "$name.part"
        printf '%s  %s\n' "$sha" "$name.part" | shasum -a 256 -c -
        mv "$name.part" "$name"
    else
        printf '%s  %s\n' "$sha" "$name" | shasum -a 256 -c -
    fi
    mkdir -p "$dest"
    unzip -nq "$name" -d "$dest"
}

download_scan 47331262-3d.zip threedod/Validation/47331262.zip \
    f0e0365a40cedce9114e1821544b99a26b9e91be678e636b8e795a4e13d3510e .
download_scan 47331265-3d.zip threedod/Validation/47331265.zip \
    16c620f0f0effba1212d0853b030c51e1ece9b1c13ffc3b49ec277defc22d533 .
download_scan 47331266-3d.zip threedod/Validation/47331266.zip \
    63f64d1a115545e3f9f909482bad6a9e969bef4beb7b4a8627e209b4ba1bda2d .
download_scan 47331266-confidence.zip raw/Validation/47331266/confidence.zip \
    7aa441a3b45d79dbd096f77d7baca17b9de7122729eb6c69d84811ade349f389 47331266

# Optional laser references, held out of all reconstruction and localization.
if [[ "${2:-}" == "--geometry" ]]; then
    download_scan 47331262-highres_depth.zip raw/Validation/47331262/highres_depth.zip \
        b7899a929817d3705de0145488c9f67ce7d9c02efef418deccd4b0fe920877bb 47331262
    download_scan 47331262-wide_intrinsics.zip raw/Validation/47331262/wide_intrinsics.zip \
        5810f21b8d594549210a8bb670bb3ab9bf6e3188f5f351d843def7845c1676d7 47331262
fi
