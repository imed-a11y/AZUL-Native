#!/usr/bin/env python3
import sys, json, os
import cv2
import numpy as np

def emit(payload, code=0):
    sys.stdout.write(json.dumps(payload, separators=(",", ":")))
    sys.stdout.flush()
    raise SystemExit(code)

def main():
    if len(sys.argv) < 2:
        emit({"error": "MODEL_PATH_REQUIRED"}, 2)
    model = sys.argv[1]
    if not os.path.isfile(model):
        emit({"error": "MODEL_NOT_INSTALLED"}, 3)
    raw = sys.stdin.buffer.read(12 * 1024 * 1024 + 1)
    if not raw or len(raw) > 12 * 1024 * 1024:
        emit({"error": "INVALID_IMAGE"}, 4)
    encoded = np.frombuffer(raw, dtype=np.uint8)
    image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if image is None:
        emit({"error": "IMAGE_DECODE_FAILED"}, 5)
    height, width = image.shape[:2]
    if width < 64 or height < 64:
        emit({"detected": False})
    detector = cv2.FaceDetectorYN_create(model, "", (width, height), 0.60, 0.30, 5000)
    _, faces = detector.detect(image)
    if faces is None or len(faces) == 0:
        emit({"detected": False})
    # Prefer the largest face in the photo; return normalized image coordinates.
    face = max(faces, key=lambda row: float(row[2]) * float(row[3]))
    x, y, w, h = [float(v) for v in face[:4]]
    cx = min(1.0, max(0.0, (x + w / 2.0) / width))
    cy = min(1.0, max(0.0, (y + h / 2.0) / height))
    emit({"detected": True, "face": {
        "x": cx, "y": cy,
        "width": min(1.0, max(0.0, w / width)),
        "height": min(1.0, max(0.0, h / height))
    }})

if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        sys.stderr.write(str(exc)[:1000])
        emit({"error": "DETECTION_FAILED"}, 10)
