#!/usr/bin/env python3
"""YuNet face-aware display variant. Original image bytes are never modified."""
import sys
import cv2
import numpy as np

def main():
    model, content_type = sys.argv[1], sys.argv[2]
    raw = sys.stdin.buffer.read()
    image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise RuntimeError("IMAGE_DECODE_FAILED")
    h, w = image.shape[:2]
    detector = cv2.FaceDetectorYN.create(model, "", (w, h), 0.60, 0.30, 5000)
    _, faces = detector.detect(image)
    if faces is None or len(faces) == 0:
        return 0
    face = max(faces, key=lambda f: float(f[2] * f[3]))
    head_top = max(0.0, float(face[1]) - float(face[3]) * 0.68)
    # Only adjust a head that intrudes into the upper safe zone; keep the move subtle.
    shift = int(round(min(max(0.0, h * 0.205 - head_top), h * 0.015)))
    if shift < max(2, int(h * 0.003)):
        return 0
    moved = cv2.warpAffine(
        image, np.float32([[1, 0, 0], [0, 1, shift]]), (w, h),
        flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT,
        borderValue=(0, 0, 0)
    )
    # Soft black fade into the image instead of a visible horizontal seam.
    fade_end = min(h, shift + max(24, int(h * 0.035)))
    for y in range(shift, fade_end):
        black = 1.0 - ((y - shift) / max(1, fade_end - shift))
        moved[y:y+1] = np.clip(moved[y:y+1].astype(np.float32) * (1.0-black), 0, 255).astype(np.uint8)
    ext = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}.get(content_type)
    if not ext:
        raise RuntimeError("UNSUPPORTED_IMAGE_TYPE")
    params = ([cv2.IMWRITE_JPEG_QUALITY, 95] if ext == ".jpg" else
              [cv2.IMWRITE_PNG_COMPRESSION, 3] if ext == ".png" else
              [cv2.IMWRITE_WEBP_QUALITY, 95])
    ok, encoded = cv2.imencode(ext, moved, params)
    if not ok:
        raise RuntimeError("IMAGE_ENCODE_FAILED")
    sys.stdout.buffer.write(encoded.tobytes())
    return 0

if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(2)
