#!/usr/bin/env python3
"""
AZUL profile photo framing.
Reads the original image bytes from stdin and writes a separately framed display
image to stdout. If no face is confidently detected, writes no bytes; server.js
then publishes the original bytes as the display fallback.
"""
import sys
import cv2
import numpy as np

TARGET_X = 0.50
TARGET_Y = 0.26
MIN_CONFIDENCE = 0.60
CROP_SCALE = 0.92  # display derivative only; original upload remains untouched


def main():
    if len(sys.argv) != 3:
        raise SystemExit("usage: process_profile_photo.py MODEL_PATH CONTENT_TYPE")

    model_path, content_type = sys.argv[1], sys.argv[2]
    raw = sys.stdin.buffer.read()
    if not raw:
        raise SystemExit("empty input image")

    encoded = np.frombuffer(raw, dtype=np.uint8)
    image = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    if image is None:
        raise SystemExit("unsupported or corrupt image")

    height, width = image.shape[:2]
    if width < 160 or height < 160:
        # Too small for dependable face framing: let server keep original.
        return

    detector = cv2.FaceDetectorYN_create(
        model_path, "", (width, height),
        score_threshold=MIN_CONFIDENCE,
        nms_threshold=0.3,
        top_k=5000
    )
    _, faces = detector.detect(image)
    if faces is None or len(faces) == 0:
        return

    # Select the largest confident face; avoid tiny background faces.
    faces = sorted(faces, key=lambda f: float(f[2] * f[3]), reverse=True)
    face = faces[0]
    fx = (float(face[0]) + float(face[2]) / 2.0) / width
    fy = (float(face[1]) + float(face[3]) / 2.0) / height
    fw = float(face[2]) / width
    fh = float(face[3]) / height

    # If face is already close to the reference position, avoid unnecessary
    # resampling and preserve the source bytes exactly.
    if abs(fx - TARGET_X) < 0.035 and abs(fy - TARGET_Y) < 0.045:
        return

    # Keep the source aspect ratio. A small crop is applied only to the
    # separate display copy, never to the original stored upload.
    crop_w = max(1, int(width * CROP_SCALE))
    crop_h = max(1, int(height * CROP_SCALE))
    # Ensure the crop can contain the detected face with a modest margin.
    min_w = min(width, int(width * max(fw * 1.65, 0.45)))
    min_h = min(height, int(height * max(fh * 1.8, 0.40)))
    crop_w = max(crop_w, min_w)
    crop_h = max(crop_h, min_h)

    # Preserve the original aspect ratio exactly.
    aspect = width / height
    if crop_w / crop_h > aspect:
        crop_w = max(1, int(crop_h * aspect))
    else:
        crop_h = max(1, int(crop_w / aspect))
    crop_w = min(crop_w, width)
    crop_h = min(crop_h, height)

    # Position crop so face center lands at the target reference coordinates.
    left = int(round(fx * width - TARGET_X * crop_w))
    top = int(round(fy * height - TARGET_Y * crop_h))
    left = max(0, min(width - crop_w, left))
    top = max(0, min(height - crop_h, top))

    crop = image[top:top + crop_h, left:left + crop_w]
    if crop.size == 0:
        return
    framed = cv2.resize(crop, (width, height), interpolation=cv2.INTER_LANCZOS4)

    ext = {
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp"
    }.get(content_type)
    if not ext:
        raise SystemExit("unsupported content type")

    params = []
    if ext == ".jpg":
        params = [cv2.IMWRITE_JPEG_QUALITY, 96]
    elif ext == ".png":
        params = [cv2.IMWRITE_PNG_COMPRESSION, 3]
    elif ext == ".webp":
        params = [cv2.IMWRITE_WEBP_QUALITY, 96]

    ok, output = cv2.imencode(ext, framed, params)
    if not ok:
        raise SystemExit("failed to encode framed display image")
    sys.stdout.buffer.write(output.tobytes())


if __name__ == "__main__":
    main()
