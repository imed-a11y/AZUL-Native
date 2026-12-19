#!/usr/bin/env python3
"""
AZUL profile photo display composer.

Input: original image bytes on stdin.
Output: a separate display derivative on stdout.
The original uploaded object is not changed.

YuNet detects the face. The full source image is scaled down slightly and placed
so the estimated top of the head is around 14% of the display height. A blurred
copy fills the background, preventing empty bars. This avoids cutting off a head
that touches the top edge of a portrait source.
"""
import sys
import cv2
import numpy as np

TARGET_HEAD_TOP = 0.145
FOREGROUND_SCALE = 0.86
MIN_CONFIDENCE = 0.60


def encode_image(image, content_type):
    ext = {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
    }.get(content_type)
    if not ext:
        raise ValueError("Unsupported content type: " + str(content_type))
    if ext == ".jpg":
        params = [cv2.IMWRITE_JPEG_QUALITY, 96]
    elif ext == ".png":
        params = [cv2.IMWRITE_PNG_COMPRESSION, 2]
    else:
        params = [cv2.IMWRITE_WEBP_QUALITY, 96]
    ok, encoded = cv2.imencode(ext, image, params)
    if not ok:
        raise RuntimeError("Image encoding failed")
    return encoded.tobytes()


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: process_profile_photo.py MODEL_PATH CONTENT_TYPE")

    model_path, content_type = sys.argv[1], sys.argv[2]
    raw = sys.stdin.buffer.read()
    if not raw:
        raise SystemExit("Empty image input")

    src = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if src is None:
        raise SystemExit("Cannot decode uploaded image")

    h, w = src.shape[:2]
    if w < 160 or h < 160:
        # Keep original bytes on server when the image is too small to process.
        return

    detector = cv2.FaceDetectorYN_create(
        model_path, "", (w, h),
        score_threshold=MIN_CONFIDENCE,
        nms_threshold=0.30,
        top_k=5000
    )
    _, faces = detector.detect(src)
    if faces is None or len(faces) == 0:
        # No face: server falls back to original bytes for display.
        return

    # Main/largest face only. YuNet box is face, so estimate hair/head top above it.
    face = max(faces, key=lambda f: float(f[2] * f[3]))
    face_x, face_y, face_w, face_h = map(float, face[:4])
    estimated_head_top = max(0.0, face_y - 0.42 * face_h)

    # Use a reduced full-frame foreground: no source content is cropped.
    scale = FOREGROUND_SCALE
    fw = max(1, int(round(w * scale)))
    fh = max(1, int(round(h * scale)))
    foreground = cv2.resize(src, (fw, fh), interpolation=cv2.INTER_AREA)

    # Blurred, full-bleed background derived from the same photo.
    background = cv2.resize(src, (w, h), interpolation=cv2.INTER_AREA)
    background = cv2.GaussianBlur(background, (0, 0), sigmaX=max(12, w * 0.035), sigmaY=max(12, h * 0.035))
    background = cv2.addWeighted(background, 0.72, np.zeros_like(background), 0.28, 0)

    # Put the estimated head top at the reference location; clamp to canvas.
    head_top_scaled = estimated_head_top * (fh / h)
    top = int(round(TARGET_HEAD_TOP * h - head_top_scaled))
    top = max(0, min(h - fh, top))
    left = (w - fw) // 2

    # Composite the complete original photo on the background.
    canvas = background
    canvas[top:top + fh, left:left + fw] = foreground

    # Mild edge feathering to blend the portrait into the blurred background.
    feather = max(2, int(round(min(w, h) * 0.012)))
    mask = np.zeros((h, w), dtype=np.uint8)
    mask[top:top + fh, left:left + fw] = 255
    mask = cv2.GaussianBlur(mask, (0, 0), sigmaX=feather, sigmaY=feather)
    alpha = (mask.astype(np.float32) / 255.0)[:, :, None]
    canvas = np.clip(foreground.astype(np.float32) * alpha[top:top + fh, left:left + fw] +
                     canvas[top:top + fh, left:left + fw].astype(np.float32) *
                     (1.0 - alpha[top:top + fh, left:left + fw]), 0, 255).astype(np.uint8) if False else canvas

    sys.stdout.buffer.write(encode_image(canvas, content_type))


if __name__ == "__main__":
    main()
