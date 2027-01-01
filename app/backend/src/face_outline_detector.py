#!/usr/bin/env python3
"""Extract a precise facial contour once at profile-photo upload time."""
import sys
import json
import os

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import cv2
import numpy as np
import mediapipe as mp
from mediapipe.tasks import python
from mediapipe.tasks.python import vision

cv2.setNumThreads(1)

# MediaPipe Face Mesh outer face contour, ordered forehead -> temples -> cheeks -> chin.
FACE_OVAL = [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109]


def emit(data):
    sys.stdout.write(json.dumps(data, separators=(",", ":")))
    sys.stdout.flush()


def face_from_landmarks(landmarks, x_offset=0.0, y_offset=0.0, x_scale=1.0, y_scale=1.0):
    outline = [[round(x_offset + float(landmarks[i].x) * x_scale, 6), round(y_offset + float(landmarks[i].y) * y_scale, 6)] for i in FACE_OVAL]
    xs = [p[0] for p in outline]
    ys = [p[1] for p in outline]
    x0, x1 = max(0.0, min(xs)), min(1.0, max(xs))
    y0, y1 = max(0.0, min(ys)), min(1.0, max(ys))
    if x1 <= x0 or y1 <= y0:
        return None
    return {"x": (x0 + x1) / 2, "y": (y0 + y1) / 2,
            "width": x1 - x0, "height": y1 - y0, "outline": outline}


def detect_with_landmarker(landmarker, bgr, x_offset=0.0, y_offset=0.0, x_scale=1.0, y_scale=1.0):
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    result = landmarker.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
    if not result.face_landmarks:
        return None
    return face_from_landmarks(result.face_landmarks[0], x_offset, y_offset, x_scale, y_scale)


def detect_with_long_range(landmarker, bgr):
    h, w = bgr.shape[:2]
    with mp.solutions.face_detection.FaceDetection(model_selection=1, min_detection_confidence=0.25) as detector:
        for ratio in (1.0, 0.65, 0.50):
            scan_h = max(1, int(round(h * ratio)))
            scan = bgr[:scan_h, :]
            scale = min(1.5, 1600.0 / max(scan.shape[:2]))
            if scale > 1.0:
                scan = cv2.resize(scan, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            detections = detector.process(cv2.cvtColor(scan, cv2.COLOR_BGR2RGB)).detections or []
            if not detections:
                continue
            box = max(detections, key=lambda d: d.score[0]).location_data.relative_bounding_box
            sw, sh = scan.shape[1], scan.shape[0]
            left = max(0, int((box.xmin - box.width * 0.35) * sw))
            right = min(sw, int((box.xmin + box.width * 1.35) * sw))
            top = max(0, int((box.ymin - box.height * 0.35) * sh))
            bottom = min(sh, int((box.ymin + box.height * 1.35) * sh))
            if right <= left or bottom <= top:
                continue
            roi = scan[top:bottom, left:right]
            roi_scale = min(4.0, 800.0 / max(roi.shape[:2]))
            if roi_scale > 1.0:
                roi = cv2.resize(roi, None, fx=roi_scale, fy=roi_scale, interpolation=cv2.INTER_CUBIC)
            face = detect_with_landmarker(landmarker, roi, left / sw, (top / sh) * ratio,
                                          (right - left) / sw, ((bottom - top) / sh) * ratio)
            if face:
                return face
    return None

def main():
    raw = sys.stdin.buffer.read(12 * 1024 * 1024 + 1)
    if not raw or len(raw) > 12 * 1024 * 1024:
        emit({"detected": False, "reason": "invalid_image"})
        return
    bgr = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if bgr is None:
        emit({"detected": False, "reason": "decode_failed"})
        return

    h, _ = bgr.shape[:2]
    model = os.environ.get("AZUL_FACE_LANDMARKER_MODEL", "/root/azul/app/backend/models/face_landmarker.task")
    options = vision.FaceLandmarkerOptions(
        base_options=python.BaseOptions(model_asset_path=model),
        running_mode=vision.RunningMode.IMAGE,
        num_faces=1,
        min_face_detection_confidence=0.20,
        min_face_presence_confidence=0.20,
        min_tracking_confidence=0.20,
        output_face_blendshapes=False,
        output_facial_transformation_matrixes=False
    )

    with vision.FaceLandmarker.create_from_options(options) as landmarker:
        # First pass keeps original coordinates and detail.
        face = detect_with_landmarker(landmarker, bgr)
        if face:
            emit({"detected": True, "face": face})
            return

        # Full-body photos can contain a face too small for the first pass.
        # Retry the upper portrait area at 2x resolution, then map y-coordinates
        # back into the untouched full image coordinate system.
        for crop_ratio in (0.50, 0.65, 0.75, 0.90):
            crop = bgr[:max(1, int(round(h * crop_ratio))), :]
            scale = min(2.0, 3072.0 / max(crop.shape[:2]))
            if scale > 1.0:
                crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            face = detect_with_landmarker(landmarker, crop, y_scale=crop_ratio)
            if face:
                emit({"detected": True, "face": face})
                return
        face = detect_with_long_range(landmarker, bgr)
        if face:
            emit({"detected": True, "face": face})
            return

    emit({"detected": False, "reason": "no_face"})


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(str(exc)[:1000])
        emit({"detected": False, "reason": "segmentation_failed"})
