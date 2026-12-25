#!/usr/bin/env python3
"""Persistent AZUL photo moderation worker; loads NudeNet once and processes queued images."""
import base64, json, os, sys, tempfile
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
BLOCK_THRESHOLDS = {
    "FEMALE_GENITALIA_EXPOSED": 0.30, "MALE_GENITALIA_EXPOSED": 0.30,
    "FEMALE_BREAST_EXPOSED": 0.30, "ANUS_EXPOSED": 0.30,
    "BUTTOCKS_EXPOSED": 0.35, "FEMALE_BREAST_COVERED": 0.05,
    "FEMALE_GENITALIA_COVERED": 0.05, "BUTTOCKS_COVERED": 0.05,
}
def main():
    from nudenet import NudeDetector
    detector = NudeDetector(inference_resolution=320)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        temp_path = None
        try:
            req = json.loads(line)
            image = base64.b64decode(req.get("image", ""), validate=True)
            if not image or len(image) > 12 * 1024 * 1024: raise ValueError("INVALID_IMAGE")
            with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as f:
                temp_path = f.name
                f.write(image)
            blocked = []
            for item in detector.detect(temp_path):
                label = str(item.get("class", ""))
                score = float(item.get("score", 0.0))
                threshold = BLOCK_THRESHOLDS.get(label)
                if threshold is not None and score >= threshold:
                    blocked.append({"class": label, "score": round(score, 4)})
            result = {"ok": not blocked, "blocked": blocked}
        except Exception as exc:
            result = {"ok": False, "unavailable": True, "reason": str(exc)[:180]}
        finally:
            if temp_path:
                try: os.unlink(temp_path)
                except OSError: pass
        print(json.dumps(result, separators=(",", ":")), flush=True)
if __name__ == "__main__":
    try: main()
    except Exception as exc:
        print(json.dumps({"ready": False, "error": str(exc)[:240]}), flush=True)
        raise
