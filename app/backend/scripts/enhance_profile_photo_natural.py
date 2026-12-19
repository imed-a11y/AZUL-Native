#!/usr/bin/env python3
"""Natural, non-generative photo cleanup: careful resize + very mild unsharp mask."""
import os,sys
os.environ.setdefault('OMP_NUM_THREADS','1');os.environ.setdefault('OPENBLAS_NUM_THREADS','1')
import cv2,numpy as np
cv2.setNumThreads(1)
raw=sys.stdin.buffer.read()
if not raw or len(raw)>12*1024*1024: raise SystemExit('invalid_input')
im=cv2.imdecode(np.frombuffer(raw,dtype=np.uint8),cv2.IMREAD_COLOR)
if im is None: raise SystemExit('decode_failed')
h,w=im.shape[:2];edge=max(h,w)
if edge<2048:
 scale=2048.0/edge
 im=cv2.resize(im,(max(1,round(w*scale)),max(1,round(h*scale))),interpolation=cv2.INTER_LANCZOS4)
# A restrained unsharp mask; no face synthesis, skin smoothing, or generative reconstruction.
blur=cv2.GaussianBlur(im,(0,0),sigmaX=0.65,sigmaY=0.65)
out=cv2.addWeighted(im,1.22,blur,-0.22,0)
ok,enc=cv2.imencode('.jpg',out,[cv2.IMWRITE_JPEG_QUALITY,96,cv2.IMWRITE_JPEG_OPTIMIZE,1])
if not ok: raise SystemExit('encode_failed')
sys.stdout.buffer.write(enc.tobytes())
