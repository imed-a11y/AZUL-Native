#!/usr/bin/env python3
"""CPU-only Real-ESRGAN x4v3 tiled profile-photo enhancement; output long edge 2048."""
import os, sys, time
os.environ.setdefault('OMP_NUM_THREADS','1')
os.environ.setdefault('OPENBLAS_NUM_THREADS','1')
import cv2
import numpy as np
import onnxruntime as ort
cv2.setNumThreads(1)
MAX_INPUT = 12 * 1024 * 1024
TARGET_EDGE = 2048
TILE = 128
PAD = 12
MODEL = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'models', 'RealESRGAN_x4plus_general-v3.onnx'))
raw = sys.stdin.buffer.read()
if not raw or len(raw) > MAX_INPUT:
    raise SystemExit('invalid_input')
image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
if image is None:
    raise SystemExit('decode_failed')
h, w = image.shape[:2]
edge = max(w, h)
if edge >= TARGET_EDGE:
    raise SystemExit('not_low_resolution')
if not os.path.isfile(MODEL):
    raise SystemExit('model_missing')
opts = ort.SessionOptions()
opts.intra_op_num_threads = 1
opts.inter_op_num_threads = 1
opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
session = ort.InferenceSession(MODEL, sess_options=opts, providers=['CPUExecutionProvider'])
scale = TARGET_EDGE / float(edge)
out_w, out_h = max(1, round(w * scale)), max(1, round(h * scale))
result = np.zeros((out_h, out_w, 3), dtype=np.uint8)
for y in range(0, h, TILE):
    for x in range(0, w, TILE):
        y0, x0 = max(0, y-PAD), max(0, x-PAD)
        y1, x1 = min(h, y+TILE+PAD), min(w, x+TILE+PAD)
        inp = cv2.cvtColor(image[y0:y1, x0:x1], cv2.COLOR_BGR2RGB).astype(np.float32).transpose(2,0,1)[None] / 255.0
        pred = session.run(None, {'input': inp})[0][0].transpose(1,2,0)
        pred = cv2.cvtColor(np.clip(pred*255.0, 0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR)
        # Keep only the non-overlap centre of each tile to avoid visible seams.
        sx0, sy0 = (x-x0)*4, (y-y0)*4
        sw, sh = min(TILE, w-x)*4, min(TILE, h-y)*4
        crop = pred[sy0:sy0+sh, sx0:sx0+sw]
        dx0, dy0 = round(x*scale), round(y*scale)
        dw = max(1, round(min(TILE, w-x)*scale)); dh = max(1, round(min(TILE, h-y)*scale))
        resized = cv2.resize(crop, (dw, dh), interpolation=cv2.INTER_LANCZOS4) if crop.shape[1] != dw or crop.shape[0] != dh else crop
        result[dy0:min(out_h,dy0+dh), dx0:min(out_w,dx0+dw)] = resized[:min(out_h-dy0,dh), :min(out_w-dx0,dw)]
encoded_ok, encoded = cv2.imencode('.jpg', result, [cv2.IMWRITE_JPEG_QUALITY, 96, cv2.IMWRITE_JPEG_OPTIMIZE, 1])
if not encoded_ok:
    raise SystemExit('encode_failed')
sys.stdout.buffer.write(encoded.tobytes())
