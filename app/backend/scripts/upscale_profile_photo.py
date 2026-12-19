#!/usr/bin/env python3
"""CPU-only FSRCNN super-resolution for AZUL profile uploads."""
import os, sys
os.environ.setdefault('OMP_NUM_THREADS','1'); os.environ.setdefault('OPENBLAS_NUM_THREADS','1')
import cv2
import numpy as np
cv2.setNumThreads(1)
raw=sys.stdin.buffer.read()
if not raw or len(raw)>12*1024*1024: raise SystemExit('invalid_input')
image=cv2.imdecode(np.frombuffer(raw,dtype=np.uint8),cv2.IMREAD_COLOR)
if image is None: raise SystemExit('decode_failed')
h,w=image.shape[:2]; edge=max(w,h)
if edge>=2048: raise SystemExit('not_low_resolution')
if edge>1400:
    # Already fairly detailed: use a high-quality enlargement without expensive AI inference.
    ratio=2048.0/edge
    result=cv2.resize(image,(max(1,round(w*ratio)),max(1,round(h*ratio))),interpolation=cv2.INTER_LANCZOS4)
else:
    model_dir=os.path.abspath(os.path.join(os.path.dirname(__file__),'..','models'))
    scale=4 if edge<=512 else 2
    model=os.path.join(model_dir,f'FSRCNN_x{scale}.pb')
    if not os.path.isfile(model): raise SystemExit('model_missing')
    sr=cv2.dnn_superres.DnnSuperResImpl_create(); sr.readModel(model); sr.setModel('fsrcnn',scale)
    sr.setPreferableBackend(cv2.dnn.DNN_BACKEND_OPENCV); sr.setPreferableTarget(cv2.dnn.DNN_TARGET_CPU)
    result=sr.upsample(image)
    if result is None or result.size==0: raise SystemExit('inference_failed')
rh,rw=result.shape[:2]; longest=max(rw,rh)
if longest!=2048:
 ratio=2048.0/longest
 result=cv2.resize(result,(max(1,round(rw*ratio)),max(1,round(rh*ratio))),interpolation=cv2.INTER_LANCZOS4)
ok,encoded=cv2.imencode('.jpg',result,[cv2.IMWRITE_JPEG_QUALITY,94,cv2.IMWRITE_JPEG_OPTIMIZE,1])
if not ok: raise SystemExit('encode_failed')
sys.stdout.buffer.write(encoded.tobytes())
