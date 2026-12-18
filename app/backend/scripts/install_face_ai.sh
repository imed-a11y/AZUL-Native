#!/usr/bin/env bash
set -euo pipefail

# Ubuntu 24.04 / DigitalOcean: install lightweight CPU OpenCV and the
# official OpenCV Zoo YuNet ONNX face-detection model.
sudo apt-get update
sudo apt-get install -y python3-opencv curl ca-certificates
cd "$(dirname "$0")"
mkdir -p ../models
curl -fL --retry 3 \
  "https://github.com/opencv/opencv_zoo/raw/refs/heads/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx" \
  -o ../models/face_detection_yunet_2023mar.onnx
chmod 644 ../models/face_detection_yunet_2023mar.onnx

python3 - <<'PY'
import cv2, os
p = os.path.abspath("../models/face_detection_yunet_2023mar.onnx")
assert hasattr(cv2, "FaceDetectorYN_create"), "OpenCV YuNet API is unavailable"
assert os.path.isfile(p) and os.path.getsize(p) > 100000, "YuNet model download is incomplete"
print("AZUL face AI ready:", cv2.__version__, p)
PY
