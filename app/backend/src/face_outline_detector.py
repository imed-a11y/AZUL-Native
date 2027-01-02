#!/usr/bin/env python3
"""Extract a precise facial contour once at profile-photo upload time."""
import sys, json, os
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
import cv2
import numpy as np
import mediapipe as mp
from mediapipe.tasks import python
from mediapipe.tasks.python import vision

# MediaPipe Face Mesh outer face contour, ordered forehead -> temples -> cheeks -> chin.
FACE_OVAL = [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109]

def emit(data):
    sys.stdout.write(json.dumps(data, separators=(",", ":")))
    sys.stdout.flush()

def main():
    raw = sys.stdin.buffer.read(12 * 1024 * 1024 + 1)
    if not raw or len(raw) > 12 * 1024 * 1024:
        emit({"detected": False, "reason": "invalid_image"}); return
    bgr = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    if bgr is None:
        emit({"detected": False, "reason": "decode_failed"}); return
    h, w = bgr.shape[:2]
    model = os.environ.get("AZUL_FACE_LANDMARKER_MODEL", "/root/azul/app/backend/models/face_landmarker.task")
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    landmarks = None
    detector = "face_landmarker"
    # Prefer the Tasks model; use FaceMesh as a local fallback when it misses a
    # clear portrait or the task model cannot initialize on the host.
    try:
        options = vision.FaceLandmarkerOptions(
            base_options=python.BaseOptions(model_asset_path=model),
            running_mode=vision.RunningMode.IMAGE,
            num_faces=1,
            output_face_blendshapes=False,
            output_facial_transformation_matrixes=False
        )
        image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        with vision.FaceLandmarker.create_from_options(options) as landmarker:
            result = landmarker.detect(image)
        if result.face_landmarks:
            landmarks = result.face_landmarks[0]
    except Exception:
        landmarks = None

    if landmarks is None:
        detector = "face_mesh_fallback"
        with mp.solutions.face_mesh.FaceMesh(
            static_image_mode=True,
            max_num_faces=1,
            refine_landmarks=False,
            min_detection_confidence=0.35
        ) as face_mesh:
            result = face_mesh.process(rgb)
        if result.multi_face_landmarks:
            landmarks = result.multi_face_landmarks[0].landmark

    if landmarks is None:
        emit({"detected": False, "reason": "no_face"}); return
    outline = [[round(float(landmarks[i].x), 6), round(float(landmarks[i].y), 6)] for i in FACE_OVAL]
    forehead_top_ratio = max(0.0, min(1.0, float(landmarks[10].y)))
    xs = [p[0] for p in outline]; ys = [p[1] for p in outline]
    x0=max(0.0,min(xs)); x1=min(1.0,max(xs)); y0=max(0.0,min(ys)); y1=min(1.0,max(ys))
    emit({"detected": True, "detector": detector, "foreheadTopRatio": round(forehead_top_ratio, 6), "face": {"x": (x0+x1)/2, "y": (y0+y1)/2, "width": x1-x0, "height": y1-y0, "outline": outline}})

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(str(exc)[:1000])
        emit({"detected": False, "reason": "segmentation_failed"})
