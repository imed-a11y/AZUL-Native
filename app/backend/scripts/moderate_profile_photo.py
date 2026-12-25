#!/usr/bin/env python3
"""AZUL profile-photo safety gate using the locally installed NudeNet ONNX model."""
import json
import os
import sys
import tempfile

# Keep inference CPU-only and bounded on the small production droplet.
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

BLOCK_THRESHOLDS = {
    "FEMALE_GENITALIA_EXPOSED": 0.30,
    "MALE_GENITALIA_EXPOSED": 0.30,
    "FEMALE_BREAST_EXPOSED": 0.30,
    "ANUS_EXPOSED": 0.30,
    "BUTTOCKS_EXPOSED": 0.35,
    # Covered intimate areas are included to reject underwear / near-nude images.
    "FEMALE_BREAST_COVERED": 0.05,
    "FEMALE_GENITALIA_COVERED": 0.05,
    "BUTTOCKS_COVERED": 0.05,
}

def main():
    image = sys.stdin.buffer.read(12 * 1024 * 1024 + 1)
    if not image or len(image) > 12 * 1024 * 1024:
        print(json.dumps({"ok": False, "reason": "INVALID_IMAGE"}))
        return 2

    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as f:
            temp_path = f.name
            f.write(image)

        from nudenet import NudeDetector
        detector = NudeDetector(inference_resolution=320)
        detections = detector.detect(temp_path)
        blocked = []
        for item in detections:
            label = str(item.get("class", ""))
            score = float(item.get("score", 0.0))
            threshold = BLOCK_THRESHOLDS.get(label)
            if threshold is not None and score >= threshold:
                blocked.append({"class": label, "score": round(score, 4)})
        print(json.dumps({"ok": not blocked, "blocked": blocked}, separators=(",", ":")))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "reason": "MODERATION_UNAVAILABLE", "detail": str(exc)[:240]}))
        return 3
    finally:
        if temp_path:
            try:
                os.unlink(temp_path)
            except OSError:
                pass

if __name__ == "__main__":
    raise SystemExit(main())
